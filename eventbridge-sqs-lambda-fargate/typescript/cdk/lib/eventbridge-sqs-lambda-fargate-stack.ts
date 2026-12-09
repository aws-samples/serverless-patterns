import * as path from 'path';
import { CfnOutput, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as appscaling from 'aws-cdk-lib/aws-applicationautoscaling';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import { SqsEventSource } from 'aws-cdk-lib/aws-lambda-event-sources';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import { Construct } from 'constructs';

/**
 * The size split.
 *
 * This single number decides which consumer runs a job. Jobs at or below it go
 * to the Lambda lane; anything larger goes to the Fargate lane. It lives here,
 * in the infrastructure, rather than inside a function, so the boundary is
 * visible without reading any application code.
 *
 * 100 MiB is a deliberately conservative default. Pick your own by asking where
 * a job stops fitting comfortably inside a Lambda invocation: Lambda allows up
 * to 10,240 MB of memory, 10,240 MB of ephemeral `/tmp` storage and a timeout
 * of 1,800 seconds, so a job that must stream tens of gigabytes or hold a
 * worker for hours belongs on Fargate however the code is written.
 */
export const SIZE_SPLIT_BYTES = 100 * 1024 * 1024;

/** Events are routed on this source and detail type. */
const EVENT_SOURCE = 'jobs.ingest';
const EVENT_DETAIL_TYPE = 'job.submitted';

/**
 * How long the Lambda consumer may run. The queue's visibility timeout is set
 * to six times this value, which is the AWS guidance for an SQS event source:
 * the extra time lets Lambda retry a batch if the function is throttled while
 * processing a previous one. Lambda also requires the function timeout to be no
 * greater than the queue's visibility timeout.
 */
const SMALL_JOB_TIMEOUT = Duration.seconds(30);

/**
 * How long a Fargate job may hold a message before Amazon SQS hands it to
 * another task. Raise this above the slowest job you expect to run.
 */
const LARGE_JOB_VISIBILITY_TIMEOUT = Duration.minutes(30);

export class EventbridgeSqsLambdaFargateStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // ---------------------------------------------------------------------
    // The bus
    //
    // Producers publish job events here. This pattern starts at the bus and
    // deliberately does not include a producer: any PutEvents caller works,
    // including the relay in the `dynamodb-streams-to-eventbridge-outbox-pattern`
    // pattern. The bus name includes the stack name so two copies of this
    // pattern can run side by side in one account and Region.
    // ---------------------------------------------------------------------
    const bus = new events.EventBus(this, 'JobBus', {
      eventBusName: `${this.stackName}-jobs`,
    });

    // ---------------------------------------------------------------------
    // Lane 1: short jobs -> Amazon SQS -> AWS Lambda
    // ---------------------------------------------------------------------

    // Messages that fail repeatedly land here instead of being retried forever.
    const smallJobDlq = new sqs.Queue(this, 'SmallJobDlq', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });

    const smallJobQueue = new sqs.Queue(this, 'SmallJobQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // Six times the function timeout, per the AWS guidance for SQS event sources.
      visibilityTimeout: Duration.seconds(SMALL_JOB_TIMEOUT.toSeconds() * 6),
      // AWS recommends at least 5 for a queue read by Lambda, so a throttled or
      // briefly failing function gets several attempts before a message is
      // treated as poison.
      deadLetterQueue: { queue: smallJobDlq, maxReceiveCount: 5 },
    });

    const smallJobLogs = new logs.LogGroup(this, 'SmallJobLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const smallJobFunction = new lambda.Function(this, 'SmallJobFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'lambda')),
      timeout: SMALL_JOB_TIMEOUT,
      memorySize: 512,
      logGroup: smallJobLogs,
      environment: {
        SIZE_SPLIT_BYTES: String(SIZE_SPLIT_BYTES),
      },
    });

    // The event source mapping is where the Lambda lane is tuned.
    smallJobFunction.addEventSource(
      new SqsEventSource(smallJobQueue, {
        // Up to ten messages per invocation.
        batchSize: 10,
        // Cap how many invocations the mapping runs at once, so a burst of jobs
        // can't consume the account's whole concurrency pool and throttle other
        // functions. Valid range is 2 to 1000.
        maxConcurrency: 5,
        // Return only the messages that actually failed. Without this, one bad
        // message makes the whole batch visible again and the successful
        // messages get processed a second time.
        reportBatchItemFailures: true,
      })
    );

    // ---------------------------------------------------------------------
    // Lane 2: oversize jobs -> Amazon SQS -> AWS Fargate
    // ---------------------------------------------------------------------

    const largeJobDlq = new sqs.Queue(this, 'LargeJobDlq', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: Duration.days(14),
    });

    const largeJobQueue = new sqs.Queue(this, 'LargeJobQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      visibilityTimeout: LARGE_JOB_VISIBILITY_TIMEOUT,
      deadLetterQueue: { queue: largeJobDlq, maxReceiveCount: 5 },
    });

    // Tasks run in private subnets and reach Amazon SQS through the NAT gateway.
    // One NAT gateway keeps the cost of running this pattern down; a production
    // VPC would use one per Availability Zone, or interface VPC endpoints and no
    // NAT gateway at all.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 1,
    });

    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });

    const largeJobLogs = new logs.LogGroup(this, 'LargeJobLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });

    const taskDefinition = new ecs.FargateTaskDefinition(this, 'LargeJobTask', {
      cpu: 512,
      memoryLimitMiB: 1024,
      // Stated rather than left to the default, so it always matches the
      // architecture the container image below is built for.
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.X86_64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });

    taskDefinition.addContainer('worker', {
      image: ecs.ContainerImage.fromAsset(path.join(__dirname, '..', 'worker'), {
        // Without this, the CDK builds the image for whatever architecture the
        // machine running `cdk deploy` happens to have. On an Apple silicon or
        // Graviton machine that produces an arm64 image, the task above expects
        // x86_64, and the task stops with an exec format error. Pinning the
        // build platform makes the deployment behave the same everywhere.
        platform: ecrAssets.Platform.LINUX_AMD64,
      }),
      logging: ecs.LogDrivers.awsLogs({
        streamPrefix: 'large-job',
        logGroup: largeJobLogs,
      }),
      // Give the worker the longest grace period AWS Fargate allows between
      // SIGTERM and SIGKILL, so a job in progress has time to finish when the
      // service scales in. The default is 30 seconds.
      stopTimeout: Duration.seconds(120),
      environment: {
        QUEUE_URL: largeJobQueue.queueUrl,
        AWS_REGION: this.region,
      },
    });

    // The task role may read and delete from its own queue, and nothing else.
    largeJobQueue.grantConsumeMessages(taskDefinition.taskRole);

    const service = new ecs.FargateService(this, 'LargeJobService', {
      cluster,
      taskDefinition,
      // Nothing is queued at deploy time, so start with no tasks running and
      // let the scaling policies below bring them up. Note that this value is
      // reapplied on every deployment, so deploying while a job is running
      // stops its task.
      desiredCount: 0,
      // The worker polls Amazon SQS outbound. It listens on no port and needs
      // no public IP address or inbound rule.
      assignPublicIp: false,
      vpcSubnets: { subnetType: ec2.SubnetType.PRIVATE_WITH_EGRESS },
      // Fail the deployment as soon as the task can't start, instead of
      // retrying for up to three hours.
      circuitBreaker: { enable: true, rollback: true },
      // This is a queue worker, not a server behind a load balancer: there is
      // no availability to preserve while a deployment replaces its tasks.
      minHealthyPercent: 0,
    });

    // Zero tasks when there is nothing to do, and a small ceiling so a runaway
    // producer can't start an unbounded number of tasks.
    const scaling = service.autoScaleTaskCount({
      minCapacity: 0,
      maxCapacity: 2,
    });

    // Scaling uses a different signal in each direction, because "should I add
    // a task" and "may I remove the last one" are different questions.
    //
    // Scale out on messages waiting to be picked up. A message being processed
    // is not visible, so this counts only work that nothing is working on yet.
    // EXACT_CAPACITY rather than CHANGE_IN_CAPACITY, because this policy can
    // fire more than once for the same backlog. Amazon SQS publishes queue
    // metrics with a lag of several minutes, so the alarm stays in ALARM for a
    // while after a task has actually picked the work up. "Add one task" would
    // run again and over-provision; "make it exactly this many tasks" is
    // idempotent and lands on the same count however often it repeats.
    scaling.scaleOnMetric('ScaleOutOnWaitingMessages', {
      metric: largeJobQueue.metricApproximateNumberOfMessagesVisible(),
      adjustmentType: appscaling.AdjustmentType.EXACT_CAPACITY,
      scalingSteps: [
        { lower: 1, change: 1 },
        { lower: 5, change: 2 },
      ],
    });

    // Scale in only when nothing is waiting and nothing is still running.
    //
    // ApproximateNumberOfMessagesVisible alone would be wrong here: a task that
    // picks up the last job makes the queue look empty, and the service would
    // scale to zero while the job was still running. Amazon ECS would stop the
    // task mid-job, which is exactly the long job this lane exists to protect.
    // Adding in-flight messages keeps the task alive until the job is done.
    const backlog = new cloudwatch.MathExpression({
      expression: 'visible + inFlight',
      usingMetrics: {
        visible: largeJobQueue.metricApproximateNumberOfMessagesVisible(),
        inFlight: largeJobQueue.metricApproximateNumberOfMessagesNotVisible(),
      },
      period: Duration.minutes(1),
    });

    scaling.scaleOnMetric('ScaleInOnEmptyBacklog', {
      metric: backlog,
      adjustmentType: appscaling.AdjustmentType.CHANGE_IN_CAPACITY,
      cooldown: Duration.minutes(1),
      // Only the lower step changes capacity, so this policy never scales out.
      scalingSteps: [
        { upper: 0, change: -1 },
        { lower: 1, change: 0 },
      ],
    });

    // ---------------------------------------------------------------------
    // The split
    //
    // Two rules on the same bus read the same field, `detail.sizeBytes`, and
    // divide the jobs between the two lanes. EventBridge numeric matching does
    // the comparison, so no code runs to decide which consumer handles a job.
    //
    // The two patterns never both match. Where a size is ambiguous the
    // oversize lane takes it, because Fargate can run a job of any size while
    // Lambda cannot:
    //
    //   - a missing sizeBytes matches through `exists: false`
    //   - a size sent as a JSON string, such as "524288000", matches through
    //     the wildcard; numeric matching only applies to JSON numbers, so
    //     without it a stringified size would match neither rule
    //
    // A null or negative sizeBytes matches neither rule and is not delivered
    // anywhere. Validate the field at the producer rather than relying on a
    // rule to catch it.
    // ---------------------------------------------------------------------
    const smallJobRule = new events.Rule(this, 'SmallJobRule', {
      eventBus: bus,
      description: `Jobs of ${SIZE_SPLIT_BYTES} bytes or fewer run on AWS Lambda`,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: [EVENT_DETAIL_TYPE],
        detail: {
          // Bounded at both ends, so a negative size is not treated as small.
          sizeBytes: [{ numeric: ['>=', 0, '<=', SIZE_SPLIT_BYTES] }],
        },
      },
    });
    smallJobRule.addTarget(new targets.SqsQueue(smallJobQueue));

    const largeJobRule = new events.Rule(this, 'LargeJobRule', {
      eventBus: bus,
      description: `Jobs over ${SIZE_SPLIT_BYTES} bytes, or of unknown size, run on AWS Fargate`,
      eventPattern: {
        source: [EVENT_SOURCE],
        detailType: [EVENT_DETAIL_TYPE],
        detail: {
          sizeBytes: [
            { numeric: ['>', SIZE_SPLIT_BYTES] },
            { exists: false },
            { wildcard: '*' },
          ],
        },
      },
    });
    largeJobRule.addTarget(new targets.SqsQueue(largeJobQueue));

    // ---------------------------------------------------------------------
    // Outputs used by the testing steps in the README
    // ---------------------------------------------------------------------
    new CfnOutput(this, 'EventBusName', {
      description: 'Publish job events to this bus with aws events put-events',
      value: bus.eventBusName,
    });
    new CfnOutput(this, 'SizeSplitBytes', {
      description: 'Jobs at or below this size run on AWS Lambda, larger jobs on AWS Fargate',
      value: String(SIZE_SPLIT_BYTES),
    });
    new CfnOutput(this, 'SmallJobQueueUrl', {
      description: 'Queue drained by the AWS Lambda consumer',
      value: smallJobQueue.queueUrl,
    });
    new CfnOutput(this, 'LargeJobQueueUrl', {
      description: 'Queue drained by the AWS Fargate task',
      value: largeJobQueue.queueUrl,
    });
    new CfnOutput(this, 'SmallJobLogGroup', {
      description: 'CloudWatch log group for the AWS Lambda consumer',
      value: smallJobLogs.logGroupName,
    });
    new CfnOutput(this, 'LargeJobLogGroup', {
      description: 'CloudWatch log group for the AWS Fargate worker',
      value: largeJobLogs.logGroupName,
    });
    new CfnOutput(this, 'ClusterName', {
      description: 'Amazon ECS cluster running the AWS Fargate worker',
      value: cluster.clusterName,
    });
  }
}
