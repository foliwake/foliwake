# Linux test runner image (merge preparation, 2026-10-20). Pinned by digest:
# - the official Playwright image matching the repo's playwright-core 1.64.1
#   (Ubuntu 24.04 noble, Node 24, bundled Chromium 1248 in /ms-playwright);
# - the Docker CLI 29.4.0 (+ compose/buildx plugins) from the official image,
#   used only by the run that mounts the host Docker socket;
# - pnpm 10.33.0 (package.json "packageManager") through corepack;
# - rsync 3.2.7-1ubuntu1.5 (Ubuntu noble), used by test/tools/linux-test-runner.test.js
#   to run tools/linux-test/run.sh against a stub docker.
FROM mcr.microsoft.com/playwright:v1.64.1-noble@sha256:7852dc5a7d72f5fe458a597d690f6c42fbc8e9e26ddfa95f8e6ef552558d9bbf
COPY --from=docker:29.4.0-cli@sha256:2efe7c8e806b35050def6ba1ba0ddad67b521a0a6d37f4910b3d88f11b495d03 /usr/local/bin/docker /usr/local/bin/docker
COPY --from=docker:29.4.0-cli@sha256:2efe7c8e806b35050def6ba1ba0ddad67b521a0a6d37f4910b3d88f11b495d03 /usr/local/libexec/docker/cli-plugins /usr/local/libexec/docker/cli-plugins
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 COREPACK_HOME=/opt/corepack
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate && chmod -R a+rX /opt/corepack && pnpm --version
RUN apt-get update && apt-get install -y --no-install-recommends rsync=3.2.7-1ubuntu1.5 && rm -rf /var/lib/apt/lists/*
