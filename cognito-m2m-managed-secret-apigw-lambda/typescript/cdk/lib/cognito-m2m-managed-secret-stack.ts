// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import * as path from 'path';
import { CfnOutput, Duration, Fn, RemovalPolicy, Stack, StackProps } from 'aws-cdk-lib';
import * as apigwv2 from 'aws-cdk-lib/aws-apigatewayv2';
import { HttpJwtAuthorizer } from 'aws-cdk-lib/aws-apigatewayv2-authorizers';
import { HttpLambdaIntegration } from 'aws-cdk-lib/aws-apigatewayv2-integrations';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';
import { Construct } from 'constructs';

const RESOURCE_SERVER_ID = 'orders';
const SCOPE_NAME = 'read';

export class CognitoM2mManagedSecretStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    // Amazon Cognito: user pool, resource server with one scope, and a domain for the token endpoint.
    const userPool = new cognito.UserPool(this, 'UserPool', { removalPolicy: RemovalPolicy.DESTROY });
    const readScope = new cognito.ResourceServerScope({ scopeName: SCOPE_NAME, scopeDescription: 'Read orders' });
    const resourceServer = userPool.addResourceServer('ResourceServer', {
      identifier: RESOURCE_SERVER_ID,
      scopes: [readScope],
    });
    // A domain prefix must be unique in the Region, so it uses the first 8 hex characters of this stack's GUID.
    const stackGuid = Fn.select(2, Fn.split('/', this.stackId));
    const domain = userPool.addDomain('Domain', {
      cognitoDomain: { domainPrefix: Fn.join('-', ['m2m', Fn.select(0, Fn.split('-', stackGuid))]) },
    });

    // Machine-to-machine app client (OAuth 2.0 client credentials) with a generated client secret.
    const client = userPool.addClient('M2mClient', {
      generateSecret: true,
      oAuth: {
        flows: { clientCredentials: true },
        scopes: [cognito.OAuthScope.resourceServer(resourceServer, readScope)],
      },
    });
    // The feature of this pattern. The L1 construct of the pinned aws-cdk-lib has no property for it yet, so
    // the stack sets it with a property override. With it, Amazon Cognito keeps the client secret in AWS Secrets Manager
    // as a managed secret, rotates it (every 7 days by default) and deletes it with the app client.
    const cfnClient = client.node.defaultChild as cognito.CfnUserPoolClient;
    cfnClient.addPropertyOverride('PublishSecretsInAWSSecretsManager', true);
    const clientSecretArn = cfnClient.getAtt('ClientSecretArn').toString();

    // Amazon API Gateway HTTP API: GET /orders needs a token from this user pool that carries the orders/read scope.
    // A client credentials access token has a client_id claim and no aud claim; the authorizer checks client_id against the audience.
    const backend = new lambda.Function(this, 'BackendFunction', {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: 'backend.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'src')),
      timeout: Duration.seconds(5),
      logGroup: new logs.LogGroup(this, 'BackendLogs', { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
    });
    const api = new apigwv2.HttpApi(this, 'HttpApi');
    api.addRoutes({
      path: '/orders',
      methods: [apigwv2.HttpMethod.GET],
      integration: new HttpLambdaIntegration('BackendIntegration', backend),
      authorizer: new HttpJwtAuthorizer('JwtAuthorizer', userPool.userPoolProviderUrl, { jwtAudience: [client.userPoolClientId] }),
      authorizationScopes: [`${RESOURCE_SERVER_ID}/${SCOPE_NAME}`],
    });

    // AWS Lambda caller: reads the managed secret, gets a token, calls the API. It is started with
    // "aws lambda invoke", so the stack adds no endpoint for it.
    const caller = new lambda.Function(this, 'CallerFunction', {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: 'caller.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '..', 'src')),
      timeout: Duration.seconds(30),
      environment: {
        SECRET_ARN: clientSecretArn,
        TOKEN_URL: `${domain.baseUrl()}/oauth2/token`,
        API_URL: api.apiEndpoint,
        SCOPE: `${RESOURCE_SERVER_ID}/${SCOPE_NAME}`,
        SECRET_CACHE_TTL_SECONDS: '3600',
      },
      logGroup: new logs.LogGroup(this, 'CallerLogs', { retention: logs.RetentionDays.TWO_WEEKS, removalPolicy: RemovalPolicy.DESTROY }),
    });
    // Read access to this one secret. The secret uses the default aws/secretsmanager key, so no AWS KMS permission is needed.
    caller.addToRolePolicy(new iam.PolicyStatement({ actions: ['secretsmanager:GetSecretValue'], resources: [clientSecretArn] }));

    new CfnOutput(this, 'CallerFunctionName', { value: caller.functionName });
    new CfnOutput(this, 'CallerLogGroup', { value: caller.logGroup.logGroupName });
    new CfnOutput(this, 'ClientSecretArn', { value: clientSecretArn });
    new CfnOutput(this, 'ApiUrl', { value: api.apiEndpoint });
    new CfnOutput(this, 'TokenEndpoint', { value: `${domain.baseUrl()}/oauth2/token` });
    new CfnOutput(this, 'ClientId', { value: client.userPoolClientId });
  }
}
