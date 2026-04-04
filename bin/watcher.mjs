#!/usr/bin/env node
/**
 * claude-awareness — context awareness for Claude Code sessions
 *
 * Single entry point for all hook operations:
 *   --init          Read stdin (hook JSON), init cache + return nothing
 *   --start-watcher Read stdin (hook JSON), spawn watcher in background
 *   --inject        Read stdin (hook JSON), return additionalContext if pending
 *   --cleanup       Read stdin (hook JSON), kill watcher + clean up
 *   --watch <transcript> <cache> <limit>  Long-running JSONL watcher (internal)
 */

import {
  readFileSync, writeFileSync, renameSync, unlinkSync,
  existsSync, statSync, openSync, readSync, closeSync, mkdirSync,
} from 'node:fs';
import { spawn } from 'node:child_process';
import { homedir } from 'node:os';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';
import { execSync } from 'node:child_process';

const __filename = fileURLToPath(import.meta.url);
const CACHE_DIR = join(homedir(), '.claude', 'awareness');
const PERIODIC_MIN = 2;
const PERIODIC_MS = PERIODIC_MIN * 60 * 1000;

// --- Utilities ---

function findClaudePid() {
  // Walk up process tree from current process to find the claude/node parent
  try {
    let pid = process.ppid;
    for (let i = 0; i < 10; i++) {
      const info = execSync(`ps -o ppid=,comm= -p ${pid} 2>/dev/null`, { encoding: 'utf8' }).trim();
      const [ppid, comm] = info.split(/\s+/, 2);
      if (comm === 'claude' || (comm === 'node' && i > 0)) return pid;
      pid = parseInt(ppid);
      if (!pid || pid <= 1) break;
    }
  } catch {}
  return null;
}

function isLargeModel(model) {
  if (!model) return null;
  return model.toLowerCase().includes('[1m]');
}

function contextLimit(model) {
  const large = isLargeModel(model);
  if (large === true) return 966000;
  if (large === false) return 166000;
  return 0; // unknown
}

function writeCacheAtomic(path, data) {
  const tmp = path + '.tmp';
  writeFileSync(tmp, JSON.stringify(data, null, 2));
  renameSync(tmp, path);
}

function readCacheSafe(path) {
  try { return JSON.parse(readFileSync(path, 'utf8')); }
  catch { return null; }
}


function extractTokens(usage) {
  if (!usage) return 0;
  // All three fields are disjoint within a single turn:
  //   cache_read  = tokens served from cache (hits)
  //   cache_create = tokens written to cache this turn (misses)
  //   input        = tokens neither cached nor being cached
  // Sum = actual context window size. Using only cache_read underreports
  // on resume/cold-start when the cache is partially evicted.
  return (usage.cache_read_input_tokens || 0)
       + (usage.cache_creation_input_tokens || 0)
       + (usage.input_tokens || 0);
}

function extractContent(msg) {
  const content = msg?.content;
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) {
    for (const item of content) {
      if (item?.type === 'text') return item.text || '';
    }
  }
  return '';
}

function parseSlashCommands(text) {
  const changes = {};
  const modelMatch = text.match(/<command-name>\/model<\/command-name>[\s\S]*?<command-args>(.*?)<\/command-args>/);
  if (modelMatch?.[1]?.trim()) changes.model = modelMatch[1].trim();
  return changes;
}

async function readStdin() {
  const chunks = [];
  for await (const chunk of process.stdin) chunks.push(chunk);
  return Buffer.concat(chunks).toString('utf8');
}

function parseHookInput(raw) {
  try { return JSON.parse(raw); }
  catch { return {}; }
}

function cacheKey(sessionId, claudePid) {
  return claudePid ? `${sessionId}-${claudePid}` : sessionId;
}

function cachePath(key) {
  return join(CACHE_DIR, `${key}.json`);
}

function pidPath(key) {
  return join(CACHE_DIR, `${key}.pid`);
}

// --- Cold scan: read JSONL backwards for current state ---

function coldScanTokens(transcriptPath) {
  let tokens = 0;
  try {
    const lines = readFileSync(transcriptPath, 'utf8').split('\n').filter(Boolean);

    for (let i = lines.length - 1; i >= 0; i--) {
      let obj;
      try { obj = JSON.parse(lines[i]); } catch { continue; }

      if (obj.type === 'system' && obj.subtype === 'compact_boundary') break;

      if (obj.type === 'assistant') {
        const t = extractTokens(obj.message?.usage);
        if (t > 0) { tokens = t; break; }
      }

    }
  } catch { /* empty or unreadable */ }
  return tokens;
}

// --- Commands ---

async function init() {
  mkdirSync(CACHE_DIR, { recursive: true });

  // Clean up orphaned watchers from previous sessions
  try {
    const { readdirSync } = await import('node:fs');
    for (const f of readdirSync(CACHE_DIR)) {
      if (!f.endsWith('.pid')) continue;
      const pFile = join(CACHE_DIR, f);
      const pid = parseInt(readFileSync(pFile, 'utf8').trim());
      try { process.kill(pid, 0); } // alive?
      catch {
        // Dead — clean up all files for this session
        const sid = f.replace('.pid', '');
        try { unlinkSync(pFile); } catch {}
        try { unlinkSync(join(CACHE_DIR, `${sid}.json`)); } catch {}
        try { unlinkSync(join(CACHE_DIR, `${sid}.watcher.log`)); } catch {}
      }
    }
  } catch {}

  const input = parseHookInput(await readStdin());

  const { session_id, model, transcript_path } = input;
  if (!session_id || !transcript_path) process.exit(0);

  let tokens = 0;
  if (existsSync(transcript_path)) {
    const coldTokens = coldScanTokens(transcript_path);
    if (coldTokens > 0) tokens = coldTokens;
  }

  const now = new Date().toISOString();
  const claudePid = findClaudePid();
  const key = cacheKey(session_id, claudePid);

  // model field is populated on startup, empty on resume/clear/compact
  const modelId = model || null;

  // If tokens already exceed 200k, definitely 1M — override with synthetic model
  let effectiveModel = modelId;
  if (!effectiveModel && tokens > 166000) effectiveModel = 'unknown[1m]';

  const limit = contextLimit(effectiveModel);
  const cFile = cachePath(key);

  writeCacheAtomic(cFile, {
    processed: false,
    message: null,
    model: effectiveModel,
    tokens,
    limit,
    transcript: transcript_path,
    claudePid,
    sessionStart: now,
    lastActivity: now,
    timestamp: now,
  });

  // SessionStart inject — include self-report instructions only when model is unknown
  const baseMsg = `[awareness] plugin loaded. Context usage and current time will be auto-injected every ${PERIODIC_MIN} minutes.`;
  const selfReportMsg = effectiveModel
    ? ''
    : ` IMPORTANT: The very first thing you must do before responding to the user is include the tag [model:YOUR_MODEL_ID] in your response, where YOUR_MODEL_ID is your exact model ID from "The exact model ID is" in your system prompt (e.g. [model:claude-opus-4-6[1m]] or [model:claude-sonnet-4-6]). This is required for context tracking on resume sessions.`;

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'SessionStart',
      additionalContext: baseMsg + selfReportMsg,
    },
  }));
}

async function startWatcher() {
  const input = parseHookInput(await readStdin());
  const { session_id, transcript_path } = input;
  if (!session_id || !transcript_path) process.exit(0);

  const claudePid = findClaudePid();
  const key = cacheKey(session_id, claudePid);
  const cFile = cachePath(key);
  const cache = readCacheSafe(cFile);
  const limit = cache?.limit || 0;

  const child = spawn('node', [
    __filename, '--watch', transcript_path, cFile, String(limit),
  ], {
    detached: true,
    stdio: 'ignore',
  });
  child.unref();

  writeFileSync(pidPath(key), String(child.pid));
}

async function inject() {
  const input = parseHookInput(await readStdin());
  const { session_id } = input;
  if (!session_id) process.exit(0);

  const claudePid = findClaudePid();
  const key = cacheKey(session_id, claudePid);
  const cFile = cachePath(key);
  const cache = readCacheSafe(cFile);
  if (!cache || cache.processed) process.exit(0);

  const used = Math.round(cache.tokens / 1000);
  const now = new Date();
  const localTime = now.toLocaleString('en-US', { month: '2-digit', day: '2-digit', year: '2-digit', hour: 'numeric', minute: '2-digit', hour12: true, timeZoneName: 'short' });

  let limitStr, warning = '';
  if (!cache.model) {
    // Unknown model — ask model to self-report
    limitStr = '???';
    warning = ` — model unknown. Include [model:YOUR_MODEL_ID] in your response (from "The exact model ID is" in your system prompt).`;
  } else {
    const total = Math.round(cache.limit / 1000);
    limitStr = `${total}k`;
    const pct = total > 0 ? Math.floor(used * 100 / total) : 0;
    const rem = total - used;
    if (pct >= 95) {
      warning = ` | AUTOCOMPACT IMMINENT (${pct}%, ${rem}k left) — compact or wrap up`;
    } else if (pct >= 90) {
      warning = ` | autocompact approaching (${pct}%, ${rem}k left)`;
    }
  }
  const msg = `[awareness] context: ${used}k/${limitStr} ${localTime}${warning}`;

  cache.processed = true;
  writeCacheAtomic(cFile, cache);

  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'UserPromptSubmit',
      additionalContext: msg,
    },
  }));
}

async function cleanup() {
  const input = parseHookInput(await readStdin());
  const { session_id } = input;
  if (!session_id) process.exit(0);

  const claudePid = findClaudePid();
  const key = cacheKey(session_id, claudePid);

  const pFile = pidPath(key);
  if (existsSync(pFile)) {
    try {
      const pid = parseInt(readFileSync(pFile, 'utf8').trim());
      process.kill(pid);
    } catch { /* already dead */ }
    try { unlinkSync(pFile); } catch {}
  }
  try { unlinkSync(cachePath(key)); } catch {}
  try { unlinkSync(join(CACHE_DIR, `${key}.watcher.log`)); } catch {}
}

async function watch(transcriptPath, cacheFilePath, limitArg) {
  let limit = parseInt(limitArg);
  let warned75 = false, warned90 = false, warned95 = false;
  let lastTokens = 0;
  let model = null;

  // Read initial state from cache (--init already computed the correct limit)
  const cache = readCacheSafe(cacheFilePath);
  let lastInjectedAt = Date.now();
  const claudePid = cache?.claudePid || null;
  if (cache) {
    lastTokens = cache.tokens || 0;
    model = cache.model || null;
    if (cache.limit > 0) limit = cache.limit;
  }

  function checkAssistantTextForModel(msg) {
    // On resume, model includes [model:xxx] tag in first response — parse it
    if (model) return;
    const text = extractContent(msg);
    const match = text.match(/\[model:([\w\-\[\]]+)\]/);
    if (!match) return;
    model = match[1];
    limit = contextLimit(model);
    update(null);
  }

  // Self-terminate if Claude process dies
  function checkClaudeAlive() {
    if (!claudePid) return true;
    try { process.kill(claudePid, 0); return true; }
    catch { return false; }
  }

  // Clean up own files on exit (any reason)
  function selfCleanup() {
    try { unlinkSync(cacheFilePath); } catch {}
    // Derive PID file path from cache path
    const pFile = cacheFilePath.replace('.json', '.pid');
    try { unlinkSync(pFile); } catch {}
  }
  process.on('exit', selfCleanup);
  process.on('SIGTERM', () => process.exit(0));
  process.on('SIGINT', () => process.exit(0));

  function update(message) {
    lastInjectedAt = Date.now();
    const current = readCacheSafe(cacheFilePath);
    writeCacheAtomic(cacheFilePath, {
      processed: false,
      message,
      model,
      tokens: lastTokens,
      limit,
      sessionStart: current?.sessionStart || new Date().toISOString(),
      lastActivity: new Date().toISOString(),
      timestamp: new Date().toISOString(),
    });
  }

  // Silent update: refresh tokens/state without triggering injection
  // Unless 2+ minutes since last inject — then trigger a periodic status update
  function refreshCache() {
    if (Date.now() - lastInjectedAt >= PERIODIC_MS) {
      update(null);
      return;
    }
    const current = readCacheSafe(cacheFilePath);
    if (!current) return;
    current.tokens = lastTokens;
    current.model = model;
    current.limit = limit;
    current.lastActivity = new Date().toISOString();
    writeCacheAtomic(cacheFilePath, current);
  }

  // Wait for transcript to exist
  for (let i = 0; i < 60; i++) {
    if (existsSync(transcriptPath)) break;
    await new Promise(r => setTimeout(r, 500));
  }
  if (!existsSync(transcriptPath)) process.exit(1);

  // Start from end of file
  let bytesRead = statSync(transcriptPath).size;

  // Poll for new content every 500ms
  setInterval(() => {
    // Self-terminate if Claude is gone
    if (!checkClaudeAlive()) process.exit(0);

    let currentSize;
    try { currentSize = statSync(transcriptPath).size; } catch { return; }
    if (currentSize <= bytesRead) return;

    // Read new bytes
    const buf = Buffer.alloc(currentSize - bytesRead);
    const fd = openSync(transcriptPath, 'r');
    readSync(fd, buf, 0, buf.length, bytesRead);
    closeSync(fd);
    bytesRead = currentSize;

    for (const line of buf.toString('utf8').split('\n').filter(Boolean)) {
      let obj;
      try { obj = JSON.parse(line); } catch { continue; }

      // Session ended — self-terminate
      if (obj.type === 'last-prompt') process.exit(0);

      if (obj.type === 'assistant') {
        const tokens = extractTokens(obj.message?.usage);
        if (tokens > 0) {
          lastTokens = tokens;
          // Auto-upgrade: if tokens exceed 200k, definitely 1M
          if (lastTokens > 166000 && !isLargeModel(model)) {
            model = model ? model + '[1m]' : 'unknown[1m]';
            limit = 966000;
            warned75 = false; warned90 = false; warned95 = false;
          }
          checkAssistantTextForModel(obj.message);
          if (limit > 0) {
            const pct = Math.floor(lastTokens * 100 / limit);
            const rem = Math.round((limit - lastTokens) / 1000);
            if (pct >= 95 && !warned95) {
              warned95 = true;
              update(`AUTOCOMPACT IMMINENT (${pct}%, ${rem}k left) — compact or wrap up`);
            } else if (pct >= 90 && !warned90) {
              warned90 = true;
              update(`autocompact approaching (${pct}%, ${rem}k left)`);
            } else if (pct >= 75 && !warned75) {
              warned75 = true;
              update(null);
            } else {
              refreshCache();
            }
          } else {
            refreshCache();
          }
        }
      } else if (obj.type === 'user') {
        // Model switch — detect from /model command-args in JSONL
        const content = extractContent(obj.message);
        const cmds = parseSlashCommands(content);
        if (cmds.model) {
          model = cmds.model;
          limit = contextLimit(model);
          warned75 = false; warned90 = false; warned95 = false;
          update(null);
        }
      } else if (obj.type === 'system' && obj.subtype === 'compact_boundary') {
        warned75 = false; warned90 = false; warned95 = false;
        update(null);
      }
    }
  }, 500);
}

// --- Entry point ---

const [,, command, ...args] = process.argv;

switch (command) {
  case '--init': await init(); break;
  case '--start-watcher': await startWatcher(); break;
  case '--inject': await inject(); break;
  case '--cleanup': await cleanup(); break;
  case '--watch': await watch(args[0], args[1], args[2]); break;
  default:
    console.error('Usage: watcher.mjs --init|--start-watcher|--inject|--cleanup|--watch');
    process.exit(1);
}
