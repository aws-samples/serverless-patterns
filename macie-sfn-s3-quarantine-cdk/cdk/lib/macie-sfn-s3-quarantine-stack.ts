// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0

import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sns_subscriptions from 'aws-cdk-lib/aws-sns-subscriptions';
import * as events from 'aws-cdk-lib/aws-events';
import * as events_targets from 'aws-cdk-lib/aws-events-targets';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as macie from 'aws-cdk-lib/aws-macie';
import * as cr from 'aws-cdk-lib/custom-resources';
import * as path from 'path';

export class MacieSfnS3QuarantineStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Email parameter for SNS notifications
    const notificationEmail = new cdk.CfnParameter(this, 'NotificationEmail', {
      type: 'String',
      description: 'Email address to receive sensitive data finding notifications',
      default: 'security-team@example.com',
    });

    // Source bucket (monitored by Amazon Macie)
    const sourceBucket = new s3.Bucket(this, 'MonitoredBucket', {
      bucketName: `macie-monitored-${cdk.Aws.ACCOUNT_ID}-${cdk.Aws.REGION}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true,
    });

    // Quarantine bucket (where sensitive objects are moved)
    const quarantineBucket = new s3.Bucket(this, 'QuarantineBucket', {
      bucketName: `macie-quarantine-${cdk.Aws.ACCOUNT_ID}-${cdk.Aws.REGION}`,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
      encryption: s3.BucketEncryption.S3_MANAGED,
      versioned: true,
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
    });

    // SNS topic for notifications
    const notificationTopic = new sns.Topic(this, 'FindingNotificationTopic', {
      topicName: 'MacieSensitiveDataFindings',
      displayName: 'Amazon Macie Sensitive Data Findings',
    });

    notificationTopic.addSubscription(
      new sns_subscriptions.EmailSubscription(notificationEmail.valueAsString)
    );

    // Lambda function to quarantine S3 objects
    const quarantineFunction = new lambda.Function(this, 'QuarantineFunction', {
      runtime: lambda.Runtime.PYTHON_3_12,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../src/quarantine-handler')),
      timeout: cdk.Duration.seconds(60),
      environment: {
        QUARANTINE_BUCKET: quarantineBucket.bucketName,
      },
    });

    // Least-privilege S3 access for the function
    // Copy the analyzed version to the quarantine bucket and confirm the copy
    quarantineFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:GetObjectVersion'],
      resources: [sourceBucket.arnForObjects('*')],
    }));
    quarantineFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:PutObject', 's3:PutObjectTagging', 's3:GetObject'],
      resources: [quarantineBucket.arnForObjects('quarantined/*')],
    }));
    // Remove every version and delete marker of the quarantined key from the versioned source bucket
    quarantineFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:ListBucketVersions'],
      resources: [sourceBucket.bucketArn],
    }));
    quarantineFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:DeleteObject', 's3:DeleteObjectVersion'],
      resources: [sourceBucket.arnForObjects('*')],
    }));
    // Tag the source object (medium severity path)
    quarantineFunction.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:PutObjectTagging', 's3:PutObjectVersionTagging'],
      resources: [sourceBucket.arnForObjects('*')],
    }));

    // Step Functions state machine
    // Step 1: Classify severity. Macie severity scores are 1 (Low), 2 (Medium) and 3 (High).
    const classifySeverity = new sfn.Choice(this, 'ClassifySeverity')
      .when(
        sfn.Condition.numberGreaterThanEquals('$.detail.severity.score', 3),
        new sfn.Pass(this, 'HighSeverity', {
          result: sfn.Result.fromObject({ action: 'quarantine', severity: 'HIGH' }),
          resultPath: '$.classification',
        })
      )
      .when(
        sfn.Condition.numberGreaterThanEquals('$.detail.severity.score', 2),
        new sfn.Pass(this, 'MediumSeverity', {
          result: sfn.Result.fromObject({ action: 'tag_and_notify', severity: 'MEDIUM' }),
          resultPath: '$.classification',
        })
      )
      .otherwise(
        new sfn.Pass(this, 'LowSeverity', {
          result: sfn.Result.fromObject({ action: 'notify_only', severity: 'LOW' }),
          resultPath: '$.classification',
        })
      );

    // Step 2: Quarantine the object (move to quarantine bucket)
    const quarantineObject = new tasks.LambdaInvoke(this, 'QuarantineObject', {
      lambdaFunction: quarantineFunction,
      payload: sfn.TaskInput.fromObject({
        'bucketName.$': '$.detail.resourcesAffected.s3Bucket.name',
        's3Object.$': '$.detail.resourcesAffected.s3Object',
        'findingId.$': '$.detail.id',
        'severity.$': '$.detail.severity.description',
      }),
      resultPath: '$.quarantineResult',
    });

    // Step 3: Send SNS notification
    const sendNotification = new tasks.SnsPublish(this, 'SendNotification', {
      topic: notificationTopic,
      subject: sfn.JsonPath.format(
        'Macie Finding: Sensitive data detected [{}]',
        sfn.JsonPath.stringAt('$.detail.severity.description')
      ),
      message: sfn.TaskInput.fromObject({
        'findingId.$': '$.detail.id',
        'findingType.$': '$.detail.type',
        'severity.$': '$.detail.severity.description',
        'bucket.$': '$.detail.resourcesAffected.s3Bucket.name',
        'objectKey.$': '$.detail.resourcesAffected.s3Object.key',
        'detectedDataTypes.$': '$.detail.classificationDetails.result.sensitiveData[*].category',
        'action.$': '$.classification.action',
      }),
      resultPath: '$.notificationResult',
    });

    // Step 4: Tag source object (for medium severity - don't quarantine but mark it)
    const tagObject = new tasks.LambdaInvoke(this, 'TagObject', {
      lambdaFunction: quarantineFunction,
      payload: sfn.TaskInput.fromObject({
        'bucketName.$': '$.detail.resourcesAffected.s3Bucket.name',
        's3Object.$': '$.detail.resourcesAffected.s3Object',
        'findingId.$': '$.detail.id',
        'severity.$': '$.detail.severity.description',
        'tagOnly': true,
      }),
      resultPath: '$.tagResult',
    });

    // Wire the state machine
    const highSeverityChain = quarantineObject.next(sendNotification);
    const mediumSeverityChain = tagObject.next(sendNotification);
    const lowSeverityChain = sendNotification;

    // After classification, route to appropriate action
    const routeAction = new sfn.Choice(this, 'RouteAction')
      .when(
        sfn.Condition.stringEquals('$.classification.action', 'quarantine'),
        highSeverityChain
      )
      .when(
        sfn.Condition.stringEquals('$.classification.action', 'tag_and_notify'),
        mediumSeverityChain
      )
      .otherwise(lowSeverityChain);

    // Build the full definition
    const definition = classifySeverity.afterwards().next(routeAction);

    const stateMachine = new sfn.StateMachine(this, 'MacieResponseStateMachine', {
      stateMachineName: 'MacieSensitiveDataResponse',
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      timeout: cdk.Duration.minutes(5),
    });

    // EventBridge rule: Macie finding published
    const macieRule = new events.Rule(this, 'MacieFindingRule', {
      ruleName: 'MacieSensitiveDataFinding',
      description: 'Routes Amazon Macie sensitive data findings to Step Functions for automated response',
      eventPattern: {
        source: ['aws.macie'],
        detailType: ['Macie Finding'],
        detail: {
          type: [{ prefix: 'SensitiveData' }],
        },
      },
    });

    macieRule.addTarget(new events_targets.SfnStateMachine(stateMachine));

    // Amazon Macie must be enabled in the Region before a discovery job can be created. Macie is
    // account-wide: if it is already enabled here, deploy with -c useExistingMacieSession=true and the
    // stack leaves the existing session alone. Deleting the stack deletes a session that it created.
    const useExistingSession = String(this.node.tryGetContext('useExistingMacieSession')) === 'true';
    const macieSession = useExistingSession
      ? undefined
      : new macie.CfnSession(this, 'MacieSession', { status: 'ENABLED' });

    // Enabling Macie does not analyze any object. A sensitive data discovery job does, and AWS CloudFormation
    // has no resource type for it, so the job is created through the Macie API. Findings reach Amazon
    // EventBridge as soon as Macie creates them; FindingPublishingFrequency only affects policy findings.
    // Put one synthetic sample object in the bucket first, so the first job run has something to analyze.
    const sampleKey = 'sample/synthetic-customer-record.txt';
    const sampleBody = [
      'Synthetic test record. The values are published test card numbers, not real data.',
      'Customer: Jane Example',
      'Credit card number: 4111 1111 1111 1111',
      'Backup credit card number: 4242 4242 4242 4242',
    ].join('\n');

    const seedSample = new cr.AwsCustomResource(this, 'SeedSampleObject', {
      onCreate: {
        service: 'S3',
        action: 'putObject',
        parameters: {
          Bucket: sourceBucket.bucketName,
          Key: sampleKey,
          Body: sampleBody,
          ContentType: 'text/plain',
        },
        physicalResourceId: cr.PhysicalResourceId.of(sampleKey),
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['s3:PutObject'],
          resources: [sourceBucket.arnForObjects(sampleKey)],
        }),
      ]),
      installLatestAwsSdk: false,
    });

    // Recurring daily job. initialRun analyzes the objects that already exist (the sample) right after the
    // job is created; later runs analyze objects that are new or changed. A job cannot be edited or deleted
    // after it is created, so the delete handler cancels it.
    const jobArn = `arn:${cdk.Aws.PARTITION}:macie2:${cdk.Aws.REGION}:${cdk.Aws.ACCOUNT_ID}:classification-job/*`;
    const discoveryJob = new cr.AwsCustomResource(this, 'SensitiveDataDiscoveryJob', {
      onCreate: {
        service: 'Macie2',
        action: 'createClassificationJob',
        parameters: {
          jobType: 'SCHEDULED',
          name: `${cdk.Aws.STACK_NAME}-sensitive-data-job`,
          description: 'Daily sensitive data discovery job for the monitored bucket',
          initialRun: true,
          scheduleFrequency: { dailySchedule: {} },
          s3JobDefinition: {
            bucketDefinitions: [{ accountId: cdk.Aws.ACCOUNT_ID, buckets: [sourceBucket.bucketName] }],
          },
        },
        physicalResourceId: cr.PhysicalResourceId.fromResponse('jobId'),
      },
      onDelete: {
        service: 'Macie2',
        action: 'updateClassificationJob',
        parameters: {
          jobId: new cr.PhysicalResourceIdReference(),
          jobStatus: 'CANCELLED',
        },
        // A job that is already cancelled or finished cannot be cancelled again
        ignoreErrorCodesMatching: 'ConflictException|ValidationException|ResourceNotFoundException',
      },
      policy: cr.AwsCustomResourcePolicy.fromStatements([
        new iam.PolicyStatement({
          actions: ['macie2:CreateClassificationJob', 'macie2:UpdateClassificationJob'],
          resources: [jobArn],
        }),
      ]),
      installLatestAwsSdk: false,
    });

    // Create the job only after the sample exists and the rule that starts the workflow is in place
    discoveryJob.node.addDependency(seedSample);
    discoveryJob.node.addDependency(macieRule);
    discoveryJob.node.addDependency(stateMachine);
    if (macieSession) {
      discoveryJob.node.addDependency(macieSession);
    }

    // Outputs
    new cdk.CfnOutput(this, 'MonitoredBucketName', {
      value: sourceBucket.bucketName,
      description: 'Bucket that the Amazon Macie discovery job analyzes',
    });

    new cdk.CfnOutput(this, 'QuarantineBucketName', {
      value: quarantineBucket.bucketName,
      description: 'High-severity sensitive data objects are moved here',
    });

    new cdk.CfnOutput(this, 'DiscoveryJobId', {
      value: discoveryJob.getResponseField('jobId'),
      description: 'Amazon Macie sensitive data discovery job ID',
    });

    new cdk.CfnOutput(this, 'StateMachineArn', {
      value: stateMachine.stateMachineArn,
      description: 'Step Functions state machine ARN for Macie response automation',
    });

    new cdk.CfnOutput(this, 'NotificationTopicArn', {
      value: notificationTopic.topicArn,
      description: 'SNS topic for finding notifications',
    });
  }
}
