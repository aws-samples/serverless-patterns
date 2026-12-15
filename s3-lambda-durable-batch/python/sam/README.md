# Amazon S3 batch processing with AWS Lambda durable functions

This pattern processes thousands of Amazon S3 objects in one run. A durable orchestrator function lists the input, packs the files into partitions, calls a worker function once per partition, and writes a manifest that records the result for every file. A failed run can be retried so that it works only on the files that failed.

This sample works with AWS Lambda.

Learn more about this pattern at Serverless Land Patterns: << Add the live URL here >>

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

This is sample code, for non-production usage. You should work with your security and legal teams to meet your organizational security, regulatory and compliance requirements before deployment.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) CLI 1.151.0 or later. Versions before 1.150.0 do not know the `DurableConfig` property. Versions before 1.151.0 do not attach the AWS managed durable execution policy to the function's role, which this template relies on.
* Python 3.11 or later (the [durable execution SDK](https://docs.aws.amazon.com/durable-execution/sdk-reference/languages/python/) and the unit tests need it), or Docker or Finch for `sam build --use-container`

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/s3-lambda-durable-batch/python/sam
    ```
1. Build the functions. The template uses a Python runtime that has to match the Python on your machine, so use `--use-container` if it does not:
    ```
    sam build
    ```
1. Deploy the AWS resources for the pattern as specified in the template.yaml file:
    ```
    sam deploy --guided
    ```
1. During the prompts:
    * Enter a stack name of 50 characters or fewer. Function names are built from it.
    * Enter the desired AWS Region.
    * Leave `InputPrefix` as `input/` unless your files live elsewhere. It must end with `/` and cannot be empty. The functions can read only this prefix.
    * Leave `MaxFileBytes` at 2147483648 (2 GB). It is the largest input file the stack processes. A start event can lower it but not raise it.
    * Leave `WorkerMemorySize` as it is. Memory sets how fast the worker runs, not how large a file it can handle.
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy --guided` once and saved arguments to samconfig.toml, you can use `sam deploy` in future.

1. Note the outputs: `BucketName`, `OrchestratorFunctionName` and `OrchestratorAliasArn`. They are used for testing.

## How it works

Everything a run writes goes under `runs/<run_id>/` in the one bucket.

1. **Plan** (one durable step). The orchestrator lists every object under `input_prefix`. It leaves out empty objects, marks objects larger than `max_file_bytes` as `oversize`, and packs the rest into partitions, largest files first, within `max_files_per_partition` and `max_bytes_per_partition`. Each partition's file list goes to `plan/part-NNNN.json`. The step returns only partition IDs, because a durable operation's payload is limited to 1 MB.
2. **Fan out** (`context.map`). For each partition, with `max_concurrency` at a time, the orchestrator makes a durable invoke of the worker, a separate plain function with its own memory, timeout and `/tmp`. If the worker fails, the orchestrator waits 60 seconds with a durable wait (no compute is billed) and invokes it once more. If that also fails, the partition's files are recorded as failed and the map carries on.
3. **Merge** (one durable step). The orchestrator reads the part files and writes `manifest.json`.

For each file, the worker streams the input from S3 through `transform_stream` into a temporary file (in memory up to 8 MiB, then `/tmp`) and uploads it to `output/<key>` with boto3's [`upload_fileobj`](https://boto3.amazonaws.com/v1/documentation/api/latest/reference/services/s3/client/upload_fileobj.html), which uses a multipart upload above 8 MiB. The object's metadata holds the output's SHA-256 and the input's ETag. If an output with the same input ETag already exists, the file is `skipped`, so invoking a worker twice is safe. This check trusts the metadata, so an output edited by hand is not detected. If the transform raises, the input is copied to `quarantine/<key>` with a `<key>.error.json` file and marked `quarantined`. If S3, the network or the disk fails (a boto3, botocore or `OSError` error), the file is marked `failed`.

`src/transform.py` holds a stand-in `transform_stream(source, sink)` that gzip-compresses the file and rejects input that starts with `BAD`. Replace it with your own logic: call `source.read(size)` until it returns `b""`, call `sink.write(data)`, and raise any exception for a bad record. To reuse a function from bytes to bytes, use `transform_stream = from_bytes(my_function)`. It holds the whole file and output in memory.

Start event fields: `run_id` (required, 1 to 64 characters from `A-Za-z0-9-_`, also the durable execution name), `input_prefix` (required, must start with the stack's `InputPrefix`), `max_files_per_partition` (50), `max_bytes_per_partition` (512 MB), `max_file_bytes` (the stack's `MaxFileBytes`, lower only), `max_concurrency` (5) and `retry_of`.

`manifest.json` holds:

| Field | Meaning |
| --- | --- |
| `run_id`, `retry_of` | This run, and the run it retries (or `null`) |
| `started_at`, `finished_at` | UTC times |
| `config` | The settings the run used, including the effective `max_file_bytes` |
| `function_versions` | The orchestrator version and the worker versions seen |
| `counts` | `succeeded`, `skipped`, `failed`, `quarantined`, `oversize`, `empty` and `total` |
| `files` | Per file: `key`, `size`, `etag`, `status`, `output_key`, `output_sha256`, `error` |

**Retrying a run.** Start a new run with a new `run_id` and `retry_of` set to the earlier run's ID. It plans only files that failed, are not in that manifest, or were `oversize` and now fit. Quarantined files are not retried. The earlier manifest is left unchanged, and `retry_of` must name an original run, not a retry.

**Run names.** Starting a run with a name that already exists does not start a second run. With an asynchronous invoke, a different payload also returns HTTP 202 with no error and no second run. Use a new `run_id` to run again with different settings. See [Idempotency](https://docs.aws.amazon.com/lambda/latest/dg/durable-execution-idempotency.html).

Operation names are `plan`, `partitions`, `part-0007`, `part-0007-retry-wait`, `part-0007-retry` and `merge`, so a replay always finds the same names.

## Testing

Replace `STACK_NAME` with your stack name and run the commands from `s3-lambda-durable-batch/python/sam`.

1. Read the stack outputs:
    ```bash
    BUCKET=$(aws cloudformation describe-stacks --stack-name STACK_NAME \
      --query "Stacks[0].Outputs[?OutputKey=='BucketName'].OutputValue" --output text)
    FUNCTION=$(aws cloudformation describe-stacks --stack-name STACK_NAME \
      --query "Stacks[0].Outputs[?OutputKey=='OrchestratorFunctionName'].OutputValue" --output text)
    ```
1. Upload 2,000 small files (20 of them bad, starting with `BAD`) and 3 larger files of 2,000,000 random bytes. Install boto3 first with `pip install boto3` if needed:
    ```bash
    python3 scripts/seed_inputs.py --bucket "$BUCKET" --large 3
    ```
1. Start a run. A durable function must be invoked through a version or alias, so use `live`. The invoke is asynchronous because a run can outlast a CLI call. This run lowers `max_file_bytes` to 1,000,000, so the 3 larger files come out `oversize`:
    ```bash
    aws lambda invoke --function-name "$FUNCTION" --qualifier live \
      --invocation-type Event --durable-execution-name run-001 \
      --cli-binary-format raw-in-base64-out \
      --payload '{"run_id":"run-001","input_prefix":"input/","max_file_bytes":1000000}' \
      response.json
    ```
1. Wait until the status is `SUCCEEDED`. Pass the ARN to `aws lambda get-durable-execution --durable-execution-arn ARN` to see the result:
    ```bash
    aws lambda list-durable-executions-by-function --function-name "$FUNCTION" \
      --durable-execution-name run-001 \
      --query "DurableExecutions[0].[Status,DurableExecutionArn]" --output text
    ```
1. Read the manifest. You should see 1,980 `succeeded`, 20 `quarantined`, 3 `oversize` and 2,003 in total, over 40 partitions:
    ```bash
    aws s3 cp "s3://$BUCKET/runs/run-001/manifest.json" - \
      | python3 -c "import json,sys; print(json.load(sys.stdin)['counts'])"
    ```
1. Start a retry run. `events/retry-run.json` does not set `max_file_bytes`, so the stack's value applies and the 3 `oversize` files now fit. The new manifest shows 3 `succeeded`, and `run-001`'s manifest is unchanged:
    ```bash
    aws lambda invoke --function-name "$FUNCTION" --qualifier live \
      --invocation-type Event --durable-execution-name run-002 \
      --cli-binary-format raw-in-base64-out \
      --payload file://events/retry-run.json response.json
    aws s3 cp "s3://$BUCKET/runs/run-002/manifest.json" - \
      | python3 -c "import json,sys; m=json.load(sys.stdin); print(m['retry_of'], m['counts'])"
    ```
1. Run the unit tests. They use a simulated S3 and the local durable test runner, so they need no AWS account:
    ```bash
    python3 -m venv .venv && . .venv/bin/activate
    pip install -r src/requirements.txt -r tests/requirements.txt
    pytest
    ```

To see the worker-failure path in the cloud, set the worker's `Timeout` to `1` and add [`AutoPublishAliasAllProperties: true`](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/sam-resource-function.html) to it (SAM does not publish a new version for a `Timeout` change alone). After `sam build` and `sam deploy`, start a run on at least 50 files. Each partition times out twice and its files are recorded as `failed`. Undo both changes afterwards.

## Choosing compute

| Work per file | Use |
| --- | --- |
| Each partition finishes in under 30 minutes | This pattern |
| Single tasks that run for hours, such as a two-hour transcode | AWS Batch |
| Very large inputs, or more partitions than the cap below | [AWS Step Functions Distributed Map with AWS Lambda durable functions](https://serverlessland.com/patterns/cdk-sfn-dmap-df) |

## Limits

* **Function timeout:** [1,800 seconds](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html), launched on 2026-11-19 ([announcement](https://aws.amazon.com/about-aws/whats-new/2026/11/aws-lambda-30-minute-ondemand-event-functions/)). The worker is set to 900. A partition runs its files one after another, so raise the worker's `Timeout` or lower `max_files_per_partition` for large files. This sample has not been timed on large files.
* **Durable execution:** [30,000 operations, 100 MB written and 1 MB per operation payload](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html). The template sets an [execution timeout](https://docs.aws.amazon.com/lambda/latest/dg/durable-basic-concepts.html) of 24 hours and a retention period of 7 days.
* **Partition cap:** 7,000 partitions per run. A run uses 4 operations plus 2 per partition, and 2 more for each partition that retries, so 7,000 partitions with every one retrying use 28,004 of the 30,000. With the defaults, that is 350,000 files. For more, raise the per-partition caps, narrow `input_prefix`, split the input across runs, or use Step Functions Distributed Map.
* **Output size:** the worker streams each input, so memory does not have to fit the file. One output is built in `/tmp` before upload, and the template gives the worker the [maximum 10,240 MB](https://docs.aws.amazon.com/lambda/latest/dg/configuration-ephemeral-storage.html), so an output larger than that fails with a full disk and the file is `failed`. Lambda [allocates CPU in proportion to memory](https://docs.aws.amazon.com/lambda/latest/dg/configuration-memory.html), so more memory is faster. `from_bytes` holds the whole input and output in memory, so size `WorkerMemorySize` above both.
* **`MaxFileBytes`:** the stack parameter is the ceiling for `max_file_bytes`. A start event can lower it for one run and cannot raise it.
* **Bad records over 5 GB:** quarantine uses [CopyObject](https://docs.aws.amazon.com/AmazonS3/latest/API/API_CopyObject.html), which copies up to 5 GB in one call. A larger bad record is recorded as `failed`.
* **Incomplete uploads:** boto3 [aborts a multipart upload when a part fails](https://github.com/boto/s3transfer/blob/develop/s3transfer/tasks.py). A function that times out mid-upload leaves it open until the bucket's lifecycle rule [aborts it](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpu-abort-incomplete-mpu-lifecycle-config.html) after 7 days.
* **Function memory:** [new accounts have reduced memory quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html), and a new account can be limited to 3,008 MB, which is why both functions use 3,008 MB (the worker's is the `WorkerMemorySize` default, the orchestrator's is fixed in the template). A larger `MemorySize` is rejected at deploy.
* **Concurrency:** the orchestrator and every worker count against your account's limit, and [new accounts have reduced quotas](https://docs.aws.amazon.com/lambda/latest/dg/gettingstarted-limits.html), as low as 10. Run `aws lambda get-account-settings --query AccountLimit` and keep `max_concurrency` at least 2 below `UnreservedConcurrentExecutions`. The default of 5 fits a limit of 10. A throttled worker is retried once after 60 seconds, then its files are recorded as `failed`. A retry run with a lower `max_concurrency` picks them up. See [Lambda concurrency](https://docs.aws.amazon.com/lambda/latest/dg/lambda-concurrency.html).
* **Planning errors:** an error inside the plan step (a missing `retry_of` manifest, or more than 7,000 partitions) is retried by the durable step's default retry strategy, which makes [6 attempts with delays that grow from 5 to 60 seconds](https://github.com/aws/aws-durable-execution-sdk-python/blob/HEAD/packages/aws-durable-execution-sdk-python/src/aws_durable_execution_sdk_python/retries.py), so the run takes about 1 to 2 minutes to fail. Errors in the start event (`run_id`, `input_prefix`, `max_file_bytes`) fail at once.
* **Merge size:** the merge step holds the whole manifest in memory, at about 500 bytes a file, so the orchestrator's 3,008 MB covers roughly 300,000 files (an estimate), below the 350,000-file cap of the defaults. For a run near the cap, raise its `MemorySize` once your account's memory quota allows it.

## Security

* **Roles.** SAM attaches the AWS managed policy [AWSLambdaBasicDurableExecutionRolePolicy](https://docs.aws.amazon.com/aws-managed-policy/latest/reference/AWSLambdaBasicDurableExecutionRolePolicy.html) to the orchestrator. It allows the log and durable execution actions on all resources. To narrow it, give the orchestrator its own role with `lambda:CheckpointDurableExecution` and `lambda:GetDurableExecutionState` on `function:<name>:*`, the log stream actions on its log group, and the S3 and invoke statements from the template. See [Security and permissions for Lambda durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-security.html).
* **S3 access.** `InputPrefix` must be non-empty, end with `/`, and not start with `/` or `runs/`. The template enforces this and the orchestrator checks it again before any S3 call, because an empty prefix would open the whole bucket. Each role gets statements for named prefixes only, and none has bucket-wide object access. The worker has `s3:PutObject`, which also covers [multipart uploads](https://docs.aws.amazon.com/AmazonS3/latest/userguide/mpuoverview.html), and `s3:AbortMultipartUpload` on `runs/*/output/*`. It cannot list the bucket, so S3 answers [403 instead of 404](https://docs.aws.amazon.com/AmazonS3/latest/API/API_HeadObject.html) for an output that does not exist, and the worker treats both as "not there". The orchestrator can list `runs/` so that a missing `retry_of` manifest is reported as missing.
* **Bucket.** Block Public Access is on, objects are owned by the bucket owner, default encryption is SSE-S3, and a bucket policy denies requests that do not use TLS 1.2 or later. A lifecycle rule expires everything under `runs/` after 30 days. Your input files are not expired.
* **Checkpoints.** SSE-S3 does not cover durable execution checkpoints, which Lambda always encrypts at rest. To use your own key, add `KMSKeyArn` to `DurableConfig`. See [durable function encryption](https://docs.aws.amazon.com/lambda/latest/dg/durable-encryption.html). The template does not set it.
* **Logs.** Both functions write to log groups the template creates, with 14 days of retention.
* **Production settings.** This sample leaves out [S3 server access logging](https://docs.aws.amazon.com/AmazonS3/latest/userguide/ServerLogs.html), [versioning](https://docs.aws.amazon.com/AmazonS3/latest/userguide/Versioning.html), [Object Lock](https://docs.aws.amazon.com/AmazonS3/latest/userguide/object-lock.html) and [KMS encryption of the log groups](https://docs.aws.amazon.com/AmazonCloudWatch/latest/logs/encrypt-log-data-kms.html), to keep cleanup to one `aws s3 rm` command. Consider them for production.

## Cost

An estimate for the test run above (40 partitions, plus 2,000 seed uploads), using [us-east-1 prices](https://aws.amazon.com/lambda/pricing/) as listed on 2026-12-10. Check the pricing pages for [Lambda](https://aws.amazon.com/lambda/pricing/) and [Amazon S3](https://aws.amazon.com/s3/pricing/) before you rely on it.

| Item | Quantity | Price | Estimate |
| --- | --- | --- | --- |
| Durable operations and data written | 84 operations | $0.000008 each, $0.25 per GB | $0.001 |
| Worker duration, arm64, 3,008 MB (measured about 4 seconds per partition in a test run), plus 10,240 MB of `/tmp` | about 470 GB-s | $0.0000133334 per GB-s | $0.006 |
| Orchestrator duration, arm64, 3,008 MB (assumes up to 100 short invocations of about 2 seconds) | about 600 GB-s | $0.0000133334 per GB-s | $0.008 |
| S3 requests: PUT, COPY and LIST (2,100 in the run, 2,000 for the seed), GET and HEAD | about 4,100 and 4,100 | $0.005 and $0.0004 per 1,000 | $0.023 |
| Lambda requests, S3 storage, durable data retention | small | | about $0 |
| **Total** | | | **about $0.04** |

The worker duration was measured in one test run. The orchestrator duration is an assumption, so measure your own run in Amazon CloudWatch Logs. The estimate leaves out CloudWatch Logs ingestion and data transfer. Durable function prices are on the [Lambda pricing page](https://aws.amazon.com/lambda/pricing/), and [how operations are metered](https://docs.aws.amazon.com/lambda/latest/dg/durable-execution-sdk.html) has no row for invoke, so the estimate counts one operation for each.

## Cleanup

1. Stop any durable executions that are still running, so nothing writes to the bucket while you empty it:
    ```bash
    aws lambda list-durable-executions-by-function --function-name "$FUNCTION" \
      --statuses RUNNING PAUSING PAUSED \
      --query "DurableExecutions[].DurableExecutionArn" --output text
    aws lambda stop-durable-execution --durable-execution-arn EXECUTION_ARN
    ```
1. Empty the bucket. CloudFormation cannot delete a bucket that has objects in it:
    ```bash
    aws s3 rm "s3://$BUCKET" --recursive
    ```
1. Delete the stack:
    ```bash
    sam delete --stack-name STACK_NAME
    ```
1. Confirm the stack has been deleted:
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'STACK_NAME')].StackStatus"
    ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
