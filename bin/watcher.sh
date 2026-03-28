#!/bin/bash
# JSONL watcher — background tail -f, updates cache on meaningful changes.

set -euo pipefail

TRANSCRIPT="$1"
CACHE_FILE="$2"
CONTEXT_LIMIT="$3"

# Wait for JSONL file to exist (async hook may fire before Claude creates it)
for i in $(seq 1 30); do
  [ -f "$TRANSCRIPT" ] && break
  sleep 0.5
done
[ ! -f "$TRANSCRIPT" ] && exit 1

warned_75=false
warned_90=false

# Read initial state from cache
read -r last_tokens last_model last_effort < <(jq -r '[.tokens, .model, .effort] | @tsv' "$CACHE_FILE" 2>/dev/null)

write_cache() {
  jq -n \
    --argjson processed false \
    --arg message "$1" \
    --arg model "$last_model" \
    --arg effort "$last_effort" \
    --argjson tokens "$last_tokens" \
    --argjson limit "$CONTEXT_LIMIT" \
    --arg timestamp "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '$ARGS.named' > "${CACHE_FILE}.tmp" && mv "${CACHE_FILE}.tmp" "$CACHE_FILE"
}

tail -n0 -f "$TRANSCRIPT" | while IFS= read -r line; do
  [ -z "$line" ] && continue

  line_type=$(jq -r '.type // empty' <<< "$line" 2>/dev/null) || continue

  case "$line_type" in
    assistant)
      tokens=$(jq -r '.message.usage | ((.cache_read_input_tokens // 0) + (.cache_creation_input_tokens // 0) + (.input_tokens // 0)) | select(. > 0)' <<< "$line" 2>/dev/null)
      if [ -n "$tokens" ] && [ "$tokens" -gt 0 ] 2>/dev/null; then
        last_tokens=$tokens
        if [ "$CONTEXT_LIMIT" -gt 0 ]; then
          pct=$(( last_tokens * 100 / CONTEXT_LIMIT ))
          if [ "$pct" -ge 90 ] && [ "$warned_90" = false ]; then
            warned_90=true
            write_cache "Context at ${pct}% — consider compacting"
          elif [ "$pct" -ge 75 ] && [ "$warned_75" = false ]; then
            warned_75=true
            write_cache "Context at ${pct}%"
          fi
        fi
      fi
      ;;

    user)
      content=$(jq -r '.message.content | if type == "array" then (.[] | select(.type == "text") | .text) // "" elif type == "string" then . else "" end' <<< "$line" 2>/dev/null)
      changed=false

      if grep -q '<command-name>/model</command-name>' <<< "$content"; then
        new_model=$(grep -oP '<command-args>\K[^<]+' <<< "$content" || true)
        if [ -n "$new_model" ] && [ "$new_model" != "$last_model" ]; then
          last_model="$new_model"
          [[ "$new_model" == *"[1m]"* ]] && CONTEXT_LIMIT=966000 || CONTEXT_LIMIT=166000
          warned_75=false; warned_90=false; changed=true
        fi
      fi

      if grep -q '<command-name>/effort</command-name>' <<< "$content"; then
        new_effort=$(grep -oP '<command-args>\K[^<]+' <<< "$content" || true)
        if [ -n "$new_effort" ] && [ "$new_effort" != "$last_effort" ]; then
          last_effort="$new_effort"
          changed=true
        fi
      fi

      [ "$changed" = true ] && write_cache "Settings changed"
      ;;

    system)
      subtype=$(jq -r '.subtype // empty' <<< "$line" 2>/dev/null)
      if [ "$subtype" = "compact_boundary" ]; then
        warned_75=false; warned_90=false
        write_cache "Context compacted"
      fi
      ;;
  esac
done
