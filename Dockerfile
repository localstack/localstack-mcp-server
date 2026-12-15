# syntax=docker/dockerfile:1

# Every tool version in this image comes from a file Dependabot updates (.github/dependabot.yml):
#   node, terraform        FROM lines below                    (docker)
#   aws-cli (v2)           FROM line below                     (docker)
#   aws-cdk, lstk          docker/tools/npm/package-lock.json  (npm)
#   uv                     FROM line below                     (docker)
#   aws-sam-cli            docker/tools/sam/uv.lock            (uv)
#   snowflake-cli          docker/tools/snowflake/uv.lock      (uv)
#   dockerode & co.        yarn.lock                           (npm, same lock as CI)
# The host-tools stage hands the same terraform, uv and AWS CLI to CI jobs that run on the host.
# Debian packages (python3, git, curl) come with the node image's bookworm base.
# Both node FROM lines must stay identical, and their major must match `node-version` in the
# workflows; src/core/dependency-pins.test.ts checks this.

# The builder only emits platform-independent JS (dist/), so it runs on the build host's
# platform. A multi-arch build then compiles once instead of once per platform under QEMU.
FROM --platform=$BUILDPLATFORM node:22.23.5-bookworm-slim AS builder
WORKDIR /app

COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile
COPY . .
RUN yarn build

# Terraform's official image ships a static binary, so it runs on Debian as well.
FROM hashicorp/terraform:1.17.2 AS terraform

# AWS's official image of the AWS CLI v2. Its installation under /usr/local/aws-cli is
# self-contained (frozen Python, built for an old glibc), so it runs on Debian as well.
# Trimmed here, before the COPYs, so the 35 MB never reach a layer: the per-service examples
# only feed `aws <cmd> help` (which still needs the top-level global_*.rst), and aws_completer
# only shell Tab completion. The models stay uncompressed: this CLI cannot read .json.gz.
FROM amazon/aws-cli:2.39.3 AS awscli
RUN cd /usr/local/aws-cli/v2/current \
 && find dist/awscli/examples -mindepth 1 -maxdepth 1 -type d -exec rm -rf {} + \
 && rm -f dist/aws_completer bin/aws_completer

# uv installs the Python CLIs below; it is mounted at build time and not part of the image.
FROM ghcr.io/astral-sh/uv:0.13.10 AS uv

# Terraform, uv and the AWS CLI for CI jobs that run on the host, at the image's versions
# (.github/actions/host-tools): docker build --target host-tools --output type=local,dest=DIR .
FROM scratch AS host-tools
COPY --from=terraform /bin/terraform /
COPY --from=uv /uv /uvx /
COPY --from=awscli /usr/local/aws-cli/v2/current/ /aws-cli/

FROM node:22.23.5-bookworm-slim AS runtime
ENV DEBIAN_FRONTEND=noninteractive \
    PYTHONDONTWRITEBYTECODE=1 \
    UV_PYTHON_DOWNLOADS=0 \
    UV_LINK_MODE=copy

# python3 and python3-pip also serve `sam build` for Python functions (Debian's Python 3.11;
# other Python runtimes need `sam build --use-container`). mandoc renders `aws … help`.
RUN set -eux; \
    apt-get update; \
    apt-get install -y --no-install-recommends ca-certificates curl unzip git \
      python3 python3-pip python3-venv mandoc; \
    apt-get clean; \
    rm -rf /var/lib/apt/lists/*

COPY --from=terraform /bin/terraform /usr/local/bin/terraform
RUN terraform version

# `lstk aws` runs this CLI for the AWS client tool and the deployer's CloudFormation actions.
COPY --from=awscli /usr/local/aws-cli/v2/current/ /usr/local/aws-cli/
RUN ln -s /usr/local/aws-cli/bin/aws /usr/local/bin/aws \
 && aws --version

# SAM CLI and Snowflake CLI each get their own venv from their own uv project: they pin
# conflicting `rich` versions, so one environment cannot hold both. uv verifies every package
# against the hashes in uv.lock, and --no-build refuses anything that would need a compiler.
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    --mount=type=cache,target=/root/.cache/uv \
    --mount=type=bind,source=docker/tools/sam,target=/tmp/tools/sam \
    UV_PROJECT_ENVIRONMENT=/opt/aws-sam-cli \
      uv sync --project /tmp/tools/sam --locked --no-install-project --no-build \
        --python /usr/bin/python3 \
 && find /opt/aws-sam-cli/lib -type d \( -name tests -o -name test \) -prune -exec rm -rf '{}' + \
 && ln -s /opt/aws-sam-cli/bin/sam /usr/local/bin/sam \
 && sam --version

RUN --mount=from=uv,source=/uv,target=/bin/uv \
    --mount=type=cache,target=/root/.cache/uv \
    --mount=type=bind,source=docker/tools/snowflake,target=/tmp/tools/snowflake \
    UV_PROJECT_ENVIRONMENT=/opt/snowflake-cli \
      uv sync --project /tmp/tools/snowflake --locked --no-install-project --no-build \
        --python /usr/bin/python3 \
 && find /opt/snowflake-cli/lib -type d \( -name tests -o -name test \) -prune -exec rm -rf '{}' + \
 && ln -s /opt/snowflake-cli/bin/snow /usr/local/bin/snow \
 && snow --version

# The Azure CLI for localstack-azure-client, on the image's python3 from its own uv project
# rather than Microsoft's apt package (a second Python plus bytecode, about twice the size). No
# bytecode is compiled here: `az` writes it on first use of each module, while the container
# runs. Microsoft's own packages also drop the SDKs' async clients (aio), which az never imports.
RUN --mount=from=uv,source=/uv,target=/bin/uv \
    --mount=type=cache,target=/root/.cache/uv \
    --mount=type=bind,source=docker/tools/azure,target=/tmp/tools/azure \
    UV_PROJECT_ENVIRONMENT=/opt/azure-cli \
      uv sync --project /tmp/tools/azure --locked --no-install-project --no-build \
        --python /usr/bin/python3 \
 && find /opt/azure-cli/lib -type d \( -name tests -o -name test \) -prune -exec rm -rf '{}' + \
 && find /opt/azure-cli/lib/python3.11/site-packages/azure/mgmt -type d -name aio -prune -exec rm -rf '{}' + \
 && ln -s /opt/azure-cli/bin/az /usr/local/bin/az \
 && az version

# lstk wraps the AWS CLI, terraform, cdk, and sam. aws-cdk >= 2.1138 honors the
# CDK_S3_FORCE_PATH_STYLE that lstk sets, so S3 assets reach host.docker.internal path-style.
COPY docker/tools/npm/package.json docker/tools/npm/package-lock.json /opt/image-tools/npm/
RUN npm ci --prefix /opt/image-tools/npm --omit=dev --ignore-scripts --no-audit --no-fund \
 && npm cache clean --force
ENV PATH="/opt/image-tools/npm/node_modules/.bin:${PATH}"
RUN lstk --version && cdk --version

# The server's runtime dependencies (dockerode and its native-optional ssh2) come from the
# same yarn.lock CI tests with, installed for the target platform.
WORKDIR /app
COPY package.json yarn.lock ./
RUN yarn install --frozen-lockfile --production --ignore-scripts --non-interactive \
 && yarn cache clean
COPY --from=builder /app/dist ./dist

# Each tool layer checks its own version above, so this step only checks the per-commit files
# and stays cheap when the tool layers come from cache.
RUN set -eux; \
    node dist/cli.js version; \
    node -e "require('dockerode'); console.log('dockerode ok')"

LABEL org.opencontainers.image.title="LocalStack MCP Server" \
      org.opencontainers.image.description="Self-contained MCP server for managing LocalStack" \
      org.opencontainers.image.source="https://github.com/localstack/localstack-mcp-server" \
      org.opencontainers.image.licenses="Apache-2.0"

ENTRYPOINT ["node", "dist/cli.js"]
