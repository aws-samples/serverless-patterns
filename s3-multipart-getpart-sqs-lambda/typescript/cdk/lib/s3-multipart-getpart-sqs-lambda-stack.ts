import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as eventsources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3 from 'aws-cdk-lib/aws-s3';
import * as s3n from 'aws-cdk-lib/aws-s3-notifications';
import * as sqs from 'aws-cdk-lib/aws-sqs';

// aws-cdk-lib has no s3.EventType members for the multipart part events yet, so the documented event names are cast.
// Remove the cast once s3.EventType lists them. Event names: Amazon S3 User Guide, "Event notification types and destinations".
const PART_UPLOADED = 's3:MultipartUpload:PartUploaded' as s3.EventType;
const UPLOAD_ABORTED = 's3:MultipartUpload:Aborted' as s3.EventType;

export class S3MultipartGetpartSqsLambdaStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Private bucket for the uploads. Incomplete multipart uploads keep billing for their parts, so the lifecycle
    // rule aborts any upload that is still open after one day.
    const bucket = new s3.Bucket(this, 'UploadBucket', {
      blockPublicAccess: s3.BlockPublicAccess.BLOCK_ALL,
      encryption: s3.BucketEncryption.S3_MANAGED,
      enforceSSL: true,
      lifecycleRules: [{ abortIncompleteMultipartUploadAfter: cdk.Duration.days(1) }],
      removalPolicy: cdk.RemovalPolicy.DESTROY,
      autoDeleteObjects: true,
    });

    // The queue buffers bursts of parallel part uploads, lets Lambda read them in batches and keeps a part whose
    // processing keeps failing in a dead-letter queue instead of dropping it.
    const deadLetterQueue = new sqs.Queue(this, 'PartEventsDlq', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(14),
    });
    const queue = new sqs.Queue(this, 'PartEventsQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      // Lambda recommends at least six times the function timeout for an SQS event source.
      visibilityTimeout: cdk.Duration.minutes(12),
      deadLetterQueue: { queue: deadLetterQueue, maxReceiveCount: 5 },
    });

    // SqsDestination adds a queue policy statement for the Amazon S3 service principal, limited to this bucket.
    const destination = new s3n.SqsDestination(queue);
    bucket.addEventNotification(PART_UPLOADED, destination);
    bucket.addEventNotification(UPLOAD_ABORTED, destination);
    bucket.addEventNotification(s3.EventType.OBJECT_CREATED_COMPLETE_MULTIPART_UPLOAD, destination);

    // Part ledger: pk = uploadId, sk = "PART#00001" for each part and "UPLOAD" for the upload itself.
    const table = new dynamodb.Table(this, 'PartLedger', {
      partitionKey: { name: 'pk', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'sk', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const logGroup = new logs.LogGroup(this, 'PartReaderLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const partReader = new nodejs.NodejsFunction(this, 'PartReader', {
      entry: path.join(__dirname, '..', 'lambda', 'part-reader.ts'),
      handler: 'handler',
      runtime: lambda.Runtime.NODEJS_24_X,
      memorySize: 512,
      // The records of a batch are read and hashed one after another, so this covers a whole batch (batchSize x the
      // read time of the largest part). A timeout returns every message of the batch, so for large parts lower
      // batchSize, or raise this and the queue visibility timeout together.
      timeout: cdk.Duration.minutes(2),
      logGroup,
      loggingFormat: lambda.LoggingFormat.JSON,
      environment: { TABLE_NAME: table.tableName },
      bundling: {
        // The Lambda runtime has a fixed AWS SDK version that may not have GetPart yet, so bundle the SDK clients
        // from package.json instead of leaving @aws-sdk/* to the runtime.
        externalModules: [],
      },
    });

    partReader.addEventSource(new eventsources.SqsEventSource(queue, {
      batchSize: 10,
      reportBatchItemFailures: true,
    }));

    // GetPart needs s3:GetObject, plus s3:GetIncompleteUpload while the upload is in progress (GetPart API reference).
    partReader.addToRolePolicy(new iam.PolicyStatement({
      actions: ['s3:GetObject', 's3:GetIncompleteUpload'],
      resources: [bucket.arnForObjects('*')],
    }));
    partReader.addToRolePolicy(new iam.PolicyStatement({
      actions: ['dynamodb:PutItem', 'dynamodb:UpdateItem'],
      resources: [table.tableArn],
    }));

    new cdk.CfnOutput(this, 'BucketName', { value: bucket.bucketName });
    new cdk.CfnOutput(this, 'TableName', { value: table.tableName });
    new cdk.CfnOutput(this, 'DeadLetterQueueUrl', { value: deadLetterQueue.queueUrl });
    new cdk.CfnOutput(this, 'PartReaderLogGroupName', { value: logGroup.logGroupName });
  }
}
