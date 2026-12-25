#!/usr/bin/env bash
# Install the hash-pinned OCI CLI with none of the job's secrets in the
# environment: no dependency's install-time code may see OCI_CLI_KEY_CONTENT
# or any other secret a job exposes through `env:`. Wheels only, so no
# setup.py runs at all.
set -euo pipefail

reqs="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)/requirements/oci-cli.txt"
mapfile -t pip_env < <(env | grep -E '^PIP_[A-Z_]+=' || true)

env -i PATH="$PATH" HOME="$HOME" "${pip_env[@]}" \
  pip install --quiet --require-hashes --only-binary=:all: -r "$reqs"

oci --version
