#!/bin/bash
# SessionEnd hook — kill watcher, clean up.

set -euo pipefail

INPUT=$(cat)
SESSION_ID=$(printf '%s' "$INPUT" | jq -r '.session_id // empty')

if [ -z "$SESSION_ID" ]; then
  exit 0
fi

CACHE_DIR="$HOME/.claude/awareness"
PID_FILE="$CACHE_DIR/${SESSION_ID}.pid"

# Kill watcher by stored PID
if [ -f "$PID_FILE" ]; then
  PID=$(cat "$PID_FILE")
  kill "$PID" 2>/dev/null || true
  rm -f "$PID_FILE"
fi

# Clean up session files
rm -f "$CACHE_DIR/${SESSION_ID}.json"
rm -f "$CACHE_DIR/${SESSION_ID}.watcher.log"
