#!/bin/bash
# UserPromptSubmit hook — check cache, inject if watcher flagged a change.

set -euo pipefail
command -v jq >/dev/null 2>&1 || exit 0

SESSION_ID=$(jq -r '.session_id // empty')
[ -z "$SESSION_ID" ] && exit 0

CACHE_FILE="$HOME/.claude/awareness/${SESSION_ID}.json"
[ ! -f "$CACHE_FILE" ] && exit 0

# Check processed flag — bail fast if nothing new
[ "$(jq -r '.processed' "$CACHE_FILE")" = "true" ] && exit 0

# Build injection from cache
RESULT=$(jq -r '
  "[awareness] \(.message // "") | Model: \(.model // "?") | Effort: \(.effort // "?") | Context: \((.tokens * 100 / (if .limit > 0 then .limit else 1 end)) | floor)% (\(.limit - .tokens) remaining)"
' "$CACHE_FILE")

# Mark processed
jq '.processed = true' "$CACHE_FILE" > "${CACHE_FILE}.tmp" && mv "${CACHE_FILE}.tmp" "$CACHE_FILE"

[ -n "$RESULT" ] && printf '%s' "{\"hookSpecificOutput\":{\"hookEventName\":\"UserPromptSubmit\",\"additionalContext\":\"$RESULT\"}}"
