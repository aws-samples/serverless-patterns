# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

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
  description = "A unique lowercase name for this deployment."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,29}[a-z0-9]$", var.name))
    error_message = "Use 3 to 31 lowercase letters, digits, or hyphens. Start with a letter and end with a letter or digit."
  }
}

variable "signing_secret_arn" {
  description = "Full ARN of the existing Secrets Manager JSON secret that holds the three signing keys."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^arn:[a-z0-9-]+:secretsmanager:[a-z0-9-]+:[0-9]{12}:secret:[a-zA-Z0-9/_+=.@-]+$", var.signing_secret_arn))
    error_message = "Provide a complete Secrets Manager secret ARN without wildcards."
  }
}

variable "tags" {
  description = "Tags for resources that support tagging."
  type        = map(string)
  default     = {}
  nullable    = false
}
