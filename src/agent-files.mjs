import { createHash } from 'node:crypto';
import { chmod, lstat, mkdir, readdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';

// The owner reads and changes an agent's markdown files from Workforcio: the ones it reads as instructions (SOUL.md,
// AGENTS.md), its notes and its memory. Only .md files directly in these folders of its profile (never deeper, never
// a link), so a path the server sends can only ever name a file the gateway itself listed.
export const FILE_DIRS = ['', 'workspace', 'memories'];
export const MAX_FILE_BYTES = 128 * 1024;
// A file bigger than this is not even read to be listed.
const LIST_MAX_BYTES = 2 * 1024 * 1024;
export const MAX_FILES = 40;
// Each file keeps this many earlier copies, written before every change, in the profile's .workforcio/file-history.
export const HISTORY_KEEP = 20;
const NAME = /^[A-Za-z0-9][A-Za-z0-9._ -]{0,100}\.md$/;
export const HIDDEN = '[hidden by Workforcio]';
export const sha256 = (text) => createHash('sha256').update(text).digest('hex');
const problem = (code) => Object.assign(new Error(code), { code });

// Credential-shaped text never leaves the machine: a known key prefix, a JWT, or a long random-looking run. Instruction
// files quote hashes, commits and paths, so a run counts only when it mixes capitals, small letters and digits and has a
// long unbroken stretch, the way a token does (a path's or a hash's does not).
const KEYED = /\b(?:sk|xai|wfa|wfc|wfg|wft|ghp|gho|ghs|github_pat|elx|xoxb|xoxp|rk_live|sk_live|pk_live)[-_](?=[A-Za-z0-9._-]*\d)(?=[A-Za-z0-9._-]*[A-Za-z])[A-Za-z0-9._-]{20,}|\bAKIA[A-Z0-9]{12,}|\beyJ[A-Za-z0-9._-]{16,}/g;
const RUN = /[A-Za-z0-9+/_=-]{40,}/g;
const tokenLike = (run) => /[A-Z]/.test(run) && /[a-z]/.test(run) && /\d/.test(run) && run.split(/[/_-]/).some((part) => part.length >= 24);
/** The text with anything shaped like a credential replaced, and whether there was any. */
export function hideSecrets(text) {
  let hidden = false;
  const hide = () => { hidden = true; return HIDDEN; };
  const value = String(text).replace(KEYED, hide).replace(RUN, (run) => (tokenLike(run) ? hide() : run));
  return { text: value, hidden };
}

/** Find-and-replace edits on a file's text: each find must be there exactly once. */
export function applyEdits(text, edits) {
  let value = text;
  for (const edit of edits) {
    const find = String(edit?.find ?? '');
    if (!find) throw problem('EDIT_EMPTY');
    const first = value.indexOf(find);
    if (first < 0) throw problem('EDIT_NOT_FOUND');
    if (value.indexOf(find, first + 1) >= 0) throw problem('EDIT_NOT_UNIQUE');
    value = value.slice(0, first) + String(edit?.replace ?? '') + value.slice(first + find.length);
  }
  return value;
}

/** profileDir(agentId) resolves an agent's profile folder; it is asked again for every call, so a moved profile is followed. */
export function createAgentFiles({ profileDir, now = () => new Date() }) {
  // Each file's hash, kept until its size or modification time changes, so a check-in reads only files that changed.
  const known = new Map();
  // Writes already made since this gateway started: Workforcio may send one again when the report of it was lost.
  const applied = new Map();
  async function paths(agentId) {
    const root = await profileDir(agentId);
    const found = [];
    for (const dir of FILE_DIRS) {
      const entries = await readdir(join(root, dir), { withFileTypes: true }).catch(() => []);
      for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
        if (!entry.isFile() || !NAME.test(entry.name)) continue;
        found.push(dir ? `${dir}/${entry.name}` : entry.name);
        if (found.length >= MAX_FILES) return { root, found };
      }
    }
    return { root, found };
  }
  // The file at a path this gateway lists for the agent, and nothing else: the path must be one of its own.
  async function locate(agentId, path) {
    const { root, found } = await paths(agentId);
    if (!found.includes(path)) throw problem('FILE_NOT_FOUND');
    const full = join(root, ...path.split('/'));
    const info = await lstat(full).catch(() => null);
    if (!info?.isFile()) throw problem('FILE_NOT_FOUND');
    return { root, full, info };
  }
  return {
    /** The agent's markdown files: path, size, last change and hash (no hash for one too large to list). */
    async list(agentId) {
      const { root, found } = await paths(agentId);
      const listed = [];
      for (const path of found) {
        const info = await lstat(join(root, ...path.split('/'))).catch(() => null);
        if (!info?.isFile()) continue;
        const key = `${agentId}\0${path}`;
        const stamp = `${info.mtimeMs}:${info.size}`;
        let hash = known.get(key)?.stamp === stamp ? known.get(key).hash : null;
        if (!hash && info.size <= LIST_MAX_BYTES) {
          hash = sha256(await readFile(join(root, ...path.split('/')), 'utf8'));
          known.set(key, { stamp, hash });
        }
        listed.push({ path, size: info.size, modifiedAt: info.mtime.toISOString(), ...(hash ? { hash } : {}) });
      }
      return listed;
    },
    /** One file's text, with credentials hidden, and the hash of the file as it is on disk. */
    async read(agentId, path) {
      const { full, info } = await locate(agentId, path);
      if (info.size > MAX_FILE_BYTES) throw problem('FILE_TOO_LARGE');
      const text = await readFile(full, 'utf8');
      const { text: content, hidden } = hideSecrets(text);
      return { path, hash: sha256(text), content, hidden };
    },
    /**
     * Changes one file: the whole text (only when the file is still the one the owner opened, baseHash) or find-and-replace
     * edits. The file's earlier copy is kept first. A file that holds hidden credentials only takes edits that leave them be.
     */
    async write(agentId, path, { id, content, edits, baseHash }) {
      if (id && applied.has(id)) return applied.get(id);
      const { root, full, info } = await locate(agentId, path);
      if (info.size > MAX_FILE_BYTES) throw problem('FILE_TOO_LARGE');
      const current = await readFile(full, 'utf8');
      const hidden = hideSecrets(current).hidden;
      let next;
      if (Array.isArray(edits) && edits.length) {
        if (edits.some((edit) => `${edit?.find ?? ''}${edit?.replace ?? ''}`.includes(HIDDEN))) throw problem('FILE_HAS_SECRETS');
        if (baseHash && sha256(current) !== baseHash) throw problem('FILE_CHANGED');
        next = applyEdits(current, edits);
      } else if (typeof content === 'string') {
        // The owner saw the file with its credentials hidden, so saving that text whole would lose them.
        if (hidden) throw problem('FILE_HAS_SECRETS');
        if (sha256(current) === sha256(content)) return { path, hash: sha256(content), unchanged: true };
        if (!baseHash || sha256(current) !== baseHash) throw problem('FILE_CHANGED');
        next = content;
      } else throw problem('WRITE_INVALID');
      if (Buffer.byteLength(next, 'utf8') > MAX_FILE_BYTES) throw problem('FILE_TOO_LARGE');
      const history = join(root, '.workforcio', 'file-history');
      await mkdir(history, { recursive: true, mode: 0o700 });
      const stamp = now().toISOString().replace(/[:.]/g, '-');
      const base = path.replace(/\//g, '__');
      await writeFile(join(history, `${base}.${stamp}`), current, { mode: 0o600 });
      const copies = (await readdir(history)).filter((name) => name.startsWith(`${base}.`)).sort();
      for (const old of copies.slice(0, Math.max(0, copies.length - HISTORY_KEEP))) await rm(join(history, old), { force: true });
      const temporary = `${full}.${process.pid}.workforcio.tmp`;
      await writeFile(temporary, next, { mode: info.mode & 0o777 });
      await chmod(temporary, info.mode & 0o777);
      await rename(temporary, full);
      const done = { path, hash: sha256(next) };
      if (id) applied.set(id, done);
      return done;
    },
  };
}
