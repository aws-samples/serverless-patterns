# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

mock_provider "aws" {
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam:::role/example" }
  }

  mock_resource "aws_cloudwatch_log_group" {
    defaults = { arn = "arn:aws:logs:::log-group:example" }
  }

  mock_resource "aws_lambda_function_url" {
    defaults = { function_url = "https://example.lambda-url.us-east-1.on.aws/" }
  }

  mock_resource "aws_cloudfront_distribution" {
    defaults = { arn = "arn:aws:cloudfront:::distribution/EXAMPLE" }
  }
}

variables {
  aws_region = "us-east-1"
  name       = "url-oac-test"
}

run "signed_origin" {
  assert {
    condition = (
      aws_lambda_function_url.origin.authorization_type == "AWS_IAM" &&
      aws_lambda_function_url.origin.function_name == aws_lambda_function.origin.function_name &&
      one(aws_cloudfront_distribution.example.origin).domain_name == "example.lambda-url.us-east-1.on.aws" &&
      one(aws_cloudfront_distribution.example.origin).origin_access_control_id == aws_cloudfront_origin_access_control.origin.id &&
      one(one(aws_cloudfront_distribution.example.origin).custom_origin_config).origin_protocol_policy == "https-only" &&
      aws_cloudfront_origin_access_control.origin.origin_access_control_origin_type == "lambda" &&
      aws_cloudfront_origin_access_control.origin.signing_behavior == "always" &&
      aws_cloudfront_origin_access_control.origin.signing_protocol == "sigv4"
    )
    error_message = "CloudFront must sign HTTPS requests to the IAM-protected function URL."
  }

  assert {
    condition = (
      aws_cloudfront_distribution.example.default_cache_behavior[0].target_origin_id == one(aws_cloudfront_distribution.example.origin).origin_id &&
      aws_cloudfront_distribution.example.default_cache_behavior[0].cache_policy_id == data.aws_cloudfront_cache_policy.disabled.id &&
      data.aws_cloudfront_cache_policy.disabled.name == "Managed-CachingDisabled" &&
      aws_cloudfront_distribution.example.default_cache_behavior[0].viewer_protocol_policy == "redirect-to-https"
    )
    error_message = "HTTPS viewer requests must reach the origin without being cached."
  }

  assert {
    condition = (
      aws_lambda_permission.url.action == "lambda:InvokeFunctionUrl" &&
      aws_lambda_permission.url.function_url_auth_type == "AWS_IAM" &&
      aws_lambda_permission.invoke.action == "lambda:InvokeFunction" &&
      aws_lambda_permission.invoke.invoked_via_function_url &&
      alltrue([for grant in [aws_lambda_permission.url, aws_lambda_permission.invoke] :
        grant.principal == "cloudfront.amazonaws.com" &&
        grant.source_arn == aws_cloudfront_distribution.example.arn &&
        grant.function_name == aws_lambda_function.origin.function_name
      ])
    )
    error_message = "Scope both permissions to this distribution and restrict InvokeFunction to URL requests."
  }
}

run "reject_blank_region" {
  command = plan
  variables {
    aws_region = " "
  }
  expect_failures = [var.aws_region]
}
