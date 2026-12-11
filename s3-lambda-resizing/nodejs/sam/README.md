# Amazon S3 to AWS Lambda - Create a Lambda function that resizes images uploaded to S3

The AWS SAM template deploys an AWS Lambda function, two Amazon S3 buckets, an SQS queue for uploads it could not resize, and the IAM resources required to run the application. The Lambda function consumes <code>ObjectCreated</code> events from the source bucket, reads the image metadata with sharp, and writes a thumbnail to the destination bucket with that metadata stored on the new object.

Learn more about this pattern at Serverless Land Patterns: [https://serverlessland.com/patterns/s3-lambda-resizing-node](https://serverlessland.com/patterns/s3-lambda-resizing-node)

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Serverless Application Model](https://docs.aws.amazon.com/serverless-application-model/latest/developerguide/serverless-sam-cli-install.html) (AWS SAM) installed
* [Node.js 20.9.0 or later](https://nodejs.org/en/download/) installed, which is the version sharp requires

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ``` 
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/s3-lambda-resizing/nodejs/sam
    ```
1. From the command line, use AWS SAM to build and deploy the AWS resources for the pattern as specified in the template.yml file:
    ```
    sam build
    sam deploy --guided
    ```
1. During the prompts:
    * Enter a stack name
    * Enter the desired AWS Region
    * Allow SAM CLI to create IAM roles with the required permissions.

    Once you have run `sam deploy -guided` mode once and saved arguments to a configuration file (samconfig.toml), you can use `sam deploy` in future to use these defaults.

1. Note the outputs from the SAM deployment process. These contain the resource names and/or ARNs which are used for testing.

## How it works

* Upload an image to the source bucket. The template filters on the `.jpg` suffix, so only those uploads invoke the function.
* The function reads the image metadata with [sharp](https://sharp.pixelplumbing.com/), writes a JPEG thumbnail to the destination bucket, and stores the metadata it extracted on the new object. Set the `THUMBNAIL_WIDTH` environment variable to change the width, which defaults to 480. A narrower image is never enlarged.
* The thumbnail key combines the source key, the width, and the first eight hex digits of the source ETag, so `example.jpg` becomes `example-480w-51e122fc.jpg`. Any prefix on the source key is kept.
* Amazon S3 delivers event notifications at least once, so the same upload can invoke the function more than once. Because the key is derived rather than random, the function can check whether that thumbnail already exists and skip the work. Replacing the object changes its ETag, which resolves to a new key, so an edited image is still processed.
* Thumbnails go to a second bucket. Writing them back to the source bucket would invoke the function again.
* Amazon S3 invokes the function asynchronously, so an upload that fails on every attempt would otherwise be dropped. After two retries, Lambda sends the event and the error to the `FailedResizeQueue` SQS queue, whose URL is in the stack outputs. See [retaining records of asynchronous invocations](https://docs.aws.amazon.com/lambda/latest/dg/invocation-async-retain-records.html).

### About the sharp dependency

sharp loads a prebuilt binary chosen when it is installed, so the deployment package has to hold the Linux binary for the function's architecture rather than the one for the machine you build on. `src/Makefile` takes care of this: `sam build` runs it, and it installs sharp with npm's `--os`, `--cpu` and `--libc` flags, so no Docker is needed. It needs `make` and npm 10 or later, and runs on macOS and Linux, or on Windows under WSL or Git Bash. The build fails with a clear message if the Linux binary does not end up in the package.

The architecture is set in two places that have to agree: `Architectures` in `template.yaml`, and `SHARP_CPU` at the top of `src/Makefile`. To run on Graviton, set `arm64` in `Architectures` and `arm64` in `SHARP_CPU`. If the binary that gets installed does not match `SHARP_CPU`, the build stops and says so rather than producing a package that fails at run time. For more detail, see [sharp's installation notes for AWS Lambda](https://sharp.pixelplumbing.com/install/#aws-lambda).

### Unit tests

The tests cover the key derivation, the resize and the extracted metadata, and do not call AWS.

```bash
cd src
npm install
npm test
```

==============================================

## Testing

Run the following S3 CLI command to upload an image to the S3 bucket. Note, you must edit the {SourceBucketName} placeholder with the name of the S3 Bucket. This is provided in the stack outputs.

```bash
aws s3 cp './events/example.jpg' s3://{SourceBucketName}
```

Run the following command to check that a thumbnail has been created in the destination bucket. The ETag in the name depends on the file you upload.

```bash
aws s3 ls s3://{DestinationBucketName}
```

```
2026-12-07 12:26:50      24833 example-480w-51e122fc.jpg
```

Read back the metadata that the function extracted from the original image. The key is percent encoded, because Amazon S3 only accepts US-ASCII in object metadata.

```bash
aws s3api head-object \
  --bucket {DestinationBucketName} \
  --key example-480w-51e122fc.jpg \
  --query Metadata
```

```json
{
    "source-key": "example.jpg",
    "source-format": "jpeg",
    "source-width": "400",
    "source-height": "400",
    "source-orientation": "1",
    "source-space": "srgb",
    "source-has-alpha": "false",
    "source-has-icc-profile": "true",
    "thumbnail-width": "400",
    "thumbnail-height": "400"
}
```

`example.jpg` is 400 pixels wide, which is narrower than the default `THUMBNAIL_WIDTH` of 480, so it is copied at its original size rather than enlarged. Upload a photo wider than 480 pixels to see the resize itself: a 5472x3521 image comes back as 480x309, and `source-width` and `thumbnail-width` then differ.

To see the duplicate guard, upload the same file again and read the function logs. No second object is written.

```bash
aws s3 cp './events/example.jpg' s3://{SourceBucketName}
sam logs --stack-name STACK_NAME --name ResizerFunction
```

```
INFO	Skipping example.jpg: s3://{DestinationBucketName}/example-480w-51e122fc.jpg already exists
```

## Cleanup
 
1. Empty both buckets. AWS CloudFormation cannot delete a bucket that still holds objects, so the stack delete fails if you skip this.
    ```bash
    aws s3 rm s3://{SourceBucketName} --recursive
    aws s3 rm s3://{DestinationBucketName} --recursive
    ```
1. Delete the stack
    ```bash
    aws cloudformation delete-stack --stack-name STACK_NAME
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
