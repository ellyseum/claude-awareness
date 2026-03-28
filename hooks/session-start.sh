#!/bin/bash
# SessionStart hook — initialize cache from model/settings/JSONL cold scan.

set -euo pipefail
command -v jq >/dev/null 2>&1 || exit 0

CACHE_DIR="$HOME/.claude/awareness"
mkdir -p "$CACHE_DIR"

INPUT=$(cat)
read -r SESSION_ID MODEL TRANSCRIPT < <(jq -r '[.session_id, .model, .transcript_path] | @tsv' <<< "$INPUT")

[ -z "$SESSION_ID" ] || [ -z "$TRANSCRIPT" ] && exit 0

CACHE_FILE="$CACHE_DIR/${SESSION_ID}.json"

# Context limit from model string
[[ "$MODEL" == *"[1m]"* ]] && CONTEXT_LIMIT=966000 || CONTEXT_LIMIT=166000

# Effort from settings
EFFORT=$(jq -r '.effortLevel // "high"' "$HOME/.claude/settings.json" 2>/dev/null || echo "high")

# Cold start: scan JSONL backwards for current state
TOKENS=0
if [ -f "$TRANSCRIPT" ] && [ -s "$TRANSCRIPT" ]; then
  TOKENS=$(tac "$TRANSCRIPT" | while IFS= read -r line; do
    read -r type subtype < <(jq -r '[.type, .subtype] | @tsv' <<< "$line" 2>/dev/null) || continue
    [ "$type" = "system" ] && [ "$subtype" = "compact_boundary" ] && break
    if [ "$type" = "assistant" ]; then
      jq -r '.message.usage | ((.cache_read_input_tokens // 0) + (.cache_creation_input_tokens // 0) + (.input_tokens // 0)) | select(. > 0)' <<< "$line" 2>/dev/null && break
    fi
  done)
  [ -z "$TOKENS" ] && TOKENS=0

  # Latest model/effort from slash command injects
  tac "$TRANSCRIPT" | while IFS= read -r line; do
    type=$(jq -r '.type' <<< "$line" 2>/dev/null) || continue
    [ "$type" = "system" ] && subtype=$(jq -r '.subtype' <<< "$line" 2>/dev/null) && [ "$subtype" = "compact_boundary" ] && break
    if [ "$type" = "user" ]; then
      content=$(jq -r '.message.content | if type == "array" then (.[] | select(.type == "text") | .text) // "" elif type == "string" then . else "" end' <<< "$line" 2>/dev/null)
      if grep -q '<command-name>/model</command-name>' <<< "$content"; then
        MODEL=$(grep -oP '<command-args>\K[^<]+' <<< "$content") && break
      fi
    fi
  done

  tac "$TRANSCRIPT" | while IFS= read -r line; do
    type=$(jq -r '.type' <<< "$line" 2>/dev/null) || continue
    [ "$type" = "system" ] && subtype=$(jq -r '.subtype' <<< "$line" 2>/dev/null) && [ "$subtype" = "compact_boundary" ] && break
    if [ "$type" = "user" ]; then
      content=$(jq -r '.message.content | if type == "array" then (.[] | select(.type == "text") | .text) // "" elif type == "string" then . else "" end' <<< "$line" 2>/dev/null)
      if grep -q '<command-name>/effort</command-name>' <<< "$content"; then
        EFFORT=$(grep -oP '<command-args>\K[^<]+' <<< "$content") && break
      fi
    fi
  done
fi

# Write initial cache
jq -n \
  --argjson processed false \
  --arg message "Session started" \
  --arg model "$MODEL" \
  --arg effort "$EFFORT" \
  --argjson tokens "$TOKENS" \
  --argjson limit "$CONTEXT_LIMIT" \
  --arg transcript "$TRANSCRIPT" \
  --arg timestamp "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
  '$ARGS.named' > "$CACHE_FILE"
