# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

terraform {
  required_version = ">= 1.7"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.0"
    }
  }
}

provider "aws" {
  default_tags {
    tags = var.tags
  }
}

data "aws_partition" "current" {}
data "aws_region" "current" {}

resource "aws_dynamodb_table" "connections" {
  name         = "${var.name_prefix}-connections"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "connectionid"

  attribute {
    name = "connectionid"
    type = "S"
  }

  ttl {
    attribute_name = "ttl"
    enabled        = true
  }
}

resource "aws_apigatewayv2_api" "websocket" {
  name                       = var.name_prefix
  protocol_type              = "WEBSOCKET"
  route_selection_expression = "$request.body.action"
}

resource "aws_iam_role" "integration" {
  name = "${var.name_prefix}-integration"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "apigateway.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "connections" {
  name = "write-connections"
  role = aws_iam_role.integration.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["dynamodb:PutItem", "dynamodb:DeleteItem"]
      Resource = aws_dynamodb_table.connections.arn
    }]
  })
}

locals {
  lifecycle_routes = {
    "$connect" = {
      action   = "PutItem"
      template = <<-VTL
        #set($expiry = ($context.requestTimeEpoch / 1000) + 86400)
        {
          "TableName": "${aws_dynamodb_table.connections.name}",
          "Item": {
            "connectionid": {"S": "$context.connectionId"},
            "ttl": {"N": "$expiry"}
          }
        }
      VTL
    }
    "$disconnect" = {
      action   = "DeleteItem"
      template = <<-VTL
        {
          "TableName": "${aws_dynamodb_table.connections.name}",
          "Key": {
            "connectionid": {"S": "$context.connectionId"}
          }
        }
      VTL
    }
  }
}

resource "aws_apigatewayv2_integration" "lifecycle" {
  for_each = local.lifecycle_routes

  api_id                        = aws_apigatewayv2_api.websocket.id
  integration_type              = "AWS"
  integration_method            = "POST"
  integration_uri               = "arn:${data.aws_partition.current.partition}:apigateway:${data.aws_region.current.region}:dynamodb:action/${each.value.action}"
  credentials_arn               = aws_iam_role.integration.arn
  template_selection_expression = "\\$default"
  passthrough_behavior          = "NEVER"

  request_templates = {
    "$default" = each.value.template
  }

  depends_on = [aws_iam_role_policy.connections]
}

resource "aws_apigatewayv2_route" "lifecycle" {
  for_each = local.lifecycle_routes

  api_id                              = aws_apigatewayv2_api.websocket.id
  route_key                           = each.key
  authorization_type                  = "NONE"
  route_response_selection_expression = "$default"
  target                              = "integrations/${aws_apigatewayv2_integration.lifecycle[each.key].id}"
}

resource "aws_apigatewayv2_integration_response" "success" {
  for_each = local.lifecycle_routes

  api_id                   = aws_apigatewayv2_api.websocket.id
  integration_id           = aws_apigatewayv2_integration.lifecycle[each.key].id
  integration_response_key = "/200/"
}

resource "aws_apigatewayv2_route_response" "lifecycle" {
  for_each = local.lifecycle_routes

  api_id             = aws_apigatewayv2_api.websocket.id
  route_id           = aws_apigatewayv2_route.lifecycle[each.key].id
  route_response_key = "$default"
}

resource "aws_apigatewayv2_deployment" "example" {
  api_id = aws_apigatewayv2_api.websocket.id

  # Redeploy when a route, mapping, or response changes.
  triggers = {
    redeployment = sha1(jsonencode([
      aws_apigatewayv2_integration.lifecycle,
      aws_apigatewayv2_route.lifecycle,
      aws_apigatewayv2_integration_response.success,
      aws_apigatewayv2_route_response.lifecycle,
    ]))
  }

  lifecycle {
    create_before_destroy = true
  }
}

resource "aws_apigatewayv2_stage" "example" {
  api_id        = aws_apigatewayv2_api.websocket.id
  name          = "api"
  deployment_id = aws_apigatewayv2_deployment.example.id
}

output "websocket_url" {
  description = "WebSocket endpoint URL for lifecycle testing."
  value       = "${aws_apigatewayv2_api.websocket.api_endpoint}/${aws_apigatewayv2_stage.example.name}"
}

output "table_name" {
  description = "DynamoDB connection table name."
  value       = aws_dynamodb_table.connections.name
}
