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

data "aws_partition" "current" {}
data "aws_caller_identity" "current" {}

data "archive_file" "app" {
  type        = "zip"
  source_dir  = "${path.module}/src"
  output_path = "${path.module}/build/app.zip"
}

locals {
  log_group_name = "/aws/lambda/web/${var.name}"
  revision_arn   = "arn:${data.aws_partition.current.partition}:lambda:${var.aws_region}:${data.aws_caller_identity.current.account_id}:web-function/${var.name}/revision/*"
}

resource "aws_s3_bucket" "code" {
  bucket_prefix = "${var.name}-code-"
  # This bucket belongs to the example. Destroy removes every package version.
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
  source_hash = data.archive_file.app.output_md5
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
        Condition = {
          Bool = {
            "aws:SecureTransport" = "false"
            # AWS can redact transport context for service-to-service requests.
            "aws:PrincipalIsAWSService" = "false"
          }
        }
      },
      {
        Effect    = "Allow"
        Principal = { Service = "lambda.amazonaws.com" }
        Action    = ["s3:GetObject", "s3:GetObjectVersion"]
        Resource  = "${aws_s3_bucket.code.arn}/${aws_s3_object.package.key}"
        Condition = { ArnLike = { "aws:SourceArn" = local.revision_arn } }
      }
    ]
  })

  depends_on = [aws_s3_bucket_public_access_block.code]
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

resource "aws_iam_role_policy" "logs" {
  name = "web-function-logs"
  role = aws_iam_role.app.name
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect   = "Allow"
      Action   = ["logs:CreateLogStream", "logs:PutLogEvents"]
      Resource = [for group in aws_cloudwatch_log_group.app : "${group.arn}:*"]
    }]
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
  }

  lifecycle {
    create_before_destroy = true
  }

  depends_on = [aws_s3_bucket_policy.code, aws_iam_role_policy.logs]
}

resource "aws_lambdaweb_function_endpoint" "app" {
  function_name        = aws_lambdaweb_function_revision.app.function_name
  endpoint_name        = "web"
  endpoint_type        = "HomeRegion"
  auth_type            = "IamAuth"
  auto_deployment_mode = "LatestRevision"
}

resource "aws_cloudfront_origin_access_control" "app" {
  name                              = var.name
  origin_access_control_origin_type = "lambda"
  signing_behavior                  = "always-amz-auth"
  signing_protocol                  = "sigv4"
}

resource "aws_cloudfront_cache_policy" "app" {
  name        = var.name
  min_ttl     = 0
  default_ttl = 0
  max_ttl     = 60

  parameters_in_cache_key_and_forwarded_to_origin {
    enable_accept_encoding_gzip   = true
    enable_accept_encoding_brotli = true

    cookies_config {
      cookie_behavior = "none"
    }
    headers_config {
      header_behavior = "whitelist"
      headers {
        items = ["Authorization"]
      }
    }
    query_strings_config {
      query_string_behavior = "all"
    }
  }
}

data "aws_cloudfront_origin_request_policy" "all_viewer_except_host" {
  name = "Managed-AllViewerExceptHostHeader"
}

resource "aws_cloudfront_distribution" "app" {
  enabled = true
  comment = var.name
  tags    = var.tags

  origin {
    origin_id                = "web-function"
    domain_name              = aws_lambdaweb_function_endpoint.app.domain_name
    origin_access_control_id = aws_cloudfront_origin_access_control.app.id

    custom_origin_config {
      http_port              = 80
      https_port             = 443
      origin_protocol_policy = "https-only"
      origin_ssl_protocols   = ["TLSv1.2"]
    }
  }

  default_cache_behavior {
    target_origin_id         = "web-function"
    viewer_protocol_policy   = "redirect-to-https"
    allowed_methods          = ["GET", "HEAD"]
    cached_methods           = ["GET", "HEAD"]
    cache_policy_id          = aws_cloudfront_cache_policy.app.id
    origin_request_policy_id = data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    compress                 = true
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

resource "aws_lambdaweb_resource_policy" "cloudfront" {
  resource_arn = aws_lambdaweb_function.app.arn
  policy = jsonencode({
    Version = "2012-10-17"
    Statement = [{
      Effect    = "Allow"
      Principal = { Service = "cloudfront.amazonaws.com" }
      Action    = "lambda:InvokeWebFunctionEndpoint"
      Resource  = aws_lambdaweb_function_endpoint.app.arn
      Condition = { StringEquals = { "aws:SourceArn" = aws_cloudfront_distribution.app.arn } }
    }]
  })
}

output "cloudfront_url" {
  description = "HTTPS address viewers use to reach the application."
  value       = "https://${aws_cloudfront_distribution.app.domain_name}"
  depends_on  = [aws_lambdaweb_resource_policy.cloudfront]
}

output "origin_url" {
  description = "Web Function HTTPS address for testing unsigned request rejection."
  value       = "https://${aws_lambdaweb_function_endpoint.app.domain_name}"
}
