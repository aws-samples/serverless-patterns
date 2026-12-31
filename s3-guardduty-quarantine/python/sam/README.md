# Quarantine uploads with Amazon GuardDuty Malware Protection and promote the clean ones

Uploads land in a quarantine bucket and stay there. Amazon GuardDuty Malware Protection for Amazon S3 scans each new object, and an AWS Lambda function promotes the ones a completed scan found nothing in to a separate clean bucket. Everything else is left where it is, and every verdict is recorded in an Amazon DynamoDB audit table.

The existing `guardduty-malware-s3` pattern shows how to turn Malware Protection on and route the result to a notification. This one is the other half: acting on the result, and keeping a record of it.

Learn more about this pattern at Serverless Land Patterns: << Add the live URL here >>

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

**Two things to know before you deploy.**

1. GuardDuty Malware Protection for S3 is billed per GB scanned, and the object tagging this pattern enables carries [a separate usage cost](https://docs.aws.amazon.com/guardduty/latest/ug/malware-protection-s3-pricing-usage-cost.html). Keep test uploads small.
2. Read the [Cleanup](#cleanup) section. The quarantine bucket is versioned, so `sam delete` cannot remove it until every version is gone. A `tools/empty_buckets.py` script is included.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) installed
* Python 3 installed, or Docker or Finch for `sam build --use-container`. The Lambda function has no dependencies, so the build needs nothing beyond a working Python 3 and pip.
* To run the unit tests: `pip install -r tests/requirements.txt`. To run the cleanup script: `pip install -r tools/requirements.txt`. The function itself needs neither, because boto3 ships with the Lambda Python runtime.
* A Region where Malware Protection for S3 is available. Only one Malware Protection plan can protect a given bucket, so this stack cannot be pointed at a bucket that already has one.

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/s3-guardduty-quarantine/python/sam
    ```
1. Build the function:
    ```
    sam build
    ```
1. From the command line, use AWS SAM to deploy the AWS resources for the pattern as specified in the template.yaml file:
    ```
    sam deploy --guided
    ```
1. During the prompts:
    * Enter a stack name
    * Enter the desired AWS Region
    * Leave `TaggingStatus` as `ENABLED` unless you want to avoid the tagging usage cost. The promotion reads the verdict from the event, not the tag, so `DISABLED` still works.
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy --guided` mode once and saved arguments to a configuration file (samconfig.toml), you can use `sam deploy` in future to use these defaults.

1. Note the outputs from the SAM deployment process. These contain the resource names and/or ARNs which are used for testing.

## How it works

The stack creates two buckets, a Malware Protection plan, one function and an audit table.

**The quarantine bucket** is where uploads go. It is versioned, for two reasons: the scan result names the exact version it read, and an overwrite cannot quietly replace something that is being investigated.

**The Malware Protection plan** points GuardDuty at that bucket. GuardDuty manages its own Amazon EventBridge rule to learn about new objects, reads and scans each one, and publishes the result to the default event bus. With tagging enabled it also writes the verdict onto the object as a `GuardDutyMalwareScanStatus` tag.

**The function** is invoked by an EventBridge rule matching `GuardDuty Malware Protection Object Scan Result` for this stack's bucket. It decides what to do, then records what it saw.

Three details drive the implementation:

* **Only one outcome clears an object.** A `COMPLETED` scan reporting `NO_THREATS_FOUND` is the only combination that promotes. `THREATS_FOUND` is malicious, and `UNSUPPORTED`, `ACCESS_DENIED` and `FAILED` all mean the object was never scanned, which is not the same as being clean. Treating any of them as clean would release an unscanned file.
* **Every call is version-qualified.** The event names the version GuardDuty read. Copying by key alone would promote whatever is current when the function runs, which is not necessarily the bytes that were scanned.
* **GuardDuty delivers at least once.** The copy and the delete are both idempotent, and the audit item counts deliveries with an `ADD` rather than assuming there was one, so a repeat shows up as `deliveries: 2` instead of being silently absorbed.

A promoted object is copied to the clean bucket with the verdict set as a tag explicitly, rather than copying the tags from the source. GuardDuty writes its tag at about the same time it publishes the event, so copying tags can race and produce an untagged object in the clean bucket.

**Failed invocations are kept.** EventBridge invokes the function asynchronously, so an event that failed every retry would be dropped and the object would sit in quarantine with no audit record explaining why. The function has an [on-failure destination](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html): after two retries the invocation record, including the original event, goes to `PromotionFailureQueue`. A healthy stack leaves that queue empty, so queue depth is the thing to alarm on.

### What the audit table holds

One item per scanned object version, keyed on `objectKey` and `versionId`:

| Attribute | Meaning |
| --- | --- |
| `scanStatus`, `scanResultStatus` | what GuardDuty reported |
| `promoted` | whether the object is now in the clean bucket |
| `deliveries` | how many times GuardDuty reported this result |
| `threats` | threat names, when any were found |
| `statusReasons` | why a scan was skipped, when it was |
| `eTag`, `recordedAt` | which bytes, and when the verdict was written |

`promoted` describes where the object ended up, not which delivery moved it. On a repeat delivery the quarantine copy is already gone, so the function checks the clean bucket before claiming a promotion that never happened.

## Testing

Pull the names you need from the stack outputs:

```bash
STACK=STACK_NAME
QUARANTINE=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='QuarantineBucketName'].OutputValue" --output text)
CLEAN=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='CleanBucketName'].OutputValue" --output text)
TABLE=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='AuditTableName'].OutputValue" --output text)
```

### 1. Upload a clean file and a malicious one

The second file is the [EICAR test file](https://www.eicar.org/download-anti-malware-testfile/), the industry-standard string every scanner is expected to flag. It is not malware and does nothing.

```bash
echo "quarterly numbers, nothing exciting" > clean-report.txt
printf 'X5O!P%%@AP[4\\PZX54(P^)7CC)7}$EICAR-STANDARD-ANTIVIRUS-TEST-FILE!$H+H*' > eicar-test.txt

aws s3 cp clean-report.txt s3://$QUARANTINE/uploads/
aws s3 cp eicar-test.txt   s3://$QUARANTINE/uploads/
```

Scans took under a minute in testing. GuardDuty's own tag is a quick way to see that a scan has finished:

```bash
aws s3api get-object-tagging --bucket $QUARANTINE --key uploads/eicar-test.txt \
  --query 'TagSet' --output json
```

```json
[{ "Key": "GuardDutyMalwareScanStatus", "Value": "THREATS_FOUND" }]
```

### 2. Check where each file ended up

```bash
aws s3 ls s3://$QUARANTINE/uploads/
aws s3 ls s3://$CLEAN/uploads/
```

The clean file has moved and the EICAR file has not:

```
quarantine:  eicar-test.txt
clean:       clean-report.txt
```

The promoted copy carries the verdict as a tag:

```bash
aws s3api get-object-tagging --bucket $CLEAN --key uploads/clean-report.txt \
  --query 'TagSet' --output json
```

```json
[{ "Key": "GuardDutyMalwareScanStatus", "Value": "NO_THREATS_FOUND" }]
```

### 3. Read the audit table

```bash
aws dynamodb scan --table-name $TABLE --output json
```

Both verdicts are recorded, including the threat name:

```
uploads/clean-report.txt | NO_THREATS_FOUND | promoted: True  | deliveries: 1 | threats: None
uploads/eicar-test.txt   | THREATS_FOUND    | promoted: False | deliveries: 1 | threats: ['EICAR-Test-File (not a virus)']
```

### 4. Confirm a repeat delivery is absorbed

GuardDuty delivers at least once. Replay a result for the object that was already promoted:

```bash
FUNCTION=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='PromoteFunctionName'].OutputValue" --output text)
VERSION=$(aws dynamodb scan --table-name $TABLE \
  --filter-expression "objectKey = :k" \
  --expression-attribute-values '{":k":{"S":"uploads/clean-report.txt"}}' \
  --query 'Items[0].versionId.S' --output text)

cat > replay.json <<EOF
{"version":"0","id":"replay-test","detail-type":"GuardDuty Malware Protection Object Scan Result",
 "source":"aws.guardduty","region":"$AWS_REGION",
 "detail":{"schemaVersion":"1.0","scanStatus":"COMPLETED","resourceType":"S3_OBJECT",
  "s3ObjectDetails":{"bucketName":"$QUARANTINE","objectKey":"uploads/clean-report.txt",
   "eTag":"replay","versionId":"$VERSION","s3Throttled":false},
  "scanResultDetails":{"scanResultStatus":"NO_THREATS_FOUND","threats":null,"statusReasons":null}}}
EOF

aws lambda invoke --function-name $FUNCTION --payload fileb://replay.json out.json
cat out.json
```

The object is not copied again, and the count goes up:

```json
{"objectKey": "uploads/clean-report.txt", "scanStatus": "COMPLETED",
 "scanResultStatus": "NO_THREATS_FOUND", "action": "already-promoted",
 "promoted": true, "deliveries": 2}
```

### 5. Confirm a failed invocation is kept rather than dropped

```bash
QUEUE=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='PromotionFailureQueueUrl'].OutputValue" --output text)

echo '{"malformed":true}' > bad-event.json
aws lambda invoke --function-name $FUNCTION --invocation-type Event \
  --payload fileb://bad-event.json out.json

# Two retries first, so this takes two to three minutes.
aws sqs receive-message --queue-url $QUEUE --query 'Messages[0].Body' --output text
```

The record names the condition, the attempt count and the original event. Note `--invocation-type Event`: a synchronous invoke returns the error to you and never reaches the destination.

### 6. Unit tests

The verdict logic, the version handling and the audit expression are covered by tests that make no AWS calls:

```bash
pip install -r tests/requirements.txt
python3 -m unittest discover -s tests -v
```

```
Ran 27 tests in 0.005s
OK
```

## Cleanup

The quarantine bucket is versioned, so emptying it means deleting every version and delete marker, not just the current objects. Deleting the stack first will fail:

```
QuarantineBucket  The bucket you tried to delete is not empty.
                  You must delete all versions in the bucket. (409)
```

Anything still in the quarantine bucket failed a scan or was never cleared, so look at it before you empty it.

1. See what is left. This reports and changes nothing:
    ```bash
    python3 tools/empty_buckets.py --stack-name $STACK
    ```
    ```
    Would delete 3 version(s) and delete marker(s) from ...-quarantinebucket-...
    Would delete 1 version(s) and delete marker(s) from ...-cleanbucket-...
    Nothing was changed. Re-run with --confirm, then run sam delete.
    ```

1. Empty both buckets:
    ```bash
    python3 tools/empty_buckets.py --stack-name $STACK --confirm
    ```

1. Delete the stack. This also deletes the Malware Protection plan, so GuardDuty stops scanning and billing for the bucket:
    ```bash
    sam delete
    ```
1. Confirm the stack has been deleted:
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'STACK_NAME')].StackStatus"
    ```

Nothing is left behind afterwards. The function's log group, `/aws/lambda/STACK_NAME-promote`, is declared in the template rather than created implicitly by Lambda, so it is deleted with the stack instead of lingering with your log data in it. The audit table and the failure queue go the same way, so export anything you want to keep first.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
