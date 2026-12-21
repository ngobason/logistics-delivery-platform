terraform {
  required_version = "~> 1.17.0"

  required_providers {
    azurerm = {
      source  = "hashicorp/azurerm"
      version = "~> 4.0"
    }
  }
}

provider "azurerm" {
  features {
    storage {
      # All resources in this root use ARM. Skip legacy queue/static website probes.
      data_plane_available = false
    }
  }

  subscription_id                 = var.subscription_id
  use_cli                         = true
  storage_use_azuread             = true
  resource_provider_registrations = "none"
  resource_providers_to_register  = []
}

locals {
  tags = {
    project    = "logistics-delivery-platform"
    stage      = "stage-d"
    managed-by = "terraform"
  }
}

resource "azurerm_resource_group" "storage" {
  name     = "logistics-stage-d-storage-rg"
  location = "eastasia"
  tags     = local.tags

  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_storage_account" "artifacts" {
  name                             = var.storage_account_name
  resource_group_name              = azurerm_resource_group.storage.name
  location                         = azurerm_resource_group.storage.location
  account_kind                     = "StorageV2"
  account_tier                     = "Standard"
  account_replication_type         = "LRS"
  access_tier                      = "Hot"
  https_traffic_only_enabled       = true
  min_tls_version                  = "TLS1_2"
  allow_nested_items_to_be_public  = false
  shared_access_key_enabled        = false
  default_to_oauth_authentication  = true
  public_network_access_enabled    = true
  cross_tenant_replication_enabled = false
  tags                             = local.tags

  network_rules {
    default_action = "Deny"
    bypass         = ["None"]
    ip_rules       = var.operator_ipv4_addresses
  }

  blob_properties {
    versioning_enabled = false
    delete_retention_policy {
      days = 7
    }
    container_delete_retention_policy {
      days = 7
    }
  }

  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_storage_container" "artifacts" {
  for_each = toset(["backups", "models"])

  name                  = each.key
  storage_account_id    = azurerm_storage_account.artifacts.id
  container_access_type = "private"

  lifecycle {
    prevent_destroy = true
  }
}

resource "azurerm_storage_management_policy" "backups" {
  storage_account_id = azurerm_storage_account.artifacts.id

  rule {
    name    = "expire-postgres-backups"
    enabled = true

    filters {
      blob_types   = ["blockBlob"]
      prefix_match = ["backups/postgres/"]
    }

    actions {
      base_blob {
        delete_after_days_since_modification_greater_than = 30
      }
      snapshot {
        delete_after_days_since_creation_greater_than = 30
      }
    }
  }
}
