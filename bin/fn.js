// Copyright (c) 2026 SLATEAI LIMITED t/a Kaiva. MIT licensed — see LICENSE.
// kaiva-bridge fn: Kaiva Cloud Functions from the command line. A function is one JavaScript module (a Workers-style
// export default { async fetch(request, env) { ... } }) that belongs to one of your Kaiva Cloud databases and answers
// at its own address. This file is loaded by kaiva-bridge.js for `kaiva-bridge fn ...` and talks only to the Kaiva API
// it is given (KAIVA_BRIDGE_URL's host), with the saved login or KAIVA_BRIDGE_TOKEN, never following a redirect.
//
// Secrets never go on the command line: a value is read from stdin (--value-stdin), and a function's key is printed
// once, when it is made. Zero dependencies.

import { readFileSync, statSync } from 'node:fs';

/* The help, in the words of the command that was run: `kaiva cloud fn` (its databases listed by `kaiva cloud list`) or
   `kaiva-bridge fn` (by `kaiva-bridge databases`). The descriptions line up whatever the command's length. */
export function fnHelp(fn = 'kaiva-bridge fn', list = 'kaiva-bridge databases') {
  const col = 46 + fn.length;
  const row = (cmd, desc) => {
    const left = `  ${fn} ${cmd}`;
    if (!desc) return left;
    return left.length + 3 > col ? `${left}   ${desc}` : `${left.padEnd(col)}${desc}`;
  };
  return [
    `${fn}: Kaiva Cloud Functions`,
    '',
    row('list [--database <db>]', 'your functions: address, who may call, schedule, state'),
    row('deploy <db> <name> <file.js> [--public]', 'deploy a module (makes the function first if needed;'),
    `${' '.repeat(col)}its key is printed once, unless --public)`,
    row('run <db> <name> [--method POST] [--path /x] [--data <text>]', 'a test run, with what it printed'),
    row('runs <db> <name>', 'the newest runs'),
    `  printf %s "$VALUE" | ${fn} values <db> <name> set <NAME> --value-stdin`,
    row('values <db> <name> unset <NAME>', 'values arrive in env; only their names are shown'),
    row('hosts <db> <name> <host> [<host> ...]', 'the hosts it may call (replaces the list); --none for none'),
    row('schedule <db> <name> "<cron>"', 'run on a schedule (five fields, UTC); --off to stop'),
    row('access <db> <name> public|key', 'who may call it'),
    row('key <db> <name>', 'a new key, printed once (the old one stops working)'),
    row('delete <db> <name> [--yes]'),
    '',
    `  <db> is a database's name or id (${list}). A function is one file: bundle its packages into it`,
    '  (for example: npx esbuild src/index.js --bundle --format=esm --outfile=dist/fn.js). At most 512 KB.',
  ].join('\n');
}
export const FN_HELP = fnHelp();

const CODE_MAX = 512 * 1024;
const flagValue = (args, name) => { const i = args.indexOf(`--${name}`); return i >= 0 ? args[i + 1] : undefined; };
const positional = (args) => {
  const out = [];
  for (let i = 0; i < args.length; i += 1) {
    if (args[i].startsWith('--')) { if (['--database', '--method', '--path', '--data'].includes(args[i])) i += 1; continue; }
    out.push(args[i]);
  }
  return out;
};

export async function runFn(args, ctx) {
  const { root, token, userAgent, say, fail, out, json, readSecretStdin } = ctx;
  const send = ctx.fetchImpl || globalThis.fetch; // the CLI hands in its own fetch, which names every request
  const sub = args[0];
  const rest = args.slice(1);
  if (!sub || sub === 'help' || sub === '--help') { say(ctx.help || FN_HELP); return; }
  if (!token) fail('not signed in. Run: kaiva-bridge login   (CI: set KAIVA_BRIDGE_TOKEN to a management key)');
  const base = `${root}/api/cloud/v1/functions`;

  async function call(method, path, { body, raw, type } = {}) {
    const res = await send(`${base}${path}`, {
      method,
      redirect: 'error', // the key is for this address only
      headers: { Authorization: `Bearer ${token}`, 'User-Agent': userAgent, ...(raw !== undefined ? { 'Content-Type': type } : body !== undefined ? { 'Content-Type': 'application/json' } : {}) },
      body: raw !== undefined ? raw : body !== undefined ? JSON.stringify(body) : undefined,
    });
    let data = null;
    try { data = await res.json(); } catch { /* empty */ }
    if (!res.ok) fail(`${res.status} ${(data && (data.error || data.message)) || 'request failed'}`);
    return data;
  }

  /* The function named <name> in database <db>, or null. Read from the list (at most 50 pages of 20). */
  async function find(db, name, { required = true } = {}) {
    if (!db || !name) fail(`usage: kaiva-bridge fn ${sub} <db> <name> ...`);
    for (let page = 1; page <= 50; page += 1) {
      const r = await call('GET', `/?database=${encodeURIComponent(db)}&page=${page}`);
      const hit = (r.functions || []).find((f) => f.name === name);
      if (hit) return hit;
      if (!r.functions || page * (r.pageSize || 20) >= r.total) break;
    }
    if (required) fail(`no function called ${name} in ${db}. Deploy one with: kaiva-bridge fn deploy ${db} ${name} <file.js>`);
    return null;
  }

  const showFn = (f) => {
    say(`${f.name}  ${f.state === 'deployed' ? `version ${f.deployed ? f.deployed.number : '?'}` : 'not deployed'}  ${f.access === 'public' ? 'public' : 'key'}`);
    if (f.address) say(`  address   ${f.address}`);
    if (f.schedule) say(`  schedule  ${f.schedule.text} (${f.schedule.cron})`);
    if (f.allowedHosts && f.allowedHosts.length) say(`  hosts     ${f.allowedHosts.join(', ')}`);
    if (f.values && f.values.length) say(`  values    ${f.values.join(', ')}`);
  };

  if (sub === 'list') {
    const db = flagValue(rest, 'database');
    const r = await call('GET', `/${db ? `?database=${encodeURIComponent(db)}` : ''}`);
    if (json) { out({ functions: r.functions, total: r.total, limits: r.limits }); return; }
    if (!r.functions.length) { say('no functions yet. Deploy one with: kaiva-bridge fn deploy <db> <name> <file.js>'); return; }
    for (const f of r.functions) { say(`${f.database.name}`); showFn(f); }
    if (r.total > r.functions.length) say(`(${r.functions.length} of ${r.total}; the console shows the rest)`);
    return;
  }

  const [db, name, ...more] = positional(rest);

  if (sub === 'deploy') {
    const file = more[0];
    if (!db || !name || !file) fail('usage: kaiva-bridge fn deploy <db> <name> <file.js> [--public]');
    let st;
    try { st = statSync(file); } catch { fail(`cannot read ${file}`); }
    if (!st.isFile()) fail(`${file} is not a file`);
    if (st.size > CODE_MAX) fail(`${file} is ${Math.round(st.size / 1024)} KB; a function can be at most 512 KB. Bundle it smaller.`);
    const code = readFileSync(file, 'utf8');
    let fn = await find(db, name, { required: false });
    let key = null;
    if (!fn) {
      const made = await call('POST', '/', { body: { database: db, name, access: rest.includes('--public') ? 'public' : 'key' } });
      fn = made.function;
      key = made.key;
      if (!json) say(`made ${name} in ${db}`);
    }
    const r = await call('PUT', `/${fn.id}/code`, { raw: code, type: 'application/javascript' });
    if (json) { out({ function: r.function, key }); return; }
    say(`deployed ${name}: version ${r.function.deployed ? r.function.deployed.number : '?'}`);
    showFn(r.function);
    if (key) {
      say(`  key       ${key}`);
      say('            shown once: save it now. Callers send it as Authorization: Bearer <key>.');
    }
    return;
  }

  const fn = await find(db, name);

  if (sub === 'run') {
    const method = (flagValue(rest, 'method') || 'GET').toUpperCase();
    const data = flagValue(rest, 'data');
    const r = await call('POST', `/${fn.id}/run`, { body: { method, path: flagValue(rest, 'path') || '/', body: data } });
    if (json) { out(r); return; }
    say(`${r.status}  ${r.outcome}  ${r.durationMs} ms`);
    for (const [level, text] of r.logs || []) say(`  ${level === 'log' ? '' : `${level}: `}${text}`);
    if (r.logsDropped) say(`  (${r.logsDropped} more lines not kept)`);
    if (r.error) say(`  error: ${r.error}`);
    if (r.binary) say(`(a binary body of ${r.bodyBytes} bytes)`);
    else if (r.body) say(r.body + (r.bodyCut ? `\n(cut: ${r.bodyBytes} bytes in all)` : ''));
    return;
  }

  if (sub === 'runs') {
    const r = await call('GET', `/${fn.id}/runs`);
    if (json) { out(r); return; }
    if (!r.runs.length) { say('no runs yet'); return; }
    for (const x of r.runs) say(`${x.startedAt}  ${String(x.trigger).padEnd(8)} ${String(x.status ?? '').padEnd(4)} ${String(x.outcome).padEnd(9)} ${x.durationMs} ms  ${x.method || ''} ${x.path || ''}${x.error ? `  ${x.error}` : ''}`);
    return;
  }

  if (sub === 'values') {
    const [action, valueName] = more;
    if (action === 'set') {
      if (!valueName) fail('usage: printf %s "$VALUE" | kaiva-bridge fn values <db> <name> set <NAME> --value-stdin');
      if (!rest.includes('--value-stdin')) fail('A value is read from stdin, so it stays out of your shell history: printf %s "$VALUE" | kaiva-bridge fn values ... set NAME --value-stdin');
      const value = await readSecretStdin();
      const r = await call('PUT', `/${fn.id}/values`, { body: { values: { [valueName]: value } } });
      if (json) { out({ values: r.function.values, redeployed: r.redeployed }); return; }
      say(`set ${valueName}${r.redeployed ? ' (deployed again with it)' : ''}. Values now: ${r.function.values.join(', ') || 'none'}`);
      return;
    }
    if (action === 'unset') {
      if (!valueName) fail('usage: kaiva-bridge fn values <db> <name> unset <NAME>');
      const r = await call('PUT', `/${fn.id}/values`, { body: { values: { [valueName]: null } } });
      if (json) { out({ values: r.function.values, redeployed: r.redeployed }); return; }
      say(`removed ${valueName}. Values now: ${r.function.values.join(', ') || 'none'}`);
      return;
    }
    if (json) { out({ values: fn.values }); return; }
    say(fn.values.length ? fn.values.join('\n') : 'no values');
    return;
  }

  if (sub === 'hosts') {
    const hosts = rest.includes('--none') ? [] : more;
    if (!hosts.length && !rest.includes('--none')) fail('usage: kaiva-bridge fn hosts <db> <name> <host> [<host> ...]   (or --none)');
    const r = await call('PATCH', `/${fn.id}`, { body: { allowedHosts: hosts } });
    if (json) { out({ allowedHosts: r.function.allowedHosts }); return; }
    say(r.function.allowedHosts.length ? `${name} may call: ${r.function.allowedHosts.join(', ')}` : `${name} may call no outside host`);
    return;
  }

  if (sub === 'schedule') {
    const cron = rest.includes('--off') ? null : more[0];
    if (cron === undefined) fail('usage: kaiva-bridge fn schedule <db> <name> "<cron>"   (or --off)');
    const r = await call('PATCH', `/${fn.id}`, { body: { schedule: cron } });
    if (json) { out({ schedule: r.function.schedule }); return; }
    say(r.function.schedule ? `${name}: ${r.function.schedule.text}; next run ${r.function.schedule.nextRunAt}` : `${name} has no schedule`);
    return;
  }

  if (sub === 'access') {
    const mode = more[0];
    if (mode !== 'public' && mode !== 'key') fail('usage: kaiva-bridge fn access <db> <name> public|key');
    const r = await call('PATCH', `/${fn.id}`, { body: { access: mode } });
    if (json) { out({ access: r.function.access, key: r.key || null }); return; }
    say(`${name} is ${mode === 'public' ? 'public: anyone with its address can call it' : 'called with its key'}`);
    if (r.key) say(`key ${r.key}\nshown once: save it now.`);
    return;
  }

  if (sub === 'key') {
    const r = await call('POST', `/${fn.id}/key`);
    if (json) { out({ key: r.key }); return; }
    say(`key ${r.key}\nshown once: save it now. The old key stopped working.`);
    return;
  }

  if (sub === 'delete') {
    if (!rest.includes('--yes')) fail(`this deletes ${name} and its runs. Run again with --yes to go ahead.`);
    await call('DELETE', `/${fn.id}`);
    if (json) { out({ deleted: true }); return; }
    say(`deleted ${name}`);
    return;
  }

  fail(`unknown command: fn ${sub}\n\n${FN_HELP}`);
}
