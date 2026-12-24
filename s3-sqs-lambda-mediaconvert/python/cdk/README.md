# Amazon S3 to Amazon SQS to AWS Lambda and AWS Elemental MediaConvert media worker

This is the AWS CDK (Python) version of the pattern. The AWS SAM version is in `../sam`.

This pattern moves image resizing and video transcoding out of the upload request. Uploads to Amazon S3 send events to an Amazon SQS queue. An AWS Lambda function reads the queue, resizes images itself and hands videos to AWS Elemental MediaConvert. Each upload is keyed by its checksum, so repeats are skipped, and files that aren't a supported image or video move to a quarantine prefix.

Learn more about this pattern at Serverless Land Patterns: https://serverlessland.com/patterns/s3-sqs-lambda-mediaconvert

Important: this application uses various AWS services and there are costs associated with these services after the Free Tier usage - please see the [AWS Pricing page](https://aws.amazon.com/pricing/) for details. You are responsible for any AWS costs incurred. No warranty is implied in this example.

## Requirements

* [Create an AWS account](https://portal.aws.amazon.com/gp/aws/developer/registration/index.html) if you do not already have one and log in. The IAM user that you use must have sufficient permissions to make necessary AWS service calls and manage AWS resources.
* [AWS CLI](https://docs.aws.amazon.com/cli/latest/userguide/install-cliv2.html) installed and configured
* [Git Installed](https://git-scm.com/book/en/v2/Getting-Started-Installing-Git)
* [AWS Cloud Development Kit](https://docs.aws.amazon.com/cdk/v2/guide/getting-started.html) (AWS CDK) v2 installed, and your account and Region [bootstrapped](https://docs.aws.amazon.com/cdk/v2/guide/bootstrapping.html)
* [Python 3.10 or later](https://www.python.org/downloads/) to run the CDK app (the minimum for aws-cdk-lib 2.279.0)
* Docker or Finch, to bundle the function. The function uses Pillow, which has compiled parts, so it must be built for Lambda's Linux environment.

## Deployment Instructions

1. Create a new directory, navigate to that directory in a terminal and clone the GitHub repository:
    ```
    git clone https://github.com/aws-samples/serverless-patterns
    ```
1. Change directory to the pattern directory:
    ```
    cd serverless-patterns/s3-sqs-lambda-mediaconvert/python/cdk
    ```
1. Create a virtual environment and install the dependencies:
    ```
    python3 -m venv .venv
    source .venv/bin/activate
    pip install -r requirements.txt
    ```
1. Deploy the stack. CDK builds the function in a container, using the code in `src/`:
    ```
    cdk deploy
    ```
1. Note the outputs from the CDK deployment process. These contain the resource names and/or ARNs which are used for testing.

The stack is named `s3-sqs-lambda-mediaconvert`. The bucket name is built from the stack name, so if you rename the stack in `app.py`, use lowercase letters, numbers and hyphens only.

## How it works

The app uploads each file to `incoming/<media-id>.<ext>`, using the media ID it already has. The worker writes the outputs to `renditions/<media-id>/`, so the app's media IDs and URLs stay the same. Only `incoming/` sends events, so writing outputs never starts the worker again.

1. S3 sends an event for each new object in `incoming/` to the SQS queue. The queue absorbs bursts of uploads.
1. Lambda reads the queue in batches of 5, with a maximum concurrency of 5. That caps how many copies of the function run at once, however many files arrive.
1. The function reads the object's CRC64NVME checksum, which S3 adds to new uploads by default. If `renditions/<media-id>/_source.json` already holds the same checksum, the file was already processed and the function skips it.
1. The function reads the first 16 bytes of the file to tell what it is. It doesn't trust the file name or content type.
    * **JPEG, PNG or WebP:** the function resizes it with Pillow to 320 and 1280 pixels wide, and writes `w320.jpg` and `w1280.jpg`.
    * **MP4 or MOV:** the function starts a MediaConvert job that writes `video.mp4`. The job's client request token is built from the media ID and checksum, so MediaConvert ignores a repeat of the same request within one minute. After that, the `_source.json` marker skips the repeat. The job runs on its own after the function returns.
    * **Anything else:** the function moves the file to `quarantine/`. That includes empty files, HEIC and AVIF images, and audio-only M4A files.
1. The function writes `_source.json` with the checksum. If the same media ID is uploaded again with new bytes, the checksum differs, and the outputs are replaced at the same paths.
1. The function reports failed messages one by one, so only those go back to the queue. A message that fails 3 times moves to the dead-letter queue.

The function writes the marker when it starts the MediaConvert job, not when the job finishes. If a job fails, uploading the same bytes again is skipped. To retry, upload new bytes, or delete `renditions/<media-id>/_source.json` first. To track job results, add an Amazon EventBridge rule for MediaConvert job state changes.

The bucket blocks all public access. To serve the renditions, put Amazon CloudFront in front of the `renditions/` prefix.

## Testing

Set the bucket name from the stack outputs:

```bash
BUCKET=<MediaBucketName from the outputs>
```

### Image

Upload an image named by its media ID, then list its renditions after a few seconds:

```bash
aws s3 cp photo.jpg s3://$BUCKET/incoming/photo-123.jpg
aws s3 ls s3://$BUCKET/renditions/photo-123/
```

You should see `_source.json`, `w320.jpg` and `w1280.jpg`.

### Video

Upload a short MP4. The MediaConvert job takes about a minute for a short clip:

```bash
aws s3 cp clip.mp4 s3://$BUCKET/incoming/clip-456.mp4
aws mediaconvert list-jobs --max-results 1 --query 'Jobs[0].Status'
aws s3 ls s3://$BUCKET/renditions/clip-456/
```

When the job shows `COMPLETE`, you should see `video.mp4`.

### Unsupported file

Upload a file that isn't an image or video, even with an image name:

```bash
echo "not an image" > fake.jpg
aws s3 cp fake.jpg s3://$BUCKET/incoming/fake-789.jpg
aws s3 ls s3://$BUCKET/quarantine/
```

You should see `fake-789.jpg` in `quarantine/`, and it's gone from `incoming/`.

### Repeat upload

Upload the same image again under the same media ID:

```bash
aws s3 cp photo.jpg s3://$BUCKET/incoming/photo-123.jpg
```

The function's logs show `Same bytes already processed, skipping incoming/photo-123.jpg`:

```bash
aws logs tail --follow /aws/lambda/<MediaWorkerFunctionName from the outputs>
```

## Cleanup

1. Empty the bucket, because CloudFormation can't delete a bucket that still has objects:
    ```bash
    aws s3 rm s3://$BUCKET --recursive
    ```
1. Delete the stack
    ```bash
    cdk destroy
    ```
1. Confirm the stack has been deleted
    ```bash
    aws cloudformation list-stacks --query "StackSummaries[?contains(StackName,'s3-sqs-lambda-mediaconvert')].StackStatus"
    ```
----
Copyright 2026 Amazon.com, Inc. or its affiliates. All Rights Reserved.

SPDX-License-Identifier: MIT-0
