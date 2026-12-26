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

resource "aws_sqs_queue" "messages" {
  name                    = var.name
  sqs_managed_sse_enabled = true
}

resource "aws_iam_role" "workflow" {
  name = "${var.name}-workflow"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "states.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        ArnLike = {
          "aws:SourceArn" = "arn:${data.aws_partition.current.partition}:states:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:stateMachine:*"
        }
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
}

resource "aws_iam_role_policy" "send" {
  name = "send-message"
  role = aws_iam_role.workflow.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "sqs:SendMessage"
      Resource = aws_sqs_queue.messages.arn
    }]
  })
}

resource "aws_sfn_state_machine" "send" {
  name     = var.name
  type     = "STANDARD"
  role_arn = aws_iam_role.workflow.arn
  definition = jsonencode({
    StartAt = "Send message"
    States = {
      "Send message" = {
        Type     = "Task"
        Resource = "arn:${data.aws_partition.current.partition}:states:::sqs:sendMessage"
        Parameters = {
          QueueUrl        = aws_sqs_queue.messages.url
          "MessageBody.$" = "$.message"
        }
        End = true
      }
    }
  })

  depends_on = [aws_iam_role_policy.send]
}

output "state_machine_arn" {
  description = "State machine ARN for starting an execution."
  value       = aws_sfn_state_machine.send.arn
}

output "queue_url" {
  description = "Queue URL for receiving the message."
  value       = aws_sqs_queue.messages.url
}
