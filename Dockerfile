# Build Stage
FROM node:22-alpine AS build

WORKDIR /app

COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci

COPY . .
RUN npm run build

# Production Stage
FROM node:22-alpine

WORKDIR /app

COPY package*.json ./
RUN --mount=type=cache,target=/root/.npm \
    npm ci --omit=dev

COPY --from=build /app/dist ./dist
COPY public ./public
COPY views ./views

# Create a non-root user for security
RUN addgroup -S appgroup && adduser -S appuser -G appgroup
# ffmpeg/ffprobe: optional frame sampling for the clip-caption pipeline.
# Missing binary degrades gracefully to poster-frame-only captions.
RUN apk add --no-cache ffmpeg
# Give the app user writable runtime directories (file logging + the mounted data volume)
RUN mkdir -p /app/logs /app/data && chown -R appuser:appgroup /app/logs /app/data
USER appuser

CMD ["node", "dist/index.js"]
