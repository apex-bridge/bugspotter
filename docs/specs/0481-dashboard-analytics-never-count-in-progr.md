# Spec: Dashboard analytics never count in-progress reports (status spelling mismatch)

Linked issue: Refs #481
ADR: n/a

**Files touched:** `packages/backend/src/analytics/analytics-service.ts`, `packages/backend/tests/analytics/analytics-service.test.ts`
**Blocking prerequisites:** none

## Problem

Bug reports are written with status `in-progress` (kebab-case, per `bugStatusEnum` in `packages/backend/src/api/schemas/bug-report-schema.ts:10` and `BugStatus` in `packages/types/src/api-contract.ts:26`), but three analytics queries in `packages/backend/src/analytics/analytics-service.ts` (lines 87, 220, 260) filter on the literal `in_progress` (snake_case). Every report moved to In Progress is counted in the dashboard total but in none of the four status buckets, so the per-status bars never sum to the total and the "In Progress" bucket is always 0. This affects every SaaS and self-hosted deployment, for any report set to In Progress via the API or the admin panel.

## Out of scope

- Reconciling the other snake-spelled status definitions flagged in the issue's "Related" section: `TICKET_STATUS` in `packages/backend/src/db/types.ts:129`, `CanonicalStatus` in `packages/backend/src/integrations/capabilities.ts:51`, and the second `BugStatus` type plus `.replace('-', '_')` workarounds in `apps/admin/src/utils/bug-report-styles.ts` and `apps/admin/src/components/bug-reports/bug-report-list.tsx:55`. These are pre-existing drift risks, not the cause of this bug, and changing them risks unrelated regressions. (The `bug-report-list.tsx:55` reference was not independently verified — that file was not available to check.)
- Adding a `CHECK` constraint or enum type to the `bug_reports.status` column. The column is `VARCHAR(50)` with no constraint (per issue report; ASSUMED, not verified — not independently confirmed from the migrations directory listing). Adding one is a schema migration with its own review and is not required to fix the read-side literal mismatch.
- Making `packages/backend/tests/typecheck:tests` gating in CI. Still non-gating per `CLAUDE.md`; out of scope here.
- Any change to the write path (`bug-report-schema.ts`, `api-contract.ts`, `bug-report-status-controls.tsx`). The write side is already correct; only the read-side SQL literals are wrong.

## Constraints

1. The stored value is `in-progress` (kebab-case); the fix must change the three SQL literals in `analytics-service.ts` from `in_progress` to `in-progress`, not the other way around — changing the write side would require a data migration for any report already persisted as `in-progress`.
2. No database migration is required or should be added; this is a pure application-layer literal fix.
3. Output field names already in snake_case (e.g. `in_progress_reports` in the per-project stats shape) are API response shape, not SQL filter values — they must not be renamed, only the `WHERE`/`CASE` literal they filter on changes.
4. Test fixtures that seed bug reports for analytics tests must use the real `BugStatus` value (`in-progress`), ideally typed against `BugStatus` from `packages/types/src/api-contract.ts`, so a future re-introduction of the mismatch is caught even though `typecheck:tests` is non-gating.

## Acceptance criteria

- [ ] Dashboard metrics (`analytics-service.ts:87`) count a report with status `in-progress` in the `in_progress` bucket — verified by Test case A.
- [ ] Report trend (`analytics-service.ts:220`) counts `in-progress` reports on the correct day — verified by Test case B.
- [ ] Per-project stats (`analytics-service.ts:260`) report a non-zero `in_progress_reports` count when a project has an in-progress report — verified by Test case C.
- [ ] For a mixed set of reports (open, in-progress, resolved, closed), the sum of the four status counts returned by dashboard metrics equals the total report count — verified by Test case D.

## Changes

### `packages/backend/src/analytics/analytics-service.ts`

Fix the three read-side status literals to match the stored kebab-case value.

```ts
// Line 87 — replace:
//   status = 'in_progress'
// with:
//   status = 'in-progress'

// Line 220 — replace:
//   status = 'in_progress'
// with:
//   status = 'in-progress'

// Line 260 — replace:
//   status = 'in_progress'
// with:
//   status = 'in-progress'
```

## Tests

### `packages/backend/tests/analytics/analytics-service.test.ts`

**Mock/fixture updates required:**

The seed at line 128 inserts a report with `status: 'in_progress'` directly through the repository, matching the (wrong) query literal rather than the real stored value. This must be corrected before any new assertions are meaningful, or the existing test will start failing for the right reason and mask the fix.

```ts
// Line 128 — replace:
//   status: 'in_progress'
// with:
//   status: 'in-progress' satisfies BugStatus
// (import BugStatus from '@bugspotter/types' at top of file if not already imported —
//  ASSUMED, not verified: confirm the existing import source for BugStatus in this test file
//  before adding a duplicate import)
```

**Important:** The test file's `AnalyticsService` instance is named `analytics` (declared as `let analytics: AnalyticsService;` and assigned in `beforeAll`) — not `analyticsService`. `getDashboardMetrics` and `getProjectStats` both take `organizationIds: string[] | null` (an array or `null`), and `getReportTrend` takes `(organizationIds: string[] | null, days: number)`. `getProjectStats` returns `ProjectStats[]` scoped by organization, not a single project's stats, and there is no `seedBugReport` helper in this codebase — reports are seeded via `db.bugReports.create(...)`, matching the existing `beforeAll`. To avoid corrupting the exact-count assertions already made against `org1Id`/`org2Id` elsewhere in this file (e.g. `in_progress).toBe(0)` for org1), each new test case below creates its own dedicated organization and project.

**Test case A — dashboard metrics counts in-progress reports (AC #1):**

```ts
it('counts in-progress reports in dashboard metrics', async () => {
  const ts = generateUniqueId();
  const org = await db.organizations.create({
    name: `Analytics InProgress Org ${ts}`,
    subdomain: `analytics-inprog-${ts}`,
  });
  const project = await db.projects.create({
    name: `Proj InProgress ${ts}`,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `In Progress Bug ${ts}`,
    status: 'in-progress' satisfies BugStatus,
    organization_id: org.id,
  });

  const metrics = await analytics.getDashboardMetrics([org.id]);

  expect(metrics.bug_reports.by_status.in_progress).toBe(1);
});
```

**Test case B — report trend counts in-progress per day (AC #2):**

```ts
it('includes in-progress reports in the daily trend', async () => {
  const ts = generateUniqueId();
  const org = await db.organizations.create({
    name: `Analytics Trend Org ${ts}`,
    subdomain: `analytics-trend-${ts}`,
  });
  const project = await db.projects.create({
    name: `Proj Trend ${ts}`,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `Trend In Progress Bug ${ts}`,
    status: 'in-progress' satisfies BugStatus,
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

```ts
it('counts in-progress reports per project', async () => {
  const ts = generateUniqueId();
  const org = await db.organizations.create({
    name: `Analytics Project Org ${ts}`,
    subdomain: `analytics-proj-${ts}`,
  });
  const project = await db.projects.create({
    name: `Proj Stats ${ts}`,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `Project In Progress Bug ${ts}`,
    status: 'in-progress' satisfies BugStatus,
    organization_id: org.id,
  });

  const stats = await analytics.getProjectStats([org.id]);
  const projectStats = stats.find((s) => s.id === project.id);

  expect(projectStats?.in_progress_reports).toBe(1);
});
```

**Test case D — status counts sum to total (AC #4):**

```ts
it('sums the four status counts to the dashboard total', async () => {
  const ts = generateUniqueId();
  const org = await db.organizations.create({
    name: `Analytics Sum Org ${ts}`,
    subdomain: `analytics-sum-${ts}`,
  });
  const project = await db.projects.create({
    name: `Proj Sum ${ts}`,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `Open ${ts}`,
    status: 'open' satisfies BugStatus,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `InProgress ${ts}`,
    status: 'in-progress' satisfies BugStatus,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `Resolved ${ts}`,
    status: 'resolved' satisfies BugStatus,
    organization_id: org.id,
  });
  await db.bugReports.create({
    project_id: project.id,
    title: `Closed ${ts}`,
    status: 'closed' satisfies BugStatus,
    organization_id: org.id,
  });

  const metrics = await analytics.getDashboardMetrics([org.id]);
  const { open, in_progress, resolved, closed, total } = metrics.bug_reports.by_status;

  expect(open + in_progress + resolved + closed).toBe(total);
});
```

## Verification

```bash
pnpm --filter @bugspotter/backend typecheck
pnpm --filter @bugspotter/backend test:unit
# The analytics tests are not in the unit config. Run them directly (needs Docker for testcontainers):
pnpm --filter @bugspotter/backend exec vitest run tests/analytics/analytics-service.test.ts
```

Rollback: n/a — the change is a corrective string-literal fix with no schema or data migration; reverting the commit restores prior (broken) behavior with no cleanup needed.
