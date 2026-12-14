import os

import aws_cdk as cdk
from aws_cdk import (
    Aws,
    CfnOutput,
    Duration,
    RemovalPolicy,
    Stack,
    aws_iam as iam,
    aws_lambda as lambda_,
    aws_lambda_event_sources as event_sources,
    aws_s3 as s3,
    aws_sqs as sqs,
)
from constructs import Construct

LAMBDA_SRC = os.path.join(os.path.dirname(__file__), "src")


class MediaWorkerStack(Stack):
    def __init__(self, scope: Construct, construct_id: str, **kwargs) -> None:
        super().__init__(scope, construct_id, **kwargs)

        # Messages that fail 3 times land here so a bad upload can't block the queue.
        dead_letter_queue = sqs.Queue(
            self,
            "MediaDeadLetterQueue",
            retention_period=Duration.seconds(1209600),
            encryption=sqs.QueueEncryption.SQS_MANAGED,
            removal_policy=RemovalPolicy.DESTROY,
        )

        # S3 sends one message per upload to incoming/. The queue absorbs bursts.
        queue = sqs.Queue(
            self,
            "MediaQueue",
            # At least 6 times the function timeout, as Lambda recommends.
            visibility_timeout=Duration.seconds(360),
            encryption=sqs.QueueEncryption.SQS_MANAGED,
            dead_letter_queue=sqs.DeadLetterQueue(
                max_receive_count=3, queue=dead_letter_queue
            ),
            removal_policy=RemovalPolicy.DESTROY,
        )

        # The name is built from the stack name so the queue policy can reference it.
        bucket_name = f"{self.stack_name}-media-{Aws.ACCOUNT_ID}"
        bucket_arn = f"arn:{Aws.PARTITION}:s3:::{bucket_name}"

        queue_policy = sqs.QueuePolicy(self, "MediaQueuePolicy", queues=[queue])
        queue_policy.document.add_statements(
            iam.PolicyStatement(
                effect=iam.Effect.ALLOW,
                principals=[iam.ServicePrincipal("s3.amazonaws.com")],
                actions=["sqs:SendMessage"],
                resources=[queue.queue_arn],
                conditions={
                    "ArnLike": {"aws:SourceArn": bucket_arn},
                    "StringEquals": {"aws:SourceAccount": Aws.ACCOUNT_ID},
                },
            )
        )

        # One bucket with three prefixes:
        #   incoming/    uploads land here, named by media ID (incoming/<media-id>.<ext>)
        #   renditions/  outputs, at renditions/<media-id>/, so URLs keep the same media ID
        #   quarantine/  files that aren't a supported image or video
        # Only incoming/ sends events, so writing outputs never triggers the worker again.
        bucket = s3.Bucket(
            self,
            "MediaBucket",
            bucket_name=bucket_name,
            # SSE-S3 is the default for new buckets. It's set here so it's explicit.
            encryption=s3.BucketEncryption.S3_MANAGED,
            block_public_access=s3.BlockPublicAccess.BLOCK_ALL,
            removal_policy=RemovalPolicy.DESTROY,
        )
        # Set the notification on the bucket resource itself. The Bucket
        # add_event_notification method adds a custom resource Lambda function.
        cfn_bucket = bucket.node.default_child
        cfn_bucket.notification_configuration = s3.CfnBucket.NotificationConfigurationProperty(
            queue_configurations=[
                s3.CfnBucket.QueueConfigurationProperty(
                    event="s3:ObjectCreated:*",
                    queue=queue.queue_arn,
                    filter=s3.CfnBucket.NotificationFilterProperty(
                        s3_key=s3.CfnBucket.S3KeyFilterProperty(
                            rules=[
                                s3.CfnBucket.FilterRuleProperty(
                                    name="prefix", value="incoming/"
                                )
                            ]
                        )
                    ),
                )
            ]
        )
        # S3 checks the queue policy when it saves the notification.
        cfn_bucket.node.add_dependency(queue_policy)

        # MediaConvert assumes this role to read the source video and write the output.
        mediaconvert_role = iam.Role(
            self,
            "MediaConvertRole",
            assumed_by=iam.ServicePrincipal(
                "mediaconvert.amazonaws.com",
                conditions={"StringEquals": {"aws:SourceAccount": Aws.ACCOUNT_ID}},
            ),
            inline_policies={
                "MediaBucketAccess": iam.PolicyDocument(
                    statements=[
                        iam.PolicyStatement(
                            actions=["s3:GetObject"],
                            resources=[bucket.arn_for_objects("incoming/*")],
                        ),
                        iam.PolicyStatement(
                            actions=["s3:PutObject"],
                            resources=[bucket.arn_for_objects("renditions/*")],
                        ),
                    ]
                )
            },
        )

        # Pillow has compiled parts, so install it in a Lambda-compatible container.
        # This needs Docker or Finch, like sam build --use-container.
        runtime = lambda_.Runtime.PYTHON_3_15
        code = lambda_.Code.from_asset(
            LAMBDA_SRC,
            bundling=cdk.BundlingOptions(
                image=runtime.bundling_image,
                platform="linux/amd64",
                command=[
                    "bash",
                    "-c",
                    "pip install -r requirements.txt -t /asset-output && cp -au . /asset-output",
                ],
            ),
        )

        function = lambda_.Function(
            self,
            "MediaWorkerFunction",
            runtime=runtime,
            architecture=lambda_.Architecture.X86_64,
            code=code,
            handler="app.handler",
            memory_size=1024,
            timeout=Duration.seconds(60),
            environment={
                "MEDIA_BUCKET": bucket.bucket_name,
                "MEDIACONVERT_ROLE_ARN": mediaconvert_role.role_arn,
            },
        )

        function.add_event_source(
            event_sources.SqsEventSource(
                queue,
                batch_size=5,
                report_batch_item_failures=True,
                # Caps how many copies of the worker run at once.
                max_concurrency=5,
            )
        )

        function.add_to_role_policy(
            iam.PolicyStatement(
                actions=["s3:GetObject", "s3:DeleteObject"],
                resources=[bucket.arn_for_objects("incoming/*")],
            )
        )
        function.add_to_role_policy(
            iam.PolicyStatement(
                actions=["s3:GetObject", "s3:PutObject"],
                resources=[bucket.arn_for_objects("renditions/*")],
            )
        )
        function.add_to_role_policy(
            iam.PolicyStatement(
                actions=["s3:PutObject"],
                resources=[bucket.arn_for_objects("quarantine/*")],
            )
        )
        # Lets a missing marker return 404 instead of 403.
        function.add_to_role_policy(
            iam.PolicyStatement(
                actions=["s3:ListBucket"], resources=[bucket.bucket_arn]
            )
        )
        function.add_to_role_policy(
            iam.PolicyStatement(
                actions=["mediaconvert:CreateJob"],
                resources=[
                    f"arn:{Aws.PARTITION}:mediaconvert:{Aws.REGION}:{Aws.ACCOUNT_ID}:queues/Default"
                ],
            )
        )
        function.add_to_role_policy(
            iam.PolicyStatement(
                actions=["iam:PassRole"],
                resources=[mediaconvert_role.role_arn],
                conditions={
                    "StringEquals": {"iam:PassedToService": "mediaconvert.amazonaws.com"}
                },
            )
        )

        CfnOutput(
            self,
            "MediaBucketName",
            description="Upload to incoming/<media-id>.<ext> in this bucket",
            value=bucket.bucket_name,
        )
        CfnOutput(
            self,
            "MediaQueueUrl",
            description="Queue that S3 sends upload events to",
            value=queue.queue_url,
        )
        CfnOutput(
            self,
            "MediaDeadLetterQueueUrl",
            description="Messages that failed 3 times",
            value=dead_letter_queue.queue_url,
        )
        CfnOutput(
            self,
            "MediaWorkerFunctionName",
            description="Worker function name",
            value=function.function_name,
        )
