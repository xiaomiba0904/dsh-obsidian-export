/**
 * dsh-obsidian-export core engine.
 *
 * Converts a DSH session event log (JSONL) into Obsidian Markdown notes, and
 * decides, per exported session, whether to create / skip / update / overwrite
 * the target note based on a persisted manifest (`<vault>/.dsh-obsidian/manifest.json`).
 *
 * This module is deliberately framework-free (pure Node ESM) so it can be
 * reused by the DSH `ctx.tools` tool, a future client panel, and the CLI.
 */

import { createHash } from 'node:crypto';

// ---------------------------------------------------------------------------
// Session loading
// ---------------------------------------------------------------------------

/**
 * Parse JSONL text into ordered events.
 * @param {string} text
 * @returns {{events: object[], meta: object}}
 */
export function parseSessionJsonl(text) {
  const events = [];
  let meta = {};
  for (const line of text.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    let obj;
    try {
      obj = JSON.parse(trimmed);
    } catch {
      continue; // skip any torn tail line during a live write
    }
    if (obj && obj.type === 'session') meta = obj;
    events.push(obj);
  }
  return { events, meta };
}

// ---------------------------------------------------------------------------
// Transcript construction (mirrors the reference python converter)
// ---------------------------------------------------------------------------

/** Choose the best human title for a session. */
export function pickTitle(events, meta) {
  let last;
  for (const o of events) {
    if (o.type === 'session/title' && o.data && o.data.title) last = o.data.title;
  }
  return last || meta.cwd || meta.id || 'session';
}

/** Sanitize a title into an Obsidian-safe note name. */
export function sanitizeName(name, maxlen = 60) {
  let s = String(name ?? '')
    .trim()
    .replace(/[\[\]#^|<>:"/\\?*]/g, '')
    .replace(/\s+/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_+|_+$/g, '');
  if (!s) s = 'Untitled';
  return s.slice(0, maxlen);
}

function contentToText(parts) {
  if (typeof parts === 'string') return parts;
  if (!Array.isArray(parts)) return '';
  return parts
    .filter((p) => p && typeof p === 'object' && p.type === 'text')
    .map((p) => p.text ?? '')
    .join('');
}

/**
 * Build an ordered, de-duplicated transcript of real conversational events.
 * System-injected "user" messages (source.kind != 'user') are dropped.
 * @param {object[]} events
 * @returns {object[]} blocks
 */
export function buildTranscript(events) {
  const calls = new Map();
  const results = new Map();
  for (const o of events) {
    if (o.type === 'tool/call') calls.set(o.data.callId, o);
    if (o.type === 'tool/result') {
      const content = o.data?.message?.content;
      if (Array.isArray(content)) {
        for (const part of content) {
          if (part && part.type === 'tool-result') results.set(part.toolCallId, o);
        }
      }
    }
  }

  const blocks = [];
  for (const o of events) {
    const d = o.data || {};
    switch (o.type) {
      case 'user/message': {
        const src = d.source || {};
        if (src.kind !== 'user') break; // drop injected/system messages
        blocks.push({
          kind: 'user',
          text: contentToText(d.content),
          time: o.time,
          id: d.id,
        });
        break;
      }
      case 'assistant/message': {
        const m = d.message || {};
        blocks.push({
          kind: 'assistant',
          text: contentToText(m.content),
          time: o.time,
          usage: d.usage,
          model: m.source?.model,
        });
        break;
      }
      case 'tool/call': {
        const callId = d.callId;
        const res = results.get(callId);
        let resultText = '';
        let sources = [];
        let isError = false;
        if (res) {
          const content = res.data?.message?.content || [];
          for (const part of content) {
            if (part && part.type === 'tool-result') {
              isError = Boolean(part.isError);
              resultText = contentToText(part.content);
            }
          }
          const meta = res.data?.meta || {};
          if (Array.isArray(meta.sources) && meta.sources.length) sources = meta.sources;
        }
        blocks.push({
          kind: 'tool',
          name: d.name,
          argsObj: safeArgs(d.arguments),
          argsRaw: d.arguments,
          resultText,
          sources,
          isError,
          callTime: o.time,
          resultTime: res?.time,
          callId,
        });
        break;
      }
      default:
        break;
    }
  }
  return blocks;
}

function safeArgs(args) {
  if (!args) return {};
  if (typeof args === 'string') {
    try {
      return JSON.parse(args);
    } catch {
      return { raw: args };
    }
  }
  return typeof args === 'object' ? args : { raw: String(args) };
}

// ---------------------------------------------------------------------------
// Rendering
// ---------------------------------------------------------------------------

function truncate(text, head = 2500, tail = 600) {
  text = String(text);
  if (text.length <= head + tail) return text;
  return (
    text.slice(0, head) +
    `\n...\n[truncated, ${text.length - head - tail} bytes]\n` +
    text.slice(-tail)
  );
}

function isoTime(ms) {
  if (ms == null) return '';
  try {
    const t = new Date(ms);
    // best-effort local rendering (system tz, matching the DSH shell TZ)
    return t.toISOString();
  } catch {
    return '';
  }
}

function yamlKey(k, v) {
  const s = String(v).replace(/[\r\n]+/g, ' ');
  const needs = /[:{}\[\],#|"']/.test(s);
  return needs ? `"${s.replace(/"/g, '\\"')}"` : s;
}

/** Render the full transcript markdown for a session. */
export function renderTranscript(events, meta) {
  const blocks = buildTranscript(events);
  const lines = [];
  lines.push('# 会话转录', '', `> 源会话：` + '`' + meta.id + '`', `> 工作目录：` + '`' + meta.cwd + '`', '', '---', '');
  let toolNo = 0;
  for (const b of blocks) {
    if (b.kind === 'user') {
      lines.push('## 👤 用户', `<small>${b.time ?? ''}</small>`, '');
      lines.push(b.text || '_（空消息 / 仅附件）_', '');
    } else if (b.kind === 'assistant') {
      const model = b.model ? ` · ${b.model}` : '';
      lines.push('## 🤖 助手', `<small>${b.time ?? ''}${model}</small>`, '');
      lines.push(b.text || '_（仅工具调用，无正文）_', '');
    } else if (b.kind === 'tool') {
      toolNo += 1;
      const argsObj = b.argsObj || {};
      let snippet = '';
      for (const k of ['command', 'query', 'url', 'file_path', 'path']) {
        if (argsObj[k]) {
          snippet = String(argsObj[k]);
          break;
        }
      }
      if (!snippet) snippet = JSON.stringify(argsObj, null, 2);
      const badge = b.isError ? '**ERROR**' : '*成功*';
      lines.push(`### 🛠️ 工具 ${toolNo}: \`${b.name}\` ${badge}`, `<small>${b.resultTime || b.callTime || ''}</small>`);
      lines.push('<details><summary>参数</summary>', '', '```', truncate(snippet, 800, 300), '```', '</details>');
      if ((b.resultText || '').trim()) {
        lines.push('<details open><summary>结果</summary>', '', '```', truncate(b.resultText), '```', '</details>');
      } else {
        lines.push('_（无文本结果）_');
      }
      if (b.sources && b.sources.length) {
        lines.push('', '**来源：**');
        for (const s of b.sources) {
          const url = typeof s === 'object' ? s.url : String(s);
          const title = typeof s === 'object' ? s.title : null;
          const label = title || url;
          lines.push(`- [${label.length > 90 ? label.slice(0, 89) + '…' : label}](<${url}>)`);
        }
      }
      lines.push('');
    }
  }
  return lines.join('\n');
}

/** Render the per-session dashboard note. */
export function renderDashboard(events, meta, noteName) {
  const users = events.filter((o) => o.type === 'user/message' && o.data?.source?.kind === 'user');
  const injected = [];
  const seen = new Set();
  for (const o of events) {
    if (o.type !== 'user/message') continue;
    const src = o.data?.source || {};
    if (src.kind !== 'user') {
      const k = String(src.plugin || src.kind || 'unknown');
      if (!seen.has(k)) {
        seen.add(k);
        injected.push(k);
      }
    }
  }
  const toolCounts = {};
  for (const o of events) {
    if (o.type === 'tool/call') {
      const n = o.data?.name || '?';
      toolCounts[n] = (toolCounts[n] || 0) + 1;
    }
  }
  const files = [];
  for (const o of events) {
    if (o.type !== 'tool/call') continue;
    const a = safeArgs(o.data?.arguments);
    let cand = '';
    if (o.data?.name === 'bash' && typeof a.command === 'string') {
      const m = a.command.match(/\b(cat >|echo .* >>|.* >>)\s*([^\s;&|>]+)/);
      if (m) cand = m[2];
    } else if (o.data?.name === 'write' || o.data?.name === 'edit') {
      cand = String(a.file_path || a.path || '');
    }
    if (cand && !files.includes(cand)) files.push(cand);
  }
  if (!files.length) files.push(...Object.keys(toolCounts));

  const h = [];
  h.push('---');
  h.push(`title: "${noteName}"`);
  h.push(`session_id: "${meta.id}"`);
  h.push(`created: "${isoTime(meta.createdAt)}"`);
  h.push(`cwd: "${yamlKey('cwd', meta.cwd)}"`);
  h.push(`preset: "${meta.agentPreset || ''}"`);
  h.push('tags: [dsh, harness, session]');
  h.push('---', '', '# 会话总览', '', `> 转录见 [[${noteName}]]`, '');
  h.push('## 元信息', '', `- 会话 ID：\`${meta.id}\``, `- 工作目录：\`${meta.cwd}\``, `- 创建时间：${isoTime(meta.createdAt)}`, `- Agent 预设：\`${meta.agentPreset || ''}\``, '');
  h.push('## 用户提问', '');
  users.forEach((u, i) => {
    h.push(`${i + 1}. ${(contentToText(u.data?.content) || '_（附件）_').slice(0, 120)}`);
  });
  h.push('');
  if (injected.length) {
    h.push('<details><summary>已过滤的系统注入消息（非用户主动输入）</summary>', '');
    for (const k of injected) h.push(`- \`${k}\``);
    h.push('', '</details>', '');
  }
  h.push('## 涉及工具调用', '');
  const entries = Object.entries(toolCounts).sort((a, b) => b[1] - a[1]);
  if (entries.length) {
    h.push('| 工具 | 次数 |', '| --- | --- |');
    for (const [k, v] of entries) h.push(`| \`${k}\` | ${v} |`);
  } else {
    h.push('_无_');
  }
  h.push('', '## 产出文件', '');
  for (const f of files) h.push(`- \`${f}\``);
  h.push('');
  return h.join('\n');
}

/** Render the vault index note listing all exported sessions. */
export function renderVaultIndex(sessions) {
  const h = ['---', 'title: "DSH 会话库"', 'tags: [dsh]', '---', '', '# DSH 会话库', '', '按时间汇总从 DeepSeek Harness 导出的会话。', ''];
  h.push('## 会话列表', '', '| 会话 | 时间 | 状态 |', '| --- | --- | --- |');
  for (const s of sessions) {
    h.push(`| [[${s.note}]] | ${s.created || ''} | ${s.status || ''} |`);
  }
  h.push('');
  return h.join('\n');
}

// ---------------------------------------------------------------------------
// Manifest + dedupe / update / overwrite
// ---------------------------------------------------------------------------

const MANIFEST_RELPATH = '.dsh-obsidian/manifest.json';

/** Stable content hash over a normalized session (assistant msgs + user msgs + tool names). */
export function contentHash(events, meta) {
  const blocks = buildTranscript(events);
  const serial = {
    sessionId: meta.id,
    user: blocks.filter((b) => b.kind === 'user').map((b) => b.text),
    assistant: blocks.filter((b) => b.kind === 'assistant').map((b) => b.text),
    tools: blocks.filter((b) => b.kind === 'tool').map((b) => [b.name, b.isError, b.callId]),
  };
  return createHash('sha256').update(JSON.stringify(serial)).digest('hex').slice(0, 32);
}

/**
 * Decide whether a note must be created, skipped, updated or overwritten.
 *
 * Returns one of the dedupe outcomes:
 *   - 'create'   — no manifest entry (new session), always write
 *   - 'skip'     — content unchanged, and mode policy says do not rewrite
 *   - 'update'   — content changed, rewrite in place (default for 'changed')
 *   - 'overwrite'— force rewrite even if unchanged
 *   - 'dry-run'  — compute & report only, write nothing
 *
 * @param {object} record - existing manifest record (or undefined).
 * @param {object} meta
 * @param {string} hash - freshly computed content hash.
 * @param {string} mode - auto|overwrite|update|skip|dry-run
 * @returns {{action: string, reason: string, changed: boolean, previous?: string}}
 */
export function planExport(record, meta, hash, mode) {
  if (mode === 'dry-run') {
    return {
      action: 'dry-run',
      reason: record ? (record.hash === hash ? 'unchanged (dry-run)' : 'changed (dry-run)') : 'new (dry-run)',
      changed: record ? record.hash !== hash : true,
    };
  }
  if (!record) {
    return { action: 'create', reason: 'new session', changed: true };
  }
  const changed = record.hash !== hash;
  if (mode === 'overwrite') {
    return { action: 'overwrite', reason: changed ? 'changed, forced overwrite' : 'unchanged, forced overwrite', changed };
  }
  if (mode === 'update') {
    return { action: changed ? 'update' : 'skip', reason: changed ? 'changed, update' : 'unchanged, skip', changed };
  }
  if (mode === 'skip') {
    return { action: 'skip', reason: changed ? 'changed but skipped by policy' : 'unchanged, skip', changed };
  }
  // mode === 'auto'
  if (!changed) {
    return { action: 'skip', reason: 'unchanged, skip', changed: false };
  }
  return { action: 'update', reason: 'changed, update in place', changed: true };
}

/**
 * Apply an export plan: write transcript + dashboard + refresh vault index,
 * and update (or create) the manifest record.
 *
 * @param {object} opts
 * @param {string} opts.vaultDir - absolute path to the vault root.
 * @param {object} opts.meta - session meta (id, cwd, createdAt...).
 * @param {object[]} opts.events - full event log.
 * @param {string} opts.hash - desired content hash (computed if absent).
 * @param {object} opts.preparedPlan - result of {@link planExport}.
 * @param {object} fs - node:fs/promises module bound by caller (DI for testability).
 * @returns {Promise<object>} outcome summary
 */
export async function applyExport({ vaultDir, meta, events, hash, preparedPlan, fs }) {
  if (preparedPlan.action === 'dry-run') {
    return { plan: preparedPlan, dryRun: true, note: null };
  }
  if (preparedPlan.action === 'skip') {
    return { plan: preparedPlan, note: null };
  }

  const title = pickTitle(events, meta);
  const noteName = sanitizeName(title);
  const sessionDir = `${vaultDir}/${noteName}`;
  await fs.mkdir(sessionDir, { recursive: true });

  const transcript = renderTranscript(events, meta);
  const dashboard = renderDashboard(events, meta, noteName);
  await fs.writeFile(`${sessionDir}/${noteName}.md`, transcript, 'utf8');
  await fs.writeFile(`${sessionDir}/_dashboard.md`, dashboard, 'utf8');

  // refresh/update manifest
  const manifestPath = `${vaultDir}/${MANIFEST_RELPATH}`;
  const manifest = await readManifest(manifestPath, fs);
  manifest.sessions = manifest.sessions || [];
  const idx = manifest.sessions.findIndex((r) => r.sessionId === meta.id);
  const record = {
    sessionId: meta.id,
    title,
    note: noteName,
    hash,
    createdAt: meta.createdAt,
    exportedAt: Date.now(),
    previousHash: idx >= 0 ? manifest.sessions[idx].hash : undefined,
  };
  if (idx >= 0) manifest.sessions[idx] = record;
  else manifest.sessions.push(record);
  await fs.mkdir(`${vaultDir}/.dsh-obsidian`, { recursive: true });
  await fs.writeFile(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');

  // refresh vault index from manifest records
  await writeVaultIndex(vaultDir, manifest, fs);

  return { plan: preparedPlan, note: `${sessionDir}/${noteName}.md`, record };
}

/** Read the manifest or return an empty one. */
export async function readManifest(manifestPath, fs) {
  try {
    const text = await fs.readFile(manifestPath, 'utf8');
    return JSON.parse(text);
  } catch {
    return { sessions: [] };
  }
}

/** Rebuild the vault index note from the manifest. */
export async function writeVaultIndex(vaultDir, manifest, fs) {
  const sessions = (manifest.sessions || []).map((r) => ({
    note: r.note,
    created: isoTime(r.createdAt).slice(0, 10),
    status: '✓',
  }));
  await fs.writeFile(`${vaultDir}/_index.md`, renderVaultIndex(sessions), 'utf8');
}
