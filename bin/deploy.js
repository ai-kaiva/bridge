// Copyright (c) 2026 SLATEAI LIMITED t/a Kaiva. MIT licensed — see LICENSE.
// kaiva-bridge deploy: send a built website (the folder a build writes: HTML, JS, CSS, images, fonts) to Kaiva Cloud
// Hosting, which stores it next to one of the workspace's databases and serves it at its own address (private until
// published). Nothing is built or run at Kaiva: build first, then deploy the build's folder. Zero dependencies (Node 18+).
//
//   kaiva-bridge deploy [folder] [--app <name>] [--database <name>] [--publish] [--no-wait] [--json]
//   kaiva-bridge deploy --list                       the workspace's sites
//
// It runs on a developer's machine, in folders that may hold secrets or come from a cloned repository, so:
//   - only real files go: a link is never followed. The walk reads entries with lstat, and each file is opened without
//     following a link and checked to be the very file the walk saw, so a link planted in a repository (or swapped in
//     while packing) cannot pull in a file from elsewhere on the machine;
//   - .env and .env.* are never sent, whatever .kaivaignore says (a site would serve them to anyone);
//   - files named like private keys or credentials (*.pem, *.key, id_rsa, a service-account JSON, a secrets/ folder:
//     looksLikeSecret) are never sent either;
//   - the folder's .gitignore files (the root's and each sub-folder's, git's syntax) are honoured when it has no
//     .kaivaignore (a .kaivaignore replaces them), so what a developer already keeps out of their repository does not
//     leave the machine (a '!' line that would send a file after all is not followed: the file stays out);
//   - the limits are counted on the bytes actually read and packed, not on sizes reported before reading;
//   - the key goes only to the Kaiva address it was saved for, and a redirect is refused, never followed.
// Adapted from the parked agent CLI (stash 2026-10-21), reviewed then.
/* global process, Buffer */
import { readdirSync, lstatSync, statSync, openSync, fstatSync, readSync, closeSync, constants as fsConstants } from 'node:fs';
import { join, resolve, dirname, basename } from 'node:path';
import { homedir } from 'node:os';
import { createGzip } from 'node:zlib';

const MAX_FILES = 20000;
const MAX_FILE_BYTES = 25 * 1024 * 1024;
const MAX_PATH = 240;
/* Folders a build writes a site to. */
const BUILD_DIRS = new Set(['dist', 'build', 'out', 'public', '_site', 'site', 'www', 'export']);
const SKIP = new Set(['.git', 'node_modules', '__pycache__', '.venv', '.DS_Store']);
const isEnvFile = (name) => { const n = name.toLowerCase(); return n === '.env' || n.startsWith('.env.'); };
/* Names that hold a private key or a credential, left out whatever the ignore files say (a static site's server would
   serve them to anyone once published). By the name alone, with plain string checks: no pattern from the folder runs.
   The same list as the console's folder upload (src/features/bridge/cloud/hosting/folderPack.js). */
const SECRET_DIRS = new Set(['secrets', '.secrets', '.ssh', '.aws', '.gnupg']);
const SECRET_EXTS = ['.pem', '.key', '.p12', '.pfx', '.jks', '.keystore', '.p8', '.ppk', '.kdbx'];
const SECRET_NAMES = new Set(['credentials', 'credentials.json', '.netrc', '.pgpass', '.htpasswd']);
const SECRET_PREFIXES = ['id_rsa', 'id_dsa', 'id_ecdsa', 'id_ed25519'];
export function looksLikeSecret(name, isDir) {
  const n = String(name).toLowerCase();
  if (isDir) return SECRET_DIRS.has(n);
  if (SECRET_NAMES.has(n) || SECRET_EXTS.some((e) => n.endsWith(e)) || SECRET_PREFIXES.some((x) => n.startsWith(x))) return true;
  if (n.endsWith('.json') && (n.includes('service-account') || n.includes('service_account') || n.includes('serviceaccount') || n.startsWith('client_secret'))) return true;
  return false;
}
export const DEPLOY_USAGE = 'usage: kaiva-bridge deploy [folder] [--app <name>] [--database <name>] [--publish] [--no-wait] [--json]   or   kaiva-bridge deploy --list';
const enc = (s) => encodeURIComponent(String(s));
const fmtBytes = (n) => (n < 1024 ? `${n} bytes` : n < 1024 * 1024 ? `${(n / 1024).toFixed(1)} KB` : `${(n / (1024 * 1024)).toFixed(1)} MB`);
const plural = (n, word) => `${n.toLocaleString('en-GB')} ${word}${n === 1 ? '' : 's'}`;
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
/* Text from Kaiva or from the app's own build reaches the terminal only as plain text: control characters (escape
   sequences that move the cursor or rewrite lines) and bidi overrides become '?'; new lines and tabs are kept. */
const UNSAFE = (c) => (c <= 0x1f && c !== 0x09 && c !== 0x0a) || (c >= 0x7f && c <= 0x9f) || c === 0x200e || c === 0x200f
  || (c >= 0x202a && c <= 0x202e) || (c >= 0x2066 && c <= 0x2069);
const plain = (s) => { let out = ''; for (const ch of String(s)) out += UNSAFE(ch.charCodeAt(0)) ? '?' : ch; return out; };

/* Options: unknown ones are refused (a mistyped --no-wait must not start a 15-minute wait), and only an option's name is
   ever repeated back. */
export function parseOptions(args, usage = DEPLOY_USAGE) {
  const valueFlags = ['app', 'database'];
  const boolFlags = ['publish', 'no-wait', 'list', 'json'];
  const pos = [];
  const vals = {};
  const on = new Set();
  for (let i = 0; i < args.length; i += 1) {
    const a = String(args[i]);
    if (!a.startsWith('--')) { pos.push(a); continue; }
    const eq = a.indexOf('=');
    const name = a.slice(2, eq >= 0 ? eq : undefined);
    if (valueFlags.includes(name)) {
      const v = eq >= 0 ? a.slice(eq + 1) : args[i + 1];
      if (v === undefined || v === '' || (eq < 0 && String(v).startsWith('--'))) throw new Error(`--${name} needs a value. ${usage}`);
      vals[name] = String(v);
      if (eq < 0) i += 1;
      continue;
    }
    if (eq < 0 && boolFlags.includes(name)) { on.add(name); continue; }
    throw new Error(`unknown option --${name.slice(0, 40)}. ${usage}`);
  }
  if (pos.length > 1) throw new Error(usage);
  return { pos, vals, on };
}

/* An app's name from anything (a package's or a folder's name): lowercase letters, digits and single hyphens, 2 to 40,
   starting with a letter, as Kaiva Cloud accepts it; null if nothing usable is left. */
export function appName(raw) {
  let s = String(raw || '').slice(0, 200).trim().toLowerCase();
  if (s.startsWith('@')) { const slash = s.indexOf('/'); s = slash >= 0 ? s.slice(slash + 1) : ''; }
  let out = '';
  for (const ch of s) {
    if ((ch >= 'a' && ch <= 'z') || (ch >= '0' && ch <= '9')) out += ch;
    else if (out && !out.endsWith('-')) out += '-';
    if (out.length >= 40) break;
  }
  while (out.endsWith('-')) out = out.slice(0, -1);
  while (out && !(out[0] >= 'a' && out[0] <= 'z')) out = out.slice(1);
  if (out.includes('kaiva')) return null;
  return out.length >= 2 ? out : null;
}

/* A file of the folder: opened without following a link and checked to be the same file the walk saw (same device and
   inode, still a regular file). O_NONBLOCK keeps a pipe swapped in from blocking the open. At most `limit` bytes are
   read; one more means it is too large. */
let READ_BUF = null;
function readOwnFile(abs, seen, limit) {
  const flags = fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW || 0) | (fsConstants.O_NONBLOCK || 0);
  const fd = openSync(abs, flags);
  try {
    const st = fstatSync(fd);
    if (!st.isFile() || st.dev !== seen.dev || st.ino !== seen.ino) { const e = new Error('changed'); e.code = 'CHANGED'; throw e; }
    if (!READ_BUF) READ_BUF = Buffer.allocUnsafe(1024 * 1024);
    const parts = [];
    let n = 0;
    for (;;) {
      const want = Math.min(READ_BUF.length, limit + 1 - n);
      if (want <= 0) break;
      const got = readSync(fd, READ_BUF, 0, want, null);
      if (!got) break;
      parts.push(Buffer.from(READ_BUF.subarray(0, got)));
      n += got;
    }
    if (n > limit) { const e = new Error('too large'); e.code = 'TOO_LARGE'; throw e; }
    return parts.length === 1 ? parts[0] : Buffer.concat(parts, n);
  } finally { closeSync(fd); }
}
function readSmallText(abs, max) {
  let st;
  try { st = lstatSync(abs); } catch { return null; }
  if (!st.isFile() || st.size > max) return null;
  try { return readOwnFile(abs, st, max).toString('utf8'); } catch { return null; }
}

/* Ignore files: .kaivaignore at the folder's root, or, when there is none, every .gitignore in the folder (the root's
   and each sub-folder's, a sub-folder's patterns applying under that folder), read with git's syntax. One pattern a
   line; '#' starts a comment and blank lines are skipped; a '\' makes the next character plain. '*' matches any run
   within one name, '?' one character, '[...]' one of a set ('[!...]' or '[^...]' one not in it, ranges such as a-z);
   a name of '**' alone matches any number of folders (at the start, between two names, or at the end). A pattern with no '/'
   (apart from a trailing one) matches a name at any depth below its file's folder; with one, it is a path from that
   folder; a trailing '/' matches folders only. Letters are compared without regard to case (macOS git's default), so a
   file is left out whenever git on any machine would. A line starting with '!' (git's "send it after all") is skipped,
   so what it names stays left out rather than sent. Refused rather than partly read: a file of more than 1,000 lines or
   a line longer than 1,024 characters, more than 5,000 patterns in all, or patterns that take more than
   IGNORE_WORK_BUDGET steps to apply to the whole folder (each step one character compared; a pattern from a cloned
   repository cannot make the walk slow). */
export const IGNORE_LIMITS = Object.freeze({ maxLines: 1000, maxLineChars: 1024, maxRules: 5000, workBudget: 50_000_000 });
const STAR = 1;
const GLOBSTAR = 2;
export function ignoreMeter(budget = IGNORE_LIMITS.workBudget) { return { left: budget }; }
const tooComplex = () => new Error('The patterns in .kaivaignore or .gitignore are too complex to apply. Simplify them.');
/* One name's pattern as tokens: a character code, STAR, or a set { neg, ranges: [lo, hi, ...] }. Linear: a '[' with
   no ']' after it is plain, and a set is read once up to its ']'. */
function compileName(seg) {
  const out = [];
  const lastClose = seg.lastIndexOf(']');
  for (let i = 0; i < seg.length; i += 1) {
    const ch = seg[i];
    if (ch === '\\' && i + 1 < seg.length) { i += 1; out.push(seg.charCodeAt(i)); continue; }
    if (ch === '*') { if (out[out.length - 1] !== STAR) out.push(STAR); continue; }
    if (ch === '?') { out.push({ neg: true, ranges: [] }); continue; }
    if (ch === '[' && i + 1 < lastClose) {
      let j = i + 1;
      let neg = false;
      if (seg[j] === '!' || seg[j] === '^') { neg = true; j += 1; }
      const ranges = [];
      let first = true;
      while (j < seg.length && (seg[j] !== ']' || first)) {
        first = false;
        let lo = seg.charCodeAt(j);
        if (seg[j] === '\\' && j + 1 < seg.length) { j += 1; lo = seg.charCodeAt(j); }
        let hi = lo;
        if (seg[j + 1] === '-' && j + 2 < seg.length && seg[j + 2] !== ']') { hi = seg.charCodeAt(j + 2); j += 2; }
        ranges.push(Math.min(lo, hi), Math.max(lo, hi));
        j += 1;
      }
      if (j < seg.length) { out.push({ neg, ranges }); i = j; continue; }
    }
    out.push(seg.charCodeAt(i));
  }
  return out;
}
function charMatches(tok, c) {
  if (typeof tok === 'number') return tok === c;
  let inSet = false;
  for (let k = 0; k < tok.ranges.length; k += 2) if (c >= tok.ranges[k] && c <= tok.ranges[k + 1]) { inSet = true; break; }
  return tok.neg ? !inSet : inSet;
}
/* One name against its tokens: the usual wildcard walk that returns to the last '*' on a mismatch, every step counted
   against the meter. */
function nameMatches(toks, name, meter) {
  let t = 0;
  let n = 0;
  let starT = -1;
  let starN = 0;
  while (n < name.length) {
    meter.left -= 1;
    if (meter.left < 0) throw tooComplex();
    if (t < toks.length && toks[t] === STAR) { starT = t; t += 1; starN = n; continue; }
    if (t < toks.length && charMatches(toks[t], name.charCodeAt(n))) { t += 1; n += 1; continue; }
    if (starT < 0) return false;
    t = starT + 1;
    starN += 1;
    n = starN;
  }
  while (t < toks.length && toks[t] === STAR) t += 1;
  return t === toks.length;
}
/* A path's names against a pattern's segments, where a GLOBSTAR segment matches any number of names: the same walk one
   level up. */
function pathMatches(segs, rel, from, meter) {
  let t = 0;
  let n = from;
  let starT = -1;
  let starN = 0;
  while (n < rel.length) {
    meter.left -= 1;
    if (meter.left < 0) throw tooComplex();
    if (t < segs.length && segs[t] === GLOBSTAR) { starT = t; t += 1; starN = n; continue; }
    if (t < segs.length && nameMatches(segs[t], rel[n], meter)) { t += 1; n += 1; continue; }
    if (starT < 0) return false;
    t = starT + 1;
    starN += 1;
    n = starN;
  }
  while (t < segs.length && segs[t] === GLOBSTAR) t += 1;
  return t === segs.length;
}
/* The rules of one ignore file: `base` is its folder's path (names), [] for the root. */
export function parseIgnore(text, file = '.kaivaignore', base = []) {
  const rules = [];
  const lines = String(text || '').split('\n');
  const git = file === '.gitignore' || file.endsWith('/.gitignore');
  const replace = git ? ' Add a .kaivaignore at the folder\'s root: it replaces .gitignore.' : '';
  if (lines.length > IGNORE_LIMITS.maxLines) throw new Error(`${file} has more than 1,000 lines.${replace}`);
  const lowBase = base.map((b) => String(b).toLowerCase());
  for (const raw of lines) {
    let line = raw.endsWith('\r') ? raw.slice(0, -1) : raw;
    if (line.length > IGNORE_LIMITS.maxLineChars) throw new Error(`${file} has a line longer than 1,024 characters.${replace}`);
    // Trailing spaces are dropped unless a '\' keeps the last one; leading spaces are part of the pattern, as in git.
    let end = line.length;
    while (end > 0 && (line[end - 1] === ' ' || line[end - 1] === '\t') && line[end - 2] !== '\\') end -= 1;
    line = line.slice(0, end);
    if (!line || line.startsWith('#') || line.startsWith('!')) continue;
    line = line.toLowerCase();
    let dirOnly = false;
    while (line.endsWith('/') && !line.endsWith('\\/')) { dirOnly = true; line = line.slice(0, -1); }
    if (line.startsWith('./')) line = line.slice(2);
    const anchored = line.includes('/');
    while (line.startsWith('/')) line = line.slice(1);
    const names = line.split('/').filter((x) => x !== '' && x !== '.');
    if (!names.length) continue;
    const segs = names.map((x) => (x === '**' ? GLOBSTAR : compileName(x)));
    const collapsed = [];
    for (const sg of segs) if (!(sg === GLOBSTAR && collapsed[collapsed.length - 1] === GLOBSTAR)) collapsed.push(sg);
    // Without a '/', one name matched against the path's last name: every folder above it was checked on the way down
    // (the walk leaves out a matched folder whole), which is git's "at any depth". `fixed`: no '**', so the path must
    // have exactly as many names below the file's folder as the pattern has.
    if (!anchored) rules.push({ base: lowBase, name: collapsed[0], dirOnly });
    else rules.push({ base: lowBase, segs: collapsed, fixed: !collapsed.includes(GLOBSTAR), dirOnly });
  }
  return rules;
}
/* Whether `rel` (the path's names from the folder's root) is left out by any rule. Callers check every folder on the
   way down before the names inside it, and leave a matched folder out whole. */
export function ignored(rules, rel, isDir, meter = ignoreMeter()) {
  if (!rules.length) return false;
  const low = rel.map((x) => String(x).toLowerCase());
  for (const r of rules) {
    if (r.dirOnly && !isDir) continue;
    if (r.base.length >= low.length) continue;
    let under = true;
    for (let i = 0; i < r.base.length; i += 1) if (r.base[i] !== low[i]) { under = false; break; }
    if (!under) continue;
    if (r.name !== undefined) {
      if (r.name === GLOBSTAR || nameMatches(r.name, low[low.length - 1], meter)) return true;
    } else if ((!r.fixed || r.segs.length === low.length - r.base.length) && pathMatches(r.segs, low, r.base.length, meter)) return true;
  }
  return false;
}
/* One name against a pattern given as its pieces between '*'s (the earlier form, kept for its callers). */
export function globName(parts, s) {
  return nameMatches(compileName(parts.map((p) => p.replace(/[\\*?[]/g, (c) => `\\${c}`)).join('*')), s, ignoreMeter());
}
/* An ignore file of the folder, or null when there is none. A link, or anything but a regular file of at most 64 KB, is
   refused (nothing is sent), so a planted link cannot point the walk at a file elsewhere. */
function readIgnoreFile(abs, rel) {
  let st;
  try { st = lstatSync(abs); } catch { return null; }
  if (st.isSymbolicLink()) throw new Error(`${rel} is a link, so it was not read and nothing was sent. Make it a real file.`);
  if (!st.isFile() || st.size > 64 * 1024) throw new Error(`${rel} is not a regular file of at most 64 KB, so nothing was sent.`);
  return readOwnFile(abs, st, 64 * 1024).toString('utf8');
}
/* parseIgnore for the CLI: its refusals end by saying nothing was sent. */
function rulesOf(text, rel, base) {
  try { return parseIgnore(text, rel, base); } catch (e) { throw new Error(`${e.message} Nothing was sent.`); }
}

/* Every file to send, without following links. The count and the sizes the file system reports stop a folder far too
   large before anything is read; the bytes are counted again as they are read. */
export function folderFiles(root, { maxBytes, maxFiles = MAX_FILES }) {
  // .kaivaignore at the root replaces every .gitignore; without one, each folder's .gitignore is read as the walk
  // enters it, its patterns applying under that folder.
  const kaiva = readIgnoreFile(join(root, '.kaivaignore'), '.kaivaignore');
  const useGit = kaiva === null;
  const rules = kaiva === null ? [] : rulesOf(kaiva, '.kaivaignore', []);
  const meter = ignoreMeter();
  const files = [];
  const skipped = { links: 0, env: 0, special: 0, secrets: 0, secretNames: [], ignored: 0, ignoreFile: kaiva === null ? null : '.kaivaignore' };
  const isIgnored = (rel, isDir) => {
    try { return ignored(rules, rel, isDir, meter); } catch (e) { throw new Error(`${e.message} Nothing was sent.`); }
  };
  let declared = 0;
  const stack = [[]];
  while (stack.length) {
    const segs = stack.pop();
    const dir = segs.length ? join(root, ...segs) : root;
    if (useGit) {
      const rel = [...segs, '.gitignore'].join('/');
      const text = readIgnoreFile(join(dir, '.gitignore'), rel);
      if (text !== null) {
        for (const r of rulesOf(text, rel, segs)) rules.push(r);
        if (rules.length > IGNORE_LIMITS.maxRules) throw new Error('the folder\'s .gitignore files hold more than 5,000 patterns, so nothing was sent. Add a .kaivaignore at the folder\'s root: it replaces .gitignore.');
        skipped.ignoreFile = '.gitignore';
      }
    }
    let names;
    try { names = readdirSync(dir); } catch (e) { throw new Error(`cannot read the folder ${segs.join('/') || '.'} (${e.code || 'error'}). Leave it out with .kaivaignore, or fix its permissions.`); }
    for (const name of names) {
      if (SKIP.has(name)) continue;
      if (isEnvFile(name)) { skipped.env += 1; continue; }
      if (!segs.length && name === '__kaiva') throw new Error('the folder has a __kaiva folder at its top, which Kaiva Cloud uses for its own pages. Rename it.');
      const rel = [...segs, name];
      const abs = join(dir, name);
      let st;
      try { st = lstatSync(abs); } catch { continue; }
      if (st.isSymbolicLink()) { skipped.links += 1; continue; }
      const isDir = st.isDirectory();
      if (!isDir && !st.isFile()) { skipped.special += 1; continue; }
      if (looksLikeSecret(name, isDir)) {
        skipped.secrets += 1;
        if (skipped.secretNames.length < 3) skipped.secretNames.push(rel.join('/'));
        continue;
      }
      if (isIgnored(rel, isDir)) { skipped.ignored += 1; continue; }
      if (isDir) { stack.push(rel); continue; }
      const relPath = rel.join('/');
      if (Buffer.byteLength(relPath) > MAX_PATH) throw new Error(`${relPath.slice(0, 80)}… has a path longer than ${MAX_PATH} bytes, so nothing was sent. Shorten it, or leave it out with .kaivaignore.`);
      if (st.size > MAX_FILE_BYTES) throw new Error(`${relPath} is larger than 25 MB, the most one file of a site can be, so nothing was sent. Leave it out with .kaivaignore.`);
      files.push({ rel: relPath, abs, exec: (st.mode & 0o111) !== 0, dev: st.dev, ino: st.ino });
      declared += st.size;
      if (files.length > Math.min(maxFiles, MAX_FILES)) throw new Error(`more than ${Math.min(maxFiles, MAX_FILES).toLocaleString('en-GB')} files to send, this plan's limit for one deploy, so nothing was sent. Leave out what the site does not need with a .kaivaignore file.`);
      if (declared > maxBytes) throw new Error(`more than ${fmtBytes(maxBytes)} to send, this plan's limit for one deploy. Leave out large files with a .kaivaignore file.`);
    }
  }
  files.sort((a, b) => (a.rel < b.rel ? -1 : a.rel > b.rel ? 1 : 0));
  return { files, skipped };
}

function tarHeader(nameBytes, size, mode, type) {
  const h = Buffer.alloc(512);
  nameBytes.copy(h, 0, 0, Math.min(nameBytes.length, 100));
  const octal = (value, at, width) => { h.write(`${value.toString(8).padStart(width - 1, '0')}\0`, at, width, 'latin1'); };
  octal(mode, 100, 8);
  octal(0, 108, 8);
  octal(0, 116, 8);
  octal(size, 124, 12);
  octal(0, 136, 12);
  h.fill(0x20, 148, 156);
  h[156] = type.charCodeAt(0);
  h.write('ustar\u000000', 257, 8, 'latin1');
  let sum = 0;
  for (const b of h) sum += b;
  h.write(`${sum.toString(8).padStart(6, '0')}\0 `, 148, 8, 'latin1');
  return h;
}
/* The tar, as chunks, read with each file checked again; at most `maxBytes` of file content in all. */
export function packFiles(files, maxBytes) {
  const chunks = [];
  let total = 0;
  for (const f of files) {
    let data;
    try { data = readOwnFile(f.abs, f, maxBytes - total); } catch (e) {
      if (e.code === 'TOO_LARGE') throw new Error(`more than ${fmtBytes(maxBytes)} to send, this plan's limit for one deploy.`);
      if (e.code === 'ELOOP' || e.code === 'CHANGED') throw new Error(`${f.rel} changed while it was being packed (it is now a link or another file), so nothing was sent. Run deploy again.`);
      throw new Error(`cannot read ${f.rel} (${e.code || 'error'}), so nothing was sent. Leave it out with .kaivaignore, or fix its permissions.`);
    }
    total += data.length;
    const name = Buffer.from(f.rel, 'utf8');
    if (name.length > 100) {
      chunks.push(tarHeader(Buffer.from('././@LongLink', 'latin1'), name.length + 1, 0o644, 'L'));
      const long = Buffer.alloc(Math.ceil((name.length + 1) / 512) * 512);
      name.copy(long);
      chunks.push(long);
    }
    chunks.push(tarHeader(name, data.length, f.exec ? 0o755 : 0o644, '0'), data);
    if (data.length % 512) chunks.push(Buffer.alloc(512 - (data.length % 512)));
  }
  chunks.push(Buffer.alloc(1024));
  return { chunks, total };
}
/* gzip, stopped as soon as the output passes `max` (resolves null then). */
export function gzipCapped(chunks, max) {
  return new Promise((done, failed) => {
    const gz = createGzip();
    const out = [];
    let n = 0;
    let over = false;
    gz.on('data', (d) => {
      if (over) return;
      n += d.length;
      if (n > max) { over = true; gz.destroy(); done(null); return; }
      out.push(d);
    });
    gz.on('end', () => { if (!over) done(Buffer.concat(out, n)); });
    gz.on('error', (e) => { if (!over) failed(e); });
    for (const c of chunks) gz.write(c);
    gz.end();
  });
}

/**
 * ctx: { root (Kaiva's address, e.g. https://api.kaiv.ai), token (a kv_mgmt_ key), fetchImpl (the CLI's fetch, which
 * names it), say, out, fail, savedLogin }. Run by the CLI's main file:
 *   if (cmd === 'deploy') return (await import('./deploy.js')).deployCmd(args, { ... });
 */
export async function deployCmd(args, ctx) {
  const { say, out, fail } = ctx;
  let opts;
  try { opts = parseOptions(args); } catch (e) { return fail(e.message); }
  if (!ctx.token) return fail('not signed in. Run: kaiva-bridge login   (CI: set KAIVA_BRIDGE_TOKEN to a management key)');
  let apiRoot = String(ctx.root || '');
  while (apiRoot.endsWith('/')) apiRoot = apiRoot.slice(0, -1); // a loop: a trailing-run regex is quadratic on many slashes
  const base = `${apiRoot}/api/cloud/v1/hosting`;

  async function call(method, path, { json, raw, timeoutMs = 60_000 } = {}) {
    const headers = { Authorization: `Bearer ${ctx.token}` };
    let body;
    if (raw) { headers['Content-Type'] = 'application/gzip'; body = raw; } else if (json !== undefined) { headers['Content-Type'] = 'application/json'; body = JSON.stringify(json); }
    let res;
    try {
      res = await ctx.fetchImpl(`${base}${path}`, { method, headers, body, redirect: 'error', signal: AbortSignal.timeout(timeoutMs) });
    } catch (e) {
      return { status: 0, data: null, network: e && e.name === 'TimeoutError' ? 'no answer in time' : 'could not connect' };
    }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, data };
  }
  const refuse = (r) => {
    if (r.status === 0) return fail(`could not reach Kaiva Cloud (${r.network})`);
    const relogin = r.status === 401 && ctx.savedLogin ? '\nyour saved login no longer works: run kaiva-bridge login' : '';
    const shape = r.data === null ? ' (the answer did not come from Kaiva: the request was stopped on the way)' : '';
    return fail(`${r.status} ${(r.data && r.data.error) || ''}${shape}${relogin}`);
  };
  const must = async (...a) => { const r = await call(...a); if (!r.ok) refuse(r); return r; };

  const list = (await must('GET', '/apps')).data || {};
  const apps = Array.isArray(list.apps) ? list.apps : [];

  if (opts.on.has('list')) {
    if (!apps.length) say('no sites yet. Deploy one from its built folder: kaiva-bridge deploy ./dist --app <name>');
    for (const a of apps) say(`${a.name.padEnd(28)} ${String(a.state).padEnd(12)} ${a.public ? 'published' : 'private  '}  ${a.url || ''}`);
    out({ apps });
    return undefined;
  }
  const dirArg = opts.pos[0] || '.';
  const root = resolve(dirArg);
  let rootSt;
  try { rootSt = statSync(root); } catch { return fail(`cannot read ${dirArg}`); }
  if (!rootSt.isDirectory()) return fail(`${dirArg} is not a folder. deploy sends a built site's folder: kaiva-bridge deploy ./dist`);
  if (root === resolve(homedir()) || root === dirname(root)) return fail('that is your home folder or the top of the disk, so nothing was sent. Deploy the folder your build writes.');

  let raw;
  let from;
  if (opts.vals.app !== undefined) { raw = opts.vals.app; from = '--app'; } else {
    // A build's folder (dist, build, out...) is named after the project around it, not after itself.
    const project = BUILD_DIRS.has(basename(root).toLowerCase()) ? dirname(root) : root;
    let pkgName;
    try { pkgName = JSON.parse(readSmallText(join(project, 'package.json'), 1024 * 1024) || 'null')?.name; } catch { /* not JSON */ }
    if (typeof pkgName === 'string' && pkgName.trim()) { raw = pkgName; from = 'package.json'; } else { raw = basename(project); from = 'the folder name'; }
  }
  const name = appName(raw);
  if (!name) return fail(`cannot make an app name from ${from}: a name is 2 to 40 lowercase letters, digits and hyphens, starting with a letter. Choose one with --app <name>.`);
  if (from === '--app' && name !== String(raw).trim().toLowerCase()) return fail('an app name is 2 to 40 lowercase letters, digits and single hyphens, starting with a letter.');
  say(`app      ${name}${from === '--app' ? '' : `  (from ${from})`}`);

  const limits = list.limits || {};
  const maxUnpacked = Number(limits.siteBytes) > 0 ? Number(limits.siteBytes) : 100 * 1024 * 1024;
  const maxUpload = Number(limits.uploadBytes) > 0 ? Number(limits.uploadBytes) : 50 * 1024 * 1024;
  const maxFiles = Number.isInteger(limits.files) && limits.files > 0 ? limits.files : 1000;
  let packed;
  try {
    const { files, skipped } = folderFiles(root, { maxBytes: maxUnpacked, maxFiles });
    if (skipped.links) say(`skipped ${plural(skipped.links, 'link')}: only real files are sent, and a link is never followed.`);
    if (skipped.env) say(`skipped ${plural(skipped.env, '.env file')}: a site has no server values. Put public settings in your build.`);
    if (skipped.special) say(`skipped ${plural(skipped.special, 'item')} that ${skipped.special === 1 ? 'is not a regular file' : 'are not regular files'}.`);
    if (skipped.secrets) say(plain(`skipped ${plural(skipped.secrets, 'item')} named like a private key or credential (${skipped.secretNames.join(', ')}${skipped.secrets > skipped.secretNames.length ? ', …' : ''}): these are never sent.`));
    if (skipped.ignored) say(`skipped ${plural(skipped.ignored, 'item')} listed in ${skipped.ignoreFile}${skipped.ignoreFile === '.gitignore' ? ' (a .kaivaignore at the folder\'s root replaces it)' : ''}.`);
    if (!files.length) return fail('nothing to send: no files are left once links, .env files, key files, .git, node_modules and the .kaivaignore (or .gitignore) patterns are left out.');
    if (!files.some((f) => f.rel === 'index.html')) {
      const built = [...BUILD_DIRS].find((d) => { try { return statSync(join(root, d, 'index.html')).isFile(); } catch { return false; } });
      return fail(built
        ? `there is no index.html at the top of this folder. Deploy the built site instead: kaiva-bridge deploy ./${built}`
        : 'there is no index.html at the top of this folder. Build the site first, then deploy the folder the build writes (often dist, build or out).');
    }
    const { chunks, total } = packFiles(files, maxUnpacked);
    const archive = await gzipCapped(chunks, maxUpload);
    if (!archive) return fail(`the folder is more than ${fmtBytes(maxUpload)} compressed, this plan's limit for one deploy. Leave out large files with a .kaivaignore file.`);
    packed = { archive, files: files.length, total };
  } catch (e) { return fail(e.message); }
  say(`packed   ${plural(packed.files, 'file')}, ${fmtBytes(packed.total)} (${fmtBytes(packed.archive.length)} compressed)`);

  let app = apps.find((a) => a.name === name) || null;
  if (!app) {
    const ready = (Array.isArray(list.projects) ? list.projects : []).filter((p) => p.state === 'ready');
    let db = null;
    if (opts.vals.database !== undefined) db = ready.find((p) => p.name === opts.vals.database || p.id === opts.vals.database) || null;
    else if (ready.length === 1) [db] = ready;
    if (!db) {
      return fail(opts.vals.database !== undefined
        ? 'no ready database with that name in this workspace. Run: kaiva-bridge databases'
        : (ready.length ? 'which database is the site for? Add --database <name> (kaiva-bridge databases lists them).' : 'this workspace has no database yet. Create one first: kaiva-bridge create <name>'));
    }
    say(`creating ${name} next to the database ${db.name}…`);
    const made = await call('POST', '/apps', { json: { projectId: db.id, name } });
    if (!made.ok) refuse(made);
    app = made.data && made.data.app;
    if (!app || !app.id) return fail('Kaiva Cloud did not return the new site, so nothing was sent.');
  } else say(`${name} exists, sending a new version…`);

  say('sending…');
  const sent = await call('POST', `/apps/${enc(app.id)}/deploys`, { raw: packed.archive, timeoutMs: 15 * 60 * 1000 });
  if (sent.status === 409) return fail(`a deploy of ${name} is still running. Wait for it to finish, then deploy again.`);
  if (!sent.ok) refuse(sent);
  let dep = sent.data && sent.data.deploy;
  if (!dep || !dep.id) return fail('Kaiva Cloud did not return the deploy.');
  if (opts.on.has('no-wait')) {
    say(`sent. The deploy is ${dep.status === 'building' ? 'being stored' : dep.status}; follow it in the console, or with: kaiva-bridge deploy --list`);
    out({ app, deploy: dep });
    return undefined;
  }

  const started = Date.now();
  const word = (st) => (st === 'building' || st === 'starting' ? 'storing' : st);
  let shown = dep.status;
  say(`  ${word(shown)}`);
  while (!['live', 'failed', 'cancelled'].includes(dep.status)) {
    if (Date.now() - started > 15 * 60 * 1000) {
      say(`still ${dep.status} after 15 minutes. It carries on; check it later with: kaiva-bridge deploy --list`);
      out({ app, deploy: dep });
      process.exitCode = 1;
      return undefined;
    }
    await sleep(ctx.pollMs || 2000);
    const r = await call('GET', `/apps/${enc(app.id)}/deploys/${enc(dep.id)}`);
    if (r.status === 0 || r.status === 429 || r.status >= 500) continue; // a blip: ask again
    if (!r.ok) refuse(r);
    if (r.data && r.data.deploy) dep = r.data.deploy;
    if (dep.status !== shown) { shown = dep.status; say(`  ${word(shown)}  (${Math.round((Date.now() - started) / 1000)}s)`); }
  }
  if (dep.status !== 'live') {
    process.stderr.write(plain(`deploy ${dep.status}${dep.error ? `: ${dep.error}` : ''}\n`));
    out({ app, deploy: dep });
    process.exitCode = 1;
    return undefined;
  }
  if (opts.on.has('publish') && !app.public) {
    const p = await call('PATCH', `/apps/${enc(app.id)}`, { json: { public: true } });
    if (p.ok && p.data && p.data.app) app = p.data.app;
    else say('the site is live but could not be published: publish it in the console.');
  } else {
    const fresh = await call('GET', `/apps/${enc(app.id)}`);
    if (fresh.ok && fresh.data && fresh.data.app) app = fresh.data.app;
  }
  say(`\nLIVE  ${app.url || '(no address on this deployment)'}`);
  say(app.public ? 'published: anyone with the address can open it.' : 'private: open it from the console with Preview, or publish it with --publish.');
  out({ app, deploy: dep });
  return undefined;
}
