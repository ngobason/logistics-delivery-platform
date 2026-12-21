variable "subscription_id" {
  description = "Explicit Azure for Students subscription ID for the storage root."
  type        = string
  nullable    = false

  validation {
    condition = (
      can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.subscription_id)) &&
      var.subscription_id != "00000000-0000-0000-0000-000000000000"
    )
    error_message = "Provide a nonzero subscription UUID."
  }
}

variable "storage_account_name" {
  description = "Globally unique storage account name approved for Stage D artifacts."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[a-z0-9]{3,24}$", var.storage_account_name))
    error_message = "Use 3–24 lowercase ASCII letters and digits."
  }
}

variable "operator_ipv4_addresses" {
  description = "Explicit public IPv4 egress addresses of approved operator workstations, without CIDR suffixes."
  type        = set(string)
  nullable    = false

  validation {
    condition = length(var.operator_ipv4_addresses) > 0 && alltrue([
      for ip in var.operator_ipv4_addresses : can(cidrnetmask("${ip}/32")) &&
      !can(regex("^(0[.]|10[.]|127[.]|169[.]254[.]|172[.](1[6-9]|2[0-9]|3[01])[.]|192[.]168[.]|100[.](6[4-9]|[789][0-9]|1[01][0-9]|12[0-7])[.]|2(2[4-9]|[34][0-9]|5[0-5])[.])", ip))
    ])
    error_message = "Provide at least one individual public IPv4 address (no CIDR, private or special-use address)."
  }
}
