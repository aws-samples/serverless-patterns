terraform {
  required_version = ">= 1.0"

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

variable "prefix" {
  description = "Prefix for the resource names. Use a different value for each copy of the pattern."
  type        = string
  default     = "scheduler-lambda"

  validation {
    condition     = can(regex("^[a-zA-Z0-9_-]{1,40}$", var.prefix))
    error_message = "The prefix must have 1 to 40 letters, numbers, hyphens or underscores."
  }
}

data "aws_caller_identity" "current" {}

data "archive_file" "lambda" {
  type        = "zip"
  source_file = "${path.module}/src/index.mjs"
  output_path = "${path.module}/lambda.zip"
}

resource "aws_cloudwatch_log_group" "lambda" {
  name              = "/aws/lambda/${var.prefix}-function"
  retention_in_days = 365
}

data "aws_iam_policy_document" "lambda_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["lambda.amazonaws.com"]
    }
  }
}

resource "aws_iam_role" "lambda" {
  name               = "${var.prefix}-lambda-role"
  assume_role_policy = data.aws_iam_policy_document.lambda_assume_role.json
}

data "aws_iam_policy_document" "lambda_logs" {
  statement {
    actions   = ["logs:CreateLogStream", "logs:PutLogEvents"]
    resources = ["${aws_cloudwatch_log_group.lambda.arn}:*"]
  }
}

resource "aws_iam_role_policy" "lambda_logs" {
  name   = "write-logs"
  role   = aws_iam_role.lambda.id
  policy = data.aws_iam_policy_document.lambda_logs.json
}

resource "aws_lambda_function" "scheduled" {
  function_name    = "${var.prefix}-function"
  role             = aws_iam_role.lambda.arn
  runtime          = "nodejs24.x"
  handler          = "index.handler"
  filename         = data.archive_file.lambda.output_path
  source_code_hash = data.archive_file.lambda.output_base64sha256

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.lambda.name
  }
}

resource "aws_scheduler_schedule_group" "lambda" {
  name = "${var.prefix}-group"
}

data "aws_iam_policy_document" "scheduler_assume_role" {
  statement {
    actions = ["sts:AssumeRole"]

    principals {
      type        = "Service"
      identifiers = ["scheduler.amazonaws.com"]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceAccount"
      values   = [data.aws_caller_identity.current.account_id]
    }

    condition {
      test     = "StringEquals"
      variable = "aws:SourceArn"
      values   = [aws_scheduler_schedule_group.lambda.arn]
    }
  }
}

resource "aws_iam_role" "scheduler" {
  name               = "${var.prefix}-scheduler-role"
  assume_role_policy = data.aws_iam_policy_document.scheduler_assume_role.json
}

data "aws_iam_policy_document" "scheduler_invoke" {
  statement {
    actions   = ["lambda:InvokeFunction"]
    resources = [aws_lambda_function.scheduled.arn]
  }
}

resource "aws_iam_role_policy" "scheduler_invoke" {
  name   = "invoke-lambda"
  role   = aws_iam_role.scheduler.id
  policy = data.aws_iam_policy_document.scheduler_invoke.json
}

resource "aws_scheduler_schedule" "lambda" {
  name                = "${var.prefix}-schedule"
  group_name          = aws_scheduler_schedule_group.lambda.name
  schedule_expression = "rate(5 minutes)"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.scheduled.arn
    role_arn = aws_iam_role.scheduler.arn
  }

  depends_on = [
    aws_iam_role_policy.lambda_logs,
    aws_iam_role_policy.scheduler_invoke,
  ]
}

output "function_name" {
  description = "Name of the Lambda function that the schedule invokes"
  value       = aws_lambda_function.scheduled.function_name
}

output "log_group_name" {
  description = "Name of the log group that holds the function logs"
  value       = aws_cloudwatch_log_group.lambda.name
}

output "schedule_group_name" {
  description = "Name of the schedule group"
  value       = aws_scheduler_schedule_group.lambda.name
}

output "schedule_name" {
  description = "Name of the schedule"
  value       = aws_scheduler_schedule.lambda.name
}
