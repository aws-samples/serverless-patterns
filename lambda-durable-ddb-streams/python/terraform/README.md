# Amazon DynamoDB Streams to an AWS Lambda durable function (Terraform)

Write a product to Amazon DynamoDB and follow it through three checkpointed Python steps. The processor validates the product, saves an enriched item and writes a notification to an audit table. Only the source table has a stream.

## Requirements

- An AWS account with permission to manage DynamoDB, AWS Lambda, IAM roles and CloudWatch Logs in a [Region that supports durable functions](https://docs.aws.amazon.com/lambda/latest/dg/durable-supported-runtimes.html).
- Git, Terraform 1.7 or later, and a configured AWS CLI that includes `aws lambda list-durable-executions-by-function`.
- Python 3.11 or later with pip for packaging and the local durable execution tests.

DynamoDB, Lambda durable executions and logs can incur charges. Destroy the sample after testing.

## Deployment Instructions

1. Clone the repository and enter the pattern folder.

   ```bash
   git clone https://github.com/aws-samples/serverless-patterns.git
   cd serverless-patterns/lambda-durable-ddb-streams/python/terraform
   ```

2. Set `AWS_REGION` and choose a unique prefix. Keep these values in the same shell through cleanup.

   ```bash
   export TF_VAR_aws_region="${AWS_REGION:?Set AWS_REGION}"
   export TF_VAR_name="durable-stream-$(date +%s)"
   ```

3. Package the handler with its tested durable execution SDK. The SDK bundled with Lambda can differ from the version used by the local runner. This example uses Linux wheels for the function's Python 3.14 runtime. Repeat this step after changing `processor.py` or `requirements.txt`, starting with a fresh `package` directory.

   ```bash
   python3 -m venv .venv
   .venv/bin/python -m pip install --only-binary=:all: --platform manylinux2014_x86_64 \
     --implementation cp --python-version 3.14 --no-compile --target package -r requirements.txt
   cp processor.py package/
   ```

4. Review the plan and deploy.

   ```bash
   terraform init
   terraform plan
   terraform apply
   ```

## How it works

Lambda polls the stream from `TRIM_HORIZON` in batches of up to five. The mapping targets a published function version. Each batch runs synchronously with a 15-minute durable execution limit.

For each insert or update, the function checkpoints three steps.

1. **Validate** requires nonblank string values for `pk` and `name`.
2. **Enrich** writes the current name, its length, the category, a description flag and the event type to the processed table. The source key identifies the row.
3. **Notify** writes an audit item keyed by the stream event ID. Repeating the same write replaces that item. A later update has a different event ID and creates another entry.

Deletes leave both output tables intact. On invalid input or a failed step, the function stops at the first failed record and returns its [sequence number](https://docs.aws.amazon.com/lambda/latest/dg/services-ddb-batchfailurereporting.html). Lambda retries from that point, including later records. The mapping allows three retries and then discards the failing records. This example has no failure destination.

## Testing

1. After initialization, run the Terraform mock tests. The optional Python tests use the AWS durable execution test runner and mock DynamoDB writes. Run them in a virtual environment with the Region set.

   ```bash
   terraform test
   .venv/bin/python -m pip install -r requirements.txt aws-durable-execution-sdk-python-testing
   AWS_EC2_METADATA_DISABLED=true AWS_DEFAULT_REGION="$TF_VAR_aws_region" \
     .venv/bin/python -m unittest discover -s tests -v
   ```

2. Check the mapping. Wait until the state is `Enabled`, then write a new item.

   ```bash
   aws lambda get-event-source-mapping --uuid "$(terraform output -raw mapping_id)" \
     --query State --output text
   ```

   ```bash
   aws dynamodb put-item --table-name "$(terraform output -raw source_table)" \
     --item '{"pk":{"S":"book-1"},"name":{"S":"Notebook"},"category":{"S":"Office"}}'
   ```

3. Allow time for the stream to deliver the item. Repeat these reads until the processed item shows `Notebook`, length 8, and one audit entry shows `INSERT` for `book-1`. The scan is for this small example table.

   ```bash
   aws dynamodb get-item --table-name "$(terraform output -raw processed_table)" \
     --consistent-read --key '{"pk":{"S":"book-1"}}' --query Item
   aws dynamodb scan --table-name "$(terraform output -raw notifications_table)" \
     --consistent-read --filter-expression 'record_pk = :pk' \
     --expression-attribute-values '{":pk":{"S":"book-1"}}' --query Items
   ```

4. Inspect the latest successful execution. Look for the completed `validate`, `enrich` and `notify` steps. If the execution is still running, retry the lookup after it finishes.

   ```bash
   processor=$(terraform output -raw processor_arn)
   execution=$(aws lambda list-durable-executions-by-function \
     --function-name "${processor%:*}" --qualifier "${processor##*:}" \
     --statuses SUCCEEDED --max-items 1 --query 'DurableExecutions[0].DurableExecutionArn' --output text)
   if test -n "$execution" && test "$execution" != None; then
     aws lambda get-durable-execution-history --durable-execution-arn "$execution" \
       --query 'Events[].[EventType,Name]' --output table
   else
     echo "No successful execution yet. Repeat the lookup after the batch finishes."
   fi
   ```

## Cleanup

Wait for the execution to finish. Destroy the resources, including the three tables and their data. Verify that the state list is empty.

```bash
terraform destroy
terraform state list
```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
