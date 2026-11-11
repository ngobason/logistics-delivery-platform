FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY apps/frontend/package*.json ./
RUN npm ci

COPY apps/frontend/ ./
RUN npm run build

FROM nginx:1.27-alpine AS runtime

COPY apps/frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80
HEALTHCHECK --interval=10s --timeout=5s --retries=10 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1/health || exit 1
