output "resource_group_name" {
  value = azurerm_resource_group.storage.name
}

output "storage_account_name" {
  value = azurerm_storage_account.artifacts.name
}

output "container_resource_ids" {
  description = "ARM scopes for separately authorized container-level data roles."
  value       = { for name, container in azurerm_storage_container.artifacts : name => container.resource_manager_id }
}
