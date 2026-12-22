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

variable "admin_ssh_cidr" {
  description = "Single administrative IPv4 source for TCP port 22, in /32 CIDR notation."
  type        = string
  nullable    = false

  validation {
    condition     = endswith(var.admin_ssh_cidr, "/32") && can(cidrnetmask(var.admin_ssh_cidr))
    error_message = "Provide one valid IPv4 address with a /32 prefix length."
  }
}

variable "enable_http_ingress" {
  description = "Allow public TCP 80 for ACME validation and HTTP redirection."
  type        = bool
  default     = false
  nullable    = false
}

variable "enable_https_ingress" {
  description = "Allow TCP 443 from the source selected by https_admin_only."
  type        = bool
  default     = false
  nullable    = false
}

variable "https_admin_only" {
  description = "Restrict enabled HTTPS to admin_ssh_cidr. Disable only after public release approval."
  type        = bool
  default     = true
  nullable    = false
}

variable "ubuntu_image_version" {
  description = "Exact Marketplace version of the Canonical Ubuntu Server 24.04 LTS x64 Gen2 image verified in the deployment region."
  type        = string
  nullable    = false

  validation {
    condition     = can(regex("^[0-9]+[.][0-9]+[.][0-9]+$", var.ubuntu_image_version))
    error_message = "Supply the exact numeric Marketplace image version (major.minor.build) returned by Azure CLI."
  }
}

variable "admin_username" {
  description = "Non-root administrator account created on the Linux VM."
  type        = string
  default     = "logisticsops"
  nullable    = false

  validation {
    condition     = can(regex("^[a-z][a-z0-9_-]{1,31}$", var.admin_username)) && var.admin_username != "root"
    error_message = "Use a non-root name with 2 to 32 lowercase letters, digits, underscores or hyphens, starting with a letter."
  }
}

variable "admin_ssh_public_key" {
  description = "Single OpenSSH public key line for the VM administrator."
  type        = string
  nullable    = false
  sensitive   = true

  validation {
    condition = (
      can(regex("^(ssh-rsa|ssh-ed25519)[[:blank:]]+[A-Za-z0-9+/]{68,}={0,2}([[:blank:]]+[^\r\n]+)?$", trimspace(var.admin_ssh_public_key))) &&
      !strcontains(upper(var.admin_ssh_public_key), "PRIVATE KEY")
    )
    error_message = "Supply one OpenSSH ssh-rsa or ssh-ed25519 public key line from a .pub file."
  }
}
