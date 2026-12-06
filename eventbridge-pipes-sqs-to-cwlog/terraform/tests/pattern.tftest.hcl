mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }

  mock_data "aws_caller_identity" {
    defaults = { account_id = "000000000000" }
  }

  mock_resource "aws_sqs_queue" {
    defaults = { arn = "arn:aws:sqs:ap-southeast-1:000000000000:orders-test-orders" }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:ap-southeast-1:000000000000:log-group:/aws/pipes/orders-test/orders" }
  }

  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/orders-test-pipe" }
  }
}

variables {
  aws_region = "ap-southeast-1"
  name       = "orders-test"
}

run "keeps_filter_and_message_placeholders" {
  command = plan

  assert {
    condition = (
      one(one(aws_pipes_pipe.orders.source_parameters).sqs_queue_parameters).batch_size == 1 &&
      toset(jsondecode(one(one(one(aws_pipes_pipe.orders.source_parameters).filter_criteria).filter).pattern).body.status) == toset(["REJECTED", "RETURNED"])
    )
    error_message = "The pipe must read one message per batch and match only rejected and returned orders."
  }

  assert {
    condition     = one(aws_pipes_pipe.orders.target_parameters).input_template == "\"Order ID <$.body.id> requires immediate attention. Order status <$.body.status>\""
    error_message = "The input template must pass literal JSON path placeholders to EventBridge Pipes."
  }
}

run "limits_execution_role_to_the_pipe_and_its_resources" {
  assert {
    condition = (
      jsondecode(aws_iam_role.pipe.assume_role_policy).Statement[0].Principal.Service == "pipes.amazonaws.com" &&
      jsondecode(aws_iam_role.pipe.assume_role_policy).Statement[0].Condition.ArnEquals["aws:SourceArn"] == "arn:aws:pipes:ap-southeast-1:000000000000:pipe/orders-test" &&
      jsondecode(aws_iam_role.pipe.assume_role_policy).Statement[0].Condition.StringEquals["aws:SourceAccount"] == data.aws_caller_identity.current.account_id
    )
    error_message = "Only this EventBridge pipe can assume the role."
  }

  assert {
    condition = (
      aws_pipes_pipe.orders.source == aws_sqs_queue.orders.arn &&
      aws_pipes_pipe.orders.target == aws_cloudwatch_log_group.orders.arn &&
      jsondecode(aws_iam_role_policy.pipe.policy).Statement[0].Resource == aws_sqs_queue.orders.arn &&
      jsondecode(aws_iam_role_policy.pipe.policy).Statement[1].Resource == "${aws_cloudwatch_log_group.orders.arn}:log-stream:*"
    )
    error_message = "The role must be scoped to the pipe's source queue and target log streams."
  }
}
