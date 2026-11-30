// Tests for check-cert-expiry.mjs. Zero-dependency: run with `node --test`.
// Wired into .github/workflows/ci.yml. Nothing here contacts Telegram or any
// public host; the TLS tests use a local server and a throwaway certificate.

import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import net from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import tls from 'node:tls';
import {
  evaluate,
  formatMessage,
  inspectCertificate,
  parseConfig,
  run,
} from './check-cert-expiry.mjs';

const NOW = new Date('2026-11-30T12:00:00Z');
const TOKEN = '123456:secret-token';
const LIMITS = { now: NOW, warnDays: 21, criticalDays: 7 };
const inDays = (days) => new Date(NOW.getTime() + days * 24 * 60 * 60 * 1000);
const levelAt = (days) => evaluate({ validTo: inDays(days), trustError: null }, LIMITS).level;

// Runs the whole check with a fake certificate and a fake Telegram.
async function runWith({ days = 90, inspect, env = {}, respond, ...options } = {}) {
  const calls = [];
  const lines = [];
  const code = await run({
    env: {
      CERT_HOSTS: 'a.example',
      TELEGRAM_BOT_TOKEN: TOKEN,
      TELEGRAM_ALERT_CHAT_ID: '42',
      ...env,
    },
    now: NOW,
    retryDelayMs: 0,
    inspect: inspect ?? (async () => ({ validTo: inDays(days), trustError: null })),
    fetchFn: async (url, init) => {
      calls.push({ method: url.split('/').pop(), url, body: JSON.parse(init.body) });
      return respond ? respond(url) : Response.json({ ok: true });
    },
    log: (line) => lines.push(line),
    ...options,
  });
  return { code, calls, output: lines.join('\n') };
}

test('levels change exactly at the thresholds', () => {
  assert.equal(levelAt(22), 'ok');
  assert.equal(levelAt(21), 'warning');
  assert.equal(levelAt(8), 'warning');
  assert.equal(levelAt(7), 'critical');
  assert.equal(levelAt(0), 'critical');
  assert.equal(levelAt(-29), 'critical');
});

test('an expired certificate is reported as expired, not just untrusted', () => {
  const result = evaluate({ validTo: inDays(-29), trustError: 'CERT_HAS_EXPIRED' }, LIMITS);
  assert.deepEqual(result, { level: 'critical', detail: 'EXPIRED on 2026-11-01' });
});

test('an untrusted certificate is critical even with plenty of time left', () => {
  const result = evaluate(
    { validTo: inDays(80), trustError: 'ERR_TLS_CERT_ALTNAME_INVALID' },
    LIMITS
  );
  assert.equal(result.level, 'critical');
  assert.match(result.detail, /ERR_TLS_CERT_ALTNAME_INVALID/);
});

test('config accepts mixed separators and rejects settings that disable the check', () => {
  assert.deepEqual(parseConfig({ CERT_HOSTS: 'a.example, b.example\nc.example' }), {
    hosts: ['a.example', 'b.example', 'c.example'],
    warnDays: 21,
    criticalDays: 7,
  });
  assert.throws(() => parseConfig({ CERT_HOSTS: ' \n ' }), /CERT_HOSTS/);
  for (const bad of [
    { CERT_WARN_DAYS: 'soon' },
    { CERT_WARN_DAYS: '7' },
    { CERT_CRITICAL_DAYS: '-1' },
  ]) {
    assert.throws(() => parseConfig({ CERT_HOSTS: 'a.example', ...bad }), /whole numbers/);
  }
});

test('an alert lists only the problem hosts', () => {
  const text = formatMessage([
    { host: 'good.example', level: 'ok', detail: 'fine' },
    { host: 'bad.example', level: 'critical', detail: 'EXPIRED' },
  ]);
  assert.match(text, /bad\.example: EXPIRED/);
  assert.doesNotMatch(text, /good\.example/);
});

test('healthy: checks the Telegram chat without sending a message', async () => {
  const { code, calls } = await runWith();
  assert.equal(code, 0);
  assert.deepEqual(
    calls.map((c) => [c.method, c.body]),
    [['getChat', { chat_id: '42' }]]
  );
});

test('problem: sends an alert and fails the run', async () => {
  const { code, calls } = await runWith({ days: 10, env: { RUN_URL: 'https://run.example' } });
  assert.equal(code, 1);
  assert.deepEqual(
    calls.map((c) => c.method),
    ['sendMessage']
  );
  assert.match(calls[0].body.text, /a\.example: expires 2026-12-10 \(10 days left\)/);
  assert.match(calls[0].body.text, /https:\/\/run\.example/);
});

test('a test alert is labelled, sent, and passes when the certificates are healthy', async () => {
  const { code, calls } = await runWith({ env: { TEST_ALERT: 'true' } });
  assert.equal(code, 0);
  assert.equal(calls[0].method, 'sendMessage');
  assert.match(calls[0].body.text, /^\[TEST\]/);
});

test('healthy certificates still fail the run when Telegram is broken or not set up', async () => {
  const rejected = await runWith({
    respond: () =>
      Response.json({ ok: false, description: 'Bad Request: chat not found' }, { status: 400 }),
  });
  assert.equal(rejected.code, 1);
  assert.match(rejected.output, /HTTP 400, Bad Request: chat not found/);

  for (const name of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_ALERT_CHAT_ID']) {
    const missing = await runWith({ env: { [name]: ' \n' } });
    assert.equal(missing.code, 1);
    assert.equal(missing.calls.length, 0);
  }
});

test('HTTP 200 from Telegram without ok: true is a failure', async () => {
  assert.equal((await runWith({ respond: () => Response.json({ ok: false }) })).code, 1);
  assert.equal((await runWith({ respond: () => new Response('not json') })).code, 1);
});

test('a host that cannot be checked is retried, then alerted on', async () => {
  let attempts = 0;
  const { code, calls } = await runWith({
    inspect: async () => {
      attempts++;
      throw Object.assign(new Error('refused'), { code: 'ECONNREFUSED' });
    },
  });
  assert.equal(attempts, 3);
  assert.equal(code, 1);
  assert.match(calls[0].body.text, /could not be checked: ECONNREFUSED/);
});

test('a connection failure that recovers on retry does not alert', async () => {
  let attempts = 0;
  const { code, calls } = await runWith({
    inspect: async () => {
      if (++attempts < 3) {
        throw new Error('temporary');
      }
      return { validTo: inDays(90), trustError: null };
    },
  });
  assert.equal(code, 0);
  assert.equal(calls[0].method, 'getChat');
});

test('one unreachable host does not hide the results for the others', async () => {
  const { calls } = await runWith({
    env: { CERT_HOSTS: 'down.example expiring.example' },
    inspect: async (host) => {
      if (host === 'down.example') {
        throw new Error('down');
      }
      return { validTo: inDays(3), trustError: null };
    },
  });
  assert.match(calls[0].body.text, /down\.example: could not be checked/);
  assert.match(calls[0].body.text, /expiring\.example: expires/);
});

test('the bot token never reaches the log, even when fetch puts the URL in its error', async () => {
  const { code, output } = await runWith({
    respond: (url) => {
      throw new TypeError(`Failed to parse URL from ${url}`);
    },
  });
  assert.equal(code, 1);
  assert.match(output, /Telegram getChat failed: TypeError/);
  assert.ok(!output.includes(TOKEN));
});

test('newlines around the token and chat ID are removed', async () => {
  const { calls } = await runWith({
    env: { TELEGRAM_BOT_TOKEN: `${TOKEN}\r\n`, TELEGRAM_ALERT_CHAT_ID: '-10042\n' },
  });
  assert.equal(calls[0].url, `https://api.telegram.org/bot${TOKEN}/getChat`);
  assert.equal(calls[0].body.chat_id, '-10042');
});

test('--report-only never contacts Telegram and still reports problems', async () => {
  const { code, calls } = await runWith({ days: 1, reportOnly: true });
  assert.equal(code, 1);
  assert.equal(calls.length, 0);
});

// Real TLS handshakes, so the socket handling itself is covered.
let dir;
let server;

before(async () => {
  dir = mkdtempSync(join(tmpdir(), 'cert-expiry-'));
  const key = join(dir, 'key.pem');
  const cert = join(dir, 'cert.pem');
  execFileSync(
    'openssl',
    ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '10', '-subj', '/CN=localhost']
      .concat(['-addext', 'subjectAltName=DNS:localhost'])
      .concat(['-keyout', key, '-out', cert]),
    { stdio: 'ignore' }
  );
  server = tls.createServer({ key: readFileSync(key), cert: readFileSync(cert) });
  server.on('tlsClientError', () => {});
  await new Promise((resolve) => server.listen(0, 'localhost', resolve));
});

after(() => {
  server?.close();
  if (dir) {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('reads the expiry date and trust error from a real TLS connection', async () => {
  const result = await inspectCertificate('localhost', { port: server.address().port });
  const daysLeft = (result.validTo.getTime() - Date.now()) / (24 * 60 * 60 * 1000);
  assert.equal(Math.round(daysLeft), 10);
  assert.equal(result.trustError, 'DEPTH_ZERO_SELF_SIGNED_CERT');
});

test('a server that closes or never answers the TLS handshake is an error, not a hang', async () => {
  const sockets = new Set();
  for (const onConnection of [(s) => s.destroy(), () => {}]) {
    const plain = net.createServer((s) => {
      sockets.add(s);
      s.on('error', () => {});
      onConnection(s);
    });
    await new Promise((resolve) => plain.listen(0, 'localhost', resolve));
    try {
      await assert.rejects(
        inspectCertificate('localhost', { port: plain.address().port, timeoutMs: 200 })
      );
    } finally {
      sockets.forEach((s) => s.destroy());
      plain.close();
    }
  }
});
