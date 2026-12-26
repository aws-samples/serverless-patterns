# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

variable "aws_region" {
  description = "AWS Region for the Lambda function URL."
  type        = string
  nullable    = false

  validation {
    condition     = trimspace(var.aws_region) != ""
    error_message = "Set aws_region to a non-empty AWS Region."
  }
}

variable "name" {
  description = "Unique name for this deployment."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,29}[a-z0-9]$", var.name))
    error_message = "Use 3 to 31 lowercase letters, digits or hyphens. Start with a letter and end with a letter or digit."
  }
}

variable "tags" {
  description = "Tags for resources that support them."
  type        = map(string)
  default     = {}
  nullable    = false
}
