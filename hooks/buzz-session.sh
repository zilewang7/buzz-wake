#!/usr/bin/env bash
# SessionStart, synchronous. Two jobs, both in internal-register:
#   1. give later Bash calls `buzz` with this profile's identity, without the
#      private key ever entering the session environment
#      (lib/session-identity.mjs — CLAUDE_ENV_FILE ends up in every command line)
#   2. register the session and hand over anything queued while it was closed
#
# Never fails the session start.
set -uo pipefail

ROOT="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"

exec "$ROOT/bin/buzzwake" internal-register
