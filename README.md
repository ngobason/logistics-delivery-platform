
# Logistics & Delivery Platform

Cloud Application Development – Project 2

## Overview

Production-oriented MVP for shipment management,
driver dispatching and near-real-time delivery tracking.

## Architecture

Hybrid Modular Monolith Core + Event-Driven Workers.

## Technology Stack

- Backend: Node.js, TypeScript, Express
- Frontend: React, TypeScript
- Database: PostgreSQL / PostGIS
- Cache & Geospatial: Redis Geo
- Message Broker: RabbitMQ
- Infrastructure: Docker Compose, AWS EC2
- Real-time Tracking: SSE

## Project Structure

- `apps/` – Application source code
- `database/` – Database schema and migrations
- `docs/` – Shared technical documentation
- `infra/` – Infrastructure configuration