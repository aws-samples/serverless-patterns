import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as sqs from 'aws-cdk-lib/aws-sqs';

const APPROVAL_TIMEOUT = Duration.hours(1); // an unanswered request ends the execution in a Fail state
const POLL_SECONDS = 10; // pause between ListMessageMoveTasks calls
const MAX_POLLS = 60; // bounds the loop (about 10 minutes plus call time) so a stuck task cannot loop forever
const CALL_TIMEOUT = sfn.Timeout.duration(Duration.seconds(30)); // SDK integrations have no timeout unless one is set

export class SqsDlqRedriveSfnStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // Redrive speed in messages per second (the API accepts 1 to 500). Set with -c maxMessagesPerSecond=<n>.
    const maxPerSecond = Number(this.node.tryGetContext('maxMessagesPerSecond') ?? 5);
    if (!Number.isInteger(maxPerSecond) || maxPerSecond < 1 || maxPerSecond > 500) {
      throw new Error('maxMessagesPerSecond must be an integer from 1 to 500');
    }

    // --- Amazon SQS: StartMessageMoveTask only accepts a queue that is the dead-letter queue of another SQS queue.
    const dlq = new sqs.Queue(this, 'DeadLetterQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const sourceQueue = new sqs.Queue(this, 'SourceQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: Duration.seconds(5), // short, so the Testing steps can fail messages quickly
      deadLetterQueue: { queue: dlq, maxReceiveCount: 2 },
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // --- Amazon SQS: the approval inbox. The workflow puts the approval request, with the task token, in this queue.
    // Retention is longer than the approval timeout; anyone who can receive from this queue can read the token. The token
    // is also in the parameters that Step Functions records in the execution history (states:GetExecutionHistory).
    const approvalInbox = new sqs.Queue(this, 'ApprovalInbox', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.hours(2),
      removalPolicy: RemovalPolicy.DESTROY,
    });

    // --- AWS Step Functions (JSONata). Variables: $task is the latest ListMessageMoveTasks entry, $polls the loop count.
    const requestApproval = tasks.SqsSendMessage.jsonata(this, 'RequestApproval', {
      queue: approvalInbox,
      messageBody: sfn.TaskInput.fromObject({
        taskToken: '{% $states.context.Task.Token %}',
        execution: '{% $states.context.Execution.Id %}',
        message: `Approve to move the messages of ${dlq.queueName} back to ${sourceQueue.queueName} at most ${maxPerSecond} per second.`,
        deadLetterQueue: dlq.queueName,
        sourceQueue: sourceQueue.queueName,
        maxMessagesPerSecond: maxPerSecond,
      }),
      integrationPattern: sfn.IntegrationPattern.WAIT_FOR_TASK_TOKEN,
      taskTimeout: sfn.Timeout.duration(APPROVAL_TIMEOUT),
    });

    // No retry here: a repeated call after a lost response would fail because one move task may be active per queue.
    const startMoveTask = tasks.CallAwsService.jsonata(this, 'StartMoveTask', {
      service: 'sqs',
      action: 'startMessageMoveTask',
      iamAction: 'sqs:StartMessageMoveTask',
      iamResources: [dlq.queueArn],
      additionalIamStatements: [
        new iam.PolicyStatement({
          actions: ['sqs:ReceiveMessage', 'sqs:DeleteMessage', 'sqs:GetQueueAttributes'],
          resources: [dlq.queueArn],
        }),
        new iam.PolicyStatement({ actions: ['sqs:SendMessage'], resources: [sourceQueue.queueArn] }),
      ],
      // No DestinationArn: SQS returns each message to the queue it was dead-lettered from.
      parameters: { SourceArn: dlq.queueArn, MaxNumberOfMessagesPerSecond: maxPerSecond },
      taskTimeout: CALL_TIMEOUT,
      assign: { polls: 0 },
    });

    const wait = sfn.Wait.jsonata(this, 'WaitBeforePoll', { time: sfn.WaitTime.duration(Duration.seconds(POLL_SECONDS)) });

    const listMoveTasks = tasks.CallAwsService.jsonata(this, 'GetMoveTaskStatus', {
      service: 'sqs',
      action: 'listMessageMoveTasks',
      iamAction: 'sqs:ListMessageMoveTasks',
      iamResources: [dlq.queueArn],
      parameters: { SourceArn: dlq.queueArn, MaxResults: 1 }, // MaxResults 1 returns the most recent task
      taskTimeout: CALL_TIMEOUT,
      assign: {
        polls: '{% $polls + 1 %}',
        task: '{% $exists($states.result.Results[0]) ? $states.result.Results[0] : {} %}',
      },
    });
    // States.TaskFailed below is a wildcard that also matches States.Permissions, so this entry comes first and keeps a permission error from being retried.
    listMoveTasks.addRetry({ errors: ['States.Permissions'], maxAttempts: 0 });
    listMoveTasks.addRetry({ errors: ['States.TaskFailed'], interval: Duration.seconds(2), maxAttempts: 3, backoffRate: 2 });

    // A failed or timed out call on the way ends in the RedriveNotCompleted Fail state with the status and reason in its cause.
    // States.ALL (not States.TaskFailed) so that States.Timeout and States.Permissions are caught too.
    const callFailed = (status: string) => ({
      errors: ['States.ALL'],
      assign: { task: { Status: status, FailureReason: "{% $states.errorOutput.Error & ': ' & $states.errorOutput.Cause %}" } },
    });

    const notApproved = sfn.Fail.jsonata(this, 'NotApproved', {
      error: 'NotApproved',
      cause: "{% 'The redrive was not approved: ' & $approvalError %}",
    });
    const notCompleted = sfn.Fail.jsonata(this, 'RedriveNotCompleted', {
      error: 'RedriveNotCompleted',
      cause: "{% 'Last move task status: ' & ($exists($task.Status) ? $task.Status : 'UNKNOWN') & ($exists($task.FailureReason) ? ', reason: ' & $task.FailureReason : '') %}",
    });

    requestApproval.addCatch(notApproved, { // rejection, timeout or a failed send
      errors: ['States.ALL'],
      assign: { approvalError: "{% $states.errorOutput.Error & ': ' & $states.errorOutput.Cause %}" },
    });
    startMoveTask.addCatch(notCompleted, callFailed('START_NOT_CONFIRMED')); // after a timeout the task may have started
    listMoveTasks.addCatch(notCompleted, callFailed('STATUS_UNKNOWN'));

    const stillRunning = sfn.Condition.jsonata(
      `{% $polls < ${MAX_POLLS} and ($not($exists($task.Status)) or $task.Status in ['RUNNING', 'CANCELLING']) %}`);
    const definition = requestApproval.next(startMoveTask).next(wait).next(listMoveTasks).next(
      new sfn.Choice(this, 'MoveTaskRunning?', { queryLanguage: sfn.QueryLanguage.JSONATA })
        .when(stillRunning, wait)
        .otherwise(new sfn.Choice(this, 'Completed?', { queryLanguage: sfn.QueryLanguage.JSONATA })
          // The execution output is the last move task, as returned by ListMessageMoveTasks.
          .when(sfn.Condition.jsonata("{% $task.Status = 'COMPLETED' %}"),
            sfn.Succeed.jsonata(this, 'RedriveCompleted', { outputs: '{% $task %}' }))
          .otherwise(notCompleted)));

    const logGroup = new logs.LogGroup(this, 'StateMachineLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const stateMachine = new sfn.StateMachine(this, 'RedriveWorkflow', {
      queryLanguage: sfn.QueryLanguage.JSONATA,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      // A standard workflow is required for .waitForTaskToken. ERROR level without execution data keeps the task token
      // out of the logs. The log delivery actions that CDK adds to the role need Resource * (CloudWatch Logs requires it).
      logs: { destination: logGroup, level: sfn.LogLevel.ERROR, includeExecutionData: false },
    });

    // --- Amazon CloudWatch alarm on the dead-letter queue, routed to the workflow by Amazon EventBridge.
    // The rule fires only on the transition to ALARM, so send messages after the deploy.
    const alarm = new cloudwatch.Alarm(this, 'DeadLetterQueueAlarm', {
      metric: dlq.metricApproximateNumberOfMessagesVisible({ period: Duration.minutes(1), statistic: 'Maximum' }),
      threshold: 1,
      evaluationPeriods: 1,
      comparisonOperator: cloudwatch.ComparisonOperator.GREATER_THAN_OR_EQUAL_TO_THRESHOLD,
      treatMissingData: cloudwatch.TreatMissingData.NOT_BREACHING,
    });
    // The rule's role may only start this workflow. Its trust policy names the account and, as a wildcard,
    // the rules of this account and Region: the rule's own ARN would make the role and the rule depend on each other.
    const ruleRole = new iam.Role(this, 'RuleTargetRole', {
      assumedBy: new iam.ServicePrincipal('events.amazonaws.com', {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': `arn:${this.partition}:events:${this.region}:${this.account}:rule/*` },
        },
      }),
    });
    stateMachine.grantStartExecution(ruleRole);
    const ruleDlq = new sqs.Queue(this, 'RuleDeliveryFailures', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    new events.Rule(this, 'AlarmToWorkflow', {
      eventPattern: {
        source: ['aws.cloudwatch'],
        detailType: ['CloudWatch Alarm State Change'],
        resources: [alarm.alarmArn],
        detail: { state: { value: ['ALARM'] } },
      },
      targets: [new targets.SfnStateMachine(stateMachine, { role: ruleRole, deadLetterQueue: ruleDlq })],
    });

    new CfnOutput(this, 'StateMachineArn', { value: stateMachine.stateMachineArn });
    new CfnOutput(this, 'SourceQueueUrl', { value: sourceQueue.queueUrl });
    new CfnOutput(this, 'DeadLetterQueueUrl', { value: dlq.queueUrl });
    new CfnOutput(this, 'ApprovalInboxUrl', { value: approvalInbox.queueUrl });
    new CfnOutput(this, 'AlarmName', { value: alarm.alarmName });
    new CfnOutput(this, 'StateMachineLogGroup', { value: logGroup.logGroupName });
  }
}
