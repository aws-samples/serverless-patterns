# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }

  mock_resource "aws_sqs_queue" {
    defaults = {
      arn = "arn:aws:sqs:::fixture"
      url = "https://sqs.example.com/fixture"
    }
  }

  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam:::role/workflow-fixture" }
  }
}

run "send_selected_message_without_callback" {
  assert {
    condition = (
      aws_sfn_state_machine.send.type == "STANDARD" &&
      jsondecode(aws_sfn_state_machine.send.definition).StartAt == "Send message" &&
      jsondecode(aws_sfn_state_machine.send.definition).States["Send message"].Type == "Task" &&
      jsondecode(aws_sfn_state_machine.send.definition).States["Send message"].Resource == "arn:${data.aws_partition.current.partition}:states:::sqs:sendMessage" &&
      jsondecode(aws_sfn_state_machine.send.definition).States["Send message"].Parameters == {
        QueueUrl        = aws_sqs_queue.messages.url
        "MessageBody.$" = "$.message"
      } &&
      jsondecode(aws_sfn_state_machine.send.definition).States["Send message"].End
    )
    error_message = "The Standard workflow must send only $.message to the example queue and finish without a callback."
  }

  assert {
    condition = (
      aws_sfn_state_machine.send.role_arn == aws_iam_role.workflow.arn &&
      aws_iam_role_policy.send.role == aws_iam_role.workflow.name &&
      jsondecode(aws_iam_role_policy.send.policy).Statement == [{
        Effect   = "Allow"
        Action   = "sqs:SendMessage"
        Resource = aws_sqs_queue.messages.arn
      }]
    )
    error_message = "The workflow role must allow only sqs:SendMessage on the example queue."
  }

  assert {
    condition = (
      one(jsondecode(aws_iam_role.workflow.assume_role_policy).Statement).Principal.Service == "states.amazonaws.com" &&
      one(jsondecode(aws_iam_role.workflow.assume_role_policy).Statement).Condition.StringEquals["aws:SourceAccount"] == data.aws_caller_identity.current.account_id &&
      one(jsondecode(aws_iam_role.workflow.assume_role_policy).Statement).Condition.ArnLike["aws:SourceArn"] == "arn:${data.aws_partition.current.partition}:states:${data.aws_region.current.region}:${data.aws_caller_identity.current.account_id}:stateMachine:*"
    )
    error_message = "Only Step Functions state machines in the current account and Region should assume the role."
  }
}
