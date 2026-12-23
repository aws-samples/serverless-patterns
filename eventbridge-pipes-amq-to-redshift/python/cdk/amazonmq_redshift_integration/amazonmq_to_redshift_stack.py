import json
import os

from aws_cdk import (
    ArnFormat,
    CfnOutput,
    CfnResource,
    Stack,
    aws_amazonmq as amazonmq,
    aws_redshift_alpha as redshift,
    aws_ec2 as ec2,
    aws_iam as iam,
    aws_pipes as pipes,
    aws_secretsmanager as sm,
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


class AmazonmqToRedshift(Stack):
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

        # MQ Security Group
        mq_security_group = ec2.SecurityGroup(
            self,
            "SecurityGroup",
            vpc=app_vpc,
            description="Allow MQ Access",
            allow_all_outbound=True
        )
        # All IP and port access required for public broker
        # Network configuration - https://docs.aws.amazon.com/eventbridge/latest/userguide/eb-pipes-mq.html#pipes-mq-vpc-config

        mq_security_group.add_ingress_rule(
            ec2.Peer.any_ipv4(),
            ec2.Port.all_traffic()
        )

        public_subnets = [
            public_subnet.node.default_child.attr_subnet_id
            for public_subnet in app_vpc.public_subnets
        ]

        security_group = [mq_security_group.node.default_child.attr_group_id]

        mq_secret = sm.Secret(
            self,
            "SecretAmazonMQ",
            description="This is the secret for my AmazonMQ instance",
            generate_secret_string=sm.SecretStringGenerator(
                secret_string_template='{"username": "admin"}',
                generate_string_key="password",
                password_length=16,
                exclude_characters='"@/,\{}[]_:=',
            ),
        )

        amazonmqbroker = amazonmq.CfnBroker(
            self,
            "PublicAmazonMQBroker",
            auto_minor_version_upgrade=True,
            broker_name="PipeSource",
            deployment_mode="SINGLE_INSTANCE",
            engine_type="ActiveMQ",
            engine_version="5.19",
            host_instance_type="mq.t3.micro",
            publicly_accessible=True,
            storage_type="efs",
            authentication_strategy="simple",
            maintenance_window_start_time={
                "dayOfWeek": "FRIDAY",
                "timeOfDay": "17:00",
                "timeZone": "UTC",
            },
            logs={"audit": False, "general": False},
            security_groups=security_group,
            subnet_ids=public_subnets,
            users=[
                amazonmq.CfnBroker.UserProperty(
                    username= "".join(
                        [
                            "{{resolve:secretsmanager:",
                            mq_secret.secret_full_arn,
                            ":SecretString:username}}",
                        ]
                    ),
                    password= "".join(
                        [
                            "{{resolve:secretsmanager:",
                            mq_secret.secret_full_arn,
                            ":SecretString:password}}",
                        ]
                    ),
                    console_access=True,
                )
            ],
            encryption_options={"useAwsOwnedKey": True},
        )
        # Express workflow that builds the INSERT statement for each message
        insert_builder = sfn.StateMachine(
            self,
            "InsertStatementBuilder",
            state_machine_type=sfn.StateMachineType.EXPRESS,
            definition_body=sfn.DefinitionBody.from_string(
                insert_statement_definition("$.data")
            ),
        )

        policy = iam.PolicyDocument(
            statements=[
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
                iam.PolicyStatement(
                    actions=["mq:DescribeBroker"],
                    effect=iam.Effect.ALLOW,
                    resources=["*"],
                ),
                iam.PolicyStatement(
                    actions=["secretsmanager:GetSecretValue"],
                    effect=iam.Effect.ALLOW,
                    resources=[mq_secret.secret_full_arn],
                ),
                iam.PolicyStatement(
                    actions=[
                        "ec2:DescribeNetworkInterfaces",
                        "ec2:DescribeSubnets",
                        "ec2:DescribeSecurityGroups",
                        "ec2:DescribeVpcs",
                        "ec2:CreateNetworkInterface",
                        "ec2:DeleteNetworkInterface",
                    ],
                    effect=iam.Effect.ALLOW,
                    resources=["*"],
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
        mq_pipe_source_properties = pipes.CfnPipe.PipeSourceParametersProperty(
            active_mq_broker_parameters=pipes.CfnPipe.PipeSourceActiveMQBrokerParametersProperty(
                credentials=pipes.CfnPipe.MQBrokerAccessCredentialsProperty(
                    basic_auth=mq_secret.secret_full_arn
                ),
                queue_name="ActiveMQ.DLQ",
            )
        )

        # The enrichment returns {"sql": "..."}; the statement text never contains the raw message
        pipe_target = pipes.CfnPipe.PipeTargetParametersProperty(
            redshift_data_parameters=pipes.CfnPipe.PipeTargetRedshiftDataParametersProperty(
                database=DATABASE, sqls=["$.sql"], db_user=PIPE_DB_USER
            )
        )

        # Amazon MQ to Redshift Pipe
        mq_cfn_pipe = pipes.CfnPipe(
            self,
            "CfnPipeMQSource",
            role_arn=pipe_role.role_arn,
            source=amazonmqbroker.attr_arn,
            source_parameters=mq_pipe_source_properties,
            enrichment=insert_builder.state_machine_arn,
            target=cluster_arn,
            target_parameters=pipe_target,
        )

        mq_cfn_pipe.node.add_dependency(cluster)
        # Start the pipe only once its database user can insert into the table
        for writer_query in sql_queries(pipe_user):
            mq_cfn_pipe.add_dependency(writer_query)

        CfnOutput(self, "AmazonMQ Console URL: ", value=f'https://{amazonmqbroker.ref}-1.mq.{os.environ["CDK_DEFAULT_REGION"]}.amazonaws.com:8162')
        CfnOutput(self, "AmazonMQ Secret ARN: ", value=mq_secret.secret_full_arn)
