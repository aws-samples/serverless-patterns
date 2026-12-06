# Python AWS Lambda consumer for Amazon MSK with IAM authentication

This serverless pattern shows how to deploy and run an AWS Lambda function, written in Python, with an Apache Kafka event source that uses AWS Identity and Access Management (IAM) authentication.

The function consumes records from an Amazon Managed Streaming for Apache Kafka (Amazon MSK) cluster using IAM authentication. The cluster is attached to AWS Lambda as a self-managed Apache Kafka event source with the `IAM_AUTH` authentication type, so the event source mapping signs every connection with the function's execution role. No passwords, certificates, or tokens are stored or rotated.

If you only ever consume from Amazon MSK, the native Amazon MSK event source in [msk-lambda-iam-python-sam](https://serverlessland.com/patterns/msk-lambda-iam-python-sam) ([source](https://github.com/aws-samples/serverless-patterns/tree/main/msk-lambda-iam/python/sam)) is the simpler choice: it takes the cluster ARN and discovers the brokers itself. Choose this pattern when the same event source definition has to work for Amazon MSK and for Apache Kafka clusters you run yourself. A self-managed Apache Kafka event source takes a list of bootstrap servers rather than a cluster ARN, so moving between an Amazon MSK cluster and your own brokers changes only `KafkaBootstrapServers`, and the function code, the error handling, and the rest of the template stay the same. It also shows the `IAM_AUTH` authentication type that the self-managed Apache Kafka event source supports.

## Architecture

![Architecture diagram](architecture.png)

- An Amazon MSK provisioned cluster in private subnets, with IAM access control on its `:9098` listener.
- An Amazon EC2 client instance in a private subnet, with the Kafka tools, the AWS SAM CLI, and this pattern's scripts preinstalled. It reaches the internet through a NAT gateway, and you connect to it through an EC2 Instance Connect Endpoint.
- An AWS Lambda function with a self-managed Apache Kafka event source (`IAM_AUTH`) in the VPC. Its execution role holds the `kafka-cluster` permissions for the cluster, topic, and consumer group.
- An Amazon DynamoDB table that receives one item per Kafka record.

Each record the producer sends is delivered to the AWS Lambda function in batches. The function logs every record to Amazon CloudWatch Logs and stores its fields, together with the Kafka topic, partition, and offset, in Amazon DynamoDB.

Processing is at least once. If a record fails, for example because a DynamoDB write fails, the function reports it in a `batchItemFailures` response, and the event source mapping retries only the records that failed. The table's key is the topic partition plus the offset, so a retried record overwrites its earlier item instead of creating a duplicate.

A record that keeps failing doesn't block its partition. The event source mapping retries it at most 3 times (`MaximumRetryAttempts`; Kafka event sources retry forever by default), then writes it to the on-failure destination, the `<topic>-dlq` topic on the same cluster, with the failure details, and moves on. Lambda writes to that topic with the same `IAM_AUTH` identity it reads with, so the execution role has `kafka-cluster:WriteData` on it. See [Inspect records that failed](#inspect-records-that-failed).

## Requirements

- An AWS account and an IAM principal with permissions to create the resources in `MSKAndClientEC2.yaml`, including named IAM roles.
- The [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/getting-started-install.html), if you deploy the template from the command line. Everything else, including the AWS SAM CLI and the Python toolchain, is installed on the Amazon EC2 client instance.

## Files

| File | Description |
|---|---|
| `MSKAndClientEC2.yaml` | AWS CloudFormation template that creates the VPC, the Amazon MSK cluster, the IAM roles, and the Amazon EC2 client instance. |
| `template_original.yaml` | AWS SAM template for the AWS Lambda function, its Apache Kafka event source, and the Amazon DynamoDB table. At boot, the client instance writes `template.yaml` from it with this environment's values. |
| `events/event.json` | Sample Kafka event for `sam local invoke`. |
| `kafka_event_consumer_function/app.py` | AWS Lambda function handler. Decodes each Kafka record and writes its fields to Amazon DynamoDB. |
| `kafka_event_consumer_function/requirements.txt` | Python dependencies of the AWS Lambda function. |
| `kafka_json_apps/producer.py` | Producer that publishes sample JSON records to the topic. |
| `kafka_json_apps/consumer.py` | Consumer that reads the topic, for testing the cluster without AWS Lambda. |
| `kafka_json_apps/kafka_config.py` | Kafka client configuration shared by the producer and consumer. |
| `scripts/deploy_lambda_iam_cli.sh` | Deploys the AWS Lambda function and its event source with the AWS CLI, as an alternative to AWS SAM. |
| `scripts/teardown_lambda_cli.sh` | Deletes the resources that the AWS CLI deploy script created. |
| `scripts/producer_send.sh` | Sends sample JSON records to a topic. |
| `scripts/consumer_receive.sh` | Reads records from a topic. |
| `scripts/admin_create_topic.sh` | Creates a topic. The client instance runs it at boot for the topic and its `-dlq` on-failure destination topic. |
| `scripts/local_dynamodb.sh` | Starts DynamoDB Local for `sam local invoke`. The client instance runs it at boot. |
| `scripts/bad_invalid_credentials.sh`, `scripts/bad_unauthorized_operations.sh` | Negative tests that show the cluster rejecting invalid credentials and unauthorized operations. |
| `MANUAL_EVENT_SOURCE_SETUP.md` | Step-by-step guide to creating the event source mapping by hand in the AWS Management Console or AWS CLI. |
| `architecture.png` | Architecture diagram. |

## Deploy the AWS CloudFormation template

Deploy `MSKAndClientEC2.yaml` from the [AWS CloudFormation console](https://console.aws.amazon.com/cloudformation/) (**Create stack** > **With new resources** > **Upload a template file**, then acknowledge the creation of IAM resources), or from the AWS CLI on your machine:

```bash
aws cloudformation deploy \
  --template-file MSKAndClientEC2.yaml \
  --stack-name kafka-iam-python \
  --capabilities CAPABILITY_IAM
```

The `Python3Version` parameter selects the AWS Lambda runtime (default `python3.13`). To clone a fork or branch of this repository onto the client instance, set `ServerlessLandGithubLocation` and `ServerlessLandGithubBranch`. `EC2InstanceType` sets the instance type for the client instance and `MSKBrokerInstanceType` for the Amazon MSK brokers (default `m5.large` and `kafka.m5.large`). If the stack fails with an insufficient-capacity error, delete it and deploy again with another allowed type, for example `--parameter-overrides EC2InstanceType=m6i.large`. Pass parameters with `--parameter-overrides`, for example `--parameter-overrides Python3Version=python3.13`.

Creating the Amazon MSK cluster takes 20 to 30 minutes.

## Connect to the Amazon EC2 client instance

When the stack reaches `CREATE_COMPLETE`, open the [Amazon EC2 console](https://console.aws.amazon.com/ec2/), select the instance named **KafkaClientInstance**, and choose **Connect**. On the **EC2 Instance Connect** tab, choose to connect using a private IP through an EC2 Instance Connect Endpoint, select the endpoint this stack created, and choose **Connect**. The instance has no public IP address.

From your machine you can also open a shell with `aws ec2-instance-connect ssh --instance-id <instance-id> --connection-type eice`.

The client instance has already created the Kafka topic, its `-dlq` on-failure destination topic, and written `template.yaml` with this stack's values. Your shell loads the environment from `~/kafka_oauth.env`, including `STACK_NAME`, `PATTERN_PREFIX`, `KAFKA_TOPIC`, and `AWS_REGION`. `PATTERN_PREFIX` (`kafka-` and 8 characters from the stack ID) starts the names of the functions, tables, and log groups you create from the client instance; its IAM role is scoped to that prefix rather than to any stack name.

## Deploy the AWS Lambda function

Choose one of the following options.

### Option A: AWS SAM

```bash
cd ~/serverless-patterns/kafka-lambda-iam-auth-python-sam
sam build
sam deploy --guided --stack-name "$STACK_NAME-sam"
```

Accept the default for every prompt. The parameter defaults already contain this environment's broker endpoints, subnets, security group, and cluster name. Keep the stack name `$STACK_NAME-sam`, or any other name that starts with `$STACK_NAME-`: the client instance's IAM role can only create, change, and delete AWS CloudFormation stacks whose names start with this stack's name followed by `-`.

Run `sam build` and `sam deploy` on the client instance. A fresh clone has no `template.yaml`, because the client instance writes it at boot, and `template_original.yaml` still holds placeholders such as `PYTHON3_VERSION` that `sam build` can't use.

To test the function locally before you deploy, run `sam local invoke --event ./events/event.json` after `sam build`. The client instance runs DynamoDB Local at boot, and the function writes to it whenever it runs under `sam local`, so a local test never touches the deployed table.

### Option B: AWS CLI script

```bash
cd ~/serverless-patterns/kafka-lambda-iam-auth-python-sam/scripts
bash ./deploy_lambda_iam_cli.sh
```

## Send messages to the topic

```bash
cd ~/serverless-patterns/kafka-lambda-iam-auth-python-sam/scripts
sh ./producer_send.sh $KAFKA_TOPIC 10
```

## Verify the AWS Lambda function received the messages

Each record appears in the function's Amazon CloudWatch Logs as a `Received this message from Kafka` entry with its topic, partition, and offset. Set `LOG_GROUP` for the option you deployed, then read the logs:

```bash
# Option A (AWS SAM): the template's log group, which keeps logs for 7 days
LOG_GROUP=$(aws cloudformation describe-stacks --stack-name "$STACK_NAME-sam" \
  --query "Stacks[0].Outputs[?OutputKey=='ConsumerLogGroupName'].OutputValue" --output text)

# Option B (AWS CLI script): the script also sets 7-day retention
LOG_GROUP="/aws/lambda/$PATTERN_PREFIX-cli-consumer"

aws logs tail "$LOG_GROUP" --since 15m
```

You can also open the log group in the [Amazon CloudWatch console](https://console.aws.amazon.com/cloudwatch/).

## Verify the records in Amazon DynamoDB

The function writes one item per record to the table `<prefix>-sam-messages` (Option A) or `<prefix>-cli-messages` (Option B). After sending 10 messages, the table holds 10 new items:

```bash
aws dynamodb scan --table-name "$PATTERN_PREFIX-sam-messages" --select COUNT    # Option A
aws dynamodb scan --table-name "$PATTERN_PREFIX-cli-messages" --select COUNT    # Option B
```

To browse the items, open the table in the [Amazon DynamoDB console](https://console.aws.amazon.com/dynamodbv2/) and choose **Explore table items**.

## Inspect records that failed

Records that still fail after the retries go to `$KAFKA_TOPIC-dlq`. Each message there holds the failure details (`requestContext`, `responseContext`, `KafkaBatchInfo`) and the original record under `payload`. Read them with the consumer client, which may read every topic on the cluster:

```bash
cd ~/serverless-patterns/kafka-lambda-iam-auth-python-sam/scripts
sh ./consumer_receive.sh "$KAFKA_TOPIC-dlq"
```

The topic stays empty while every record is processed successfully.

## Run the negative tests

The scripts in `scripts/` also show the cluster turning away clients that shouldn't get in:

```bash
cd ~/serverless-patterns/kafka-lambda-iam-auth-python-sam/scripts
bash ./bad_invalid_credentials.sh
bash ./bad_unauthorized_operations.sh $KAFKA_TOPIC
```

`bad_invalid_credentials.sh` connects with bogus AWS credentials, and Amazon MSK rejects the SigV4 signature. `bad_unauthorized_operations.sh` uses the producer and consumer IAM roles for actions their IAM policies don't allow, such as the producer creating a topic or the consumer writing to one, and each attempt fails with `TopicAuthorizationException`. Each script prints an `>> expected:` line before every attempt, so you can compare the actual error with it.

## Cleanup

These resources bill continuously until you delete the stacks: the Amazon MSK cluster, the Amazon EC2 client instance, the NAT gateway, and the event source mapping's provisioned poller, which this sample runs in provisioned mode and which is charged for its minimum pollers whether or not messages arrive.

1. Delete the AWS Lambda function with the tool you deployed it with. Each tool removes only the resources it created.

   - Option A (AWS SAM):

     ```bash
     cd ~/serverless-patterns/kafka-lambda-iam-auth-python-sam
     sam delete --stack-name "$STACK_NAME-sam"
     ```

   - Option B (AWS CLI script):

     ```bash
     cd ~/serverless-patterns/kafka-lambda-iam-auth-python-sam/scripts
     bash ./teardown_lambda_cli.sh
     ```

2. Delete the AWS CloudFormation stack from the console or from your machine:

   ```bash
   aws cloudformation delete-stack --stack-name kafka-iam-python
   ```

----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
