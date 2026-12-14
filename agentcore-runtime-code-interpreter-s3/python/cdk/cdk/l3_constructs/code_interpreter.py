from aws_cdk import aws_bedrockagentcore as agentcore, aws_ec2 as ec2, aws_iam as iam
from constructs import Construct

from l3_constructs.document_file_system import DocumentFileSystem


class CodeInterpreter(Construct):
    """Custom Amazon Bedrock AgentCore Code Interpreter in VPC network mode, which S3 Files
    mounts require. Its execution role can mount the S3 Files access point read-only and read
    the same files directly from the bucket. Its security group allows only NFS traffic to the
    file system's mount targets and HTTPS to an Amazon S3 interface endpoint that serves
    only the document bucket. See
    https://docs.aws.amazon.com/bedrock-agentcore/latest/devguide/code-interpreter-filesystem-configurations.html"""

    def __init__(
        self,
        scope: Construct,
        construct_id: str,
        *,
        vpc: ec2.IVpc,
        file_system: DocumentFileSystem,
    ) -> None:
        super().__init__(scope, construct_id)

        security_group = ec2.SecurityGroup(
            self,
            "SecurityGroup",
            vpc=vpc,
            description="AgentCore Code Interpreter sessions",
            allow_all_outbound=False,
        )
        security_group.connections.allow_to(
            file_system.mount_target_security_group,
            ec2.Port.tcp(2049),
            "NFS to S3 Files mount targets",
        )

        self.code_interpreter = agentcore.CodeInterpreterCustom(
            self,
            "CodeInterpreter",
            description="Sandboxed Python execution for analyzing files from Amazon S3 Files",
            network_configuration=agentcore.CodeInterpreterNetworkConfiguration.using_vpc(
                self,
                vpc=vpc,
                vpc_subnets=ec2.SubnetSelection(subnet_type=ec2.SubnetType.PRIVATE_ISOLATED),
                security_groups=[security_group],
            ),
        )

        # The mount permissions from the AgentCore guide above, without s3files:ClientWrite: ClientMount
        # alone gives read-only access. See "S3 Files actions for clients" in
        # https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-security-iam.html
        iam.Grant.add_to_principal(
            grantee=self.code_interpreter,
            actions=["s3files:ClientMount", "s3files:GetAccessPoint"],
            resource_arns=[file_system.file_system_arn],
            conditions={"ArnEquals": {"s3files:AccessPointArn": file_system.access_point_arn}},
        )

        # The subnets have no route to the internet, so the mount client reaches Amazon S3 through an
        # interface endpoint (AWS PrivateLink), which gives S3 private IP addresses in the subnets:
        # https://docs.aws.amazon.com/AmazonS3/latest/userguide/privatelink-interface-endpoints.html
        # With private DNS for all resolvers, the default Regional S3 DNS names resolve to the endpoint,
        # so the mount client needs no endpoint-specific names. The other private DNS option sends
        # traffic from inside the VPC to a gateway endpoint instead, and this VPC has none. See
        # "Private DNS" on the page above.
        endpoint_security_group = ec2.SecurityGroup(
            self,
            "S3EndpointSecurityGroup",
            vpc=vpc,
            description="Amazon S3 interface endpoint",
            allow_all_outbound=False,
        )
        s3_endpoint = vpc.add_interface_endpoint(
            "S3Endpoint",
            service=ec2.InterfaceVpcEndpointAwsService.S3,
            subnets=ec2.SubnetSelection(subnet_type=ec2.SubnetType.PRIVATE_ISOLATED),
            security_groups=[endpoint_security_group],
            # Allow only the rule below, not HTTPS from the whole VPC.
            open=False,
            private_dns_enabled=True,
            private_dns_only_for_inbound_resolver_endpoint=(
                ec2.VpcEndpointPrivateDnsOnlyForInboundResolverEndpoint.ALL_RESOLVERS
            ),
        )
        security_group.connections.allow_to(
            endpoint_security_group,
            ec2.Port.tcp(443),
            "HTTPS to the Amazon S3 interface endpoint",
        )

        # The S3 Files mount client reads files that S3 Files didn't import (128 KiB and larger by
        # default) directly from the bucket. Without S3 access, each such read waits for an S3 timeout
        # before it falls back to NFS. These read-only statements follow "IAM role for attaching your
        # file system to AWS compute resources", limited to the file system's prefix:
        # https://docs.aws.amazon.com/AmazonS3/latest/userguide/s3-files-prereq-policies.html#s3-files-prereq-iam-compute-role
        read_statements = [
            iam.PolicyStatement(
                actions=["s3:GetObject", "s3:GetObjectVersion"],
                resources=[file_system.bucket.arn_for_objects(f"{file_system.prefix}*")],
            ),
            iam.PolicyStatement(
                actions=["s3:ListBucket"],
                resources=[file_system.bucket.bucket_arn],
                conditions={"StringLike": {"s3:prefix": [f"{file_system.prefix}*"]}},
            ),
        ]

        # Code in a session can read the role's credentials. The aws:SourceVpce condition makes the
        # S3 permissions work only for requests through this endpoint, so the credentials can't read
        # the bucket from anywhere else:
        # https://docs.aws.amazon.com/IAM/latest/UserGuide/reference_policies_condition-keys.html#condition-keys-sourcevpce
        for statement in read_statements:
            role_statement = statement.copy()
            role_statement.add_condition("StringEquals", {"aws:SourceVpce": s3_endpoint.vpc_endpoint_id})
            self.code_interpreter.grant_principal.add_to_principal_policy(role_statement)

        # The endpoint policy allows only the same reads, and only for the Code Interpreter's role, so code
        # in a session can't use the endpoint to reach other buckets, even with other credentials. See
        # https://docs.aws.amazon.com/vpc/latest/privatelink/vpc-endpoints-access.html
        execution_role_arn = self.code_interpreter.execution_role.role_arn
        for statement in read_statements:
            endpoint_statement = statement.copy(principals=[iam.AnyPrincipal()])
            endpoint_statement.add_condition("ArnEquals", {"aws:PrincipalArn": execution_role_arn})
            s3_endpoint.add_to_policy(endpoint_statement)

    @property
    def code_interpreter_id(self) -> str:
        return self.code_interpreter.code_interpreter_id

    def grant_sessions(self, grantee: iam.IGrantable) -> iam.Grant:
        """Allow the grantee to start, use and stop sessions on this Code Interpreter."""
        return self.code_interpreter.grant(
            grantee,
            "bedrock-agentcore:StartCodeInterpreterSession",
            "bedrock-agentcore:InvokeCodeInterpreter",
            "bedrock-agentcore:StopCodeInterpreterSession",
        )
