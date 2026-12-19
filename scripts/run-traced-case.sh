#!/bin/sh
# Run one traced fix against a local OpenAI-compatible server (llama.cpp on :8080 by default) and capture the Sentry
# envelopes with the local sink. Usage: scripts/run-traced-case.sh <repo dir> <tag>
# Env: MODEL (server alias), BASE_URL, RUNS (output dir, default out/runs), SHUTDOWN_FIXER_TIMEOUT_S.
# With SENTRY_DSN already set, the run goes to Sentry and no local sink is started.
set -eu
repo=$1; tag=$2
runs=${RUNS:-out/runs}
mkdir -p "$runs/traces"
sink=""
if [ -z "${SENTRY_DSN:-}" ]; then
  node bin/shutdown-fixer.mjs trace-sink --port 9000 --out "$runs/traces/$tag.jsonl" > "$runs/sink-$tag.log" 2>&1 &
  sink=$!
  sleep 3
  SENTRY_DSN=http://public@127.0.0.1:9000/1
fi
start=$(date +%s)
SENTRY_DSN=$SENTRY_DSN SHUTDOWN_FIXER_BASE_URL=${BASE_URL:-http://127.0.0.1:8080/v1} SHUTDOWN_FIXER_API_KEY=${SHUTDOWN_FIXER_API_KEY:-local} \
  SHUTDOWN_FIXER_MODEL=${MODEL:?set MODEL to the server alias} \
  node bin/shutdown-fixer.mjs fix "$repo" --out "$runs/$tag" --model env || true
echo "wall_seconds $(( $(date +%s) - start ))"
if [ -n "$sink" ]; then
  sleep 2; kill "$sink"
  node bin/shutdown-fixer.mjs trace-view "$runs/traces/$tag.jsonl"
  node bin/shutdown-fixer.mjs trace-view --totals "$runs/traces/$tag.jsonl"
fi
