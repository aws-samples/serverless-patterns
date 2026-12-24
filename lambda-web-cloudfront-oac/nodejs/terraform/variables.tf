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

variable "tags" {
  description = "Tags for resources that support tagging."
  type        = map(string)
  default     = {}
  nullable    = false
}
