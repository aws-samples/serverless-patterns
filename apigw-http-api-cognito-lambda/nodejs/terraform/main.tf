# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

terraform {
  required_version = ">= 1.7"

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

provider "aws" {
  default_tags {
    tags = var.tags
  }
}

locals {
  handlers = {
    protected   = "index.protectedHandler"
    unprotected = "index.unprotectedHandler"
  }
}

resource "aws_cognito_user_pool" "example" {
  name = var.name_prefix

  admin_create_user_config {
    allow_admin_create_user_only = true
  }
}

resource "aws_cognito_user_pool_client" "example" {
  name                          = var.name_prefix
  user_pool_id                  = aws_cognito_user_pool.example.id
  generate_secret               = false
  explicit_auth_flows           = ["ALLOW_USER_PASSWORD_AUTH"]
  prevent_user_existence_errors = "ENABLED"
  access_token_validity         = 15

  token_validity_units {
    access_token = "minutes"
  }
}

data "archive_file" "handlers" {
  type        = "zip"
  source_dir  = "${path.module}/src"
  output_path = "${path.module}/handlers.zip"
}

resource "aws_cloudwatch_log_group" "handlers" {
  for_each = local.handlers

  name              = "/aws/lambda/${var.name_prefix}-${each.key}"
  retention_in_days = 7
}

resource "aws_iam_role" "handlers" {
  for_each = local.handlers

  name = "${var.name_prefix}-${each.key}"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "logs" {
  for_each = local.handlers

  name = "write-function-logs"
  role = aws_iam_role.handlers[each.key].id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.handlers[each.key].arn}:log-stream:*"
    }]
  })
}

resource "aws_lambda_function" "handlers" {
  for_each = local.handlers

  function_name    = "${var.name_prefix}-${each.key}"
  role             = aws_iam_role.handlers[each.key].arn
  handler          = each.value
  runtime          = "nodejs24.x"
  filename         = data.archive_file.handlers.output_path
  source_code_hash = data.archive_file.handlers.output_base64sha256

  depends_on = [aws_iam_role_policy.logs]
}

resource "aws_apigatewayv2_api" "example" {
  name          = var.name_prefix
  protocol_type = "HTTP"
}

resource "aws_apigatewayv2_stage" "default" {
  api_id      = aws_apigatewayv2_api.example.id
  name        = "$default"
  auto_deploy = true
}

resource "aws_apigatewayv2_authorizer" "cognito" {
  api_id           = aws_apigatewayv2_api.example.id
  name             = "cognito"
  authorizer_type  = "JWT"
  identity_sources = ["$request.header.Authorization"]

  jwt_configuration {
    issuer   = "https://${aws_cognito_user_pool.example.endpoint}"
    audience = [aws_cognito_user_pool_client.example.id]
  }
}

resource "aws_apigatewayv2_integration" "handlers" {
  for_each = local.handlers

  api_id                 = aws_apigatewayv2_api.example.id
  integration_type       = "AWS_PROXY"
  integration_method     = "POST"
  integration_uri        = aws_lambda_function.handlers[each.key].invoke_arn
  payload_format_version = "2.0"
}

resource "aws_apigatewayv2_route" "protected" {
  api_id               = aws_apigatewayv2_api.example.id
  route_key            = "GET /protected"
  target               = "integrations/${aws_apigatewayv2_integration.handlers["protected"].id}"
  authorization_type   = "JWT"
  authorizer_id        = aws_apigatewayv2_authorizer.cognito.id
  authorization_scopes = ["aws.cognito.signin.user.admin"]
}

resource "aws_apigatewayv2_route" "unprotected" {
  api_id             = aws_apigatewayv2_api.example.id
  route_key          = "GET /unprotected"
  target             = "integrations/${aws_apigatewayv2_integration.handlers["unprotected"].id}"
  authorization_type = "NONE"
}

resource "aws_lambda_permission" "apigateway" {
  for_each = local.handlers

  statement_id  = "AllowHttpApi"
  action        = "lambda:InvokeFunction"
  function_name = aws_lambda_function.handlers[each.key].function_name
  principal     = "apigateway.amazonaws.com"
  source_arn    = "${aws_apigatewayv2_stage.default.execution_arn}/GET/${each.key}"
}

output "api_url" {
  description = "Base URL of the HTTP API."
  value       = aws_apigatewayv2_api.example.api_endpoint
}

output "user_pool_id" {
  description = "Amazon Cognito user pool ID."
  value       = aws_cognito_user_pool.example.id
}

output "client_id" {
  description = "App client ID expected by the JWT authorizer."
  value       = aws_cognito_user_pool_client.example.id
}
