# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

terraform {
  required_version = ">= 1.7"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.0"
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
  state_machine_name    = "${var.name}-lookup"
  state_machine_sources = "arn:${data.aws_partition.current.partition}:states:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:stateMachine:*"
  pipe_name             = "${var.name}-pipe"
  pipe_arn              = "arn:${data.aws_partition.current.partition}:pipes:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:pipe/${local.pipe_name}"
  target_name           = "${var.name}-target"
  target_timeout        = 15
  enrichment_timeout    = 15
}

resource "aws_sqs_queue" "dlq" {
  name                    = "${var.name}-dlq"
  sqs_managed_sse_enabled = true
}

resource "aws_sqs_queue" "orders" {
  name                       = "${var.name}-orders"
  visibility_timeout_seconds = 6 * (local.target_timeout + local.enrichment_timeout)
  sqs_managed_sse_enabled    = true
  redrive_policy = jsonencode({
    deadLetterTargetArn = aws_sqs_queue.dlq.arn
    maxReceiveCount     = 5
  })
}

resource "aws_dynamodb_table" "orders" {
  name         = "${var.name}-orders"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "Id"

  attribute {
    name = "Id"
    type = "S"
  }
}

resource "aws_iam_role" "enrichment" {
  name = "${var.name}-lookup"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "states.amazonaws.com" }
      Condition = {
        ArnLike      = { "aws:SourceArn" = local.state_machine_sources }
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_iam_role_policy" "enrichment" {
  name = "read-orders"
  role = aws_iam_role.enrichment.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "dynamodb:GetItem"
      Resource = aws_dynamodb_table.orders.arn
    }]
  })
}

resource "aws_sfn_state_machine" "enrichment" {
  name     = local.state_machine_name
  role_arn = aws_iam_role.enrichment.arn
  type     = "EXPRESS"
  definition = templatefile("${path.module}/enrichment.asl.json", {
    partition       = data.aws_partition.current.partition
    table_name      = aws_dynamodb_table.orders.name
    timeout_seconds = local.enrichment_timeout
  })

  depends_on = [aws_iam_role_policy.enrichment]
}

resource "aws_cloudwatch_log_group" "target" {
  name              = "/aws/lambda/${local.target_name}"
  retention_in_days = 7
}

resource "aws_iam_role" "target" {
  name = "${var.name}-target"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "target" {
  name = "write-target-logs"
  role = aws_iam_role.target.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.target.arn}:log-stream:*"
    }]
  })
}

data "archive_file" "target" {
  type        = "zip"
  source_file = "${path.module}/src/index.js"
  output_path = "${path.module}/target.zip"
}

resource "aws_lambda_function" "target" {
  function_name    = local.target_name
  role             = aws_iam_role.target.arn
  handler          = "index.handler"
  runtime          = "nodejs24.x"
  timeout          = local.target_timeout
  filename         = data.archive_file.target.output_path
  source_code_hash = data.archive_file.target.output_base64sha256

  depends_on = [aws_iam_role_policy.target]
}

resource "aws_iam_role" "pipe" {
  name = "${var.name}-pipe"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "pipes.amazonaws.com" }
      Condition = {
        ArnEquals    = { "aws:SourceArn" = local.pipe_arn }
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_iam_role_policy" "pipe" {
  name = "enrich-and-invoke"
  role = aws_iam_role.pipe.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["sqs:ReceiveMessage", "sqs:DeleteMessage", "sqs:GetQueueAttributes"]
        Resource = aws_sqs_queue.orders.arn
      },
      {
        Effect   = "Allow"
        Action   = "states:StartSyncExecution"
        Resource = aws_sfn_state_machine.enrichment.arn
      },
      {
        Effect   = "Allow"
        Action   = "lambda:InvokeFunction"
        Resource = aws_lambda_function.target.arn
      }
    ]
  })
}

resource "aws_pipes_pipe" "orders" {
  name       = local.pipe_name
  role_arn   = aws_iam_role.pipe.arn
  source     = aws_sqs_queue.orders.arn
  enrichment = aws_sfn_state_machine.enrichment.arn
  target     = aws_lambda_function.target.arn

  source_parameters {
    sqs_queue_parameters {
      batch_size = 1
    }
  }

  target_parameters {
    lambda_function_parameters {
      invocation_type = "REQUEST_RESPONSE"
    }
  }

  depends_on = [aws_iam_role_policy.pipe]
}

output "table_name" {
  description = "DynamoDB table storing orders for enrichment."
  value       = aws_dynamodb_table.orders.name
}

output "queue_url" {
  description = "SQS queue where the test sends order IDs."
  value       = aws_sqs_queue.orders.url
}

output "pipe_name" {
  description = "Pipe name for checking its state."
  value       = aws_pipes_pipe.orders.name
}

output "state_machine_arn" {
  description = "Express workflow ARN for checking enrichment output."
  value       = aws_sfn_state_machine.enrichment.arn
}

output "log_group_name" {
  description = "CloudWatch log group receiving the enriched orders."
  value       = aws_cloudwatch_log_group.target.name
}
