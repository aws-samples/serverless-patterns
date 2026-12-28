import * as path from 'node:path';
import * as cdk from 'aws-cdk-lib';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as ecrAssets from 'aws-cdk-lib/aws-ecr-assets';
import * as ecs from 'aws-cdk-lib/aws-ecs';
import * as ecsPatterns from 'aws-cdk-lib/aws-ecs-patterns';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as sqs from 'aws-cdk-lib/aws-sqs';
import type { Construct } from 'constructs';

const SERVICES = path.join(__dirname, '..', 'src');

class FargateSnsSqsS3Stack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'public', subnetType: ec2.SubnetType.PUBLIC }],
    });
    const cluster = new ecs.Cluster(this, 'Cluster', { vpc });

    // objects outlive the 4-day queue retention, so a message never points to a deleted payload
    const bucket = new s3.Bucket(this, 'PayloadBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ expiration: cdk.Duration.days(7) }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    const topic = new sns.Topic(this, 'OrderTopic', { enforceSSL: true });

    const orders = new ecsPatterns.ApplicationLoadBalancedFargateService(this, 'OrderService', {
      cluster,
      cpu: 256,
      memoryLimitMiB: 512,
      desiredCount: 1,
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true },
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
      assignPublicIp: true,
      taskSubnets: { subnetType: ec2.SubnetType.PUBLIC },
      taskImageOptions: {
        image: ecs.ContainerImage.fromAsset(path.join(SERVICES, 'order-service'), {
          platform: ecrAssets.Platform.LINUX_ARM64,
        }),
        containerPort: 8080,
        environment: {
          AWS_REGION: this.region,
          TOPIC_ARN: topic.topicArn,
          BUCKET_NAME: bucket.bucketName,
        },
        logDriver: ecs.LogDrivers.awsLogs({
          streamPrefix: 'order-service',
          logGroup: new logs.LogGroup(this, 'OrderServiceLogGroup', {
            retention: logs.RetentionDays.ONE_WEEK,
            removalPolicy: cdk.RemovalPolicy.DESTROY,
          }),
        }),
      },
    });
    orders.targetGroup.configureHealthCheck({ path: '/health' });
    orders.targetGroup.setAttribute('deregistration_delay.timeout_seconds', '30');

    topic.grantPublish(orders.taskDefinition.taskRole);

    orders.taskDefinition.taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:PutObject'],
      resources: [bucket.arnForObjects('orderplaced/*')],
    }));

    const deadLetter = new sqs.Queue(this, 'DeadLetterQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(4),
    });
    const queue = new sqs.Queue(this, 'NotificationQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(4),
      deadLetterQueue: { queue: deadLetter, maxReceiveCount: 3 },
    });

    // the library parses the sqs body as the event, so it must not be wrapped in the sns envelope
    topic.addSubscription(new subscriptions.SqsSubscription(queue, { rawMessageDelivery: true }));

    const logGroup = new logs.LogGroup(this, 'NotificationServiceLogGroup', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const task = new ecs.FargateTaskDefinition(this, 'NotificationTask', {
      cpu: 256,
      memoryLimitMiB: 512,
      runtimePlatform: {
        cpuArchitecture: ecs.CpuArchitecture.ARM64,
        operatingSystemFamily: ecs.OperatingSystemFamily.LINUX,
      },
    });
    task.addContainer('notification-service', {
      image: ecs.ContainerImage.fromAsset(path.join(SERVICES, 'notification-service'), {
        platform: ecrAssets.Platform.LINUX_ARM64,
      }),
      environment: {
        AWS_REGION: this.region,
        QUEUE_URL: queue.queueUrl,
        BUCKET_NAME: bucket.bucketName,
      },
      logging: ecs.LogDrivers.awsLogs({ streamPrefix: 'notification-service', logGroup }),
    });

    new ecs.FargateService(this, 'NotificationService', {
      cluster,
      taskDefinition: task,
      desiredCount: 1,
      minHealthyPercent: 100,
      circuitBreaker: { rollback: true },
      assignPublicIp: true,
      vpcSubnets: { subnetType: ec2.SubnetType.PUBLIC },
    });

    queue.grantConsumeMessages(task.taskRole);
    task.taskRole.addToPrincipalPolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject'],
      resources: [bucket.arnForObjects('orderplaced/*')],
    }));

    new cdk.CfnOutput(this, 'OrderApiUrl', { value: `http://${orders.loadBalancer.loadBalancerDnsName}` });
    new cdk.CfnOutput(this, 'OrderTopicArn', { value: topic.topicArn });
    new cdk.CfnOutput(this, 'PayloadBucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'DeadLetterQueueUrl', { value: deadLetter.queueUrl });
    new cdk.CfnOutput(this, 'NotificationServiceLogGroupName', { value: logGroup.logGroupName });
  }
}

export { FargateSnsSqsS3Stack };
