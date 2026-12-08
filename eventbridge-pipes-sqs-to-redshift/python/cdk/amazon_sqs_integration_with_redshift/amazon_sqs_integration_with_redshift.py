import json

from aws_cdk import (
    ArnFormat,
    CfnOutput,
    CfnResource,
    Stack,
    aws_sqs as sqs,
    aws_redshift_alpha as redshift,
    aws_ec2 as ec2,
    aws_iam as iam,
    aws_pipes as pipes,
    aws_stepfunctions as sfn,
    custom_resources as cr,
    RemovalPolicy as RP,
)

from constructs import Construct

DATABASE = "private"
CLUSTER_NAME = "pipestarget"
PIPE_DB_USER = "pipe_writer"


def insert_statement_definition(payload_path: str) -> str:
    """Express workflow that turns each message into a fixed INSERT statement.

    The message is wrapped as {"body": ...}, serialized to JSON and Base64 encoded.
    Base64 text has no quote or backslash characters, so the message can't end the
    SQL string literal: it is always stored as data.
    """
    sql = (
        "States.Format('insert into messages(message) values(JSON_PARSE("
        "FROM_VARBYTE(TO_VARBYTE(\\'{}\\', \\'base64\\'), \\'utf8\\')));', "
        "States.Base64Encode(States.JsonToString($.message)))"
    )
    return json.dumps(
        {
            "StartAt": "BuildInsertStatements",
            "States": {
                "BuildInsertStatements": {
                    "Type": "Map",
                    "ItemProcessor": {
                        "ProcessorConfig": {"Mode": "INLINE"},
                        "StartAt": "WrapMessage",
                        "States": {
                            "WrapMessage": {
                                "Type": "Pass",
                                "Parameters": {"message": {"body.$": payload_path}},
                                "Next": "BuildInsertStatement",
                            },
                            "BuildInsertStatement": {
                                "Type": "Pass",
                                "Parameters": {"sql.$": sql},
                                "End": True,
                            },
                        },
                    },
                    "End": True,
                }
            },
        }
    )


def sql_queries(construct: Construct) -> list:
    """The SQL custom resources (CREATE USER, GRANT) inside a Redshift construct."""
    return [
        child
        for child in construct.node.find_all()
        if isinstance(child, CfnResource)
        and child.cfn_resource_type == "Custom::RedshiftDatabaseQuery"
    ]


class AmazonSqsIntegrationWithRedshiftStack(Stack):
    def __init__(self, scope: Construct, construct_id: str, **kwargs) -> None:
        super().__init__(scope, construct_id, **kwargs)

        # VPC with subnets
        app_vpc = ec2.Vpc(
            self,
            "vpc",
            max_azs=1,
            enable_dns_support=True,
            enable_dns_hostnames=True,
            subnet_configuration=[
                ec2.SubnetConfiguration(
                    name="private_subnet",
                    subnet_type=ec2.SubnetType.PRIVATE_WITH_EGRESS,
                ),
                ec2.SubnetConfiguration(
                    name="public_subnet", subnet_type=ec2.SubnetType.PUBLIC
                ),
            ],
        )

        # Redshift Cluster
        cluster = redshift.Cluster(
            self,
            "Redshift",
            node_type=redshift.NodeType.RA3_LARGE,
            master_user=redshift.Login(master_username="awsuser"),
            cluster_type=redshift.ClusterType.SINGLE_NODE,
            subnet_group=redshift.ClusterSubnetGroup(
                self,
                "ClusterSubnetGroup",
                vpc_subnets=ec2.SubnetSelection(
                    subnet_type=ec2.SubnetType.PRIVATE_WITH_EGRESS
                ),
                description="Cluster Private Subnets",
                vpc=app_vpc,
            ),
            vpc=app_vpc,
            default_database_name=DATABASE,
            cluster_name=CLUSTER_NAME,
            removal_policy=RP.DESTROY,
        )

        # Redshift Table
        messages_table = redshift.Table(
            self,
            "messages",
            table_columns=[
                redshift.Column(name="message", data_type="super"),
            ],
            cluster=cluster,
            database_name=DATABASE,
            table_name="messages",
        )

        # Database users: the pipe can only insert, the reader can only select
        pipe_user = redshift.User(
            self,
            "PipeWriter",
            cluster=cluster,
            database_name=DATABASE,
            username=PIPE_DB_USER,
        )
        messages_table.grant(pipe_user, redshift.TableAction.INSERT)

        reader_user = redshift.User(
            self,
            "MessagesReader",
            cluster=cluster,
            database_name=DATABASE,
            username="messages_reader",
        )
        messages_table.grant(reader_user, redshift.TableAction.SELECT)
        # Redshift rejects concurrent GRANT statements, so run the reader's SQL after the writer's
        for reader_query in sql_queries(reader_user):
            for writer_query in sql_queries(pipe_user):
                reader_query.add_dependency(writer_query)

        cluster_arn = Stack.of(self).format_arn(
            service="redshift",
            resource_name=CLUSTER_NAME,
            resource="cluster",
            arn_format=ArnFormat.COLON_RESOURCE_NAME
        )
        cluster_db_arn = Stack.of(self).format_arn(
            service="redshift",
            resource_name=f"{CLUSTER_NAME}/{DATABASE}",
            resource="dbname",
            arn_format=ArnFormat.COLON_RESOURCE_NAME
        )
        cluster_user_arn = Stack.of(self).format_arn(
            service="redshift",
            resource_name=f"{CLUSTER_NAME}/{PIPE_DB_USER}",
            resource="dbuser",
            arn_format=ArnFormat.COLON_RESOURCE_NAME
        )

        # Stop database users other than the admin from creating objects in the public schema
        revoke_public_create = cr.AwsCustomResource(
            self,
            "RevokePublicCreate",
            on_create=cr.AwsSdkCall(
                service="RedshiftData",
                action="executeStatement",
                parameters={
                    "ClusterIdentifier": CLUSTER_NAME,
                    "Database": DATABASE,
                    "SecretArn": cluster.secret.secret_arn,
                    "Sql": "REVOKE CREATE ON SCHEMA public FROM PUBLIC",
                },
                physical_resource_id=cr.PhysicalResourceId.of("RevokePublicCreate"),
            ),
            policy=cr.AwsCustomResourcePolicy.from_statements(
                [
                    iam.PolicyStatement(
                        actions=["redshift-data:ExecuteStatement"],
                        resources=[cluster_arn],
                    ),
                    iam.PolicyStatement(
                        actions=["secretsmanager:GetSecretValue"],
                        resources=[cluster.secret.secret_arn],
                    ),
                ]
            ),
        )
        for reader_query in sql_queries(reader_user):
            revoke_public_create.node.default_child.node.default_child.add_dependency(reader_query)

        # SQS Queues: messages the pipe can't insert, for example over the size limit,
        # move to the dead-letter queue after three attempts
        sqs_queue_dlq = sqs.CfnQueue(self, "SQSQueueSourceDLQ")

        sqs_queue_source = sqs.CfnQueue(
            self,
            "SQSQueueSource",
            delay_seconds=0,
            receive_message_wait_time_seconds=0,
            visibility_timeout=30,
            redrive_policy={
                "deadLetterTargetArn": sqs_queue_dlq.attr_arn,
                "maxReceiveCount": 3,
            },
        )

        # Express workflow that builds the INSERT statement for each message
        insert_builder = sfn.StateMachine(
            self,
            "InsertStatementBuilder",
            state_machine_type=sfn.StateMachineType.EXPRESS,
            definition_body=sfn.DefinitionBody.from_string(
                insert_statement_definition("$.body")
            ),
        )

        policy = iam.PolicyDocument(
            statements=[
                iam.PolicyStatement(
                    actions=[
                        "sqs:ReceiveMessage",
                        "sqs:DeleteMessage",
                        "sqs:GetQueueAttributes",
                    ],
                    effect=iam.Effect.ALLOW,
                    resources=[sqs_queue_source.attr_arn],
                ),
                iam.PolicyStatement(
                    actions=["states:StartSyncExecution"],
                    effect=iam.Effect.ALLOW,
                    resources=[insert_builder.state_machine_arn],
                ),
                iam.PolicyStatement(
                    actions=["redshift-data:BatchExecuteStatement"],
                    effect=iam.Effect.ALLOW,
                    resources=[
                        cluster_arn
                    ],
                ),
                iam.PolicyStatement(
                    actions=["redshift:GetClusterCredentials"],
                    effect=iam.Effect.ALLOW,
                    resources=[
                        cluster_db_arn,
                        cluster_user_arn,
                    ],
                ),
            ]
        )
        # Pipe Role
        pipe_role = iam.Role(
            self,
            "PipeRole",
            assumed_by=iam.ServicePrincipal(service="pipes.amazonaws.com"),
            inline_policies={"pipe_policy": policy},
        )
        pipe_source_queue = pipes.CfnPipe.PipeSourceParametersProperty(
            sqs_queue_parameters=pipes.CfnPipe.PipeSourceSqsQueueParametersProperty(
                batch_size=1
            )
        )

        # The enrichment returns {"sql": "..."}; the statement text never contains the raw message
        pipe_target = pipes.CfnPipe.PipeTargetParametersProperty(
            redshift_data_parameters=pipes.CfnPipe.PipeTargetRedshiftDataParametersProperty(
                database=DATABASE, sqls=["$.sql"], db_user=PIPE_DB_USER
            )
        )

        # SQS to Redshift Pipe
        cfn_pipe = pipes.CfnPipe(
            self,
            "CfnPipeRedshiftTarget",
            role_arn=pipe_role.role_arn,
            source=sqs_queue_source.attr_arn,
            source_parameters=pipe_source_queue,
            enrichment=insert_builder.state_machine_arn,
            target=cluster_arn,
            target_parameters=pipe_target,
        )

        cfn_pipe.node.add_dependency(cluster)
        # Start the pipe only once its database user can insert into the table
        for writer_query in sql_queries(pipe_user):
            cfn_pipe.add_dependency(writer_query)

        CfnOutput(self, "Source SQS Queue URL: ", value=sqs_queue_source.attr_queue_url)
        CfnOutput(self, "Dead-letter SQS Queue URL: ", value=sqs_queue_dlq.attr_queue_url)
