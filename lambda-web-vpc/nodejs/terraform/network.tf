data "aws_partition" "current" {}

data "aws_subnet" "connector" {
  for_each = var.vpc_subnet_ids
  id       = each.value
}

data "aws_security_group" "supplied" {
  count = var.vpc_security_group_id == null ? 0 : 1
  id    = var.vpc_security_group_id
}

resource "aws_security_group" "connector" {
  count       = var.vpc_security_group_id == null ? 1 : 0
  name_prefix = "${var.name}-egress-"
  description = "Egress from the Web Function network connector"
  vpc_id      = var.vpc_id
  tags        = var.tags
}

resource "aws_vpc_security_group_egress_rule" "ipv4" {
  count             = var.vpc_security_group_id == null ? 1 : 0
  security_group_id = aws_security_group.connector[0].id
  cidr_ipv4         = "0.0.0.0/0"
  ip_protocol       = "-1"
  tags              = var.tags
}

resource "aws_vpc_security_group_egress_rule" "ipv6" {
  count             = var.vpc_security_group_id == null && var.network_protocol == "DualStack" ? 1 : 0
  security_group_id = aws_security_group.connector[0].id
  cidr_ipv6         = "::/0"
  ip_protocol       = "-1"
  tags              = var.tags
}

resource "aws_iam_role" "connector" {
  name_prefix = "${var.name}-operator-"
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

resource "aws_iam_role_policy_attachment" "connector" {
  role       = aws_iam_role.connector.name
  policy_arn = "arn:${data.aws_partition.current.partition}:iam::aws:policy/AWSLambdaNetworkConnectorOperatorPolicy"
}

resource "aws_lambdacore_network_connector" "app" {
  name          = "${var.name}-connector"
  operator_role = aws_iam_role.connector.arn

  configuration {
    vpc_egress_configuration {
      associated_compute_resource_types = ["WebFunction"]
      network_protocol                  = var.network_protocol
      subnet_ids                        = var.vpc_subnet_ids
      security_group_ids                = [var.vpc_security_group_id == null ? aws_security_group.connector[0].id : var.vpc_security_group_id]
    }
  }

  lifecycle {
    precondition {
      condition     = alltrue([for subnet in data.aws_subnet.connector : subnet.vpc_id == var.vpc_id])
      error_message = "Both connector subnets must belong to the supplied VPC."
    }

    precondition {
      condition     = length(toset([for subnet in data.aws_subnet.connector : subnet.availability_zone_id])) == 2
      error_message = "The connector subnets must be in different Availability Zones."
    }

    precondition {
      condition     = var.network_protocol != "DualStack" || alltrue([for subnet in data.aws_subnet.connector : try(length(subnet.ipv6_cidr_block) > 0, false)])
      error_message = "DualStack requires IPv6 CIDRs on both connector subnets."
    }

    precondition {
      condition     = var.vpc_security_group_id == null || one(data.aws_security_group.supplied[*].vpc_id) == var.vpc_id
      error_message = "The supplied security group must belong to the connector subnets' VPC."
    }
  }

  depends_on = [
    aws_iam_role_policy_attachment.connector,
    aws_vpc_security_group_egress_rule.ipv4,
    aws_vpc_security_group_egress_rule.ipv6,
  ]
}
