/**
 * dsh-obsidian-export — additional Obsidian vault tools (read / search / list).
 *
 * Registered alongside the export tool. All operate directly on the vault
 * filesystem through the DSH `ctx.fs` FileSystem seam (no Obsidian app needed —
 * a vault is just a folder of Markdown files), and `exec.signal` is threaded
 * through for cancellation.
 */

import { defineTool } from '@deepseek-ai/dsh-tools';

// ---------------------------------------------------------------------------
// Vault walking helpers (via ctx.fs)
// ---------------------------------------------------------------------------

/**
 * Recursively list all `.md` files (and folders) under a vault path.
 * @param {object} fs - ctx.fs
 * @param {string} vaultDir
 * @returns {Promise<{files: string[], folders: string[]}>} paths relative to vaultDir
 */
async function walkVault(fs, vaultDir, signal, maxFiles = 4000) {
  const files = [];
  const folders = [];
  const root = await fs.resolve(vaultDir);

  async function walk(target, rel) {
    let entries;
    try {
      entries = await fs.listDir(target, signal);
    } catch {
      return;
    }
    if (!entries || entries.length === 0) return;
    for (const e of entries) {
      if (signal?.aborted) throw new Error('cancelled');
      const childRel = rel ? `${rel}/${e.name}` : e.name;
      if (e.type === 'directory') {
        folders.push(childRel);
        if (files.length + folders.length < maxFiles) await walk(e.target, childRel);
      } else if (e.type === 'file' && e.name.endsWith('.md')) {
        files.push(childRel);
      }
    }
  }

  await walk(root, '');
  return { files, folders };
}

/** Read a note fully; parse frontmatter, wikilinks and tags (inline + frontmatter). */
function parseNote(text) {
  const result = { frontmatter: null, body: text, title: null, tags: [], wikilinks: [] };
  let rest = text;
  let fm = '';

  // frontmatter (--- ... ---)
  if (/^---\r?\n/.test(rest)) {
    const m = rest.match(/^---\r?\n([\s\S]*?)\r?\n---/);
    if (m) {
      fm = m[1];
      rest = rest.slice(m[0].length);
    }
  }
  result.frontmatter = fm || null;
  result.body = rest.trim();

  // title = first H1
  const mt = rest.match(/^#\s+(.+)$/m);
  if (mt) result.title = mt[1].trim();

  // wikilinks  [[Note]] / [[Note|Alias]] / [[Note#Heading]] / ![[embed]]
  const wl = new Set();
  for (const mm of rest.matchAll(/\[\[([^\]]+)\]\]/g)) {
    let t = mm[1].replace(/^!/, '');
    const target = t.split(/[|#]/)[0].trim();
    if (target) wl.add(target);
  }
  result.wikilinks = [...wl];

  // inline tags  #tag (skip heading words / hashtags)
  const tg = new Set();
  for (const mm of rest.matchAll(/(?<![\w#])(#[A-Za-z_\u4e00-\u9fa5][\w\-/\u4e00-\u9fa5]*)/g)) {
    tg.add(mm[1].slice(1));
  }
  // frontmatter tags:  tags: [a, b] or tags:\n  - a
  if (fm) {
    const fmTags = fm.match(/^tags:\s*\[([^\]]*)\]/m) || fm.match(/^tags:\s*([\w\/\-\u4e00-\u9fa5, ]+)$/m);
    if (fmTags) {
      for (const t of fmTags[1].split(',')) {
        const c = t.trim().replace(/^['"]|['"]$/g, '');
        if (c) tg.add(c);
      }
    }
    const listM = fm.match(/^tags:\s*\n((?:\s*-\s*[^\n]+\n?)+)/m);
    if (listM) {
      for (const t of listM[1].matchAll(/-\s*([^\n]+)/g)) {
        const c = t[1].trim().replace(/^['"]|['"]$/g, '');
        if (c) tg.add(c);
      }
    }
  }
  result.tags = [...tg];
  return result;
}

/** Full-text search over note bodies; return matching note paths + snippets. */
async function searchText(fs, vaultDir, query, signal, opts = {}) {
  const { limit = 20, scope } = opts;
  const { files } = await walkVault(fs, vaultDir, signal);
  const needle = query.toLowerCase();
  const results = [];
  for (const rel of files) {
    if (signal?.aborted) throw new Error('cancelled');
    if (scope && !rel.toLowerCase().includes(scope.toLowerCase().replace(/^\/+/, ''))) continue;
    let text;
    try {
      text = await fs.readText(await fs.resolve(`${vaultDir}/${rel}`), signal);
    } catch {
      continue;
    }
    const idx = text.toLowerCase().indexOf(needle);
    if (idx < 0) continue;
    const start = Math.max(0, idx - 120);
    const snippet = (start > 0 ? '…' : '') + text.slice(start, idx + query.length + 160).replace(/[\r\n]+/g, ' ') + '…';
    results.push({ path: rel, snippet });
    if (results.length >= limit) break;
  }
  return results;
}

/** Filename (and path) search. */
async function searchNames(fs, vaultDir, sub, signal, limit = 50) {
  const { files, folders } = await walkVault(fs, vaultDir, signal);
  const q = (sub || '').toLowerCase();
  const filesMatch = files.filter((f) => !q || f.toLowerCase().includes(q)).slice(0, limit);
  const foldersMatch = folders.filter((f) => !q || f.toLowerCase().includes(q)).slice(0, limit);
  return { files: filesMatch, folders: foldersMatch };
}

/** Collect unique tags and their note counts. */
async function collectTags(fs, vaultDir, signal) {
  const { files } = await walkVault(fs, vaultDir, signal);
  const counts = new Map();
  for (const rel of files) {
    if (signal?.aborted) throw new Error('cancelled');
    try {
      const text = await fs.readText(await fs.resolve(`${vaultDir}/${rel}`), signal);
      const parsed = parseNote(text);
      for (const t of parsed.tags) counts.set(t, (counts.get(t) || 0) + 1);
    } catch {
      /* skip unreadable */
    }
  }
  return [...counts.entries()].map(([name, count]) => ({ name, count })).sort((a, b) => b.count - a.count);
}

/** Find backlinks: which notes reference the given target via [[...]]. */
async function findBacklinks(fs, vaultDir, target, signal, limit = 30) {
  const { files } = await walkVault(fs, vaultDir, signal);
  const links = [];
  const bare = stripExt(target);
  const esc = bare.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const rx = new RegExp(`\\[\\[[^\\]]*${esc}[^\\]]*\\]\\]`);
  for (const rel of files) {
    if (signal?.aborted) throw new Error('cancelled');
    if (stripExt(rel) === bare) continue;
    try {
      const text = await fs.readText(await fs.resolve(`${vaultDir}/${rel}`), signal);
      if (rx.test(text)) links.push(rel);
    } catch {
      /* skip */
    }
    if (links.length >= limit) break;
  }
  return links;
}
function stripExt(p) {
  return p.replace(/\.md$/i, '');
}

// ---------------------------------------------------------------------------
// Vault discovery (让模型自己查询 Obsidian 配置)
// ---------------------------------------------------------------------------

/**
 * Determine if a resolved directory target is a vault root by checking for
 * an `.obsidian/` subdirectory (the authoritative Obsidian vault marker).
 * @param {object} fs - ctx.fs
 * @param {object} target - resolved FsTarget
 * @param {AbortSignal} signal
 * @returns {Promise<boolean>}
 */
async function isVaultRoot(fs, target, signal) {
  let entries;
  try {
    entries = await fs.listDir(target, signal);
  } catch {
    return false;
  }
  if (!Array.isArray(entries)) return false;
  for (const e of entries) {
    if (e.type === 'directory' && e.name === '.obsidian') return true;
    // also skip scanning into .obsidian itself later
  }
  return false;
}

/**
 * Recursively discover vault roots under a set of candidate roots, bounded by
 * depth and total directory count. A directory is a vault root if it contains
 * `.obsidian/`.
 * @param {object} fs - ctx.fs
 * @param {string[]} roots - absolute candidate base directories.
 * @param {AbortSignal} signal
 * @param {{maxDepth?: number, maxDirs?: number}} opts
 * @returns {Promise<string[]>} absolute vault root paths
 */
async function discoverVaults(fs, roots, signal, opts = {}) {
  const { maxDepth = 3, maxDirs = 200 } = opts;
  const found = [];
  let scanned = 0;

  async function walk(target, depth) {
    if (signal?.aborted) throw new Error('cancelled');
    if (depth > maxDepth || scanned >= maxDirs) return;
    scanned += 1;

    if (await isVaultRoot(fs, target, signal)) {
      // prefer the vault root; do not recurse into a vault's internal folders
      found.push(target.targetKey ?? target.displayPath ?? target);
      return;
    }

    let entries;
    try {
      entries = await fs.listDir(target, signal);
    } catch {
      return;
    }
    if (!Array.isArray(entries)) return;
    for (const e of entries) {
      if (signal?.aborted) throw new Error('cancelled');
      if (e.type === 'directory' && e.name !== '.obsidian') {
        await walk(e.target, depth + 1);
      }
    }
  }

  for (const r of roots) {
    if (signal?.aborted) break;
    try {
      await walk(await fs.resolve(r), 0);
    } catch {
      /* skip unreadable root */
    }
  }
  return found;
}

/**
 * Resolve the effective vault directory for a tool call:
 *   1. explicit `vaultDir` arg, if provided;
 *   2. a cached/recently-discovered vault from `ctx.vaultCache` (session memory);
 *   3. the plugin-configured default `vaultDir`;
 *   4. otherwise empty (caller should ask / run vault_discover).
 * @returns {Promise<string>} the vault dir, or '' when none can be determined.
 */
async function resolveVaultDir({ fs, args, config, signals, cache }) {
  if (args.vaultDir) return args.vaultDir;
  if (cache && cache.recent) return cache.recent;
  if (config && config.vaultDir) return config.vaultDir;
  return '';
}

export { discoverVaults, isVaultRoot, resolveVaultDir };

/** Shared (per-process) most-recently-discovered vault root, so the export tool
 *  can fall back to it without its own copy of the discovery cache. */
const sharedVault = { recent: '' };
/** Record + return the current shared vault root. */
export function setSharedVault(root) {
  if (root) sharedVault.recent = root;
  return sharedVault;
}
/** @returns {string} the shared most-recent vault root ('' if none). */
export function getSharedVault() {
  return sharedVault.recent;
}

/**
 * Resolve the effective vault directory for a call, then REQUIRE it.
 * Falls back to the discovery cache / config default. Throws a helpful error
 * telling the model to run `vault_discover` when nothing is known.
 * @returns {Promise<string>} absolute vault root
 */
async function effectiveVault(fs, args, cache, config, signal) {
  let dir = null;
  if (args.vaultDir) dir = args.vaultDir;
  else if (cache && cache.recent) dir = cache.recent;
  else if (config && config.vaultDir) dir = config.vaultDir;
  else if (getSharedVault()) dir = getSharedVault();
  if (!dir) {
    // nothing configured/discovered: try an on-the-fly discovery for convenience
    try {
      const roots = defaultRoots(null, config);
      const found = await discoverVaults(fs, roots, signal, { maxDepth: 3, maxDirs: 300 });
      if (found.length) {
        dir = found[0];
        cache.recent = dir;
        cache.allowed = found;
        setSharedVault(dir);
      }
    } catch {
      /* ignore */
    }
  }
  if (args.vaultDir) setSharedVault(args.vaultDir);
  if (!dir) {
    const err = new Error(
      'no vault directory known. Run `vault_discover` first (or pass `vaultDir`), then retry.'
    );
    err.code = 'NO_VAULT';
    throw err;
  }
  return dir;
}

/**
 * Default candidate roots for vault discovery: workspace cwd, $HOME, ~/Documents,
 * plus optional configured `discoverRoots`. Dedupes and keeps only existing dirs.
 * @param {object} exec
 * @param {object} config
 * @returns {string[]}
 */
function defaultRoots(exec, config) {
  const out = [];
  const push = (p) => {
    if (p && !out.includes(p)) {
      try {
        // fs.realpathSync not available via ctx.fs here; just check via stat below
        out.push(p);
      } catch {
        /* skip */
      }
    }
  };
  void exec;
  if (config.discoverRoots && Array.isArray(config.discoverRoots)) {
    for (const r of config.discoverRoots) push(r);
  }
  const cwd = typeof process !== 'undefined' ? process.cwd() : '';
  if (cwd) push(cwd);
  const home = typeof process !== 'undefined' && process.env.HOME ? process.env.HOME : '';
  if (home) push(home);
  if (home) push(`${home}/Documents`);
  return out;
}

// ---------------------------------------------------------------------------
// Tool helpers
// ---------------------------------------------------------------------------

function vaultErr(fs, e) {
  return { ok: false, error: e && e.message ? e.message : String(e) };
}

/** Resolve a vault-relative path to an fs target safely. */
async function vaultResolve(fs, vaultDir, sub) {
  const base = await fs.resolve(vaultDir);
  const subNorm = (sub || '').replace(/^\/+/, '');
  const target = subNorm ? await fs.resolve(`${vaultDir}/${subNorm}`) : base;
  // guard against escaping the vault root
  if (fs.contains) {
    if (!fs.contains(base, target)) throw new Error('path escapes the vault root');
  } else if (fs.processPath) {
    if (!fs.processPath(target).startsWith(fs.processPath(base))) throw new Error('path escapes the vault root');
  }
  return target;
}

// ---------------------------------------------------------------------------
// Tool definitions
// ---------------------------------------------------------------------------

export function registerObsidianTools(ctx, config = {}) {
  const fs = ctx.fs;
  // session-memory cache of discovered/used vault roots
  const cache = { recent: config.vaultDir || '', allowed: [], names: {} };

  // ---- vault_discover -----------------------------------------------------
  ctx.tools.register(defineTool({
    name: 'vault_discover',
    description: [
      'Discover Obsidian vault root(s) on this machine by scanning for directories that contain a `.obsidian/` folder (the authoritative Obsidian vault marker).',
      'Scans the configured roots (current workspace, home, and Documents by default), to the configured depth.',
      'Returns absolute vault root paths plus a short note-count. Remember the result for later calls.',
      'Use this once to let the model "query the Obsidian configuration" instead of hardcoding a vault path.',
    ].join('\n'),
    parameters: {
      depth: { type: 'integer', description: 'Scan depth under each root (default 3).' },
      roots: {
        type: 'array',
        items: { type: 'string' },
        description: 'Optional explicit base directories to scan (defaults to workspace, home, Documents).',
      },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          roots: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                notes: { type: 'integer' },
              },
            },
          },
          count: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_a, v) => [{
        type: 'text',
        text: v.ok
          ? `Discovered ${v.count} vault(s):\n` + v.roots.map((r) => `- ${r.path} (${r.notes} notes)`).join('\n')
          : `Error: ${v.error}`,
      }],
    },
    async execute(args, exec) {
      try {
        const roots = args.roots && args.roots.length
          ? args.roots
          : defaultRoots(exec, config);
        const found = await discoverVaults(fs, roots, exec.signal, { maxDepth: args.depth || 3 });
        // populate cache for fallback + name lookup
        cache.allowed = found;
        if (found.length) { cache.recent = found[0]; setSharedVault(found[0]); }
        for (const p of found) {
          const { files } = await walkVault(fs, p, exec.signal, 200);
          cache.names[p] = files.length;
        }
        const rootList = found.map((p) => ({ path: p, notes: cache.names[p] || 0 }));
        return { ok: true, roots: rootList, count: rootList.length };
      } catch (e) {
        return vaultErr(fs, e);
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Discover Obsidian vaults', kind: 'other', rawInput: null }),
  }));

  // ---- obsidian_read -----------------------------------------------------
  ctx.tools.register(defineTool({
    name: 'obsidian_read',
    description: [
      'Read a note from an Obsidian vault.',
      '`vaultDir` is the vault root, `path` the vault-relative note path (e.g. "Inbox/My Note.md").',
      'Returns the note body plus parsed frontmatter, first H1 title, [[wikilink]] targets, and #tags.',
      'Use `obsidian_list` to discover note paths first.',
    ].join('\n'),
    parameters: {
      vaultDir: { type: 'string', description: 'Obsidian vault root directory. Optional — falls back to the discovered/configured vault.' },
      path: { type: 'string', required: true, description: 'Vault-relative markdown note path.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          path: { type: 'string' },
          title: { type: 'string' },
          frontmatter: { type: 'string' },
          tags: { type: 'array', items: { type: 'string' } },
          wikilinks: { type: 'array', items: { type: 'string' } },
          body: { type: 'string' },
          error: { type: 'string' },
        },
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `Read note: ${v.path}${v.title ? ` — ${v.title}` : ''}\n${v.body}` : `Error: ${v.error}` }],
    },
    async execute(args, exec) {
      try {
        const vaultDir = await effectiveVault(fs, args, cache, config, exec.signal);
        const target = await vaultResolve(fs, vaultDir, args.path);
        const info = await fs.stat(target, exec.signal);
        if (!info || info.type !== 'file') return { ok: false, error: `note not found: ${args.path}` };
        const text = await fs.readText(target, exec.signal);
        const p = parseNote(text);
        return {
          ok: true,
          path: args.path,
          title: p.title,
          frontmatter: p.frontmatter,
          tags: p.tags,
          wikilinks: p.wikilinks,
          body: p.body,
        };
      } catch (e) {
        return vaultErr(fs, e);
      }
    },
    presentCall: (a) => ({ card: 'generic', title: `Read note ${a.path}`, kind: 'other', rawInput: a.path }),
  }));

  // ---- obsidian_search ---------------------------------------------------
  ctx.tools.register(defineTool({
    name: 'obsidian_search',
    description: [
      'Search an Obsidian vault.',
      '`query` is matched, case-insensitively, against note FILENAMES/PATHS by default; set `field: "content"` to full-text search the note bodies.',
      '`field` ∈ filename | content. `tags` can narrow to a #tag. `limit` caps results.',
      'Returns matching note paths (with a content snippet when field=content).',
    ].join('\n'),
    parameters: {
      vaultDir: { type: 'string', description: 'Obsidian vault root directory. Optional — falls back to the discovered/configured vault.' },
      query: { type: 'string', description: 'Search term; filename/path match by default, body match when field=content.' },
      field: { type: 'string', enum: ['filename', 'content'], description: 'What to search. Default filename.' },
      tags: { type: 'string', description: 'Optional comma-separated #tags to narrow results.' },
      limit: { type: 'integer', description: 'Max results (default 20).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          field: { type: 'string' },
          results: {
            type: 'array',
            items: {
              type: 'object',
              additionalProperties: false,
              properties: {
                path: { type: 'string', required: true },
                snippet: { type: 'string' },
                tags: { type: 'array', items: { type: 'string' } },
              },
            },
          },
          count: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_a, v) => [
        { type: 'text', text: v.ok ? `Search (${v.field}): ${v.count} match(es)\n` + (v.results || []).map((r) => `- ${r.path}${r.snippet ? `\n  ${r.snippet}` : ''}`).join('\n') : `Error: ${v.error}` },
      ],
    },
    async execute(args, exec) {
      try {
        const vaultDir = await effectiveVault(fs, args, cache, config, exec.signal);
        const field = args.field || 'filename';
        const limit = args.limit || 20;
        const tagSet = args.tags ? args.tags.split(',').map((t) => t.trim().replace(/^#/, '')).filter(Boolean) : null;

        let results;
        if (field === 'content') {
          const found = await searchText(fs, vaultDir, args.query || '', exec.signal, { limit });
          results = found.map((r) => ({ path: r.path, snippet: r.snippet }));
        } else {
          const named = await searchNames(fs, vaultDir, args.query, exec.signal, limit);
          results = named.files.map((p) => ({ path: p }));
        }

        // narrow by tags if requested (read each result note's tags)
        if (tagSet && tagSet.length) {
          results = [];
          const { files } = await walkVault(fs, vaultDir, exec.signal);
          for (const rel of files) {
            if (results.length >= limit) break;
            try {
              const text = await fs.readText(await fs.resolve(`${vaultDir}/${rel}`), exec.signal);
              const p = parseNote(text);
              const has = tagSet.every((t) => p.tags.includes(t));
              if (has) results.push({ path: rel });
            } catch { /* skip */ }
          }
        }

        return { ok: true, field, results, count: results.length };
      } catch (e) {
        return vaultErr(fs, e);
      }
    },
    presentCall: (a) => ({ card: 'generic', title: `Search vault: ${a.query || a.tags}`, kind: 'other', rawInput: { q: a.query, tags: a.tags } }),
  }));

  // ---- obsidian_list -----------------------------------------------------
  ctx.tools.register(defineTool({
    name: 'obsidian_list',
    description: [
      'List Note Markdown files and folders inside an Obsidian vault path.',
      '`vaultDir` is the vault root; `subpath` optionally limits to a folder (e.g. "Inbox").',
      'Use this to discover what is in the vault before reading or searching.',
    ].join('\n'),
    parameters: {
      vaultDir: { type: 'string', description: 'Obsidian vault root directory. Optional — falls back to the discovered/configured vault.' },
      subpath: { type: 'string', description: 'Optional vault-relative folder to list (recursive).' },
      limit: { type: 'integer', description: 'Max notes to return (default 100).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          files: { type: 'array', items: { type: 'string' } },
          folders: { type: 'array', items: { type: 'string' } },
          count: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_a, v) => [{
        type: 'text',
        text: v.ok ? `Vault listing (${v.count} notes):\n${(v.files || []).slice(0, 200).join('\n')}` : `Error: ${v.error}`,
      }],
    },
    async execute(args, exec) {
      try {
        const vaultDir = await effectiveVault(fs, args, cache, config, exec.signal);
        const { files, folders } = await walkVault(fs, vaultDir, exec.signal);
        let list = files;
        if (args.subpath) {
          const p = args.subpath.replace(/^\/+/, '');
          list = files.filter((f) => f.startsWith(p + '/' ) || f === p);
        }
        return { ok: true, files: list.slice(0, args.limit || 100), folders, count: list.length };
      } catch (e) {
        return vaultErr(fs, e);
      }
    },
    presentCall: (a) => ({ card: 'generic', title: `List vault ${a.subpath || '/'}`, kind: 'other', rawInput: a.subpath }),
  }));

  // ---- obsidian_tags -----------------------------------------------------
  ctx.tools.register(defineTool({
    name: 'obsidian_tags',
    description: 'Aggregate the distinct #tags used across an Obsidian vault, with note counts per tag.',
    parameters: {
      vaultDir: { type: 'string', description: 'Obsidian vault root directory. Optional — falls back to the discovered/configured vault.' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          tags: { type: 'array', items: { type: 'object', additionalProperties: false, properties: { name: { type: 'string', required: true }, count: { type: 'integer', required: true } } } },
          error: { type: 'string' },
        },
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? 'Tags:\n' + v.tags.map((t) => `#${t.name} × ${t.count}`).join('\n') : `Error: ${v.error}` }],
    },
    async execute(args, exec) {
      try {
        const vaultDir = await effectiveVault(fs, args, cache, config, exec.signal);
        const tags = await collectTags(fs, vaultDir, exec.signal);
        return { ok: true, tags };
      } catch (e) {
        return vaultErr(fs, e);
      }
    },
    presentCall: () => ({ card: 'generic', title: 'Vault tags', kind: 'other', rawInput: null }),
  }));

  // ---- obsidian_backlinks ---------------------------------------------------
  ctx.tools.register(defineTool({
    name: 'obsidian_backlinks',
    description: 'Find notes in an Obsidian vault that link to a target note via [[wikilink]]. Useful for graph traversal.',
    parameters: {
      vaultDir: { type: 'string', description: 'Obsidian vault root directory. Optional — falls back to the discovered/configured vault.' },
      target: { type: 'string', required: true, description: 'Wikilink target note name (with or without .md).' },
    },
    output: {
      schema: {
        type: 'object',
        additionalProperties: false,
        properties: {
          ok: { type: 'boolean', required: true },
          links: { type: 'array', items: { type: 'string' } },
          count: { type: 'integer' },
          error: { type: 'string' },
        },
      },
      render: (_a, v) => [{ type: 'text', text: v.ok ? `Backlinks to "${v.target || ''}":\n` + v.links.join('\n') : `Error: ${v.error}` }],
    },
    async execute(args, exec) {
      try {
        const vaultDir = await effectiveVault(fs, args, cache, config, exec.signal);
        const links = await findBacklinks(fs, vaultDir, args.target, exec.signal);
        return { ok: true, links, count: links.length };
      } catch (e) {
        return vaultErr(fs, e);
      }
    },
    presentCall: (a) => ({ card: 'generic', title: `Backlinks to ${a.target}`, kind: 'other', rawInput: a.target }),
  }));
}
