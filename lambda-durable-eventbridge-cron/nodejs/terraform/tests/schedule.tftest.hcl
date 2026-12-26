# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }

  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam:::role/test-scheduler" }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:::log-group:fixture" }
  }

  mock_resource "aws_scheduler_schedule_group" {
    defaults = { arn = "arn:aws:scheduler:::schedule-group/fixture" }
  }
}

override_resource {
  target = aws_lambda_function.workflow
  values = { qualified_arn = "arn:aws:lambda:::function:workflow:1" }
}

override_resource {
  target = aws_lambda_function.activity["process"]
  values = { qualified_arn = "arn:aws:lambda:::function:process:1" }
}

override_resource {
  target = aws_lambda_function.activity["notify"]
  values = { qualified_arn = "arn:aws:lambda:::function:notify:1" }
}

run "schedule_published_durable_workflow" {
  assert {
    condition = (
      aws_scheduler_schedule.batch.state == "ENABLED" &&
      aws_scheduler_schedule.batch.schedule_expression == "cron(0/5 * * * ? *)" &&
      aws_scheduler_schedule.batch.group_name == aws_scheduler_schedule_group.batch.name &&
      one(aws_scheduler_schedule.batch.target).arn == aws_lambda_function.workflow.qualified_arn &&
      jsondecode(one(aws_scheduler_schedule.batch.target).input).scheduledAt == "<aws.scheduler.scheduled-time>" &&
      jsondecode(one(aws_scheduler_schedule.batch.target).input).amounts == [12, 8, 5] &&
      aws_lambda_function.workflow.publish &&
      one(aws_lambda_function.workflow.durable_config).execution_timeout > aws_lambda_function.workflow.timeout
    )
    error_message = "The cron schedule must start a published durable workflow with the scheduled time."
  }

  assert {
    condition = (
      one(aws_scheduler_schedule.batch.target).role_arn == aws_iam_role.scheduler.arn &&
      aws_iam_role_policy.start.role == aws_iam_role.scheduler.name &&
      one(jsondecode(aws_iam_role.scheduler.assume_role_policy).Statement).Condition.StringEquals["aws:SourceArn"] == aws_scheduler_schedule_group.batch.arn &&
      one(jsondecode(aws_iam_role.scheduler.assume_role_policy).Statement).Condition.StringEquals["aws:SourceAccount"] == data.aws_caller_identity.current.account_id &&
      one(jsondecode(aws_iam_role_policy.start.policy).Statement).Action == "lambda:InvokeFunction" &&
      one(jsondecode(aws_iam_role_policy.start.policy).Statement).Resource == aws_lambda_function.workflow.qualified_arn
    )
    error_message = "Scheduler trust must be scoped to the group and account, and its grant to the published workflow."
  }

  assert {
    condition = (
      one(aws_lambda_function.workflow.environment).variables.PROCESSOR_ARN == aws_lambda_function.activity["process"].qualified_arn &&
      one(aws_lambda_function.workflow.environment).variables.NOTIFIER_ARN == aws_lambda_function.activity["notify"].qualified_arn &&
      toset(jsondecode(aws_iam_role_policy.workflow.policy).Statement[1].Resource) == toset([
        aws_lambda_function.activity["process"].qualified_arn,
        aws_lambda_function.activity["notify"].qualified_arn
      ]) &&
      jsondecode(aws_iam_role_policy.workflow.policy).Statement[0].Resource == "${local.workflow_arn}:*/durable-execution/*"
    )
    error_message = "Checkpoints belong to this workflow and the invoke grant must cover only the two published activities."
  }
}
