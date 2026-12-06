#!/usr/bin/env bash
# Restore the previous locally installed Linux release.
set -euo pipefail

if [[ "${1:-}" == --help || "${1:-}" == -h ]]; then
    printf 'Usage: scripts/release-rollback.sh\nRestore the previous release after quitting Codex Web GPT.\n'
    exit 0
fi

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
exec "$script_dir/release-install.sh" --rollback "$@"
