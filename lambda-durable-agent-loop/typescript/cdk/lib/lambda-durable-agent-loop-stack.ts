import { join } from 'path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import { ManagedPolicy, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Alias, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

export class LambdaDurableAgentLoopStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // AWS managed policy for durable functions: checkpoints and CloudWatch Logs
    const role = new Role(this, 'AgentRole', {
      assumedBy: new ServicePrincipal('lambda.amazonaws.com'),
      managedPolicies: [ManagedPolicy.fromAwsManagedPolicyName('service-role/AWSLambdaBasicDurableExecutionRolePolicy')]
    });

    // NodejsFunction bundles src/handler.ts with esbuild. durableConfig turns the function into a durable function.
    const agent = new NodejsFunction(this, 'AgentFunction', {
      runtime: Runtime.NODEJS_24_X,
      entry: join(__dirname, '..', 'src', 'handler.ts'),
      role,
      timeout: Duration.minutes(1),
      // The run's total time limit and how long Lambda keeps its history
      durableConfig: { executionTimeout: Duration.hours(2), retentionPeriod: Duration.days(7) },
      logGroup: new LogGroup(this, 'AgentLogs', { retention: RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY })
    });

    // Durable functions are invoked by version or alias, not $LATEST
    const alias = new Alias(this, 'AgentLive', { aliasName: 'live', version: agent.currentVersion });

    new CfnOutput(this, 'AgentAliasArn', { value: alias.functionArn, description: 'Invoke this qualified ARN' });
  }
}
