# Hosted MCP server (Streamable HTTP + OAuth) for ipv.rent.
# Build from the repository root:  docker build -f deploy/Dockerfile -t ipvrent-mcp .
# No secret enters the image: MCP_TOKEN_SECRET and the rest come from the environment at run time.

# Pinned by digest (the multi-arch index), so a rebuild runs the base it was reviewed with. To move to
# a newer Node 22: docker buildx imagetools inspect node:22-alpine, and replace the digest.
ARG NODE_IMAGE=node:22-alpine@sha256:4e5e4d771c83a7427bf92fa7706b43a3bb0e0374ff2583319a4af2e46e05e694

FROM ${NODE_IMAGE} AS build
WORKDIR /src
COPY package.json package-lock.json ./
# --ignore-scripts: `prepare` would build before the sources are copied in.
RUN npm ci --ignore-scripts
COPY tsconfig.json ./
COPY src ./src
RUN npm run build

FROM ${NODE_IMAGE} AS deps
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --omit=dev --ignore-scripts && npm cache clean --force

FROM ${NODE_IMAGE}
ENV NODE_ENV=production \
    MCP_PORT=8080
WORKDIR /app
# Owned by root and read-only for the runtime user: the process cannot rewrite its own code.
COPY --from=deps /src/node_modules ./node_modules
COPY --from=build /src/dist ./dist
COPY package.json ./
# The one writable place (MCP_STATE_DIR). A named volume mounted here takes over this owner.
RUN mkdir /data && chown node:node /data && chmod 700 /data
USER node
EXPOSE 8080
HEALTHCHECK --interval=30s --timeout=5s --start-period=10s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.MCP_PORT||8080)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "dist/http/main.js"]
