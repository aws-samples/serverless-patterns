# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

mock_provider "aws" {
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam:::role/example" }
  }

  mock_resource "aws_lambdaweb_function" {
    defaults = { arn = "arn:aws:lambda:::web-function/example" }
  }

  mock_resource "aws_s3_object" {
    defaults = { version_id = "fixture-version" }
  }
}

variables {
  aws_region         = "ap-northeast-1"
  name               = "webhooks-fixture"
  signing_secret_arn = format("arn:aws:secretsmanager:ap-northeast-1:%012d:secret:webhooks-AbCdEf", 0)
}

run "public_endpoint_with_scoped_ingestion" {
  assert {
    condition = (
      aws_lambdaweb_function_endpoint.app.auth_type == "ApplicationManaged" &&
      one(aws_lambdaweb_function_revision.app.service_config).environment_variables == tomap({
        TABLE_NAME         = aws_dynamodb_table.events.name
        SIGNING_SECRET_ARN = var.signing_secret_arn
      }) &&
      one(one(one(aws_lambdaweb_function_revision.app.build_config).code_config).s3_object).version_id == aws_s3_object.package.version_id
    )
    error_message = "The webhook endpoint must pin its code version and pass the table name and signing secret reference."
  }

  assert {
    condition = (
      jsondecode(aws_iam_role_policy.app.policy).Statement[0].Action == "dynamodb:PutItem" &&
      jsondecode(aws_iam_role_policy.app.policy).Statement[0].Resource == aws_dynamodb_table.events.arn &&
      jsondecode(aws_iam_role_policy.app.policy).Statement[1].Action == "secretsmanager:GetSecretValue" &&
      jsondecode(aws_iam_role_policy.app.policy).Statement[1].Resource == var.signing_secret_arn &&
      one(aws_dynamodb_table.events.ttl).enabled &&
      one(aws_dynamodb_table.events.ttl).attribute_name == "ttl"
    )
    error_message = "The function must write only to the events table, read only the specified secret, and expire stored events."
  }

  assert {
    condition = [
      for statement in jsondecode(aws_s3_bucket_policy.code.policy).Statement : statement
      if statement.Effect == "Deny"
      ] == [{
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.code.arn, "${aws_s3_bucket.code.arn}/*"]
        Condition = {
          Bool = {
            "aws:SecureTransport"       = "false"
            "aws:PrincipalIsAWSService" = "false"
          }
        }
    }]
    error_message = "The code bucket and its objects must require HTTPS for non-service principals."
  }
}

run "rejects_empty_region" {
  command = plan

  variables {
    aws_region = ""
  }

  expect_failures = [var.aws_region]
}
