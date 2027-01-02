#!/usr/bin/env bash
set -euo pipefail
lint=$1
regular=(templates/ai-compatibility.yml)
queued=(templates/ai-development.yml templates/ai-reconcile.yml)
for file in .github/workflows/*.yml .github/workflows/*.yaml; do
  [[ -f "$file" ]] || continue
  case "$file" in
    .github/workflows/ai-development.yml|.github/workflows/ai-reconcile.yml|.github/workflows/sync.yml|.github/workflows/self-release.yml) queued+=("$file") ;;
    *) regular+=("$file") ;;
  esac
done
"$lint" "${regular[@]}"
# Only actionlint 1.7.12's unknown concurrency.queue diagnostic. Installation checks the full templates.
"$lint" -ignore '^unexpected key "queue" for "concurrency" section\. expected one of "cancel-in-progress", "group"$' "${queued[@]}"
