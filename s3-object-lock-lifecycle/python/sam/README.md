# Amazon S3 Object Lock legal holds and per-prefix retention with AWS Lambda

This pattern gives each Amazon S3 prefix its own Object Lock retention period, places a legal hold on one prefix, and tiers every prefix with its own S3 Lifecycle rules.

A bucket's Object Lock default retention is a single mode and a single duration for the whole bucket. It cannot say "operational logs keep for a day, financial records for a month, litigation case files until a lawyer says otherwise". Here the bucket default stays in place as a floor that Amazon S3 applies on PUT, and an AWS Lambda function raises the retain-until date to whatever the object's prefix calls for.

Learn more about this pattern at Serverless Land Patterns: << Add the live URL here >>

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

**Read the [Cleanup](#cleanup) section before you deploy.** Object Lock is designed to stop deletion, so this stack does not tear down with `sam delete` alone. A `tools/release_locks.py` script is included for that, and the `RetentionMode` parameter defaults to `GOVERNANCE` so the script can work. Deploying with `COMPLIANCE` creates objects that nobody, including the account root user, can delete until every retain-until date passes.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) installed
* Python 3 installed, or Docker or Finch for `sam build --use-container`. The Lambda function has no dependencies, so the build needs nothing beyond a working Python 3 and pip.
* To run the unit tests and `tools/release_locks.py` on your own machine, install their one dependency: `pip install -r tests/requirements.txt`. The function itself does not need this, because boto3 ships with the Lambda Python runtime.
* The principal you clean up with needs `s3:BypassGovernanceRetention`. An administrator has it; a scoped-down role may not.

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/s3-object-lock-lifecycle/python/sam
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
    * Accept the default retention periods, or set your own. `FloorRetentionDays` should stay at or below the shortest per-prefix period.
    * Leave `RetentionMode` as `GOVERNANCE` unless you specifically want objects that cannot be deleted by anyone until their retain-until date passes.
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy --guided` mode once and saved arguments to a configuration file (samconfig.toml), you can use `sam deploy` in future to use these defaults.

1. Note the outputs from the SAM deployment process. These contain the resource names and/or ARNs which are used for testing.

## How it works

The stack creates one bucket, one function, a queue for failed invocations and a log group.

**The bucket** has Object Lock turned on, which can only be done when a bucket is created and which requires versioning. Its default retention is `FloorRetentionDays`, applied by Amazon S3 synchronously as part of the PUT. Nothing lands in this bucket unprotected, which is what makes the asynchronous step below safe: if the function is throttled, fails, or its event is dropped, the object still holds the floor.

**The function** is invoked by Amazon EventBridge on the bucket's `Object Created` events. It matches the object key against a prefix-to-days map, and for a match it calls `PutObjectRetention` to extend the retain-until date. For prefixes listed in `LEGAL_HOLD_PREFIXES` it also calls `PutObjectLegalHold`.

Three behaviours are worth calling out, because they are the ones that are easy to get wrong:

* **Longest prefix match wins.** `records/tax/` outranks `records/`, independently of the order the map is declared in.
* **Protection is only ever extended.** The function's IAM policy grants `PutObjectRetention` and `PutObjectLegalHold` and deliberately omits `s3:BypassGovernanceRetention` and every delete action, so it cannot weaken a lock it applied earlier. Shortening a governance-mode retain-until date requires that bypass permission.
* **The retain-until date is derived from the object's creation time, not the current clock.** A duplicate delivery recomputes the same date, finds the existing retention already covers it, and makes no API call. Anchoring to "now" would ratchet the date further out on every retry.

An object whose key matches no prefix keeps the bucket default. That is a deliberate choice over guessing a period.

**Failed invocations are kept.** EventBridge invokes the function asynchronously, so an event that fails every retry would normally be dropped silently. The object would then hold only the one-day floor instead of the period its prefix calls for, which is a quiet compliance gap rather than a loud failure. The function therefore has an [on-failure destination](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html): after two retries the invocation record, including the original event, is written to `RetentionFailureQueue`. A healthy stack leaves that queue empty, so queue depth is the thing to alarm on.

### What the prefixes do

| Prefix | Object Lock retention | Legal hold | S3 Lifecycle |
| --- | --- | --- | --- |
| `logs/` | `LogsRetentionDays`, default 1 | no | to Standard-IA at 30 days, delete marker at 90, noncurrent versions expire at 30 |
| `records/` | `RecordsRetentionDays`, default 30 | no | to Standard-IA at 30 days, to Glacier Instant Retrieval at 90, noncurrent versions expire at 365 |
| `case-files/` | `CaseFilesRetentionDays`, default 30 | yes | to Standard-IA at 30 days, no expiration |
| anything else | bucket default only | no | abort incomplete multipart uploads at 7 days, sweep expired delete markers |

### How S3 Lifecycle and Object Lock interact

This is the part most worth understanding before using Object Lock in anger.

S3 Lifecycle keeps working normally on protected objects. Transitions between storage classes happen, and expiration still places a delete marker. But [a locked object version cannot be deleted by a lifecycle expiration rule](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock-managing.html). It does not error, it simply does not remove the bytes until the lock is gone.

So a `NoncurrentVersionExpiration` rule on a locked prefix is a statement of intent, not a guarantee of deletion. On `logs/` the 30-day noncurrent expiry only takes effect once each version's one-day lock has lapsed, which it has long before. On `records/` the 365-day noncurrent expiry sits well beyond the 30-day lock, so the two do not fight. On `case-files/` there is no expiration rule at all: a legal hold has no end date, so a rule that can never fire would only mislead whoever reads the configuration next.

Retention and legal holds are independent. A legal hold outlives the retention period expiring, and it also survives a governance-mode bypass. That independence is the whole point of a legal hold, and the Testing section below demonstrates both halves of it.

## Testing

Set the bucket name from the stack outputs:

```bash
BUCKET=$(aws cloudformation describe-stacks --stack-name STACK_NAME \
  --query "Stacks[0].Outputs[?OutputKey=='BucketName'].OutputValue" --output text)
```

### 1. Upload one object per prefix

```bash
echo "object lock test payload" > payload.txt
for KEY in logs/app.log records/2026/q1.csv case-files/0001/brief.pdf scratch/tmp.bin; do
  aws s3api put-object --bucket $BUCKET --key "$KEY" --body payload.txt \
    --query 'VersionId' --output text
done
```

### 2. Check what each object ended up with

Give the function a few seconds, then:

```bash
for KEY in logs/app.log records/2026/q1.csv case-files/0001/brief.pdf scratch/tmp.bin; do
  echo "$KEY"
  aws s3api get-object-retention --bucket $BUCKET --key "$KEY" \
    --query 'Retention.[Mode,RetainUntilDate]' --output text
  aws s3api get-object-legal-hold --bucket $BUCKET --key "$KEY" \
    --query 'LegalHold.Status' --output text 2>/dev/null || echo "no legal hold"
done
```

With the default parameters, an upload on 11 December gives:

| Key | Retain until | Legal hold | Why |
| --- | --- | --- | --- |
| `logs/app.log` | `2026-12-12T21:36:18.728Z` | not set | `logs/` wants 1 day and the floor is already 1 day, so the function changed nothing |
| `records/2026/q1.csv` | `2027-01-10T21:36:20Z` | not set | extended from 1 day to 30 |
| `case-files/0001/brief.pdf` | `2027-01-10T21:36:22Z` | `ON` | extended to 30 days, plus a legal hold |
| `scratch/tmp.bin` | `2026-12-12T21:36:24.295Z` | not set | no prefix rule, so the bucket default stands |

The fractional seconds are a useful tell. Amazon S3 computes the bucket default to the millisecond, while the function sets a date derived from the whole-second event time. A retain-until date ending in `.000` was set by the function; one with milliseconds came from the bucket default.

The function logs the branch it took for each object:

```
logs/app.log already retained until 2026-12-12T21:36:18.728000+00:00
Retention on records/2026/q1.csv extended to 2027-01-10T21:36:20+00:00 (GOVERNANCE, 30 days)
Retention on case-files/0001/brief.pdf extended to 2027-01-10T21:36:22+00:00 (GOVERNANCE, 30 days)
Legal hold placed on case-files/0001/brief.pdf
No prefix rule for scratch/tmp.bin, leaving the bucket default in place
```

### 3. Confirm a locked version resists deletion

This is the same enforcement a lifecycle expiration rule runs into.

```bash
VERSION=$(aws s3api list-object-versions --bucket $BUCKET --prefix records/2026/q1.csv \
  --query 'Versions[0].VersionId' --output text)

# Denied: governance retention is in force and this call does not bypass it.
aws s3api delete-object --bucket $BUCKET --key records/2026/q1.csv --version-id $VERSION
```

```
An error occurred (AccessDenied) when calling the DeleteObject operation:
Access Denied because object protected by object lock.
```

Now try the object that also carries a legal hold, this time *with* the governance bypass:

```bash
CASE_VERSION=$(aws s3api list-object-versions --bucket $BUCKET --prefix case-files/0001/brief.pdf \
  --query 'Versions[0].VersionId' --output text)

aws s3api delete-object --bucket $BUCKET --key case-files/0001/brief.pdf \
  --version-id $CASE_VERSION --bypass-governance-retention
```

```
An error occurred (AccessDenied) when calling the DeleteObject operation:
Access Denied because object protected by object lock.
```

Still denied. The bypass clears a governance retention period; it does nothing to a legal hold. The hold has to be turned off explicitly, which is what makes it the right mechanism when the end date is unknown.

The same call against the `records/` object, which has retention but no hold, succeeds.

### 4. Confirm locks are per version

Upload the same key twice and both versions hold their own lock:

```bash
aws s3api put-object --bucket $BUCKET --key records/ledger.csv --body payload.txt
aws s3api put-object --bucket $BUCKET --key records/ledger.csv --body payload.txt

for V in $(aws s3api list-object-versions --bucket $BUCKET --prefix records/ledger.csv \
  --query 'Versions[].VersionId' --output text); do
  echo -n "$V "
  aws s3api get-object-retention --bucket $BUCKET --key records/ledger.csv --version-id $V \
    --query 'Retention.RetainUntilDate' --output text
done
```

```
Ggb4iJIVpcCPbD05Y68tDYdQtRKjVqks 2027-01-10T21:37:43+00:00
LkyzW0w_A5myA.jfBl9pvnunuVys7uBo 2027-01-10T21:37:33+00:00
```

The older version is now noncurrent and still locked for 30 days, so the `records/` rule's 365-day `NoncurrentVersionExpiration` is the one that eventually removes it.

### 5. Confirm a duplicate delivery changes nothing

EventBridge and Lambda can both deliver the same event more than once. Replay one, using the version ID from step 3:

```bash
FUNCTION=$(aws cloudformation describe-stacks --stack-name STACK_NAME \
  --query "Stacks[0].Outputs[?OutputKey=='ApplyRetentionFunctionName'].OutputValue" --output text)

cat > dup-event.json <<EOF
{
  "version": "0",
  "id": "duplicate-delivery-test",
  "detail-type": "Object Created",
  "source": "aws.s3",
  "time": "2026-12-11T21:36:22Z",
  "region": "$AWS_REGION",
  "detail": {
    "bucket": { "name": "$BUCKET" },
    "object": {
      "key": "case-files/0001/brief.pdf",
      "version-id": "$CASE_VERSION"
    },
    "reason": "PutObject"
  }
}
EOF

aws lambda invoke --function-name $FUNCTION --payload fileb://dup-event.json out.json
cat out.json
```

```json
{"key": "case-files/0001/brief.pdf", "versionId": "1YJ2VLJzE9mzlqjMwZJ25hkbf1OouyvX",
 "retention": "already-covered", "prefix": "case-files/", "days": 30,
 "retainUntil": "2027-01-10T21:36:22+00:00", "legalHold": "already-on"}
```

`already-covered` and `already-on` mean no write was issued.

### 6. Confirm a failed invocation is kept rather than dropped

Invoke the function asynchronously, the way EventBridge does, with an event it cannot process:

```bash
QUEUE=$(aws cloudformation describe-stacks --stack-name STACK_NAME \
  --query "Stacks[0].Outputs[?OutputKey=='RetentionFailureQueueUrl'].OutputValue" --output text)

echo '{"malformed":true}' > bad-event.json
aws lambda invoke --function-name $FUNCTION --invocation-type Event \
  --payload fileb://bad-event.json out.json

# Two retries first, so this takes two to three minutes.
aws sqs receive-message --queue-url $QUEUE --query 'Messages[0].Body' --output text
```

The record names the condition, the attempt count and the original payload:

```
condition: RetriesExhausted
attempts : 3
errorType: KeyError
original : {"malformed": true}
```

Note `--invocation-type Event`. A synchronous invoke returns the error to you and never reaches the destination.

### 7. Unit tests

The prefix matching, the date arithmetic and the event timestamp parsing are covered by tests that make no AWS calls:

```bash
pip install -r tests/requirements.txt
python3 -m unittest discover -s tests -v
```

```
Ran 19 tests in 0.009s
OK
```

## Cleanup

Object Lock exists to prevent deletion, so the usual one-liner does not work. Deleting the stack first will fail:

```
RecordsBucket  The bucket you tried to delete is not empty.
               You must delete all versions in the bucket. (Status Code: 409)
```

AWS CloudFormation will not remove a bucket that still holds objects, and those objects are locked. Empty it first.

1. See what is holding the bucket. This reports and changes nothing:
    ```bash
    python3 tools/release_locks.py --bucket $BUCKET
    ```
    ```
    Would release 1 legal hold(s)
    Would delete 5 object version(s) and 0 delete marker(s)
    Nothing was changed. Re-run with --confirm to empty the bucket.
    ```

1. Empty it. This permanently deletes every version, turning legal holds off and bypassing governance retention to do it:
    ```bash
    python3 tools/release_locks.py --bucket $BUCKET --confirm
    ```
    ```
    Released 1 legal hold(s)
    Deleted 5 object version(s) and 0 delete marker(s)
    ```

1. Delete the stack:
    ```bash
    sam delete
    ```
1. Confirm the stack has been deleted:
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'STACK_NAME')].StackStatus"
    ```

Nothing is left behind afterwards. The function's log group, `/aws/lambda/STACK_NAME-apply-retention`, is declared in the template rather than created implicitly by Lambda, so it is deleted with the stack instead of lingering with your log data in it. The failure queue goes the same way; if you want to keep any failure records, read them before deleting the stack.

If the first `sam delete` already ran and left the stack in `DELETE_FAILED`, that is recoverable: empty the bucket as above and delete again.

If you deployed with `RetentionMode: COMPLIANCE`, the script cannot help and neither can anyone else. It reports those versions and their retain-until dates, and the bucket cannot be emptied until the last of them passes.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
