# Foliwake in one container: `foliwake server` serves the dashboard, the API (CLI login),
# live and preview sites on ONE port (8080), and keeps everything in /data (configuration,
# accounts, generated secrets, the filesystem store, site code and state). Build context: the
# repository root.
#
#   docker build -f deploy/docker/Dockerfile -t foliwake .
#   docker run -d --name foliwake -p 8080:8080 -v foliwake:/data foliwake
#   docker logs foliwake          # ready at http://localhost:8080/ + the owner's one-time sign-in link
#
# Settings: environment variables (website/guide/docker-installation.md). Published by
# .github/workflows/docker-image.yml to ghcr.io/foliwake/foliwake.
#
# Reproducibility: the base image is pinned by index digest (multi-arch),
# pnpm by version, npm dependencies by pnpm-lock.yaml (--frozen-lockfile) and
# Debian packages by version. Nothing here needs credentials or network access
# beyond the public registries, and no secret is ever copied into a layer.
# There is no dependency on earlier foliwake-demo-* images.
ARG NODE_IMAGE=node:22.22.2-bookworm-slim@sha256:9f6d5975c7dca860947d3915877f85607946403fc55349f39b4bc3688448bb6e

# ---------------------------------------------------------------- build
FROM ${NODE_IMAGE} AS build
ENV COREPACK_ENABLE_DOWNLOAD_PROMPT=0 CI=1
RUN corepack enable && corepack prepare pnpm@10.33.0 --activate
WORKDIR /src
# The first-party connectors are pnpm workspace packages (pnpm-workspace.yaml):
# the engine depends on them, so the install links node_modules/@foliwake/<p>
# and installs each connector's own dependencies and its `foliwake` peer.
# The library packages (packages/*, LIBRARY_PACKAGES in src/bootstrap/stamp.js)
# are workspace packages too, compiled by `pnpm build` (tools/build.mjs) before the engine.
COPY package.json pnpm-lock.yaml pnpm-workspace.yaml ./
COPY plugins plugins
COPY packages packages
RUN pnpm install --frozen-lockfile
COPY tsconfig.json tsconfig.types.json ./
COPY tools/build.mjs tools/build.mjs
COPY src src
COPY admin-ui admin-ui
RUN pnpm build
# Production dependencies only, from the same lockfile.
# The library packages the engine runs with (ENGINE_LIBRARIES in src/bootstrap/stamp.js,
# the one list its freshness check requires; the app packages such as @foliwake/server come from npm)
# ship as built (package.json, dist/ with stamp and artifact manifest, LICENSE, README;
# no sources), copied BEFORE the install so pnpm links /prod/node_modules/@foliwake/<package>
# to them. The list is written to a file first, so a failure to compute it fails the build,
# and a failed copy of any package stops the loop (`|| exit 1`).
RUN node --input-type=module -e 'const { ENGINE_LIBRARIES, ROOT, packageDir } = await import("/src/src/bootstrap/stamp.js"); \
      const { relative } = await import("node:path"); \
      for (const library of ENGINE_LIBRARIES) console.log(relative(ROOT, packageDir(library)));' > /tmp/engine-libraries \
 && mkdir -p /prod/packages && cp -R package.json pnpm-lock.yaml pnpm-workspace.yaml plugins /prod/ \
 && for library in $(cat /tmp/engine-libraries); do \
      mkdir -p /prod/$library || exit 1; \
      cp -R $library/package.json $library/dist $library/LICENSE $library/README.md /prod/$library/ || exit 1; \
    done \
 && rm -rf /prod/plugins/*/node_modules && cd /prod && pnpm install --prod --frozen-lockfile

# ---------------------------------------------------------------- runtime
FROM ${NODE_IMAGE} AS runtime
ARG GIT_VERSION=1:2.39.5-0+deb12u3
ARG TINI_VERSION=0.19.0-1+b3
ARG CA_VERSION=20250419~deb12u2
ARG AGE_VERSION=1.1.1-1+b3
# git: code releases are captured from a local commit (src/publish/git.ts).
# age: copies of a backup are encrypted before they leave the server (src/server/backup/remote/age.ts).
RUN apt-get update \
 && apt-get install -y --no-install-recommends \
      git=${GIT_VERSION} tini=${TINI_VERSION} ca-certificates=${CA_VERSION} age=${AGE_VERSION} \
 && rm -rf /var/lib/apt/lists/*
WORKDIR /app
# Runtime layout without TypeScript sources: no tsconfig.json, so the launcher
# runs dist/ as built (src/bootstrap/stamp.js "runtime layout").
COPY --from=build /prod/node_modules node_modules
# Connector packages with the links pnpm made (plugins/<p>/node_modules).
COPY --from=build /prod/plugins plugins
# The library packages: the targets of node_modules/@foliwake/<package>.
COPY --from=build /prod/packages packages
COPY --from=build /src/dist dist
COPY package.json ./
COPY src/bootstrap src/bootstrap
COPY src/cli/foliwake.js src/cli/foliwake.js
COPY src/cdn/setup.js src/cdn/setup.js
COPY config/varnish config/varnish
# What the engine gives to site code (package.json "files"): every code release writes site-kit/
# (block-kit.js, lit-html) into the release. test/deploy/docker-package.test.js checks the list.
COPY site-kit site-kit
# The engine's default plugin registry (found next to package.json), the same
# file every installation method uses: {"shipped": id} entries, resolved from
# /app/node_modules wherever an explicit FOLIWAKE_PLUGINS file lives. The
# Apache-2.0 text (each plugins/<p> carries its own copy).
COPY foliwake.plugins.json LICENSE ./
COPY deploy/docker/bin/ /usr/local/bin/
# /data: a command run as another user (docker run --user) may see that there is no configuration in an empty one.
# `foliwake server` makes it 0700 at every start, before it writes anything.
RUN chmod 0755 /usr/local/bin/foliwake \
 && mkdir -p /data && chown node:node /data && chmod 0711 /data \
 && mkdir -p /varnish && chown node:node /varnish && chmod 0700 /varnish \
 && foliwake source plugins --json > /tmp/plugins.json \
 && node -e 'const r=JSON.parse(require("fs").readFileSync("/tmp/plugins.json","utf8"));const ids=(r.plugins||[]).map(p=>p.id);if((r.problems||[]).length){console.error("plugin registry problems:",JSON.stringify(r.problems));process.exit(1)}for(const id of ["drupal","git-markdown","google-docs","google-drive-markdown","local-markdown"]) if(!ids.includes(id)){console.error("plugin missing:",id);process.exit(1)}' \
 && rm /tmp/plugins.json \
 # The launcher (src/cli/foliwake.js, run by bin/foliwake) refuses a stale build: none here.
 && node --input-type=module -e 'const p=await import("@foliwake/origin/server");const e=await import("/app/dist/origin/server.js");if(e.readGrants!==p.readGrants||e.createOrigin!==p.createOrigin){console.error("two origin modules");process.exit(1)}' \
 && node --input-type=module -e 'const p=await import("@foliwake/versioned-repository/store");const e=await import("/app/dist/store/errors.js");if(e.StoreError!==p.StoreError){console.error("two StoreError classes");process.exit(1)}const s3=await import("@foliwake/versioned-repository/store/s3");const a=await import("/app/dist/store/s3.js");if(a.createS3Store!==s3.createS3Store){console.error("two S3 adapters");process.exit(1)}const {staleReason}=await import("/app/src/bootstrap/stamp.js");const r=staleReason();if(r){console.error("engine refused:",r);process.exit(1)}'
# Every file a code release takes from the engine (site-kit/: the block kit, lit-html) is where the
# engine reads it; the list comes from dist/blocks/site-kit.js. The script is mounted, not copied.
RUN --mount=type=bind,source=deploy/docker/check-engine-files.mjs,target=/tmp/check-engine-files.mjs \
    node /tmp/check-engine-files.mjs /app/dist/blocks/site-kit.js
# The default configuration of the commands that run in the container; FOLIWAKE_CONFIG stays free for the user.
ENV NODE_ENV=production NODE_NO_WARNINGS=1 \
    FOLIWAKE_DATA_DIR=/data \
    FOLIWAKE_DEFAULT_CONFIG=/data/foliwake.config.json \
    FOLIWAKE_LISTEN_HOST=0.0.0.0 \
    FOLIWAKE_PORT=8080 \
    FOLIWAKE_PUBLIC_ORIGIN=http://localhost:8080
# Which build of the engine this is: version.json and the same values as labels. The official workflow gives these
# arguments (tools/engine-identity.mjs); without them the image is a development build that claims no commit and no
# position. They prove nothing: whoever builds an image can give any value. They change with every commit, so they
# come after every layer that a cache can keep.
ARG ENGINE_KIND=development
ARG ENGINE_COMMIT=
ARG ENGINE_POSITION=
ARG ENGINE_RELEASE=
ARG ENGINE_RELEASE_POSITION=
LABEL dev.foliwake.engine.kind="${ENGINE_KIND}" \
      dev.foliwake.engine.commit="${ENGINE_COMMIT}" \
      dev.foliwake.engine.position="${ENGINE_POSITION}" \
      dev.foliwake.engine.release="${ENGINE_RELEASE}" \
      dev.foliwake.engine.release-position="${ENGINE_RELEASE_POSITION}"
RUN --mount=type=bind,source=deploy/docker/write-version.mjs,target=/tmp/write-version.mjs \
    node /tmp/write-version.mjs /app && foliwake --version
USER node
VOLUME ["/data"]
EXPOSE 8080
# Any HTTP answer is healthy (the bare address answers 404 "Unknown host").
HEALTHCHECK --interval=30s --timeout=5s --start-period=30s CMD ["node", "-e", "fetch('http://127.0.0.1:'+(process.env.FOLIWAKE_PORT||8080)+'/').then(()=>process.exit(0),()=>process.exit(1))"]
ENTRYPOINT ["tini", "--", "foliwake"]
CMD ["server"]
