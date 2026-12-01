/**
 * kaiva domains: your own domains, for MCP servers and Kaiva Cloud sites (one domain, one use).
 *
 *   kaiva domains list [--for mcp|site]
 *   kaiva domains add <hostname> --for mcp|site     prints the TXT record (proof the domain is yours) and the CNAME
 *   kaiva domains check <hostname>                  asks where it stands now
 *   kaiva domains remove <hostname>
 *   kaiva domains attach <hostname> --server <name> [--path /orders]    an MCP domain shows a server at a path
 *   kaiva domains attach <hostname> --site <name>                       a website domain shows a site
 *   kaiva domains detach <hostname> --server <name> | --site <name>
 *
 * `kaiva cloud domains ... --app <name>` is the same thing for a site: list, add (then attach), check, remove.
 * Every request goes to the Kaiva address the login was saved for, with the management key, through the CLI's own
 * fetch (bridgeFetch: named, redirects refused). Server text is printed through plain() by the caller's say/fail.
 * A hostname is matched exactly against the workspace's own list; nothing is sent for a name that is not in it.
 */
export const DOMAINS_USAGE = [
  'usage: kaiva domains list [--for mcp|site] [--json]',
  '       kaiva domains add <hostname> --for mcp|site',
  '       kaiva domains check|remove <hostname>',
  '       kaiva domains attach <hostname> (--server <name> [--path /orders] | --site <name>)',
  '       kaiva domains detach <hostname> (--server <name> | --site <name>)',
].join('\n');
const SUBS = ['list', 'add', 'check', 'remove', 'attach', 'detach'];
const enc = (s) => encodeURIComponent(String(s));
const USES = { mcp: 'mcp', site: 'sites', sites: 'sites' };
const WITH_VALUE = new Set(['--for', '--server', '--site', '--path', '--app']);

export function parseDomainArgs(args, { legacyApp = false } = {}) {
  const [sub, ...rest] = args;
  const out = { sub, hostname: null, use: null, server: null, site: null, path: null };
  for (let i = 0; i < rest.length; i += 1) {
    const a = rest[i];
    if (WITH_VALUE.has(a)) {
      const v = rest[i + 1];
      if (v === undefined || v.startsWith('--')) throw new Error(`${a} needs a value\n${DOMAINS_USAGE}`);
      i += 1;
      if (a === '--for') {
        out.use = Object.prototype.hasOwnProperty.call(USES, v) ? USES[v] : null;
        if (!out.use) throw new Error(`--for is mcp or site\n${DOMAINS_USAGE}`);
      } else if (a === '--app') {
        if (!legacyApp) throw new Error(`unknown option --app (use --site <name>)\n${DOMAINS_USAGE}`);
        out.site = v; out.use = out.use || 'sites';
      } else out[a.slice(2)] = v;
    } else if (a === '--json') { /* the caller's flag */ } else if (!a.startsWith('--') && !out.hostname) out.hostname = a;
    else throw new Error(`unknown option ${a}\n${DOMAINS_USAGE}`);
  }
  if (!SUBS.includes(sub)) throw new Error(DOMAINS_USAGE);
  if (sub !== 'list' && !out.hostname) throw new Error(`which domain? ${DOMAINS_USAGE}`);
  if (sub === 'add' && !out.use) throw new Error(`what will it show? Add --for mcp or --for site\n${DOMAINS_USAGE}`);
  if (sub === 'attach' || sub === 'detach') {
    if (out.server && out.site) throw new Error(`name a server or a site, not both\n${DOMAINS_USAGE}`);
    if (!out.server && !out.site) throw new Error(`attach what? Add --server <name> or --site <name>\n${DOMAINS_USAGE}`);
    if (out.path && !out.server) throw new Error(`--path is for a server\n${DOMAINS_USAGE}`);
    if (out.path && !out.path.startsWith('/')) throw new Error(`the path starts with /, such as /orders\n${DOMAINS_USAGE}`);
  } else if (sub !== 'add' && (out.server || out.site || out.path) && !legacyApp) {
    throw new Error(`--server, --site and --path are for attach and detach\n${DOMAINS_USAGE}`);
  }
  if (legacyApp && sub !== 'list' && sub !== 'attach' && sub !== 'detach' && !out.site) throw new Error(`which site? Add --app <name>\n${DOMAINS_USAGE}`);
  return out;
}

export async function domainsCmd(args, ctx, { legacyApp = false } = {}) {
  const { say, out, fail } = ctx;
  let opts;
  try { opts = parseDomainArgs(args, { legacyApp }); } catch (e) { return fail(e.message); }
  if (!ctx.token) return fail('not signed in. Run: kaiva login   (CI: set KAIVA_BRIDGE_TOKEN to a management key)');
  let root = String(ctx.root || '');
  while (root.endsWith('/')) root = root.slice(0, -1);
  async function call(base, method, path, json) {
    let res;
    try {
      res = await ctx.fetchImpl(`${root}${base}${path}`, {
        method,
        headers: { Authorization: `Bearer ${ctx.token}`, ...(json !== undefined ? { 'Content-Type': 'application/json' } : {}) },
        body: json !== undefined ? JSON.stringify(json) : undefined,
        redirect: 'error',
        signal: AbortSignal.timeout(60_000),
      });
    } catch { return { status: 0, ok: false, data: null }; }
    let data = null;
    try { data = await res.json(); } catch { /* not JSON */ }
    return { status: res.status, ok: res.ok, data };
  }
  const mgmt = (m, p, j) => call('/api/bridge/v1', m, p, j);
  const cloud = (m, p) => call('/api/cloud/v1/hosting', m, p);
  const refuse = (r) => fail(r.status === 0 ? 'could not reach Kaiva' : `${r.status} ${(r.data && (r.data.error || r.data.message)) || ''}`.trim());
  const useOf = (d) => (d.edge || d.use) === 'sites' ? 'sites' : 'mcp';
  const useName = (d) => (useOf(d) === 'sites' ? 'website' : 'MCP servers');

  const show = (d) => {
    const ownership = d.ownership && d.ownership.state;
    const state = d.status === 'active'
      ? (d.served ? 'live'
        : d.overPlan ? 'not served: beyond your plan\'s domains'
          : ownership === 'missing' ? 'not served: its TXT record is missing'
            : 'ready, not served yet')
      : d.status === 'verifying' ? 'verifying (waiting for the TXT record)'
        : d.status === 'removing' ? 'being removed' : 'pending';
    say(`${d.hostname}  ${useName(d)}  ${state}`);
    const sites = Array.isArray(d.sites) ? d.sites : d.site ? [d.site] : [];
    for (const s of sites) say(`  shows site ${s.name || s.appId || s.app_id}`);
    for (const r of Array.isArray(d.routes) ? d.routes : []) say(`  shows server ${r.serverName || r.server_name || r.serverId || r.server_id} at ${r.path}`);
    const records = Array.isArray(d.records) ? d.records : [];
    if (d.status !== 'active' || ownership === 'missing') {
      for (const r of records) say(`  add at your DNS provider:  ${r.type === 'CNAME' && d.apex ? 'CNAME (flattened) or ALIAS' : r.type}  ${r.name}  ->  ${r.value}`);
      for (const e of d.errors || []) say(`  ${e}`);
    }
  };
  const fetchList = async () => {
    const r = await mgmt('GET', '/domains');
    if (!r.ok) return { fail: r };
    return { domains: Array.isArray(r.data && r.data.domains) ? r.data.domains : [], data: r.data };
  };
  const findDomain = (domains, hostname) => {
    const h = String(hostname).toLowerCase();
    return domains.find((x) => String(x.hostname).toLowerCase() === h) || null;
  };
  // A server or site named by the user: resolved against the workspace's own list, an exact name or id, never guessed.
  async function resolveServer(name) {
    const r = await mgmt('GET', '/servers');
    if (!r.ok) return refuse(r);
    const hits = ((r.data && r.data.servers) || []).filter((s) => s.id === name || s.name === name);
    if (hits.length !== 1) return fail(hits.length ? `more than one server is named ${name}: use its id` : `no server named ${name} in this workspace. Run: kaiva list`);
    return hits[0];
  }
  async function resolveSite(name) {
    const r = await cloud('GET', '/apps');
    if (!r.ok) return refuse(r);
    const hits = ((r.data && r.data.apps) || []).filter((a) => a.id === name || a.name === name);
    if (hits.length !== 1) return fail(hits.length ? `more than one site is named ${name}: use its id` : `no site named ${name} in this workspace. Run: kaiva cloud deploy --list`);
    return hits[0];
  }

  const l = await fetchList();
  if (l.fail) return refuse(l.fail);
  const all = l.domains;

  if (opts.sub === 'list') {
    let ds = all;
    if (opts.use) ds = ds.filter((d) => useOf(d) === opts.use);
    if (legacyApp && opts.site) {
      const app = await resolveSite(opts.site);
      ds = ds.filter((d) => useOf(d) === 'sites' && (Array.isArray(d.sites) ? d.sites : d.site ? [d.site] : []).some((s) => (s.appId || s.app_id || s.id) === app.id));
    }
    if (!ds.length) say('No domains yet. Add one: kaiva domains add mcp.yourcompany.com --for mcp');
    for (const d of ds) show(d);
    if (l.data && l.data.cap !== undefined && l.data.count !== undefined) say(`${l.data.count} of ${l.data.cap} domains`);
    out({ ...l.data, domains: ds });
    return undefined;
  }
  if (opts.sub === 'add') {
    const r = await mgmt('POST', '/domains', { hostname: opts.hostname, use: opts.use });
    if (!r.ok) return refuse(r);
    show(r.data.domain);
    say('Kaiva checks both records by itself; run kaiva domains check to see where it stands.');
    if (legacyApp) {
      const app = await resolveSite(opts.site);
      const a = await mgmt('PUT', `/domains/${enc(r.data.domain.id)}/site`, { appId: app.id });
      if (!a.ok) return refuse(a);
      say(`${app.name} will show on ${r.data.domain.hostname}.`);
    }
    out(r.data);
    return undefined;
  }
  const d = findDomain(all, opts.hostname);
  if (!d) return fail(`${opts.hostname} is not a domain of this workspace. Run: kaiva domains list`);
  if (opts.sub === 'check') {
    const r = await mgmt('POST', `/domains/${enc(d.id)}/check`, {});
    if (!r.ok) return refuse(r);
    show(r.data.domain);
    out(r.data);
    return undefined;
  }
  if (opts.sub === 'remove') {
    const r = await mgmt('DELETE', `/domains/${enc(d.id)}`);
    if (!r.ok) return refuse(r);
    say(`${d.hostname} removed. Remove its DNS records at your provider too.`);
    out(r.data);
    return undefined;
  }
  // attach and detach: the use is checked here for a plain message; the server checks it again and decides.
  if (opts.server) {
    if (useOf(d) !== 'mcp') return fail('This domain is set up for a website. Choose a domain set up for MCP servers, or add one.');
    const s = await resolveServer(opts.server);
    const r = opts.sub === 'attach'
      ? await mgmt('PUT', `/servers/${enc(s.id)}/route`, { domainId: d.id, path: opts.path || '/' })
      : await mgmt('DELETE', `/servers/${enc(s.id)}/route`);
    if (!r.ok) return refuse(r);
    say(opts.sub === 'attach' ? `${s.name} is attached to ${d.hostname}${opts.path || '/'}.` : `${s.name} is detached from ${d.hostname}.`);
    out(r.data);
    return undefined;
  }
  if (useOf(d) !== 'sites') return fail('This domain is set up for MCP servers. Choose a domain set up for a website, or add one.');
  const app = await resolveSite(opts.site);
  const r = opts.sub === 'attach'
    ? await mgmt('PUT', `/domains/${enc(d.id)}/site`, { appId: app.id })
    : await mgmt('DELETE', `/domains/${enc(d.id)}/site`);
  if (!r.ok) return refuse(r);
  say(opts.sub === 'attach' ? `${app.name} will show on ${d.hostname}.` : `${app.name} is detached from ${d.hostname}.`);
  out(r.data);
  return undefined;
}
