output "resource_group_name" {
  description = "Name of the resource group for the application network."
  value       = azurerm_resource_group.app.name
}

output "public_ipv4_address" {
  description = "Static public IPv4 address assigned by Azure."
  value       = azurerm_public_ip.app.ip_address
}

output "public_dns_fqdn" {
  description = "Azure DNS hostname assigned to the public IPv4 address."
  value       = azurerm_public_ip.app.fqdn
}

output "network_interface_id" {
  description = "Azure resource ID of the NIC attached to the application VM."
  value       = azurerm_network_interface.app.id
}

output "vm_name" {
  description = "Name of the Linux VM."
  value       = azurerm_linux_virtual_machine.app.name
}

output "vm_id" {
  description = "Azure resource ID of the Linux VM."
  value       = azurerm_linux_virtual_machine.app.id
}
