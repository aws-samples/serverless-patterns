# Rebuild an Amazon S3 Vectors index nightly with AWS Step Functions and swap a pointer

This pattern rebuilds an Amazon S3 Vectors index from scratch on a schedule, writing batches that stay inside the per-index write limits, then moves an AWS Systems Manager Parameter Store pointer to the new index and deletes the old one.

The live index is never written to. Readers resolve the pointer to find the index that is serving queries, and a rebuild that fails anywhere leaves that pointer exactly where it was, so a bad run degrades to "yesterday's data" rather than a half-written index.

Learn more about this pattern at Serverless Land Patterns: << Add the live URL here >>

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

**Two things to know before you deploy.**

1. Read the [Cleanup](#cleanup) section. Each run creates its index with the S3 Vectors API rather than AWS CloudFormation, so the index is not a stack resource and `sam delete` cannot remove the vector bucket while one exists. A `tools/cleanup.py` script is included.
2. `ScheduleState` defaults to `ENABLED`, which means the stack re-embeds every document every night and bills Amazon Bedrock for it until you delete the stack. Deploy with `ScheduleState=DISABLED` while you evaluate the pattern and start runs by hand.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) installed
* Python 3 installed, or Docker or Finch for `sam build --use-container`. The AWS Lambda function has no dependencies, so the build needs nothing beyond a working Python 3 and pip.
* To run `tools/cleanup.py` on your own machine: `pip install -r tools/requirements.txt`. That floor is `boto3>=1.39.0`, the first release with an `s3vectors` client; earlier versions raise `UnknownServiceError`. The function itself relies on the boto3 bundled with the Lambda Python runtime, which is well past that floor, and it logs the version it found at cold start.
* Access to `amazon.titan-embed-text-v2:0` in Amazon Bedrock, in the Region you deploy to. Check with `aws bedrock list-foundation-models --query "modelSummaries[?contains(modelId,'titan-embed-text')].modelId"`.
* A Region where S3 Vectors is available.

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/sfn-s3vectors-reindex-swap/python/sam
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
    * Set `VectorBucketName`. Vector bucket names are unique within an account and Region, so a second copy of this stack in the same Region needs a different value.
    * Set `ScheduleState` to `DISABLED` unless you want the nightly rebuild running straight away.
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy --guided` mode once and saved arguments to a configuration file (samconfig.toml), you can use `sam deploy` in future to use these defaults.

1. Note the outputs from the SAM deployment process. These contain the resource names and/or ARNs which are used for testing.

## How it works

Most of the workflow is direct AWS SDK calls from AWS Step Functions. Only the embed-and-write step is a Lambda function, because that is the one step that has to combine Amazon Bedrock with S3 Vectors.

1. **ReadLivePointer** reads the Parameter Store value naming the index currently serving queries. On a first run it is `none`.
2. **NameNewIndex** builds a name from `IndexPrefix` and `States.UUID()`.
3. **CreateNewIndex** calls `s3vectors:createIndex`, declaring `text` as a non-filterable metadata key so chunk text does not consume the much smaller filterable metadata budget.
4. **EmbedAndWrite** is a Distributed Map. Its `ItemReader` lists the source prefix, `ItemBatcher` groups `DocumentsPerBatch` documents per worker, and each worker is one Lambda invocation that reads its documents, chunks them, embeds each chunk with Amazon Titan Text Embeddings V2, and writes them with `PutVectors`.
5. **WasAnythingWritten** rejects the run if the Map produced no batches at all.
6. **PromotePointer** writes the new index name to Parameter Store. This is the cutover.
7. **RetireOldIndex** deletes the previous index, but only after the pointer has moved.

A reader resolves the pointer rather than hardcoding an index name:

```bash
INDEX=$(aws ssm get-parameter --name /STACK_NAME/vectors/live-index \
  --query 'Parameter.Value' --output text)
```

### Staying inside the write limits

Amazon S3 Vectors publishes [several write limits per index](https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-vectors-limitations.html), and the one that binds a bulk rebuild is not the obvious one:

| Limit | Value |
| --- | --- |
| Vectors per `PutVectors` call | 500 |
| `PutVectors` and `DeleteVectors` requests per second, per index | 1,000 |
| Vectors inserted or deleted per second, per index | 2,500 |
| Throughput | 140 MBps |
| Request payload | 20 MiB |

At the maximum batch size those first two allow 500,000 vectors a second, so the request-rate ceiling never binds. **The 2,500 vectors per second ceiling does**, and five full batches a second reaches it exactly.

Every worker writes to the same index, so the budget is shared and each worker takes an equal slice:

```
interval = VectorsPerRequest x MapConcurrency / TargetVectorsPerSecond
```

At the defaults that is `500 x 5 / 2500`, one `PutVectors` call per worker per second, five workers, 2,500 vectors a second in aggregate. Lower `TargetVectorsPerSecond` to leave headroom for another writer on the same index. Crossing a limit returns `429 TooManyRequestsException`; pacing is the primary control and the botocore standard retry mode is the backstop.

`MAP_CONCURRENCY` in the function's environment and `MaxConcurrency` on the Map state are set from the same parameter. They have to agree, or the pacing is wrong.

### What happens when a rebuild fails

The live index is never touched, so there is nothing to undo on it.

* A worker that fails after its retries fails the Map, because `ToleratedFailurePercentage` is 0. A `Catch` then runs **DiscardNewIndex**, which deletes the partly built index, and the execution ends on a `RebuildFailed` state. The pointer was never written.
* **WasAnythingWritten** totals the `written` counts the workers returned and refuses to promote an index that nothing landed in. It counts vectors rather than batches on purpose: a prefix holding only the zero-byte object a console "folder" creates still produces a batch, and the function skips that object, so a batch having run is not evidence that anything was stored. That state is the one place the workflow uses JSONata, for `$sum`; everything else stays on JSONPath.
* **PromotePointer** retries, and catches to the same discard path. A throttled `PutParameter` would otherwise end the run with a complete new index that nothing points at. Writing the same value with `Overwrite` is idempotent, so retrying is always safe.
* **RetireOldIndex** retries but deliberately does not catch. By that point the pointer has moved and readers are on the new index, so the run must not be rolled back. A delete that fails every retry fails the execution instead, which is the right outcome: the pointer no longer names the old index, so nothing else will ever come back to remove it, and it needs a person. `tools/cleanup.py` lists and deletes every index in the bucket if you need to tidy up.

The function needs no on-failure destination. Step Functions invokes it synchronously, so a failure propagates into the Map rather than disappearing, and the source documents are still in Amazon S3 for the next run to re-read. Nothing is lost by a failed rebuild except a night of freshness, and the failed execution is visible in the Step Functions history. An alarm on the state machine's `ExecutionsFailed` metric is the right monitor.

The one genuinely asynchronous hand-off is Amazon EventBridge Scheduler starting the execution. That has a retry policy and a dead-letter queue, so a trigger that could not be delivered is parked in `ScheduleFailureQueue` rather than vanishing.

## Testing

Deploy with `ScheduleState=DISABLED` and start runs by hand. Pull the names you need from the outputs:

```bash
STACK=STACK_NAME
SOURCE=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='SourceBucketName'].OutputValue" --output text)
SM=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='StateMachineArn'].OutputValue" --output text)
VECTORS=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='VectorBucket'].OutputValue" --output text)
POINTER=/$STACK/vectors/live-index
```

### 1. Upload documents and run a rebuild

Any UTF-8 text will do. These results come from six documents of roughly 200,000 characters each, which at the default 1,000-character chunks with 100 of overlap is 223 chunks per document.

```bash
aws s3 cp ./my-documents/ s3://$SOURCE/documents/ --recursive
aws stepfunctions start-execution --state-machine-arn $SM
```

With `DocumentsPerBatch=3` and `MapConcurrency=2` the six documents become two batches of three, and the run took 75 seconds:

```bash
aws ssm get-parameter --name $POINTER --query 'Parameter.Value' --output text
```

```
docs-36c59544-3d69-4847-a93d-8ab13aca3445
```

Each worker logs what it wrote:

```
Wrote 669 vectors from 3 document(s) into docs-36c59544-... in 2 request(s)
Wrote 669 vectors from 3 document(s) into docs-36c59544-... in 2 request(s)
```

669 vectors in **2 requests** is the batching doing its job: one full call of 500, then the remaining 169. Two workers, 1,338 vectors, which is what the index holds:

```bash
aws s3vectors list-vectors --vector-bucket-name $VECTORS \
  --index-name $(aws ssm get-parameter --name $POINTER --query 'Parameter.Value' --output text) \
  --max-results 1000 --query 'length(vectors)'
```

### 2. Run it again and watch the pointer move

```bash
OLD=$(aws ssm get-parameter --name $POINTER --query 'Parameter.Value' --output text)
aws stepfunctions start-execution --state-machine-arn $SM
# once it succeeds
aws ssm get-parameter --name $POINTER --query 'Parameter.Value' --output text
aws s3vectors list-indexes --vector-bucket-name $VECTORS --query 'indexes[].indexName'
```

The pointer names a new index, and only that index remains:

```
docs-c5fb1daa-0d24-42a8-b550-b06ff1199df5   <- pointer, was docs-e568ffc9-...
[ "docs-c5fb1daa-0d24-42a8-b550-b06ff1199df5" ]
```

The retired index is gone:

```bash
aws s3vectors get-index --vector-bucket-name $VECTORS --index-name $OLD
```

```
An error occurred (NotFoundException) when calling the GetIndex operation:
The specified index could not be found
```

### 3. Confirm a failed rebuild leaves the live index alone

Point the function at a model that does not exist, so every worker fails.

`update-function-configuration --environment` **replaces** the whole variable map rather than merging into it, so passing only `MODEL_ID` would drop `SOURCE_BUCKET`, `VECTOR_BUCKET` and the pacing settings, and putting `MODEL_ID` back afterwards would not bring them with it. Read the current map and change the one key:

```bash
FUNCTION=$(aws cloudformation describe-stacks --stack-name $STACK \
  --query "Stacks[0].Outputs[?OutputKey=='EmbedBatchFunctionName'].OutputValue" --output text)
LIVE=$(aws ssm get-parameter --name $POINTER --query 'Parameter.Value' --output text)

BROKEN=$(aws lambda get-function-configuration --function-name $FUNCTION \
  --query 'Environment.Variables' --output json \
  | jq -c '.MODEL_ID = "amazon.titan-embed-text-DOES-NOT-EXIST" | {Variables: .}')

aws lambda update-function-configuration --function-name $FUNCTION --environment "$BROKEN"
aws lambda wait function-updated --function-name $FUNCTION
aws stepfunctions start-execution --state-machine-arn $SM
```

The execution fails on the pattern's own `Fail` state, not on a raw exception:

```json
{ "status": "FAILED", "error": "RebuildFailed" }
```

And nothing about the serving index changed. The pointer still names it, the half-built index has been deleted, and all 1,338 vectors are still there:

```
live index before: docs-c5fb1daa-0d24-42a8-b550-b06ff1199df5
live index after : docs-c5fb1daa-0d24-42a8-b550-b06ff1199df5
indexes          : [ "docs-c5fb1daa-0d24-42a8-b550-b06ff1199df5" ]
vectors intact   : 1338
```

Put the function back the same way, which keeps the other variables for the same reason:

```bash
FIXED=$(aws lambda get-function-configuration --function-name $FUNCTION \
  --query 'Environment.Variables' --output json \
  | jq -c '.MODEL_ID = "amazon.titan-embed-text-v2:0" | {Variables: .}')

aws lambda update-function-configuration --function-name $FUNCTION --environment "$FIXED"
aws lambda wait function-updated --function-name $FUNCTION
```

`sam deploy` will **not** undo this. The template's value never changed, so CloudFormation sees nothing to update and leaves the edited variable in place.

### 4. Confirm a source with nothing to embed does not promote an empty index

The interesting case is not an empty prefix, it is a prefix that looks non-empty. Create the zero-byte object an S3 console "folder" leaves behind, point the rebuild at it, and run:

```bash
aws s3api put-object --bucket $SOURCE --key "folderonly/" --content-length 0
sam deploy --parameter-overrides SourcePrefix=folderonly/ ...
aws stepfunctions start-execution --state-machine-arn $SM
```

The `ItemReader` finds that object, so a batch really does run. The function skips it, because a key ending in `/` has no content to embed, and the batch returns:

```json
[{ "written": 0, "requests": 0 }]
```

A batch having run is therefore not evidence that anything was stored, which is why the guard totals `written` rather than counting batches. The run fails and the pointer does not move:

```json
{ "status": "FAILED", "error": "RebuildFailed" }
```

```
live index before: docs-c9a280f7-9b3e-4b26-af77-d4697ab54bfe
live index after : docs-c9a280f7-9b3e-4b26-af77-d4697ab54bfe
indexes          : [ "docs-c9a280f7-9b3e-4b26-af77-d4697ab54bfe" ]
```

An entirely empty prefix produces zero batches and fails the same guard for the same reason.

Put `SourcePrefix` back to `documents/` afterwards.

### 5. Unit tests

The chunking and the pacing arithmetic are covered by tests that make no AWS calls:

```bash
python3 -m unittest discover -s tests -v
```

```
Ran 18 tests in 0.002s
OK
```

## Cleanup

Two things block deletion here, and only one of them is the usual one.

```
SourceBucket  The bucket you tried to delete is not empty (409)
VectorBucket  The specified vector bucket is not empty (409)
```

The source bucket still holds your documents. The vector bucket still holds an index, and that index was created by the workflow through the S3 Vectors API rather than by CloudFormation, so it is not a stack resource and deleting the stack does not remove it.

1. See what is left. This reports and changes nothing:
    ```bash
    python3 tools/cleanup.py --stack-name $STACK
    ```
    ```
    Would delete 1 index(es) from vector bucket reindex-swap-vectors
      docs-c5fb1daa-0d24-42a8-b550-b06ff1199df5
    Would delete 6 object(s) from source bucket sfn-s3vectors-reindex-swap-sourcebucket-...
    Nothing was changed. Re-run with --confirm, then run sam delete.
    ```

1. Empty both buckets. This permanently deletes the index and the documents:
    ```bash
    python3 tools/cleanup.py --stack-name $STACK --confirm
    ```

1. Delete the stack:
    ```bash
    sam delete
    ```
1. Confirm the stack has been deleted:
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'STACK_NAME')].StackStatus"
    ```

Nothing is left behind afterwards. The function's log group, `/aws/lambda/STACK_NAME-embed-batch`, is declared in the template rather than created implicitly by Lambda, so it is deleted with the stack instead of lingering with your log data in it. The schedule's dead-letter queue goes the same way; read anything in it first if you care about it.

If you already ran `sam delete` and the stack is in `DELETE_FAILED`, that is recoverable: run the script as above and delete again.

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
