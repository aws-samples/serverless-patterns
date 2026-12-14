import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';

const ALIAS = 'live';
const SDK_TIMEOUT = sfn.Timeout.duration(cdk.Duration.seconds(30));
// Transient AWS Lambda errors only; any other error goes straight to the failure path
const LAMBDA_TRANSIENT = ['States.Timeout', 'Lambda.ServiceException', 'Lambda.AWSLambdaException',
  'Lambda.SdkClientException', 'Lambda.TooManyRequestsException'];

// Demo application. The smoke test passes only when HEALTHY is "true", so a bad version can be
// published by changing one environment variable. AWS_LAMBDA_FUNCTION_VERSION is set by the runtime.
const APP_CODE = `exports.handler = async () => ({
  ok: process.env.HEALTHY === 'true',
  version: process.env.AWS_LAMBDA_FUNCTION_VERSION,
  release: process.env.RELEASE,
});`;

export class LambdaVersionEventsSfnAliasPromotionStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Application function, version 1 and the alias. After the first deploy the workflow moves the alias.
    const fnLogGroup = new logs.LogGroup(this, 'FunctionLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const fn = new lambda.Function(this, 'AppFunction', {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: 'index.handler',
      code: lambda.Code.fromInline(APP_CODE),
      timeout: cdk.Duration.seconds(10),
      environment: { HEALTHY: 'true', RELEASE: 'r1' },
      logGroup: fnLogGroup,
    });
    // Fixed logical id: a later cdk deploy does not publish a new version or move the alias back
    const initialVersion = new lambda.Version(this, 'InitialVersion', { lambda: fn, removalPolicy: cdk.RemovalPolicy.DESTROY });
    const alias = new lambda.Alias(this, 'LiveAlias', { aliasName: ALIAS, version: initialVersion });

    const topic = new sns.Topic(this, 'NotificationTopic', { enforceSSL: true });

    // Failure path: publish the reason to Amazon SNS, then end in a Fail state
    const notify = tasks.SnsPublish.jsonata(this, 'NotifyNotPromoted', {
      topic,
      subject: 'AWS Lambda version not promoted',
      message: sfn.TaskInput.fromText(
        `{% 'Version ' & $version & ' of ${fn.functionName} was not promoted to the ${ALIAS} alias. ' & $failError & ': ' & $failCause %}`),
      taskTimeout: SDK_TIMEOUT,
    });
    notify.addRetry({ errors: ['States.Timeout', 'SNS.InternalErrorException', 'SNS.ThrottledException'], interval: cdk.Duration.seconds(5), maxAttempts: 3 });
    notify.next(sfn.Fail.jsonata(this, 'NotPromoted', { error: '{% $failError %}', cause: '{% $failCause %}' }));
    const toNotify = {
      errors: ['States.ALL'],
      assign: {
        failError: '{% $states.errorOutput.Error %}',
        failCause: "{% $exists($states.errorOutput.Cause) ? $substring($states.errorOutput.Cause, 0, 500) : '' %}",
      },
    };

    // Move the alias. RevisionId makes the update fail if the alias changed after GetAlias.
    const updateAlias = tasks.CallAwsService.jsonata(this, 'UpdateAlias', {
      service: 'lambda',
      action: 'updateAlias',
      parameters: { FunctionName: fn.functionName, Name: ALIAS, FunctionVersion: '{% $version %}', RevisionId: '{% $aliasRevision %}' },
      iamAction: 'lambda:UpdateAlias',
      // The Service Authorization Reference lists only the function resource type for UpdateAlias and GetAlias
      iamResources: [fn.functionArn],
      taskTimeout: SDK_TIMEOUT,
      outputs: { result: 'promoted', functionVersion: '{% $states.result.FunctionVersion %}', previousVersion: '{% $aliasVersion %}' },
    });
    updateAlias.addRetry({ errors: LAMBDA_TRANSIENT, interval: cdk.Duration.seconds(2), maxAttempts: 3 });
    updateAlias.next(sfn.Succeed.jsonata(this, 'Promoted'));

    const smokeFailed = sfn.Pass.jsonata(this, 'SmokeTestFailed', {
      assign: { failError: 'SmokeTestFailed', failCause: "{% 'The version returned ' & $string($smokePayload) %}" },
    }).next(notify);

    // Smoke test: invoke the exact new version (qualified ARN built from this function's ARN).
    // A CustomState because LambdaInvoke takes a fixed function, and the version is only known at run time.
    const smokeTest = new sfn.CustomState(this, 'SmokeTest', {
      stateJson: {
        Type: 'Task',
        Resource: `arn:${this.partition}:states:::lambda:invoke`,
        Arguments: { FunctionName: `{% '${fn.functionArn}:' & $version %}`, Payload: { check: 'smoke' } },
        TimeoutSeconds: 30,
        Assign: { smokePayload: '{% $states.result.Payload %}' },
      },
    });
    smokeTest.addRetry({ errors: LAMBDA_TRANSIENT, interval: cdk.Duration.seconds(2), maxAttempts: 3 });
    smokeTest.addCatch(notify, toNotify);
    smokeTest.next(new sfn.Choice(this, 'SmokeTestPassed?', { queryLanguage: sfn.QueryLanguage.JSONATA })
      .when(sfn.Condition.jsonata('{% $type($smokePayload) = "object" and $smokePayload.ok = true %}'), updateAlias)
      .otherwise(smokeFailed));

    // Read the alias first: events can arrive twice or out of order, so only a higher version is promoted
    const getAlias = tasks.CallAwsService.jsonata(this, 'GetAlias', {
      service: 'lambda',
      action: 'getAlias',
      parameters: { FunctionName: fn.functionName, Name: ALIAS },
      iamAction: 'lambda:GetAlias',
      iamResources: [fn.functionArn],
      taskTimeout: SDK_TIMEOUT,
      assign: { aliasVersion: '{% $states.result.FunctionVersion %}', aliasRevision: '{% $states.result.RevisionId %}' },
    });
    getAlias.addRetry({ errors: LAMBDA_TRANSIENT, interval: cdk.Duration.seconds(2), maxAttempts: 3 });
    getAlias.addCatch(notify, toNotify);
    getAlias.next(new sfn.Choice(this, 'NewerThanAlias?', { queryLanguage: sfn.QueryLanguage.JSONATA })
      // A ternary, so $number() never sees a non-numeric alias version such as $LATEST
      .when(sfn.Condition.jsonata('{% $contains($aliasVersion, /^[0-9]+$/) ? $number($version) > $number($aliasVersion) : true %}'), smokeTest)
      .otherwise(sfn.Succeed.jsonata(this, 'NotNewer', {
        outputs: { result: 'skipped', functionVersion: '{% $version %}', aliasVersion: '{% $aliasVersion %}' },
      })));
    // Another execution moved the alias between GetAlias and UpdateAlias: read it again and compare again
    updateAlias.addCatch(getAlias, { errors: ['Lambda.PreconditionFailedException'] });
    updateAlias.addCatch(notify, toNotify);

    // Take the version from resources[0] only when it is a qualified ARN of this function. Pass and Choice
    // states cannot catch errors, so no expression here may evaluate to undefined.
    const readEvent = sfn.Pass.jsonata(this, 'ReadVersion', {
      assign: {
        version: `{% ($r := $states.input.resources[0]; $p := '${fn.functionArn}:';
          $type($r) = 'string' and $substring($r, 0, $length($p)) = $p ? $substring($r, $length($p)) : '') %}`,
        aliasVersion: '', aliasRevision: '', smokePayload: null, failError: '', failCause: '',
      },
    });
    readEvent.next(new sfn.Choice(this, 'PublishedVersion?', { queryLanguage: sfn.QueryLanguage.JSONATA })
      .when(sfn.Condition.jsonata('{% $contains($version, /^[0-9]+$/) %}'), getAlias)
      .otherwise(sfn.Succeed.jsonata(this, 'NotAVersion', {
        outputs: { result: 'ignored', resource: "{% $exists($states.input.resources[0]) ? $string($states.input.resources[0]) : '' %}" },
      })));

    const smLogGroup = new logs.LogGroup(this, 'StateMachineLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    // Errors only, without execution data. The AWS CDK adds the Amazon CloudWatch Logs delivery actions on "*",
    // which is what AWS Step Functions log delivery needs.
    const stateMachine = new sfn.StateMachine(this, 'PromotionStateMachine', {
      queryLanguage: sfn.QueryLanguage.JSONATA,
      definitionBody: sfn.DefinitionBody.fromChainable(readEvent),
      timeout: cdk.Duration.minutes(5),
      logs: { destination: smLogGroup, level: sfn.LogLevel.ERROR, includeExecutionData: false },
    });
    // The smoke test may invoke only qualified ARNs of this function (versions and aliases), and nothing else
    stateMachine.addToRolePolicy(new iam.PolicyStatement({ actions: ['lambda:InvokeFunction'], resources: [`${fn.functionArn}:*`] }));

    // One role for both rule targets. The rule names are generated by AWS CloudFormation and the rules reference
    // this role, so the trust policy allows the rules of this account and Region instead of two exact rule ARNs.
    const eventsRole = new iam.Role(this, 'EventsTargetRole', {
      assumedBy: new iam.ServicePrincipal('events.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'events', resource: 'rule', resourceName: '*' }) },
        },
      }),
    });

    // Default bus: a version of this function became Active after PublishVersion.
    // No dead-letter queue on either target, to keep the pattern at four services. A lost event leaves the alias
    // where it was, and the next published version, or a manual execution with the event, promotes again.
    const activatedRule = new events.Rule(this, 'VersionActivatedRule', {
      eventPattern: {
        source: ['aws.lambda'],
        detailType: ['Event Function Version Activated'],
        resources: events.Match.prefix(`${fn.functionArn}:`),
        detail: { action: ['PublishVersion'] },
      },
      targets: [new targets.SfnStateMachine(stateMachine, { role: eventsRole, retryAttempts: 4, maxEventAge: cdk.Duration.hours(1) })],
    });

    // Failed activations and failed updates of this function go straight to the topic (role-based, no topic policy grant).
    // This target keeps the Amazon EventBridge default retry policy (24 hours, up to 185 attempts).
    const failureRule = new events.Rule(this, 'VersionFailureRule', {
      eventPattern: {
        source: ['aws.lambda'],
        detailType: ['Event Function Version Activation Failed', 'Event Function Version Update Failed'],
        resources: events.Match.prefix(`${fn.functionArn}:`),
      },
      targets: [new targets.SnsTopic(topic, { role: eventsRole })],
    });
    // Create the rules after the alias, so the event for version 1 at deploy time either arrives before
    // the rule exists or finds the alias already on version 1 and is skipped
    activatedRule.node.addDependency(alias);
    failureRule.node.addDependency(alias);

    new cdk.CfnOutput(this, 'FunctionName', { value: fn.functionName });
    new cdk.CfnOutput(this, 'StateMachineArn', { value: stateMachine.stateMachineArn });
    new cdk.CfnOutput(this, 'NotificationTopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'FailureRuleName', { value: failureRule.ruleName });
    new cdk.CfnOutput(this, 'FunctionLogGroupName', { value: fnLogGroup.logGroupName });
    new cdk.CfnOutput(this, 'StateMachineLogGroupName', { value: smLogGroup.logGroupName });
  }
}
