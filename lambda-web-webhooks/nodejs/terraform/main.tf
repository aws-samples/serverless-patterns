# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

terraform {
  required_version = ">= 1.10"

  required_providers {
    aws = {
      source  = "hashicorp/aws"
      version = "~> 6.72"
    }
    archive = {
      source  = "hashicorp/archive"
      version = "~> 2.8"
    }
  }
}

provider "aws" {
  region = var.aws_region
}

data "archive_file" "app" {
  type        = "zip"
  source_dir  = "${path.module}/src"
  output_path = "${path.module}/build/app.zip"

  lifecycle {
    precondition {
      condition     = fileexists("${path.module}/src/node_modules/.package-lock.json")
      error_message = "Install the app dependencies with npm ci --prefix src --omit=dev before running Terraform."
    }
  }
}

resource "aws_dynamodb_table" "events" {
  name         = "${var.name}-events"
  billing_mode = "PAY_PER_REQUEST"
  hash_key     = "eventId"
  tags         = var.tags

  attribute {
    name = "eventId"
    type = "S"
  }

  ttl {
    attribute_name = "ttl"
    enabled        = true
  }

  server_side_encryption {
    enabled = true
  }
}

resource "aws_s3_bucket" "code" {
  bucket_prefix = "${var.name}-code-"
  force_destroy = true
  tags          = var.tags
}

resource "aws_s3_bucket_public_access_block" "code" {
  bucket                  = aws_s3_bucket.code.id
  block_public_acls       = true
  block_public_policy     = true
  ignore_public_acls      = true
  restrict_public_buckets = true
}

resource "aws_s3_bucket_versioning" "code" {
  bucket = aws_s3_bucket.code.id

  versioning_configuration {
    status = "Enabled"
  }
}

resource "aws_s3_object" "package" {
  bucket      = aws_s3_bucket_versioning.code.bucket
  key         = "app.zip"
  source      = data.archive_file.app.output_path
  source_hash = data.archive_file.app.output_sha256
  tags        = var.tags
}

resource "aws_s3_bucket_policy" "code" {
  bucket = aws_s3_bucket.code.id
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect    = "Deny"
        Principal = "*"
        Action    = "s3:*"
        Resource  = [aws_s3_bucket.code.arn, "${aws_s3_bucket.code.arn}/*"]
        # AWS can redact transport context for service-to-service requests.
        Condition = {
          Bool = {
            "aws:SecureTransport"       = "false"
            "aws:PrincipalIsAWSService" = "false"
          }
        }
      },
      {
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
        Action    = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource  = "${aws_s3_bucket.code.arn}/${aws_s3_object.package.key}"
        Condition = {
          ArnLike = { "aws:SourceArn" = "${aws_lambdaweb_function.app.arn}/revision/*" }
        }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.code]
}

locals {
  log_group_name = "/aws/lambda/web/${var.name}"
}

resource "aws_cloudwatch_log_group" "app" {
  for_each          = toset([local.log_group_name, "${local.log_group_name}.local"])
  name              = each.value
  retention_in_days = 7
  tags              = var.tags
}

resource "aws_iam_role" "app" {
  name_prefix = "${var.name}-"
  assume_role_policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "lambda.amazonaws.com" }
      Action    = "sts:AssumeRole"
    }]
  })
  tags = var.tags
}

resource "aws_iam_role_policy" "app" {
  name = "webhook-ingestion"
  role = aws_iam_role.app.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [
      {
        Effect   = "Allow"
        Action   = "dynamodb:PutItem"
        Resource = aws_dynamodb_table.events.arn
      },
      {
        Effect   = "Allow"
        Action   = "secretsmanager:GetSecretValue"
        Resource = var.signing_secret_arn
      },
      {
        Effect   = "Allow"
        Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
        Resource = [for group in aws_cloudwatch_log_group.app : "${group.arn}:*"]
      }
    ]
  })
}

resource "aws_lambdaweb_function" "app" {
  function_name = var.name
  tags          = var.tags
}

resource "aws_lambdaweb_function_revision" "app" {
  function_name = aws_lambdaweb_function.app.function_name

  build_config {
    runtime_config {
      runtime = "nodejs24.x"
    }

    code_config {
      s3_object {
        bucket     = aws_s3_object.package.bucket
        key        = aws_s3_object.package.key
        version_id = aws_s3_object.package.version_id
      }
    }
  }

  service_config {
    execution_role_arn = aws_iam_role.app.arn
    timeout_seconds    = 30
    environment_variables = {
      TABLE_NAME         = aws_dynamodb_table.events.name
      SIGNING_SECRET_ARN = var.signing_secret_arn
    }
  }

  lifecycle {
    create_before_destroy = true
  }

  depends_on = [aws_s3_bucket_policy.code, aws_iam_role_policy.app]
}

resource "aws_lambdaweb_function_endpoint" "app" {
  function_name        = aws_lambdaweb_function_revision.app.function_name
  endpoint_name        = "web"
  endpoint_type        = "HomeRegion"
  auth_type            = "ApplicationManaged"
  auto_deployment_mode = "LatestRevision"
}

output "endpoint_url" {
  description = "HTTPS address of the webhook receiver."
  value       = "https://${aws_lambdaweb_function_endpoint.app.domain_name}"
}

output "table_name" {
  description = "DynamoDB table holding verified events."
  value       = aws_dynamodb_table.events.name
}
