import { App } from 'aws-cdk-lib';
import { Match, Template } from 'aws-cdk-lib/assertions';
import { SandboxStack } from '../lib/sandbox-stack';
import { resolves } from './dns-firewall';

jest.setTimeout(120_000);

const template = Template.fromStack(new SandboxStack(new App(), 'Test', { env: { account: '111111111111', region: 'us-east-1' } }));
const policies = Object.values(template.findResources('AWS::IAM::Policy'));
const idOf = (prefix: string): string => Object.keys(template.toJSON().Resources).find((id) => id.startsWith(prefix)) ?? '';
const arnOf = (prefix: string, attribute = 'Arn') => ({ 'Fn::GetAtt': [idOf(prefix), attribute] });
const allow = (actions: string | string[], resource: object) => ({ Action: actions, Effect: 'Allow', Resource: resource });
const statementsOf = (prefix: string) => policies
  .filter((policy) => JSON.stringify(policy.Properties.Roles).includes(idOf(prefix)))
  .flatMap((policy) => policy.Properties.PolicyDocument.Statement);

test('the function URL takes only SigV4-signed requests', () => {
  template.hasResourceProperties('AWS::Lambda::Url', { AuthType: 'AWS_IAM' });
  template.resourceCountIs('AWS::ApiGatewayV2::Api', 0);
});

test('the tools can send only HTTPS out, and DNS to the VPC resolver', () => {
  template.hasResourceProperties('AWS::EC2::SecurityGroup', {
    GroupDescription: Match.stringLikeRegexp('MicroVM tools'),
    SecurityGroupEgress: [
      Match.objectLike({ CidrIp: '0.0.0.0/0', IpProtocol: 'tcp', FromPort: 443, ToPort: 443 }),
      Match.objectLike({ IpProtocol: 'udp', FromPort: 53, CidrIp: Match.objectLike({ 'Fn::GetAtt': Match.arrayWith(['CidrBlock']) }) }),
      Match.objectLike({ IpProtocol: 'tcp', FromPort: 53, CidrIp: Match.objectLike({ 'Fn::GetAtt': Match.arrayWith(['CidrBlock']) }) })
    ]
  });
});

test('DNS answers for the allowed domains and the audit table endpoint, and gives no answer for any other name', () => {
  template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', { Domains: { Ref: 'AllowedDomains' } });
  template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', { Domains: ['dynamodb.us-east-1.amazonaws.com', '*.ddb.us-east-1.amazonaws.com'] });
  template.hasResourceProperties('AWS::Route53Resolver::FirewallDomainList', { Domains: ['*'] });
  template.hasResourceProperties('AWS::Route53Resolver::FirewallRuleGroup', {
    FirewallRules: [
      Match.objectLike({ Priority: 1, Action: 'ALLOW' }),
      Match.objectLike({ Priority: 2, Action: 'ALLOW' }),
      Match.objectLike({ Priority: 3, Action: 'BLOCK', BlockResponse: 'NODATA' })
    ]
  });
  template.resourceCountIs('AWS::Route53Resolver::FirewallRuleGroupAssociation', 1);
  template.hasResourceProperties('AWS::Lambda::NetworkConnector', { Configuration: { VpcEgressConfiguration: Match.objectLike({ AssociatedComputeResourceTypes: ['MicroVm'] }) } });
});

test.each([
  ['example.com', true],
  ['www.example.com', true],
  ['dynamodb.us-east-1.amazonaws.com', true],
  ['example.org', false],
  ['example.com.evil.test', false],
  ['sts.us-east-1.amazonaws.com', false]
])('the rule group answers %s: %s', (domain, answered) => {
  expect(resolves(template, domain)).toBe(answered);
});

test('the audit table has a gateway endpoint on the private subnets that allows only PutItem on the audit table', () => {
  const endpoint = template.findResources('AWS::EC2::VPCEndpoint')[idOf('VpcAuditEndpoint')].Properties;
  const privateTables = Object.keys(template.findResources('AWS::EC2::RouteTable')).filter((id) => id.startsWith('VpcsandboxSubnet'));

  expect(Object.keys(template.findResources('AWS::EC2::VPCEndpoint'))).toHaveLength(1);
  expect(endpoint.VpcEndpointType).toBe('Gateway');
  expect(endpoint.ServiceName).toEqual({ 'Fn::Join': ['', ['com.amazonaws.', { Ref: 'AWS::Region' }, '.dynamodb']] });
  expect(endpoint.RouteTableIds).toEqual(privateTables.map((id) => ({ Ref: id })));
  expect(privateTables).toHaveLength(1);
  expect(endpoint.PolicyDocument.Statement).toEqual([{ Action: 'dynamodb:PutItem', Effect: 'Allow', Principal: { AWS: '*' }, Resource: arnOf('Audit') }]);
});

test('the orchestrator gets the audit endpoint ID for the credentials it issues', () => {
  template.hasResourceProperties('AWS::Lambda::Function', { Environment: { Variables: Match.objectLike({ AUDIT_VPCE: { Ref: idOf('VpcAuditEndpoint') } }) } });
});

test('the tool role trusts only the orchestrator role and can only write audit events', () => {
  const trust = template.findResources('AWS::IAM::Role')[idOf('ToolRole')].Properties.AssumeRolePolicyDocument.Statement;

  expect(trust).toEqual([{ Action: 'sts:AssumeRole', Effect: 'Allow', Principal: { AWS: arnOf('OrchestratorRole') } }]);
  expect(statementsOf('ToolRole')).toEqual([allow('dynamodb:PutItem', [arnOf('Audit')])]);
});

test('the orchestrator has only the actions it calls, on its own resources', () => {
  const ingress = { 'Fn::Join': ['', ['arn:', { Ref: 'AWS::Partition' }, ':lambda:us-east-1:aws:network-connector:aws-network-connector:HTTP_INGRESS']] };

  expect(statementsOf('OrchestratorRole')).toEqual([
    allow(['logs:CreateLogStream', 'logs:PutLogEvents'], arnOf('OrchestratorLogs')),
    allow(['dynamodb:PutItem', 'dynamodb:GetItem', 'dynamodb:UpdateItem'], [arnOf('Runs')]),
    allow('dynamodb:Query', [arnOf('Audit')]),
    allow('sts:AssumeRole', arnOf('ToolRole')),
    allow(['lambda:RunMicrovm', 'lambda:CreateMicrovmAuthToken', 'lambda:TerminateMicrovm'], arnOf('ToolImage', 'ImageArn')),
    allow('lambda:PassNetworkConnector', [ingress, arnOf('EgressConnector')])
  ]);
});

test('no policy grants every action or every resource, and no principal is public', () => {
  const statements = policies.flatMap((policy) => policy.Properties.PolicyDocument.Statement);
  const json = JSON.stringify(template.toJSON());

  expect(statements.filter((statement) => statement.Action === '*' || statement.Resource === '*')).toEqual([]);
  expect(json).not.toContain('"Principal":"*"');
});

test('the egress connector is created after the NAT gateway and its route', () => {
  const dependsOn = template.findResources('AWS::Lambda::NetworkConnector')[idOf('EgressConnector')].DependsOn;
  const [route] = Object.keys(template.findResources('AWS::EC2::Route', { Properties: { NatGatewayId: Match.anyValue() } }));

  expect(dependsOn).toContain(route);
  expect(dependsOn).toContain(idOf('VpcpublicSubnet1NATGateway'));
});
