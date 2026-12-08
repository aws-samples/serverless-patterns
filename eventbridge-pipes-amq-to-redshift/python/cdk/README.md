# Amazon MQ for ActiveMQ Integration with Amazon Redshift using Amazon EventBridge Pipes 

This pattern demonstrates how to send messages from Amazon MQ for ActiveMQ to an Amazon Redshift cluster using Amazon EventBridge Pipes and utilizing Amazon Redshift data API queries as a target.

When using Message-Oriented Middleware such as ActiveMQ or RabbitMQ message brokers, often messages are moved to Dead Letter Queues (DLQs) due to processing errors at consumer or invalid message or if messages are expired. This pattern can help to move the DLQ messages into Amazon Redshift database for analyzing later without writing any code or managing separate consumer application to process the DLQs messages.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/eventbridge-pipes-amq-to-redshift-cdk-python

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

### Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Cloud Development Kit](https://docs.aws.amazon.com/cdk/v2/guide/getting_started.html) installed
* [Python 3.x Installed](https://www.python.org/) Python 3.x installed with pip.

## Getting Started
The entire solution is built using the AWS Cloud Development Kit (CDK) in Python. The instructions below shows how solution works, deployment instructions, testing steps and cleanup.

### How it works
The solution creates an Amazon MQ for ActiveMQ message broker, an Amazon Redshift cluster, an AWS Step Functions Express workflow, and an EventBridge pipe that connects them.
- The pipe creates consumers for the `ActiveMQ.DLQ` queue and polls it for new messages.
- The pipe's enrichment step calls the Express workflow. The workflow wraps each message's `data` as `{"body": "..."}`, encodes it as Base64 and returns a fixed `INSERT` statement that decodes it in Redshift: `insert into messages(message) values(JSON_PARSE(FROM_VARBYTE(TO_VARBYTE('<base64>', 'base64'), 'utf8')));`
- The pipe runs those statements with the Redshift Data API, which adds the messages to the `messages` table in the `private` database of the `pipestarget` cluster.

Message contents are untrusted input. Base64 text contains no quote or backslash characters, so a message is always stored as data and can't change the SQL statement. The pipe also connects as the database user `pipe_writer`, which can only insert into `messages`. The stack creates a second user, `messages_reader`, which can only read `messages`, and removes the default permission for database users to create objects in the `public` schema.

The Step Functions intrinsic functions that encode the message accept up to 10,000 characters. Amazon MQ delivers message data Base64 encoded, which adds a third to its size, so keep messages under about 7 KB.

For more information: [Amazon EventBridge Pipes with Amazon MQ](https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-pipes-mq.html), [Amazon EventBridge Pipes enrichment](https://docs.aws.amazon.com/eventbridge/latest/userguide/pipes-enrichment.html), [Step Functions intrinsic functions](https://docs.aws.amazon.com/step-functions/latest/dg/intrinsic-functions.html) and [Amazon Redshift Data API](https://docs.aws.amazon.com/redshift/latest/mgmt/data-api-calling-event-bridge.html)

### Architecture Diagram
![Alt text](/images/MQ_Redshift_Pipe.jpg)

### Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ``` 
    git clone https://github.com/aws-samples/serverless-patterns
    ```

2. Change directory to the pattern directory:
    ```
    cd eventbridge-pipes-amq-to-redshift/python/cdk
    ```

3. Once the repository is cloned open terminal on project directory and create a virtualenv on MacOS and Linux:
    ```
    python3 -m venv .venv
    ```

4. After the init process completes and the virtualenv is created, you can use the following step to activate your virtualenv.
    ```
    source .venv/bin/activate
    ```

    In Windows platform, you would activate the virtualenv like this:
    ```
    .venv\Scripts\activate.bat
    ```

5. Once the virtualenv is activated, you can install the required dependencies.
    ```
    pip install -r requirements.txt
    ```

6. At this point, you can now synthesize the CloudFormation template for this code.
    ```
    cdk synth
    ```

7. Once the synthesize is successful, deploy this stack
    ```
    cdk deploy
    ```
## Testing Steps

For testing this pattern, first you will login to ActiveMQ Web Console and sending a test message to Active.DLQ and run Redshift cluster data API query to read data from Redshift cluster.

In ActiveMQ, messages are moved to the DLQ queue, once a message’s redelivery attempts exceed the `maximumRedeliveries` configured for the `Redelivery Policy` or when message TTL is expired. 
For information, check [ActiveMQ Message Redelivery and DLQ Handling.](https://activemq.apache.org/message-redelivery-and-dlq-handling)


1. To retrieve the Amazon MQ for ActiveMQ broker credentials from AWS Secert Manager, run the below CLI command and replace the `--secret-id` with Secret ARN from CDK deployment output

    ```
    aws secretsmanager get-secret-value --secret-id <Secret ARN> --query SecretString --output text
    ```
    
    Sample output response:
    ```
    {"password":"W)kD3oO)bbd$y1AA","username":"admin"}

    ```

2. Login to ActiveMQ Web Console using ActiveMQ URL from CDK deployment output. Use user and password retrived from the above step.

    Once you login, go to *Queues* from menu and you should be able to see ActiveMQ.DLQ queue with 5 active consumers of EventBridge Pipes
    ![Alt text](/images/ActiveMQ.DLQ.png)

3. Click on `Send To` from Operations tab to send a test message 'Message To Redshift via EventBridge Pipe' to ActiveMQ.DLQ queue from ActiveMQ console 

    ![Alt text](/images/SendMessage.png)

4. After sending a test message, you should be able to see the *Enqueue* and *Dequeue* count is increased and the message consumed by EventBridge Pipes

    ![Alt text](/images/Dequeue.png)

5. To fetch data from the Redshift cluster, run the following Redshift Data API queries as the read-only `messages_reader` user
    ```
    Id=`aws redshift-data execute-statement --sql "select message.body from messages" --database private --cluster-identifier pipestarget --db-user messages_reader --query Id --output text` 
    sleep 5
    aws redshift-data get-statement-result --id $Id
    ```
    
    Sample output response:
    ```
    {
    "Records": [
        [
            {
                "stringValue": "\"TWVzc2FnZSBUbyBSZWRzaGlmdCB2aWEgRXZlbnRCcmlkZ2UgUGlwZQ==\""
            }
        ]
    ],
    "ColumnMetadata": [
        {
            "isCaseSensitive": true,
            "isCurrency": false,
            "isSigned": false,
            "label": "body",
            "length": 0,
            "name": "body",
            "nullable": 1,
            "precision": 2147483647,
            "scale": 0,
            "schemaName": "",
            "tableName": "",
            "typeName": "super"
        }
    ],
    "TotalNumRows": 1
    }
    ```
    *Note*: EventBridge Pipes stores ActiveMQ queue messages in based64-encoded format

## Cleanup 

1. To cleanup/delete resources created while deploying the solution, go to the root folder of the project repository and run 
    ```
    cdk destroy
    ```

You will then be prompted to confirm that you want to proceed with deleting all the stacks. This will begin the process of decommissioning the resources.

### Useful commands

 * `cdk ls`          list all stacks in the app
 * `cdk synth`       emits the synthesized CloudFormation template
 * `cdk deploy`      deploy this stack to your default AWS account/region
 * `cdk diff`        compare deployed stack with current state
 * `cdk docs`        open CDK documentation
----
Copyright 2024 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
