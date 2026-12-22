FROM node:22-bookworm-slim AS build

WORKDIR /app
COPY apps/frontend/package*.json ./
RUN npm ci

COPY apps/frontend/ ./
ARG VITE_EXTERNAL_PROVIDERS=enabled
RUN case "$VITE_EXTERNAL_PROVIDERS" in enabled|disabled|azure) ;; *) exit 1 ;; esac && npm run build

FROM nginx:1.30.9-alpine AS runtime
ARG VITE_EXTERNAL_PROVIDERS=enabled
LABEL org.logistics-delivery.external-providers=$VITE_EXTERNAL_PROVIDERS

COPY apps/frontend/nginx.conf /etc/nginx/conf.d/default.conf
COPY --from=build /app/dist /usr/share/nginx/html

EXPOSE 80
HEALTHCHECK --interval=10s --timeout=5s --retries=10 \
  CMD wget --no-verbose --tries=1 --spider http://127.0.0.1/health || exit 1
