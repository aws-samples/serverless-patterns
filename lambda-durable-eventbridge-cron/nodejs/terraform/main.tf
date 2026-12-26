# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

terraform {
  required_version = ">= 1.7"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.8"
    }
  }
}

provider "aws" {
  default_tags {
    tags = var.tags
  }
}

data "aws_partition" "current" {}
data "aws_region" "current" {}
data "aws_caller_identity" "current" {}

locals {
  activities = {
    process = "activities.processBatch"
    notify  = "activities.notify"
  }
  functions    = toset(concat(keys(local.activities), ["workflow"]))
  workflow_arn = "arn:${data.aws_partition.current.partition}:lambda:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:function:${var.name}-workflow"
}

data "archive_file" "functions" {
  type        = "zip"
  source_dir  = "${path.module}/src"
  output_path = "${path.module}/functions.zip"
}

resource "aws_cloudwatch_log_group" "function" {
  for_each          = local.functions
  name              = "/aws/lambda/${var.name}-${each.key}"
  retention_in_days = 7
}

resource "aws_iam_role" "function" {
  for_each = local.functions
  name     = "${var.name}-${each.key}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "logs" {
  for_each = local.functions
  name     = "write-logs"
  role     = aws_iam_role.function[each.key].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.function[each.key].arn}:log-stream:*"
    }]
  })
}

resource "aws_lambda_function" "activity" {
  for_each         = local.activities
  function_name    = "${var.name}-${each.key}"
  role             = aws_iam_role.function[each.key].arn
  runtime          = "nodejs24.x"
  handler          = each.value
  filename         = data.archive_file.functions.output_path
  source_code_hash = data.archive_file.functions.output_base64sha256
  timeout          = 15
  publish          = true

  depends_on = [aws_iam_role_policy.logs]
}

resource "aws_iam_role_policy" "workflow" {
  name = "checkpoint-and-invoke"
  role = aws_iam_role.function["workflow"].name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["lambda:CheckpointDurableExecution", "lambda:GetDurableExecutionState"]
        Resource = "${local.workflow_arn}:*/durable-execution/*"
      },
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = [for fn in aws_lambda_function.activity : fn.qualified_arn]
      }
    ]
  })
}

resource "aws_lambda_function" "workflow" {
  function_name    = "${var.name}-workflow"
  role             = aws_iam_role.function["workflow"].arn
  runtime          = "nodejs24.x"
  handler          = "workflow.handler"
  filename         = data.archive_file.functions.output_path
  source_code_hash = data.archive_file.functions.output_base64sha256
  timeout          = 30
  publish          = true

  durable_config {
    execution_timeout = 300
    retention_period  = 1
  }

  environment {
    variables = {
      PROCESSOR_ARN = aws_lambda_function.activity["process"].qualified_arn
      NOTIFIER_ARN  = aws_lambda_function.activity["notify"].qualified_arn
    }
  }

  depends_on = [aws_iam_role_policy.workflow]
}

output "workflow_arn" {
  description = "Published workflow version targeted by the schedule."
  value       = aws_lambda_function.workflow.qualified_arn
}

output "schedule_name" {
  description = "Name of the schedule and its dedicated schedule group."
  value       = aws_scheduler_schedule.batch.name
}
