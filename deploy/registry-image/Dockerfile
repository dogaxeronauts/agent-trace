# syntax=docker/dockerfile:1.7
#
# agent-trace package registry: the npm and PyPI SDK packages and the Claude Code /
# Cursor plugins baked into one read-only image. Build from the atf root:
#
#   docker build -f deploy/registry-image/Dockerfile -t rotaengine/agent-trace-registry:<version> .
#   (or: npm run image)

ARG NODE_IMAGE=node:22-alpine
ARG PYTHON_IMAGE=python:3.12-alpine

# ── 1. npm package: install, test, pack ─────────────────────────────────────
FROM ${NODE_IMAGE} AS npm
WORKDIR /src
COPY package.json package-lock.json ./
RUN npm ci --no-audit --no-fund
COPY tsconfig.json README.md ./
COPY src ./src
COPY test ./test
COPY ui ./ui
COPY hooks ./hooks
COPY plugins ./plugins
COPY docs ./docs
COPY scripts ./scripts
COPY packages/python/src/agent_trace.pth ./packages/python/src/agent_trace.pth
RUN npm test \
 && node scripts/build-plugin.mjs \
 && mkdir -p /out \
 && npm pack --pack-destination /out \
 && ls -l /out

# ── 2. Python package: wheel + sdist, verify the auto-activation .pth ───────
FROM ${PYTHON_IMAGE} AS pypi
WORKDIR /src
RUN pip install --no-cache-dir --disable-pip-version-check build==1.2.2
COPY packages/python ./
RUN python -m build --outdir /out . \
 && python - <<'PY'
import glob, zipfile
wheels = glob.glob("/out/*.whl")
assert len(wheels) == 1, wheels
names = zipfile.ZipFile(wheels[0]).namelist()
assert "agent_trace.pth" in names, "agent_trace.pth missing from the wheel"
print("wheel ok:", wheels[0])
PY

# ── 3. Runtime: the registry server and the packages, nothing else ──────────
FROM ${NODE_IMAGE}
ARG VERSION=0.0.0
LABEL org.opencontainers.image.title="agent-trace-registry" \
      org.opencontainers.image.description="Read-only npm + PyPI registry serving the RotaEngine agent-trace SDKs" \
      org.opencontainers.image.version="${VERSION}" \
      org.opencontainers.image.vendor="RotaEngine"
WORKDIR /app
COPY --from=npm /src/dist/src/registry/ ./
RUN printf '{"type":"module"}\n' > package.json
COPY --from=npm /out/ /srv/packages/
COPY --from=pypi /out/ /srv/packages/
COPY --from=npm /src/dist-plugins/ /srv/plugins/
ENV NODE_ENV=production \
    REGISTRY_HOST=0.0.0.0 \
    REGISTRY_PORT=4874 \
    REGISTRY_PACKAGES=/srv/packages \
    REGISTRY_PLUGINS=/srv/plugins
USER node
EXPOSE 4874
HEALTHCHECK --interval=30s --timeout=3s --start-period=5s --retries=3 \
  CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.REGISTRY_PORT||4874)+'/healthz').then(r=>process.exit(r.ok?0:1),()=>process.exit(1))"]
CMD ["node", "/app/main.js"]
