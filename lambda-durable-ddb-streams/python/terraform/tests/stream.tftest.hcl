# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }

  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam:::role/example" }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:::log-group:processor" }
  }
}

override_resource {
  target = aws_dynamodb_table.source
  values = { stream_arn = "arn:aws:dynamodb:::table/source/stream/example" }
}

override_resource {
  target = aws_lambda_function.processor
  values = { qualified_arn = "arn:aws:lambda:::function:processor:1" }
}

variables {
  aws_region = "us-east-1"
  name       = "stream-example"
}

run "process_changes" {
  assert {
    condition = (
      aws_dynamodb_table.source.stream_enabled &&
      aws_dynamodb_table.source.stream_view_type == "NEW_AND_OLD_IMAGES" &&
      aws_lambda_event_source_mapping.changes.event_source_arn == aws_dynamodb_table.source.stream_arn &&
      aws_lambda_event_source_mapping.changes.function_name == aws_lambda_function.processor.qualified_arn &&
      aws_lambda_function.processor.publish &&
      one(aws_lambda_function.processor.durable_config).execution_timeout == 900
    )
    error_message = "The source stream must invoke the published durable processor."
  }

  assert {
    condition = (
      aws_lambda_event_source_mapping.changes.starting_position == "TRIM_HORIZON" &&
      aws_lambda_event_source_mapping.changes.batch_size == 5 &&
      aws_lambda_event_source_mapping.changes.maximum_retry_attempts == 3 &&
      one(aws_lambda_event_source_mapping.changes.function_response_types) == "ReportBatchItemFailures"
    )
    error_message = "Read from the oldest available record with bounded retries and partial batch reporting."
  }

  assert {
    condition = (
      one(aws_lambda_function.processor.environment).variables.PROCESSED_TABLE == aws_dynamodb_table.destination["processed"].name &&
      one(aws_lambda_function.processor.environment).variables.NOTIFICATIONS_TABLE == aws_dynamodb_table.destination["notifications"].name &&
      aws_dynamodb_table.destination["notifications"].hash_key == "notification_id" &&
      jsondecode(aws_iam_role_policy.processor.policy).Statement[0].Resource == aws_dynamodb_table.source.stream_arn &&
      toset(jsondecode(aws_iam_role_policy.processor.policy).Statement[1].Resource) == toset([for t in aws_dynamodb_table.destination : t.arn]) &&
      jsondecode(aws_iam_role_policy.processor.policy).Statement[1].Action == "dynamodb:PutItem" &&
      jsondecode(aws_iam_role_policy.processor.policy).Statement[2].Resource == "${local.function_arn}:*/durable-execution/*"
    )
    error_message = "Read only the source stream, write only the two destination tables and checkpoint only this function."
  }
}

run "reject_empty_region" {
  command = plan
  variables {
    aws_region = " "
  }
  expect_failures = [var.aws_region]
}
