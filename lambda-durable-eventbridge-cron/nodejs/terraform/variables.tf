# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

variable "name" {
  description = "Unique prefix for the schedule, functions, log groups, and roles."
  type        = string
  default     = "durable-cron-example"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,39}$", var.name))
    error_message = "Use 3 to 40 lowercase letters, digits, or hyphens, starting with a letter."
  }
}

variable "tags" {
  description = "Tags for supported AWS resources."
  type        = map(string)
  default     = {}
}
