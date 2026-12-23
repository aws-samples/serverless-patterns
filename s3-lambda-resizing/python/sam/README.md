# Resizing images uploaded to Amazon S3 with AWS Lambda (Python)

The AWS SAM template deploys an AWS Lambda function, two Amazon S3 buckets, and the IAM resources required to run the application. The Lambda function consumes <code>ObjectCreated</code> events from the source bucket, reads the image metadata with Pillow, and writes a thumbnail to the destination bucket with that metadata stored on the new object.

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) installed
* [Python 3.11 or later](https://www.python.org/downloads/) installed, which is the version Pillow 13 requires, with a current pip. An older pip checks `Requires-Python` against the interpreter running the build rather than the `--python-version` the build asks for, and `sam build` then fails with `Package 'pillow' requires a different Python`. Upgrade with `python3 -m pip install --upgrade pip`.

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ``` 
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/s3-lambda-resizing/python/sam
    ```
1. From the command line, use AWS SAM to build and deploy the AWS resources for the pattern as specified in the template.yaml file:
    ```
    sam build
    sam deploy --guided
    ```
1. During the prompts:
    * Enter a stack name
    * Enter the desired AWS Region
    * Enter names for your source and destination S3 buckets. Make sure these are unique as S3 bucket names share a global namespace.
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy --guided` mode once and saved arguments to a configuration file (samconfig.toml), you can use `sam deploy` in future to use these defaults.

1. Note the outputs from the SAM deployment process. These contain the resource names and/or ARNs which are used for testing.

## How it works

* Upload an image to the source bucket. The template filters on the `.jpeg` suffix, so only those uploads invoke the function.
* The function reads the image metadata with [Pillow](https://pillow.readthedocs.io/), writes a JPEG thumbnail to the destination bucket, and stores the metadata it extracted on the new object. Set the `THUMBNAIL_WIDTH` environment variable to change the width, which defaults to 480. A narrower image is never enlarged.
* The thumbnail key combines the source key, the width, and the first eight hex digits of the source ETag, so `white_dog.jpeg` becomes `white_dog-480w-20d9e4f8.jpg`. Any prefix on the source key is kept.
* Amazon S3 delivers event notifications at least once, so the same upload can invoke the function more than once. Because the key is derived rather than random, the function can check whether that thumbnail already exists and skip the work. Replacing the object changes its ETag, which resolves to a new key, so an edited image is still processed.
* Thumbnails go to a second bucket. Writing them back to the source bucket would invoke the function again.
* Amazon S3 invokes the function asynchronously, so an upload that fails on every attempt would otherwise be dropped. After two retries, Lambda sends the event and the error to the `FailedResizeQueue` SQS queue, whose URL is in the stack outputs. An image rejected by the decompression bomb guard ends up there. See [retaining records of asynchronous invocations](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html).

### About the Pillow dependency

Pillow ships a compiled wheel for each platform, so the deployment package has to hold the Linux wheel for the function's architecture rather than the one for the machine you build on. `src/Makefile` takes care of this: `sam build` runs it, and it installs Pillow with pip's `--platform` flag, so no Docker is needed. It needs `make`, and runs on macOS and Linux, or on Windows under WSL or Git Bash.

The architecture and Python version are set in two places that have to agree: `Architectures` and `Runtime` in `template.yaml`, and `WHEEL_ARCH` and `PYTHON_VERSION` at the top of `src/Makefile`. To run on Graviton, set `arm64` in `Architectures` and `aarch64` in `WHEEL_ARCH`; Pillow names that architecture `aarch64` in its wheels while Lambda calls it `arm64`. If the wheel that gets installed does not match `WHEEL_ARCH`, the build stops and says so rather than producing a package that fails at run time. Note also that Pillow 13 publishes `manylinux_2_28` wheels, so the older `manylinux2014` tag does not match them.

`boto3` is not in `src/requirements.txt`, because the Lambda Python runtime provides it.

### Unit tests

The tests cover the key derivation, the resize and the extracted metadata, and do not call AWS.

```bash
python3 -m pip install -r tests/requirements.txt
python3 -m unittest discover -s tests -v
```

## Testing

Run the following S3 CLI command to upload an image to the S3 bucket. Note, you must edit the {SourceBucketName} placeholder with the name of the S3 Bucket. This is provided in the stack outputs.

```bash
aws s3 cp './events/white_dog.jpeg' s3://{SourceBucketName}
```

Run the following command to check that a thumbnail has been created in the destination bucket. The ETag in the name depends on the file you upload.

```bash
aws s3 ls s3://{DestinationBucketName}
```

```
2026-12-07 12:31:30      14968 white_dog-480w-20d9e4f8.jpg
```

Read back the metadata that the function extracted from the original image. The key is percent encoded, because Amazon S3 only accepts US-ASCII in object metadata.

```bash
aws s3api head-object \
  --bucket {DestinationBucketName} \
  --key white_dog-480w-20d9e4f8.jpg \
  --query Metadata
```

```json
{
    "source-key": "white_dog.jpeg",
    "source-format": "jpeg",
    "source-width": "5472",
    "source-height": "3521",
    "source-orientation": "1",
    "source-mode": "RGB",
    "source-has-icc-profile": "false",
    "thumbnail-width": "480",
    "thumbnail-height": "309"
}
```

To see the duplicate guard, upload the same file again and read the function logs. No second object is written.

```bash
aws s3 cp './events/white_dog.jpeg' s3://{SourceBucketName}
sam logs --stack-name STACK_NAME --name ResizerFunction
```

```
Skipping white_dog.jpeg: s3://{DestinationBucketName}/white_dog-480w-20d9e4f8.jpg already exists
```

## Cleanup
 
1. Empty both buckets. AWS CloudFormation cannot delete a bucket that still holds objects, so the stack delete fails if you skip this.
    ```bash
    aws s3 rm s3://{SourceBucketName} --recursive
    aws s3 rm s3://{DestinationBucketName} --recursive
    ```
1. Delete the stack
    ```bash
    sam delete --stack-name STACK_NAME
    ```
1. Confirm the stack has been deleted
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'STACK_NAME')].StackStatus"
    ```
1. The function's log group is created by Amazon CloudWatch Logs rather than by the stack, so it outlives the delete. Remove it as well.
    ```bash
    aws logs delete-log-group --log-group-name /aws/lambda/STACK_NAME-ResizerFunction-XXXXXXXX
    ```
    Use the following to find the exact name.
    ```bash
    aws logs describe-log-groups --log-group-name-prefix /aws/lambda/STACK_NAME --query 'logGroups[].logGroupName'
    ```
----

Copyright 2021 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
