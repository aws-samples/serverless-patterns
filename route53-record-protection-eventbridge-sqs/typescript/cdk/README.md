# Amazon Route 53 record protection with Amazon EventBridge and Amazon SQS

This pattern protects a critical record in an Amazon Route 53 private hosted zone with the `AWS::Route53::RecordSetProtection` resource and delivers rejected changes to an Amazon SQS queue. Route 53 rejects any `ChangeResourceRecordSets` request that creates, updates or deletes the protected record and returns `InvalidChangeBatch`. AWS CloudTrail records the failed call, and an Amazon EventBridge rule sends the complete event to the queue. Each message in the queue shows the caller, the source IP address and the rejected change batch.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/route53-record-protection-eventbridge-sqs-typescript-cdk

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) version 2 installed and configured (the commands below were written against 2.31.3). [jq](https://jqlang.org/) installed
* [Node.js](https://nodejs.org/en/download/) installed
* [AWS CDK v2](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html), with your account and Region bootstrapped (`npx cdk bootstrap`). The commands below use `npx cdk`, which runs the CDK CLI version this project installs, so no global install is needed.
* [Git](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git) installed
* An existing Amazon VPC in us-east-1 to associate with the private hosted zone. The stack does not create one. The [private hosted zone guide](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/hosted-zone-private-creating.html) lists DNS support and DNS hostnames as VPC settings that have to be enabled; the default VPC has both.
* An [AWS CloudTrail trail](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-trails.html) with logging turned on that records management events. The [Amazon EventBridge documentation](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-service-event-cloudtrail.html) says a trail with logging is needed to record events with the `AWS API Call via CloudTrail` detail type. This stack does not create a trail. The pattern was tested in an account that has multi-Region trails with global service events turned on; it was not tested in an account without a trail.

## Supported Regions

us-east-1 only. Amazon Route 53 is a global service, and [AWS CloudTrail logs most global service events in US East (N. Virginia)](https://docs.aws.amazon.com/awscloudtrail/latest/userguide/cloudtrail-concepts.html#cloudtrail-concepts-global-service-events), so the Amazon EventBridge rule that watches for them has to be in us-east-1. The [Route 53 CloudTrail documentation](https://docs.aws.amazon.com/Route53/latest/DeveloperGuide/logging-using-cloudtrail.html) also says to choose US East (N. Virginia) to view Route 53 events. The stack uses the Region that the CDK CLI resolves (`AWS_REGION` or your AWS CLI configuration) and stops with a message if it is not us-east-1.

## How it works

1. The stack creates a private hosted zone (`record-protection.internal`) associated with your VPC, and two A records in it: `www` (the critical record) and `scratch` (a record for comparison). Both use addresses from the documentation range 192.0.2.0/24.
2. An `AWS::Route53::RecordSetProtection` resource protects `www` with record type `A`. A protection covers every record set with that name and type. The resource depends on the record set it protects. `aws-cdk-lib` has no L1 class for it yet, so the stack uses the type string.
3. While the protection exists, Route 53 [rejects any `ChangeResourceRecordSets` request](https://docs.aws.amazon.com/Route53/latest/APIReference/API_CreateResourceRecordSetProtections.html) that creates, updates or deletes `www` of type `A` and returns `InvalidChangeBatch`. Changes to `scratch` are not affected.
4. An Amazon EventBridge rule on the default event bus matches `ChangeResourceRecordSets` events from `route53.amazonaws.com` with `errorCode` `InvalidChangeBatch`. It sends the whole event to an Amazon SQS queue (SQS-managed encryption, TLS required, one-day retention) with no input transformer. Events that cannot be delivered after the rule's retries go to a second queue.

The stack contains no AWS Lambda function.

## Important Notes

* Adding or removing a protection and changing the protected record set must be two separate stack updates, and deleting a record set that has a protection fails with `ResourceConflict` until the protection is deleted (see the [resource schema description](https://docs.aws.amazon.com/AWSCloudFormation/latest/TemplateReference/aws-resource-route53-recordsetprotection.html)).
* The rule matches every `ChangeResourceRecordSets` call in the account that fails with `errorCode` `InvalidChangeBatch`, not only changes to the protected record, so other rejected change batches (for example a malformed one) can also reach the queue; that was not tested. `requestParameters` in the message holds the hosted zone ID and the change batch, so you can see which record the call was about.
* Route 53 treats a change batch as one transaction. If a batch contains a change to a protected record, [Route 53 rejects the whole request](https://docs.aws.amazon.com/Route53/latest/APIReference/API_ChangeResourceRecordSets.html), including the changes to records that are not protected.
* The resource type is new, so `cdk synth` may print a warning that the resource type is unknown to the template validator.
* To control who can remove protections, restrict the `route53:DeleteResourceRecordSetProtections` IAM action (see the [Amazon Route 53 actions list](https://docs.aws.amazon.com/service-authorization/latest/reference/list_amazonroute53.html)).
* Each message describes who made the rejected call, so limit `sqs:ReceiveMessage` on the alert queue to the people who handle these alerts.
* An Amazon Route 53 hosted zone is billed per month while it exists, whether or not it gets queries (see the [Route 53 pricing page](https://aws.amazon.com/route53/pricing/)). Deleting the stack deletes the zone.

## Deployment Instructions

1. Clone the repository:
    ```bash
    git clone https://github.com/aws-samples/serverless-patterns
    cd serverless-patterns/route53-record-protection-eventbridge-sqs/typescript/cdk
    ```

2. Install dependencies:
    ```bash
    npm install
    ```

3. Find the ID of a VPC in us-east-1, for example the default VPC (the command prints `None` if the Region has no default VPC; use the ID of any other VPC then):
    ```bash
    VPC_ID=$(aws ec2 describe-vpcs --region us-east-1 --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)
    echo "$VPC_ID"
    ```

4. Bootstrap the account in us-east-1 once, then deploy. The stack needs the VPC ID as the `vpcId` context value and stops with a message without it. `AWS_REGION=us-east-1` makes the CDK CLI use us-east-1 whatever your default Region is:
    ```bash
    AWS_REGION=us-east-1 npx cdk bootstrap -c vpcId="$VPC_ID"
    AWS_REGION=us-east-1 npx cdk deploy -c vpcId="$VPC_ID"
    ```

5. Note the stack outputs: `HostedZoneId`, `ProtectedRecordName`, `AlertQueueUrl` and `DeadLetterQueueUrl` (the queue for events that Amazon EventBridge could not deliver).

## Testing

1. Read the outputs in your shell and check that the protection exists:
    ```bash
    STACK=Route53RecordProtectionEventbridgeSqsStack
    out() { aws cloudformation describe-stacks --region us-east-1 --stack-name "$STACK" --query "Stacks[0].Outputs[?OutputKey=='$1'].OutputValue" --output text; }
    ZONE_ID=$(out HostedZoneId)
    QUEUE_URL=$(out AlertQueueUrl)
    aws cloudformation describe-stack-resources --region us-east-1 --stack-name "$STACK" \
      --query "StackResources[?ResourceType=='AWS::Route53::RecordSetProtection'].[LogicalResourceId,ResourceStatus]" --output text
    ```
    Expected: one row, `WwwProtection` and `CREATE_COMPLETE`.

2. Try to change the protected record. Expected: the call fails with `An error occurred (InvalidChangeBatch) when calling the ChangeResourceRecordSets operation: [RRSet with DNS name www.record-protection.internal., type A is protected and cannot be changed. Protection comment: "Critical record: changes are rejected until this protection is deleted". Call DeleteResourceRecordSetProtections for this record set before changing it.]`:
    ```bash
    aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch \
      '{"Changes":[{"Action":"UPSERT","ResourceRecordSet":{"Name":"www.record-protection.internal","Type":"A","TTL":60,"ResourceRecords":[{"Value":"192.0.2.99"}]}}]}'
    ```

3. Change the record that is not protected. Expected: the call succeeds, `scratch` shows `192.0.2.21` and `www` still shows `192.0.2.10`:
    ```bash
    aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch \
      '{"Changes":[{"Action":"UPSERT","ResourceRecordSet":{"Name":"scratch.record-protection.internal","Type":"A","TTL":60,"ResourceRecords":[{"Value":"192.0.2.21"}]}}]}'
    aws route53 list-resource-record-sets --hosted-zone-id "$ZONE_ID" \
      --query "ResourceRecordSets[?Type=='A'].[Name,ResourceRecords[0].Value]" --output text
    ```

4. Read the alert queue. In the test the message reached the queue about 7 seconds after the call. If the command prints nothing, wait a little and run it again (the `jq` filter skips the `None` that the AWS CLI prints for an empty queue). Messages that the command has returned stay hidden from the next call for 30 seconds, the default visibility timeout, and one call can return only some of the messages in the queue, so run it again to see the rest. It prints one JSON object for each distinct event (the `sort -u` removes repeated copies of the same message). Expected: one object for each blocked change of `www`, with `eventName` `ChangeResourceRecordSets`, `errorCode` `InvalidChangeBatch`, the `errorMessage` from step 2, the ARN of the caller, the source IP address and `requestParameters` with the hosted zone ID and the rejected change batch. There is no object for the `scratch` change, which succeeded and does not match the rule:
    ```bash
    aws sqs receive-message --region us-east-1 --queue-url "$QUEUE_URL" --max-number-of-messages 10 --wait-time-seconds 20 \
      --query 'Messages[].Body' --output text | tr '\t' '\n' | sort -u | \
      jq -R 'fromjson? | {time, eventName: .detail.eventName, errorCode: .detail.errorCode, errorMessage: .detail.errorMessage, caller: .detail.userIdentity.arn, sourceIPAddress: .detail.sourceIPAddress, requestParameters: .detail.requestParameters}'
    ```

## Cleanup

1. Put `scratch` back to its original value if you ran Testing step 3, because Route 53 [deletes a record only when the request carries the values it was created with](https://docs.aws.amazon.com/Route53/latest/APIReference/API_ChangeResourceRecordSets.html), and AWS CloudFormation uses the values in the template. The first line reads the zone ID again for a new shell:
    ```bash
    ZONE_ID=$(aws cloudformation describe-stacks --region us-east-1 --stack-name Route53RecordProtectionEventbridgeSqsStack --query "Stacks[0].Outputs[?OutputKey=='HostedZoneId'].OutputValue" --output text)
    aws route53 change-resource-record-sets --hosted-zone-id "$ZONE_ID" --change-batch \
      '{"Changes":[{"Action":"UPSERT","ResourceRecordSet":{"Name":"scratch.record-protection.internal","Type":"A","TTL":60,"ResourceRecords":[{"Value":"192.0.2.20"}]}}]}'
    ```

2. Delete the stack. `VPC_ID` has to be the same VPC as in Deployment step 3, so the first line finds the default VPC again for a new shell (set `VPC_ID` to the ID of your VPC instead if you used another one). This permanently deletes the hosted zone, its records and both queues with any messages in them. The CDK CLI asks you to confirm. AWS CloudFormation deletes the protection before the record it depends on, and the stack took about 2 minutes to delete in the test:
    ```bash
    VPC_ID=$(aws ec2 describe-vpcs --region us-east-1 --filters Name=is-default,Values=true --query 'Vpcs[0].VpcId' --output text)
    AWS_REGION=us-east-1 npx cdk destroy -c vpcId="$VPC_ID"
    ```

3. Confirm the stack is gone. Expected: `DELETE_COMPLETE`. The stack creates no log groups and nothing outside the stack:
    ```bash
    aws cloudformation list-stacks --region us-east-1 --query "StackSummaries[?StackName=='Route53RecordProtectionEventbridgeSqsStack'].StackStatus" --output text
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
