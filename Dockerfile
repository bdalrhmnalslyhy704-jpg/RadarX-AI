# DHDTech clean-checkout rebuild trigger: refresh source after the Build 224 branch fast-forward.
# DHDTech Build 224 redeploy trigger: rebuild from the latest pinned Build 224 branch tip.
# 2026-12-02 market-data HTTP 451 circuit-breaker and snapshot-cache fail-closed hardening.
# 2026-12-02 explicit deployment validation trigger for the approved Build 224 market-data source policy.
# This trigger follows the complete V5/TCN history-window, tensor-backfill and runtime-contract fixes.
# Keep this Docker context aligned with the current branch; do not ship the earlier TCN image.
# 2026-11-06 redeploy marker: deploy TCN selection-block calibration and split runtime/predictive acceptance gates.
# Use the official Node.js 22 slim image directly. The ECR Public mirror has
# returned 429 Data limit exceeded in CI; this is the equivalent upstream image.
FROM node:22-bookworm-slim

ARG RADARX_BUILD_COMMIT
ARG DHDTECH_BUILD_COMMIT
ARG DHDTECH_GIT_COMMIT_SHA
ARG SOURCE_COMMIT
ARG GIT_COMMIT
ARG GIT_REV
ARG COMMIT_SHA
ARG CI_COMMIT_SHA
ARG SOURCE_VERSION
ARG GITHUB_SHA
ARG RENDER_GIT_COMMIT
ARG VERCEL_GIT_COMMIT_SHA
ARG RAILWAY_GIT_COMMIT_SHA
ARG RADARX_BUILD_BRANCH
ARG DHDTECH_BUILD_BRANCH
ARG DHDTECH_GIT_BRANCH
ARG SOURCE_BRANCH
ARG GIT_BRANCH
ARG BRANCH_NAME
ARG CI_COMMIT_BRANCH
ARG GITHUB_REF_NAME
ARG RENDER_GIT_BRANCH
ARG VERCEL_GIT_COMMIT_REF
ARG RAILWAY_GIT_BRANCH
# trigger DHDTech redeploy: exact Build 224 source guards, readiness and Pre-Move contract checks
# 2026-12-04: source identity attestation image redeploy marker.
# 2026-12-04: accept this commit only after live source fingerprint matches.
# trigger DHDTech redeploy: pin Render Git SHA into image metadata and live API.
# trigger DHDTech redeploy: align the acceptance source gate with the exact Render commit SHA.
# Render rebuild: stage the latest Build 224 image-identity attestation before manual live acceptance.
# Render deployment ordering fix: CI validates this image before post-deploy live acceptance.
# Render redeploy: rebuild image after separating build CI from DHDTech runtime acceptance.
# trigger DHDTech redeploy: synchronize the container image with the exact-SHA acceptance test.

WORKDIR /app

COPY package.json package-lock.json ./
RUN npm ci --omit=dev

COPY phase1/ ./phase1/
COPY phase2/ ./phase2/
# Preserve builder-provided source identity inside the image when supplied.
RUN node --input-type=module -e "import{writeFileSync}from'node:fs';const pick=(...keys)=>keys.map(key=>String(process.env[key]??'').trim()).find(Boolean)||null;const identity={commit:pick('RENDER_GIT_COMMIT','RADARX_BUILD_COMMIT','DHDTECH_BUILD_COMMIT','DHDTECH_GIT_COMMIT_SHA','SOURCE_COMMIT','GIT_COMMIT','GIT_REV','COMMIT_SHA','CI_COMMIT_SHA','SOURCE_VERSION','GITHUB_SHA','VERCEL_GIT_COMMIT_SHA','RAILWAY_GIT_COMMIT_SHA'),branch:pick('RENDER_GIT_BRANCH','RADARX_BUILD_BRANCH','DHDTECH_BUILD_BRANCH','DHDTECH_GIT_BRANCH','SOURCE_BRANCH','GIT_BRANCH','BRANCH_NAME','CI_COMMIT_BRANCH','GITHUB_REF_NAME','VERCEL_GIT_COMMIT_REF','RAILWAY_GIT_BRANCH')};writeFileSync('/app/.build-identity.json',JSON.stringify(identity));"

# Keep SCM-provided revision values available at runtime too. Some container
# builders expose these as build args; others expose them to the running image.
# The runtime identity resolver accepts the same allowlisted names.
ENV RADARX_BUILD_COMMIT="${RADARX_BUILD_COMMIT}" \
    DHDTECH_BUILD_COMMIT="${DHDTECH_BUILD_COMMIT}" \
    DHDTECH_GIT_COMMIT_SHA="${DHDTECH_GIT_COMMIT_SHA}" \
    SOURCE_COMMIT="${SOURCE_COMMIT}" \
    GIT_COMMIT="${GIT_COMMIT}" \
    GIT_REV="${GIT_REV}" \
    COMMIT_SHA="${COMMIT_SHA}" \
    CI_COMMIT_SHA="${CI_COMMIT_SHA}" \
    SOURCE_VERSION="${SOURCE_VERSION}" \
    GITHUB_SHA="${GITHUB_SHA}" \
    RENDER_GIT_COMMIT="${RENDER_GIT_COMMIT}" \
    VERCEL_GIT_COMMIT_SHA="${VERCEL_GIT_COMMIT_SHA}" \
    RAILWAY_GIT_COMMIT_SHA="${RAILWAY_GIT_COMMIT_SHA}" \
    RADARX_BUILD_BRANCH="${RADARX_BUILD_BRANCH}" \
    DHDTECH_BUILD_BRANCH="${DHDTECH_BUILD_BRANCH}" \
    DHDTECH_GIT_BRANCH="${DHDTECH_GIT_BRANCH}" \
    SOURCE_BRANCH="${SOURCE_BRANCH}" \
    GIT_BRANCH="${GIT_BRANCH}" \
    BRANCH_NAME="${BRANCH_NAME}" \
    CI_COMMIT_BRANCH="${CI_COMMIT_BRANCH}" \
    GITHUB_REF_NAME="${GITHUB_REF_NAME}" \
    RENDER_GIT_BRANCH="${RENDER_GIT_BRANCH}" \
    VERCEL_GIT_COMMIT_REF="${VERCEL_GIT_COMMIT_REF}" \
    RAILWAY_GIT_BRANCH="${RAILWAY_GIT_BRANCH}"

LABEL org.opencontainers.image.title="RadarX Build 224" \
      org.opencontainers.image.revision="${GIT_REV}" \
      org.opencontainers.image.source="https://github.com/bdalrhmnalslyhy704-jpg/RadarX-AI"

ENV NODE_ENV=production
ENV RADARX_RADARS_AUTOSTART=true
ENV RADARX_HOST=0.0.0.0
ENV PORT=8787
EXPOSE 8787

# Boot with safe read-only defaults on hosts that provide no environment panel values.
CMD ["sh", "phase2/deploy/dhdtech-entrypoint.sh"]
