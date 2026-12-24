# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

terraform {
  required_version = ">= 1.7"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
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
  filters = {
    created = { event_name = "INSERT", detail_type = "OrderCreated" }
    updated = { event_name = "MODIFY", detail_type = "OrderUpdated" }
  }
  pipe_arns = [
    for kind in keys(local.filters) :
    "arn:${data.aws_partition.current.partition}:pipes:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:pipe/${var.name}-${kind}"
  ]
}

resource "aws_dynamodb_table" "orders" {
  name             = "${var.name}-orders"
  billing_mode     = "PAY_PER_REQUEST"
  hash_key         = "id"
  stream_enabled   = true
  stream_view_type = "NEW_AND_OLD_IMAGES"

  attribute {
    name = "id"
    type = "S"
  }
}

resource "aws_cloudwatch_event_bus" "orders" {
  name = "${var.name}-bus"
}

resource "aws_sqs_queue" "pipe_dlq" {
  name                    = "${var.name}-pipe-dlq"
  sqs_managed_sse_enabled = true
}

resource "aws_sqs_queue" "observed" {
  name                    = "${var.name}-observed"
  sqs_managed_sse_enabled = true
}

resource "aws_cloudwatch_event_rule" "observe" {
  name           = "${var.name}-observe"
  event_bus_name = aws_cloudwatch_event_bus.orders.name
  event_pattern  = jsonencode({ source = ["myapp.orders"] })
}

resource "aws_sqs_queue_policy" "observed" {
  queue_url = aws_sqs_queue.observed.url
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sqs:SendMessage"
      Principal = { Service = "events.amazonaws.com" }
      Resource  = aws_sqs_queue.observed.arn
      Condition = {
        ArnEquals    = { "aws:SourceArn" = aws_cloudwatch_event_rule.observe.arn }
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_cloudwatch_event_target" "observed" {
  event_bus_name = aws_cloudwatch_event_bus.orders.name
  rule           = aws_cloudwatch_event_rule.observe.name
  target_id      = "observation-queue"
  arn            = aws_sqs_queue.observed.arn

  depends_on = [aws_sqs_queue_policy.observed]
}

resource "aws_iam_role" "pipes" {
  name = "${var.name}-pipes"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "pipes.amazonaws.com" }
      Condition = {
        ArnEquals    = { "aws:SourceArn" = local.pipe_arns }
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_iam_role_policy" "pipes" {
  name = "stream-to-event-bus"
  role = aws_iam_role.pipes.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = ["dynamodb:DescribeStream", "dynamodb:GetRecords", "dynamodb:GetShardIterator"]
        Resource = aws_dynamodb_table.orders.stream_arn
      },
      # ListStreams has no resource-level ARN.
      {
        Effect    = "Allow"
        Action    = "dynamodb:ListStreams"
        Resource  = "*"
        Condition = { StringEquals = { "aws:RequestedRegion" = data.aws_region.current.region } }
      },
      {
        Effect   = "Allow"
        Action   = "events:PutEvents"
        Resource = aws_cloudwatch_event_bus.orders.arn
      },
      {
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.pipe_dlq.arn
      }
    ]
  })
}

resource "aws_pipes_pipe" "orders" {
  for_each = local.filters

  name     = "${var.name}-${each.key}"
  role_arn = aws_iam_role.pipes.arn
  source   = aws_dynamodb_table.orders.stream_arn
  target   = aws_cloudwatch_event_bus.orders.arn

  source_parameters {
    dynamodb_stream_parameters {
      starting_position = "TRIM_HORIZON"
      batch_size        = 1

      dead_letter_config {
        arn = aws_sqs_queue.pipe_dlq.arn
      }
    }

    filter_criteria {
      filter {
        pattern = jsonencode({ eventName = [each.value.event_name] })
      }
    }
  }

  target_parameters {
    eventbridge_event_bus_parameters {
      source      = "myapp.orders"
      detail_type = each.value.detail_type
    }
  }

  depends_on = [aws_iam_role_policy.pipes, aws_cloudwatch_event_target.observed]
}

output "table_name" {
  description = "DynamoDB table for test changes."
  value       = aws_dynamodb_table.orders.name
}

output "pipe_names" {
  description = "Check the state of both pipes before sending test changes."
  value       = { for kind, pipe in aws_pipes_pipe.orders : kind => pipe.name }
}

output "observation_queue_url" {
  description = "SQS queue receiving events from the example event bus."
  value       = aws_sqs_queue.observed.url
}
