import { execFileSync } from 'child_process';
import { copyFileSync } from 'fs';
import { join } from 'path';
import { ArnFormat, CfnOutput, CfnParameter, DockerImage, Duration, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import { AttributeType, BillingMode, Table } from 'aws-cdk-lib/aws-dynamodb';
import { GatewayVpcEndpointAwsService, Peer, Port, SecurityGroup, SubnetType, Vpc } from 'aws-cdk-lib/aws-ec2';
import { AnyPrincipal, ManagedPolicy, PolicyStatement, Role, ServicePrincipal } from 'aws-cdk-lib/aws-iam';
import { Architecture, CfnMicrovmImage, CfnNetworkConnector, FunctionUrlAuthType, Runtime } from 'aws-cdk-lib/aws-lambda';
import { NodejsFunction } from 'aws-cdk-lib/aws-lambda-nodejs';
import { LogGroup, RetentionDays } from 'aws-cdk-lib/aws-logs';
import { CfnFirewallDomainList, CfnFirewallRuleGroup, CfnFirewallRuleGroupAssociation } from 'aws-cdk-lib/aws-route53resolver';
import { Asset } from 'aws-cdk-lib/aws-s3-assets';
import { Construct } from 'constructs';

const HOOK_PORT = 9000;
const DNS = 53;
const LAMBDA = 'lambda.amazonaws.com';
const ESBUILD_IMAGE = 'public.ecr.aws/docker/library/node:24-slim';

export class SandboxStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    const allowedDomains = new CfnParameter(this, 'AllowedDomains', {
      type: 'CommaDelimitedList',
      default: 'example.com,*.example.com',
      description: 'Domains the tools may reach. All other names get no DNS answer'
    });
    const baseImageVersion = new CfnParameter(this, 'BaseImageVersion', {
      type: 'String',
      default: '1',
      description: 'Version of the managed al2023-1 MicroVM base image'
    });

    const runs = new Table(this, 'Runs', {
      partitionKey: { name: 'runId', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY
    });
    const audit = new Table(this, 'Audit', {
      partitionKey: { name: 'runId', type: AttributeType.STRING },
      sortKey: { name: 'seq', type: AttributeType.STRING },
      billingMode: BillingMode.PAY_PER_REQUEST,
      removalPolicy: RemovalPolicy.DESTROY
    });

    const vpc = new Vpc(this, 'Vpc', {
      maxAzs: 1,
      natGateways: 1,
      subnetConfiguration: [
        { name: 'public', subnetType: SubnetType.PUBLIC },
        { name: 'sandbox', subnetType: SubnetType.PRIVATE_WITH_EGRESS }
      ]
    });
    const auditVpce = vpc.addGatewayEndpoint('AuditEndpoint', {
      service: GatewayVpcEndpointAwsService.DYNAMODB,
      subnets: [{ subnetType: SubnetType.PRIVATE_WITH_EGRESS }]
    });
    auditVpce.addToPolicy(new PolicyStatement({ principals: [new AnyPrincipal()], actions: ['dynamodb:PutItem'], resources: [audit.tableArn] }));
    const egress = new SecurityGroup(this, 'Egress', { vpc, allowAllOutbound: false, description: 'MicroVM tools: HTTPS out, DNS to the VPC resolver' });
    egress.addEgressRule(Peer.anyIpv4(), Port.HTTPS);
    egress.addEgressRule(Peer.ipv4(vpc.vpcCidrBlock), Port.udp(DNS));
    egress.addEgressRule(Peer.ipv4(vpc.vpcCidrBlock), Port.tcp(DNS));

    const auditEndpoint = new CfnFirewallDomainList(this, 'AuditDomainList', { domains: [`dynamodb.${this.region}.amazonaws.com`, `*.ddb.${this.region}.amazonaws.com`] });
    const allowed = new CfnFirewallDomainList(this, 'AllowedDomainList', { domains: allowedDomains.valueAsList });
    const everything = new CfnFirewallDomainList(this, 'AllDomainList', { domains: ['*'] });
    const rules = new CfnFirewallRuleGroup(this, 'DnsAllowlist', {
      firewallRules: [
        { priority: 1, action: 'ALLOW', firewallDomainListId: auditEndpoint.attrId },
        { priority: 2, action: 'ALLOW', firewallDomainListId: allowed.attrId },
        { priority: 3, action: 'BLOCK', blockResponse: 'NODATA', firewallDomainListId: everything.attrId }
      ]
    });
    new CfnFirewallRuleGroupAssociation(this, 'DnsAllowlistAssociation', { firewallRuleGroupId: rules.attrId, vpcId: vpc.vpcId, priority: 101 });

    const connectorRole = new Role(this, 'ConnectorRole', {
      assumedBy: new ServicePrincipal(LAMBDA).withSessionTags(),
      managedPolicies: [ManagedPolicy.fromAwsManagedPolicyName('AWSLambdaNetworkConnectorOperatorPolicy')]
    });
    const connector = new CfnNetworkConnector(this, 'EgressConnector', {
      name: `${this.stackName}-egress`,
      operatorRole: connectorRole.roleArn,
      configuration: {
        vpcEgressConfiguration: {
          subnetIds: vpc.privateSubnets.map((subnet) => subnet.subnetId),
          securityGroupIds: [egress.securityGroupId],
          networkProtocol: 'IPv4',
          associatedComputeResourceTypes: ['MicroVm']
        }
      }
    });

    connector.node.addDependency(vpc);

    const imageSource = new Asset(this, 'ImageSource', {
      path: join(__dirname, '..', 'image'),
      bundling: {
        image: DockerImage.fromRegistry(ESBUILD_IMAGE),
        local: {
          tryBundle: (outputDir: string) => {
            execFileSync('npx', ['esbuild', join(__dirname, '..', 'src', 'vm', 'server.ts'), '--bundle', '--platform=node', '--target=node24', `--outfile=${join(outputDir, 'server.js')}`]);
            copyFileSync(join(__dirname, '..', 'image', 'Dockerfile'), join(outputDir, 'Dockerfile'));

            return true;
          }
        }
      }
    });
    const imageLogs = new LogGroup(this, 'ImageLogs', {
      logGroupName: `/aws/lambda-microvms/${this.stackName}-tools`,
      retention: RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY
    });
    const buildRole = new Role(this, 'ImageBuildRole', {
      assumedBy: new ServicePrincipal(LAMBDA, {
        conditions: {
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': this.formatArn({ service: 'lambda', resource: 'microvm-image', resourceName: '*', arnFormat: ArnFormat.COLON_RESOURCE_NAME }) }
        }
      })
    });
    imageSource.bucket.grantRead(buildRole, imageSource.s3ObjectKey);
    imageLogs.grantWrite(buildRole);
    const image = new CfnMicrovmImage(this, 'ToolImage', {
      name: `${this.stackName}-tools`,
      description: 'Runs one agent tool call for each run',
      baseImageArn: `arn:${this.partition}:lambda:${this.region}:aws:microvm-image:al2023-1`,
      baseImageVersion: baseImageVersion.valueAsString,
      buildRoleArn: buildRole.roleArn,
      codeArtifact: { uri: imageSource.s3ObjectUrl },
      cpuConfigurations: [{ architecture: 'ARM_64' }],
      resources: [{ minimumMemoryInMiB: 512 }],
      additionalOsCapabilities: [],
      egressNetworkConnectors: [],
      environmentVariables: [],
      hooks: { port: HOOK_PORT, microvmImageHooks: { ready: 'ENABLED', readyTimeoutInSeconds: 60 } },
      logging: { cloudWatch: { logGroup: imageLogs.logGroupName } }
    });
    image.node.addDependency(buildRole);

    const orchestratorRole = new Role(this, 'OrchestratorRole', { assumedBy: new ServicePrincipal(LAMBDA) });
    const toolRole = new Role(this, 'ToolRole', { assumedBy: orchestratorRole });
    const ingressConnector = `arn:${this.partition}:lambda:${this.region}:aws:network-connector:aws-network-connector:HTTP_INGRESS`;
    const orchestratorLogs = new LogGroup(this, 'OrchestratorLogs', { retention: RetentionDays.ONE_WEEK, removalPolicy: RemovalPolicy.DESTROY });
    const orchestrator = new NodejsFunction(this, 'Orchestrator', {
      entry: join(__dirname, '..', 'src', 'handler.ts'),
      handler: 'handler',
      runtime: Runtime.NODEJS_24_X,
      architecture: Architecture.ARM_64,
      role: orchestratorRole,
      timeout: Duration.seconds(60),
      bundling: { externalModules: [] },
      logGroup: orchestratorLogs,
      environment: {
        RUNS_TABLE: runs.tableName,
        AUDIT_TABLE: audit.tableName,
        AUDIT_TABLE_ARN: audit.tableArn,
        AUDIT_VPCE: auditVpce.vpcEndpointId,
        IMAGE_ARN: image.attrImageArn,
        INGRESS_CONNECTOR: ingressConnector,
        EGRESS_CONNECTOR: connector.attrArn,
        TOOL_ROLE_ARN: toolRole.roleArn
      }
    });
    orchestratorLogs.grantWrite(orchestratorRole);
    runs.grant(orchestratorRole, 'dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem');
    audit.grant(orchestratorRole, 'dynamodb:Query');
    audit.grant(toolRole, 'dynamodb:PutItem');
    toolRole.grantAssumeRole(orchestratorRole);
    orchestratorRole.addToPolicy(new PolicyStatement({
      actions: ['lambda:RunMicrovm', 'lambda:CreateMicrovmAuthToken', 'lambda:TerminateMicrovm'],
      resources: [image.attrImageArn]
    }));
    orchestratorRole.addToPolicy(new PolicyStatement({ actions: ['lambda:PassNetworkConnector'], resources: [ingressConnector, connector.attrArn] }));
    const url = orchestrator.addFunctionUrl({ authType: FunctionUrlAuthType.AWS_IAM });

    new CfnOutput(this, 'RunsUrl', { value: `${url.url}runs` });
    new CfnOutput(this, 'AuditTableName', { value: audit.tableName });
  }
}
