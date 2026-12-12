import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kinesis from 'aws-cdk-lib/aws-kinesis';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as eventsources from 'aws-cdk-lib/aws-lambda-event-sources';
import * as nodejs from 'aws-cdk-lib/aws-lambda-nodejs';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as s3tables from 'aws-cdk-lib/aws-s3tables';
import * as sqs from 'aws-cdk-lib/aws-sqs';

// Namespace, table and column names are lowercase, as S3 Tables naming rules require.
const NAMESPACE = 'streaming';
const TABLE = 'events';

export class KinesisLambdaS3tablesPutrowsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // A table bucket name is required. It must be lowercase and unique in the account and Region,
    // so it ends with the last part of the stack ID (12 hex characters) instead of a fixed name.
    const suffix = cdk.Fn.select(4, cdk.Fn.split('-', cdk.Fn.select(2, cdk.Fn.split('/', this.stackId))));
    const tableBucket = new s3tables.CfnTableBucket(this, 'TableBucket', {
      tableBucketName: cdk.Fn.join('-', ['putrows', suffix]),
    });

    const namespace = new s3tables.CfnNamespace(this, 'Namespace', {
      tableBucketArn: tableBucket.attrTableBucketArn,
      namespace: NAMESPACE,
    });

    // PutRows validates every row against this schema and needs an Iceberg format version 2 or 3 table.
    const table = new s3tables.CfnTable(this, 'EventsTable', {
      tableBucketArn: tableBucket.attrTableBucketArn,
      namespace: NAMESPACE,
      tableName: TABLE,
      openTableFormat: 'ICEBERG',
      icebergMetadata: {
        icebergSchema: {
          schemaFieldList: [
            { name: 'event_id', type: 'string', required: true },
            { name: 'event_type', type: 'string', required: true },
            { name: 'amount', type: 'double' },
            { name: 'event_time', type: 'timestamptz', required: true },
          ],
        },
      },
      // PutRows supports metadata.json files up to 45 MB; expiring old snapshots keeps the file small.
      snapshotManagement: { status: 'enabled' },
    });
    table.node.addDependency(namespace); // the namespace is passed by name, so CloudFormation needs the explicit order

    // Rows that fail schema validation, and batches that the event source mapping discards after its retries.
    const quarantine = new sqs.Queue(this, 'QuarantineQueue', {
      retentionPeriod: cdk.Duration.days(14),
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
    });

    // One provisioned shard is enough for the test (about 0.015 USD per hour at the us-east-1 list price).
    const stream = new kinesis.Stream(this, 'EventStream', {
      streamMode: kinesis.StreamMode.PROVISIONED,
      shardCount: 1,
      removalPolicy: cdk.RemovalPolicy.DESTROY, // Amazon Kinesis Data Streams streams default to RETAIN
    });

    const logGroup = new logs.LogGroup(this, 'WriterLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    const writer = new nodejs.NodejsFunction(this, 'RowWriter', {
      entry: path.join(__dirname, '..', 'lambda', 'index.ts'),
      runtime: lambda.Runtime.NODEJS_24_X,
      timeout: cdk.Duration.minutes(1),
      logGroup,
      loggingFormat: lambda.LoggingFormat.JSON,
      // Bundle the AWS SDK from package.json: PutRows is new and may not be in the SDK that the runtime provides.
      bundling: { bundleAwsSDK: true },
      environment: { TABLE_ARN: table.attrTableArn, QUEUE_URL: quarantine.queueUrl },
    });

    // PutRows has no s3tables:PutRows action; it needs these four actions on the table (single table ARN).
    writer.addToRolePolicy(new iam.PolicyStatement({
      actions: [
        's3tables:PutTableData',
        's3tables:GetTableData',
        's3tables:GetTableMetadataLocation',
        's3tables:UpdateTableMetadataLocation',
      ],
      resources: [table.attrTableArn],
    }));
    quarantine.grantSendMessages(writer);

    // On a retryable error the function reports the first record that is not yet written or queued, so Lambda
    // retries from that record and does not write the rows before it again. After 5 retries or 1 hour
    // the batch is discarded and its metadata (shard and sequence numbers) goes to the queue.
    writer.addEventSource(new eventsources.KinesisEventSource(stream, {
      startingPosition: lambda.StartingPosition.TRIM_HORIZON,
      batchSize: 100,
      maxBatchingWindow: cdk.Duration.seconds(5),
      reportBatchItemFailures: true,
      retryAttempts: 5,
      maxRecordAge: cdk.Duration.hours(1),
      onFailure: new eventsources.SqsDlq(quarantine),
    }));

    new cdk.CfnOutput(this, 'StreamName', { value: stream.streamName });
    new cdk.CfnOutput(this, 'TableBucketArn', { value: tableBucket.attrTableBucketArn });
    new cdk.CfnOutput(this, 'NamespaceName', { value: NAMESPACE });
    new cdk.CfnOutput(this, 'TableName', { value: TABLE });
    new cdk.CfnOutput(this, 'TableArn', { value: table.attrTableArn });
    new cdk.CfnOutput(this, 'QuarantineQueueUrl', { value: quarantine.queueUrl });
    new cdk.CfnOutput(this, 'WriterLogGroupName', { value: logGroup.logGroupName });
  }
}
