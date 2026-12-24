import * as fs from 'fs';
import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import * as appsync from 'aws-cdk-lib/aws-appsync';
import * as cognito from 'aws-cdk-lib/aws-cognito';
import * as dynamodb from 'aws-cdk-lib/aws-dynamodb';
import * as iam from 'aws-cdk-lib/aws-iam';
import { Construct } from 'constructs';

export class AppSyncEventsDynamoDbStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);

    // Identity: users are created by an administrator (no self sign-up). The app client allows
    // USER_PASSWORD_AUTH so that the Testing section can get a token with the AWS CLI.
    const userPool = new cognito.UserPool(this, 'UserPool', {
      selfSignUpEnabled: false,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const userPoolClient = userPool.addClient('Client', { authFlows: { userPassword: true } });

    // Membership: one item per (channel, username) pair that may subscribe. Nothing is seeded.
    const membersTable = new dynamodb.Table(this, 'MembersTable', {
      partitionKey: { name: 'channel', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'username', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // History: one item per published event.
    const eventsTable = new dynamodb.Table(this, 'EventsTable', {
      partitionKey: { name: 'channel', type: dynamodb.AttributeType.STRING },
      sortKey: { name: 'id', type: dynamodb.AttributeType.STRING },
      billingMode: dynamodb.BillingMode.PAY_PER_REQUEST,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });

    // The API accepts Amazon Cognito tokens only, for the connection, for publish and for subscribe.
    const userPoolAuth = appsync.AppSyncAuthorizationType.USER_POOL;
    const api = new appsync.EventApi(this, 'EventsApi', {
      apiName: `${this.stackName}-events`,
      authorizationConfig: {
        authProviders: [{ authorizationType: userPoolAuth, cognitoConfig: { userPool } }],
        connectionAuthModeTypes: [userPoolAuth],
        defaultPublishAuthModeTypes: [userPoolAuth],
        defaultSubscribeAuthModeTypes: [userPoolAuth],
      },
    });

    // One role per data source. The addDynamoDbDataSource helper would grant read and write on the
    // whole table (including Scan and DeleteItem), so the data sources are declared with the L1
    // construct and a role that holds only the one action its handler needs.
    const dataSource = (name: string, table: dynamodb.Table, action: string) => {
      const role = new iam.Role(this, `${name}Role`, {
        assumedBy: new iam.ServicePrincipal('appsync.amazonaws.com', {
          conditions: {
            StringEquals: { 'aws:SourceAccount': this.account },
            ArnEquals: { 'aws:SourceArn': api.apiArn },
          },
        }),
        inlinePolicies: {
          Access: new iam.PolicyDocument({
            statements: [new iam.PolicyStatement({ actions: [action], resources: [table.tableArn] })],
          }),
        },
      });
      return new appsync.CfnDataSource(this, `${name}DataSource`, {
        apiId: api.apiId,
        name,
        type: 'AMAZON_DYNAMODB',
        serviceRoleArn: role.roleArn,
        dynamoDbConfig: { tableName: table.tableName, awsRegion: this.region },
      });
    };
    const members = dataSource('Members', membersTable, 'dynamodb:GetItem'); // onSubscribe: ddb.get
    const events = dataSource('Events', eventsTable, 'dynamodb:BatchWriteItem'); // onPublish: ddb.batchPut

    // batchPut names its table in the handler code, so the events table name is filled in here.
    // The members table needs no name in the code: ddb.get uses the table of its data source.
    const code = fs
      .readFileSync(path.join(__dirname, '..', 'handlers', 'chat.js'), 'utf8')
      .replace('__EVENTS_TABLE__', () => eventsTable.tableName);

    // Each handler takes one data source: the members table for onSubscribe, the events table for onPublish.
    new appsync.CfnChannelNamespace(this, 'ChatNamespace', {
      apiId: api.apiId,
      name: 'chat',
      codeHandlers: code,
      publishAuthModes: [{ authType: userPoolAuth }],
      subscribeAuthModes: [{ authType: userPoolAuth }],
      handlerConfigs: {
        onSubscribe: { behavior: 'CODE', integration: { dataSourceName: members.attrName } },
        onPublish: { behavior: 'CODE', integration: { dataSourceName: events.attrName } },
      },
    });

    new cdk.CfnOutput(this, 'HttpEndpoint', { value: `https://${api.httpDns}/event` });
    new cdk.CfnOutput(this, 'RealtimeEndpoint', { value: `wss://${api.realtimeDns}/event/realtime` });
    new cdk.CfnOutput(this, 'UserPoolId', { value: userPool.userPoolId });
    new cdk.CfnOutput(this, 'UserPoolClientId', { value: userPoolClient.userPoolClientId });
    new cdk.CfnOutput(this, 'MembersTableName', { value: membersTable.tableName });
    new cdk.CfnOutput(this, 'EventsTableName', { value: eventsTable.tableName });
  }
}
