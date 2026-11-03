// Copyright (c) 2026 SLATEAI LIMITED t/a Kaiva. MIT licensed — see LICENSE.
// kaiva-bridge connect: a private connector. It runs on a machine that can see a private database or API, dials OUT to
// Kaiva Bridge (no inbound port, no firewall change) and relays bytes between Bridge and the targets named with
// --allow, and nothing else. It holds no SQL and no driver: Bridge's own drivers run on the far side, TLS to the
// database included, so where the database speaks TLS this program carries only ciphertext.
//
// What Bridge may reach is decided HERE, by --allow, on this machine. Bridge can ask to open a target; this program
// opens it only if it is on the list, and Bridge cannot change the list. Zero dependencies: Node 22 or newer has a
// WebSocket client built in.
/* global Buffer */
import net from 'node:net';

const TOKEN = /^kbc_[A-Za-z0-9_-]{43}$/;
const STREAM_ID = /^[A-Za-z0-9_-]{22}$/;
const LABEL = /^(?!-)[a-z0-9-]{1,63}(?<!-)$/;
const IPV4 = /^(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)(?:\.(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)){3}$/;
const HIGH_WATER = 4 * 1024 * 1024; // bytes waiting to go to Bridge before the target is paused
const TARGET_BACKLOG_MAX = 16 * 1024 * 1024; // bytes waiting for a target that stopped reading: past this the relay ends
const MAX_RELAYS = 256; // open relays at once; Bridge asks for more only when something is wrong
const LOW_WATER = 1024 * 1024;
const CONNECT_MS = 10000;

// The same reading of host:port as Bridge's (bridgeConnectorRules.parseTarget), so both sides name a target alike.
export function parseTarget(value) {
  if (typeof value !== 'string' || value.length > 300) return null;
  const s = value.trim().toLowerCase();
  let host;
  let portText;
  if (s.startsWith('[')) {
    const end = s.indexOf(']');
    if (end < 0 || s[end + 1] !== ':') return null;
    host = s.slice(1, end);
    portText = s.slice(end + 2);
    if (!/^[0-9a-f:.]{2,45}$/.test(host) || !host.includes(':')) return null;
  } else {
    const i = s.lastIndexOf(':');
    if (i <= 0) return null;
    host = s.slice(0, i);
    portText = s.slice(i + 1);
    const name = host.endsWith('.') ? host.slice(0, -1) : host;
    if (!IPV4.test(name) && !(name.length <= 253 && name.split('.').every((l) => LABEL.test(l)))) return null;
    host = name;
  }
  if (!/^\d{1,5}$/.test(portText)) return null;
  const port = Number(portText);
  if (port < 1 || port > 65535) return null;
  return { host, port, key: host.includes(':') ? `[${host}]:${port}` : `${host}:${port}` };
}

const reasonOf = (e) => {
  const c = e && e.code;
  if (c === 'ECONNREFUSED') return 'refused';
  if (c === 'ENOTFOUND' || c === 'EAI_AGAIN' || c === 'EAI_NONAME') return 'dns';
  if (c === 'ETIMEDOUT' || c === 'TIMEOUT') return 'timeout';
  return 'error';
};

const STOP = {
  4401: 'Bridge did not accept this connector token. Create a new connector in Workspace settings → Connectors and use its token.',
  4402: "This workspace's plan has no private connectors.",
  4403: 'This connector was revoked in the console.',
  4409: 'The same connector connected from somewhere else, so this one stopped. Run one copy per connector.',
};

/* Runs until stopped or until Bridge refuses the connector for good (a wrong or revoked token, a plan without
   connectors, the same connector started somewhere else). Everything else (Bridge restarting, the network dropping)
   reconnects with back-off. Returns a promise that settles when it stops, and a stop() function. */
export function runConnector({ root, token, allow, machine, version, say = () => {}, WebSocketImpl = globalThis.WebSocket, connect = net.connect }) {
  if (typeof WebSocketImpl !== 'function') throw new Error('kaiva-bridge connect needs Node 22 or newer (it uses the built-in WebSocket).');
  if (!TOKEN.test(String(token))) throw new Error('That is not a connector token. It starts with kbc_ and is shown once when the connector is created.');
  const targets = [];
  for (const a of allow) {
    const t = parseTarget(a);
    if (!t) throw new Error(`${a} is not host:port, such as db.internal:5432.`);
    if (!targets.some((x) => x.key === t.key)) targets.push(t);
  }
  if (!targets.length) throw new Error('Name what Bridge may reach through this connector: --allow host:port, such as --allow db.internal:5432. Nothing else is reachable.');
  const allowed = new Set(targets.map((t) => t.key));
  const wsBase = String(root).replace(/^http/, 'ws');

  let stopped = false;
  let current = null;
  let backoff = 1000;
  let finish;
  const done = new Promise((resolve) => { finish = resolve; });
  const streams = new Set();

  function stop(why) {
    if (stopped) return;
    stopped = true;
    for (const s of streams) s();
    if (current) try { current.close(1000, 'Stopped'); } catch { /* closing */ }
    finish(why || 'stopped');
  }

  function relay(id, target, ws) {
    const sock = connect({ host: target.host, port: target.port });
    let opened = false;
    let data = null;
    let watch = null;
    const timer = setTimeout(() => sock.destroy(Object.assign(new Error('timeout'), { code: 'TIMEOUT' })), CONNECT_MS);
    const end = () => {
      clearTimeout(timer);
      clearInterval(watch);
      sock.destroy();
      if (data) try { data.close(); } catch { /* closing */ }
      streams.delete(end);
    };
    streams.add(end);
    sock.once('close', () => { if (opened) end(); });
    sock.once('error', (e) => {
      if (!opened) { try { ws.send(JSON.stringify({ type: 'open-failed', id, reason: reasonOf(e) })); } catch { /* closing */ } say(`  ${target.key}: ${reasonOf(e)}`); }
      end();
    });
    sock.once('connect', () => {
      clearTimeout(timer);
      opened = true;
      data = new WebSocketImpl(`${wsBase}/api/bridge/connector/stream`);
      data.binaryType = 'arraybuffer';
      data.onopen = () => {
        data.send(JSON.stringify({ type: 'stream', id, token }));
        sock.on('data', (chunk) => {
          data.send(chunk);
          if (data.bufferedAmount > HIGH_WATER && !watch) {
            sock.pause();
            watch = setInterval(() => { if (data.bufferedAmount < LOW_WATER) { clearInterval(watch); watch = null; sock.resume(); } }, 20);
          }
        });
        sock.on('end', () => { try { data.close(); } catch { /* closing */ } });
      };
      // A target that stops reading cannot make this process hold unbounded bytes for it: past the bound the relay ends.
      data.onmessage = (ev) => { if (typeof ev.data !== 'string' && !sock.write(Buffer.from(ev.data)) && sock.writableLength > TARGET_BACKLOG_MAX) end(); };
      data.onclose = () => end();
      data.onerror = () => end();
    });
  }

  function once() {
    if (stopped) return;
    const ws = new WebSocketImpl(`${wsBase}/api/bridge/connector`);
    current = ws;
    let welcomed = false;
    ws.onopen = () => ws.send(JSON.stringify({ type: 'hello', token, machine: String(machine || '').slice(0, 120), version: String(version || ''), allow: targets.map((t) => t.key) }));
    ws.onmessage = (ev) => {
      if (typeof ev.data !== 'string') return;
      let m;
      try { m = JSON.parse(ev.data); } catch { return; }
      if (!m || typeof m !== 'object') return;
      if (m.type === 'welcome') {
        welcomed = true;
        backoff = 1000;
        say(`Connected to Kaiva Bridge as "${String(m.name || '').slice(0, 60)}". Bridge can reach: ${targets.map((t) => t.key).join(', ')}`);
        return;
      }
      if (m.type === 'revoked') { say(STOP[4403]); return; }
      if (m.type !== 'open' || !STREAM_ID.test(String(m.id))) return;
      const t = parseTarget(`${String(m.host).includes(':') ? `[${m.host}]` : m.host}:${m.port}`);
      // The list decides, never Bridge: a target that is not on it is refused and nothing is opened.
      if (!t || !allowed.has(t.key)) {
        say(`  refused ${t ? t.key : 'an address'}: not on --allow`);
        try { ws.send(JSON.stringify({ type: 'open-failed', id: m.id, reason: 'not-allowed' })); } catch { /* closing */ }
        return;
      }
      if (streams.size >= MAX_RELAYS) {
        try { ws.send(JSON.stringify({ type: 'open-failed', id: m.id, reason: 'busy' })); } catch { /* closing */ }
        return;
      }
      relay(m.id, t, ws);
    };
    ws.onclose = (ev) => {
      if (current === ws) current = null;
      if (stopped) return;
      const code = ev && ev.code;
      if (STOP[code]) { say(STOP[code]); stop(`refused:${code}`); return; }
      const wait = Math.min(backoff, 30000) + Math.floor(Math.random() * 500);
      say(welcomed ? `Disconnected. Reconnecting in ${Math.round(wait / 1000)}s.` : `Could not connect. Trying again in ${Math.round(wait / 1000)}s.`);
      backoff = Math.min(backoff * 2, 30000);
      setTimeout(once, wait);
    };
    ws.onerror = () => { /* onclose follows */ };
  }

  once();
  return { done, stop };
}
