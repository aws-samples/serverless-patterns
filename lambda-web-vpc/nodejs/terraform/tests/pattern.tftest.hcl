mock_provider "aws" {
  mock_data "aws_partition" {
    defaults = { partition = "aws" }
  }

  mock_data "aws_security_group" {
    defaults = { vpc_id = "vpc-00000000000000001" }
  }

  mock_resource "aws_security_group" {
    defaults = { id = "sg-00000000000000001" }
  }

  mock_resource "aws_lambdaweb_function" {
    defaults = { arn = "arn:aws:lambda:ap-northeast-1:000000000000:web-function/web-vpc-test" }
  }

  mock_resource "aws_lambdacore_network_connector" {
    defaults = {
      arn                = "arn:aws:lambda:ap-northeast-1:000000000000:network-connector:nc-00000000000000001"
      latest_version_arn = "arn:aws:lambda:ap-northeast-1:000000000000:network-connector:nc-00000000000000001:1"
    }
  }
}

override_resource {
  target = aws_iam_role.app
  values = { arn = "arn:aws:iam::000000000000:role/example-web-app" }
}

override_resource {
  target = aws_iam_role.connector
  values = { arn = "arn:aws:iam::000000000000:role/example-connector" }
}

override_data {
  target = data.aws_subnet.connector["subnet-00000000000000001"]
  values = {
    vpc_id               = "vpc-00000000000000001"
    availability_zone_id = "apne1-az1"
    ipv6_cidr_block      = "2001:db8:0:1::/64"
  }
}

override_data {
  target = data.aws_subnet.connector["subnet-00000000000000002"]
  values = {
    vpc_id               = "vpc-00000000000000001"
    availability_zone_id = "apne1-az4"
    ipv6_cidr_block      = "2001:db8:0:2::/64"
  }
}

variables {
  aws_region     = "ap-northeast-1"
  name           = "web-vpc-test"
  vpc_id         = "vpc-00000000000000001"
  vpc_subnet_ids = ["subnet-00000000000000001", "subnet-00000000000000002"]
}

run "pins_the_web_function_connector" {
  variables {
    internal_target_url = "http://10.0.1.25:8080/"
  }

  assert {
    condition = (
      tolist(one(one(aws_lambdacore_network_connector.app.configuration).vpc_egress_configuration).associated_compute_resource_types) == tolist(["WebFunction"]) &&
      one(aws_lambdaweb_function_revision.app.service_config).egress_network_connector_arn == aws_lambdacore_network_connector.app.latest_version_arn &&
      endswith(one(aws_lambdaweb_function_revision.app.service_config).egress_network_connector_arn, ":1") &&
      one(aws_lambdaweb_function_revision.app.service_config).environment_variables.INTERNAL_TARGET_URL == var.internal_target_url
    )
    error_message = "The revision must use the versioned WebFunction connector and the configured HTTP target."
  }

  assert {
    condition = (
      aws_lambdacore_network_connector.app.operator_role == aws_iam_role.connector.arn &&
      one(aws_lambdaweb_function_revision.app.service_config).execution_role_arn == aws_iam_role.app.arn &&
      aws_iam_role_policy_attachment.connector.role == aws_iam_role.connector.name &&
      aws_lambdaweb_function_endpoint.app.endpoint_type == "HomeRegion" &&
      aws_lambdaweb_function_endpoint.app.auth_type == "IamAuth" &&
      one(aws_lambdaweb_function_endpoint.app.scaling_config).max_environments == 10 &&
      one(aws_lambdaweb_function_endpoint.app.throttle_config).rate_limit == 100
    )
    error_message = "The connector and app need separate roles and an IAM-authenticated regional endpoint with the sample caps."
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

run "supports_dual_stack_with_a_supplied_security_group" {
  command = plan

  variables {
    network_protocol      = "DualStack"
    vpc_security_group_id = "sg-00000000000000002"
  }

  assert {
    condition = (
      one(one(aws_lambdacore_network_connector.app.configuration).vpc_egress_configuration).network_protocol == "DualStack" &&
      one(one(one(aws_lambdacore_network_connector.app.configuration).vpc_egress_configuration).security_group_ids) == var.vpc_security_group_id &&
      length(aws_security_group.connector) == 0
    )
    error_message = "DualStack must use the supplied security group without creating another group."
  }
}

run "requires_two_distinct_subnets" {
  command = plan

  variables {
    vpc_subnet_ids = ["subnet-00000000000000001", "subnet-00000000000000001"]
  }

  expect_failures = [var.vpc_subnet_ids]
}

run "rejects_subnets_in_the_same_zone" {
  command = plan

  override_data {
    target = data.aws_subnet.connector["subnet-00000000000000002"]
    values = {
      vpc_id               = "vpc-00000000000000001"
      availability_zone_id = "apne1-az1"
    }
  }

  expect_failures = [aws_lambdacore_network_connector.app]
}

run "rejects_subnets_from_another_vpc" {
  command = plan

  variables {
    vpc_id = "vpc-00000000000000002"
  }

  expect_failures = [aws_lambdacore_network_connector.app]
}

run "rejects_empty_region" {
  command = plan

  variables {
    aws_region = ""
  }

  expect_failures = [var.aws_region]
}
