import * as path from 'path';
import { CfnOutput, CfnResource, Duration, Fn, Names, RemovalPolicy, Stack, StackProps, Validations } from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as ec2 from 'aws-cdk-lib/aws-ec2';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';

// At launch, ELB for Envoy accepts Envoy 1.40 only (CreateProxy rejects any other version).
const PROXY_VERSION = '1.40';
const LISTENER_PORT = 80;

export class ElbEnvoyLambdaStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // Two Availability Zones, isolated subnets only: no internet gateway and no NAT gateway.
    const vpc = new ec2.Vpc(this, 'Vpc', {
      maxAzs: 2,
      natGateways: 0,
      subnetConfiguration: [{ name: 'isolated', subnetType: ec2.SubnetType.PRIVATE_ISOLATED, cidrMask: 24 }],
    });
    const subnets = vpc.selectSubnets({ subnetType: ec2.SubnetType.PRIVATE_ISOLATED });

    // Security groups: the test client may send TCP 80 and the proxy TCP 443, both only inside the VPC CIDR.
    // Ingress names the source security group. Egress is an inline rule to the VPC CIDR, so it replaces
    // the default allow-all egress rule (the VPC has no route out of it anyway).
    const clientSg = new ec2.SecurityGroup(this, 'ClientSg', { vpc, allowAllOutbound: false, description: 'Test client function' });
    const proxySg = new ec2.SecurityGroup(this, 'ProxySg', { vpc, allowAllOutbound: false, description: 'ELB for Envoy proxy' });
    const endpointSg = new ec2.SecurityGroup(this, 'EndpointSg', { vpc, allowAllOutbound: false, description: 'Lambda interface endpoint' });
    clientSg.addEgressRule(ec2.Peer.ipv4(vpc.vpcCidrBlock), ec2.Port.tcp(LISTENER_PORT), 'Proxy listener inside the VPC');
    proxySg.addIngressRule(clientSg, ec2.Port.tcp(LISTENER_PORT), 'Test client to proxy listener');
    proxySg.addEgressRule(ec2.Peer.ipv4(vpc.vpcCidrBlock), ec2.Port.tcp(443), 'Lambda endpoint inside the VPC');
    endpointSg.addIngressRule(proxySg, ec2.Port.tcp(443), 'Proxy to Lambda endpoint');

    // With private DNS, lambda.<region>.amazonaws.com resolves to the endpoint inside the VPC.
    // open: false keeps CDK from adding an ingress rule for the whole VPC CIDR.
    const lambdaEndpoint = vpc.addInterfaceEndpoint('LambdaEndpoint', {
      service: ec2.InterfaceVpcEndpointAwsService.LAMBDA,
      privateDnsEnabled: true,
      subnets,
      securityGroups: [endpointSg],
      open: false,
    });

    // Two backend functions. They are not in the VPC: the proxy calls the Lambda Invoke API, not the function's network.
    const backend = (name: string) => {
      const logGroup = new logs.LogGroup(this, `${name}Logs`, { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY });
      const fn = new lambda.Function(this, `${name}Function`, {
        runtime: lambda.Runtime.NODEJS_24_X,
        handler: 'index.handler',
        code: lambda.Code.fromAsset(path.join(__dirname, '../src/backend')),
        environment: { SERVICE_NAME: name.toLowerCase() },
        logGroup,
      });
      return { fn, logGroup };
    };
    const orders = backend('Orders');
    const inventory = backend('Inventory');

    // The proxy name must be unique per account and Region (up to 32 letters, digits and hyphens):
    // derive it from the stack name. It is a plain string at synth time, so the log ARNs below can use it.
    const proxyName = Names.uniqueResourceName(this, { maxLength: 32, separator: '-' }).toLowerCase();

    // Proxy role. Envoy signs each Invoke call with this role's credentials, so this identity policy is what
    // authorizes the calls. No Lambda resource-based policy is needed.
    // The trust policy is the one in the setting-up guide, which has no aws:SourceAccount or aws:SourceArn
    // condition: https://docs.aws.amazon.com/elasticloadbalancing/latest/elbproxy/setting-up.html
    const proxyRole = new iam.Role(this, 'ProxyRole', {
      assumedBy: new iam.ServicePrincipal('elasticloadbalancing.amazonaws.com'),
      inlinePolicies: {
        proxy: new iam.PolicyDocument({
          statements: [
            new iam.PolicyStatement({
              actions: ['lambda:InvokeFunction'],
              resources: [orders.fn.functionArn, inventory.fn.functionArn],
            }),
            // Envoy logs go to the log group /aws/elb-proxy/<proxy name> (how-proxies-work guide). The setting-up
            // guide grants /aws/elb-proxy/* for a role shared by many proxies; this role serves one proxy.
            new iam.PolicyStatement({
              actions: ['logs:CreateLogGroup', 'logs:CreateLogStream', 'logs:PutLogEvents'],
              resources: [
                `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:/aws/elb-proxy/${proxyName}`,
                `arn:${this.partition}:logs:${this.region}:${this.account}:log-group:/aws/elb-proxy/${proxyName}:*`,
              ],
            }),
          ],
        }),
      },
    });

    // Envoy bootstrap from the "Invoke Lambda functions from a proxy" guide: /orders uses the default function ARN
    // of the aws_lambda filter, /inventory overrides it per route, and / answers "healthy" without invoking a function.
    // The cluster must carry com.amazonaws.lambda egress_gateway: true. No credentials are set: Envoy uses the proxy role.
    const lambdaHost = `lambda.${this.region}.${this.urlSuffix}`;
    const envoyConfig = `static_resources:
  listeners:
    - name: listener_0
      address:
        socket_address:
          address: "::"
          port_value: ${LISTENER_PORT}
          ipv4_compat: true
      filter_chains:
        - filters:
            - name: envoy.filters.network.http_connection_manager
              typed_config:
                "@type": type.googleapis.com/envoy.extensions.filters.network.http_connection_manager.v3.HttpConnectionManager
                stat_prefix: ingress_http
                route_config:
                  name: local_route
                  virtual_hosts:
                    - name: local_service
                      domains: ["*"]
                      routes:
                        - match:
                            prefix: "/orders"
                          route:
                            cluster: lambda_egress_gateway
                        - match:
                            prefix: "/inventory"
                          route:
                            cluster: lambda_egress_gateway
                          typed_per_filter_config:
                            envoy.filters.http.aws_lambda:
                              "@type": type.googleapis.com/envoy.extensions.filters.http.aws_lambda.v3.PerRouteConfig
                              invoke_config:
                                arn: "${inventory.fn.functionArn}"
                                payload_passthrough: false
                        - match:
                            prefix: "/"
                          direct_response:
                            status: 200
                            body:
                              inline_string: "healthy"
                http_filters:
                  - name: envoy.filters.http.aws_lambda
                    typed_config:
                      "@type": type.googleapis.com/envoy.extensions.filters.http.aws_lambda.v3.Config
                      arn: "${orders.fn.functionArn}"
                      payload_passthrough: false
                  - name: envoy.filters.http.router
                    typed_config:
                      "@type": type.googleapis.com/envoy.extensions.filters.http.router.v3.Router
  clusters:
    - name: lambda_egress_gateway
      type: LOGICAL_DNS
      dns_lookup_family: V4_ONLY
      connect_timeout: 5s
      lb_policy: ROUND_ROBIN
      metadata:
        filter_metadata:
          com.amazonaws.lambda:
            egress_gateway: true
      load_assignment:
        cluster_name: lambda_egress_gateway
        endpoints:
          - lb_endpoints:
              - endpoint:
                  address:
                    socket_address:
                      address: "${lambdaHost}"
                      port_value: 443
      transport_socket:
        name: envoy.transport_sockets.tls
        typed_config:
          "@type": type.googleapis.com/envoy.extensions.transport_sockets.tls.v3.UpstreamTlsContext
          sni: "${lambdaHost}"
          common_tls_context:
            validation_context:
              trusted_ca:
                filename: /etc/ssl/certs/ca-certificates.crt
`;

    // aws-cdk-lib has no L1 construct for AWS::ElasticLoadBalancingProxy::Proxy yet, so CfnResource is used.
    const proxy = new CfnResource(this, 'Proxy', {
      type: 'AWS::ElasticLoadBalancingProxy::Proxy',
      properties: {
        Name: proxyName,
        Type: 'envoy',
        ProxyVersion: PROXY_VERSION,
        RoleArn: proxyRole.roleArn,
        IpAddressingConfiguration: { Ipv4Addressability: 'internal', Ipv6Addressability: 'off' },
        Subnets: subnets.subnetIds,
        SecurityGroups: [proxySg.securityGroupId],
        ConfigurationFile: { ConfigurationBytes: Fn.base64(envoyConfig) },
      },
    });
    // The endpoint and its private DNS name must exist before Envoy resolves the Lambda host.
    proxy.node.addDependency(lambdaEndpoint);
    // The CloudFormation specification bundled with the CDK CLI does not list this new resource type yet.
    Validations.of(proxy).acknowledge({ id: 'CloudFormation-Validate::F3006', reason: 'AWS::ElasticLoadBalancingProxy::Proxy is newer than the bundled specification' });
    const proxyDnsName = proxy.getAtt('DnsName').toString();

    // Test client in the isolated subnets. It is only a test helper: the internal proxy has no address outside the VPC.
    const clientLogs = new logs.LogGroup(this, 'TestClientLogs', { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY });
    const client = new lambda.Function(this, 'TestClientFunction', {
      runtime: lambda.Runtime.NODEJS_24_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../src/client')),
      timeout: Duration.seconds(15),
      vpc,
      vpcSubnets: subnets,
      securityGroups: [clientSg],
      environment: { PROXY_DNS: proxyDnsName },
      logGroup: clientLogs,
    });

    new CfnOutput(this, 'ProxyName', { value: proxyName });
    new CfnOutput(this, 'ProxyArn', { value: proxy.getAtt('Arn').toString() });
    new CfnOutput(this, 'ProxyDnsName', { value: proxyDnsName, description: 'DNS name of the internal proxy (private IP addresses in the VPC)' });
    new CfnOutput(this, 'ProxyRoleName', { value: proxyRole.roleName });
    new CfnOutput(this, 'TestClientFunctionName', { value: client.functionName });
    new CfnOutput(this, 'OrdersFunctionName', { value: orders.fn.functionName });
    new CfnOutput(this, 'InventoryFunctionArn', { value: inventory.fn.functionArn });
    new CfnOutput(this, 'OrdersLogGroupName', { value: orders.logGroup.logGroupName });
    new CfnOutput(this, 'InventoryLogGroupName', { value: inventory.logGroup.logGroupName });
    new CfnOutput(this, 'TestClientLogGroupName', { value: clientLogs.logGroupName });
  }
}
