#!/usr/bin/env node
// Copyright (c) 2026 SLATEAI LIMITED t/a Kaiva. MIT licensed — see LICENSE.
// The Kaiva CLI, for Kaiva Cloud and Kaiva Bridge: a thin client for the Management REST API (/api/bridge/v1).
// One source, published under two names with the same version: @kaiva/cli (the command `kaiva`) and @kaiva/bridge
// (the command `kaiva-bridge`, its earlier name). Every command works under both; messages name the one run.
// Auth: `kaiva login` (approve this machine in the console), or a kv_mgmt_ Kaiva CLI key in KAIVA_BRIDGE_TOKEN or
// KAIVA_TOKEN for CI, which wins over a saved login when set (KAIVA_BRIDGE_TOKEN first, when both are set).
// Base URL override: KAIVA_BRIDGE_URL. Zero dependencies (Node 18+).
/* global process, fetch */
import { readFileSync, writeFileSync, mkdirSync, rmSync, chmodSync, renameSync, statSync, lstatSync, openSync, closeSync, fstatSync, fchmodSync, constants as FS } from 'node:fs';
import { join, dirname, basename, resolve as resolvePath } from 'node:path';
import { homedir, hostname } from 'node:os';
import { spawn, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';

// Trailing slashes off in one pass: a trailing-run regex is quadratic on a long run of them.
const trimSlashes = (s) => { let i = s.length; while (i > 0 && s[i - 1] === '/') i -= 1; return s.slice(0, i); };
const BASE = trimSlashes(process.env.KAIVA_BRIDGE_URL || 'https://api.kaiv.ai/api/bridge/v1');
const ROOT = BASE.replace(/\/api\/bridge\/v1$/, '');

/* Every request to Bridge names this CLI and its version, as npm and git name themselves, so Bridge can tell CLI use
   apart from other scripts and count it by version. Only what any HTTP client already says: the tool, its version, the
   Node version and the operating system. No machine id, no account, nothing about what is being run. Every fetch in
   this file goes to Bridge (BASE or ROOT, or a gateway address Bridge returned), so every one goes through here. */
const PKG = (() => { try { const p = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')); return p && typeof p === 'object' ? p : {}; } catch { return {}; } })();
const CLI_VERSION = PKG.version || '0';
/* The same name under both packages: Bridge classifies it as the CLI (bridgeEventShape.js clientOf), so it never changes. */
const USER_AGENT = `kaiva-bridge-cli/${CLI_VERSION} (node ${process.versions.node}; ${process.platform})`;

/* The command this was run as: `kaiva` (@kaiva/cli) or `kaiva-bridge` (@kaiva/bridge). npm links a bin by its name, so
   argv[1] ends in /kaiva or /kaiva-bridge. Where it does not (Windows runs the file through a .cmd shim, or someone runs
   node on the file), the package's own bin decides: @kaiva/cli has only `kaiva`, @kaiva/bridge only `kaiva-bridge`. */
const INVOKED = basename(String(process.argv[1] || ''));
const CMD = INVOKED === 'kaiva' || INVOKED === 'kaiva-bridge' ? INVOKED
  : (PKG.bin && typeof PKG.bin === 'object' && Object.prototype.hasOwnProperty.call(PKG.bin, 'kaiva') ? 'kaiva' : 'kaiva-bridge');
// What sign-in messages call the account: one Kaiva account for both products (the earlier name said Kaiva Bridge).
const ACCOUNT = CMD === 'kaiva' ? 'Kaiva' : 'Kaiva Bridge';
const bridgeFetch = (url, init = {}) => fetch(url, { ...init, headers: { 'User-Agent': USER_AGENT, ...(init.headers || {}) } });

/* A login is saved per API address, in a file only this user can read
   (directory 0700, file 0600, like ~/.ssh). A key saved for one address is never
   sent to another: point KAIVA_BRIDGE_URL somewhere else and it is simply not
   signed in there. KAIVA_BRIDGE_CONFIG_DIR moves the file (tests, several setups). */
const CONFIG_DIR = process.env.KAIVA_BRIDGE_CONFIG_DIR
  || (process.platform === 'win32' && process.env.APPDATA ? join(process.env.APPDATA, 'kaiva-bridge')
    : join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'kaiva-bridge'));
const CRED_FILE = join(CONFIG_DIR, 'credentials.json');
function readSaved() {
  try {
    const d = JSON.parse(readFileSync(CRED_FILE, 'utf8'));
    if (d && typeof d === 'object' && d.logins && typeof d.logins === 'object' && !Array.isArray(d.logins)) return d;
  } catch { /* none yet, or unreadable: treated as not signed in */ }
  return { logins: {} };
}
function writeSaved(data) {
  mkdirSync(CONFIG_DIR, { recursive: true, mode: 0o700 });
  /* Written to a new, unpredictable file (exclusive create: an existing file or link
     there is refused, never followed), created 0600 so the key is never readable by
     others, then renamed over the old one. A crash never leaves half a file. */
  const tmp = `${CRED_FILE}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.tmp`;
  const fd = openSync(tmp, 'wx', 0o600);
  try { writeFileSync(fd, `${JSON.stringify(data, null, 2)}\n`); } finally { closeSync(fd); }
  try { chmodSync(tmp, 0o600); } catch { /* Windows: per-user profile folder */ }
  renameSync(tmp, CRED_FILE);
}
const savedLogin = (() => {
  const all = readSaved().logins;
  const e = Object.prototype.hasOwnProperty.call(all, BASE) ? all[BASE] : null;
  return e && typeof e.token === 'string' && e.token.startsWith('kv_mgmt_') ? e : null;
})();
/* A Kaiva CLI key from the environment: KAIVA_BRIDGE_TOKEN, or KAIVA_TOKEN (the same, under Kaiva's name). When both are
   set, KAIVA_BRIDGE_TOKEN wins, so a setup that already sets it keeps the key it had. */
const ENV_TOKEN_NAME = process.env.KAIVA_BRIDGE_TOKEN ? 'KAIVA_BRIDGE_TOKEN' : (process.env.KAIVA_TOKEN ? 'KAIVA_TOKEN' : null);
const ENV_TOKEN = ENV_TOKEN_NAME ? process.env[ENV_TOKEN_NAME] : '';
// The variable messages name: the one in use, else the one this command's help teaches.
const TOKEN_VAR = ENV_TOKEN_NAME || (CMD === 'kaiva' ? 'KAIVA_TOKEN' : 'KAIVA_BRIDGE_TOKEN');
const TOKEN = ENV_TOKEN || (savedLogin ? savedLogin.token : '');

// The token is a real credential — never send it anywhere but Kaiva over TLS.
// A tampered/mistyped KAIVA_BRIDGE_URL (http://, or someone else's host) would
// otherwise exfiltrate it on the first command. localhost stays allowed for
// local development against a dev backend.
(function assertSafeBase() {
  let u;
  try { u = new URL(BASE); } catch { console.error('error: KAIVA_BRIDGE_URL is not a valid URL'); process.exit(1); }
  const local = u.hostname === 'localhost' || u.hostname === '127.0.0.1' || u.hostname === '::1';
  if (u.protocol !== 'https:' && !local) {
    console.error(plain(`error: refusing to send your token over ${u.protocol}// — KAIVA_BRIDGE_URL must use https (localhost excepted for development).`));
    process.exit(1);
  }
})();

/* ── Help ──────────────────────────────────────────────────────────────────────────────────────────────────────────
   Built for the command that was run, so `kaiva` and `kaiva-bridge` each name themselves, with the descriptions lined up
   whatever its length (`kaiva` is the reference: its main help is the approved text, column for column). A row is
   [command, description, indent]; a string is printed as it is. */
const WIDER = CMD.length - 'kaiva'.length;
const HELP_TOKEN_VAR = CMD === 'kaiva' ? 'KAIVA_TOKEN' : 'KAIVA_BRIDGE_TOKEN';
function helpRows(rows, col) {
  return rows.map((r) => {
    if (typeof r === 'string') return r;
    const left = `${r[2] === undefined ? '  ' : r[2]}${r[0]}`;
    if (!r[1]) return left;
    return left.length + 3 > col ? `${left}   ${r[1]}` : `${left.padEnd(col)}${r[1]}`;
  }).join('\n');
}
// Words to lines of at most `width` characters (help text only: fixed words, never input).
function wrapWords(text, width = 104) {
  const lines = [];
  let line = '';
  for (const word of text.split(' ')) {
    if (line && line.length + 1 + word.length > width) { lines.push(line); line = word; } else line = line ? `${line} ${word}` : word;
  }
  if (line) lines.push(line);
  return lines.join('\n');
}
const OLDER_FORMS = ['push', 'try', 'servers', 'create', 'databases', 'install', 'uninstall', 'doctor', 'key', 'tools', 'publish',
  'invoke', 'introspect', 'revisions', 'promote', 'reject', 'auto-publish', 'credential', 'connect', 'logs', 'metrics', 'skill',
  'fn', 'deploy'];

function mainHelp() {
  const C = CMD;
  const top = 32 + WIDER;
  return [
    `${C}: the command line for Kaiva Cloud and Kaiva Bridge`,
    '',
    helpRows([
      [`${C} login`, 'sign in to your Kaiva account (once, for both products)', ''],
      [`${C} whoami`, 'who and which workspace you are signed in as', ''],
      [`${C} logout`, '', ''],
    ], top),
    '',
    'Kaiva Cloud',
    helpRows([
      [`${C} cloud create <name>`, 'a new Postgres database, with its own MCP server'],
      [`${C} cloud list`, 'your databases'],
      [`${C} cloud rotate <name>`, 'a new connection string'],
      [`${C} cloud delete <name>`, 'delete it (asks for your 2FA or emailed code; recoverable for 7 days)'],
      [`${C} cloud recover <name>`, 'bring a deleted database back (within 7 days; asks for your code)'],
    ], top),
    '',
    'Kaiva Bridge',
    helpRows([
      [`${C} bridge push <name> --openapi <url>`, 'an MCP server for your API'],
      [`${C} bridge push <name> --db`, 'an MCP server for your existing database'],
      [`${C} bridge push <name> --graphql <url>`, 'an MCP server for a GraphQL API'],
      [`${C} bridge push <name> --docs <folder>`, 'an MCP server for your documents'],
      [`${C} bridge push <name> --mcp <url>`, 'an MCP server in front of a remote MCP server'],
      [`${C} bridge try --openapi <url>`, 'try one with no account (72 hours)'],
      [`${C} bridge servers`, 'your MCP servers'],
      [`${C} bridge install <name> --client claude-code|cursor`, 'add an MCP server to your AI client'],
      [`${C} bridge doctor <name>`, 'check an MCP server works'],
    ], 45 + WIDER),
    '',
    'More',
    helpRows([
      [`${C} cloud --help`, 'every Kaiva Cloud command and option, with functions and hosting'],
      [`${C} bridge --help`, 'every Kaiva Bridge command and option: keys, tools, credentials, connectors'],
      [`${C} login --no-browser`, 'print the approval address instead of opening a browser'],
      ['--json', 'one JSON result on stdout, for scripts and coding agents'],
      [`${HELP_TOKEN_VAR}=kv_mgmt_...`, 'a Kaiva CLI key for CI and scripts, used instead of a saved login'],
      ['KAIVA_BRIDGE_URL=...', 'optional; defaults to https://api.kaiv.ai/api/bridge/v1'],
    ], top),
    '',
    wrapWords(`Older forms still work: ${OLDER_FORMS.slice(0, -1).join(', ')} and ${OLDER_FORMS[OLDER_FORMS.length - 1]}, each the same as its new form (${C} push is ${C} bridge push).`),
  ].join('\n');
}

function cloudHelp() {
  const C = CMD;
  return [
    `${C} cloud: Postgres databases, each with its own MCP server, and code that runs next to them`,
    '',
    helpRows([
      [`${C} cloud create <name>`, 'a new Postgres database and an MCP server over its tables'],
      '      waits until both are ready (up to 3 minutes; --no-wait returns at once). The connection string is shown once:',
      '      it goes to DATABASE_URL in .env, as a new file only you can read, or added to an .env that has none.',
      '      An .env that already has DATABASE_URL is left unchanged and the string is printed once instead',
      '      --env <path> uses another file; --no-env prints the string once and writes nothing',
      '      (not --env-file: Node takes that option for itself, wherever it appears)',
      '      not signed in: made without an account, for 72 hours, with a claim link for the person who should keep it',
      '      (the MCP key is printed once; claiming changes the database\'s password and stops the key)',
      [`${C} cloud list`, 'your databases: state, tools and MCP address, and deleted ones you can still recover'],
      [`${C} cloud rotate <name>`, 'a new connection string, printed once; no file is changed'],
      [`${C} cloud delete <name> [--yes] [--code <code>]`, 'delete a database and its MCP server; recoverable for 7 days'],
      '      asks you to type the database\'s name unless --yes, then for a code: the 6-digit code from your authenticator',
      '      app, or one emailed to you. --code gives it without asking (for scripts)',
      [`${C} cloud recover <name> [--code <code>]`, 'bring a deleted database back within 7 days; asks for your code'],
      '      its new connection string is printed once; no file is changed',
      [`${C} cloud fn ...`, 'functions: one JavaScript module each, with its own address'],
      `      deploy, run, runs, values, hosts, schedule, access, key, delete (${C} cloud fn help)`,
      [`${C} cloud deploy [folder] [--app <name>] [--database <name>] [--publish]`],
      '      sends a built website (the folder your build writes, with an index.html; never .env files or links) to its',
      '      own address, private until --publish. --list lists your sites; --no-wait returns at once',
      [`${C} domains list|add|check|remove|attach|detach [<domain>] [--for mcp|site]`],
      '      your own domains for MCP servers or a site: add prints the two DNS records to add',
      '',
      '  --json    progress to stderr, one JSON result on stdout (create, list, rotate, delete, recover)',
    ], 55 + WIDER),
    '',
    wrapWords(`Older forms still work: ${C} create, ${C} databases, ${C} databases rotate, ${C} databases delete, ${C} fn and ${C} deploy.`),
  ].join('\n');
}

function bridgeHelp() {
  const C = CMD;
  const B = `${C} bridge`;
  return [
    `${B}: MCP servers for your APIs, databases, documents and remote MCP servers`,
    '',
    helpRows([
      [`${B} push <name> --openapi <spec-url>`, 'create and read the spec; every tool starts off (the same name again reuses it)'],
      '      add --read-only to switch on the tools that only read, and publish',
      [`${B} push <name> --db [--db-env NAME]`, 'the database in $DATABASE_URL (or NAME), from the environment or .env;'],
      '      Postgres, MySQL, MariaDB or SQL Server, told apart by the address; it never appears on the command line',
      [`${B} push <name> --postgres <conn-string>`, 'read-only tools from a Postgres DB'],
      [`${B} push <name> --mysql <conn-string>`, 'read-only tools from a MySQL or MariaDB DB'],
      [`${B} push <name> --sqlserver <conn-string>`, 'read-only tools from a SQL Server or Azure SQL DB'],
      '      add --secret-stdin to read the connection string (or, for --openapi/--mcp, the --token) from stdin:',
      `      printf %s "$DATABASE_URL" | ${B} push db --postgres --secret-stdin`,
      '      a database whose certificate is self-signed: add --ca-file <provider-ca.pem>, or --no-verify-tls',
      [`${B} push <name> --graphql <endpoint>`, 'read tools from a GraphQL API\'s queries'],
      [`${B} push <name> --docs <file|folder>...`, 'PDF, Word, PNG, JPEG, text or Markdown files, searchable by your AI'],
      '      waits until each file is read; its tools start off: switch them on, then publish. --no-wait returns once sent',
      '      the same file name again replaces that document with the new version',
      [`${B} push <name> --mcp <server-url>`, 'wrap an existing remote MCP server'],
      '      every push and try ends with a setup check: one real call, writes switched on, the tool list\'s size and',
      '      tables that look private; --no-check skips it',
      [`${B} try --openapi <public-spec-url>`, 'no account needed: a server with the spec\'s GET operations for 72 hours,'],
      '      a key, and a claim link; or --spec-file <path>; add --name <name>. Claim the link to keep it; the key',
      '      stops working then',
      [`${B} servers`, 'your MCP servers'],
      [`${B} install <server> --client claude-code|cursor`, 'add a live server to an AI client\'s config'],
      '      claude-code: this folder\'s .mcp.json (--global: all projects); cursor: ~/.cursor/mcp.json (--project: this folder)',
      '      the client signs in with your Kaiva account; --key writes a key for this one server instead',
      '      --dry-run shows the change without making it; running it again changes nothing',
      [`${B} uninstall <server> --client claude-code|cursor`, 'remove it again (and revoke a key it added)'],
      [`${B} doctor <server> [--call <tool> [--args '{}']]`, 'check sign-in, publication, the MCP handshake and tool list'],
      '      each step passes, fails with the fix, or says it did not run; --call makes one call with a tool that reads',
      '      uses a temporary key for this server (revoked at the end), or a Kaiva Bridge key piped in with --key-stdin',
      '',
      'More',
      [`${B} key <server-id> [--label L] [--replace]`, 'a Kaiva Bridge key for agents; --replace revokes the earlier one with that label'],
      [`${B} tools <server-id>`, 'a server\'s tools (id, name, required args)'],
      [`${B} publish <server-id>`, 'publish a draft server'],
      [`${B} invoke <server-id> <tool> [--args '{"k":"v"}']`, 'test-call a tool (name or id)'],
      [`${B} introspect <server-id>`, 're-read the source; reports anything held'],
      [`${B} revisions <server-id>`, 'contract history for a server'],
      [`${B} promote <server-id>`, 'publish the held change'],
      [`${B} reject <server-id>`, 'discard it and restore what is served'],
      [`${B} auto-publish <server-id> [--off]`, 'publish contract changes without review'],
      [`${B} credential set <server-id> --type bearer --secret-stdin`, 'replace the credential it sends upstream'],
      [`${B} credential set <server-id> --type basic --username U --secret-stdin`],
      [`${B} credential set <server-id> --type header --name X-API-Key --secret-stdin`],
      `      --secret-stdin reads the token, password or value from stdin: printf %s "$KEY" | ${C} …`,
      '      (--token, --password and --value also work, but leave the secret in shell history)',
      [`${B} credential test <server-id>`, 'call the API once with the stored credential'],
      [`${B} connect --allow <host:port> [--allow <host:port> ...]`, 'a private connector (Pro)'],
      '      run it on a machine that can reach a private database or API; it dials out to Bridge (no inbound port)',
      '      and relays only to the targets named with --allow. The token is read from KAIVA_BRIDGE_CONNECTOR_TOKEN',
      '      or piped in with --token-stdin (Workspace settings -> Connectors -> Add connector shows it once)',
      [`${B} skill install [--project]`, 'add the setup skill for coding agents (Claude Code)'],
      [`${B} logs [--limit 50]`, 'tail the audit log'],
      [`${B} metrics [--range 24h]`, 'workspace metrics (1h|24h|7d|30d)'],
      '',
      '  --json    progress to stderr, one JSON result on stdout (push, try, key, install, uninstall, doctor)',
    ], 55 + WIDER),
    '',
    wrapWords(`Older forms still work: each of these without "bridge", as in ${C} push.`),
  ].join('\n');
}

// Progress goes to stdout, errors to stderr — but stdout is buffered when piped,
// so flush it before exiting or the error prints ahead of the progress lines.
// Tool names, server names and error text come from the server and from the APIs
// it wraps, so they reach the terminal only as plain text: control characters
// (escape sequences that move the cursor, rewrite lines or retitle the window)
// and bidi overrides become '?'. Newlines and tabs are kept for layout.
// A declaration, not a const: the address check at the top of the file prints through it.
function plain(s) { return String(s).replace(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f\u200E\u200F\u202A-\u202E\u2066-\u2069]/g, '?'); }

/* Every message in this file names the earlier command (kaiva-bridge push, kaiva-bridge databases rotate, ...) and is said
   in the words of the command that was run: unchanged for `kaiva-bridge`, and in its new form for `kaiva` (kaiva bridge
   push, kaiva cloud rotate, ...), so `kaiva` never tells anyone to type `kaiva-bridge`. The Kaiva CLI key's variable is
   named as the one in use (KAIVA_TOKEN or KAIVA_BRIDGE_TOKEN). One pass over the text, linear in its length; only a whole
   word `kaiva-bridge` is a command (never .kaiva-bridge.bak, skills/kaiva-bridge/ or kaiva-bridge-cli). */
const TO_BRIDGE = new Set(['push', 'try', 'servers', 'tools', 'publish', 'key', 'invoke', 'introspect', 'revisions', 'promote',
  'reject', 'auto-publish', 'credential', 'connect', 'logs', 'metrics', 'install', 'uninstall', 'doctor', 'skill']);
const TO_CLOUD = new Set(['create', 'fn', 'deploy']);
const DATABASE_SUBS = new Set(['rotate', 'delete', 'recover']);
const RENAMES = CMD === 'kaiva' || TOKEN_VAR !== 'KAIVA_BRIDGE_TOKEN';
const isWordChar = (c) => (c >= 'a' && c <= 'z') || c === '-';
function wordAt(s, i) { let j = i; while (j < s.length && isWordChar(s[j])) j += 1; return s.slice(i, j); }
function named(text) {
  let s = String(text);
  if (TOKEN_VAR !== 'KAIVA_BRIDGE_TOKEN') s = s.split('KAIVA_BRIDGE_TOKEN').join(TOKEN_VAR);
  if (CMD !== 'kaiva') return s;
  const NAME = 'kaiva-bridge';
  let said = '';
  let i = 0;
  for (;;) {
    const at = s.indexOf(NAME, i);
    if (at < 0) return said + s.slice(i);
    const end = at + NAME.length;
    const before = at === 0 ? ' ' : s[at - 1];
    const after = end < s.length ? s[end] : ' ';
    said += s.slice(i, at);
    i = end;
    if (!' \t\n(:|`"\''.includes(before) || !' \n)`'.includes(after)) { said += NAME; continue; }
    const w = after === ' ' ? wordAt(s, end + 1) : '';
    if (TO_BRIDGE.has(w)) { said += `kaiva bridge ${w}`; i = end + 1 + w.length; continue; }
    if (TO_CLOUD.has(w)) { said += `kaiva cloud ${w}`; i = end + 1 + w.length; continue; }
    if (w === 'databases' || w === 'projects') {
      const k = end + 1 + w.length;
      const sub = s[k] === ' ' ? wordAt(s, k + 1) : '';
      if (DATABASE_SUBS.has(sub)) { said += `kaiva cloud ${sub}`; i = k + 1 + sub.length; continue; }
      said += 'kaiva cloud list';
      i = k;
      continue;
    }
    said += 'kaiva';
  }
}
// In a --json result, only the fields that carry advice name a command (a step's fix, a reason, a detail).
const ADVICE_KEYS = new Set(['fix', 'reason', 'detail']);
function namedJson(v, key = '', depth = 0) {
  if (typeof v === 'string') return ADVICE_KEYS.has(key) ? named(v) : v;
  if (!v || typeof v !== 'object' || depth > 8) return v;
  if (Array.isArray(v)) return v.map((x) => namedJson(x, key, depth + 1));
  // fromEntries makes own properties, so a key such as __proto__ in an answer stays plain data.
  return Object.fromEntries(Object.entries(v).map(([k, x]) => [k, namedJson(x, k, depth + 1)]));
}

/* --json: for coding agents and scripts. Progress goes to stderr and the command
   ends with exactly one JSON object on stdout, so the result can be parsed. */
const JSON_MODE = process.argv.includes('--json');
function say(msg) { (JSON_MODE ? process.stderr : process.stdout).write(`${plain(named(msg))}\n`); }
function out(obj) { if (JSON_MODE) process.stdout.write(`${JSON.stringify(RENAMES ? namedJson(obj) : obj)}\n`); }
function warn(msg) { process.stderr.write(plain(named(msg))); }
function fail(msg) {
  process.stderr.write(`error: ${plain(named(msg))}\n`);
  process.exitCode = 1;
  process.exit(1);
}
function flag(args, name) { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; }
/* A secret passed as an argument is readable by every other process on the
   machine (ps) and is written to shell history. --secret-stdin is the same
   pattern as `docker login --password-stdin`: the value never touches argv. */
async function readSecretStdin() {
  if (process.stdin.isTTY) fail('--secret-stdin reads from a pipe: printf %s "$SECRET" | kaiva-bridge …');
  process.stdin.setEncoding('utf8');
  let raw = '';
  for await (const chunk of process.stdin) raw += chunk;
  return raw.replace(/\r?\n$/, '');
}

async function api(method, path, body) {
  if (!TOKEN) fail('not signed in. Run: kaiva-bridge login   (CI: set KAIVA_BRIDGE_TOKEN to a Kaiva CLI key)');
  const res = await bridgeFetch(`${BASE}${path}`, {
    redirect: 'error', // the key is for this address only: a redirect is refused, never followed
    method,
    headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
    body: body ? JSON.stringify(body) : undefined,
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  if (!res.ok) fail(apiFailure(res.status, data));
  return data;
}
function apiFailure(status, data) {
  /* A database whose certificate could not be checked: say how to go on from the
     command line, as the console's certificate panel does. */
  const tlsHint = data?.tls ? '\nadd --ca-file <provider-ca.pem> to check it against your provider\'s CA, or --no-verify-tls to connect without checking the certificate' : '';
  /* A saved login that stopped working (revoked, or its approver is no longer an
     admin) says how to get a new one; the server's own text is about console keys. */
  const relogin = status === 401 && !ENV_TOKEN && savedLogin ? '\nyour saved login no longer works: run kaiva-bridge login' : '';
  return `${status} ${data?.error || ''}${data?.message ? ` — ${data.message}` : ''}${tlsHint}${relogin}`;
}

/* kaiva cloud delete and recover: the person who made the key confirms with a code. Without one the Management API
   answers 401 confirmation_required and names the method: their authenticator app, or a code it has just emailed them
   (server: mgmtConfirm.js). On a terminal the code is asked for once and the request sent again with it; --code sends
   it from the start (scripts). With neither a terminal nor --code, or with --json, the command stops with the server's
   words and how to give the code, and never waits for input. The code travels only in the X-Kaiva-Confirm header. */
const CONFIRM_REFUSALS = new Set(['confirmation_required', 'code_invalid', 'too_many_attempts', 'code_cooldown', 'too_many_codes', 'person_required']);
// A code as typed: the 6 digits (spaces dropped), or a 2FA backup code. Anything else is never sent.
function confirmCode(raw) {
  const code = String(raw || '').replace(/\s+/g, '');
  return /^[A-Za-z0-9-]{1,32}$/.test(code) ? code : null;
}
async function confirmedApi(method, path, args, what) {
  if (!TOKEN) fail('not signed in. Run: kaiva-bridge login   (CI: set KAIVA_BRIDGE_TOKEN to a Kaiva CLI key)');
  let code = null;
  if (args.includes('--code')) {
    code = confirmCode(flag(args, 'code'));
    if (!code) fail('That code didn’t work. Try again.');
  }
  const send = async (c) => {
    const res = await bridgeFetch(`${BASE}${path}`, {
      redirect: 'error', // the key is for this address only: a redirect is refused, never followed
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(c ? { 'X-Kaiva-Confirm': c } : {}) },
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { status: res.status, ok: res.ok, data };
  };
  let r = await send(code);
  if (r.status === 401 && r.data?.error === 'confirmation_required' && !code) {
    const asked = String(r.data.message || 'Enter the code to continue.');
    const method = r.data.method === 'totp' || r.data.method === 'email' ? r.data.method : null;
    if (JSON_MODE || !process.stdin.isTTY) {
      if (JSON_MODE) out({ error: 'confirmation_required', method, message: plain(asked), ...what });
      fail(`${asked} Run it again with --code <code>.`);
    }
    const typed = await ask(plain(`${asked}\nCode: `));
    if (!String(typed).trim()) fail('nothing was changed: no code was entered.');
    code = confirmCode(typed);
    if (!code) fail('That code didn’t work. Try again.');
    r = await send(code);
  }
  if (!r.ok) {
    const e = r.data?.error;
    if (CONFIRM_REFUSALS.has(e)) {
      if (JSON_MODE) out({ error: e, message: plain(String(r.data.message || '')), ...what });
      fail(r.data.message || e);
    }
    fail(apiFailure(r.status, r.data));
  }
  return r.data;
}

const gatewayUrl = (slug) => `${ROOT}/api/bridge/mcp/${slug}`;

// postgres://user:secret@host:5432/db → postgres://user:***@host:5432/db
const redactConn = (conn) => String(conn).replace(/\/\/([^:/@]+):[^@]*@/, '//$1:***@');

/* --db: the project's database, from $DATABASE_URL (or --db-env NAME) in the environment, else in .env.local
   or .env in this folder. The address carries the password, so it is never put on the command line or printed. */
function envFileValue(file, name) {
  let text;
  try { text = readFileSync(file, 'utf8'); } catch { return undefined; }
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq <= 0 || line.slice(0, eq).trim() !== name) continue;
    let v = line.slice(eq + 1).trim();
    const q = v[0];
    if (q === '"' || q === "'") {
      // Quoted: up to the closing quote; anything after it (a comment) is not part of the value.
      const end = v.indexOf(q, 1);
      v = end > 0 ? v.slice(1, end) : v.slice(1);
    } else {
      const hash = v.indexOf(' #');
      if (hash >= 0) v = v.slice(0, hash).trim();
    }
    return v;
  }
  return undefined;
}
function databaseFromEnv(name) {
  if (process.env[name]) return { value: process.env[name], where: `$${name}` };
  for (const f of ['.env.local', '.env']) {
    const v = envFileValue(join(process.cwd(), f), name);
    if (v) return { value: v, where: `${name} in ${f}` };
  }
  return null;
}
// Which engine an address is for. Only the scheme or the key names are read; the value is never echoed.
function databaseKind(conn) {
  const c = String(conn || '').trim();
  const lower = c.slice(0, 16).toLowerCase();
  if (lower.startsWith('postgres://') || lower.startsWith('postgresql://')) return 'postgres';
  if (lower.startsWith('mysql://') || lower.startsWith('mariadb://')) return 'mysql';
  if (lower.startsWith('sqlserver://') || lower.startsWith('mssql://')) return 'sqlserver';
  if (!c.includes('://') && c.includes('=')) {
    const keys = c.split(';').map((part) => part.slice(0, Math.max(0, part.indexOf('='))).trim().toLowerCase());
    if (keys.some((k) => ['server', 'data source', 'address', 'addr', 'network address'].includes(k))) return 'sqlserver';
  }
  return null;
}

/* The setup check every push and try ends with: does a real call work, is anything that writes switched on, is the
   tool list small enough for an AI to read, and can a tool read data that looks private. It informs; it never
   changes the server. */
const READ_METHODS = new Set(['GET', 'HEAD', 'SELECT', 'QUERY']);
const PRIVATE_PARTS = new Set(['password', 'passwd', 'pwd', 'secret', 'secrets', 'token', 'tokens', 'apikey', 'credential',
  'credentials', 'ssn', 'session', 'sessions', 'otp', 'totp', 'mfa', 'salt', 'privatekey', 'refresh']);
function looksPrivate(identifier) {
  const parts = String(identifier).toLowerCase().split(/[^a-z0-9]+/).filter(Boolean);
  for (let i = 0; i < parts.length; i += 1) {
    if (PRIVATE_PARTS.has(parts[i])) return true;
    if (i + 1 < parts.length && PRIVATE_PARTS.has(parts[i] + parts[i + 1])) return true; // api_key, private_key
  }
  return false;
}
function setupFindings(tools) {
  const on = tools.filter((t) => t.exposed !== false);
  const writes = on.filter((t) => !READ_METHODS.has(String(t.method || '').toUpperCase())).map((t) => t.name);
  const chars = on.reduce((n, t) => n + String(t.name || '').length + String(t.description || '').length
    + JSON.stringify(t.input_schema || t.inputSchema || {}).length, 0);
  const privateLooking = [];
  for (const t of on) {
    const columns = (t.input_schema || t.inputSchema || {}).properties?.columns?.items?.enum;
    const cols = Array.isArray(columns) ? columns.filter((c) => typeof c === 'string' && looksPrivate(c)) : [];
    if (cols.length || looksPrivate(t.name || '')) privateLooking.push({ tool: t.name, columns: cols.slice(0, 5) });
  }
  return { toolCount: on.length, approxTokens: Math.ceil(chars / 4), writesOn: writes, privateLooking };
}
// The tool a first call uses: one that reads and needs no input, preferring a get or list.
function firstCallTool(tools) {
  const ok = tools.filter((t) => t.exposed !== false && READ_METHODS.has(String(t.method || '').toUpperCase())
    && !((t.input_schema || t.inputSchema || {}).required || []).length);
  return ok.find((t) => /^(get|list)_/.test(t.name)) || ok[0] || null;
}
function sayFindings(f, where) {
  if (f.writesOn.length) say(`check  ${f.writesOn.length} tool${f.writesOn.length === 1 ? '' : 's'} that change data are switched on: ${f.writesOn.slice(0, 5).join(', ')}${f.writesOn.length > 5 ? ', …' : ''}`);
  else say('check  nothing that changes data is switched on');
  const big = f.toolCount > 40 || f.approxTokens > 10000;
  say(`check  ${f.toolCount} tool${f.toolCount === 1 ? '' : 's'}, about ${f.approxTokens.toLocaleString('en-GB')} tokens for the AI to read${big ? ` (large: switch off what the task does not need${where ? ` in ${where}` : ''})` : ''}`);
  if (f.privateLooking.length) {
    say(`check  ${f.privateLooking.length} tool${f.privateLooking.length === 1 ? '' : 's'} can read data that looks private: ${f.privateLooking.slice(0, 5).map((p) => p.columns.length ? `${p.tool} (${p.columns.join(', ')})` : p.tool).join('; ')}`);
    say(`       if your AI should not see it, switch ${f.privateLooking.length === 1 ? 'it' : 'them'} off${where ? ` in ${where}` : ''}`);
  }
}

/* "Your API needs a key" (19 Dec 2026): the Management API answers credential_needed (publish, introspect, a server's
   read) when the API's spec says calls need a key and the server has none. A coding agent published 80 tools that way
   and learnt it only from its first call's 401. One line with the command that adds it. The header or parameter name
   is the spec's own text, so it is printed only when it is a plain name that a shell reads as one word; otherwise
   <name>, for the person to fill in. The server id is Kaiva's (a UUID); anything else prints as <server-id>. */
const CREDENTIAL_TYPES = ['bearer', 'basic', 'header', 'query'];
const PLAIN_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
function credentialCommand(id, needed) {
  if (!needed || typeof needed !== 'object' || !CREDENTIAL_TYPES.includes(needed.type)) return null;
  const sid = typeof id === 'string' && /^[A-Za-z0-9-]{1,64}$/.test(id) ? id : '<server-id>';
  const name = typeof needed.name === 'string' && PLAIN_NAME.test(needed.name) ? needed.name : '<name>';
  const extra = needed.type === 'basic' ? ' --username <username>' : needed.type === 'bearer' ? '' : ` --name ${name}`;
  return `kaiva-bridge credential set ${sid} --type ${needed.type}${extra} --secret-stdin`;
}
function sayCredentialNeeded(id, needed) {
  const cmd = credentialCommand(id, needed);
  if (cmd) say(`add the API key: ${cmd}   (its spec says calls need one, and none is set)`);
  return cmd;
}

async function push(args) {
  const name = args[0];
  if (!name || name.startsWith('--')) fail('usage: kaiva-bridge push <name> --openapi <url> | --graphql <url> | --mcp <url> | --postgres <conn> | --mysql <conn> | --sqlserver <conn> | --docs <files>');
  if (args.includes('--docs')) return pushDocs(name, args);
  // A flag's value, unless the next word is another flag (--postgres --secret-stdin).
  const val = (n) => { const v = flag(args, n); return v && !v.startsWith('--') ? v : undefined; };
  let sourceType = ['openapi', 'graphql', 'mcp', 'postgres', 'mysql', 'sqlserver'].find((t) => args.includes(`--${t}`));
  let fromEnv = null;
  if (args.includes('--db')) {
    if (sourceType) fail(`use --db or --${sourceType}, not both`);
    if (args.includes('--secret-stdin')) fail('--db reads the address from the environment or .env; --secret-stdin is not needed');
    const varName = val('db-env') || 'DATABASE_URL';
    if (!/^[A-Za-z_][A-Za-z0-9_]{0,63}$/.test(varName)) fail('--db-env takes the name of an environment variable');
    fromEnv = databaseFromEnv(varName);
    if (!fromEnv) fail(`${varName} is not set here, and not in .env.local or .env in this folder. Set it, or use --postgres, --mysql or --sqlserver with --secret-stdin`);
    sourceType = databaseKind(fromEnv.value);
    if (!sourceType) fail(`${fromEnv.where} is not a Postgres, MySQL, MariaDB or SQL Server address (postgres://, mysql://, mariadb://, sqlserver:// or Server=…;Database=…)`);
    say(`using ${fromEnv.where}: a ${{ postgres: 'Postgres', mysql: 'MySQL or MariaDB', sqlserver: 'SQL Server' }[sourceType]} database`);
  }
  if (!sourceType) fail('one of --openapi <url>, --graphql <url>, --mcp <url>, --postgres <conn-string>, --mysql <conn-string>, --sqlserver <conn-string> or --db is required');
  // A database source's connection string is its credential (Postgres, MySQL or SQL Server).
  const isDb = sourceType === 'postgres' || sourceType === 'mysql' || sourceType === 'sqlserver';
  let rawUrl = fromEnv ? fromEnv.value : val(sourceType);
  let token = val('token');
  /* The connection string carries the database password and --token is an API
     credential, so both can come from stdin instead of argv (the same
     --secret-stdin as credential set): the connection string for a database,
     the bearer token otherwise. */
  if (args.includes('--secret-stdin')) {
    if (isDb ? rawUrl : token) fail(`pass the ${isDb ? 'connection string' : 'token'} on stdin or as an argument, not both`);
    const secret = await readSecretStdin();
    if (isDb) rawUrl = secret; else token = secret;
  } else if (!fromEnv && (isDb ? rawUrl : token)) {
    process.stderr.write(plain(`warning: ${isDb ? `--${sourceType}` : '--token'} leaves the secret in shell history and visible to other processes. Use --secret-stdin instead.\n`));
  }
  if (!rawUrl) fail(`--${sourceType} needs a ${isDb ? 'connection string (or --secret-stdin)' : 'URL'}`);
  const auth = isDb ? { connectionString: rawUrl }
    : token ? { type: 'bearer', token } : undefined;
  // A connection string carries the password. It travels ONLY inside `auth`
  // (sealed at rest server-side); source_url gets a redacted form, since that
  // column is echoed back by list/detail endpoints and shown in the console.
  /* A SQL Server string may be its key=value form ("…;Password=…"), which redactConn cannot see into, so none is sent:
     the server builds the display address itself from the sealed string. */
  const sourceUrl = sourceType === 'sqlserver' ? undefined : isDb ? redactConn(rawUrl) : rawUrl;

  /* Repeat-safe: a server with this name is reused, never duplicated, so a coding
     agent (or a person) can run the same push again. It is read again from its
     source; which tools are exposed is left as it is, since someone may have
     chosen them. A name already used for a different kind of source stops here. */
  const existing = ((await api('GET', '/servers')).servers || []).find((s) => s.name === name);
  if (existing && existing.source_type !== sourceType) {
    const kind = { openapi: 'an OpenAPI spec', postgres: 'a Postgres database', mysql: 'a MySQL or MariaDB database', sqlserver: 'a SQL Server database', graphql: 'a GraphQL API', mcp: 'a remote MCP server' }[existing.source_type] || 'another kind of source';
    fail(`a server named "${name}" already exists for ${kind}. Use another name, or delete that server first.`);
  }
  let server = existing;
  if (existing) {
    say(`${name} already exists (${existing.id}), reading its source again…`);
  } else {
    say(`creating ${name} (${sourceType})…`);
    const created = await api('POST', '/servers', { name, sourceType, sourceUrl, auth });
    server = created.server || created;
    say(`introspecting…`);
  }
  /* Certificate choice for a database source, the same two the console offers:
     verify against the provider's CA, or connect without checking (explicit). */
  const caFile = val('ca-file');
  if (caFile) {
    const { readFileSync } = await import('node:fs');
    let caPem;
    try { caPem = readFileSync(caFile, 'utf8'); } catch { fail(`cannot read --ca-file ${caFile}`); }
    await api('PATCH', `/servers/${server.id}/tls`, { mode: 'verify', caPem });
    say('certificate will be checked against the CA you gave');
  } else if (args.includes('--no-verify-tls')) {
    await api('PATCH', `/servers/${server.id}/tls`, { mode: 'skip', acknowledge: true });
    say('warning: connecting without checking the database certificate (the connection is still encrypted)');
  }
  const intro = await api('POST', `/servers/${server.id}/introspect`);
  const held = (intro?.pending || intro?.server?.pending)?.changes?.exposedAndChanged || [];
  const detail = await api('GET', `/servers/${server.id}`);
  const tools = detail.server?.tools || detail.tools || [];
  /* Exposure is chosen here only for a server that has never gone live (new, or an
     earlier push that stopped at the certificate step); a live server keeps the
     tools someone chose. */
  const neverLive = !existing || existing.state !== 'live';
  /* Every tool starts off (founder, 23 Dec 2026), as in the console. --read-only is the person's own choice to switch on
     the operations that read (GET and HEAD from an API spec; every database tool is a read); without it the server stays
     a draft until someone switches tools on and publishes. */
  const READS = new Set(['GET', 'HEAD', 'SELECT', 'QUERY']);
  const readOnlyPush = args.includes('--read-only');
  const toExpose = readOnlyPush ? tools.filter((t) => READS.has(String(t.method || '').toUpperCase())) : [];
  if (neverLive && toExpose.length) {
    const rest = tools.length - toExpose.length;
    say(`exposing ${toExpose.length} tool${toExpose.length === 1 ? '' : 's'}${rest ? ` (${rest} left off)` : ''}…`);
    for (const t of toExpose) await api('PATCH', `/servers/${server.id}/tools/${t.id}`, { exposed: true });
  }
  const chosen = new Set([...tools.filter((t) => t.exposed), ...(neverLive ? toExpose : [])].map((t) => t.id));
  const leftOff = tools.length - chosen.size;
  if (neverLive && !chosen.size) {
    const needs = (detail.server || detail).credential_needed || null;
    say(`\ndraft: ${tools.length} tool${tools.length === 1 ? '' : 's'} found, all off.`);
    say('switch on the ones you want and publish: the console, MCP servers, then this server, Tools.');
    if (!readOnlyPush) say(`or switch on every tool that only reads now: the same push with --read-only`);
    const fix = needs ? sayCredentialNeeded(server.id, needs) : null;
    out({ id: server.id, name, slug: server.slug, endpoint: gatewayUrl(server.slug), sourceType, reused: !!existing, live: false, tools: tools.length, exposed: 0, writesLeftOff: leftOff, held,
      ...(fix ? { credentialNeeded: { type: needs.type, fix } } : {}) });
    return;
  }
  const state = detail.server?.state || detail.state;
  const published = state !== 'live' ? await api('POST', `/servers/${server.id}/publish`) : null;
  // The API's key, when its spec requires one and none is set: the publish answer's word, or the server's read above.
  const credentialNeeded = (published ? published.credential_needed : (detail.server || detail).credential_needed) || null;
  const endpoint = gatewayUrl(server.slug);
  const exposed = chosen.size;
  say(`\nLIVE  ${endpoint}`);
  if (held.length) {
    say(`held: ${held.join(', ')} changed meaning and is NOT being served yet. release with: kaiva-bridge promote ${server.id}`);
    process.exitCode = 3;
  }
  /* The setup check: the tools as they are now served, one real call with a tool that reads and needs no input, and
     what the AI is given. The call goes through the console's test path (readOnly), so it never counts as a client's. */
  let check;
  if (!args.includes('--no-check')) {
    const now = await api('GET', `/servers/${server.id}`);
    const served = (now.server?.tools || now.tools || []).filter((t) => t.exposed);
    const findings = setupFindings(served);
    const pick = firstCallTool(served);
    let firstCall;
    if (!pick) firstCall = { status: 'not_run', reason: 'no tool that reads and needs no input; try one with kaiva-bridge invoke' };
    else {
      const r = await tryApi('POST', `/servers/${server.id}/tools/${pick.id}/invoke`, { arguments: {}, readOnly: true });
      firstCall = r.ok && r.data?.ok
        ? { status: 'passed', tool: pick.name, ms: r.data.latencyMs, ...(r.data.simulated ? { simulated: true } : {}) }
        : { status: 'failed', tool: pick.name, reason: plain(String(r.data?.title || r.data?.message || r.data?.error || r.status || r.network || 'no answer')).slice(0, 300), fix: `kaiva-bridge doctor ${server.id} --call ${pick.name}` };
    }
    say('');
    if (firstCall.status === 'passed') say(`check  first call: ${firstCall.tool} answered in ${firstCall.ms}ms${firstCall.simulated ? ' (test mode: a recorded answer)' : ''}`);
    else if (firstCall.status === 'failed') say(`check  first call: ${firstCall.tool} failed: ${firstCall.reason}\n       fix: ${firstCall.fix}`);
    else say(`check  first call: not run (${firstCall.reason})`);
    sayFindings(findings, `the console: Servers, ${name}, Tools`);
    check = { firstCall, ...findings };
  }
  /* Said unless a first call just worked without one (an API whose spec declares a key it does not check). */
  let keyFix = null;
  if (credentialNeeded && !(check && check.firstCall.status === 'passed')) {
    say('');
    keyFix = sayCredentialNeeded(server.id, credentialNeeded);
  }
  say(`\nnext: kaiva-bridge key ${server.id} --label <client> --replace   (a Kaiva Bridge key for your agent)`);
  out({ id: server.id, name, slug: server.slug, endpoint, sourceType, reused: !!existing, tools: tools.length, exposed, writesLeftOff: neverLive ? leftOff : 0, held, ...(check ? { check } : {}),
    ...(keyFix ? { credentialNeeded: { type: credentialNeeded.type, fix: keyFix } } : {}) });
}

/* Documents: a documents server, then each file sent one at a time (as the console
   does), then, unless --no-wait, a wait until every file has been read. Its tools
   are read with the first ready document and start off. Repeat-safe like the other sources: the
   same name reuses the server, and a file name already there becomes its new version. */
const DOC_EXT = new Set(['.pdf', '.docx', '.png', '.jpg', '.jpeg', '.txt', '.md', '.markdown']);
const sleep = (ms) => new Promise((r) => { setTimeout(r, ms); });
async function pushDocs(name, args) {
  const { readFileSync, statSync, readdirSync } = await import('node:fs');
  const path = await import('node:path');
  const given = [];
  for (let j = args.indexOf('--docs') + 1; j < args.length && !args[j].startsWith('--'); j += 1) given.push(args[j]);
  if (!given.length) fail('--docs needs one or more files or folders: kaiva-bridge push handbook --docs ./policies');
  const files = [];
  for (const g of given) {
    let st;
    try { st = statSync(g); } catch { fail(`cannot read ${g}`); }
    if (st.isDirectory()) {
      for (const f of readdirSync(g).sort()) {
        const fp = path.join(g, f);
        if (!DOC_EXT.has(path.extname(f).toLowerCase())) continue;
        /* Only real files inside a folder. A link planted in a cloned repository
           (notes.md -> a private file elsewhere on the machine) would otherwise be read
           and sent up as a document (BR-088). A file named on the command line is
           followed, because the person chose it. */
        const entry = lstatSync(fp);
        if (entry.isSymbolicLink()) { say(`  skipped ${fp}: a link, not a file`); continue; }
        if (entry.isFile()) files.push(fp);
      }
    } else files.push(g);
  }
  if (!files.length) fail('no PDF, Word, PNG, JPEG, text or Markdown files found there');

  const existing = ((await api('GET', '/servers')).servers || []).find((s) => s.name === name);
  if (existing && existing.source_type !== 'documents') fail(`a server named "${name}" already exists for another kind of source. Use another name, or delete that server first.`);
  let server = existing;
  if (existing) say(`${name} already exists (${existing.id}), adding files…`);
  else {
    say(`creating ${name} (documents)…`);
    server = (await api('POST', '/documents/servers', { name })).server;
  }

  const sent = [];
  const refused = [];
  for (const f of files) {
    const base = path.basename(f);
    for (let attempt = 0; ; attempt += 1) {
      const form = new FormData();
      form.append('file', new Blob([readFileSync(f)]), base);
      const res = await bridgeFetch(`${BASE}/documents/servers/${server.id}/documents`, { redirect: 'error', method: 'POST', headers: { Authorization: `Bearer ${TOKEN}` }, body: form });
      let data = null;
      try { data = await res.json(); } catch { /* empty */ }
      // Sent too fast: the console waits and tries again, and so does this.
      if (res.status === 429 && attempt < 6) { say('  pausing a moment (upload rate)…'); await sleep(15000); continue; }
      if (!res.ok) {
        const error = data?.message || data?.error || `HTTP ${res.status}`;
        refused.push({ file: base, error });
        say(`  not accepted: ${base}: ${error}`);
      } else {
        sent.push({ file: base, id: data.document.id });
        say(`  sent ${base}`);
      }
      break;
    }
  }

  let docs = [];
  if (sent.length && !args.includes('--no-wait')) {
    say(`reading ${sent.length} file${sent.length === 1 ? '' : 's'}…`);
    const ids = new Set(sent.map((x) => x.id));
    const until = Date.now() + 30 * 60 * 1000;
    const shown = new Map();
    for (;;) {
      docs = ((await api('GET', `/documents/servers/${server.id}`)).documents || []).filter((d) => ids.has(d.id));
      for (const d of docs) {
        const where = d.pending_version === null ? (d.state === 'failed' ? 'failed' : 'ready') : (/^\d+\/\d+$/.test(d.phase || '') ? `page ${d.phase.replace('/', ' of ')}` : (d.phase || 'queued'));
        if (shown.get(d.id) !== where) { shown.set(d.id, where); say(`  ${d.name}: ${where}`); }
      }
      if (docs.length && docs.every((d) => d.pending_version === null)) break;
      if (Date.now() > until) { say('still reading after 30 minutes; check the console for the rest'); break; }
      await sleep(3000);
    }
  }

  const detail = await api('GET', `/servers/${server.id}`);
  const state = detail.server?.state || detail.state;
  const endpoint = gatewayUrl(server.slug);
  const failed = docs.filter((d) => d.state === 'failed');
  if (state === 'live') say(`\nLIVE  ${endpoint}`);
  else if (docs.some((d) => d.live_version > 0)) say(`\nready. Its tools start off: switch on the ones you want and publish, in the Kaiva console.\naddress once published: ${endpoint}`);
  else say('\nits tools appear once the first document is ready. Switch on the ones you want and publish, in the Kaiva console.');
  for (const d of failed) say(`failed: ${d.name}: ${d.error || 'could not be read'}`);
  if (state === 'live') say(`\nnext: kaiva-bridge key ${server.id} --label <client> --replace   (a Kaiva Bridge key for your agent)`);
  if (refused.length || failed.length) process.exitCode = 1;
  out({
    id: server.id, name, slug: server.slug, endpoint, sourceType: 'documents', reused: !!existing, live: state === 'live',
    documents: sent.map((x) => { const d = docs.find((y) => y.id === x.id); return { file: x.file, id: x.id, state: d ? (d.pending_version === null ? d.state : 'reading') : 'sent', pages: d ? d.pages : null, error: d?.error || null }; }),
    refused,
  });
}

// GET /servers/:id returns the server with its tools. The management route passes
// through whatever the service returned, so accept both shapes.
async function fetchTools(serverId) {
  const r = await api('GET', `/servers/${serverId}`);
  const s = r.server || r;
  return s.tools || [];
}

/* ── login / logout ────────────────────────────────────────────────────────
   Device sign-in: this machine asks for a code, a person approves the code in the
   console, and the next poll collects a Kaiva CLI key, once. The browser page is
   opened at a fixed address and the code is typed there, never put in a link. */
const CONSOLE = trimSlashes(process.env.KAIVA_BRIDGE_CONSOLE_URL
  || (new URL(ROOT).hostname === 'api.kaiv.ai' ? 'https://app.kaiv.ai' : ROOT));

function openBrowser(url) {
  const [bin, argv] = process.platform === 'darwin' ? ['open', [url]]
    : process.platform === 'win32' ? ['cmd', ['/c', 'start', '""', url]]
      : ['xdg-open', [url]];
  try {
    const child = spawn(bin, argv, { stdio: 'ignore', detached: true });
    child.on('error', () => {}); // no browser here: the address is printed anyway
    child.unref();
  } catch { /* printed anyway */ }
}

async function cliAuth(path, body) {
  const res = await bridgeFetch(`${ROOT}/api/bridge/cli-auth/${path}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  let data = null;
  try { data = await res.json(); } catch { /* empty */ }
  return { res, data };
}

async function login(args) {
  if (ENV_TOKEN) warn('note: KAIVA_BRIDGE_TOKEN is set, so commands in this shell keep using it until you unset it.\n');
  const { res, data } = await cliAuth('start', { client: hostname() });
  if (!res.ok || !data?.deviceCode) fail(`could not start a login: ${data?.message || res.status}`);
  const page = `${CONSOLE}/bridge/app/cli`;
  say(`Your code: ${data.userCode}`);
  say(`Approve it at ${page} (you must be an owner or admin of the workspace).`);
  if (!args.includes('--no-browser') && process.stdout.isTTY && !process.env.CI) openBrowser(page);
  say('Waiting for approval...');
  let wait = Math.max(1, Number(data.interval) || 3) * 1000;
  const until = Date.now() + (Number(data.expiresIn) || 600) * 1000;
  while (Date.now() < until) {
    await new Promise((r) => setTimeout(r, wait));
    let poll;
    try { poll = await cliAuth('poll', { deviceCode: data.deviceCode }); } catch { continue; } // a network blip: try again
    if (poll.res.status === 429) { wait += 3000; continue; }
    if (!poll.res.ok) continue;
    const st = poll.data?.status;
    if (st === 'pending') continue;
    if (st === 'approved' && typeof poll.data.key === 'string' && poll.data.key.startsWith('kv_mgmt_')) {
      const all = readSaved();
      const previous = Object.prototype.hasOwnProperty.call(all.logins, BASE) ? all.logins[BASE] : null;
      all.logins[BASE] = { token: poll.data.key, workspace: poll.data.workspace || null, label: poll.data.keyLabel || null, savedAt: new Date().toISOString() };
      writeSaved(all);
      /* Signing in again (perhaps as someone else) must not leave the earlier key
         working: it is revoked once the new one is safely saved. Best effort; a
         key the server already refuses needs nothing more. */
      if (previous && typeof previous.token === 'string' && previous.token !== poll.data.key) {
        try {
          const res = await bridgeFetch(`${BASE}/session`, { redirect: 'error', method: 'DELETE', headers: { Authorization: `Bearer ${previous.token}` } });
          if (!res.ok && res.status !== 401) process.stderr.write(plain(`warning: the previous key "${previous.label || 'CLI'}" could not be revoked (${res.status}). Revoke it in the console under Keys & access.\n`));
        } catch {
          process.stderr.write(plain(`warning: the previous key "${previous.label || 'CLI'}" could not be revoked. Revoke it in the console under Keys & access.\n`));
        }
      }
      const name = poll.data.workspace?.name || poll.data.workspace?.id || ACCOUNT;
      say(`Signed in to the ${name} workspace.`);
      out({ workspace: poll.data.workspace || null, keyLabel: poll.data.keyLabel || null, credentials: CRED_FILE });
      return;
    }
    if (st === 'denied' && poll.data.reason === 'approver_not_permitted') fail('the person who approved this sign-in is no longer an owner or admin. Run kaiva-bridge login again and have an owner or admin approve it.');
    if (st === 'denied') fail('the sign-in was denied in the console.');
    if (st === 'expired') fail('the code expired. Run kaiva-bridge login again.');
    if (st === 'used') fail('this code was already used. Run kaiva-bridge login again.');
    fail('this login is no longer valid. Run kaiva-bridge login again.');
  }
  fail('the code expired before it was approved. Run kaiva-bridge login again.');
}

async function logout() {
  const all = readSaved();
  const entry = Object.prototype.hasOwnProperty.call(all.logins, BASE) ? all.logins[BASE] : null;
  if (!entry) {
    say(`Not signed in to ${ACCOUNT} on this machine.`);
  } else {
    // Revoke the key first, so it stops working even if it was copied. A key the
    // server already refuses (revoked in the console) is just removed here.
    let revoked = false;
    try {
      const res = await bridgeFetch(`${BASE}/session`, { redirect: 'error', method: 'DELETE', headers: { Authorization: `Bearer ${entry.token}` } });
      revoked = res.ok;
      if (!res.ok && res.status !== 401) process.stderr.write(plain(`warning: the key could not be revoked (${res.status}). Revoke "${entry.label || 'CLI'}" in the console under Keys & access.\n`));
    } catch {
      process.stderr.write(plain(`warning: could not reach Kaiva to revoke the key. Revoke "${entry.label || 'CLI'}" in the console under Keys & access.\n`));
    }
    delete all.logins[BASE];
    if (Object.keys(all.logins).length) writeSaved(all); else rmSync(CRED_FILE, { force: true });
    // When the revoke failed, the warning above already says to revoke it in Keys & access.
    say(`Signed out of the ${entry.workspace?.name || ACCOUNT} workspace.`);
  }
  if (ENV_TOKEN) say('KAIVA_BRIDGE_TOKEN is still set, so commands in this shell keep using that key.');
}

/* ── install / uninstall: put a server into an AI client's own config ──────
   Two clients, each in its own documented config format:
     claude-code  ./.mcp.json (project; Claude Code asks once before using it), or
                  --global: user scope through Claude Code's own `claude mcp` command
     cursor       ~/.cursor/mcp.json (all projects), or --project: ./.cursor/mcp.json
   By default the entry holds only the server's address: the client signs in with
   the person's Kaiva account (OAuth) the first time, so no secret is written to
   disk. --key writes a Kaiva Bridge key scoped to this one server instead. A management
   key is never written: this CLI's own login is not the client's.
   Repeat-safe: an entry already pointing at this server is left as it is. Other
   entries in the file are kept exactly; the previous file is saved beside it. */
const CLIENTS = {
  'claude-code': {
    label: 'Claude Code',
    where: (o) => (o.global ? 'all projects' : "this folder's .mcp.json"),
    file: (o) => (o.global ? null : join(process.cwd(), '.mcp.json')),
    entry: (url, key) => ({ type: 'http', url, ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}) }),
    signIn: (name) => `In Claude Code, run /mcp, choose ${name} and sign in with your Kaiva Bridge account.`,
  },
  cursor: {
    label: 'Cursor',
    where: (o) => (o.project ? "this folder's .cursor/mcp.json" : '~/.cursor/mcp.json'),
    file: (o) => (o.project ? join(process.cwd(), '.cursor', 'mcp.json') : join(homedir(), '.cursor', 'mcp.json')),
    entry: (url, key) => ({ url, ...(key ? { headers: { Authorization: `Bearer ${key}` } } : {}) }),
    signIn: (name) => `In Cursor, open Settings, then MCP, and click Connect next to ${name} to sign in with your Kaiva Bridge account.`,
  },
};
/* One key per installation: the client, this machine and the config file it was
   written into. A shared label let one machine's uninstall or re-install revoke
   another machine's key for the same server. */
// A name in an example command when it is safe to type as is, otherwise the id.
const serverRef = (server) => (/^[A-Za-z0-9._-]+$/.test(String(server.name || '')) ? server.name : server.id);
const installKeyLabel = (client, file) => {
  const where = createHash('sha256').update(`${hostname()}\0${file || 'global'}`).digest('hex').slice(0, 10);
  return `${client} · ${String(hostname()).slice(0, 40)} · ${where} (kaiva-bridge install)`;
};

/* Clients this command does not write to (yet). Saying "installed" for them would
   be false, so they get the steps to do it by hand and a non-zero exit (2). */
const MANUAL_CLIENTS = {
  // The same steps and snippets as the console's Connect tab.
  codex: (name, url) => `Add to ~/.codex/config.toml:\n\n[mcp_servers.${name}]\nurl = "${url}"\nhttp_headers = { "Authorization" = "Bearer <key>" }\n\nMake the key with: kaiva-bridge key <server> --label codex --replace`,
  vscode: (name, url) => `Add to .vscode/mcp.json:\n\n{ "servers": { "${name}": { "type": "http", "url": "${url}", "headers": { "Authorization": "Bearer <key>" } } } }\n\nMake the key with: kaiva-bridge key <server> --label vscode --replace`,
  'claude-desktop': (name, url) => `Claude on the web or desktop. No key needed.\n1. Open Settings → Connectors → Add → Add custom connector.\n2. Paste this as the connector URL, then click Add (leave advanced settings empty):\n   ${url}\n3. Click Connect and sign in with your Kaiva Bridge account.`,
  chatgpt: (name, url) => `ChatGPT. No key needed.\n1. Open Settings → Security and login, and turn on Developer mode.\n2. Go to ChatGPT Plugins, click +, and give it a name.\n3. Under Connection, paste this as the MCP server URL:\n   ${url}\n4. If asked how to authenticate, choose OAuth, then sign in with your Kaiva Bridge account.`,
};
async function manualInstall(ref, client, remove) {
  const server = await resolveServer(ref);
  const url = gatewayUrl(server.slug);
  say(`kaiva-bridge does not ${remove ? 'remove servers from' : 'install into'} ${client} yet. Nothing was changed.`);
  if (!remove) { say(''); say(MANUAL_CLIENTS[client](entryName(server.name) || server.slug, url)); }
  out({ client, installed: false, url, manual: true });
  process.exitCode = 2;
}
const entryName = (s) => (String(s || '').toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '').slice(0, 48));

async function resolveServer(ref) {
  const list = (await api('GET', '/servers')).servers || [];
  const hits = list.filter((s) => s.id === ref || s.slug === ref || s.name === ref);
  if (!hits.length) fail(`no server "${ref}" in this workspace. Run: kaiva-bridge servers`);
  if (hits.length > 1) fail(`"${ref}" matches ${hits.length} servers. Use its id: kaiva-bridge servers`);
  return hits[0];
}

function readClientConfig(file) {
  /* A config file or folder that is a link could point anywhere: at another
     project, or at this CLI's own saved key, whose JSON would then be copied into
     the project's file. The folder and file must be real, not links. */
  for (const p of [dirname(file), file]) {
    let st = null;
    try { st = lstatSync(p); } catch { /* not there yet: created as a real one */ }
    if (st && st.isSymbolicLink()) fail(`${p} is a link to somewhere else, so it was left unchanged. Edit the real file, or remove the link, and run this again.`);
    if (st && p === file && !st.isFile()) fail(`${file} is not a regular file, so it was left unchanged.`);
  }
  let raw;
  try { raw = readFileSync(file, 'utf8'); } catch (e) {
    if (e.code === 'ENOENT') return { data: { mcpServers: {} }, existed: false };
    fail(`could not read ${file}: ${e.message}`);
  }
  let data;
  try { data = raw.trim() ? JSON.parse(raw) : {}; } catch {
    fail(`${file} is not valid JSON, so it was left unchanged. Fix it, or remove it, and run this again.`);
  }
  if (!data || typeof data !== 'object' || Array.isArray(data)) fail(`${file} does not hold a JSON object, so it was left unchanged.`);
  if (data.mcpServers == null) data.mcpServers = {};
  if (typeof data.mcpServers !== 'object' || Array.isArray(data.mcpServers)) fail(`"mcpServers" in ${file} is not an object, so the file was left unchanged.`);
  return { data, existed: true, raw };
}

function writeClientConfig(file, data, { existed, raw, secret }) {
  mkdirSync(dirname(file), { recursive: true });
  let mode = secret ? 0o600 : 0o644;
  if (existed) {
    try { mode = statSync(file).mode & 0o777; } catch { /* keep default */ }
    if (secret) mode &= 0o700; // a key in it: nobody else reads it from now on
  }
  /* BR-067: every file is written fresh under an unpredictable name with exclusive
     create, which refuses an existing file or link rather than following it, then
     renamed into place. A rename replaces a link that sits at the backup or config
     name; it never writes through it. */
  const fresh = (suffix, body, m) => {
    const name = `${file}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.${suffix}`;
    const fd = openSync(name, 'wx', m);
    try { writeFileSync(fd, body); } finally { closeSync(fd); }
    try { chmodSync(name, m); } catch { /* Windows */ }
    return name;
  };
  if (existed) renameSync(fresh('bak', raw, mode & 0o600), `${file}.kaiva-bridge.bak`);
  renameSync(fresh('tmp', `${JSON.stringify(data, null, 2)}\n`, mode), file);
}

const urlOf = (entry) => (entry && typeof entry === 'object' ? entry.url : undefined);

async function install(args, { remove = false } = {}) {
  const ref = args[0];
  const client = flag(args, 'client');
  const verb = remove ? 'uninstall' : 'install';
  if (!ref || ref.startsWith('--') || !client) fail(`usage: kaiva-bridge ${verb} <server> --client ${Object.keys(CLIENTS).join('|')} [--name N]${remove ? '' : ' [--key] [--dry-run]'} [--global|--project]`);
  const c = Object.prototype.hasOwnProperty.call(CLIENTS, client) ? CLIENTS[client] : null;
  if (!c && Object.prototype.hasOwnProperty.call(MANUAL_CLIENTS, client)) return manualInstall(ref, client, remove);
  if (!c) fail(`unknown client "${client}". Installs into: ${Object.keys(CLIENTS).join(', ')}. Steps to follow by hand: ${Object.keys(MANUAL_CLIENTS).join(', ')}`);
  const opts = { global: args.includes('--global'), project: args.includes('--project') };
  if (opts.global && client !== 'claude-code') fail('--global is for claude-code; cursor is global by default (use --project for this folder only)');
  if (opts.project && client !== 'cursor') fail('--project is for cursor; claude-code writes this folder\'s .mcp.json by default (use --global for all projects)');
  const dry = args.includes('--dry-run');
  const useKey = args.includes('--key');
  /* `claude mcp add-json` takes the entry as an argument, where any process on the
     machine can read it (ps). A key never travels that way: sign in instead. */
  if (opts.global && useKey) fail('--key cannot be used with --global (the key would pass through the command line). Leave out --key and sign in from Claude Code, or write this folder\'s .mcp.json.');

  const server = await resolveServer(ref);
  if (!remove && server.state !== 'live') fail(`${server.name} is not live yet, so a client could not reach it. Publish it first: kaiva-bridge publish ${server.id}`);
  const url = gatewayUrl(server.slug);
  const name = entryName(flag(args, 'name') || server.name) || entryName(server.slug);

  // Claude Code's user scope belongs to Claude Code: change it through its own command.
  if (opts.global) {
    const claude = (a) => spawnSync('claude', a, { encoding: 'utf8' });
    const probe = claude(['mcp', 'get', name]);
    if (probe.error) fail('the claude command was not found. Install Claude Code, or leave out --global to write this folder\'s .mcp.json.');
    const present = probe.status === 0;
    const pointsHere = present && String(probe.stdout).includes(url);
    if (remove) {
      if (!present) { say(`${name} is not installed in Claude Code. Nothing to remove.`); return; }
      if (!pointsHere) fail(`${name} in Claude Code points somewhere else, so it was left as it is.`);
      if (dry) { say(`would run: claude mcp remove ${name} --scope user`); return; }
      const r = claude(['mcp', 'remove', name, '--scope', 'user']);
      if (r.status !== 0) fail(`claude mcp remove failed: ${(r.stderr || r.stdout || '').trim()}`);
      say(`Removed ${name} from Claude Code (all projects).`);
      return;
    }
    if (present && pointsHere) { say(`${name} is already installed in Claude Code. Nothing changed.`); return; }
    if (present) fail(`Claude Code already has a server called ${name} that points somewhere else. Choose another name with --name.`);
    const json = JSON.stringify(c.entry(url, null));
    if (dry) { say(`would run: claude mcp add-json --scope user ${name} '${json}'`); return; }
    const r = claude(['mcp', 'add-json', '--scope', 'user', name, json]);
    if (r.status !== 0) fail(`claude mcp add-json failed: ${(r.stderr || r.stdout || '').trim()}`);
    say(`Added ${name} to Claude Code (all projects).`);
    say(c.signIn(name));
    say(`Undo: kaiva-bridge uninstall ${serverRef(server)} --client ${client} --global`);
    out({ client, name, url, scope: 'user', key: false });
    return;
  }

  const file = c.file(opts);
  const cfg = readClientConfig(file);
  const servers = cfg.data.mcpServers;
  const own = (k) => Object.prototype.hasOwnProperty.call(servers, k);
  // Already there under any name: that is the entry, never a second one.
  const existing = Object.keys(servers).find((k) => urlOf(servers[k]) === url);

  if (remove) {
    const target = flag(args, 'name') ? (own(name) ? name : null) : existing;
    if (!target) { say(`${server.name} is not installed in ${c.label}. Nothing to remove.`); return; }
    if (urlOf(servers[target]) !== url) fail(`${target} in ${file} points somewhere else, so it was left as it is.`);
    if (dry) { say(`would remove ${target} from ${file}`); return; }
    delete servers[target];
    writeClientConfig(file, cfg.data, cfg);
    await revokeInstallKeys(server.id, client, file);
    say(`Removed ${target} from ${c.label}.`);
    out({ client, name: target, file, removed: true });
    return;
  }

  if (existing) {
    say(`${existing} is already installed in ${c.label}. Nothing changed.`);
    out({ client, name: existing, file, url, changed: false });
    return;
  }
  if (own(name)) fail(`${file} already has a server called ${name} that points somewhere else. Choose another name with --name.`);

  if (dry) {
    say(`would add to ${file}${cfg.existed ? '' : ' (a new file)'}:`);
    say(JSON.stringify({ [name]: c.entry(url, useKey ? 'kv_live_…' : null) }, null, 2));
    say(`other entries kept: ${Object.keys(servers).length}`);
    return;
  }
  const key = useKey ? await mintInstallKey(server.id, client, file, server.name) : null;
  servers[name] = c.entry(url, key);
  writeClientConfig(file, cfg.data, { ...cfg, secret: !!key });
  say(`Added ${name} to ${c.label} (${c.where(opts)}).`);
  if (key && (client === 'claude-code' || opts.project)) say(`This file now holds a key for ${server.name}. Keep it out of git.`);
  if (!key) say(c.signIn(name));
  say(`Undo: kaiva-bridge uninstall ${serverRef(server)} --client ${client}${opts.project ? ' --project' : ''}`);
  out({ client, name, file, url, changed: true, key: !!key });
}

/* One key per client per server: an earlier install key for this pair is revoked
   when a new one is made, and when the entry is uninstalled. */
async function revokeInstallKeys(serverId, client, file) {
  const label = installKeyLabel(client, file);
  const all = (await api('GET', '/keys')).keys || [];
  let n = 0;
  for (const k of all) {
    const ids = k.server_ids || [];
    if (k.label === label && !k.revoked_at && !k.management && ids.length === 1 && ids[0] === serverId) {
      await api('DELETE', `/keys/${k.id}`);
      n += 1;
    }
  }
  return n;
}
async function mintInstallKey(serverId, client, file, serverName) {
  if (await revokeInstallKeys(serverId, client, file)) say(`Replaced the earlier ${CLIENTS[client].label} key for ${serverName}.`);
  const r = await api('POST', '/keys', { label: installKeyLabel(client, file), serverIds: [serverId] });
  const k = r?.key?.key;
  // Only a Kaiva Bridge key ever goes into a client's config.
  if (typeof k !== 'string' || !k.startsWith('kv_live_')) fail('the server did not return a Kaiva Bridge key, so nothing was written.');
  return k;
}

/* ── doctor: why does (or doesn't) this server work in a client? ──────────────
   Steps in the order a client meets them: our own sign-in, the server being live
   with tools exposed, the MCP handshake at its address, the tools a client is
   given, and (only when asked, only a tool that reads) one real call to the
   source. A step that did not run says so; it never reads as passed. The
   handshake uses a temporary Kaiva Bridge key for this server, revoked at the end, or
   the key piped in with --key-stdin. */
async function tryApi(method, path, body) {
  try {
    const res = await bridgeFetch(`${BASE}${path}`, {
      redirect: 'error', // the key is for this address only: a redirect is refused, never followed
      method,
      headers: { Authorization: `Bearer ${TOKEN}`, ...(body ? { 'Content-Type': 'application/json' } : {}) },
      body: body ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    return { ok: res.ok, status: res.status, data };
  } catch (e) {
    return { ok: false, status: 0, data: null, network: e.message };
  }
}

// One JSON-RPC message to the gateway, answered as JSON or as an event stream.
async function mcpCall(url, key, msg, version) {
  const res = await bridgeFetch(url, {
    redirect: 'error', // the key is for this address only: a redirect is refused, never followed
    method: 'POST',
    headers: {
      Authorization: `Bearer ${key}`,
      'Content-Type': 'application/json',
      Accept: 'application/json, text/event-stream',
      ...(version ? { 'MCP-Protocol-Version': version } : {}),
    },
    body: JSON.stringify(msg),
  });
  const text = await res.text();
  if (msg.id === undefined) return { status: res.status, body: null };
  let body = null;
  if ((res.headers.get('content-type') || '').includes('text/event-stream')) {
    for (const line of text.split('\n')) {
      if (!line.startsWith('data:')) continue;
      try { const m = JSON.parse(line.slice(5)); if (m && m.id === msg.id) body = m; } catch { /* not JSON */ }
    }
  } else {
    try { body = JSON.parse(text); } catch { body = null; }
  }
  return { status: res.status, body };
}

const CALL_FIX = {
  credential: (id) => `update the credential: kaiva-bridge credential set ${id} --type bearer --secret-stdin (then: kaiva-bridge credential test ${id})`,
  spec: (id) => `check the source's address on the server's Settings tab in the console; if the source changed, re-read it: kaiva-bridge introspect ${id}`,
  arguments: () => 'see what the source said above; if it names a value, change it in --args (kaiva-bridge tools <server> lists the tool\'s inputs)',
  account: () => 'check your account with the API provider (credit or plan), then try again',
  api: () => 'see what the source said above, and what this operation needs in the API\'s docs',
  retry: () => 'the source failed or did not answer in time: retry shortly; if it persists, check the source is up',
};

async function doctor(args) {
  const ref = args[0];
  if (!ref || ref.startsWith('--')) fail('usage: kaiva-bridge doctor <server> [--call <tool> [--args \'{"k":"v"}\']] [--key-stdin] [--json]');
  const steps = [];
  // Every result carries a stable code, so scripts and support read the same thing.
  const add = (step, status, code, detail, fix) => { steps.push({ step, status, code, detail, ...(fix ? { fix } : {}) }); };
  const ORDER = ['reachability', 'auth', 'publication', 'handshake', 'discovery', 'call'];
  const stop = (name) => { for (const n of ORDER.slice(ORDER.indexOf(name) + 1)) add(n, 'not_run', 'not_run', 'not run: an earlier step failed'); };
  const callName = flag(args, 'call');
  let callArgs = {};
  if (flag(args, 'args')) { try { callArgs = JSON.parse(flag(args, 'args')); } catch { fail('--args must be valid JSON'); } }
  const pipedKey = args.includes('--key-stdin') ? (await readSecretStdin()).trim() : null;
  if (pipedKey && !pipedKey.startsWith('kv_live_')) fail('--key-stdin takes a Kaiva Bridge key (kv_live_). A Kaiva CLI key never goes to the MCP endpoint.');
  let server = null;
  let tempKey = null;

  const finish = async () => {
    if (tempKey) {
      const r = await tryApi('DELETE', `/keys/${tempKey.id}`);
      if (!r.ok) process.stderr.write(plain(`warning: the temporary key "${tempKey.label}" could not be revoked (${r.status || r.network}). Revoke it in the console under Keys & access.\n`));
    }
    const failed = steps.find((x) => x.status === 'failed');
    /* What to send support: no key, no token, no arguments, no source text. The
       API host, the server id and each step's code are enough to find it. */
    const receipt = {
      id: `dr_${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`,
      at: new Date().toISOString(),
      api: new URL(BASE).host,
      server: server ? server.id : null,
      steps: steps.map((x) => `${x.step}:${x.code}`).join(' '),
    };
    const result = { server: server ? { id: server.id, name: server.name, url: gatewayUrl(server.slug) } : { ref }, ok: !failed, failedStep: failed ? failed.step : null, code: failed ? failed.code : 'ok', steps, receipt };
    if (JSON_MODE) out(result);
    else {
      const mark = { passed: 'PASS', failed: 'FAIL', not_run: '----', skipped: 'SKIP' };
      for (const x of steps) {
        say(`${mark[x.status]}  ${x.step.padEnd(12)} ${x.detail}`);
        if (x.fix) say(`      ${''.padEnd(12)} fix: ${x.fix}`);
      }
      say(`Support receipt: ${receipt.id} · ${receipt.api} · ${receipt.steps}`);
    }
    if (failed) process.exitCode = 1;
  };

  // 1. reachability: is Kaiva there at all?
  try {
    const h = await bridgeFetch(`${ROOT}/health`);
    if (!h.ok) throw new Error(`HTTP ${h.status}`);
    add('reachability', 'passed', 'ok', `Kaiva answered at ${new URL(BASE).host}`);
  } catch (e) {
    add('reachability', 'failed', 'kaiva_unreachable', `could not reach Kaiva at ${new URL(BASE).host} (${e.message})`, 'check the network or proxy, or KAIVA_BRIDGE_URL; status: https://kaiv.ai/bridge/status');
    stop('reachability'); return finish();
  }

  // 2. auth: is this CLI signed in, and does the key still act?
  if (!TOKEN) {
    add('auth', 'failed', 'auth_missing', 'not signed in', 'run kaiva-bridge login (CI: set KAIVA_BRIDGE_TOKEN to a Kaiva CLI key)');
    stop('auth'); return finish();
  }
  const who = await tryApi('GET', '/whoami');
  if (!who.ok) {
    const e = who.data?.error;
    if (who.network) add('auth', 'failed', 'kaiva_unreachable', `could not reach Kaiva at ${BASE} (${who.network})`, 'check the network, or KAIVA_BRIDGE_URL');
    else if (e === 'key_issuer_not_permitted') add('auth', 'failed', 'auth_issuer_removed', 'the person who approved this key is no longer an owner or admin', 'an owner or admin runs kaiva-bridge login on this machine');
    else if (e === 'wrong_key_type') add('auth', 'failed', 'auth_wrong_key_type', 'KAIVA_BRIDGE_TOKEN holds a Kaiva Bridge key (kv_live_), not a Kaiva CLI key', 'use a Kaiva CLI key, or unset it and run kaiva-bridge login');
    else if (who.status === 401) add('auth', 'failed', 'auth_revoked', `the ${ENV_TOKEN ? 'key in KAIVA_BRIDGE_TOKEN' : 'saved login'} was revoked or is no longer valid`, ENV_TOKEN ? 'create a new Kaiva CLI key in the console (Keys & access)' : 'run kaiva-bridge login');
    else add('auth', 'failed', 'auth_error', `Kaiva answered ${who.status}${e ? ` (${e})` : ''}`, 'retry shortly');
    stop('auth'); return finish();
  }
  add('auth', 'passed', 'ok', `signed in to ${who.data?.workspace?.name || 'the workspace'}${who.data?.user?.email ? ` as ${who.data.user.email}` : ''}`);

  // 3. publication: the server exists, is live, and exposes tools.
  const list = await tryApi('GET', '/servers');
  const hits = (list.data?.servers || []).filter((x) => x.id === ref || x.slug === ref || x.name === ref);
  if (!list.ok) { add('publication', 'failed', 'servers_unavailable', `could not list servers (${list.status || list.network})`, 'retry shortly'); stop('publication'); return finish(); }
  if (hits.length !== 1) {
    add('publication', 'failed', hits.length ? 'server_ambiguous' : 'server_not_found', hits.length ? `"${ref}" matches ${hits.length} servers` : `no server "${ref}" in this workspace`, 'use the id from kaiva-bridge servers');
    stop('publication'); return finish();
  }
  server = hits[0];
  const detail = await tryApi('GET', `/servers/${server.id}`);
  const tools = (detail.data?.server || detail.data || {}).tools || [];
  const exposed = tools.filter((t) => t.exposed);
  if (server.state !== 'live') {
    add('publication', 'failed', 'server_not_live', `${server.name} is a ${server.state || 'draft'}: clients cannot reach it`, `publish it: kaiva-bridge publish ${server.id}`);
    stop('publication'); return finish();
  }
  if (!exposed.length) {
    add('publication', 'failed', 'no_tools_exposed', `${server.name} is live but exposes no tools (${tools.length} available)`, `choose tools in the console: Servers, ${server.name}, Tools`);
    stop('publication'); return finish();
  }
  add('publication', 'passed', 'ok', `live, ${exposed.length} of ${tools.length} tools exposed`);

  // 4. handshake, as a client does it.
  const url = gatewayUrl(server.slug);
  let key = pipedKey;
  if (!key) {
    const m = await tryApi('POST', '/keys', { label: 'doctor (temporary)', serverIds: [server.id] });
    const k = m.data?.key;
    if (!m.ok || typeof k?.key !== 'string' || !k.key.startsWith('kv_live_')) {
      add('handshake', 'failed', 'test_key_unavailable', `could not make a temporary key to test with (${m.data?.message || m.data?.error || m.status || m.network})`, 'pipe a Kaiva Bridge key for this server in with --key-stdin');
      stop('handshake'); return finish();
    }
    tempKey = { id: k.id, label: k.label || 'doctor (temporary)' };
    key = k.key;
  }
  let version = null;
  try {
    const init = await mcpCall(url, key, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kaiva-bridge-doctor', version: '1' } } });
    const v = init.body?.result?.protocolVersion;
    if (init.status === 401 || init.status === 403) {
      add('handshake', 'failed', 'endpoint_refused_key', `the endpoint refused the ${pipedKey ? 'key given' : 'temporary key'} (${init.status})`, pipedKey ? 'the key is revoked or for another server: make one with kaiva-bridge key <server>' : 'retry; if it persists, check Keys & access');
    } else if (init.status === 404) {
      add('handshake', 'failed', 'endpoint_not_found', `nothing answers at ${url} (404)`, 'the server was deleted or renamed: check kaiva-bridge servers');
    } else if (!v) {
      add('handshake', 'failed', 'endpoint_no_mcp', `no MCP answer at ${url} (HTTP ${init.status}${init.body?.error?.message ? `: ${init.body.error.message}` : ''})`, 'retry shortly; if it persists, send the receipt below to support@kaiv.ai');
    } else {
      version = v;
      await mcpCall(url, key, { jsonrpc: '2.0', method: 'notifications/initialized' }, v);
      add('handshake', 'passed', 'ok', `${init.body.result.serverInfo?.name || server.name} answered, protocol ${v}`);
    }
  } catch (e) {
    add('handshake', 'failed', 'endpoint_unreachable', `could not reach ${url} (${e.message})`, 'check the network; Kaiva may be briefly unavailable');
  }
  if (!version) { stop('handshake'); return finish(); }

  // 5. discovery: the tools a client is given.
  let listed = [];
  try {
    const tl = await mcpCall(url, key, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, version);
    if (!Array.isArray(tl.body?.result?.tools)) throw new Error(tl.body?.error?.message || `HTTP ${tl.status}`);
    listed = tl.body.result.tools;
  } catch (e) {
    add('discovery', 'failed', 'tools_list_failed', `tools/list did not answer (${e.message})`, 'retry shortly; if it persists, send the receipt below to support@kaiv.ai');
    stop('discovery'); return finish();
  }
  if (!listed.length) {
    add('discovery', 'failed', 'no_tools_listed', 'a client is given no tools', `choose tools in the console: Servers, ${server.name}, Tools`);
    stop('discovery'); return finish();
  }
  const reads = listed.filter((t) => t.annotations?.readOnlyHint === true).length;
  add('discovery', 'passed', 'ok', `${listed.length} tools listed (${reads} read only)${listed.length !== exposed.length ? `; the console shows ${exposed.length} exposed` : ''}`);

  // 6. call: only one the person names, and only one that reads.
  if (!callName) {
    add('call', 'not_run', 'not_requested', 'no call made: add --call <tool> to make one read-only call to the source');
    return finish();
  }
  const lt = listed.find((t) => t.name === callName);
  if (!lt) {
    add('call', 'failed', 'tool_not_listed', `${callName} is not among the tools a client is given`, `pick one of: ${listed.slice(0, 8).map((t) => t.name).join(', ')}${listed.length > 8 ? ', …' : ''}`);
    return finish();
  }
  if (lt.annotations?.readOnlyHint !== true) {
    add('call', 'skipped', 'tool_may_write', `${callName} may change data, so doctor does not call it`, 'pick a tool that reads; test writes from the console\'s Test tab');
    return finish();
  }
  const mt = tools.find((t) => t.name === callName);
  if (!mt) { add('call', 'failed', 'tool_not_found', `${callName} was not found on the server`, `re-read the source: kaiva-bridge introspect ${server.id}`); return finish(); }
  /* BR-066: the published definition said "reads", but the server's current one is
     what a call runs. A held change can turn a published read into a write under the
     same name, so a current definition that writes is refused here, before anything
     is sent, and the server enforces the same with readOnly (on the definition it
     executes, bound to the published one). */
  if (!['GET', 'HEAD', 'OPTIONS', 'SELECT', 'QUERY'].includes(String(mt.method || '').toUpperCase())) {
    add('call', 'skipped', 'tool_may_write', `${callName} reads in the published definition, but its current definition (${String(mt.method || 'unknown').toUpperCase()}) may change data, so doctor does not call it`, `publish or reject the held change first: kaiva-bridge revisions ${server.id}`);
    return finish();
  }
  const r = await tryApi('POST', `/servers/${server.id}/tools/${mt.id}/invoke`, { arguments: callArgs, readOnly: true });
  if (r.ok && r.data?.ok) {
    add('call', 'passed', 'ok', `${callName} answered in ${r.data.latencyMs}ms${r.data.simulated ? ' (test mode: a recorded answer, not the source)' : ''}`);
  } else if (r.data?.error === 'tool_may_write' || r.data?.error === 'tool_changed') {
    add('call', 'skipped', r.data.error === 'tool_changed' ? 'tool_changed' : 'tool_may_write', r.data.message || `${callName} was not called`, `publish or reject the held change first: kaiva-bridge revisions ${server.id}`);
  } else if (r.data?.error === 'invalid_arguments') {
    add('call', 'failed', 'call_arguments', `${callName} needs other arguments: ${r.data.message || ''}`.trim(), CALL_FIX.arguments());
  } else if (r.data?.error === 'upstream_error') {
    const kind = Object.prototype.hasOwnProperty.call(CALL_FIX, r.data.fix) ? r.data.fix : 'retry';
    const code = { credential: 'source_credential_refused', spec: 'source_address', arguments: 'call_arguments', account: 'source_payment', api: 'source_refused', retry: 'source_failed' }[kind];
    add('call', 'failed', code, `${r.data.title}${r.data.message ? `. ${r.data.message}` : ''}`, CALL_FIX[kind](server.id));
  } else {
    add('call', 'failed', 'call_failed', `${callName} failed (${r.data?.message || r.data?.error || r.status || r.network})`, 'retry shortly');
  }
  return finish();
}

/* kaiva-bridge try: a server offering the GET operations of a PUBLIC spec, with no account and no login.
   The answer is a server for 72 hours (500 calls), a key for that one server, and a claim
   link for the person; claiming keeps it. No credential is ever sent with this. */
async function tryServer(args) {
  const val = (n) => { const v = flag(args, n); return v && !v.startsWith('--') ? v : undefined; };
  const specUrl = val('openapi');
  const file = val('spec-file');
  if (!specUrl === !file) fail('usage: kaiva-bridge try --openapi <public-spec-url> | --spec-file <path> [--name <name>] [--json]');
  let spec;
  if (file) {
    const { readFileSync } = await import('node:fs');
    try { spec = readFileSync(file, 'utf8'); } catch { fail(`cannot read ${file}`); }
  }
  const name = val('name');
  let res;
  try {
    res = await bridgeFetch(`${ROOT}/api/bridge/claimable`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ ...(specUrl ? { specUrl } : { spec }), ...(name ? { name } : {}) }),
    });
  } catch (e) { fail(`could not reach ${ROOT}: ${e.message}`); }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok) fail(body && body.message ? body.message : `the server answered ${res.status}`);
  /* The setup check, as the agent's own client will meet the server: the handshake, the tools it is given and one real
     call with a tool that needs no input (it counts as one of the server's calls). */
  if (!args.includes('--no-check') && body.mcpUrl && body.apiKey) {
    let firstCall;
    let listed = [];
    try {
      const init = await mcpCall(body.mcpUrl, body.apiKey, { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-06-18', capabilities: {}, clientInfo: { name: 'kaiva-bridge-check', version: '1' } } });
      const v = init.body?.result?.protocolVersion;
      if (!v) throw new Error(`no MCP answer (HTTP ${init.status})`);
      await mcpCall(body.mcpUrl, body.apiKey, { jsonrpc: '2.0', method: 'notifications/initialized' }, v);
      const tl = await mcpCall(body.mcpUrl, body.apiKey, { jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} }, v);
      listed = Array.isArray(tl.body?.result?.tools) ? tl.body.result.tools : [];
      const pick = listed.find((t) => !(t.inputSchema?.required || []).length && /^(get|list)_/.test(t.name)) || listed.find((t) => !(t.inputSchema?.required || []).length);
      if (!pick) firstCall = { status: 'not_run', reason: 'every tool needs an input; call one from your AI client' };
      else {
        const started = Date.now();
        const call = await mcpCall(body.mcpUrl, body.apiKey, { jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: pick.name, arguments: {} } }, v);
        const result = call.body?.result;
        firstCall = result && !result.isError
          ? { status: 'passed', tool: pick.name, ms: Date.now() - started }
          : { status: 'failed', tool: pick.name, reason: plain(String((result?.content || []).map((c) => c.text || '').join(' ') || call.body?.error?.message || `HTTP ${call.status}`)).slice(0, 300) };
      }
    } catch (e) {
      firstCall = { status: 'failed', reason: plain(String(e.message)).slice(0, 300) };
    }
    const findings = setupFindings(listed.map((t) => ({ name: t.name, description: t.description, inputSchema: t.inputSchema, method: 'GET' })));
    body.check = { firstCall, ...findings };
  }
  if (JSON_MODE) { out(body); return; }
  const n = (body.tools || []).length;
  say(`server   ${body.name}  (GET only, ${n} tool${n === 1 ? '' : 's'})`);
  say(`address  ${body.mcpUrl}`);
  say(`key      ${body.apiKey}   shown once; works for this server until it is claimed`);
  say(`claim    ${body.claimUrl}`);
  say(`expires  ${new Date(body.expiresAt).toLocaleString()}, or after ${body.limits?.calls || 500} calls, unless claimed`);
  say('');
  say('add it to Claude Code:');
  say(`  claude mcp add --transport http ${body.name} ${body.mcpUrl} --header "Authorization: Bearer ${body.apiKey}"`);
  if (body.check) {
    const fc = body.check.firstCall;
    say('');
    if (fc.status === 'passed') say(`check  first call: ${fc.tool} answered in ${fc.ms}ms`);
    else if (fc.status === 'failed') say(`check  first call${fc.tool ? `: ${fc.tool}` : ''} failed: ${fc.reason}`);
    else say(`check  first call: not run (${fc.reason})`);
    sayFindings(body.check, '');
  }
}

/* ── Kaiva Cloud databases: a new database your AI can use ─────────────────
   create makes a database (a Postgres database, and an MCP server over its tables) and waits until it is ready.
   Its connection string is shown once, so where it goes is settled before anything is created, and it is delivered
   before the wait (an interrupted wait never loses it). It goes to DATABASE_URL in .env by the only two writes that
   cannot harm a file someone else prepared (a cloned repository): a new file, created exclusively and only readable by
   this user; or one line added to the end of an .env that has no DATABASE_URL, opened without following a link and
   checked to be the same plain file that was read. An .env that already has DATABASE_URL is never changed: the string
   is printed once instead. It is never printed twice, and with --json it is only in the JSON result. */
const ENV_KEY = 'DATABASE_URL';
const PROJECT_POLL_MS = 2000;
const PROJECT_WAIT_MS = 3 * 60 * 1000;
const ENV_MAX_BYTES = 1024 * 1024;
const NOFOLLOW = FS.O_NOFOLLOW || 0; // Windows has none; the lstat before the open is the check there
/* Bridge's answer is written to a file only in a form every .env reader takes as it is: one line, a URL with no space,
   quote, #, $ or backslash. Anything else (a newline would add a second variable) is printed instead, never written. */
const SAFE_CONN = /^[a-z][a-z0-9+.-]*:\/\/[A-Za-z0-9\-._~:/?[\]@!&()*+,;=%]+$/i;
// A shell sourcing .env would read & ; ( ) as more than the value, so such a value goes in single quotes.
const envLine = (conn, nl) => `${ENV_KEY}=${/[&;()]/.test(conn) ? `'${conn}'` : conn}${nl}`;

// Whether an .env defines the variable at all (an empty value counts: someone set it).
function hasEnvKey(text, name) {
  for (const raw of text.split('\n')) {
    let line = raw.trim();
    if (!line || line.startsWith('#')) continue;
    if (line.startsWith('export ')) line = line.slice(7).trim();
    const eq = line.indexOf('=');
    if (eq > 0 && line.slice(0, eq).trim() === name) return true;
  }
  return false;
}

/* Before anything is created: what will happen to the env file. A link, a folder that is a link, something that is
   not a plain file, or a file with other names (hard links) is refused, so nothing is created and nothing is lost. */
function envPlan(file) {
  const parent = dirname(file);
  if (parent !== process.cwd()) {
    let p = null;
    try { p = lstatSync(parent); } catch { return { refuse: 'is in a folder that does not exist' }; }
    if (p.isSymbolicLink()) return { refuse: 'is in a folder that is a link to somewhere else' };
    if (!p.isDirectory()) return { refuse: 'is not in a folder' };
  }
  let st;
  try { st = lstatSync(file); } catch (e) {
    if (e.code === 'ENOENT') return { mode: 'create' };
    return { refuse: `cannot be read (${e.code || 'error'})` };
  }
  if (st.isSymbolicLink()) return { refuse: 'is a link to somewhere else' };
  if (!st.isFile()) return { refuse: 'is not a regular file' };
  if (st.nlink > 1) return { refuse: 'has more than one name (a hard link)' };
  if (st.size > ENV_MAX_BYTES) return { refuse: 'is larger than 1 MB' };
  let fd;
  try { fd = openSync(file, FS.O_RDONLY | NOFOLLOW); } catch (e) { return { refuse: `cannot be read (${e.code || 'error'})` }; }
  try {
    const now = fstatSync(fd);
    if (!now.isFile() || now.dev !== st.dev || now.ino !== st.ino) return { refuse: 'changed while it was being read' };
    return hasEnvKey(readFileSync(fd, 'utf8'), ENV_KEY) ? { mode: 'has' } : { mode: 'append', dev: st.dev, ino: st.ino };
  } catch (e) {
    return { refuse: `cannot be read (${e.code || 'error'})` };
  } finally { closeSync(fd); }
}

function writeConnection(file, plan, conn, again = false) {
  const refused = (detail) => ({ written: false, reason: 'refused', detail });
  if (plan.mode === 'create') {
    let fd;
    try { fd = openSync(file, 'wx', 0o600); } catch (e) {
      // Made by someone else since the check: the rules for an existing file apply, once.
      if (e.code === 'EEXIST' && !again) { const next = envPlan(file); return next.refuse ? refused(`it ${next.refuse}`) : writeConnection(file, next, conn, true); }
      return refused(`could not create it: ${e.code || 'error'}`);
    }
    try {
      try { fchmodSync(fd, 0o600); } catch { /* Windows: per-user profile folder */ }
      writeFileSync(fd, envLine(conn, '\n'));
      return { written: true, action: 'created' };
    } catch (e) {
      return refused(`could not write it: ${e.code || 'error'}`);
    } finally { closeSync(fd); }
  }
  if (plan.mode === 'append') {
    let fd;
    try { fd = openSync(file, FS.O_RDWR | FS.O_APPEND | NOFOLLOW); } catch (e) { return refused(`could not open it: ${e.code || 'error'}`); }
    try {
      const st = fstatSync(fd);
      if (!st.isFile() || st.nlink > 1 || st.dev !== plan.dev || st.ino !== plan.ino || st.size > ENV_MAX_BYTES) return refused('it changed after it was read');
      const text = readFileSync(fd, 'utf8');
      if (hasEnvKey(text, ENV_KEY)) return { written: false, reason: 'database_url_exists' };
      const nl = text.includes('\r\n') ? '\r\n' : '\n';
      writeFileSync(fd, `${text && !text.endsWith('\n') ? nl : ''}${envLine(conn, nl)}`);
      return { written: true, action: 'appended', othersCanRead: process.platform !== 'win32' && (st.mode & 0o044) !== 0 };
    } catch (e) {
      return refused(`could not write it: ${e.code || 'error'}`);
    } finally { closeSync(fd); }
  }
  return plan.mode === 'has' ? { written: false, reason: 'database_url_exists' } : refused('not checked');
}

/* The connection string, delivered once: written to the env file, or printed (with why, when a file was meant). */
function deliverConnection(conn, file, shown, plan, ref) {
  const env = { file: file ? shown : null, written: false };
  if (!conn) {
    say(`warning: Bridge did not return a connection string. Make a new one with: kaiva-bridge databases rotate ${ref}`);
    return { ...env, reason: 'missing' };
  }
  if (!file) env.reason = 'no_env';
  else if (conn.length > 4096 || !SAFE_CONN.test(conn)) env.reason = 'unexpected_form';
  else Object.assign(env, writeConnection(file, plan, conn));
  if (env.written) {
    say(env.action === 'created' ? `wrote DATABASE_URL to ${shown}, a new file only you can read. Keep it out of git.` : `added DATABASE_URL to ${shown}. Keep it out of git.`);
    if (env.othersCanRead) say(`note: other users on this machine can read ${shown}; chmod 600 ${shown} stops that`);
    delete env.othersCanRead;
    return env;
  }
  if (JSON_MODE) return env; // the string is in the JSON result, and only there
  const why = {
    no_env: '',
    database_url_exists: `warning: ${shown} already has DATABASE_URL, so it was left unchanged. `,
    unexpected_form: `warning: the connection string is not in a form that is safe to write to a file, so ${shown} was left unchanged. `,
    refused: `warning: ${shown} was left unchanged (${env.detail}). `,
  }[env.reason] || '';
  say(`${why}The connection string is shown once, here. Store it now as DATABASE_URL where your code reads it:`);
  say(`  ${conn}`);
  return env;
}

// An address shown in a command to copy: https (http only for this machine), and nothing a shell would read as more.
function copyableUrl(u) {
  if (typeof u !== 'string' || u.length > 2048) return null;
  let x;
  try { x = new URL(u); } catch { return null; }
  const local = x.hostname === 'localhost' || x.hostname === '127.0.0.1' || x.hostname === '[::1]';
  if (x.protocol !== 'https:' && !(x.protocol === 'http:' && local)) return null;
  return /^https?:\/\/[A-Za-z0-9.\-:[\]]+(\/[A-Za-z0-9\-._~/%]*)?$/.test(x.href) ? x.href : null;
}
const projectMcpUrl = (p) => {
  const s = p && p.server;
  if (!s) return null;
  return copyableUrl(s.mcpUrl) || (/^[A-Za-z0-9-]{1,120}$/.test(String(s.slug || '')) ? gatewayUrl(s.slug) : null);
};
const toolCountOf = (p) => (p && p.server && Number.isFinite(p.server.toolCount) ? p.server.toolCount : null);
const projectDone = (p) => !!p && (p.state === 'ready' || p.state === 'failed');

async function createProject(args) {
  const name = args[0];
  if (!name || name.startsWith('--')) fail('usage: kaiva-bridge create <name> [--env .env] [--no-env] [--no-wait] [--json]');
  const noEnv = args.includes('--no-env');
  const envArg = flag(args, 'env');
  if (args.includes('--env') && (!envArg || envArg.startsWith('--'))) fail('--env needs a file name, such as --env .env.local');
  if (noEnv && envArg) fail('use --env or --no-env, not both');
  const shown = envArg || '.env';
  const file = noEnv ? null : resolvePath(process.cwd(), shown);
  const plan = file ? envPlan(file) : { mode: 'none' };
  if (plan.refuse) fail(`${shown} ${plan.refuse}, so nothing was created. Choose another file with --env, or use --no-env to print the connection string instead.`);
  // Not signed in (no saved login, no KAIVA_BRIDGE_TOKEN): made without an account, with a claim link for the person.
  if (!TOKEN) return createWithoutAccount(name, { file, shown, plan });

  /* Repeat-safe, like push: a database with this name is reused, never duplicated. Its connection string was shown when
     it was created and is not shown again. */
  const existing = ((await api('GET', '/databases')).databases || [])
    .find((p) => p && p.name === name && p.state !== 'deleting' && p.state !== 'deleted');
  let project = existing || null;
  let env = null;
  let conn = null;
  if (existing) {
    say(`a database named ${name} already exists, so none was created.`);
  } else {
    say(`creating database ${name}…`);
    const created = await api('POST', '/databases', { name });
    project = created && created.database && typeof created.database.id === 'string' ? created.database : null;
    conn = created && typeof created.connectionString === 'string' ? created.connectionString : null;
    env = deliverConnection(conn, file, shown, plan, project ? serverRef(project) : name);
    if (!project) {
      if (JSON_MODE) out({ database: null, reused: false, connectionString: conn, env });
      fail('Bridge did not return the new database. Check with: kaiva-bridge databases');
    }
  }

  let timedOut = false;
  let interrupted = false;
  let stopped = null;
  if (!projectDone(project) && !args.includes('--no-wait')) {
    say('waiting for the database and its MCP server (up to 3 minutes)…');
    let wake = null;
    let timer = null;
    // Ctrl+C ends the wait, not the command, so the result (and with --json, the connection string) still reaches you.
    const onInt = () => { interrupted = true; if (wake) wake(); };
    process.once('SIGINT', onInt);
    let last = project.state;
    try {
      const until = Date.now() + PROJECT_WAIT_MS;
      while (!interrupted) {
        if (Date.now() >= until) { timedOut = true; break; }
        await new Promise((r) => { wake = r; timer = setTimeout(r, PROJECT_POLL_MS); });
        clearTimeout(timer);
        if (interrupted) break;
        const r = await tryApi('GET', `/databases/${encodeURIComponent(project.id)}`);
        if (!r.ok && r.status >= 400 && r.status < 500 && r.status !== 429) { stopped = r.status; break; }
        if (!r.ok || !r.data || !r.data.database) continue; // a network blip or a busy moment: ask again
        project = r.data.database;
        if (project.state !== last) { last = project.state; say(`  ${project.state}`); }
        if (projectDone(project)) break;
      }
    } finally { process.removeListener('SIGINT', onInt); }
  }

  const failed = project.state === 'failed';
  const mcpUrl = projectMcpUrl(project);
  const toolCount = toolCountOf(project);
  const ref = serverRef(project);
  if (failed) process.exitCode = 1;
  if (JSON_MODE) {
    out({ database: project, reused: !!existing, mcpUrl, toolCount, connectionString: conn, env });
    return;
  }
  say('');
  say(`database ${project.name}`);
  say(`state    ${project.state}`);
  if (mcpUrl) say(`address  ${mcpUrl}`);
  if (toolCount !== null) say(`tools    ${toolCount}`);
  if (failed) {
    say(`error    ${project.error || 'the database could not be created'}`);
    say(`delete it with: kaiva-bridge databases delete ${ref}`);
    return;
  }
  if (project.state === 'ready' && mcpUrl) {
    const entry = entryName(project.name) || entryName(project.server && project.server.slug) || 'kaiva-database';
    say('');
    say('add it to Claude Code:');
    say(`  claude mcp add --transport http ${entry} ${mcpUrl}`);
    say(`  ${CLIENTS['claude-code'].signIn(entry)}`);
    say('for Claude, ChatGPT, Cursor and any other AI client, the server\'s Connect tab in the console has the steps.');
  } else if (stopped) {
    say(`could not check on it (${stopped}). Check with: kaiva-bridge databases`);
  } else if (timedOut) {
    say('still being created after 3 minutes. Bridge keeps going; check with: kaiva-bridge databases');
  } else if (interrupted) {
    say('stopped waiting. Bridge keeps creating it; check with: kaiva-bridge databases');
  } else if (project.state !== 'ready') {
    say('Bridge keeps creating it; check with: kaiva-bridge databases');
  }
  if (existing) say(`its connection string was shown when it was created. For a new one: kaiva-bridge databases rotate ${ref}`);
}

/* kaiva-bridge create with no login: the database is made without an account (POST /api/cloud/v1/projects on Kaiva Cloud),
   for 72 hours, with a claim link for the person who should keep it. Its connection string is delivered exactly as a
   signed-in create delivers it (deliverConnection: DATABASE_URL in .env, or printed once). The MCP key, for this one
   database, is printed once (with --json, only in the JSON result). Nothing is sent but the name: no credential, no file.
   Every value from the answer reaches the terminal through say() (plain), and goes into a command only when its form is
   one a shell reads as it is. */
const SAFE_KEY = /^[A-Za-z0-9_-]{16,200}$/;
function claimLink(u) {
  if (typeof u !== 'string' || u.length > 2048) return null;
  let x;
  try { x = new URL(u); } catch { return null; }
  const local = x.hostname === 'localhost' || x.hostname === '127.0.0.1' || x.hostname === '[::1]';
  if (x.protocol !== 'https:' && !(x.protocol === 'http:' && local)) return null;
  if (x.username || x.password || x.search || !/^#[A-Za-z0-9_-]{43}$/.test(x.hash) || !/^\/[A-Za-z0-9\-._~/]*$/.test(x.pathname)) return null;
  return `${x.origin}${x.pathname}${x.hash}`;
}
async function createWithoutAccount(name, { file, shown, plan }) {
  say(`not signed in, so ${name} is made without an account: it lasts 72 hours unless the person who should keep it claims it.`);
  let res;
  try {
    res = await bridgeFetch(`${ROOT}/api/cloud/v1/projects`, {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(90000),
      headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ name }),
    });
  } catch (e) { fail(`could not reach ${ROOT}: ${e.message}`); }
  let body = null;
  try { body = await res.json(); } catch { /* not JSON */ }
  if (!res.ok || !body || typeof body !== 'object') fail(body && body.message ? body.message : `the server answered ${res.status}`);
  const conn = typeof body.connectionString === 'string' ? body.connectionString : null;
  const env = deliverConnection(conn, file, shown, plan, name);
  const mcpUrl = copyableUrl(body.mcpUrl);
  const apiKey = typeof body.apiKey === 'string' && SAFE_KEY.test(body.apiKey) ? body.apiKey : null;
  const claimUrl = claimLink(body.claimUrl);
  const expiresAt = typeof body.expiresAt === 'string' && Number.isFinite(Date.parse(body.expiresAt)) ? body.expiresAt : null;
  if (JSON_MODE) {
    out({
      database: { name: body.name, ...(body.database && typeof body.database === 'object' ? { region: body.database.region || null } : {}) },
      account: false, connectionString: conn,
      pooledConnectionString: typeof body.pooledConnectionString === 'string' ? body.pooledConnectionString : null,
      mcpUrl, apiKey, claimUrl, expiresAt, limits: body.limits || null, env,
    });
    return;
  }
  say('');
  say(`database ${body.name}`);
  if (mcpUrl) say(`address  ${mcpUrl}`);
  if (apiKey) say(`key      ${apiKey}   shown once; works for this database until it is claimed`);
  if (claimUrl) say(`claim    ${claimUrl}`);
  if (expiresAt) say(`expires  ${new Date(expiresAt).toLocaleString()}, unless claimed`);
  if (mcpUrl && apiKey) {
    const entry = entryName(body.name) || 'kaiva-database';
    say('');
    say('add it to Claude Code:');
    say(`  claude mcp add --transport http ${entry} ${mcpUrl} --header "Authorization: Bearer ${apiKey}"`);
  }
  say('');
  say('AI clients see a read tool for each table you create, within 5 minutes.');
  say('give the claim link to the person who should keep it: the database moves into their workspace, its password changes');
  say('(this DATABASE_URL stops working and they get a new one) and the key stops working.');
}

async function resolveProject(ref, sub) {
  if (!ref || ref.startsWith('--')) {
    fail(CMD === 'kaiva' ? `usage: kaiva cloud ${sub} <name-or-id>   (kaiva cloud list shows them)`
      : `usage: kaiva-bridge databases ${sub} <name-or-id>   (kaiva-bridge databases lists them)`);
  }
  // A deleted database (listed until it can no longer be recovered) is only for recover; every other action skips it.
  const recovering = sub === 'recover';
  const list = ((await api('GET', '/databases')).databases || []).filter((p) => p && (p.state === 'deleted') === recovering);
  const hits = list.filter((p) => p.id === ref || p.slug === ref || p.name === ref);
  if (!hits.length) fail(`no ${recovering ? 'deleted ' : ''}database "${ref}" in this workspace. Run: kaiva-bridge databases`);
  if (hits.length > 1) fail(`"${ref}" matches ${hits.length} databases. Use its id: kaiva-bridge databases --json`);
  return hits[0];
}

// One line typed by the person; the question goes to stderr, so --json output stays one JSON object.
async function ask(question) {
  const { createInterface } = await import('node:readline');
  return new Promise((done) => {
    const rl = createInterface({ input: process.stdin, output: process.stderr, terminal: Boolean(process.stdin.isTTY) });
    let answered = false;
    rl.on('close', () => { if (!answered) done(''); });
    rl.question(question, (a) => { answered = true; rl.close(); done(a); });
  });
}

async function databasesCmd(args) {
  const sub = args[0] && !args[0].startsWith('--') ? args[0] : 'list';
  if (sub === 'list') {
    const r = await api('GET', '/databases');
    const list = Array.isArray(r && r.databases) ? r.databases.filter((p) => p && typeof p === 'object') : [];
    const lim = r && r.limits;
    if (JSON_MODE) { out({ databases: list, limits: lim || null }); return; }
    if (!list.length) say('no databases yet. Create one: kaiva-bridge create <name>');
    else {
      const rows = list.map((p) => [plain(p.name), plain(p.state), toolCountOf(p) === null ? '-' : String(toolCountOf(p)), projectMcpUrl(p) || '-']);
      const head = ['name', 'state', 'tools', 'MCP address'];
      const w = [0, 1, 2].map((i) => Math.min(40, Math.max(head[i].length, ...rows.map((row) => row[i].length))));
      const line = (c) => `${c[0].padEnd(w[0])}  ${c[1].padEnd(w[1])}  ${c[2].padEnd(w[2])}  ${c[3]}`;
      say(line(head));
      list.forEach((p, i) => {
        say(line(rows[i]));
        if (p.state === 'failed' && p.error) say(`  ${p.name}: ${p.error}`);
        const until = p.state === 'deleted' && typeof p.recoverableUntil === 'string' && Number.isFinite(Date.parse(p.recoverableUntil)) ? p.recoverableUntil : null;
        if (until) say(`  ${p.name}: recoverable until ${new Date(until).toLocaleString()} with kaiva-bridge databases recover ${serverRef(p)}`);
      });
    }
    if (lim && Number(lim.databases) > 0) say(`${Number(lim.used) || 0} of ${Number(lim.databases)} databases on your plan`);
    return;
  }
  if (sub === 'rotate') {
    const p = await resolveProject(args[1], 'rotate');
    const r = await api('POST', `/databases/${encodeURIComponent(p.id)}/rotate`);
    const conn = r && typeof r.connectionString === 'string' ? r.connectionString : null;
    if (!conn) fail('Bridge did not return a new connection string. Try again, or check the database in the console.');
    // Never written to a file: the running code still reads the old string, so replacing it is the person's step.
    if (JSON_MODE) { out({ database: { id: p.id, name: p.name }, connectionString: conn }); return; }
    const envArg = flag(args, 'env');
    say(`new connection string for ${p.name}, shown once. Store it now:`);
    say(`  ${conn}`);
    say(`update DATABASE_URL ${envArg && !envArg.startsWith('--') ? `in ${envArg} and wherever else your code reads it` : 'wherever your code reads it (such as .env)'}; the previous one stops working. No file was changed.`);
    return;
  }
  if (sub === 'delete') {
    const p = await resolveProject(args[1], 'delete');
    if (!args.includes('--yes')) {
      const typed = await ask(plain(`Deleting ${p.name} stops its database and its MCP server; you can recover it for 7 days.\nType the database name (${p.name}) to confirm: `));
      if (typed.trim() !== p.name) fail('not deleted: the name typed does not match. Run it again, or add --yes.');
    }
    // Then the person who made the key confirms with a code (asked for here on a terminal, or --code).
    const r = await confirmedApi('DELETE', `/databases/${encodeURIComponent(p.id)}`, args, { database: { id: p.id, name: p.name } });
    const until = r && typeof r.recoverableUntil === 'string' && Number.isFinite(Date.parse(r.recoverableUntil)) ? r.recoverableUntil : null;
    if (JSON_MODE) { out({ database: { id: p.id, name: p.name }, deleted: true, ...(until ? { recoverableUntil: until } : {}) }); return; }
    if (until) say(`deleted ${p.name}: its database and MCP server are stopped. Recover it until ${new Date(until).toLocaleString()} with: kaiva-bridge databases recover ${serverRef(p)}`);
    else say(`deleting ${p.name}: its database and MCP server are being removed.`);
    return;
  }
  /* A deleted database back within its 7 days: its data, files and MCP server as they were, and a new connection string,
     shown once (the one it had stays refused). Never written to a file, as with rotate. */
  if (sub === 'recover') {
    const p = await resolveProject(args[1], 'recover');
    const r = await confirmedApi('POST', `/databases/${encodeURIComponent(p.id)}/recover`, args, { database: { id: p.id, name: p.name } });
    const conn = r && typeof r.connectionString === 'string' ? r.connectionString : null;
    const pooled = r && typeof r.pooledConnectionString === 'string' ? r.pooledConnectionString : null;
    const back = r && r.database && typeof r.database === 'object' ? r.database : { id: p.id, name: p.name };
    if (JSON_MODE) { out({ database: back, recovered: true, connectionString: conn, pooledConnectionString: pooled }); return; }
    say(`recovered ${p.name}: its database and MCP server are back.`);
    if (conn) {
      say('its new connection string, shown once. Store it now:');
      say(`  ${conn}`);
      say('update DATABASE_URL wherever your code reads it (such as .env); the one it had before stays refused. No file was changed.');
    } else {
      say(`no new connection string could be made yet. Make one with: kaiva-bridge databases rotate ${serverRef(p)}`);
    }
    return;
  }
  fail(CMD === 'kaiva' ? 'usage: kaiva cloud list | cloud rotate <name-or-id> | cloud delete <name-or-id> [--yes] [--code <code>] | cloud recover <name-or-id> [--code <code>]'
    : 'usage: kaiva-bridge databases | databases rotate <name-or-id> | databases delete <name-or-id> [--yes] [--code <code>] | databases recover <name-or-id> [--code <code>]');
}

/* A private connector (bin/connect.js). The token is a credential: it is read from the environment or stdin, never
   from a flag, so it stays out of shell history and the process list. */
async function connectCmd(args) {
  const allow = [];
  for (let i = 0; i < args.length; i += 1) if (args[i] === '--allow' && args[i + 1]) { allow.push(args[i + 1]); i += 1; }
  if (args.includes('--token')) fail('Pass the connector token in KAIVA_BRIDGE_CONNECTOR_TOKEN or pipe it in with --token-stdin, so it stays out of your shell history.');
  let token = process.env.KAIVA_BRIDGE_CONNECTOR_TOKEN || '';
  if (args.includes('--token-stdin')) token = (await readSecretStdin()).trim();
  if (!token) fail('Set KAIVA_BRIDGE_CONNECTOR_TOKEN to the connector token (Workspace settings -> Connectors -> Add connector shows it once), or pipe it in with --token-stdin.');
  const { runConnector } = await import('./connect.js');
  let run;
  try {
    run = runConnector({ root: ROOT, token, allow, machine: hostname(), version: CLI_VERSION, say });
  } catch (e) { fail(e.message); }
  process.on('SIGINT', () => { say('Stopping.'); run.stop('interrupted'); });
  process.on('SIGTERM', () => run.stop('terminated'));
  const why = await run.done;
  if (String(why).startsWith('refused')) process.exit(1);
}

const isHelp = (w) => !w || w === 'help' || w === '--help' || w === '-h';

/* The two products' groups. Each command in a group is the same code path as its older top-level form, with the same
   flags, requests, output and exit codes: `cloud create` is `create`, `cloud list` is `databases`, `cloud rotate|delete
   <name>` are `databases rotate|delete <name>`, `bridge push` is `push`, and so on. */
const BRIDGE_COMMANDS = TO_BRIDGE;
async function cloudCmd(args) {
  const [sub, ...rest] = args;
  if (isHelp(sub)) { say(cloudHelp()); return; }
  if (sub === 'create') return createProject(rest);
  if (sub === 'list') return databasesCmd(['list', ...rest]);
  if (DATABASE_SUBS.has(sub)) return databasesCmd([sub, ...rest]);
  if (sub === 'fn' || sub === 'deploy') return command(sub, rest);
  if (sub === 'domains') return domainsMain(rest, true);
  return fail(`unknown command '${CMD} cloud ${sub}': run ${CMD} cloud --help`);
}
const DOMAINS_HELP = [
  'Your own domains, for your MCP servers and your Kaiva Cloud sites. One domain shows one thing.',
  '',
  `  ${CMD} domains list [--for mcp|site]`,
  `  ${CMD} domains add <domain> --for mcp|site    prints the TXT record and the CNAME to add at your DNS provider`,
  `  ${CMD} domains check <domain>`,
  `  ${CMD} domains remove <domain>`,
  `  ${CMD} domains attach <domain> --server <name> [--path /orders]    or --site <name>`,
  `  ${CMD} domains detach <domain> --server <name>    or --site <name>`,
].join('\n');
async function domainsMain(args, legacyApp) {
  if (isHelp(args[0])) { say(DOMAINS_HELP); return undefined; }
  const { domainsCmd } = await import('./domains.js');
  return domainsCmd(args, { root: ROOT, token: TOKEN, fetchImpl: bridgeFetch, say, out, fail }, { legacyApp });
}
async function bridgeCmd(args) {
  const [sub, ...rest] = args;
  if (isHelp(sub)) { say(bridgeHelp()); return; }
  if (BRIDGE_COMMANDS.has(sub)) return command(sub, rest);
  return fail(`unknown command '${CMD} bridge ${sub}': run ${CMD} bridge --help`);
}

async function main() {
  const [cmd, ...args] = process.argv.slice(2);
  if (isHelp(cmd)) { say(mainHelp()); return; }
  if (cmd === 'cloud') return cloudCmd(args);
  if (cmd === 'domains') return domainsMain(args, false);
  if (cmd === 'bridge') return bridgeCmd(args);
  return command(cmd, args);
}

// Every command, by its older top-level name (each also reached through `cloud` or `bridge` above).
async function command(cmd, args) {
  if (cmd === 'push') return push(args);
  if (cmd === 'try') return tryServer(args);
  if (cmd === 'create') return createProject(args);
  // "projects" is what the plan called them first; it still works for anyone, or any agent, that guesses it.
  if (cmd === 'databases' || cmd === 'projects') return databasesCmd(args);
  // Kaiva Cloud Functions and Hosting live in their own files; every request goes through bridgeFetch, so it is named.
  if (cmd === 'fn') {
    const { runFn, fnHelp } = await import('./fn.js');
    const help = CMD === 'kaiva' ? fnHelp('kaiva cloud fn', 'kaiva cloud list') : fnHelp();
    return runFn(args, { root: ROOT, token: TOKEN, userAgent: USER_AGENT, fetchImpl: bridgeFetch, say, fail, out, json: JSON_MODE, readSecretStdin, help });
  }
  if (cmd === 'deploy') {
    const { deployCmd } = await import('./deploy.js');
    return deployCmd(args, { root: ROOT, token: TOKEN, fetchImpl: bridgeFetch, say, out, fail, savedLogin });
  }
  if (cmd === 'domains') return domainsMain(args, false);

  /* The setup skill for coding agents ships inside this package. Installing it
     copies SKILL.md into Claude Code's skills folder (the user's, or this project's
     with --project); running it again overwrites, so it is safe to repeat. */
  if (cmd === 'skill') {
    if (args[0] !== 'install') fail('usage: kaiva-bridge skill install [--project]');
    const { readFileSync, mkdirSync, writeFileSync } = await import('node:fs');
    const { join } = await import('node:path');
    const { homedir } = await import('node:os');
    const body = readFileSync(new URL('../skills/kaiva-bridge/SKILL.md', import.meta.url), 'utf8');
    const dir = join(args.includes('--project') ? process.cwd() : homedir(), '.claude', 'skills', 'kaiva-bridge');
    mkdirSync(dir, { recursive: true });
    /* With --project this folder is in a repository someone else may have prepared:
       a link at SKILL.md, or at the folder, would send the write elsewhere. So a link
       is refused, and the file is written fresh (exclusive create) and renamed in. */
    const target = join(dir, 'SKILL.md');
    for (const p of [dir, target]) {
      let st = null;
      try { st = lstatSync(p); } catch { /* not there yet */ }
      if (st && st.isSymbolicLink()) fail(`${p} is a link to somewhere else, so the skill was not installed. Remove the link and run this again.`);
    }
    const tmp = `${target}.${process.pid}.${Date.now().toString(36)}${Math.random().toString(36).slice(2)}.tmp`;
    const fd = openSync(tmp, 'wx', 0o644);
    try { writeFileSync(fd, body); } finally { closeSync(fd); }
    renameSync(tmp, target);
    say(`installed the Kaiva Bridge skill: ${join(dir, 'SKILL.md')}`);
    say('ask your coding agent: "connect my database to Claude Code with Kaiva Bridge"');
    return;
  }

  if (cmd === 'login') return login(args);
  if (cmd === 'connect') return connectCmd(args);
  if (cmd === 'install') return install(args);
  if (cmd === 'doctor') return doctor(args);
  if (cmd === 'uninstall') return install(args, { remove: true });
  if (cmd === 'logout') return logout();
  if (cmd === 'whoami') {
    const r = await api('GET', '/whoami');
    if (JSON_MODE) { out({ workspace: r.workspace, email: r.user?.email || null, key: r.key, via: ENV_TOKEN ? 'env' : 'login', api: BASE }); return; }
    say(`workspace  ${r.workspace?.name || r.workspace?.id}`);
    if (r.user?.email) say(`account    ${r.user.email}`);
    say(`key        ${r.key?.label || ''}${r.key?.prefix ? `  (${r.key.prefix}…)` : ''}`);
    if (BASE !== 'https://api.kaiv.ai/api/bridge/v1') say(`api        ${BASE}`);
    return;
  }

  if (cmd === 'servers') {
    const r = await api('GET', '/servers');
    for (const s of r.servers || []) say(`${s.id}  ${String(s.state).padEnd(8)} ${String(s.source_type).padEnd(9)} ${s.name}  (${s.slug})`);
    if (!(r.servers || []).length) say('no servers yet — try: kaiva-bridge push my-api --openapi <spec-url>');
    return;
  }

  if (cmd === 'tools') {
    if (!args[0]) fail('usage: kaiva-bridge tools <server-id>');
    const list = await fetchTools(args[0]);
    for (const t of list) {
      const req = ((t.input_schema && t.input_schema.required) || []).join(', ');
      say(`${t.id}  ${t.exposed ? 'exposed' : 'hidden '}  ${String(t.name).padEnd(24)} ${req ? `(${req})` : ''}`);
    }
    if (!list.length) say('no tools yet — introspect the server first');
    return;
  }

  if (cmd === 'publish') {
    if (!args[0]) fail('usage: kaiva-bridge publish <server-id>');
    const r = await api('POST', `/servers/${args[0]}/publish`);
    say('published');
    sayCredentialNeeded(args[0], r && r.credential_needed);
    return;
  }

  if (cmd === 'key') {
    if (!args[0]) fail('usage: kaiva-bridge key <server-id> [--label L] [--replace]');
    const label = flag(args, 'label') || 'cli-key';
    /* --replace keeps one key per label per server: an earlier key with this label
       for this server is revoked before the new one is made, so running setup
       again does not leave old keys behind. Only keys scoped to exactly this one
       server are touched. */
    let replaced = 0;
    if (args.includes('--replace')) {
      const all = (await api('GET', '/keys')).keys || [];
      for (const k of all) {
        const ids = k.server_ids || [];
        if (k.label === label && !k.revoked_at && ids.length === 1 && ids[0] === args[0]) {
          await api('DELETE', `/keys/${k.id}`);
          replaced += 1;
        }
      }
      if (replaced) say(`revoked ${replaced} earlier key${replaced === 1 ? '' : 's'} labelled "${label}"`);
    }
    const r = await api('POST', '/keys', { label, serverIds: [args[0]] });
    const raw = r.key.key || r.key.raw;
    // With --json the key is only in the JSON result, never also printed to the terminal.
    if (!JSON_MODE) say(`key (shown once): ${raw || JSON.stringify(r.key)}`);
    out({ key: raw, id: r.key.id, label, serverId: args[0], replaced });
    return;
  }

  if (cmd === 'invoke') {
    if (!args[0] || !args[1]) fail("usage: kaiva-bridge invoke <server-id> <tool> [--args '{\"k\":\"v\"}']");
    let parsed = {};
    if (flag(args, 'args')) { try { parsed = JSON.parse(flag(args, 'args')); } catch { fail('--args must be valid JSON'); } }
    // Accept a tool NAME as well as a uuid. The id is only discoverable through
    // `tools`, whereas the name is what the user already knows from the docs or
    // the tool list — requiring the id made invoke unusable on its own.
    let toolId = args[1];
    if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(toolId)) {
      const list = await fetchTools(args[0]);
      const hit = list.find((t) => t.name === toolId);
      if (!hit) fail(`no tool named "${toolId}" on that server — run: kaiva-bridge tools ${args[0]}`);
      toolId = hit.id;
    }
    const r = await api('POST', `/servers/${args[0]}/tools/${toolId}/invoke`, { arguments: parsed });
    say(`ok (${r.latencyMs}ms)`);
    say(JSON.stringify(r.result, null, 2));
    return;
  }

  if (cmd === 'logs') {
    const r = await api('GET', `/audit?limit=${Number(flag(args, 'limit')) || 50}`);
    for (const e of r.entries || []) say(`${e.created_at}  ${String(e.decision).padEnd(6)} ${String(e.tool || '—').padEnd(28)} ${e.deny_reason || ''}`);
    return;
  }

  if (cmd === 'metrics') {
    const r = await api('GET', `/metrics?range=${flag(args, 'range') || '24h'}`);
    say(JSON.stringify(r.kpis, null, 2));
    return;
  }

  /* ── Contract revisions ──────────────────────────────────────────────────
     A changed description or input schema on a tool that is already exposed does
     not go live on its own: it is held until someone releases it. An MCP client
     reads tool definitions once, when a person approves the connection, so a
     rewrite reaching agents unannounced is the thing being prevented.

     None of these takes a revision id. At most one revision is ever pending per
     server, so the command finds it. */
  if (cmd === 'introspect') {
    if (!args[0]) fail('introspect needs a server id — run: kaiva-bridge servers');
    const r = await api('POST', `/servers/${args[0]}/introspect`);
    const c = r.changes || {};
    /* The two APIs answer introspect with different envelopes: the console router
       wraps it as { server, changes } and the Management router returns the server
       fields flat alongside changes. This CLI only ever talks to the Management
       API, so r.pending is the real path; r.server.pending is read too so the
       command cannot silently report success against the other shape. */
    const held = (r.pending || r.server?.pending)?.changes?.exposedAndChanged || [];
    if (held.length) {
      say(`held: ${held.join(', ')} changed meaning and is NOT being served yet.`);
      say(`agents still receive the previous definitions. release with: kaiva-bridge promote ${args[0]}`);
      sayCredentialNeeded(args[0], r.credential_needed ?? r.server?.credential_needed);
      /* Non-zero so an unattended pipeline stops instead of reporting success on
         a server whose new tools are not live. Distinct from 1, which the rest of
         this CLI uses for an outright failure: nothing went wrong here, it is
         waiting for a person. */
      process.exitCode = 3;
      return;
    }
    const bits = [];
    if (c.added?.length) bits.push(`${c.added.length} new (left off)`);
    if (c.removed?.length) bits.push(`${c.removed.length} gone`);
    if (c.keptExposed) bits.push(`${c.keptExposed} still exposed`);
    say(bits.length ? bits.join(' · ') : 'no change to the tool set');
    sayCredentialNeeded(args[0], r.credential_needed ?? r.server?.credential_needed);
    return;
  }

  if (cmd === 'revisions') {
    if (!args[0]) fail('revisions needs a server id');
    const r = await api('GET', `/servers/${args[0]}/revisions`);
    if (!r.revisions?.length) { say('no contract history yet'); return; }
    for (const v of r.revisions) {
      const ch = v.changes?.exposedAndChanged || [];
      say(`${v.created_at}  ${String(v.status).padEnd(11)} ${v.digest.slice(0, 16)}  ${ch.length ? `changed: ${ch.join(', ')}` : ''}`.trimEnd());
    }
    return;
  }

  if (cmd === 'promote' || cmd === 'reject') {
    if (!args[0]) fail(`${cmd} needs a server id`);
    const list = await api('GET', `/servers/${args[0]}/revisions`);
    const pending = (list.revisions || []).find((v) => v.status === 'pending');
    if (!pending) fail('nothing is held on that server');
    const r = await api('POST', `/servers/${args[0]}/revisions/${pending.id}/${cmd}`);
    say(cmd === 'promote'
      ? 'published — connected agents now receive the new definitions'
      : `rejected — ${r.restored || 0} tools restored to what is being served`);
    return;
  }

  if (cmd === 'auto-publish') {
    if (!args[0]) fail('auto-publish needs a server id');
    const enabled = !args.includes('--off');
    const r = await api('POST', `/servers/${args[0]}/auto-promote`, { enabled });
    say(r.autoPromote
      ? 'auto-publish ON — contract changes go live as soon as they are introspected'
      : 'auto-publish OFF — a changed description or schema waits for review');
    return;
  }

  /* credential — set the credential a server sends upstream, and test it.

     Here because the console was the only place to do either. A team creating
     servers from CI could set a credential at creation and never again, so when an
     API started refusing it their only route back was a browser. In production that
     meant days of 401s with nothing saying which of the two was wrong: the value,
     or the KIND. */
  if (cmd === 'credential') {
    const sub = args[0];
    const server = args[1];
    if (sub === 'test') {
      if (!server) fail('usage: kaiva-bridge credential test <server-id>');
      const r = await api('POST', `/servers/${server}/upstream-auth/test`);
      say(`${r.ok ? 'OK' : 'FAILED'}  ${r.title}`);
      if (r.message) say(`        ${r.message}`);
      if (!r.ok && !r.inconclusive && !r.untestable) process.exitCode = 1;
      return;
    }
    if (sub === 'set') {
      if (!server) fail("usage: kaiva-bridge credential set <server-id> --type bearer --token …");
      const type = (flag(args, 'type') || 'bearer').toLowerCase();
      const secretFlag = { bearer: 'token', basic: 'password', header: 'value', query: 'value' }[type];
      if (type !== 'none' && !secretFlag) fail(`unknown --type ${type}: use bearer, basic, header, query or none`);
      let secret;
      if (secretFlag && args.includes('--secret-stdin')) {
        secret = await readSecretStdin();
      } else if (secretFlag) {
        secret = flag(args, secretFlag);
        if (secret) process.stderr.write(plain(`warning: --${secretFlag} leaves the secret in shell history and visible to other processes. Use --secret-stdin instead.\n`));
      }
      if (secretFlag && !secret) fail(`no ${secretFlag} given. Pipe it in with --secret-stdin, or pass --${secretFlag}`);
      let auth = null;
      if (type === 'bearer') auth = { type, token: secret };
      else if (type === 'basic') auth = { type, username: flag(args, 'username'), password: secret };
      else if (type === 'header' || type === 'query') auth = { type, name: flag(args, 'name'), value: secret };
      const r = await api('PUT', `/servers/${server}/upstream-auth`, { auth });
      say(auth ? `credential saved (${r.credential ? r.credential.label : type})` : 'credential removed');
      // Saving proves nothing on its own, so the API is asked straight away. The
      // same call the console makes when you press Save and test.
      const t = await api('POST', `/servers/${server}/upstream-auth/test`);
      say(`${t.ok ? 'OK' : 'FAILED'}  ${t.title}`);
      if (t.message) say(`        ${t.message}`);
      if (!t.ok && !t.inconclusive && !t.untestable) process.exitCode = 1;
      return;
    }
    fail("usage: kaiva-bridge credential set|test <server-id> [--type bearer|basic|header|query|none] …");
  }

  fail(`unknown command '${cmd}' — run: kaiva-bridge help`);
}

main().catch((e) => fail(e.message));
