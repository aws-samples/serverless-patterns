import { join } from 'path';
import { CfnOutput, CfnParameter, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import { CfnStage, HttpApi, HttpMethod } from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpIamAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { Architecture, Runtime } from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Secret } from 'aws-cdk-lib/aws-secretsmanager';
import { Queue, QueueEncryption } from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';
import { PROVIDERS, PROVIDER_NAMES, envName, label } from '../src/providers';

const CONSUMER_TIMEOUT = Duration.seconds(30);
const IDEMPOTENCY_ACTIONS = ['dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'dynamodb:DeleteItem'];

export class WebhookIngressStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const maxReceiveCount = new CfnParameter(this, 'MaxReceiveCount', {
      type: 'Number',
      default: 5,
      minValue: 1,
      description: 'How many times SQS delivers a message to the consumer before it moves the message to the dead-letter queue'
    });
    const deliveries = new Table(this, 'Deliveries', {
      partitionKey: { name: 'deliveryKey', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY
    });
    const idempotency = new Table(this, 'Idempotency', {
      partitionKey: { name: 'id', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      timeToLiveAttribute: 'expiration',
      removalPolicy: RemovalPolicy.DESTROY
    });
    const functionProps = (name: string, handler: string, timeout: Duration) => ({
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      entry: join(__dirname, '..', 'src', 'handler.ts'),
      handler,
      timeout,
      logGroup: new LogGroup(this, `${name}Logs`, { retention: RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY }),
      environment: { DELIVERIES_TABLE: deliveries.tableName, IDEMPOTENCY_TABLE: idempotency.tableName }
    });
    const ingress = new NodejsFunction(this, 'Ingress', functionProps('Ingress', 'ingress', Duration.seconds(10)));
    const consumer = new NodejsFunction(this, 'Consumer', functionProps('Consumer', 'consumer', CONSUMER_TIMEOUT));
    deliveries.grant(ingress, 'dynamodb:PutItem');
    idempotency.grant(ingress, ...IDEMPOTENCY_ACTIONS);
    deliveries.grant(consumer, 'dynamodb:GetItem', 'dynamodb:UpdateItem');

    PROVIDER_NAMES.forEach((name) => {
      const prefix = label(name);
      const dlq = new Queue(this, `${prefix}Dlq`, { encryption: QueueEncryption.SQS_MANAGED, enforceSSL: true, retentionPeriod: Duration.days(14) });
      const queue = new Queue(this, `${prefix}Queue`, {
        encryption: QueueEncryption.SQS_MANAGED,
        enforceSSL: true,
        visibilityTimeout: Duration.seconds(CONSUMER_TIMEOUT.toSeconds() * 6),
        deadLetterQueue: { queue: dlq, maxReceiveCount: maxReceiveCount.valueAsNumber }
      });
      const secret = new Secret(this, `${prefix}Secret`, { generateSecretString: { passwordLength: 32, excludePunctuation: true } });
      queue.grantSendMessages(ingress);
      secret.grantRead(ingress);
      ingress.addEnvironment(envName(name, 'QUEUE_URL'), queue.queueUrl);
      ingress.addEnvironment(envName(name, 'SECRET_ARN'), secret.secretArn);
      consumer.addEventSource(new SqsEventSource(queue, { maxConcurrency: PROVIDERS[name].maxConcurrency, reportBatchItemFailures: true }));
      new CfnOutput(this, `${prefix}QueueUrl`, { value: queue.queueUrl });
      new CfnOutput(this, `${prefix}DlqArn`, { value: dlq.queueArn });
      new CfnOutput(this, `${prefix}SecretArn`, { value: secret.secretArn });
    });

    const api = new HttpApi(this, 'Api', { createDefaultStage: false });
    const integration = new HttpLambdaIntegration('IngressIntegration', ingress);
    const authorizer = this.node.tryGetContext('publicIntake') === 'true' ? undefined : new HttpIamAuthorizer();
    const routes = PROVIDER_NAMES.flatMap((name) => api.addRoutes({ path: `/webhooks/${name}`, methods: [HttpMethod.POST], integration, authorizer }));
    const stage = new CfnStage(this, 'Stage', {
      apiId: api.apiId,
      stageName: '$default',
      autoDeploy: true,
      routeSettings: Object.fromEntries(PROVIDER_NAMES.map((name) => [`POST /webhooks/${name}`, {
        ThrottlingRateLimit: PROVIDERS[name].rateLimit,
        ThrottlingBurstLimit: PROVIDERS[name].burstLimit
      }]))
    });
    routes.forEach((route) => stage.node.addDependency(route));

    new CfnOutput(this, 'WebhookUrl', { value: `${api.apiEndpoint}/webhooks/`, description: 'Append stripe or github' });
    new CfnOutput(this, 'DeliveriesTable', { value: deliveries.tableName });
  }
}
