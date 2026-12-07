# Logistics & Delivery Platform – Documentation

Bộ tài liệu đặc tả, thiết kế, giao tiếp, dữ liệu, kiểm thử và vận hành của hệ thống Logistics & Delivery Platform.

## 1. Yêu cầu hệ thống

- [Business Requirements Document (BRD)](requirements/BRD-Logistics-Delivery-Platform.md)
- [Functional Requirements Document (FRD)](requirements/FRD-Logistics-Delivery-Platform.md)
- [Non-Functional Requirements (NFR)](requirements/NFR-Logistics-Delivery-Platform.md)
- [Use Case Diagram](requirements/Use-Case-Diagram.md)

### GPS Tracking — Hoàng Linh

- [Tài liệu yêu cầu người dùng (URD)](gps-tracking/URD_GPS_Tracking_Hoang_Linh.md)
- [Đặc tả yêu cầu phần mềm (SRS)](gps-tracking/SRS_GPS_Tracking_Hoang_Linh.md)

## 2. Kiến trúc và thiết kế

- [System Architecture](architecture/System-Architecture.md)
- [UML Sequence Diagrams](architecture/Sequence-Diagrams.md)

## 3. API và Event Contracts

- [API Documentation](api/API-Documentation.md)
- [OpenAPI Specification](api/openapi.yaml)
- [Event Contract](api/event-contract.md)

## 4. Thiết kế dữ liệu

- [Database Design](database/Database-Design.md)
- [Database Schema (DBML)](database/schema.dbml)
- [Entity Relationship Diagram (ERD)](database/erd.png)

## 5. Kiểm thử

- [Test Plan](testing/Test-Plan.md)
- [Test Cases](testing/Test-Cases.md)

## 6. Triển khai và vận hành

- [Deployment Guide](operations/Deployment-Guide.md)
- [Bàn giao GPS/Tracking và tương thích Notification — 07/12/2026](handoffs/GPS-Tracking-Handoff.md)

## 7. Đặc tả theo feature (SDD)

Mỗi feature được mô tả qua ba tài liệu: `requirements.md` (yêu cầu và tiêu chí chấp nhận), `design.md` (thiết kế kỹ thuật), `tasks.md` (công việc triển khai và kiểm chứng).

| Feature | Requirements | Design | Tasks |
|---|---|---|---|
| Shipment Management | [requirements](features/shipment-management/requirements.md) | [design](features/shipment-management/design.md) | [tasks](features/shipment-management/tasks.md) |
| Dispatch | [requirements](features/dispatch/requirements.md) | [design](features/dispatch/design.md) | [tasks](features/dispatch/tasks.md) |
| Shipment Status | [requirements](features/shipment-status/requirements.md) | [design](features/shipment-status/design.md) | [tasks](features/shipment-status/tasks.md) |
| GPS Ingestion | [requirements](features/gps-ingestion/requirements.md) | [design](features/gps-ingestion/design.md) | [tasks](features/gps-ingestion/tasks.md) |
| GPS Processing | [requirements](features/gps-processing/requirements.md) | [design](features/gps-processing/design.md) | [tasks](features/gps-processing/tasks.md) |
| Live Tracking | [requirements](features/live-tracking/requirements.md) | [design](features/live-tracking/design.md) | [tasks](features/live-tracking/tasks.md) |
| Delivery History | [requirements](features/delivery-history/requirements.md) | [design](features/delivery-history/design.md) | [tasks](features/delivery-history/tasks.md) |
| Delivery Exceptions | [requirements](features/delivery-exceptions/requirements.md) | [design](features/delivery-exceptions/design.md) | [tasks](features/delivery-exceptions/tasks.md) |
| Identity & Access | [requirements](features/identity-access/requirements.md) | [design](features/identity-access/design.md) | [tasks](features/identity-access/tasks.md) |
| Outbox Publishing | [requirements](features/outbox-publishing/requirements.md) | [design](features/outbox-publishing/design.md) | [tasks](features/outbox-publishing/tasks.md) |
| Notifications | [requirements](features/notifications/requirements.md) | [design](features/notifications/design.md) | [tasks](features/notifications/tasks.md) |
| ETA Estimation | [requirements](features/eta-estimation/requirements.md) | [design](features/eta-estimation/design.md) | [tasks](features/eta-estimation/tasks.md) |

## 8. Mẫu đặc tả và quy tắc AI Agent

- [Requirements Template](templates/features/requirements.md)
- [Design Template](templates/features/design.md)
- [Tasks Template](templates/features/tasks.md)
- [AI Coding Agent Instructions](../AGENTS.md)
