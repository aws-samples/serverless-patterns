# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

mock_provider "aws" {
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam:::role/pipes-fixture" }
  }

  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:::fixture" }
  }

  mock_resource "aws_sfn_state_machine" {
    defaults = { arn = "arn:aws:states:::stateMachine:lookup" }
  }

  mock_resource "aws_lambda_function" {
    defaults = { arn = "arn:aws:lambda:::function:target" }
  }
}

run "lookup_before_invoking_target" {
  assert {
    condition = (
      aws_pipes_pipe.orders.source == aws_sqs_queue.orders.arn &&
      aws_pipes_pipe.orders.enrichment == aws_sfn_state_machine.enrichment.arn &&
      aws_pipes_pipe.orders.target == aws_lambda_function.target.arn &&
      aws_sfn_state_machine.enrichment.type == "EXPRESS" &&
      one(one(aws_pipes_pipe.orders.source_parameters).sqs_queue_parameters).batch_size == 1 &&
      one(one(aws_pipes_pipe.orders.target_parameters).lambda_function_parameters).invocation_type == "REQUEST_RESPONSE"
    )
    error_message = "The pipe must look up each single-message batch in the Express workflow before invoking Lambda."
  }

  assert {
    condition = (
      jsondecode(aws_sfn_state_machine.enrichment.definition).States["Look up order"].Parameters.TableName == aws_dynamodb_table.orders.name &&
      jsondecode(aws_sfn_state_machine.enrichment.definition).States["Order found?"].Default == "Skip target" &&
      length(jsondecode(aws_sfn_state_machine.enrichment.definition).States["Skip target"].Result) == 0 &&
      jsondecode(aws_sfn_state_machine.enrichment.definition).States["Return batch"].Parameters["events.$"] == "States.Array($)" &&
      jsondecode(aws_sfn_state_machine.enrichment.definition).States["Return batch"].OutputPath == "$.events" &&
      aws_sqs_queue.orders.visibility_timeout_seconds >= 6 * (
        jsondecode(aws_sfn_state_machine.enrichment.definition).TimeoutSeconds + aws_lambda_function.target.timeout
      ) &&
      jsondecode(aws_sqs_queue.orders.redrive_policy).deadLetterTargetArn == aws_sqs_queue.dlq.arn &&
      tonumber(jsondecode(aws_sqs_queue.orders.redrive_policy).maxReceiveCount) >= 5
    )
    error_message = "The workflow must use the example table, suppress unmatched orders, and have sufficient queue visibility and retry settings."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role.enrichment.assume_role_policy).Statement[0].Condition.ArnLike["aws:SourceArn"] == "arn:${data.aws_partition.current.partition}:states:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:stateMachine:*" &&
      jsondecode(aws_iam_role.enrichment.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == data.aws_caller_identity.current.account_id &&
      length(jsondecode(aws_iam_role_policy.enrichment.policy).Statement) == 1 &&
      jsondecode(aws_iam_role_policy.enrichment.policy).Statement[0].Action == "dynamodb:GetItem" &&
      jsondecode(aws_iam_role_policy.enrichment.policy).Statement[0].Resource == aws_dynamodb_table.orders.arn
    )
    error_message = "Step Functions trust must be scoped to the current account and Region, with read access to only the example table."
  }
}
