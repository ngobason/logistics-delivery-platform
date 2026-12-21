# D5.1 Azure artifact storage

This independent Terraform root owns `logistics-stage-d-storage-rg` in East Asia. Its local state and provider initialization are confined to this directory. The existing `infra/terraform/` root continues to own the VM, network, disk and public IP. Use the same approved subscription and existing Azure CLI login for both roots.

## Local verification and future provisioning gate

Run from the repository root using Terraform 1.17.x and the locked AzureRM 4.81.0 provider.

```powershell
terraform -chdir=infra/terraform-storage fmt -check -diff
terraform -chdir=infra/terraform-storage init -backend=false -input=false -lockfile=readonly
terraform -chdir=infra/terraform-storage validate
```

Keep the root's ignored `terraform.tfvars`, state, state backups, plans and `.terraform` directory on an encrypted filesystem with access restricted to authorized infrastructure operators. AzureRM's storage account read can call ARM `listKeys` and retain keys and connection strings in state if the caller has permission. Shared Key data authorization is disabled at the account. Never expose state, plan JSON or key values. Use a management role without `listKeys` where available. The copied dependency lock matches the previously reviewed compute provider selection. [AzureRM 4.81.0 account implementation](https://github.com/hashicorp/terraform-provider-azurerm/blob/v4.81.0/internal/services/storage/storage_account_resource.go)

Before any separately approved plan or provisioning, verify the following with the Azure owner.

- Confirm the Azure for Students subscription, `Microsoft.Storage` provider registration, East Asia StorageV2 Standard LRS eligibility, account name availability and Azure Policy. The Terraform provider's automatic registration is disabled.
- Confirm permission to create a separate resource group, storage account, blob service settings, two containers and the lifecycle policy using Azure Resource Manager (ARM). Contributor at subscription scope can perform resource creation. Use narrower delegated management permissions where available. Assigning data roles separately requires `Microsoft.Authorization/roleAssignments/write` at the relevant scope.
- Supply the globally unique account name and actual public workstation egress IPv4 addresses in the ignored tfvars file, using `terraform.tfvars.example` as a syntax reference. Use a clean operator session without `ARM_*`, `TF_DATA_DIR`, `TF_CLI_ARGS*` or custom state/backend overrides. Confirm the directory and state target before planning. Never initialize the storage root against compute state or import compute resources into it.
- Review an explicit storage-only saved plan in a protected location. It should add one resource group, one account, two containers and one lifecycle policy. Investigate any compute resource, unexpected replacement, public access allowance or cost-bearing service. Planning and applying require the later approved cloud operation window.

## Design and provider compatibility

The account serves Hot block blobs over HTTPS (minimum TLS 1.2), with Azure Storage's default server-side encryption, anonymous access disabled, and Shared Key authorization disabled. Network rules default to Deny, allow individual approved workstation public IPv4 addresses, and disable trusted-service bypass. The public endpoint is required for the approved external workstation. A same-region Azure VM's public IP cannot be used as an equivalent Storage firewall rule. Transfer via the workstation's restricted SSH and Azure CLI connection. [Storage firewall limitations](https://learn.microsoft.com/en-us/azure/storage/common/storage-network-security-limitations) · [Shared Key authorization](https://learn.microsoft.com/en-us/azure/storage/common/shared-key-authorization-prevent)

AzureRM 4.81.0 uses ARM for containers when configured with `storage_account_id`. Its storage-account feature `data_plane_available = false` skips the legacy queue/static website data-plane checks that could fail with the firewall and disabled keys. Blob service settings and the lifecycle policy use ARM. Keep `container_access_type = "private"` at creation and throughout operation. The provider documents the Shared Key dependency when updating an existing container's access level, so investigate access drift via ARM and obtain a reviewed correction without enabling Shared Key. [Provider container documentation](https://github.com/hashicorp/terraform-provider-azurerm/blob/v4.81.0/website/docs/r/storage_container.html.markdown) · [ARM container creation](https://learn.microsoft.com/en-us/rest/api/storagerp/blob-containers/create) · [Provider lifecycle policy](https://github.com/hashicorp/terraform-provider-azurerm/blob/v4.81.0/website/docs/r/storage_management_policy.html.markdown)

The policy expires current block blobs under `backups/postgres/` after 30 days without modification and expires backup snapshots after 30 days from creation. Seven-day soft delete protects both blobs and containers from accidental deletion. Lifecycle execution is asynchronous and soft-deleted bytes continue to incur storage cost. Model versions use unique names and remain until explicitly approved cleanup. Terraform `prevent_destroy` protects the declared group, account and containers against accidental Terraform replacement/deletion while these declarations remain in the root. LRS and soft delete provide limited in-region recovery. [Lifecycle policy behavior](https://learn.microsoft.com/en-us/azure/storage/blobs/lifecycle-management-policy-faq) · [Soft delete](https://learn.microsoft.com/en-us/azure/storage/blobs/soft-delete-blob-overview)

## Separately authorized data access

After provisioning, obtain the exact ARM container scopes from `terraform -chdir=infra/terraform-storage output -json container_resource_ids` in the protected operator session. The Azure owner can assign `Storage Blob Data Contributor` to an existing approved backup uploader at the `backups` scope, and separately to an approved model publisher at the `models` scope. Grant `Storage Blob Data Reader` to retrieval-only operators at the applicable container scope. Use explicit Entra object IDs (user or existing group) and confirm effective inherited roles. For example, an authorized role administrator can use the following command for one user and one approved scope.

```powershell
az role assignment create --subscription $subscription --assignee-object-id $approvedObjectId --assignee-principal-type User --role $approvedRole --scope $containerScope --output none --only-show-errors
```

Role propagation can take several minutes. A management role alone does not grant blob data access. Blob Data Contributor can delete and overwrite at its scope, so reserve it for authorized operators, follow the non-overwrite procedure and limit standing write access where practical. No application or VM identity, SAS, or account-key configuration is required. [Assign scoped blob data roles](https://learn.microsoft.com/en-us/azure/storage/blobs/assign-azure-role-data-access)

The operational procedures, cost estimate and D5.2 acceptance steps are in [Deployment Guide §14](../../docs/operations/Deployment-Guide.md#14-d51--azure-blob-artifact-storage-and-d52-preparation).
