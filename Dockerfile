# syntax=docker/dockerfile:1
# Container image for the HydraTrader x402 MCP server (stdio transport).
# Build from the repository root:  docker build -t hydratrader-x402-mcp .
# Run:                            docker run -i --rm hydratrader-x402-mcp
# Optional wallet for paid calls: docker run -i --rm -e X402_PRIVATE_KEY=0x... hydratrader-x402-mcp

FROM node:20-alpine AS build
WORKDIR /app

# Install all dependencies (including devDependencies needed to compile TypeScript).
# --ignore-scripts skips the package "prepare" build, which needs the sources copied below.
COPY package.json package-lock.json ./
RUN npm ci --ignore-scripts

COPY tsconfig.json ./
COPY src ./src
RUN npm run build


FROM node:20-alpine AS runtime
ENV NODE_ENV=production
WORKDIR /app

# Production dependencies only.
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

COPY --from=build /app/dist ./dist
COPY LICENSE README.md ./

# Run as the unprivileged "node" user shipped with the base image.
# HOME=/home/node is writable, so the default config dir (~/.config/hydratrader-x402-mcp) works.
USER node

# Default command starts the stdio MCP server (no arguments = "serve").
CMD ["node", "dist/cli.js"]
