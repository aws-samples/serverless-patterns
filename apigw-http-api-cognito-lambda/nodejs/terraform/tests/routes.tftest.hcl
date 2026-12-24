# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

mock_provider "aws" {
  mock_resource "aws_iam_role" {
    defaults = { arn = "arn:aws:iam:::role/example" }
  }

  mock_resource "aws_apigatewayv2_stage" {
    defaults = { execution_arn = "arn:aws:execute-api:::example/$default" }
  }
}

run "route_authorization" {
  assert {
    condition = (
      aws_apigatewayv2_route.protected.route_key == "GET /protected" &&
      aws_apigatewayv2_route.protected.authorization_type == "JWT" &&
      aws_apigatewayv2_route.protected.authorizer_id == aws_apigatewayv2_authorizer.cognito.id &&
      toset(aws_apigatewayv2_route.protected.authorization_scopes) == toset(["aws.cognito.signin.user.admin"]) &&
      aws_apigatewayv2_route.protected.target == "integrations/${aws_apigatewayv2_integration.handlers["protected"].id}"
    )
    error_message = "The protected route must require a Cognito access token and target its own handler."
  }

  assert {
    condition = (
      aws_apigatewayv2_route.unprotected.route_key == "GET /unprotected" &&
      aws_apigatewayv2_route.unprotected.authorization_type == "NONE" &&
      aws_apigatewayv2_route.unprotected.target == "integrations/${aws_apigatewayv2_integration.handlers["unprotected"].id}"
    )
    error_message = "The public route must remain unauthenticated and target its own handler."
  }

  assert {
    condition = (
      aws_apigatewayv2_authorizer.cognito.jwt_configuration[0].issuer == "https://${aws_cognito_user_pool.example.endpoint}" &&
      one(aws_apigatewayv2_authorizer.cognito.jwt_configuration[0].audience) == aws_cognito_user_pool_client.example.id &&
      aws_cognito_user_pool.example.admin_create_user_config[0].allow_admin_create_user_only &&
      !aws_cognito_user_pool_client.example.generate_secret &&
      contains(aws_cognito_user_pool_client.example.explicit_auth_flows, "ALLOW_USER_PASSWORD_AUTH")
    )
    error_message = "The authorizer must trust the sample pool and app client, which supports the documented sign-in. Only administrators may create users."
  }
}
