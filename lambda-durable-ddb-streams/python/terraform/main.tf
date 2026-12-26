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
  region = var.aws_region

  default_tags {
    tags = var.tags
  }
}

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

locals {
  function_name = "${var.name}-processor"
  function_arn  = "arn:${data.aws_partition.current.partition}:lambda:${var.aws_region}:${data.aws_caller_identity.current.account_id}:function:${local.function_name}"
}

resource "aws_dynamodb_table" "source" {
  name             = "${var.name}-source"
  billing_mode     = "PAY_PER_REQUEST"
  hash_key         = "pk"
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"

  attribute {
    name = "pk"
    type = "S"
  }
}

resource "aws_dynamodb_table" "destination" {
  for_each = {
    processed     = "pk"
    notifications = "notification_id"
  }

  name         = "${var.name}-${each.key}"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = each.value

  attribute {
    name = each.value
    type = "S"
  }
}

data "archive_file" "processor" {
  type        = "zip"
  source_dir  = "${path.module}/package"
  output_path = "${path.module}/processor.zip"

  lifecycle {
    precondition {
      condition = (
        fileexists("${path.module}/package/aws_durable_execution_sdk_python/__init__.py") &&
        try(filesha256("${path.module}/package/processor.py"), "") == filesha256("${path.module}/processor.py")
      )
      error_message = "Build the deployment package as described in the README before running Terraform."
    }
  }
}

resource "aws_cloudwatch_log_group" "processor" {
  name              = "/aws/lambda/${local.function_name}"
  retention_in_days = 7
}

resource "aws_iam_role" "processor" {
  name = local.function_name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "processor" {
  name = "process-stream"
  role = aws_iam_role.processor.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:DescribeStream", "dynamodb:GetRecords", "dynamodb:GetShardIterator", "dynamodb:ListStreams"]
        Resource = aws_dynamodb_table.source.stream_arn
      },
      {
        Effect   = "Allow"
        Action   = "dynamodb:PutItem"
        Resource = [for table in aws_dynamodb_table.destination : table.arn]
      },
      {
        Effect   = "Allow"
        Action   = ["lambda:CheckpointDurableExecution", "lambda:GetDurableExecutionState"]
        Resource = "${local.function_arn}:*/durable-execution/*"
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.processor.arn}:log-stream:*"
      }
    ]
  })
}

resource "aws_lambda_function" "processor" {
  function_name    = local.function_name
  role             = aws_iam_role.processor.arn
  runtime          = "python3.14"
  handler          = "processor.handler"
  filename         = data.archive_file.processor.output_path
  source_code_hash = data.archive_file.processor.output_base64sha256
  timeout          = 30
  memory_size      = 256
  publish          = true

  durable_config {
    execution_timeout = 900
    retention_period  = 3
  }

  environment {
    variables = {
      PROCESSED_TABLE     = aws_dynamodb_table.destination["processed"].name
      NOTIFICATIONS_TABLE = aws_dynamodb_table.destination["notifications"].name
    }
  }

  depends_on = [aws_iam_role_policy.processor]
}

resource "aws_lambda_event_source_mapping" "changes" {
  event_source_arn        = aws_dynamodb_table.source.stream_arn
  function_name           = aws_lambda_function.processor.qualified_arn
  starting_position       = "TRIM_HORIZON"
  batch_size              = 5
  maximum_retry_attempts  = 3
  function_response_types = ["ReportBatchItemFailures"]
}

output "source_table" {
  value = aws_dynamodb_table.source.name
}

output "processed_table" {
  value = aws_dynamodb_table.destination["processed"].name
}

output "notifications_table" {
  value = aws_dynamodb_table.destination["notifications"].name
}

output "processor_arn" {
  value = aws_lambda_function.processor.qualified_arn
}

output "mapping_id" {
  value = aws_lambda_event_source_mapping.changes.uuid
}
