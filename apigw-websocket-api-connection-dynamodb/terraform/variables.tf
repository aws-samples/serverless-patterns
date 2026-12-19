# Copyright Amazon.com, Inc. or its affiliates. All Rights Reserved.
# SPDX-License-Identifier: MIT-0

variable "name_prefix" {
  description = "Unique prefix for the WebSocket API, table, and integration role."
  type        = string
  default     = "websocket-dynamodb"

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{2,39}$", var.name_prefix))
    error_message = "Use 3 to 40 lowercase letters, digits, or hyphens, beginning with a letter."
  }
}

variable "tags" {
  description = "Tags to apply to supported AWS resources."
  type        = map(string)
  default     = {}
}
