# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

resource "aws_scheduler_schedule_group" "batch" {
  name = var.name
}

resource "aws_iam_role" "scheduler" {
  name = "${var.name}-scheduler"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "scheduler.amazonaws.com" }
      Action    = "sts:AssumeRole"
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = data.aws_caller_identity.current.account_id
          "aws:SourceArn"     = aws_scheduler_schedule_group.batch.arn
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "start" {
  name = "start-workflow"
  role = aws_iam_role.scheduler.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_function.workflow.qualified_arn
    }]
  })
}

resource "aws_scheduler_schedule" "batch" {
  name                = var.name
  group_name          = aws_scheduler_schedule_group.batch.name
  schedule_expression = "cron(0/5 * * * ? *)"
  state               = "ENABLED"

  flexible_time_window {
    mode = "OFF"
  }

  target {
    arn      = aws_lambda_function.workflow.qualified_arn
    role_arn = aws_iam_role.scheduler.arn
    input    = <<-JSON
      {"scheduledAt":"<aws.scheduler.scheduled-time>","amounts":[12,8,5]}
    JSON
  }

  depends_on = [aws_iam_role_policy.start]
}
