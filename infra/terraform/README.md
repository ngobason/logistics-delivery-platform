# Stage D Terraform foundation

D2.1b defines the AzureRM provider and deployment inputs. D2.2 adds resource definitions. See the [cloud deployment decision](../../docs/architecture/Cloud-Deployment-Decision.md) for the approved topology and release gates.

## Versions and authentication

Terraform `~> 1.17.0` accepts 1.17.3 and other 1.17 patch releases. AzureRM `~> 4.0` allows the 4.x line. Review the concrete version and checksums in `.terraform.lock.hcl` after the first independent initialization and track the lock file with the configuration. Review later provider upgrades explicitly.

Use the existing interactive Azure CLI login with access to the intended Azure for Students subscription. Supply its ID explicitly through `TF_VAR_subscription_id` or an ignored local `.tfvars` file. Use a clean operator session without `ARM_*` credentials for another authentication method. The provider sets `resource_provider_registrations = "none"` and supplies an empty explicit registration list. Later infrastructure work must identify the namespaces it requires and verify their readiness separately. [AzureRM 4.x upgrade guide](https://registry.terraform.io/providers/hashicorp/azurerm/4.66.0/docs/guides/4.0-upgrade-guide)

The sample input file contains only non-secret settings. Replace its DNS label with a deployment-specific label when preparing that environment. Input validation checks syntax and local deployment constraints. Azure checks label availability, subscription eligibility, quota and capacity separately.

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
