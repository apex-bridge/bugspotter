/**
 * Repro (not for merge): the auth flow documented in
 * src/integrations/plugin-utils/API.md (utils.buildAuthHeader + authHeader)
 * never reaches the wire for a sandboxed plugin.
 *
 * makeApiRequest sets headers.Authorization from config.authHeader, then the
 * RPC bridge routes the call through handleHttpFetch, whose sanitizer drops
 * every header in BLOCKED_HEADERS (which includes "authorization").
 *
 * The tests marked "expected" fail on current main. Note that
 * tests/integrations/rpc-bridge-security.test.ts ("should block Authorization
 * header") asserts the opposite for raw http.fetch, so the two contracts conflict.
 *
 * Found while writing this repro: inside the isolate, `globalThis.hostCall` is an
 * isolated-vm Reference (an object), but the injected shim calls it as a function
 * (plugin-executor.ts, setupRpcBridge). Every `rpcBridge.callMethod(...)` and
 * `utils.*` call from sandboxed code therefore throws
 * "globalThis.hostCall is not a function", before the header sanitizer is reached.
 * The second sandbox test below calls `hostCall.apply(...)` directly to get past
 * that and show the header stripping in the real sandbox.
 *
 * Run: pnpm --filter @bugspotter/backend exec vitest run --config vitest.repro.config.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { RpcBridge } from '../../src/integrations/security/rpc-bridge.js';
import { SecurePluginExecutor } from '../../src/integrations/security/plugin-executor.js';
import type { PluginContext } from '../../src/integrations/plugin.types.js';

const PROJECT_ID = 'test-project-123';
const originalFetch = globalThis.fetch;

function jsonResponse(body: unknown): Response {
  return new Response(JSON.stringify(body), {
    status: 200,
    headers: { 'content-type': 'application/json' },
  });
}

/** Headers of the last outbound request the host made on behalf of the plugin. */
function lastOutboundHeaders(): Headers {
  const mock = vi.mocked(globalThis.fetch);
  expect(mock).toHaveBeenCalled();
  const [, options] = mock.mock.calls[mock.mock.calls.length - 1];
  return new Headers(options?.headers as HeadersInit | undefined);
}

describe('repro: Authorization header is stripped from plugin HTTP requests', () => {
  beforeEach(() => {
    globalThis.fetch = vi.fn().mockImplementation(async () => jsonResponse({ id: 'EXT-1' }));
  });

  afterEach(() => {
    globalThis.fetch = originalFetch;
  });

  it('expected: utils.makeApiRequest sends the authHeader built by utils.buildAuthHeader', async () => {
    const bridge = new RpcBridge({} as never, {} as never, PROJECT_ID, 'test-platform');

    const built = await bridge.handleCall({
      method: 'utils.buildAuthHeader',
      args: [{ type: 'bearer', token: 'plugin-own-token' }],
      requestId: 'req-1',
    });
    expect(built).toMatchObject({ success: true, data: 'Bearer plugin-own-token' });

    const result = await bridge.handleCall({
      method: 'utils.makeApiRequest',
      args: [
        {
          baseUrl: 'https://api.example.com',
          endpoint: '/issues',
          method: 'POST',
          authHeader: built.data,
          body: { title: 'Bug report' },
        },
      ],
      requestId: 'req-2',
    });

    // The call itself "succeeds", so the plugin gets no signal that auth was dropped.
    expect(result.success).toBe(true);

    const headers = lastOutboundHeaders();
    expect(headers.get('content-type')).toBe('application/json');
    // Today: null.
    expect(headers.get('authorization')).toBe('Bearer plugin-own-token');
  });

  describe('inside the real sandbox (isolated-vm)', () => {
    const config = {
      baseUrl: 'https://tracker.example.com',
      email: 'bot@example.com',
      apiToken: 'plugin-own-token',
    };
    const expectedAuth =
      'Basic ' + Buffer.from('bot@example.com:plugin-own-token').toString('base64');

    /** Body of createFromBugReport, shaped like the "Complete Example" in API.md. */
    const CREATE_BODY = `
      const authHeader = await api.buildAuthHeader({
        type: 'basic',
        username: config.email,
        password: config.apiToken,
      });
      const data = await api.makeApiRequest({
        baseUrl: config.baseUrl,
        endpoint: '/rest/api/3/issue',
        method: 'POST',
        authHeader,
        body: { fields: { summary: bugReport.title } },
      });
      return { externalId: data.id, externalUrl: config.baseUrl + '/browse/' + data.id, platform: 'docs-example' };
    `;

    function pluginCode(apiSetup: string): string {
      return `
        module.exports.metadata = { name: 'Docs Example', platform: 'docs-example', version: '1.0.0' };
        module.exports.factory = function ({ config }) {
          ${apiSetup}
          return {
            async createFromBugReport(bugReport) {
              ${CREATE_BODY}
            },
          };
        };
      `;
    }

    async function runPlugin(code: string): Promise<Record<string, unknown>> {
      const executor = new SecurePluginExecutor({ timeout: 5000, memoryLimit: 128 });
      const context = {
        db: {},
        storage: {},
        projectId: PROJECT_ID,
        platform: 'docs-example',
      } as unknown as PluginContext;

      const service = await executor.executeFactory(code, 'docs-example', context, config);
      try {
        return (await service.createFromBugReport(
          {
            id: 'bug-1',
            title: 'Test bug',
            description: null,
            priority: 'high',
            status: 'open',
            metadata: {},
            created_at: new Date('2026-01-01T00:00:00Z'),
          } as never,
          PROJECT_ID,
          'integration-1'
        )) as unknown as Record<string, unknown>;
      } finally {
        service.dispose();
      }
    }

    it('expected: the API.md example (global utils) works end to end', async () => {
      const result = await runPlugin(pluginCode('const api = utils;'));

      // Today: { success: false, external_id: '', error: 'globalThis.hostCall is not a function' }.
      expect(result).toEqual({
        externalId: 'EXT-1',
        externalUrl: 'https://tracker.example.com/browse/EXT-1',
        platform: 'docs-example',
      });
      expect(lastOutboundHeaders().get('authorization')).toBe(expectedAuth);
    });

    it('expected: with the hostCall shim bypassed, the Authorization header reaches the wire', async () => {
      // Same plugin, but it invokes the injected Reference the way isolated-vm requires.
      const viaApply = `
        const call = (method, args) =>
          globalThis.hostCall.apply(undefined, [method, JSON.stringify(args)], {
            result: { promise: true, copy: true },
          });
        const api = {
          buildAuthHeader: (authConfig) => call('utils.buildAuthHeader', [authConfig]),
          makeApiRequest: (requestConfig) => call('utils.makeApiRequest', [requestConfig]),
        };
      `;

      const result = await runPlugin(pluginCode(viaApply));

      // The plugin ran, reached the host fetch and got its (mocked) response back.
      expect(result.externalId).toBe('EXT-1');
      // Today: null.
      expect(lastOutboundHeaders().get('authorization')).toBe(expectedAuth);
    });
  });
});
