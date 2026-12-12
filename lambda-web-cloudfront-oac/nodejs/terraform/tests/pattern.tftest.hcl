mock_provider "aws" {
  # Synthetic ARNs satisfy the provider's format validators during the mock apply.
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam::000000000000:role/example" }
  }

  mock_resource "aws_lambdaweb_function" {
    defaults = { arn = "arn:aws:lambda:us-east-1:000000000000:web-function/web-oac-test" }
  }

  mock_resource "aws_lambdaweb_function_endpoint" {
    defaults = { arn = "arn:aws:lambda:us-east-1:000000000000:web-function/web-oac-test/endpoint/web" }
  }
}

variables {
  aws_region = "us-east-1"
  name       = "web-oac-test"
}

run "rejects_empty_region" {
  command = plan

  variables {
    aws_region = ""
  }

  expect_failures = [var.aws_region]
}

run "denies_insecure_code_bucket_requests" {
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

run "uses_signed_https_origin" {
  command = plan

  assert {
    condition     = aws_lambdaweb_function_endpoint.app.auth_type == "IamAuth" && aws_lambdaweb_function_endpoint.app.endpoint_type == "HomeRegion"
    error_message = "The endpoint must require IAM auth in its home Region."
  }

  assert {
    condition = (
      aws_cloudfront_origin_access_control.app.origin_access_control_origin_type == "lambda" &&
      aws_cloudfront_origin_access_control.app.signing_behavior == "always-amz-auth" &&
      aws_cloudfront_origin_access_control.app.signing_protocol == "sigv4"
    )
    error_message = "The OAC must sign every regional Web Function request without replacing viewer authorization."
  }

  assert {
    condition     = aws_cloudfront_cache_policy.app.min_ttl == 0 && aws_cloudfront_cache_policy.app.default_ttl == 0 && aws_cloudfront_cache_policy.app.max_ttl == 60
    error_message = "The cache must preserve no-store and honor the application's short public TTL."
  }

  assert {
    condition     = contains(aws_cloudfront_cache_policy.app.parameters_in_cache_key_and_forwarded_to_origin[0].headers_config[0].headers[0].items, "Authorization")
    error_message = "The viewer Authorization header must be forwarded through the cache policy."
  }
}

run "grants_only_the_distribution" {
  assert {
    condition = (
      aws_lambdaweb_resource_policy.cloudfront.resource_arn == aws_lambdaweb_function.app.arn &&
      jsondecode(aws_lambdaweb_resource_policy.cloudfront.policy).Statement == [{
        Effect    = "Allow"
        Principal = { Service = "cloudfront.amazonaws.com" }
        Action    = "lambda:InvokeWebFunctionEndpoint"
        Resource  = aws_lambdaweb_function_endpoint.app.arn
        Condition = { StringEquals = { "aws:SourceArn" = aws_cloudfront_distribution.app.arn } }
      }]
    )
    error_message = "Only this CloudFront distribution should be granted invoke access on this endpoint."
  }

  assert {
    condition = (
      one(aws_cloudfront_distribution.app.origin).domain_name == aws_lambdaweb_function_endpoint.app.domain_name &&
      one(aws_cloudfront_distribution.app.origin).origin_access_control_id == aws_cloudfront_origin_access_control.app.id &&
      one(aws_cloudfront_distribution.app.origin).custom_origin_config[0].origin_protocol_policy == "https-only" &&
      aws_cloudfront_distribution.app.default_cache_behavior[0].origin_request_policy_id == data.aws_cloudfront_origin_request_policy.all_viewer_except_host.id
    )
    error_message = "The distribution must use the signed HTTPS Web Function origin and the managed origin request policy."
  }
}
