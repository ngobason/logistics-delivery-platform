# Stage D Terraform

D2.1b defines the AzureRM provider and deployment inputs. D2.2a defines the resource group and networking. D2.2b defines the Linux VM and managed OS disk. See the [cloud deployment decision](../../docs/architecture/Cloud-Deployment-Decision.md) for the approved topology and release gates.

## Versions and authentication

Terraform `~> 1.17.0` accepts 1.17.3 and other 1.17 patch releases. AzureRM `~> 4.0` allows the 4.x line. Review the concrete version and checksums in `.terraform.lock.hcl` after the first independent initialization and track the lock file with the configuration. Review later provider upgrades explicitly.

Use the existing interactive Azure CLI login with access to the intended Azure for Students subscription. Supply its ID explicitly through `TF_VAR_subscription_id` or an ignored local `.tfvars` file. Use a clean operator session without `ARM_*` credentials for another authentication method. The provider sets `resource_provider_registrations = "none"` and supplies an empty explicit registration list. Later infrastructure work must identify the namespaces it requires and verify their readiness separately. [AzureRM 4.x upgrade guide](https://registry.terraform.io/providers/hashicorp/azurerm/4.66.0/docs/guides/4.0-upgrade-guide)

Before planning D2.2, verify separately that `Microsoft.Network` and `Microsoft.Compute` are registered in the selected subscription and that the operator can manage the resource group, network and compute resources. Terraform's automatic provider registration remains disabled.

## Networking

The East Asia resource group contains a `10.42.0.0/16` virtual network with an application subnet at `10.42.1.0/24`. The NIC uses a dynamic private IPv4 address in that subnet and a Standard Regional Static Public IPv4 address. The NSG attaches to the NIC. Resources use the `logistics-stage-d` naming prefix and common tags where AzureRM supports tags.

Set `public_ip_dns_label` explicitly to a deployment-specific label and verify availability in Azure. The sample label illustrates syntax. Set `admin_ssh_cidr` to the public IPv4 source actually used for administration, with a `/32` suffix, through `TF_VAR_admin_ssh_cidr` or an ignored `.tfvars` file. The address in the example comment is reserved for documentation. Input validation checks syntax and local deployment constraints. Azure checks availability, policy, subscription eligibility and quota separately.

| TCP port | Source | Behavior |
|---|---|---|
| 22 | `admin_ssh_cidr` | Allows the specified IPv4 source and denies all other SSH sources, including other VNet sources. |
| 80 | `Internet` service tag | Denied by default. Set `enable_http_ingress = true` when needed for ACME HTTP validation or redirection. |
| 443 | `Internet` service tag | Denied by default. Set `enable_https_ingress = true` when ready to verify TLS. Open public application access only after successful HTTPS and deployment acceptance. |

Other inbound traffic follows Azure's default NSG rules. There are no public allowances for data services, broker management, Core, worker health or AI inference. Azure's default outbound rules stay in place. The direct public IP attachment provides an explicit outbound path once the VM is attached, supporting Ubuntu setup, Docker, GitHub, registries and certificate issuance. The allocated static IP incurs charges independently of VM runtime. [NSG defaults](https://learn.microsoft.com/en-us/azure/virtual-network/network-security-groups-overview) · [Azure outbound connectivity](https://learn.microsoft.com/en-us/azure/virtual-network/ip-services/default-outbound-access) · [IP address pricing](https://azure.microsoft.com/en-us/pricing/details/ip-addresses/)

| Output | Value after provisioning |
|---|---|
| `resource_group_name` | Resource group name |
| `public_ipv4_address` | Allocated static IPv4 address |
| `public_dns_fqdn` | Azure-assigned public DNS hostname |
| `network_interface_id` | NIC resource ID. It includes Azure subscription metadata. |
| `vm_name` | Name of the application Linux VM. |
| `vm_id` | VM resource ID. It includes Azure subscription metadata. |

## Linux VM

The VM uses Regular priority and defaults to `Standard_B4as_v2` in East Asia with a 64 GiB `StandardSSD_LRS` managed OS disk. VM creation waits for the application NIC's NSG association. SSH uses the same `admin_username` in the VM and key configuration, defaulting to `logisticsops`. Supply `admin_ssh_public_key` from an existing `.pub` file through `TF_VAR_admin_ssh_public_key` or an ignored `.tfvars` file. Use a single OpenSSH Ed25519 public key or an RSA public key of at least 2048 bits. Password authentication is disabled. Keep the private key on the operator side. The public key is omitted from outputs and may be present in protected Terraform state. [Azure SSH key formats](https://learn.microsoft.com/en-us/azure/virtual-machines/linux/create-ssh-keys-detailed)

### Image and Trusted Launch preflight

Before planning, run read-only Azure CLI checks against the selected subscription and deployment region. List available x64 versions for `Canonical:ubuntu-24_04-lts:server` with `az vm image list --all --architecture x64 --location eastasia --publisher Canonical --offer ubuntu-24_04-lts --sku server`. Inspect the exact version with `az vm image show` using its full URN and the same region. Verify that the result is `x64`, generation `V2`, and that `osDiskImage.sizeInGb` fits the configured `os_disk_size_gib`. Supply that exact numeric version as `ubuntu_image_version` through `TF_VAR_ubuntu_image_version` or an ignored `.tfvars` file. [Azure CLI image reference](https://learn.microsoft.com/en-us/cli/azure/vm/image)

Secure Boot and vTPM are enabled. Before provisioning, confirm that the image's `SecurityType` supports Trusted Launch and that the selected VM SKU supports Trusted Launch in the deployment region. Use `az vm list-skus --location eastasia --size Standard_B4as_v2 --all` to inspect the SKU's capabilities and subscription restrictions, including Gen2 support and `TrustedLaunchDisabled`. Resolve any incompatibility before provisioning and keep both security features enabled. [Trusted Launch compatibility checks](https://learn.microsoft.com/en-us/azure/virtual-machines/trusted-launch-faq)

### Disk and operating cost

Keep persistent application data on the managed disk and keep temporary storage clear of application state. Data on the managed disk survives ordinary restart and deallocation. Treat 64 GiB as initial academic-demo capacity, with sustained workload capacity still to be measured. Back up data off the VM and verify restore before any destructive Terraform operation. Deallocation releases compute and retains the VM and its disk. Deletion or Terraform replacement can remove the OS disk under the provider's default behavior. [AzureRM Linux VM disk behavior](https://registry.terraform.io/providers/hashicorp/azurerm/latest/docs/resources/linux_virtual_machine)

The deployment decision estimates allocated compute at USD 0.21/hour and the 64 GiB disk at USD 4.80/month, plus disk transactions. Retained disk and public IP charges continue after deallocation. D2.2b adds only the VM and its managed OS disk. Host configuration and Docker installation belong to D2.3. Application deployment begins in D2.4. [Azure VM billing states](https://learn.microsoft.com/en-us/azure/virtual-machines/states-billing)

## Independent initialization and validation

Run from `infra/terraform/` after implementation review. Initialization installs the provider and generates the dependency lock. `-backend=false` skips backend initialization. Validation checks the configuration and installed provider schema. It requires no subscription input and does not test Azure authorization or capacity. [Terraform initialization](https://developer.hashicorp.com/terraform/cli/commands/init) · [Terraform validation](https://developer.hashicorp.com/terraform/cli/commands/validate)

```powershell
terraform fmt -check -diff
terraform init -backend=false -input=false
terraform validate
```

Review the generated lock before committing it. Keep actual subscription configuration, tenant IDs, credentials, private keys and application secrets outside tracked files.

## State protection

The module declares no backend. When later resource work produces local state, use a restricted operator account and an encrypted filesystem with access limited to authorized operators. Local state and saved plans can contain sensitive values. Use an ignored suffix such as `.tfplan` for saved plans, keep state backups under the same protections, and keep those artifacts out of source control and CI logs. Inject application secrets separately at deployment time.

Remote backend setup and any state migration require separate approval. Before shared or automated infrastructure changes, agree on a backend with encryption, least-privilege access, locking, versioning and recovery. [Terraform sensitive state guidance](https://developer.hashicorp.com/terraform/language/manage-sensitive-data)


## VM operations

After provisioning, retrieve the deployment identifiers from Terraform outputs using PowerShell:

```powershell
$rg = terraform "-chdir=infra/terraform" output -raw resource_group_name
$vm = terraform "-chdir=infra/terraform" output -raw vm_name
$fqdn = terraform "-chdir=infra/terraform" output -raw public_dns_fqdn
```

Connect using the operator's SSH private key. Verify the server host fingerprint through Azure Run Command before accepting it on the first connection.

```powershell
ssh -i "$HOME\.ssh\logistics_azure" -o HostKeyAlgorithms=ssh-ed25519 "logisticsops@$fqdn"
```

Start the VM when needed:

```powershell
az vm start --resource-group $rg --name $vm
```

Deallocate the VM when it is not in use:

```powershell
az vm deallocate --resource-group $rg --name $vm
```

Verify the current power state:

```powershell
az vm get-instance-view --resource-group $rg --name $vm --query "instanceView.statuses[?starts_with(code, 'PowerState/')].displayStatus" -o tsv
```

Compute billing stops when the VM is deallocated. Managed disk and public IPv4 charges continue. Do not use Terraform destroy as a routine shutdown operation.

## D2.3 provisioning acceptance

Verified on 2026-12-21:

| Component | Verified result |
|---|---|
| Terraform provisioning | 8 added, 0 changed, 0 destroyed |
| VM size | Standard_B4as_v2 |
| Region | East Asia |
| CPU | 4 vCPUs, x86_64 |
| Memory | 16 GiB allocated |
| OS disk | 64 GiB Standard SSD |
| OS | Ubuntu 24.04.5 LTS |
| Docker Engine | 29.10.2 |
| Docker Compose | v5.8.1 |
| Docker Buildx | v0.39.1 |
| Docker service | Active and enabled |
| SSH public-key authentication | PASS |
| External TCP 80 and 443 connectivity | Blocked at verification time |
| Docker hello-world smoke test | PASS |
| Deallocate and start cycle | PASS |
| SSH reconnect after start | PASS |
| Docker autostart and image persistence | PASS |

Docker daemon operations use sudo. No application services have been deployed yet.

Direct root SSH login is not explicitly disabled; this is tracked as a non-blocking hardening item for D4.

Application deployment, workload performance, backup and restore, and production acceptance remain pending.