# claude-awareness

[![quality](https://github.com/ellyseum/claude-awareness/actions/workflows/quality.yml/badge.svg)](https://github.com/ellyseum/claude-awareness/actions/workflows/quality.yml)
[![License: MIT](https://img.shields.io/github/license/ellyseum/claude-awareness)](LICENSE)
[![Node 22](https://img.shields.io/badge/node-22-brightgreen)](.nvmrc)

A Claude Code plugin that tells the model how full its context window is and what time it is. A background watcher tails the session transcript, sums token usage, and a `UserPromptSubmit` hook injects a one-line status (`[awareness] context: 142k/200k 14:05`) at most every two minutes, with warnings at 90% and 95% of the window.

## How it works

| Hook | Command | Effect |
|------|---------|--------|
| `SessionStart` | `watcher.mjs --init` | Resolves the model and its context limit (200k, or 1M for `[1m]` models), creates the per-session cache, injects a one-time notice. |
| `SessionStart` | `watcher.mjs --start-watcher` | Starts a detached watcher that follows the transcript JSONL and keeps the cache current. |
| `UserPromptSubmit` | `watcher.mjs --inject` | Adds the status line to the conversation when the interval has elapsed or a warning threshold is crossed. |

State lives in `~/.claude/awareness/`, keyed by session id and Claude process id. The watcher removes its files when the session ends. On resumed sessions the model id is not provided by the hook, so the plugin asks the model to report it once with a `[model:<id>]` tag.

## Install

```bash
git clone https://github.com/ellyseum/claude-awareness.git
claude --plugin-dir ./claude-awareness
```

## Requirements

- Node.js 22
- macOS or Linux: the watcher locates the Claude process with `ps`

## Files

| Path | Purpose |
|------|---------|
| `.claude-plugin/plugin.json` | Plugin manifest |
| `hooks/hooks.json` | Hook registration |
| `bin/watcher.mjs` | Hook entry point and transcript watcher |

## License

MIT. See [LICENSE](LICENSE).

Built by [Ellyseum](https://github.com/ellyseum). This repository does not accept outside contributions; issues are welcome.
