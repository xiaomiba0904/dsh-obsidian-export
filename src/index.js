/**
 * dsh-obsidian-export — DSH plugin
 *
 * Model-facing tool `obsidian_export` that exports a DeepSeek Harness session
 * to an Obsidian vault as Markdown notes, with per-session deduplication and
 * explicit create / skip / update / overwrite semantics backed by a manifest.
 *
 * Reads the session from the persistence seam when available
 * (`ctx.sessionPersistence.readRaw` / `locate`), or falls back to reading a
 * user-supplied exported `.jsonl` / `.jsonl.zstd` file path.
 */

import { defineTool } from '@deepseek-ai/dsh-tools';
import z from '@deepseek-ai/schemastery';
import { execFileSync } from 'node:child_process';

// Pure engine (framework-free; fs is injected).
import {
  parseSessionJsonl,
  contentHash,
  planExport,
  applyExport,
} from './engine.js';

// Additional Obsidian vault tools (read / search / list / tags / backlinks /
// vault_discover) plus the shared vault-root fallback for export.
import { registerObsidianTools, getSharedVault } from './obsidian-tools.js';

/** Modes with explicit create / skip / update / overwrite semantics. */
const MODES = ['auto', 'overwrite', 'update', 'skip', 'dry-run'];

/** @type {import('@deepseek-ai/cordis').Loader.Config} schemastery config */
const Config = z.object({
  /** Default vault directory to export into when the model does not supply one. */
  vaultDir: z.string().default(''),
  /** Default export mode when the model does not supply one. */
  defaultMode: z
    .union([z.const('auto'), z.const('overwrite'), z.const('update'), z.const('skip'), z.const('dry-run')])
    .default('auto'),
  /** Extra base directories for vault discovery (scanned for `.obsidian/`). */
  discoverRoots: z.array(z.string()).default([]),
});

const name = 'obsidian-export';
const inject = ['tools', 'sessionPersistence', 'fs'];

function describe(config) {
  return [
    'Export a DeepSeek Harness conversation to an Obsidian vault as Markdown notes.',
    'The export is manifest-driven: each session keeps a content hash, so the tool decides whether a session note should be CREATED (new session), SKIPPED (content unchanged), UPDATED (content changed, rewrite in place), or OVERWRITTEN (force rewrite), and reports which it chose.',
    '',
    'Sources:',
    '- If `sessionId` is omitted, the CURRENT session is exported.',
    '- If `sessionId` is given, that persisted session is exported (reads the durable log directly).',
    '- If `path` is given, it must point to a previously-exported `session.jsonl` (or `.jsonl.zstd`) file to import.',
    '',
    '`mode` semantics for the vault target:',
    '- `auto` (default): create if new, skip if unchanged, update if changed.',
    '- `overwrite`: always rewrite the note in place even if unchanged.',
    '- `update`: rewrite only if changed (skip if unchanged).',
    '- `skip`: never rewrite an existing note; create only if new.',
    '- `dry-run`: compute and report the would-be action without writing anything.',
    '',
    '`vaultDir` is required; it is the Obsidian vault root. The engine writes `<vault>/.dsh-obsidian/manifest.json` to track hashes.',
  ].join('\n');
}

function toFs(ctx) {
  // @deepseek-ai/dsh-fs@0.1.0-rc.6 exposes a target-based seam: readBytes /
  // writeText take a RESOLVED FsTarget (ctx.fs.resolve), not a string path,
  // and there is no mkdir method. writeText creates missing parent
  // directories, so the engine's mkdir calls can be no-ops.
  // Adapt the engine's node:fs/promises-style surface onto that seam.
  const resolvePath = (p) => ctx.fs.resolve(p);
  return {
    mkdir: async () => {}, // writeText creates parents; nothing to do
    readFile: async (p) => {
      const buf = await ctx.fs.readBytes(await resolvePath(p));
      return buf.toString('utf8');
    },
    writeFile: async (p, data) => {
      await ctx.fs.writeText(await resolvePath(p), String(data));
    },
  };
}

function apply(ctx, config) {
  const vaultDirDefault = config.vaultDir;
  const modeDefault = config.defaultMode;

  ctx.tools.register(defineTool({
    name: 'obsidian_export',
    description: describe(config),
    parameters: {
      path: {
        type: 'string',
        description: 'Optional path to an exported session.jsonl / .jsonl.zstd file to import instead of a live session.',
      },
      sessionId: {
        type: 'string',
        description: 'Optional persisted session id to export. Omit to export the current session.',
      },
      vaultDir: {
        type: 'string',
        description: 'The Obsidian vault directory to write the notes into. Optional if the plugin has a configured default vaultDir.',
      },
      mode: {
        type: 'string',
        enum: [...MODES],
        description: 'create/skip/update/overwrite policy; default ' + modeDefault + '.',
      },
      title: {
        type: 'string',
        description: 'Optional display title override for the note.',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          action: {
            type: 'string',
            required: true,
            enum: ['create', 'skip', 'update', 'overwrite', 'dry-run', 'error'],
          },
          reason: { type: 'string', required: true },
          changed: { type: 'boolean', required: true },
          note: { type: 'string' },
          sessionId: { type: 'string' },
          hash: { type: 'string' },
          dir: { type: 'string' },
          message: { type: 'string' },
        },
      },
      render: (_args, value) => [
        {
          type: 'text',
          text: [
            `obsidian_export → ${value.action}`,
            value.reason,
            value.note ? `note: ${value.note}` : null,
            value.message ? value.message : null,
          ].filter(Boolean).join('\n'),
        },
      ],
    },
    async execute(args, exec) {
      const mode = args.mode ?? modeDefault;
      // resolve vault dir: explicit arg -> config default -> shared discovery cache
      // (treat empty string as absent so a fallback can kick in)
      const vaultDir = [args.vaultDir, vaultDirDefault, getSharedVault()].find((v) => v && String(v).trim());
      if (!vaultDir) {
        throw new Error('obsidian_export requires a `vaultDir`. Run `vault_discover` first, or pass one explicitly.');
      }

      const fs = toFs(ctx); // ctx from the apply() closure
      const callingSessionId = exec.agent?.session?.id || currentSessionId();

      try {
        // 1) load events + meta
        const loaded = await loadSession({ ctx, args, fallbackSessionId: callingSessionId });
        if (loaded.error) return errTurn(loaded.error);

        const { events, meta, sourceDesc } = loaded;
        const hash = contentHash(events, meta);

        // 2) read existing manifest + plan
        const manifestPath = `${vaultDir}/.dsh-obsidian/manifest.json`;
        const existing = await readManifest(manifestPath, fs);
        const record = (existing.sessions || []).find((r) => r.sessionId === meta.id);

        // title override
        if (args.title) {
          // title override: rebuild transcript title selection is internal to applyExport;
          // simplest: wrap events with a synthetic session/title to bias pickTitle.
          events.push({ type: 'session/title', seq: 999999, data: { title: args.title } });
        }

        const plan = planExport(record, meta, hash, mode);

        // 3) apply
        const outcome = await applyExport({
          vaultDir,
          meta,
          events,
          hash,
          preparedPlan: plan,
          fs,
        });

        return {
          ok: outcome.plan.action !== 'error',
          action: outcome.plan.action,
          reason: outcome.plan.reason,
          changed: outcome.plan.changed,
          note: outcome.note || undefined,
          sessionId: meta.id,
          hash,
          dir: vaultDir,
          message: sourceDesc,
        };
      } catch (e) {
        return errTurn(e.message || String(e));
      }
    },
    presentCall: (args) => ({
      card: 'generic',
      title: `Export to Obsidian (${args.mode || 'auto'})`,
      kind: 'other',
      rawInput: { vaultDir: args.vaultDir, mode: args.mode },
    }),
  }));

  // Additional Obsidian vault tools: read / search / list / tags / backlinks /
  // vault_discover (discovery uses config.discoverRoots + sensible defaults).
  if (ctx.fs) {
    registerObsidianTools(ctx, config);
  } else {
    ctx.logger?.warn?.('obsidian-export: ctx.fs unavailable; vault read/search tools not registered');
  }
}

function errTurn(message) {
  return { ok: false, action: 'error', reason: message, changed: false, message };
}

async function readManifest(manifestPath, fs) {
  try {
    const text = await fs.readFile(manifestPath, 'utf8');
    return JSON.parse(text);
  } catch {
    return { sessions: [] };
  }
}

/**
 * Load session events + meta from the preferred source.
 * @returns {Promise<{events?: object[], meta?: object, sourceDesc?: string, error?: string}>}
 */
async function loadSession({ ctx, args, fallbackSessionId }) {
  // 1) explicit file path (import an exported archive)
  if (args.path) {
    const text = await readRawFile(ctx, args.path);
    const parsed = parseSessionJsonl(text);
    if (!parsed.events.length) return { error: `no events parsed from ${args.path}` };
    return { events: parsed.events, meta: parsed.meta || {}, sourceDesc: `imported from ${args.path}` };
  }

  // 2) sessionId (explicit) else current session
  let sessionId = args.sessionId || fallbackSessionId;
  if (!sessionId) {
    return { error: 'no session selected and could not resolve the current session id' };
  }

  try {
    if (ctx.sessionPersistence.supportsRawArtifacts) {
      const raw = await ctx.sessionPersistence.readRaw(sessionId);
      if (raw) {
        const parsed = parseSessionJsonl(raw.content);
        return {
          events: parsed.events,
          meta: Object.assign({ id: sessionId }, parsed.meta || {}, raw.meta || {}),
          sourceDesc: `session ${sessionId} (raw artifact)`,
        };
      }
    }
    const inspected = await ctx.sessionPersistence.inspect(sessionId);
    const events = Array.from(inspected.events || []);
    const meta = Object.assign({ id: sessionId }, inspected.meta || {});
    return { events, meta, sourceDesc: `session ${sessionId} (log)` };
  } catch (e) {
    // fall back to the shell-provided JSONL path if present
    const envPath = process.env.DSH_SESSION_JSONL;
    if (envPath) {
      const text = await readRawFile(ctx, envPath);
      const parsed = parseSessionJsonl(text);
      if (parsed.events.length) {
        return { events: parsed.events, meta: parsed.meta || { id: sessionId }, sourceDesc: `session ${sessionId} from ${envPath}` };
      }
    }
    return { error: `failed to load session ${sessionId}: ${e.message}` };
  }
}

function currentSessionId() {
  return process.env.DSH_SESSION_ID;
}

async function readRawFile(ctx, path) {
  // Handle .zstd decompression when present.
  const maxBytes = 512 * 1024 * 1024;
  const bytes = await ctx.fs.readBytes(await ctx.fs.resolve(path), undefined, maxBytes);
  if (path.endsWith('.zstd')) {
    return decodeZstd(bytes);
  }
  return Buffer.from(bytes).toString('utf8');
}

/** Minimal zstd decompression via the host `zstd` CLI (buffer passed on stdin). */
function decodeZstd(bytes) {
  return execFileSync('zstd', ['-dc'], { input: Buffer.from(bytes), maxBuffer: 512 * 1024 * 1024 }).toString('utf8');
}

export { Config, apply, inject, name };
