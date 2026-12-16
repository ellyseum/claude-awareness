# Security

## Reporting a vulnerability

Report vulnerabilities privately through this repository's Security tab ("Report a vulnerability"), not through a public issue. You will get a response within a few business days.

## Scope

The plugin runs `bin/watcher.mjs` from Claude Code hooks. It reads the session transcript path and session id that Claude Code passes on stdin, writes state files under `~/.claude/awareness/`, and makes no network requests.
