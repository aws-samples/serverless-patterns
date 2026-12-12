import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { WebhookIngressStack } from '../lib/webhook-ingress-stack';

const template = Template.fromStack(new WebhookIngressStack(new App(), 'TestStack'));
const publicTemplate = Template.fromStack(new WebhookIngressStack(new App({ context: { publicIntake: 'true' } }), 'PublicStack'));
const policies = Object.entries(template.findResources('AWS::IAM::Policy'));
const asArray = (value: string | string[]): string[] => [value].flat();
const actionsOf = (functionName: string): string[] => policies
  .filter(([logicalId]) => logicalId.startsWith(`${functionName}ServiceRoleDefaultPolicy`))
  .flatMap(([, policy]) => policy.Properties.PolicyDocument.Statement)
  .flatMap((statement) => asArray(statement.Action));

describe('WebhookIngressStack', () => {
  it('requires AWS_IAM on both routes by default and opens them only with publicIntake', () => {
    template.allResourcesProperties('AWS::ApiGatewayV2::Route', { AuthorizationType: 'AWS_IAM' });
    publicTemplate.allResourcesProperties('AWS::ApiGatewayV2::Route', { AuthorizationType: 'NONE' });
  });

  it('has one HTTP API with a throttled POST route for each provider and no function URL', () => {
    template.resourceCountIs('AWS::Lambda::Url', 0);
    template.resourceCountIs('AWS::ApiGatewayV2::Route', 2);
    template.hasResourceProperties('AWS::ApiGatewayV2::Stage', {
      RouteSettings: {
        'POST /webhooks/stripe': { ThrottlingRateLimit: 100, ThrottlingBurstLimit: 200 },
        'POST /webhooks/github': { ThrottlingRateLimit: 25, ThrottlingBurstLimit: 50 }
      }
    });
  });

  it('gives each provider a queue with a dead-letter queue, and a capped consumer that reports partial failures', () => {
    template.resourceCountIs('AWS::SQS::Queue', 4);
    template.resourcePropertiesCountIs('AWS::SQS::Queue', { RedrivePolicy: { maxReceiveCount: { Ref: 'MaxReceiveCount' }, deadLetterTargetArn: Match.anyValue() }, VisibilityTimeout: 180 }, 2);
    template.hasParameter('MaxReceiveCount', { Type: 'Number', Default: 5 });
    template.resourcePropertiesCountIs('AWS::SQS::Queue', { MessageRetentionPeriod: 1209600 }, 2);
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', { ScalingConfig: { MaximumConcurrency: 5 }, FunctionResponseTypes: ['ReportBatchItemFailures'] });
    template.hasResourceProperties('AWS::Lambda::EventSourceMapping', { ScalingConfig: { MaximumConcurrency: 2 }, FunctionResponseTypes: ['ReportBatchItemFailures'] });
  });

  it('creates generated signing secrets and keeps their values out of function environments', () => {
    template.resourceCountIs('AWS::SecretsManager::Secret', 2);
    expect(JSON.stringify(template.findResources('AWS::Lambda::Function'))).not.toContain('resolve:secretsmanager');
  });

  it('expires idempotency records', () => {
    template.hasResourceProperties('AWS::DynamoDB::Table', { KeySchema: [{ AttributeName: 'id', KeyType: 'HASH' }], TimeToLiveSpecification: { AttributeName: 'expiration', Enabled: true } });
  });

  it.each([
    ['Ingress', ['dynamodb:DeleteItem', 'dynamodb:GetItem', 'dynamodb:PutItem', 'dynamodb:UpdateItem', 'secretsmanager:DescribeSecret', 'secretsmanager:GetSecretValue', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl', 'sqs:SendMessage']],
    ['Consumer', ['dynamodb:GetItem', 'dynamodb:UpdateItem', 'sqs:ChangeMessageVisibility', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes', 'sqs:GetQueueUrl', 'sqs:ReceiveMessage']]
  ])('gives %s exactly these actions', (name, expected) => {
    expect([...new Set(actionsOf(name))].sort()).toEqual(expected);
  });

  it('has no wildcard resource in any policy', () => {
    expect(JSON.stringify(policies)).not.toContain('"Resource":"*"');
  });
});
