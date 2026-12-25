// Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
// SPDX-License-Identifier: MIT-0
import {
  CfnOutput,
  Duration,
  RemovalPolicy,
  Stack,
  StackProps,
  Token,
} from 'aws-cdk-lib';
import { Construct } from 'constructs';
import * as events from 'aws-cdk-lib/aws-events';
import * as targets from 'aws-cdk-lib/aws-events-targets';
import * as iam from 'aws-cdk-lib/aws-iam';
import * as kms from 'aws-cdk-lib/aws-kms';
import * as logs from 'aws-cdk-lib/aws-logs';
import * as sfn from 'aws-cdk-lib/aws-stepfunctions';
import * as tasks from 'aws-cdk-lib/aws-stepfunctions-tasks';
import * as sns from 'aws-cdk-lib/aws-sns';
import * as sqs from 'aws-cdk-lib/aws-sqs';

// IAM management events are delivered in this Region (see the README).
const IAM_EVENTS_REGION = 'us-east-1';

// Access that an inline role policy must not grant. The list is explicit
// because the API documentation does not say whether wildcards are allowed in
// the actions of the access object. A FAIL means the policy might allow at
// least one of these actions on any resource in the policy.
const ACTIONS_THAT_MUST_NOT_BE_GRANTED = [
  'iam:AttachRolePolicy',
  'iam:AttachUserPolicy',
  'iam:CreateAccessKey',
  'iam:CreateLoginProfile',
  'iam:CreatePolicyVersion',
  'iam:PassRole',
  'iam:PutRolePolicy',
  'iam:PutUserPolicy',
  'iam:SetDefaultPolicyVersion',
  'iam:UpdateAssumeRolePolicy',
  'iam:UpdateLoginProfile',
];

/**
 * Amazon EventBridge -> AWS Step Functions -> IAM Access Analyzer -> Amazon SNS.
 *
 * An IAM PutRolePolicy call on a role whose name starts with a configured
 * prefix starts a workflow. The workflow passes the policy document from the
 * CloudTrail event to the Access Analyzer CheckAccessNotGranted API and
 * notifies when the result is FAIL. Removing the inline policy is an opt-in
 * (context enableRemediation=true) and is limited to the same role-name prefix.
 *
 * The state machine uses JSONata. $states.input is the CloudTrail event that
 * EventBridge passes in. An expression that fails, for example because the
 * policy document is missing, raises States.QueryEvaluationError, which the
 * Catch on the check handles like any other failed check.
 */
export class AccessAnalyzerSfnStack extends Stack {
  constructor(scope: Construct, id: string, props?: StackProps) {
    super(scope, id, props);

    if (!Token.isUnresolved(this.region) && this.region !== IAM_EVENTS_REGION) {
      throw new Error(
        `IAM events are delivered in ${IAM_EVENTS_REGION} only, so the rule never matches in ${this.region}. Deploy this stack there: export AWS_REGION=${IAM_EVENTS_REGION}`,
      );
    }

    // The state machine and the rule get fixed names, built from the stack name, so that the trust policies
    // can name their ARNs without a circular dependency and a second stack does not collide with this one.
    const resourceName = `${this.stackName}-policy-guardrail`;

    const prefix = String(this.node.tryGetContext('roleNamePrefix') ?? 'guardrail-demo-');
    if (!/^[A-Za-z0-9_+=,.@-]{4,40}$/.test(prefix)) {
      throw new Error('roleNamePrefix must be 4 to 40 IAM role name characters and contain no wildcard');
    }
    // Only the exact value "true" turns removal on (a boolean true in cdk.json also works).
    const remediate = String(this.node.tryGetContext('enableRemediation')) === 'true';

    // Amazon SNS topic, encrypted with the AWS managed key, TLS only.
    const topic = new sns.Topic(this, 'Topic', {
      displayName: 'IAM policy check results',
      masterKey: kms.Alias.fromAliasName(this, 'SnsManagedKey', 'alias/aws/sns'),
      enforceSSL: true,
    });

    // A JSONata expression that reads a field of the CloudTrail event.
    const fromEvent = (field: string) => `{% $states.input.detail.${field} %}`;
    const notify = (stateId: string, subject: string, message: { [key: string]: unknown }) =>
      tasks.SnsPublish.jsonata(this, stateId, {
        topic,
        subject,
        message: sfn.TaskInput.fromObject({
          roleName: fromEvent('requestParameters.roleName'),
          cloudTrailEventId: fromEvent('eventID'),
          ...message,
        }),
      });

    // 1) The check. The policy document goes straight from the event to the API.
    // The state keeps the event as its output and stores the API result in $check.
    const check = tasks.CallAwsService.jsonata(this, 'CheckAccessNotGranted', {
      service: 'accessanalyzer',
      action: 'checkAccessNotGranted',
      parameters: {
        PolicyDocument: fromEvent('requestParameters.policyDocument'),
        PolicyType: 'IDENTITY_POLICY',
        Access: [{ Actions: ACTIONS_THAT_MUST_NOT_BE_GRANTED }],
      },
      // The IAM action prefix is access-analyzer, not the SDK service name.
      // The API takes no resource, so the statement needs Resource "*".
      iamAction: 'access-analyzer:CheckAccessNotGranted',
      iamResources: ['*'],
      assign: { check: '{% $states.result %}' },
      outputs: '{% $states.input %}',
    });
    // Permanent errors first, with no retry. Then only transient errors.
    check.addRetry({
      errors: [
        'AccessAnalyzer.AccessDeniedException',
        'AccessAnalyzer.InvalidParameterException',
        'AccessAnalyzer.UnprocessableEntityException',
        'AccessAnalyzer.ValidationException',
      ],
      maxAttempts: 0,
    });
    check.addRetry({
      errors: ['AccessAnalyzer.InternalServerException', 'AccessAnalyzer.ThrottlingException'],
      interval: Duration.seconds(2),
      maxAttempts: 3,
      backoffRate: 2,
    });

    // 2) A policy that cannot be evaluated is reported, never silently passed.
    // The error is kept in $error: the API error for a failed call, or the
    // text below when the result is neither PASS nor FAIL.
    const notifyNotEvaluated = notify('NotifyNotEvaluated', 'IAM policy could not be checked', {
      status: 'POLICY_NOT_EVALUATED',
      error: '{% $error %}',
    });
    notifyNotEvaluated.next(
      sfn.Fail.jsonata(this, 'PolicyNotEvaluated', {
        error: 'PolicyNotEvaluated',
        cause: 'The policy document could not be checked. See the Amazon SNS notification.',
      }),
    );
    check.addCatch(notifyNotEvaluated, {
      assign: { error: '{% $states.errorOutput %}' },
      outputs: '{% $states.input %}',
    });
    const markNotEvaluated = sfn.Pass.jsonata(this, 'MarkNotEvaluated', {
      assign: {
        error: { Error: 'PolicyNotEvaluated', Cause: 'IAM Access Analyzer returned neither PASS nor FAIL.' },
      },
    });
    markNotEvaluated.next(notifyNotEvaluated);

    // 3) FAIL: notify only, or remove the inline policy when opted in.
    const violation = {
      policyName: fromEvent('requestParameters.policyName'),
      accessAnalyzerResult: '{% $check %}',
    };
    const notifyViolation = notify('NotifyViolation', 'IAM policy grants blocked access', {
      status: 'POLICY_FAILS_CHECK',
      policyRemoved: false,
      ...violation,
    });
    let onFail: sfn.IChainable = notifyViolation;
    if (remediate) {
      const removePolicy = tasks.CallAwsService.jsonata(this, 'RemoveInlinePolicy', {
        service: 'iam',
        action: 'deleteRolePolicy',
        parameters: {
          RoleName: fromEvent('requestParameters.roleName'),
          PolicyName: fromEvent('requestParameters.policyName'),
        },
        iamAction: 'iam:DeleteRolePolicy',
        // Wildcard suffix: only roles whose name starts with the prefix.
        iamResources: [`arn:${this.partition}:iam::${this.account}:role/${prefix}*`],
        outputs: '{% $states.input %}',
      });
      removePolicy.addRetry({ errors: ['Iam.ServiceFailureException'], interval: Duration.seconds(2), maxAttempts: 3 });
      removePolicy.addCatch(
        notify('NotifyRemovalFailed', 'IAM policy removal failed', {
          status: 'POLICY_REMOVAL_FAILED',
          error: '{% $error %}',
          ...violation,
        }).next(sfn.Fail.jsonata(this, 'RemovalFailed', { error: 'RemovalFailed', cause: 'DeleteRolePolicy failed.' })),
        { assign: { error: '{% $states.errorOutput %}' }, outputs: '{% $states.input %}' },
      );
      removePolicy.next(notify('NotifyRemoved', 'IAM policy removed', { status: 'POLICY_REMOVED', policyRemoved: true, ...violation }));
      // The rule matches the prefix in any case, because IAM role names are not case sensitive. This
      // check is case sensitive, so only a role that uses the prefix exactly as configured is changed.
      onFail = sfn.Choice.jsonata(this, 'RoleInPrefixScope')
        .when(
          sfn.Condition.jsonata(`{% $substring($states.input.detail.requestParameters.roleName, 0, ${prefix.length}) = "${prefix}" %}`),
          removePolicy,
        )
        .otherwise(notifyViolation);
    }

    // 4) Decide on the result of the check.
    const definition = check.next(
      sfn.Choice.jsonata(this, 'EvaluateResult')
        .when(sfn.Condition.jsonata("{% $check.Result = 'PASS' %}"), sfn.Succeed.jsonata(this, 'PolicyCompliant'))
        .when(sfn.Condition.jsonata("{% $check.Result = 'FAIL' %}"), onFail)
        .otherwise(markNotEvaluated),
    );

    const logGroup = new logs.LogGroup(this, 'StateMachineLogs', {
      retention: logs.RetentionDays.ONE_WEEK,
      removalPolicy: RemovalPolicy.DESTROY,
    });
    const stateMachineArn = `arn:${this.partition}:states:${this.region}:${this.account}:stateMachine:${resourceName}`;
    const stateMachine = new sfn.StateMachine(this, 'StateMachine', {
      stateMachineName: resourceName,
      stateMachineType: sfn.StateMachineType.STANDARD,
      queryLanguage: sfn.QueryLanguage.JSONATA,
      definitionBody: sfn.DefinitionBody.fromChainable(definition),
      role: new iam.Role(this, 'StateMachineRole', {
        assumedBy: new iam.ServicePrincipal('states.amazonaws.com').withConditions({
          StringEquals: { 'aws:SourceAccount': this.account },
          ArnLike: { 'aws:SourceArn': stateMachineArn },
        }),
      }),
      timeout: Duration.minutes(5),
      logs: { destination: logGroup, level: sfn.LogLevel.ALL, includeExecutionData: false },
    });

    // 5) The rule: successful PutRolePolicy calls on roles with the prefix.
    const ruleArn = `arn:${this.partition}:events:${this.region}:${this.account}:rule/${resourceName}`;
    const invokeRole = new iam.Role(this, 'RuleInvokeRole', {
      assumedBy: new iam.ServicePrincipal('events.amazonaws.com').withConditions({
        StringEquals: { 'aws:SourceAccount': this.account },
        ArnLike: { 'aws:SourceArn': ruleArn },
      }),
    });
    const rule = new events.Rule(this, 'PutRolePolicyRule', {
      ruleName: resourceName,
      description: 'Successful IAM PutRolePolicy calls on roles whose name starts with the configured prefix',
      eventPattern: {
        source: ['aws.iam'],
        detailType: ['AWS API Call via CloudTrail'],
        detail: {
          eventSource: ['iam.amazonaws.com'],
          eventName: ['PutRolePolicy'],
          errorCode: events.Match.doesNotExist(),
          // IAM role names are not case sensitive, so the prefix is not either.
          requestParameters: { roleName: [{ prefix: { 'equals-ignore-case': prefix } }] },
        },
      },
    });
    rule.addTarget(
      new targets.SfnStateMachine(stateMachine, {
        role: invokeRole,
        deadLetterQueue: new sqs.Queue(this, 'RuleDeadLetterQueue', {
          retentionPeriod: Duration.days(14),
          enforceSSL: true,
          encryption: sqs.QueueEncryption.SQS_MANAGED,
        }),
      }),
    );

    new CfnOutput(this, 'StateMachineArn', { value: stateMachine.stateMachineArn });
    new CfnOutput(this, 'TopicArn', { value: topic.topicArn, description: 'Subscribe to receive results' });
    new CfnOutput(this, 'LogGroupName', { value: logGroup.logGroupName });
    new CfnOutput(this, 'RoleNamePrefix', { value: prefix });
    new CfnOutput(this, 'Mode', { value: remediate ? 'REMOVE_POLICY' : 'NOTIFY_ONLY' });
  }
}
