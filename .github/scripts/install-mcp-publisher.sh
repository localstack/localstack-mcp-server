#!/usr/bin/env bash
# Downloads mcp-publisher $MCP_PUBLISHER_VERSION into the working directory and verifies its
# Sigstore bundle against the registry's release workflow before extracting it.
# Needs cosign on PATH. Usage: MCP_PUBLISHER_VERSION=v1.8.15 .github/scripts/install-mcp-publisher.sh
set -euo pipefail

if [ "${1:-}" = "--help" ] || [ "${1:-}" = "-h" ]; then
  sed -n '2,4p' "$0" | sed 's/^# \{0,1\}//'
  exit 0
fi

: "${MCP_PUBLISHER_VERSION:?set MCP_PUBLISHER_VERSION to a release tag such as v1.8.15}"
case "$MCP_PUBLISHER_VERSION" in
  v[0-9]*.[0-9]*.[0-9]*) ;;
  *) echo "MCP_PUBLISHER_VERSION must be a release tag (vX.Y.Z), not '$MCP_PUBLISHER_VERSION'" >&2; exit 1 ;;
esac

os="$(uname -s | tr '[:upper:]' '[:lower:]')"
arch="$(uname -m | sed 's/x86_64/amd64/;s/aarch64/arm64/')"
archive="mcp-publisher_${os}_${arch}.tar.gz"
base_url="https://github.com/modelcontextprotocol/registry/releases/download/${MCP_PUBLISHER_VERSION}"

curl --fail --location --silent --show-error --output "$archive" "$base_url/$archive"
curl --fail --location --silent --show-error --output "$archive.sigstore.json" "$base_url/$archive.sigstore.json"
cosign verify-blob \
  --bundle "$archive.sigstore.json" \
  --certificate-identity "https://github.com/modelcontextprotocol/registry/.github/workflows/release.yml@refs/tags/${MCP_PUBLISHER_VERSION}" \
  --certificate-oidc-issuer "https://token.actions.githubusercontent.com" \
  "$archive"
tar xzf "$archive" mcp-publisher
rm -f "$archive" "$archive.sigstore.json"
./mcp-publisher --version
