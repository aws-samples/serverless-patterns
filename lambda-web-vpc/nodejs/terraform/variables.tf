variable "aws_region" {
  description = "An AWS Region that supports Lambda Web Functions."
  type        = string
  nullable    = false

  validation {
    condition     = trimspace(var.aws_region) != ""
    error_message = "Set aws_region to a non-empty AWS Region that supports Lambda Web Functions."
  }
}

variable "name" {
  description = "Unique lowercase name for this example. Use a different name for each deployment."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,29}[a-z0-9]$", var.name))
    error_message = "Use 3 to 31 lowercase letters, digits, or hyphens. Start with a letter and end with a letter or digit."
  }
}

variable "vpc_id" {
  description = "VPC that contains the connector subnets and the private target."
  type        = string
  nullable    = false
}

variable "vpc_subnet_ids" {
  description = "Two private subnet IDs in this VPC and in different Availability Zones."
  type        = set(string)
  nullable    = false

  validation {
    condition     = length(var.vpc_subnet_ids) == 2
    error_message = "Provide two distinct private subnet IDs."
  }
}

variable "vpc_security_group_id" {
  description = "Optional existing egress security group in the same VPC."
  type        = string
  default     = null
}

variable "network_protocol" {
  description = "Connector network protocol. DualStack requires IPv6 CIDRs on both subnets."
  type        = string
  default     = "IPv4"
  nullable    = false

  validation {
    condition     = contains(["IPv4", "DualStack"], var.network_protocol)
    error_message = "Use IPv4 or DualStack."
  }
}

variable "internal_target_url" {
  description = "Optional private HTTP URL for the sample app to probe."
  type        = string
  default     = null

  validation {
    condition     = var.internal_target_url == null || can(regex("^http://[^[:space:]]+$", var.internal_target_url))
    error_message = "Use an http:// URL with no whitespace, or omit the variable."
  }
}

variable "tags" {
  description = "Tags for resources that support tagging."
  type        = map(string)
  default     = {}
  nullable    = false
}
