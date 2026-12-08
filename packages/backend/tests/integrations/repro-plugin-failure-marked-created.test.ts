/**
 * Repro (not for merge): a failed custom plugin call is recorded as a created ticket.
 *
 * The sandbox and the registry both report a plugin failure as a RESOLVED value,
 * and neither worker inspects it. The tests marked "expected" fail on current main.
 *
 * Uses the real SecurePluginExecutor (isolated-vm), the real
 * PluginRegistry.createSecureService and the real worker code. Only the DB,
 * the BullMQ worker factory and the job handle are stubbed.
 *
 * Run: pnpm --filter @bugspotter/backend exec vitest run --config vitest.repro.config.ts
 */

import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { PluginRegistry } from '../../src/integrations/plugin-registry.js';
import type { IntegrationService } from '../../src/integrations/base-integration.service.js';
import type { PluginContext } from '../../src/integrations/plugin.types.js';

// Capture the processor that createIntegrationWorker passes to the worker factory,
// so the real processIntegrationJob can be invoked without Redis.
const captured = vi.hoisted(() => ({
  processor: null as null | ((job: unknown) => Promise<unknown>),
}));

vi.mock('../../src/queue/workers/worker-factory.js', () => ({
  createWorker: (options: { processor: (job: unknown) => Promise<unknown> }) => {
    captured.processor = options.processor;
    return { on: vi.fn(), close: vi.fn() };
  },
}));

import { createIntegrationWorker } from '../../src/queue/workers/integration-worker.js';
import { TicketCreationOutboxProcessor } from '../../src/queue/workers/outbox/ticket-creation-outbox.worker.js';

const PROJECT_ID = 'proj-456';
const BUG_ID = 'bug-123';
const INTEGRATION_ID = 'integration-789';

const METADATA = `
  module.exports.metadata = { name: 'Repro Plugin', platform: 'github', version: '1.0.0' };
`;

/** Loads fine, but the ticket call throws (for example the upstream API answered 500). */
const PLUGIN_THROWS_ON_CREATE = `
  ${METADATA}
  module.exports.factory = function () {
    return {
      async createFromBugReport() {
        throw new Error('upstream returned 500');
      },
    };
  };
`;

/** Cannot be loaded at all: the factory itself throws. */
const PLUGIN_FACTORY_THROWS = `
  ${METADATA}
  module.exports.factory = function () {
    throw new Error('bad plugin config');
  };
`;

const bugReport = {
  id: BUG_ID,
  project_id: PROJECT_ID,
  title: 'Test bug',
  description: 'Test description',
  status: 'open',
  priority: 'high',
  metadata: {},
  duplicate_of: null,
  created_at: new Date('2026-01-01T00:00:00Z'),
};

type DisposableService = IntegrationService & { dispose: () => void };

describe('repro: plugin failure is recorded as a created ticket', () => {
  let registry: PluginRegistry;
  const services: DisposableService[] = [];

  /** Build the service exactly as the registry does for a custom plugin. */
  async function buildService(code: string): Promise<DisposableService> {
    const context = {
      db: {},
      storage: {},
      projectId: PROJECT_ID,
      platform: 'github',
    } as unknown as PluginContext;
    const service = (await (
      registry as unknown as {
        createSecureService: (
          code: string,
          platform: string,
          context: PluginContext,
          config: Record<string, unknown>
        ) => Promise<DisposableService>;
      }
    ).createSecureService(code, 'github', context, {})) as DisposableService;
    services.push(service);
    return service;
  }

  beforeEach(() => {
    captured.processor = null;
    registry = new PluginRegistry({} as never, {} as never);
  });

  afterEach(() => {
    while (services.length > 0) {
      services.pop()!.dispose();
    }
  });

  /** Run the real processIntegrationJob against the given service. */
  async function runIntegrationJob(service: IntegrationService) {
    const bugReportRepo = {
      findById: vi.fn().mockResolvedValue(bugReport),
      updateExternalIntegration: vi.fn().mockResolvedValue(1),
    };
    const workerRegistry = {
      get: vi.fn().mockReturnValue(service),
      getSupportedPlatforms: vi.fn().mockReturnValue(['github']),
    };

    createIntegrationWorker(workerRegistry as never, bugReportRepo as never, {} as never);
    expect(captured.processor).toBeTypeOf('function');

    const job = {
      id: 'job-1',
      data: {
        bugReportId: BUG_ID,
        projectId: PROJECT_ID,
        platform: 'github',
        integrationId: INTEGRATION_ID,
        credentials: {},
        config: {},
      },
      updateProgress: vi.fn().mockResolvedValue(undefined),
      log: vi.fn().mockResolvedValue(undefined),
    };

    const outcome = await captured.processor!(job).then(
      (value) => ({ settled: 'resolved' as const, value }),
      (error: unknown) => ({ settled: 'rejected' as const, error })
    );
    return { outcome, bugReportRepo };
  }

  describe('current return shapes (pass today, shown for reference)', () => {
    it('sandbox resolves with { success: false, external_id: "" } when the plugin throws', async () => {
      const service = await buildService(PLUGIN_THROWS_ON_CREATE);

      const result = (await service.createFromBugReport(
        bugReport as never,
        PROJECT_ID,
        INTEGRATION_ID
      )) as unknown as Record<string, unknown>;

      expect(result).toEqual({
        success: false,
        external_id: '',
        error: expect.stringContaining('upstream returned 500'),
      });
      // The worker reads camelCase fields, which this object does not have.
      expect(result.externalId).toBeUndefined();
      expect(result.externalUrl).toBeUndefined();
    });

    it('registry error service resolves with externalId "" and metadata.success false', async () => {
      const service = await buildService(PLUGIN_FACTORY_THROWS);

      const result = await service.createFromBugReport(
        bugReport as never,
        PROJECT_ID,
        INTEGRATION_ID
      );

      expect(result.externalId).toBe('');
      expect(result.externalUrl).toBe('');
      expect(result.metadata).toMatchObject({ success: false });
    });
  });

  describe('integration worker (processIntegrationJob)', () => {
    it('expected: fails the job and writes no external id when the sandboxed plugin throws', async () => {
      const service = await buildService(PLUGIN_THROWS_ON_CREATE);

      const { outcome, bugReportRepo } = await runIntegrationJob(service);

      // Today: resolved with status "created"; updateExternalIntegration(bugId, undefined, undefined).
      expect(bugReportRepo.updateExternalIntegration).not.toHaveBeenCalled();
      expect(outcome.settled).toBe('rejected');
    });

    it('expected: fails the job and writes no external id when the plugin could not be loaded', async () => {
      const service = await buildService(PLUGIN_FACTORY_THROWS);

      const { outcome, bugReportRepo } = await runIntegrationJob(service);

      // Today: resolved with status "created"; updateExternalIntegration(bugId, '', '').
      expect(bugReportRepo.updateExternalIntegration).not.toHaveBeenCalled();
      expect(outcome.settled).toBe('rejected');
    });
  });

  describe('field-name mismatch on success (external_id vs externalId)', () => {
    it('expected: a plugin returning the success shape from plugin-utils/API.md has its external id stored', async () => {
      // API.md "Complete Example" returns { success, external_id, external_url }.
      const service = await buildService(`
        ${METADATA}
        module.exports.factory = function () {
          return {
            async createFromBugReport() {
              return {
                success: true,
                external_id: 'EXT-9',
                external_url: 'https://tracker.example.com/browse/EXT-9',
              };
            },
          };
        };
      `);

      const { outcome, bugReportRepo } = await runIntegrationJob(service);

      expect(outcome.settled).toBe('resolved');
      // Today: updateExternalIntegration(bugId, undefined, undefined), because the
      // worker reads result.externalId / result.externalUrl and nothing maps the names.
      expect(bugReportRepo.updateExternalIntegration).toHaveBeenCalledWith(
        BUG_ID,
        'EXT-9',
        'https://tracker.example.com/browse/EXT-9'
      );
    });
  });

  describe('outbox worker (TicketCreationOutboxProcessor.process)', () => {
    it('expected: marks the entry failed, not completed, when the sandboxed plugin throws', async () => {
      const service = await buildService(PLUGIN_THROWS_ON_CREATE);

      const entry = {
        id: 'outbox-1',
        platform: 'github',
        integration_id: INTEGRATION_ID,
        project_id: PROJECT_ID,
        bug_report_id: BUG_ID,
        rule_id: 'rule-1',
        payload: {},
        retry_count: 0,
        max_retries: 5,
        scheduled_at: new Date(),
      };
      const db = {
        ticketOutbox: {
          markProcessing: vi.fn().mockResolvedValue(entry),
          markCompleted: vi.fn().mockResolvedValue(undefined),
          markFailed: vi.fn().mockResolvedValue({ ...entry, status: 'failed', retry_count: 1 }),
          markSkipped: vi.fn().mockResolvedValue(undefined),
        },
        bugReports: { findById: vi.fn().mockResolvedValue(bugReport) },
      };
      const workerRegistry = {
        get: vi.fn().mockReturnValue(service),
        getSupportedPlatforms: vi.fn().mockReturnValue(['github']),
      };
      const ruleExecutor = { fire: vi.fn().mockResolvedValue([]) };

      const worker = new TicketCreationOutboxProcessor(
        db as never,
        workerRegistry as never,
        undefined,
        ruleExecutor as never
      );

      const outcome = await worker
        .process({
          id: 'job-2',
          data: { outboxEntryId: entry.id },
          attemptsMade: 0,
        } as never)
        .then(
          () => 'resolved' as const,
          () => 'rejected' as const
        );

      // Today: markCompleted('outbox-1', { external_ticket_id: undefined, external_ticket_url: undefined }).
      expect(db.ticketOutbox.markCompleted).not.toHaveBeenCalled();
      expect(db.ticketOutbox.markFailed).toHaveBeenCalledWith(entry.id, expect.any(String));
      expect(outcome).toBe('rejected');
    });
  });
});
