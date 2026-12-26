# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

terraform {
  required_version = ">= 1.7"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.75"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.8"
    }
  }
}

provider "aws" {
  region = var.aws_region

  default_tags {
    tags = var.tags
  }
}

data "archive_file" "handler" {
  type        = "zip"
  source_file = "${path.module}/index.mjs"
  output_path = "${path.module}/function.zip"
}

resource "aws_cloudwatch_log_group" "origin" {
  name              = "/aws/lambda/${var.name}"
  retention_in_days = 7
}

resource "aws_iam_role" "origin" {
  name = var.name
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
}

resource "aws_iam_role_policy" "logs" {
  name = "write-logs"
  role = aws_iam_role.origin.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.origin.arn}:log-stream:*"
    }]
  })
}

resource "aws_lambda_function" "origin" {
  function_name    = var.name
  role             = aws_iam_role.origin.arn
  runtime          = "nodejs24.x"
  handler          = "index.handler"
  filename         = data.archive_file.handler.output_path
  source_code_hash = data.archive_file.handler.output_base64sha256

  depends_on = [aws_iam_role_policy.logs]
}

resource "aws_lambda_function_url" "origin" {
  function_name      = aws_lambda_function.origin.function_name
  authorization_type = "AWS_IAM"
}

resource "aws_cloudfront_origin_access_control" "origin" {
  name                              = var.name
  origin_access_control_origin_type = "lambda"
  signing_behavior                  = "always"
  signing_protocol                  = "sigv4"
}

data "aws_cloudfront_cache_policy" "disabled" {
  name = "Managed-CachingDisabled"
}

resource "aws_cloudfront_distribution" "example" {
  enabled = true

  origin {
    origin_id                = var.name
    domain_name              = trimsuffix(trimprefix(aws_lambda_function_url.origin.function_url, "https://"), "/")
    origin_access_control_id = aws_cloudfront_origin_access_control.origin.id

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id       = var.name
    viewer_protocol_policy = "redirect-to-https"
    allowed_methods        = ["GET", "HEAD"]
    cached_methods         = ["GET", "HEAD"]
    cache_policy_id        = data.aws_cloudfront_cache_policy.disabled.id
  }

  restrictions {
    geo_restriction {
      restriction_type = "none"
    }
  }

  viewer_certificate {
    cloudfront_default_certificate = true
  }
}

resource "aws_lambda_permission" "url" {
  statement_id           = "CloudFrontInvokeFunctionUrl"
  function_name          = aws_lambda_function_url.origin.function_name
  action                 = "lambda:InvokeFunctionUrl"
  function_url_auth_type = aws_lambda_function_url.origin.authorization_type
  principal              = "cloudfront.amazonaws.com"
  source_arn             = aws_cloudfront_distribution.example.arn
}

resource "aws_lambda_permission" "invoke" {
  statement_id             = "CloudFrontInvokeViaUrl"
  function_name            = aws_lambda_function_url.origin.function_name
  action                   = "lambda:InvokeFunction"
  invoked_via_function_url = true
  principal                = "cloudfront.amazonaws.com"
  source_arn               = aws_cloudfront_distribution.example.arn
}

output "cloudfront_url" {
  description = "Public viewer endpoint."
  value       = "https://${aws_cloudfront_distribution.example.domain_name}/"
}

output "function_url" {
  description = "IAM-protected origin for the unsigned request test."
  value       = aws_lambda_function_url.origin.function_url
}
