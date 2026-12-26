# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

variable "aws_region" {
  description = "AWS Region that supports Lambda durable functions."
  type        = string
  nullable    = false

  validation {
    condition     = trimspace(var.aws_region) != ""
    error_message = "Set aws_region to a non-empty AWS Region."
  }
}

variable "name" {
  description = "Unique prefix for the tables, Lambda function and execution role."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,38}[a-z0-9]$", var.name))
    error_message = "Use 3 to 40 lowercase letters, digits or hyphens. Start with a letter and end with a letter or digit."
  }
}

variable "tags" {
  description = "Tags for resources that support tagging."
  type        = map(string)
  default     = {}
  nullable    = false
}
