import * as path from 'path';
import * as cdk from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as apigw from 'aws-cdk-lib/aws-apigateway';
import * as bedrock from 'aws-cdk-lib/aws-bedrock';
import * as cloudwatch from 'aws-cdk-lib/aws-cloudwatch';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as lambda from 'aws-cdk-lib/aws-lambda';
import * as logs from 'aws-cdk-lib/aws-logs';

// Add a tenant by adding a name here.
const TENANTS = ['acme', 'globex'];
const MODEL_ID = 'amazon.nova-lite-v1:0';
const PROFILE_ID = `us.${MODEL_ID}`;
// From these three source Regions the US cross-Region profile of Amazon Nova Lite routes only to these same three Regions
// (us-west-1 would also route to itself), so the stack works only in them.
const REGIONS = ['us-east-1', 'us-east-2', 'us-west-2'];

export class ApigwLambdaBedrockTenantCostStack extends cdk.Stack {
  constructor(scope: Construct, id: string, props?: cdk.StackProps) {
    super(scope, id, props);
    if (!cdk.Token.isUnresolved(this.region) && !REGIONS.includes(this.region)) {
      throw new Error(`Deploy in one of ${REGIONS.join(', ')}; this stack is in ${this.region}.`);
    }

    // One application inference profile per tenant. Amazon Bedrock tracks usage per profile, and the tenant tag
    // can be activated as a cost allocation tag. System-defined profiles cannot be tagged, so each tenant copies one.
    const systemProfileArn = `arn:${this.partition}:bedrock:${this.region}:${this.account}:inference-profile/${PROFILE_ID}`;
    const profiles = TENANTS.map((tenant) => new bedrock.CfnApplicationInferenceProfile(this, `${tenant}Profile`, {
      inferenceProfileName: `${this.stackName}-${tenant}`,
      modelSource: { copyFrom: systemProfileArn },
      tags: [{ key: 'tenant', value: tenant }],
    }));

    const api = new apigw.RestApi(this, 'Api', {
      endpointTypes: [apigw.EndpointType.REGIONAL],
      cloudWatchRole: false, // the account-level API Gateway logging role is not part of this pattern
    });
    const plans = TENANTS.map((tenant) => {
      const plan = api.addUsagePlan(`${tenant}Plan`, {
        throttle: { rateLimit: 5, burstLimit: 10 },
        quota: { limit: 500, period: apigw.Period.DAY },
      });
      plan.addApiStage({ stage: api.deploymentStage });
      // A key created here, not with api.addApiKey, has no stage association, so the function can read its ID
      // without creating a dependency loop (stage, deployment, method, function, key).
      const key = new apigw.ApiKey(this, `${tenant}Key`);
      plan.addApiKey(key);
      return key;
    });

    const logGroup = new logs.LogGroup(this, 'FunctionLogGroup', {
      retention: logs.RetentionDays.TWO_WEEKS,
      removalPolicy: cdk.RemovalPolicy.DESTROY,
    });
    const fn = new lambda.Function(this, 'ChatFunction', {
      runtime: lambda.Runtime.NODEJS_26_X,
      handler: 'index.handler',
      code: lambda.Code.fromAsset(path.join(__dirname, '../src')),
      timeout: cdk.Duration.seconds(25), // above two 10 second SDK attempts, below the 29 second limit of API Gateway
      logGroup,
      environment: {
        // API key ID -> tenant and profile ARN. With many tenants, read this from a table instead.
        TENANTS: this.toJsonString(Object.fromEntries(TENANTS.map((tenant, i) =>
          [plans[i].keyId, { tenant, profileArn: profiles[i].attrInferenceProfileArn }]))),
      },
    });
    // Converse needs bedrock:InvokeModel on the profile, on the system profile it copies and, for a cross-Region
    // profile, on the foundation model in every Region the profile routes to.
    fn.addToRolePolicy(new iam.PolicyStatement({
      actions: ['bedrock:InvokeModel'],
      resources: [
        ...profiles.map((p) => p.attrInferenceProfileArn),
        systemProfileArn,
        ...REGIONS.map((r) => `arn:${this.partition}:bedrock:${r}::foundation-model/${MODEL_ID}`),
      ],
    }));

    const chat = api.root.addResource('chat');
    chat.addMethod('POST', new apigw.LambdaIntegration(fn), {
      apiKeyRequired: true,
      requestValidator: api.addRequestValidator('BodyValidator', { validateRequestBody: true }),
      requestModels: {
        'application/json': api.addModel('ChatRequest', {
          schema: {
            schema: apigw.JsonSchemaVersion.DRAFT4,
            type: apigw.JsonSchemaType.OBJECT,
            required: ['prompt'],
            properties: { prompt: { type: apigw.JsonSchemaType.STRING, minLength: 1, maxLength: 1000 } },
          },
        }),
      },
    });

    // The profile ID (the last part of its ARN) is the ModelId dimension of the AWS/Bedrock metrics.
    const dashboard = new cloudwatch.Dashboard(this, 'Dashboard');
    const metric = (name: string, profile: bedrock.CfnApplicationInferenceProfile) => new cloudwatch.Metric({
      namespace: 'AWS/Bedrock',
      metricName: name,
      dimensionsMap: { ModelId: profile.attrInferenceProfileId },
      statistic: 'Sum',
      period: cdk.Duration.minutes(5),
    });
    dashboard.addWidgets(...TENANTS.map((tenant, i) => new cloudwatch.GraphWidget({
      title: `${tenant}: invocations and tokens`,
      left: [metric('Invocations', profiles[i])],
      right: [metric('InputTokenCount', profiles[i]), metric('OutputTokenCount', profiles[i])],
      width: 12,
    })));

    new cdk.CfnOutput(this, 'ApiUrl', { value: api.url });
    new cdk.CfnOutput(this, 'DashboardName', { value: dashboard.dashboardName });
    new cdk.CfnOutput(this, 'FunctionLogGroupName', { value: logGroup.logGroupName });
    TENANTS.forEach((tenant, i) => {
      const name = tenant[0].toUpperCase() + tenant.slice(1);
      new cdk.CfnOutput(this, `${name}ApiKeyId`, { value: plans[i].keyId });
      new cdk.CfnOutput(this, `${name}ProfileId`, { value: profiles[i].attrInferenceProfileId });
    });
  }
}
