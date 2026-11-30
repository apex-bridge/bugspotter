// Check the TLS certificates that public hosts actually serve, and alert on
// Telegram before one expires.
//
// Certificates are read over the network rather than from disk, so a renewed
// certificate that nginx never loaded is caught too. An untrusted certificate
// or a host that cannot be checked is critical, never skipped.
//
// When every certificate is fine, the Telegram token and chat are still
// verified. Otherwise a broken alert channel would only be discovered when an
// alert was needed.
//
// Usage: node scripts/check-cert-expiry.mjs [--report-only]
//   --report-only  print the results without contacting Telegram
// Env: CERT_HOSTS (required), CERT_WARN_DAYS (21), CERT_CRITICAL_DAYS (7),
//   TELEGRAM_BOT_TOKEN, TELEGRAM_ALERT_CHAT_ID, TEST_ALERT, RUN_URL
// Exit 0 when all is well, 1 otherwise. Zero-dependency.

import tls from 'node:tls';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const DAY_MS = 24 * 60 * 60 * 1000;
const NETWORK_TIMEOUT_MS = 10_000;
const ATTEMPTS = 3;
const ICONS = { ok: '✅', warning: '⚠️', critical: '🚨' };

export function parseConfig(env) {
  const hosts = (env.CERT_HOSTS ?? '').split(/[\s,]+/).filter(Boolean);
  if (hosts.length === 0) {
    throw new Error('CERT_HOSTS is empty - nothing would be checked');
  }
  const warnDays = Number(env.CERT_WARN_DAYS || 21);
  const criticalDays = Number(env.CERT_CRITICAL_DAYS || 7);
  if (
    !Number.isInteger(warnDays) ||
    !Number.isInteger(criticalDays) ||
    criticalDays < 1 ||
    warnDays <= criticalDays
  ) {
    throw new Error('CERT_WARN_DAYS and CERT_CRITICAL_DAYS must be whole numbers, warn > critical');
  }
  return { hosts, warnDays, criticalDays };
}

async function withRetries(fn, delayMs) {
  for (let attempt = 1; ; attempt++) {
    try {
      return await fn();
    } catch (error) {
      if (attempt >= ATTEMPTS) {
        throw error;
      }
      await sleep(delayMs);
    }
  }
}

export function inspectCertificate(host, { port = 443, timeoutMs = NETWORK_TIMEOUT_MS } = {}) {
  return new Promise((resolve, reject) => {
    const socket = tls.connect(
      {
        host,
        port,
        servername: host,
        timeout: timeoutMs,
        // An expired certificate must still be readable to be reported. Trust
        // and hostname failures are returned as trustError, and no application
        // data is ever sent on this connection.
        rejectUnauthorized: false,
      },
      () => {
        const validTo = new Date(socket.getPeerCertificate().valid_to);
        const authError = socket.authorizationError;
        const trustError = socket.authorized ? null : String(authError?.code ?? authError);
        if (Number.isNaN(validTo.getTime())) {
          reject(new Error('no readable certificate'));
        } else {
          resolve({ validTo, trustError });
        }
        socket.destroy();
      }
    );
    socket.on('timeout', () => socket.destroy(new Error('connection timed out')));
    socket.on('error', reject);
    socket.on('close', () => reject(new Error('connection closed before the TLS handshake')));
  });
}

export function evaluate({ validTo, trustError, error }, { now, warnDays, criticalDays }) {
  if (error) {
    return { level: 'critical', detail: `could not be checked: ${error}` };
  }
  const date = validTo.toISOString().slice(0, 10);
  const msLeft = validTo.getTime() - now.getTime();
  if (msLeft <= 0) {
    return { level: 'critical', detail: `EXPIRED on ${date}` };
  }
  const daysLeft = Math.floor(msLeft / DAY_MS);
  const detail = `expires ${date} (${daysLeft} days left)`;
  if (trustError) {
    return { level: 'critical', detail: `not trusted: ${trustError}, ${detail}` };
  }
  if (daysLeft <= criticalDays) {
    return { level: 'critical', detail };
  }
  return { level: daysLeft <= warnDays ? 'warning' : 'ok', detail };
}

export function formatMessage(results, { isTest = false, runUrl } = {}) {
  const problems = results.filter((r) => r.level !== 'ok');
  const shown = problems.length > 0 ? problems : results;
  const title = problems.length > 0 ? 'TLS certificate problem' : 'TLS certificates are OK';
  return [
    `${isTest ? '[TEST] ' : ''}${title}`,
    '',
    ...shown.map((r) => `${ICONS[r.level]} ${r.host}: ${r.detail}`),
    ...(problems.length > 0 ? ['', 'What to do: RUNBOOK.md, "TLS certificates"'] : []),
    ...(runUrl ? [runUrl] : []),
  ].join('\n');
}

// Errors are rebuilt from safe fields only: the bot token is part of the URL,
// and fetch includes the URL in some of its error messages.
async function callTelegram(method, params, { token, fetchFn }) {
  let response;
  try {
    response = await fetchFn(`https://api.telegram.org/bot${token}/${method}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(params),
      signal: AbortSignal.timeout(NETWORK_TIMEOUT_MS),
    });
  } catch (error) {
    throw new Error(`Telegram ${method} failed: ${error.cause?.code ?? error.name}`);
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok || body.ok !== true) {
    const reason = body.description ?? 'unexpected response';
    throw new Error(`Telegram ${method} failed: HTTP ${response.status}, ${reason}`);
  }
}

export async function run({
  env,
  reportOnly = false,
  now = new Date(),
  inspect = inspectCertificate,
  fetchFn = fetch,
  log = console.log,
  retryDelayMs = 5_000,
}) {
  const config = parseConfig(env);
  const results = await Promise.all(
    config.hosts.map(async (host) => {
      const certificate = await withRetries(() => inspect(host), retryDelayMs).catch((error) => ({
        error: error.code ?? error.message,
      }));
      return { host, ...evaluate(certificate, { ...config, now }) };
    })
  );
  for (const r of results) {
    log(`${ICONS[r.level]} ${r.host}: ${r.detail}`);
  }
  const healthy = results.every((r) => r.level === 'ok');
  if (reportOnly) {
    return healthy ? 0 : 1;
  }

  // Trimmed because a secret saved with a trailing newline breaks the URL.
  const token = env.TELEGRAM_BOT_TOKEN?.trim();
  const chatId = env.TELEGRAM_ALERT_CHAT_ID?.trim();
  if (!token || !chatId) {
    log('::error::TELEGRAM_BOT_TOKEN and TELEGRAM_ALERT_CHAT_ID must both be set');
    return 1;
  }
  const isTest = env.TEST_ALERT === 'true';
  const [method, params] =
    healthy && !isTest
      ? ['getChat', { chat_id: chatId }]
      : [
          'sendMessage',
          { chat_id: chatId, text: formatMessage(results, { isTest, runUrl: env.RUN_URL }) },
        ];
  try {
    await withRetries(() => callTelegram(method, params, { token, fetchFn }), retryDelayMs);
    log(`Telegram ${method} succeeded`);
  } catch (error) {
    log(`::error::${error.message}`);
    return 1;
  }
  return healthy ? 0 : 1;
}

if (process.argv[1] && fileURLToPath(import.meta.url) === process.argv[1]) {
  process.exitCode = await run({
    env: process.env,
    reportOnly: process.argv.includes('--report-only'),
  });
}
