# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

mock_provider "aws" {
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam:::role/pipes-fixture" }
  }

  mock_resource "aws_dynamodb_table" {
    defaults = { stream_arn = "arn:aws:dynamodb:::table/orders/stream/fixture" }
  }

  mock_resource "aws_cloudwatch_event_bus" {
    defaults = { arn = "arn:aws:events:::event-bus/orders" }
  }

  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:::fixture" }
  }
}

run "route_insert_and_modify_separately" {
  assert {
    condition = (
      toset(keys(aws_pipes_pipe.orders)) == toset(["created", "updated"]) &&
      toset(jsondecode(one(one(one(aws_pipes_pipe.orders["created"].source_parameters).filter_criteria).filter).pattern).eventName) == toset(["INSERT"]) &&
      toset(jsondecode(one(one(one(aws_pipes_pipe.orders["updated"].source_parameters).filter_criteria).filter).pattern).eventName) == toset(["MODIFY"]) &&
      one(one(aws_pipes_pipe.orders["created"].target_parameters).eventbridge_event_bus_parameters).detail_type == "OrderCreated" &&
      one(one(aws_pipes_pipe.orders["updated"].target_parameters).eventbridge_event_bus_parameters).detail_type == "OrderUpdated"
    )
    error_message = "The insert and modify filters must emit separate event types on the bus."
  }

  assert {
    condition = alltrue([
      for pipe in aws_pipes_pipe.orders :
      pipe.source == aws_dynamodb_table.orders.stream_arn && pipe.target == aws_cloudwatch_event_bus.orders.arn &&
      pipe.role_arn == aws_iam_role.pipes.arn &&
      one(one(pipe.source_parameters).dynamodb_stream_parameters).starting_position == "TRIM_HORIZON" &&
      one(one(pipe.source_parameters).dynamodb_stream_parameters).batch_size == 1 &&
      one(one(one(pipe.source_parameters).dynamodb_stream_parameters).dead_letter_config).arn == aws_sqs_queue.pipe_dlq.arn
    ])
    error_message = "Both pipes must use the same stream, bus, role, dead-letter queue, and stream configuration."
  }

  assert {
    condition = (
      toset(jsondecode(aws_iam_role.pipes.assume_role_policy).Statement[0].Condition.ArnEquals["aws:SourceArn"]) == toset([
        for pipe in aws_pipes_pipe.orders :
        "arn:${data.aws_partition.current.partition}:pipes:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:pipe/${pipe.name}"
      ]) &&
      jsondecode(aws_iam_role.pipes.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == data.aws_caller_identity.current.account_id
    )
    error_message = "The role trust policy must be scoped to both pipes in the current account."
  }
}
