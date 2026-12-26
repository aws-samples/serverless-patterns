data "aws_caller_identity" "current" {}
data "aws_partition" "current" {}

resource "random_string" "suffix" {
  length  = 6
  special = false
  upper   = false
}

locals {
  name = "agentcore-gateway-lambda-${random_string.suffix.result}"
}

data "archive_file" "tools" {
  type        = "zip"
  source_file = "${path.module}/src/index.js"
  output_path = "${path.module}/build/tools.zip"
}

resource "aws_cloudwatch_log_group" "tools" {
  name              = "/aws/lambda/${local.name}"
  retention_in_days = 7
}

resource "aws_iam_role" "tools" {
  name        = "${local.name}-function"
  description = "Execution role for the Lambda tool function"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "lambda.amazonaws.com" }
    }]
  })
}

resource "aws_iam_role_policy" "tools" {
  name = "write-logs"
  role = aws_iam_role.tools.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = "${aws_cloudwatch_log_group.tools.arn}:*"
    }]
  })
}

resource "aws_lambda_function" "tools" {
  function_name    = local.name
  description      = "AgentCore Gateway Lambda tool target"
  role             = aws_iam_role.tools.arn
  runtime          = "nodejs24.x"
  handler          = "index.handler"
  filename         = data.archive_file.tools.output_path
  source_code_hash = data.archive_file.tools.output_base64sha256
  memory_size      = 256
  timeout          = 30

  logging_config {
    log_format = "Text"
    log_group  = aws_cloudwatch_log_group.tools.name
  }

  depends_on = [aws_iam_role_policy.tools]
}

resource "aws_iam_role" "gateway" {
  name        = "${local.name}-gateway"
  description = "Role for AgentCore Gateway to invoke Lambda tools"

  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Action    = "sts:AssumeRole"
      Principal = { Service = "bedrock-agentcore.amazonaws.com" }
      Condition = {
        StringEquals = {
          "aws:SourceAccount" = data.aws_caller_identity.current.account_id
        }
        ArnLike = {
          "aws:SourceArn" = "arn:${data.aws_partition.current.partition}:bedrock-agentcore:${var.aws_region}:${data.aws_caller_identity.current.account_id}:gateway/${local.name}-*"
        }
      }
    }]
  })
}

resource "aws_iam_role_policy" "gateway" {
  name = "invoke-tools"
  role = aws_iam_role.gateway.id

  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = "lambda:InvokeFunction"
      Resource = aws_lambda_function.tools.arn
    }]
  })
}

resource "aws_bedrockagentcore_gateway" "tools" {
  name            = local.name
  description     = "MCP Gateway exposing Lambda tools"
  role_arn        = aws_iam_role.gateway.arn
  protocol_type   = "MCP"
  authorizer_type = "AWS_IAM"
}

resource "aws_bedrockagentcore_gateway_target" "city_tools" {
  name               = "city-tools"
  description        = "Weather and time tools backed by Lambda"
  gateway_identifier = aws_bedrockagentcore_gateway.tools.gateway_id

  credential_provider_configuration {
    gateway_iam_role {}
  }

  target_configuration {
    mcp {
      lambda {
        lambda_arn = aws_lambda_function.tools.arn

        tool_schema {
          inline_payload {
            name        = "get_weather"
            description = "Get current weather for a city"

            input_schema {
              type = "object"

              property {
                name        = "city"
                type        = "string"
                description = "City name (e.g. Tokyo, London)"
                required    = true
              }
            }
          }

          inline_payload {
            name        = "get_time"
            description = "Get current UTC time for a city"

            input_schema {
              type = "object"

              property {
                name        = "city"
                type        = "string"
                description = "City name"
                required    = true
              }
            }
          }
        }
      }
    }
  }

  depends_on = [aws_iam_role_policy.gateway]
}
