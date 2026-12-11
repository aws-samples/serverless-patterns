import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as route53 from 'aws-cdk-lib/aws-route53';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as sqs from 'aws-cdk-lib/aws-sqs';

const ZONE_NAME = 'record-protection.internal';

export class Route53RecordProtectionEventbridgeSqsStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Amazon Route 53 is a global service: its AWS CloudTrail management events reach
    // Amazon EventBridge in us-east-1 only, so the rule in this stack works only there.
    if (this.region !== 'us-east-1') {
      const region = cdk.Token.isUnresolved(this.region) ? 'not set' : this.region;
      throw new Error(`Deploy this stack in us-east-1 (current Region: ${region}), for example: AWS_REGION=us-east-1 npx cdk deploy -c vpcId=vpc-0123456789abcdef0`);
    }

    // The private hosted zone is associated with an existing VPC, passed as context: -c vpcId=vpc-...
    const vpcId = this.node.tryGetContext('vpcId');
    if (typeof vpcId !== 'string' || !/^vpc-[0-9a-f]+$/.test(vpcId)) {
      throw new Error('Pass the ID of an existing VPC in us-east-1 as context, for example: npx cdk deploy -c vpcId=vpc-0123456789abcdef0');
    }

    // A private hosted zone: nothing in it is resolvable from the internet.
    const zone = new route53.CfnHostedZone(this, 'Zone', {
      name: ZONE_NAME,
      vpcs: [{ vpcId, vpcRegion: this.region }],
    });

    // Addresses come from the documentation range 192.0.2.0/24.
    const wwwName = `www.${ZONE_NAME}`;
    const wwwRecord = new route53.CfnRecordSet(this, 'WwwRecord', {
      hostedZoneId: zone.ref,
      name: wwwName,
      type: 'A',
      ttl: '60',
      resourceRecords: ['192.0.2.10'],
    });
    new route53.CfnRecordSet(this, 'ScratchRecord', {
      hostedZoneId: zone.ref,
      name: `scratch.${ZONE_NAME}`,
      type: 'A',
      ttl: '60',
      resourceRecords: ['192.0.2.20'],
    });

    // aws-cdk-lib has no L1 class for this resource type yet, so the type string is used.
    // The protection must depend on the record set it protects. It covers every record
    // with this name and type; the scratch record is not protected.
    const protection = new cdk.CfnResource(this, 'WwwProtection', {
      type: 'AWS::Route53::RecordSetProtection',
      properties: {
        HostedZoneId: zone.ref,
        RecordName: wwwName,
        RecordType: 'A',
        Comment: 'Critical record: changes are rejected until this protection is deleted',
      },
    });
    protection.addResourceDependency(wwwRecord);

    // Alert queue for blocked changes, plus a dead-letter queue for events that
    // Amazon EventBridge cannot deliver to it.
    const deadLetterQueue = new sqs.Queue(this, 'AlertDeadLetterQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(1),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const alertQueue = new sqs.Queue(this, 'AlertQueue', {
      encryption: sqs.QueueEncryption.SQS_MANAGED,
      enforceSSL: true,
      retentionPeriod: cdk.Duration.days(1),
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // A rejected ChangeResourceRecordSets call is recorded by AWS CloudTrail with errorCode
    // InvalidChangeBatch. The rule is on the default event bus and sends the whole event to the queue.
    new events.Rule(this, 'BlockedChangeRule', {
      description: 'Rejected changes to Amazon Route 53 records',
      eventPattern: {
        source: ['aws.route53'],
        detailType: ['AWS API Call via CloudTrail'],
        detail: {
          eventSource: ['route53.amazonaws.com'],
          eventName: ['ChangeResourceRecordSets'],
          errorCode: ['InvalidChangeBatch'],
        },
      },
      targets: [new targets.SqsQueue(alertQueue, { deadLetterQueue })],
    });

    new cdk.CfnOutput(this, 'HostedZoneId', { value: zone.ref });
    new cdk.CfnOutput(this, 'ProtectedRecordName', { value: wwwName });
    new cdk.CfnOutput(this, 'AlertQueueUrl', { value: alertQueue.queueUrl });
    new cdk.CfnOutput(this, 'DeadLetterQueueUrl', { value: deadLetterQueue.queueUrl });
  }
}
