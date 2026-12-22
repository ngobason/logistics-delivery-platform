# Stage D cloud deployment decision

## Provider and scope

Stage D will use Azure for Students in East Asia (Hong Kong). The initial USD 100 credit supports scheduled integration testing, bounded load testing and academic demonstrations. A single Docker Compose VM keeps the existing application topology and lets the team control compute hours through deallocation. This records the approved Stage D substitution for the AWS EC2 assumption in the [root README](../../README.md) and the AWS cost scenario in the [NFR](../requirements/NFR-Logistics-Delivery-Platform.md#62-ngân-sách-vận-hành-cloud). Confirm with the course owner whether the submission requires AWS specifically and record any required exception. NFR11 remains USD 45/month for the complete environment.

## Host, network and release topology

| Component | Decision |
|---|---|
| Host | One burstable `Standard_B4as_v2` VM with 4 vCPUs and 16 GiB RAM, running Ubuntu 24.04 LTS on x86-64. |
| Storage | One 64 GiB E6 Standard SSD LRS managed OS disk initially. Docker state shares this disk with the OS. Review disk headroom and GPS retention before sustained tests. |
| Off-VM artifacts (D5.1) | One East Asia Standard LRS StorageV2 account, Hot tier, in a dedicated storage resource group and Terraform root. Private `backups` and `models` containers, restricted external operator IPv4 allowlist, HTTPS/TLS 1.2 and Microsoft Entra data roles scoped to each container. |
| Network | A VM NIC in an Azure virtual network and subnet, with a network security group and a Standard Static Public IPv4. Publish web ingress on TCP 443, with TCP 80 for certificate validation and HTTP redirect as needed. Restrict administrative SSH to an approved path or source range and use key authentication. |
| DNS and TLS | Use the hostname assigned through the Azure Public IP DNS label. Nginx terminates HTTPS using Let's Encrypt. Verify label availability, certificate issuance and renewal over the expected VM operating schedule. |
| Releases | Terraform provisions infrastructure. GitHub Actions tests the release revision and publishes three `linux/amd64` application images to private GHCR after approval. The VM operator deploys reviewed digests manually through restricted SSH after a separate approval. Keep publication and pull credentials scoped separately from runtime credentials and Terraform inputs. |
| Observability | Use Azure Monitor and application metrics for VM health, CPU credits, disk/IO, traffic, latency, errors, queue depth and failed events. Verify collection, alert delivery, retention and cost before release. |

The target uses the existing [base](../../compose.yaml), [GPS](../../compose.gps.yaml), [Notification](../../compose.notification.yaml) and [AI ETA](../../compose.ai-eta.yaml) Compose files in that order. Azure ingress will serve the same-origin React frontend and proxy `/api/` to Core, including GPS ingestion and Tracking SSE. Preserve authorization and streaming through the proxy chain and verify trusted client-IP forwarding for login. Keep the direct Core listener, PostgreSQL/PostGIS, Redis, RabbitMQ AMQP and management, and AI inference outside public ingress. Core reaches AI on the dedicated internal Compose network.

Core continues to own shipment transactions. The Outbox Publisher delivers committed events to RabbitMQ. GPS Worker deduplicates and persists telemetry, updates Redis and publishes tracking updates for SSE. Notification Runner exercises delivery, retry and DLQ with the Mock Provider, using synthetic accounts and shipments. Keep existing API and event contracts. [System architecture](System-Architecture.md#9-kiến-trúc-triển-khai-và-vận-hành) · [Deployment Guide](../operations/Deployment-Guide.md)

## AI ETA policy

Deploy `AI_ETA_MODE=shadow` initially so Rule ETA remains authoritative. Stage the trusted frozen `v2-mae/hgb-b-mae` artifact separately from the inference image on a protected persistent path. Check the expected size and SHA-256 in inference config, grant the runtime UID read access, mount the file read-only and gate inference deployment on `/readyz`. Verify rule responses during inference failure and recovery. Any later move to authoritative AI needs an explicit release decision, end-to-end latency evidence and an assessment of accuracy for the intended workload. [Inference configuration](../../apps/ai-eta/inference/config.py) · [AI ETA mode requirements](../features/eta-estimation/requirements.md#8-c491c--ai-first-read-contract)

## Persistence and operating cycle

Store PostgreSQL, Redis AOF and RabbitMQ in their persistent Compose volumes on the managed disk. Keep the Compose project and broker identity stable across releases. Back up PostgreSQL off the VM, keep a Redis and RabbitMQ recovery policy, and retain the approved model and release manifest where they can be recovered. Protect backup access and rehearse restore to an isolated environment. Retention and disk alarms must cover GPS history, WAL, broker queues, images and logs.

Before deallocating, withdraw public traffic, stop ingress and drain or safely interrupt workers within their configured grace periods. Preserve volumes and confirm deallocation. On start, bring up the complete release against the persistent data, verify the expected migration level, check worker and queue progress, and smoke-test login, GPS/SSE, notifications and model readiness before reopening ingress. Run migrations `001`–`006` in order on a new database. For an existing database at `005`, apply `006` in a separate approved migration step, then run the managed release schema check before cutover. Keep previous image digests and retain migration `006`, Inbox rows and read state during image rollback. [Operational guidance](../operations/Deployment-Guide.md)

D5.1 prepares logical PostgreSQL custom-format backups and versioned frozen model artifacts through an approved workstation. The operator uses SSH/SCP between the VM and workstation and Azure CLI with Entra login between the workstation and Blob Storage. This avoids same-region Storage public IP firewall limitations, additional VM identities and private networking costs. The account has a default-deny firewall with no trusted-service bypass, disabled anonymous/Shared Key access and Azure-managed encryption at rest. The backup lifecycle expires block blobs under `backups/postgres/` after 30 days since modification, with seven days of soft-delete recovery. Model versions remain recoverable by their approved SHA-256 and byte count until reviewed cleanup. LRS protects copies within its storage location. A storage account or regional failure remains a recovery limitation. D5.2 will verify backup and isolated PostgreSQL/PostGIS restore from Blob Storage. [Storage Terraform root](../../infra/terraform-storage/README.md) · [Operator procedures](../operations/Deployment-Guide.md#14-d51--azure-blob-artifact-storage-and-d52-preparation)

## SKU eligibility and capacity evidence

The Azure CLI checks reported by the operator on 2026-12-21 showed the following for East Asia.

| Check | Observed result |
|---|---|
| Azure for Students subscription | Enabled and selected as the CLI default |
| Total regional vCPU quota | 6 vCPUs remaining |
| VM-family quota for `Standard_B4as_v2` | 10 vCPUs remaining |
| SKU restrictions | `Standard_B4as_v2` appeared in the filtered unrestricted SKU results |
| Selected VM | `Standard_B4as_v2`, 4 vCPUs and 16 GiB RAM |

Both quota readings covered the four vCPUs required at the time of the check. No Azure VM has been provisioned. Actual allocation capacity and Azure Policy compatibility remain unverified. Azure checks capacity at creation and again when starting a deallocated VM. Formal course-provider confirmation is separate from subscription eligibility and remains open. [Basv2 sizes](https://learn.microsoft.com/en-us/azure/virtual-machines/sizes/general-purpose/basv2-series) · [Azure vCPU quotas](https://learn.microsoft.com/en-us/azure/virtual-machines/quotas) · [Azure allocation failures](https://learn.microsoft.com/en-us/troubleshoot/azure/virtual-machines/allocation-failure)

## Independent Terraform verification

The operator reported that `terraform init -backend=false -input=false` passed and installed the HashiCorp-signed AzureRM provider `4.81.0`, recorded in the generated dependency lock file. `terraform fmt -check -diff` and `terraform validate` also passed. These checks establish local initialization and configuration verification for the foundation. Azure Policy compatibility and cloud deployment acceptance remain separate checks. [Terraform validation](https://developer.hashicorp.com/terraform/cli/commands/validate)

## Retail cost estimates

These are planning inputs supplied for D2.1b. Figures are in USD and use a 730-hour month for the retained IP. They are estimates before credit and exclude unmeasured network, registry, backup, monitoring and disk transaction charges. Track those charges separately and include them in the NFR11 comparison.

| Item or scenario | Estimate |
|---|---:|
| VM while allocated | $0.21/hour |
| E6 LRS 64 GiB disk | $4.80/month |
| Standard Static Public IPv4 | $0.005/hour |
| Disk transactions, excluded from subtotals | $0.002 per 10,000 operations |
| Retained disk and IP | $8.45/month = $4.80 + (730 × $0.005) |
| Basic infrastructure, 80 VM hours | $25.25/month = $8.45 + (80 × $0.21) |
| Basic infrastructure, 100 VM hours | $29.45/month = $8.45 + (100 × $0.21) |

The USD 100 credit offsets eligible billed usage. It is distinct from the monthly cost and the USD 45/month requirement. Validate prices and compare actual total charges once the environment operates.

For D5.1, reserve an initial USD 2/month for Blob Storage in the demo budget. Using a conservative planning assumption of USD 0.03/GiB-month, six 1 GiB retained backup copies cost about USD 0.18/month in capacity, and forty 1 GiB copies cost about USD 1.20/month. Model storage is negligible for the current 815,539-byte artifact. Include soft-deleted data, block write/read/list transactions, upload readback downloads and VM/workstation internet egress. At 80–100 VM hours, the basic infrastructure plus the initial storage allowance is USD 27.25–31.45/month, leaving USD 17.75–13.55 for disk transactions, other traffic, registry and monitoring. Actual backup sizes and transaction/egress rates determine compliance with NFR11. Confirm East Asia Hot LRS prices and subscription-specific charges before provisioning and review Cost Management during acceptance. [Azure Blob pricing](https://azure.microsoft.com/en-us/pricing/details/storage/blobs/) · [Storage cost meters](https://learn.microsoft.com/en-us/azure/storage/common/storage-plan-manage-costs)

## Remaining acceptance gates

- **Deployment and security.** Confirm formal course provider requirements. Recheck subscription eligibility and quota at provisioning and verify actual allocation and Azure Policy compatibility. Verify Ubuntu image availability, required Azure resource provider namespaces, DNS and TLS, registry pulls, secrets, firewall boundaries and restricted admin access. Verify release smoke checks, migration and rollback, restart after deallocation and backup restore.
- **Observability.** Demonstrate health checks, protected logs and diagnostics for the application workers and broker. Record CPU credits, disk and queue behavior during warm-up and sustained tests. Confirm monitoring cost and alerts. See NFR25–NFR28.
- **NFR acceptance.** Run the specified workload on the deployed VM for NFR01–NFR05 and NFR07, define the operating window for NFR06, verify recovery scope against NFR08–NFR10, and assess all-in cloud cost for NFR11. Local functional results and retail estimates do not establish cloud acceptance. [NFR targets and test conditions](../requirements/NFR-Logistics-Delivery-Platform.md)
- **Academic MVP limits.** The VM, disk and broker share one failure domain. Deallocated periods are planned service outages. CPU credits and shared disk I/O bound sustained capacity. Mock Notification supports the academic demonstration. Production high availability and actual customer delivery are outside this release scope.
