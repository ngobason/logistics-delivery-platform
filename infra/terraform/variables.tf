variable "subscription_id" {
  description = "Azure subscription selected explicitly for this deployment."
  type        = string
  nullable    = false

  validation {
    condition = (
      can(regex("^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$", var.subscription_id)) &&
      var.subscription_id != "00000000-0000-0000-0000-000000000000"
    )
    error_message = "Provide the Azure subscription ID as a nonzero UUID."
  }
}

variable "location" {
  description = "Azure region in canonical form."
  type        = string
  default     = "eastasia"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9]+$", var.location))
    error_message = "Provide a lowercase Azure region name without spaces, such as eastasia."
  }
}

variable "vm_size" {
  description = "Azure VM size for the single Docker Compose host."
  type        = string
  default     = "Standard_B4as_v2"
  nullable    = false

  validation {
    condition     = can(regex("^Standard_[A-Za-z0-9_]+$", var.vm_size))
    error_message = "Provide an Azure Standard VM size, such as Standard_B4as_v2."
  }
}

variable "os_disk_size_gib" {
  description = "Capacity in GiB of the initial Standard SSD LRS managed OS disk."
  type        = number
  default     = 64
  nullable    = false

  validation {
    condition     = var.os_disk_size_gib >= 64 && floor(var.os_disk_size_gib) == var.os_disk_size_gib
    error_message = "Provide an integer of at least 64 GiB."
  }
}

variable "public_ip_dns_label" {
  description = "DNS label requested for the Standard Static Public IPv4 address."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9-]{1,61}[a-z0-9]$", var.public_ip_dns_label))
    error_message = "Use 3 to 63 lowercase letters, digits or hyphens, starting with a letter and ending with a letter or digit."
  }
}
