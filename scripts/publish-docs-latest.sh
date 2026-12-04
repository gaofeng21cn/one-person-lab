#!/usr/bin/env bash
set -euo pipefail

repo_root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
cd "$repo_root"

if [[ "$(git branch --show-current)" != "main" ]]; then
  echo "Whitepaper publication must be requested from main." >&2
  exit 1
fi
if [[ -n "$(git status --short --untracked-files=no)" ]]; then
  echo "Whitepaper publication requires a clean tracked worktree." >&2
  exit 1
fi
if [[ "$(git rev-parse HEAD)" != "$(git rev-parse origin/main)" ]]; then
  echo "Whitepaper publication requires HEAD == origin/main." >&2
  exit 1
fi
if ! command -v gh >/dev/null 2>&1; then
  echo "GitHub CLI is required to request the approved publication workflow." >&2
  exit 1
fi

echo "Canonical source is ready. Dispatch the owning domain's reusable whitepaper workflow." >&2
exit 2
