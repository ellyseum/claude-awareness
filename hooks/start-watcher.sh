#!/bin/bash
# Async hook — spawns the JSONL watcher.

set -euo pipefail
command -v jq >/dev/null 2>&1 || exit 0

PLUGIN_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
CACHE_DIR="$HOME/.claude/awareness"

INPUT=$(cat)
read -r SESSION_ID TRANSCRIPT MODEL < <(jq -r '[.session_id, .transcript_path, .model] | @tsv' <<< "$INPUT")

[ -z "$SESSION_ID" ] || [ -z "$TRANSCRIPT" ] && exit 0

CACHE_FILE="$CACHE_DIR/${SESSION_ID}.json"
[[ "$MODEL" == *"[1m]"* ]] && CONTEXT_LIMIT=966000 || CONTEXT_LIMIT=166000

nohup "$PLUGIN_ROOT/bin/watcher.sh" "$TRANSCRIPT" "$CACHE_FILE" "$CONTEXT_LIMIT" \
  > "$CACHE_DIR/${SESSION_ID}.watcher.log" 2>&1 &
echo $! > "$CACHE_DIR/${SESSION_ID}.pid"
