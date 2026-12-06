terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

locals {
  pipe_arn = "arn:${data.aws_partition.current.partition}:pipes:${var.aws_region}:${data.aws_caller_identity.current.account_id}:pipe/${var.name}"
}

resource "aws_sqs_queue" "orders" {
  name                    = "${var.name}-orders"
  sqs_managed_sse_enabled = true
  tags                    = var.tags
}

resource "aws_cloudwatch_log_group" "orders" {
  name              = "/aws/pipes/${var.name}/orders"
  retention_in_days = 7
  tags              = var.tags
}

resource "aws_iam_role" "pipe" {
  name_prefix = "${var.name}-pipe-"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "pipes.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        ArnEquals    = { "aws:SourceArn" = local.pipe_arn }
        StringEquals = { "aws:SourceAccount" = data.aws_caller_identity.current.account_id }
      }
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "pipe" {
  name = "pipe-source-and-target"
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
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = "${aws_cloudwatch_log_group.orders.arn}:log-stream:*"
      }
    ]
  })
}

resource "aws_pipes_pipe" "orders" {
  name     = var.name
  role_arn = aws_iam_role.pipe.arn
  source   = aws_sqs_queue.orders.arn
  target   = aws_cloudwatch_log_group.orders.arn
  tags     = var.tags

  source_parameters {
    sqs_queue_parameters {
      batch_size = 1
    }

    filter_criteria {
      filter {
        pattern = jsonencode({
          body = { status = ["REJECTED", "RETURNED"] }
        })
      }
    }
  }

  target_parameters {
    # jsonencode escapes the angle brackets that Pipes uses for JSON paths.
    input_template = "\"Order ID <$.body.id> requires immediate attention. Order status <$.body.status>\""
  }

  depends_on = [aws_iam_role_policy.pipe]
}

output "queue_url" {
  description = "SQS queue URL for sending test orders."
  value       = aws_sqs_queue.orders.url
}

output "log_group_name" {
  description = "CloudWatch log group that receives transformed orders."
  value       = aws_cloudwatch_log_group.orders.name
}

output "pipe_name" {
  description = "EventBridge pipe name for checking its state."
  value       = aws_pipes_pipe.orders.name
}
