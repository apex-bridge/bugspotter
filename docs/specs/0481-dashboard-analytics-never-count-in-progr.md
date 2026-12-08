# Spec: Dashboard analytics never count in-progress reports (status spelling mismatch)

Linked issue: Refs #481
ADR: n/a

**Files touched:** `packages/backend/src/analytics/analytics-service.ts`, `packages/backend/src/api/schemas/bug-report-schema.ts`, `packages/backend/tests/analytics/analytics-service.test.ts`
**Blocking prerequisites:** none

## Problem

Bug reports are written with status `in-progress` (kebab-case, per `bugStatusEnum` in `packages/backend/src/api/schemas/bug-report-schema.ts:10` and `BugStatus` in `packages/types/src/api-contract.ts:26`), but three analytics queries in `packages/backend/src/analytics/analytics-service.ts` (lines 87, 220, 260) filter on the literal `in_progress` (snake_case). Every report moved to In Progress is counted in the dashboard total but in none of the four status buckets, so the per-status bars never sum to the total and the "In Progress" bucket is always 0. This affects every SaaS and self-hosted deployment, for any report set to In Progress via the API or the admin panel.

The cause is that the queries spell the statuses by hand although one definition already exists: the `BugStatus` constants in `packages/types/src/api-contract.ts:31`. The fix is to take every bug report status on the backend from those constants, so the queries cannot drift from the stored value again.

## Out of scope

- The admin UI's own copies of the status type and its `.replace('-', '_')` workarounds (`apps/admin/src/types/index.ts:304`, `apps/admin/src/utils/bug-report-styles.ts:8` and `:48`, `apps/admin/src/components/bug-reports/bug-report-list.tsx:55`, `apps/admin/src/pages/shared-replay-viewer.tsx:24`). They change how status badges render and need their own tests. Tracked in #483.
- `TICKET_STATUS` in `packages/backend/src/db/types.ts:129` and `CanonicalStatus` in `packages/backend/src/integrations/capabilities.ts:51`. They describe external tickets and dedup rules, not bug reports, and their snake spelling is correct for them.
- Adding a `CHECK` constraint or enum type to the `bug_reports.status` column. The column is `VARCHAR(50)` with no constraint (`packages/backend/src/db/migrations/001_initial_schema.sql:134`). Adding one is a schema migration with its own review and is not required here.
- Making `typecheck:tests` gating in CI. Still non-gating per `CLAUDE.md`.
- Any change to the accepted status values, to `packages/types/src/api-contract.ts`, or to the admin's status control. The write side is already correct.
- The priority literals in the same queries (`'low'`, `'medium'`, `'high'`, `'critical'`). They match the stored values today.

## Constraints

1. The stored value is `in-progress` (kebab-case). The read side changes to match it, never the other way around: changing the write side would need a data migration for every report already stored as `in-progress`.
2. After the change, `analytics-service.ts` contains no hand-typed bug report status. All four statuses in all three queries come from the `BugStatus` constants of `@bugspotter/types`, passed as query parameters. They are not interpolated into the SQL text.
3. No database migration is required or should be added.
4. Output field names in snake_case (`in_progress`, `in_progress_reports`) are the analytics response shape, which the admin dashboard reads. They must not be renamed; only the value each one filters on changes.
5. `bugStatusEnum` keeps its exact values, their order and its `as const` tuple type. Only where the values come from changes, so the three route schemas that use it (`bug-report-schema.ts:39`, `:135`, `:247`) are unaffected.
6. Test fixtures that seed bug reports for the analytics tests use the `BugStatus` constants, so a fixture can no longer agree with a wrong query by accident.

## Acceptance criteria

- [ ] Dashboard metrics count a report with status `in-progress` in the `in_progress` bucket - verified by Test case A.
- [ ] Report trend for an organization whose only report is `in-progress` returns one day with `total` 1 and `in_progress` 1 - verified by Test case B.
- [ ] Per-project stats report a non-zero `in_progress_reports` count when a project has an in-progress report - verified by Test case C.
- [ ] For a mixed set of reports (open, in-progress, resolved, closed), the four status counts returned by dashboard metrics are 1 each and sum to the total - verified by Test case D.
- [ ] `analytics-service.ts` contains no quoted bug report status in its SQL (Constraint 2) - verified by the `grep` in Verification.
- [ ] `bugStatusEnum` is built from the `BugStatus` constants with unchanged values and type (Constraint 5) - verified by `typecheck`.

## Changes

### `packages/backend/src/analytics/analytics-service.ts`

Take the four statuses from `BugStatus` and pass them to each query as parameters.

```ts
// Append after the existing `import type { Pool } from 'pg';` (line 6):
import { BugStatus } from '@bugspotter/types';

// The four bug report statuses, in the order every query below binds them.
const STATUS_PARAMS = [
  BugStatus.OPEN,
  BugStatus.IN_PROGRESS,
  BugStatus.RESOLVED,
  BugStatus.CLOSED,
] as const;
```

`getDashboardMetrics`: the query's only parameter today is `$1` (organization IDs). Bind the statuses as `$2` to `$5`:

```ts
// Lines 86-89 — replace the four status filters with:
//   COUNT(*) FILTER (WHERE status = $2) as open,
//   COUNT(*) FILTER (WHERE status = $3) as in_progress,
//   COUNT(*) FILTER (WHERE status = $4) as resolved,
//   COUNT(*) FILTER (WHERE status = $5) as closed,

// Line 161 — replace the parameter array `[organizationIds]` with:
[organizationIds, ...STATUS_PARAMS];
```

`getReportTrend`: parameters today are `$1` (days) and `$2` (organization IDs). Bind the statuses as `$3` to `$6`:

```ts
// Lines 219-222 — replace the four status filters with:
//   COUNT(*) FILTER (WHERE status = $3) as open,
//   COUNT(*) FILTER (WHERE status = $4) as in_progress,
//   COUNT(*) FILTER (WHERE status = $5) as resolved,
//   COUNT(*) FILTER (WHERE status = $6) as closed

// Line 230 — replace the parameter array `[validDays, organizationIds]` with:
[validDays, organizationIds, ...STATUS_PARAMS];
```

`getProjectStats`: the query's only parameter today is `$1` (organization IDs). Bind the statuses as `$2` to `$5`:

```ts
// Lines 259-262 — replace the four status filters with:
//   COUNT(*) FILTER (WHERE br.status = $2) as open_reports,
//   COUNT(*) FILTER (WHERE br.status = $3) as in_progress_reports,
//   COUNT(*) FILTER (WHERE br.status = $4) as resolved_reports,
//   COUNT(*) FILTER (WHERE br.status = $5) as closed_reports,

// Line 272 — replace the parameter array `[organizationIds]` with:
[organizationIds, ...STATUS_PARAMS];
```

The column aliases (`as open`, `as in_progress`, ...) and everything else in the three queries stay as they are.

### `packages/backend/src/api/schemas/bug-report-schema.ts`

Build the schema's status list from the same constants instead of repeating the strings.

```ts
// Append after the existing `export { BugStatus, BugPriority } from '@bugspotter/types';` (line 8).
// That line only re-exports; it does not bring `BugStatus` into scope in this file.
import { BugStatus } from '@bugspotter/types';

// Line 10 — replace:
//   export const bugStatusEnum = ['open', 'in-progress', 'resolved', 'closed'] as const;
// with:
export const bugStatusEnum = [
  BugStatus.OPEN,
  BugStatus.IN_PROGRESS,
  BugStatus.RESOLVED,
  BugStatus.CLOSED,
] as const;
```

## Tests

### `packages/backend/tests/analytics/analytics-service.test.ts`

**Mock/fixture updates required:**

The seed at line 128 inserts a report with `status: 'in_progress'` directly through the repository, matching the wrong query literal and not the real stored value. Correct it first: once the queries are fixed, the existing assertions that expect this report in the `in_progress` bucket (lines 174 and 221) only hold if the seed uses the real value.

```ts
// Append after the existing `import { createTestUser, generateUniqueId } from '../utils/test-utils.js';` (line 11).
// The file has no BugStatus import today.
import { BugStatus } from '@bugspotter/types';

// Line 128 - replace:
//   status: 'in_progress',
// with:
//   status: BugStatus.IN_PROGRESS,

// Append after `let projectNoOrgId: string;` (line 24):
// Rows created by individual test cases, removed in afterAll with the rest.
const extraOrgIds: string[] = [];
const extraProjectIds: string[] = [];

// afterAll (lines 142-158) - include those rows in the existing deletes:
//   lines 147 and 150 - replace `[projectOrg1Id, projectOrg2Id, projectNoOrgId],` with:
//     [projectOrg1Id, projectOrg2Id, projectNoOrgId, ...extraProjectIds],
//   line 153 - replace `[org1Id, org2Id],` with:
//     [org1Id, org2Id, ...extraOrgIds],
//   line 155 - replace `[[org1Id, org2Id]]` with:
//     [[org1Id, org2Id, ...extraOrgIds]]
```

**Important:** The test file's `AnalyticsService` instance is named `analytics` (declared as `let analytics: AnalyticsService;` and assigned in `beforeAll`) — not `analyticsService`. `getDashboardMetrics` and `getProjectStats` both take `organizationIds: string[] | null` (an array or `null`), and `getReportTrend` takes `(organizationIds: string[] | null, days: number)`. `getProjectStats` returns `ProjectStats[]` scoped by organization, not a single project's stats, and there is no `seedBugReport` helper in this codebase — reports are seeded via `db.bugReports.create(...)`, matching the existing `beforeAll`. To avoid corrupting the exact-count assertions already made against `org1Id`/`org2Id` elsewhere in this file (e.g. `in_progress).toBe(0)` for org1), each new test case below creates its own dedicated organization and project, and records both in `extraOrgIds` / `extraProjectIds` so `afterAll` removes them.

**Test case A — dashboard metrics counts in-progress reports (AC #1):**

Append as the last test inside `describe('getDashboardMetrics', ...)`, after the test that ends at line 237.

```ts
it('counts in-progress reports in dashboard metrics', async () => {
  const ts = generateUniqueId();
  const org = await db.organizations.create({
    name: `Analytics InProgress Org ${ts}`,
    subdomain: `analytics-inprog-${ts}`,
  });
  extraOrgIds.push(org.id);
  const project = await db.projects.create({
    name: `Proj InProgress ${ts}`,
    organization_id: org.id,
  });
  extraProjectIds.push(project.id);
  await db.bugReports.create({
    project_id: project.id,
    title: `In Progress Bug ${ts}`,
    status: BugStatus.IN_PROGRESS,
    organization_id: org.id,
  });

  const metrics = await analytics.getDashboardMetrics([org.id]);

  expect(metrics.bug_reports.by_status.in_progress).toBe(1);
});
```

**Test case B — report trend counts in-progress per day (AC #2):**

Append as the last test inside `describe('getReportTrend', ...)`, after the test that ends at line 282.

```ts
it('includes in-progress reports in the daily trend', async () => {
  const ts = generateUniqueId();
  const org = await db.organizations.create({
    name: `Analytics Trend Org ${ts}`,
    subdomain: `analytics-trend-${ts}`,
  });
  extraOrgIds.push(org.id);
  const project = await db.projects.create({
    name: `Proj Trend ${ts}`,
    organization_id: org.id,
  });
  extraProjectIds.push(project.id);
  await db.bugReports.create({
    project_id: project.id,
    title: `Trend In Progress Bug ${ts}`,
    status: BugStatus.IN_PROGRESS,
    organization_id: org.id,
  });

  const trend = await analytics.getReportTrend([org.id], 30);

  // The organization is new and holds exactly one report, so the trend has
  // exactly one day. Asserting on that row avoids comparing dates: pg returns
  // `date` as a JS Date, and the database's calendar day need not match the
  // test process's.
  expect(trend.trend).toHaveLength(1);
  expect(trend.trend[0].total).toBe(1);
  expect(trend.trend[0].in_progress).toBe(1);
});
```

**Test case C — per-project stats counts in-progress reports (AC #3):**

Append as the last test inside `describe('getProjectStats', ...)`, after the test that ends at line 336.

```ts
it('counts in-progress reports per project', async () => {
  const ts = generateUniqueId();
  const org = await db.organizations.create({
    name: `Analytics Project Org ${ts}`,
    subdomain: `analytics-proj-${ts}`,
  });
  extraOrgIds.push(org.id);
  const project = await db.projects.create({
    name: `Proj Stats ${ts}`,
    organization_id: org.id,
  });
  extraProjectIds.push(project.id);
  await db.bugReports.create({
    project_id: project.id,
    title: `Project In Progress Bug ${ts}`,
    status: BugStatus.IN_PROGRESS,
    organization_id: org.id,
  });

  const stats = await analytics.getProjectStats([org.id]);
  const projectStats = stats.find((s) => s.id === project.id);

  expect(projectStats?.in_progress_reports).toBe(1);
});
```

**Test case D — status counts sum to total (AC #4):**

Append inside `describe('getDashboardMetrics', ...)`, directly after Test case A.

```ts
it('sums the four status counts to the dashboard total', async () => {
  const ts = generateUniqueId();
  const org = await db.organizations.create({
    name: `Analytics Sum Org ${ts}`,
    subdomain: `analytics-sum-${ts}`,
  });
  extraOrgIds.push(org.id);
  const project = await db.projects.create({
    name: `Proj Sum ${ts}`,
    organization_id: org.id,
  });
  extraProjectIds.push(project.id);
  await db.bugReports.create({
    project_id: project.id,
    title: `Open ${ts}`,
    status: BugStatus.OPEN,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `InProgress ${ts}`,
    status: BugStatus.IN_PROGRESS,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `Resolved ${ts}`,
    status: BugStatus.RESOLVED,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `Closed ${ts}`,
    status: BugStatus.CLOSED,
    organization_id: org.id,
  });

  const metrics = await analytics.getDashboardMetrics([org.id]);
  const { open, in_progress, resolved, closed, total } = metrics.bug_reports.by_status;

  expect({ open, in_progress, resolved, closed }).toEqual({
    open: 1,
    in_progress: 1,
    resolved: 1,
    closed: 1,
  });
  expect(open + in_progress + resolved + closed).toBe(total);
});
```

## Verification

```bash
pnpm --filter @bugspotter/backend typecheck
pnpm --filter @bugspotter/backend test:unit
# The analytics tests are not in the unit config. Run them directly (needs Docker for testcontainers):
pnpm --filter @bugspotter/backend exec vitest run tests/analytics/analytics-service.test.ts
# No quoted bug report status may remain in the analytics SQL (prints nothing and exits 0 when clean):
! grep -nE "status = '" packages/backend/src/analytics/analytics-service.ts
```

Rollback: n/a - no schema or data migration. Reverting the commit restores the previous (broken) counts with no cleanup needed.
