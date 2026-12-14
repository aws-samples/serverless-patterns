#!/usr/bin/env python3
import aws_cdk as cdk

from media_worker_stack import MediaWorkerStack

app = cdk.App()
# Use a lowercase stack name, because the bucket name is built from it.
MediaWorkerStack(app, "s3-sqs-lambda-mediaconvert")
app.synth()
