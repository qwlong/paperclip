import { renderPaperclipWakePrompt } from "@paperclipai/adapter-utils/server-utils";
import { randomUUID } from "node:crypto";
import { and, eq, inArray, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from "vitest";
import {
  costEvents,
  activityLog,
  agents,
  agentRuntimeState,
  agentWakeupRequests,
  companySkills,
  companies,
  authUsers,
  companyMemberships,
  createDb,
  documentRevisions,
  documents,
  environmentLeases,
  environments,
  executionWorkspaces,
  heartbeatRunEvents,
  heartbeatRuns,
  issueComments,
  issueDocuments,
  issueRelations,
  issueRecoveryActions,
  issueTreeHolds,
  issues,
  workspaceOperations,
} from "@paperclipai/db";
import {
  getEmbeddedPostgresTestSupport,
  startEmbeddedPostgresTestDatabase,
} from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.ts";
import { runningProcesses } from "../adapters/index.ts";
import type { AdapterExecutionContext } from "../adapters/types.ts";

const mockAdapterExecute = vi.hoisted(() =>
  vi.fn(async (_ctx: AdapterExecutionContext) => ({
    exitCode: 0,
    signal: null,
    timedOut: false,
    errorMessage: null,
    summary: "Dependency-aware heartbeat test run.",
    provider: "test",
    model: "test-model",
  })),
);

vi.mock("../adapters/index.ts", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.ts")>("../adapters/index.ts");
  return {
    ...actual,
    getServerAdapter: vi.fn(() => ({
      supportsLocalAgentJwt: false,
      execute: mockAdapterExecute,
    })),
  };
});

const embeddedPostgresSupport = await getEmbeddedPostgresTestSupport();
const describeEmbeddedPostgres = embeddedPostgresSupport.supported ? describe : describe.skip;

if (!embeddedPostgresSupport.supported) {
  console.warn(
    `Skipping embedded Postgres heartbeat dependency scheduling tests on this host: ${embeddedPostgresSupport.reason ?? "unsupported environment"}`,
  );
}

async function ensureIssueRelationsTable(db: ReturnType<typeof createDb>) {
  await db.execute(sql.raw(`
    CREATE TABLE IF NOT EXISTS "issue_relations" (
      "id" uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      "company_id" uuid NOT NULL,
      "issue_id" uuid NOT NULL,
      "related_issue_id" uuid NOT NULL,
      "type" text NOT NULL,
      "created_by_agent_id" uuid,
      "created_by_user_id" text,
      "created_at" timestamptz NOT NULL DEFAULT now(),
      "updated_at" timestamptz NOT NULL DEFAULT now()
    );
  `));
}

async function waitForCondition(fn: () => Promise<boolean>, timeoutMs = 3_000) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await fn()) return true;
    await new Promise((resolve) => setTimeout(resolve, 50));
  }
  return fn();
}

describeEmbeddedPostgres("heartbeat dependency-aware queued run selection", () => {
  let db!: ReturnType<typeof createDb>;
  let heartbeat!: ReturnType<typeof heartbeatService>;
  let tempDb: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>> | null = null;

  beforeAll(async () => {
    tempDb = await startEmbeddedPostgresTestDatabase("paperclip-heartbeat-dependency-scheduling-");
    db = createDb(tempDb.connectionString);
    await db.insert(authUsers).values({ id: "responsible-user", name: "Fixture owner", email: "owner@example.test", createdAt: new Date(), updatedAt: new Date() });
    heartbeat = heartbeatService(db);
    await ensureIssueRelationsTable(db);
  }, 20_000);

  afterEach(async () => {
    let idlePolls = 0;
    for (let attempt = 0; attempt < 100; attempt += 1) {
      const runs = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns);
      const hasActiveRun = runs.some((run) => run.status === "queued" || run.status === "running");
      if (!hasActiveRun) {
        idlePolls += 1;
        if (idlePolls >= 3) break;
      } else {
        idlePolls = 0;
      }
      await new Promise((resolve) => setTimeout(resolve, 50));
    }
    const runIds = await db
      .select({ id: heartbeatRuns.id })
      .from(heartbeatRuns)
      .then((runs) => runs.map((run) => run.id));
    await Promise.all(runIds.map((runId) => heartbeat.waitForRunExecutionDrain(runId)));
    mockAdapterExecute.mockReset();
    mockAdapterExecute.mockImplementation(async () => ({
      exitCode: 0,
      signal: null,
      timedOut: false,
      errorMessage: null,
      summary: "Dependency-aware heartbeat test run.",
      provider: "test",
      model: "test-model",
    }));
    runningProcesses.clear();
    await db.delete(environmentLeases);
    await db.delete(activityLog);
    await db.delete(companySkills);
    await db.delete(issueComments);
    await db.delete(issueDocuments);
    await db.delete(documentRevisions);
    await db.delete(documents);
    await db.delete(issueRelations);
    await db.delete(issueTreeHolds);
    await db.delete(issues);
    await db.delete(heartbeatRunEvents);
    await db.delete(activityLog);
    await db.delete(costEvents);
    await db.delete(heartbeatRuns);
    await db.delete(agentWakeupRequests);
    await db.delete(agentRuntimeState);
    await db.delete(agents);
    await db.delete(companySkills);
    await db.delete(environments);
    await db.delete(workspaceOperations);
    await db.delete(executionWorkspaces);
    await db.delete(environmentLeases);
    for (let attempt = 0; attempt < 5; attempt += 1) {
      try {
        await db.transaction(async (tx) => {
          await tx.delete(companySkills);
          await tx.delete(companyMemberships);
          await tx.delete(companies);
        });
        break;
      } catch (error) {
        if (attempt === 4) throw error;
        await new Promise((resolve) => setTimeout(resolve, 50));
      }
    }
  });

  afterAll(async () => {
    await tempDb?.cleanup();
  });

  it("delivers a revised native child completion after the running parent blocks", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const childId = randomUUID();
    const decisionId = randomUUID();
    let finishParent!: () => void;
    const parentFinished = new Promise<void>((resolve) => { finishParent = resolve; });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await parentFinished;
      await db.update(issues).set({ status: "blocked" }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Waiting for the child revision.", provider: "test", model: "test-model" };
    });
    mockAdapterExecute.mockImplementationOnce(async () => {
      const [run] = await db.select().from(heartbeatRuns).where(and(
        eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.status, "running"),
      ));
      await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId,
        authorType: "agent", createdByRunId: run!.id, body: "Reviewed and delivered the revised ZIP." });
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, issueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null,
        summary: "Reviewed and delivered the revised ZIP.", provider: "test", model: "test-model" };
    });
    await db.insert(companies).values({ id: companyId, name: "Native handoff",
      issuePrefix: `N${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false, defaultResponsibleUserId: "responsible-user" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Parent", role: "engineer",
      status: "active", adapterType: "codex_local", adapterConfig: {}, permissions: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } } });
    await db.insert(issues).values([
      { id: issueId, companyId, title: "Deliver the revised ZIP", status: "todo",
        assigneeAgentId: agentId, responsibleUserId: "responsible-user" },
      { id: childId, companyId, parentId: issueId, title: "Revise the ZIP", status: "done",
        responsibleUserId: "responsible-user" },
    ]);
    try {
      const parentRun = await heartbeat.wakeup(agentId, { source: "assignment", triggerDetail: "system",
        reason: "issue_assigned", payload: { issueId }, contextSnapshot: { issueId, wakeReason: "issue_assigned" } });
      expect(parentRun).not.toBeNull();
      await db.insert(issueComments).values({ companyId, issueId, authorAgentId: agentId,
        authorType: "agent", createdByRunId: parentRun!.id, body: "Waiting for the child revision." });
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 30_000)).toBe(true);
      const [intent] = await db.insert(agentWakeupRequests).values({ companyId, agentId,
        source: "automation", triggerDetail: "system", reason: "issue_children_completed",
        requestedByActorType: "system", requestedByActorId: "native-status-committer",
        idempotencyKey: `issue_children_completed:${issueId}:${childId}:${decisionId}`,
        payload: { issueId, taskId: issueId, _paperclipWakeContext: {
          issueId, taskId: issueId, source: "native_status_decision",
          nativeChildCompletionDecisionId: decisionId, completedChildIssueId: childId,
          childIssueIds: [childId], childIssueSummaries: [{ id: childId, summary: "Revised ZIP: 11 tests." }],
        } },
      }).returning();
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      const deferred = await db.select().from(agentWakeupRequests).where(and(
        eq(agentWakeupRequests.companyId, companyId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
      ));
      expect(deferred).toHaveLength(1);
      expect(deferred[0]!.runId).toBeNull();
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);
      finishParent();
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 2, 10_000)).toBe(true);
      await heartbeat.drainActiveRunExecutions();
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
      expect(runs.map((run) => ({ id: run.id, status: run.status, context: run.contextSnapshot, error: run.error }))).toHaveLength(2);
      const continuation = runs.find((run) => run.id !== parentRun!.id)!;
      expect(continuation.contextSnapshot).toMatchObject({
        wakeReason: "issue_children_completed", nativeChildCompletionDecisionId: decisionId,
        nativeStatusWakeIntentId: intent!.id, completedChildIssueId: childId,
        childIssueSummaries: [{ id: childId, summary: "Revised ZIP: 11 tests." }],
      });
      expect(continuation.status).toBe("succeeded");
      const first = runs.find((run) => run.id === parentRun!.id)!;
      expect(continuation.startedAt!.getTime()).toBeGreaterThanOrEqual(first.finishedAt!.getTime());
      await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
      expect(await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId))).toHaveLength(2);
    } finally {
      finishParent();
    }
  }, 45_000);

  it("dispatches and coalesces durable native status wake intents into one heartbeat run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `N${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "NativeWakeRunner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Resume after native child completion",
      status: "blocked",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
    });
    const nativeWakePayload = {
      issueId,
      taskId: issueId,
      _paperclipWakeContext: {
        issueId,
        taskId: issueId,
        source: "native_status_decision",
      },
    };
    const intents = await db.insert(agentWakeupRequests).values([
      {
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_children_completed",
        payload: nativeWakePayload,
        requestedByActorType: "system",
        requestedByActorId: "native-status-committer",
        idempotencyKey: `native-parent:${issueId}`,
      },
      {
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "issue_blockers_resolved",
        payload: nativeWakePayload,
        requestedByActorType: "system",
        requestedByActorId: "native-status-committer",
        idempotencyKey: `native-dependency:${issueId}`,
      },
    ]).returning({ id: agentWakeupRequests.id });

    const result = await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    expect(result).toMatchObject({ scanned: 2, dispatched: 1, recovered: 1 });

    await heartbeat.drainActiveRunExecutions();
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    const dispatchedRequests = await db.select().from(agentWakeupRequests).where(
      sql`${agentWakeupRequests.requestedByActorId} like 'native-status-wake-dispatch:%'`,
    );
    expect(dispatchedRequests).toHaveLength(1);
    const dispatchedRun = runs.find((run) => run.id === dispatchedRequests[0]!.runId);
    expect(dispatchedRun).toMatchObject({
      status: "succeeded",
      agentId,
      contextSnapshot: {
        source: "native_status_decision",
        statusDecisionSource: "native_status_decision",
      },
    });

    const persistedIntents = await db.select({
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      runId: agentWakeupRequests.runId,
    }).from(agentWakeupRequests).where(inArray(agentWakeupRequests.id, intents.map((intent) => intent.id)));
    expect(persistedIntents).toHaveLength(2);
    expect(persistedIntents).toEqual(expect.arrayContaining([
      expect.objectContaining({ status: "coalesced", runId: dispatchedRun!.id }),
      expect.objectContaining({ status: "coalesced", runId: dispatchedRun!.id }),
    ]));
    expect(dispatchedRequests[0]).toMatchObject({ runId: dispatchedRun!.id });
  });

  it.each(["onboarding", "ordinary", "cancelled"])("dispatches only a verified completed onboarding report: %s", async kind => {
    const companyId = randomUUID(), agentId = randomUUID(), issueId = randomUUID(), childId = randomUUID();
    await db.insert(companies).values({ id: companyId, name: "Completion", issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}` });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({ id: agentId, companyId, name: "Lead", role: "engineer", status: "active", adapterType: "codex_local",
      adapterConfig: {}, runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {} });
    await db.insert(issues).values({ id: issueId, companyId, title: "Parent", status: kind === "cancelled" ? "cancelled" : "done",
      originKind: kind === "ordinary" ? "manual" : "onboarding_first_task", assigneeAgentId: agentId, responsibleUserId: "responsible-user" });
    await db.insert(issues).values({ id: childId, companyId, title: "Saved result", parentId: issueId, status: "done", assigneeAgentId: agentId });
    await db.insert(agentWakeupRequests).values({ companyId, agentId, source: "automation", triggerDetail: "system", reason: "issue_children_completed",
      requestedByActorType: "system", requestedByActorId: "native-status-committer", idempotencyKey: `onboarding-completed:${issueId}`,
      payload: { issueId, _paperclipWakeContext: { issueId, completedChildIssueId: childId, onboardingCompletion: true } } });
    const result = await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    expect(result.dispatched).toBe(kind === "onboarding" ? 1 : 0);
    await heartbeat.drainActiveRunExecutions();
    const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.companyId, companyId));
    expect(runs).toHaveLength(kind === "onboarding" ? 1 : 0);
    if (kind === "onboarding") {
      expect({ status: runs[0].status, errorCode: runs[0].errorCode, error: runs[0].error })
        .toEqual({ status: "succeeded", errorCode: null, error: null });
      expect(runs[0].contextSnapshot).toMatchObject({
        onboardingCompletion: true, chatCompletionUpdates: [expect.objectContaining({ id: childId, status: "done" })],
      });
      expect(mockAdapterExecute).toHaveBeenCalledOnce();
    }
    expect((await db.select().from(issues).where(eq(issues.id, issueId)))[0].status).toBe(kind === "cancelled" ? "cancelled" : "done");
  });

  it("coalesces the native intent when dispatch admission defers behind an active issue run", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const issueId = randomUUID();
    const activeRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "NativeWakeRunner",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "automation",
      triggerDetail: "system",
      contextSnapshot: { issueId },
    });
    await db.insert(issues).values({
      id: issueId,
      companyId,
      title: "Native wake behind active run",
      status: "in_progress",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
      executionRunId: activeRunId,
      executionLockedAt: new Date(),
    });
    await db.insert(issueRecoveryActions).values({
      companyId,
      sourceIssueId: issueId,
      kind: "active_run_watchdog",
      status: "active",
      ownerType: "board",
      cause: "legacy_execution_requires_reconciliation",
      fingerprint: activeRunId,
      evidence: { runId: activeRunId },
      nextAction: "Wait for the active execution to stop.",
    });
    const [intent] = await db.insert(agentWakeupRequests).values({
      companyId,
      agentId,
      source: "automation",
      triggerDetail: "system",
      reason: "issue_children_completed",
      payload: { issueId, taskId: issueId, _paperclipWakeContext: { issueId, taskId: issueId } },
      requestedByActorType: "system",
      requestedByActorId: "native-status-committer",
      idempotencyKey: `native-race:${issueId}`,
    }).returning();

    const result = await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    expect(result).toMatchObject({ scanned: 1, dispatched: 0, deferred: 1 });

    const rows = await db.select({
      id: agentWakeupRequests.id,
      status: agentWakeupRequests.status,
      runId: agentWakeupRequests.runId,
      requestedByActorId: agentWakeupRequests.requestedByActorId,
    }).from(agentWakeupRequests).where(eq(agentWakeupRequests.companyId, companyId));
    expect(rows.find((row) => row.id === intent!.id)).toMatchObject({
      status: "coalesced",
      runId: null,
    });
    expect(rows.filter((row) => row.status === "deferred_issue_execution")).toHaveLength(1);
    expect(rows.filter((row) => row.requestedByActorId?.startsWith("native-status-wake-dispatch:"))).toHaveLength(1);

    // Simulate the process crash window after the dispatch receipt was written
    // but before the committer intent was reconciled.
    await db.update(agentWakeupRequests).set({ status: "queued", updatedAt: new Date() })
      .where(eq(agentWakeupRequests.id, intent!.id));
    const recovered = await heartbeat.dispatchPendingNativeStatusWakeups({ companyId });
    expect(recovered).toMatchObject({ scanned: 1, recovered: 1 });
    const recoveredIntent = await db.select({ status: agentWakeupRequests.status })
      .from(agentWakeupRequests).where(eq(agentWakeupRequests.id, intent!.id))
      .then((result) => result[0]);
    expect(recoveredIntent).toMatchObject({ status: "coalesced" });
  });

  it("keeps blocked descendants idle until their blockers resolve", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const blockerId = randomUUID();
    const blockedIssueId = randomUUID();
    const readyIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        title: "Mission 0",
        status: "todo",
        priority: "high",
        responsibleUserId: "responsible-user",
      },
      {
        id: blockedIssueId,
        companyId,
        title: "Mission 2",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      {
        id: readyIssueId,
        companyId,
        title: "Mission 1",
        status: "todo",
        priority: "critical",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });

    const blockedWake = await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: blockedIssueId },
      contextSnapshot: { issueId: blockedIssueId, wakeReason: "issue_assigned" },
    });
    expect(blockedWake).toBeNull();

    const blockedWakeRequest = await waitForCondition(async () => {
      const wakeup = await db
        .select({
          status: agentWakeupRequests.status,
          reason: agentWakeupRequests.reason,
        })
        .from(agentWakeupRequests)
        .where(
          and(
            eq(agentWakeupRequests.agentId, agentId),
            sql`${agentWakeupRequests.payload} ->> 'issueId' = ${blockedIssueId}`,
          ),
        )
        .orderBy(agentWakeupRequests.requestedAt)
        .then((rows) => rows[0] ?? null);
      return Boolean(
        wakeup &&
        wakeup.status === "skipped" &&
        wakeup.reason === "issue_dependencies_blocked",
      );
    });
    expect(blockedWakeRequest).toBe(true);

    const blockedRunsBeforeResolution = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(heartbeatRuns)
      .where(sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${blockedIssueId}`)
      .then((rows) => rows[0]?.count ?? 0);
    expect(blockedRunsBeforeResolution).toBe(0);

    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId, companyId, issueId: blockedIssueId,
      authorType: "user", authorUserId: "responsible-user",
      body: "Explain the current dependency without starting blocked work.",
    });
    const interactionWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: blockedIssueId, commentId },
      contextSnapshot: {
        issueId: blockedIssueId,
        wakeReason: "issue_commented",
      },
    });
    expect(interactionWake).not.toBeNull();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, interactionWake!.id))
        .then((rows) => rows[0] ?? null);
      return run?.status === "succeeded";
    });

    const interactionRun = await db
      .select({
        status: heartbeatRuns.status,
        contextSnapshot: heartbeatRuns.contextSnapshot,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, interactionWake!.id))
      .then((rows) => rows[0] ?? null);

    expect(interactionRun?.status).toBe("succeeded");
    expect(interactionRun?.contextSnapshot).toMatchObject({
      dependencyBlockedInteraction: true,
      unresolvedBlockerIssueIds: [blockerId],
    });

    let finishReadyRun!: () => void;
    const readyRunCanFinish = new Promise<void>((resolve) => {
      finishReadyRun = resolve;
    });
    mockAdapterExecute.mockImplementationOnce(async () => {
      await readyRunCanFinish;
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "Ready dependency scheduling run complete.",
        provider: "test",
        model: "test-model",
      };
    });

    const readyWake = await heartbeat.wakeup(agentId, {
      source: "assignment",
      triggerDetail: "system",
      reason: "issue_assigned",
      payload: { issueId: readyIssueId },
      contextSnapshot: { issueId: readyIssueId, wakeReason: "issue_assigned" },
    });
    expect(readyWake).not.toBeNull();
    await db.insert(issueComments).values({
      companyId,
      issueId: readyIssueId,
      authorAgentId: agentId,
      authorType: "agent",
      createdByRunId: readyWake!.id,
      body: "Ready dependency scheduling run complete.",
    });
    finishReadyRun();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, readyWake!.id))
        .then((rows) => rows[0] ?? null);
      return run?.status === "succeeded";
    });

    const readyRun = await db
      .select()
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, readyWake!.id))
      .then((rows) => rows[0] ?? null);

    expect(readyRun?.status).toBe("succeeded");

    await db
      .update(issues)
      .set({ status: "done", updatedAt: new Date() })
      .where(eq(issues.id, blockerId));

    const promotedWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: { issueId: blockedIssueId, resolvedBlockerIssueId: blockerId },
      contextSnapshot: {
        issueId: blockedIssueId,
        wakeReason: "issue_blockers_resolved",
        resolvedBlockerIssueId: blockerId,
      },
    });
    expect(promotedWake).not.toBeNull();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, promotedWake!.id))
        .then((rows) => rows[0] ?? null);
      return run?.status === "succeeded";
    });

    const promotedBlockedRun = await db
      .select({
        id: heartbeatRuns.id,
        status: heartbeatRuns.status,
      })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, promotedWake!.id))
      .then((rows) => rows[0] ?? null);
    const blockedWakeRequestCount = await db
      .select({ count: sql<number>`count(*)::int` })
      .from(agentWakeupRequests)
      .where(
        and(
          eq(agentWakeupRequests.agentId, agentId),
          sql`${agentWakeupRequests.payload} ->> 'issueId' = ${blockedIssueId}`,
        ),
      )
      .then((rows) => rows[0]?.count ?? 0);

    expect(promotedBlockedRun?.status).toBe("succeeded");
    expect(blockedWakeRequestCount).toBeGreaterThanOrEqual(2);

    const noActiveRuns = await waitForCondition(async () => {
      const rows = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns);
      return rows.every((run) => run.status !== "queued" && run.status !== "running");
    }, 10_000);
    expect(noActiveRuns).toBe(true);
  });

  it("defers issue_blockers_resolved as a follow-up when the same issue is already running", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const blockerId = randomUUID();
    const blockedIssueId = randomUUID();
    const activeRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `D${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(heartbeatRuns).values({
      id: activeRunId,
      companyId,
      agentId,
      status: "running",
      invocationSource: "on_demand",
      contextSnapshot: {
        issueId: blockedIssueId,
        wakeReason: "manual_test_active_run",
      },
    });
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        title: "Completed prerequisite",
        status: "done",
        priority: "medium",
      },
      {
        id: blockedIssueId,
        companyId,
        title: "Blocked dependent",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: agentId,
        executionRunId: activeRunId,
        executionLockedAt: new Date(),
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });
    runningProcesses.set(activeRunId, {
      child: {} as import("node:child_process").ChildProcess,
      graceSec: 1,
      processGroupId: null,
    });

    const idempotencyKey = `issue_blockers_resolved:${blockedIssueId}:${blockerId}`;
    const wake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: {
        issueId: blockedIssueId,
        resolvedBlockerIssueId: blockerId,
      },
      idempotencyKey,
      contextSnapshot: {
        issueId: blockedIssueId,
        wakeReason: "issue_blockers_resolved",
        resolvedBlockerIssueId: blockerId,
      },
    });

    expect(wake).toBeNull();

    const wakeRequests = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
        idempotencyKey: agentWakeupRequests.idempotencyKey,
        runId: agentWakeupRequests.runId,
      })
      .from(agentWakeupRequests)
      .where(eq(agentWakeupRequests.idempotencyKey, idempotencyKey));

    expect(wakeRequests).toEqual([
      expect.objectContaining({
        status: "deferred_issue_execution",
        reason: "issue_execution_deferred",
        idempotencyKey,
        runId: null,
      }),
    ]);

    runningProcesses.delete(activeRunId);
    await db
      .update(heartbeatRuns)
      .set({ status: "succeeded", finishedAt: new Date(), updatedAt: new Date() })
      .where(eq(heartbeatRuns.id, activeRunId));
  });

  async function seedIssueRun(
    gate: "dependency" | "treeHold" | "none",
    options: { blockerCount?: number; queued?: boolean } = {},
  ) {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const sourceIssueId = randomUUID();
    const blockerIssueIds = Array.from({ length: options.blockerCount ?? 1 }, () => randomUUID());

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `R${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } },
      permissions: {},
    });
    await db.insert(issues).values({
      id: sourceIssueId, companyId, title: "Source", status: gate === "dependency" ? "blocked" : "todo", priority: "medium",
      assigneeAgentId: agentId, responsibleUserId: "responsible-user",
    });
    let holdId: string | null = null;
    if (gate === "dependency") {
      await db.insert(issues).values(blockerIssueIds.map((id) => ({
        id, companyId, title: "Review", status: "in_progress", priority: "medium", responsibleUserId: "responsible-user",
      })));
      await db.insert(issueRelations).values(blockerIssueIds.map((id) => ({
        companyId, issueId: id, relatedIssueId: sourceIssueId, type: "blocks",
      })));
    } else if (gate === "treeHold") {
      const [hold] = await db.insert(issueTreeHolds).values({
        companyId, rootIssueId: sourceIssueId, mode: "pause", status: "active", reason: "hold", releasePolicy: { strategy: "manual" },
      }).returning();
      holdId = hold.id;
    }

    async function recordDelivery(ctx: AdapterExecutionContext) {
      await db.insert(issueComments).values({
        companyId, issueId: sourceIssueId, authorType: "agent", authorAgentId: agentId,
        createdByRunId: ctx.runId, body: "Fixture run delivered its result.",
      });
    }
    mockAdapterExecute.mockImplementation(async (ctx) => {
      await recordDelivery(ctx);
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, sourceIssueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Work delivered.", provider: "test", model: "test-model" };
    });

    let finishBusyRun = () => {};
    if (options.queued) {
      const busyIssueId = randomUUID();
      await db.insert(issues).values({
        id: busyIssueId, companyId, title: "Busy", status: "todo", priority: "medium",
        assigneeAgentId: agentId, responsibleUserId: "responsible-user",
      });
      const busyRunCanFinish = new Promise<void>((resolve) => { finishBusyRun = resolve; });
      onTestFinished(() => finishBusyRun());
      mockAdapterExecute.mockImplementationOnce(async () => {
        await busyRunCanFinish;
        await db.update(issues).set({ status: "done" }).where(eq(issues.id, busyIssueId));
        return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Busy work finished.", provider: "test", model: "test-model" };
      });
      await heartbeat.wakeup(agentId, {
        source: "assignment", triggerDetail: "system", reason: "issue_assigned",
        payload: { issueId: busyIssueId }, contextSnapshot: { issueId: busyIssueId, wakeReason: "issue_assigned" },
      });
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 10_000)).toBe(true);
    }

    let finishInteractionRun!: () => void;
    const interactionRunCanFinish = new Promise<void>((resolve) => { finishInteractionRun = resolve; });
    onTestFinished(() => finishInteractionRun());
    mockAdapterExecute.mockImplementationOnce(async (ctx) => {
      await interactionRunCanFinish;
      await recordDelivery(ctx);
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Answered the comment.", provider: "test", model: "test-model" };
    });

    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId, companyId, issueId: sourceIssueId, authorType: "user", authorUserId: "responsible-user", body: "Review verdict.",
    });
    const interactionRun = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: sourceIssueId, commentId },
      requestedByActorType: "user",
      requestedByActorId: "responsible-user",
      contextSnapshot: {
        issueId: sourceIssueId, commentId, wakeCommentId: commentId, wakeReason: "issue_commented", source: "issue.comment",
      },
    });
    expect(interactionRun).not.toBeNull();
    expect(await waitForCondition(async () => {
      const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, interactionRun!.id)).then((rows) => rows[0]);
      return run?.status === (options.queued ? "queued" : "running");
    })).toBe(true);
    if (!options.queued) {
      expect(await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 10_000)).toBe(true);
    }
    const interactionContext = await db.select({ contextSnapshot: heartbeatRuns.contextSnapshot }).from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, interactionRun!.id)).then((rows) => rows[0]?.contextSnapshot);
    if (gate === "none") {
      expect(interactionContext).not.toHaveProperty("dependencyBlockedInteraction");
      expect(interactionContext).not.toHaveProperty("treeHoldInteraction");
    } else {
      expect(interactionContext).toMatchObject(
        gate === "dependency" ? { dependencyBlockedInteraction: true } : { treeHoldInteraction: true },
      );
    }

    return { companyId, agentId, sourceIssueId, blockerIssueIds, holdId, interactionRunId: interactionRun!.id, finishInteractionRun, finishBusyRun };
  }

  it.each([
    { gate: "dependency" as const, scopeKey: "dependencyBlockedInteraction", readyReason: "issue_children_completed" },
    { gate: "treeHold" as const, scopeKey: "treeHoldInteraction", readyReason: "issue_tree_resumed" },
  ].flatMap((gate) => (["running", "queued", "finished"] as const).map((phase) => ({ ...gate, phase }))))(
    "a wake that grants full execution scope after a $scopeKey run is $phase reaches a normal execution round",
    async ({ gate, scopeKey, readyReason, phase }) => {
      const seeded = await seedIssueRun(gate, { queued: phase === "queued" });

      if (phase === "finished") {
        seeded.finishInteractionRun();
        await heartbeat.waitForRunExecutionDrain(seeded.interactionRunId);
        const [finished] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.interactionRunId));
        expect(finished.status).toBe("succeeded");
      }

      if (gate === "dependency") {
        await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, seeded.blockerIssueIds[0]!));
      } else {
        await db.update(issueTreeHolds).set({ status: "released", releasedAt: new Date(), updatedAt: new Date() })
          .where(eq(issueTreeHolds.id, seeded.holdId!));
      }
      const readyIdempotencyKey = `${readyReason}:${seeded.sourceIssueId}`;
      await heartbeat.wakeup(seeded.agentId, {
        source: "automation",
        triggerDetail: "system",
        reason: readyReason,
        payload: { issueId: seeded.sourceIssueId, completedChildIssueId: seeded.blockerIssueIds[0] },
        idempotencyKey: readyIdempotencyKey,
        contextSnapshot: { issueId: seeded.sourceIssueId, wakeReason: readyReason },
      });

      const readyWake = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
        .from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, readyIdempotencyKey));
      seeded.finishBusyRun();
      seeded.finishInteractionRun();
      if (phase !== "finished") {
        expect(readyWake).toEqual([{ status: "deferred_issue_execution", runId: null }]);
      } else {
        expect(readyWake).toHaveLength(1);
        expect(readyWake[0]?.runId).not.toBe(seeded.interactionRunId);
      }

      const followUpRun = async () => db.select().from(heartbeatRuns)
        .where(and(
          eq(heartbeatRuns.agentId, seeded.agentId),
          sql`${heartbeatRuns.contextSnapshot} ->> 'issueId' = ${seeded.sourceIssueId}`,
          sql`${heartbeatRuns.id} <> ${seeded.interactionRunId}`,
        ))
        .then((rows) => rows[0] ?? null);
      expect(await waitForCondition(async () => (await followUpRun())?.status === "succeeded", 10_000)).toBe(true);
      const followUp = await followUpRun();
      expect(followUp?.contextSnapshot).toMatchObject({ wakeReason: readyReason });
      expect(followUp?.contextSnapshot).not.toHaveProperty(scopeKey);
      const [original] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.interactionRunId));
      expect(original.contextSnapshot).toHaveProperty(scopeKey, true);
      const adapterContexts = mockAdapterExecute.mock.calls.map(([call]) => call.context);
      expect(adapterContexts).toContainEqual(expect.objectContaining({ issueId: seeded.sourceIssueId, wakeReason: readyReason }));
      expect(adapterContexts.find((context) => context.wakeReason === readyReason)).not.toHaveProperty(scopeKey);
    },
  );

  it("still coalesces a dependency wake into the dependency-blocked interaction run while other blockers stay unresolved", async () => {
    const seeded = await seedIssueRun("dependency", { blockerCount: 2 });

    await db.update(issues).set({ status: "done", updatedAt: new Date() }).where(eq(issues.id, seeded.blockerIssueIds[0]!));
    const partialIdempotencyKey = `issue_children_completed:${seeded.sourceIssueId}:${seeded.blockerIssueIds[0]}`;
    await heartbeat.wakeup(seeded.agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_children_completed",
      payload: { issueId: seeded.sourceIssueId, completedChildIssueId: seeded.blockerIssueIds[0] },
      idempotencyKey: partialIdempotencyKey,
      contextSnapshot: { issueId: seeded.sourceIssueId, wakeReason: "issue_children_completed" },
    });

    const partialWake = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, partialIdempotencyKey));
    seeded.finishInteractionRun();
    expect(partialWake).toEqual([{ status: "coalesced", runId: seeded.interactionRunId }]);
    const [run] = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, seeded.interactionRunId));
    expect(run.contextSnapshot).toHaveProperty("dependencyBlockedInteraction", true);
  });

  it("preserves normal-run coalescing and defers a real comment to its own follow-up", async () => {
    const seeded = await seedIssueRun("none");
    await heartbeat.wakeup(seeded.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_children_completed",
      payload: { issueId: seeded.sourceIssueId }, idempotencyKey: "normal-ready-wake",
      contextSnapshot: { issueId: seeded.sourceIssueId, wakeReason: "issue_children_completed" },
    });
    const commentId = randomUUID();
    await db.insert(issueComments).values({
      id: commentId, companyId: seeded.companyId, issueId: seeded.sourceIssueId,
      authorType: "user", authorUserId: "responsible-user", body: "Follow-up question.",
    });
    await heartbeat.wakeup(seeded.agentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: seeded.sourceIssueId, commentId }, idempotencyKey: "normal-comment-wake",
      requestedByActorType: "user", requestedByActorId: "responsible-user",
      contextSnapshot: { issueId: seeded.sourceIssueId, wakeCommentId: commentId, commentId, wakeReason: "issue_commented", source: "issue.comment" },
    });
    const receipts = await db.select({ key: agentWakeupRequests.idempotencyKey, status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests).where(inArray(agentWakeupRequests.idempotencyKey, ["normal-ready-wake", "normal-comment-wake"]));
    seeded.finishInteractionRun();
    expect(receipts).toEqual(expect.arrayContaining([
      { key: "normal-ready-wake", status: "coalesced", runId: seeded.interactionRunId },
      { key: "normal-comment-wake", status: "deferred_issue_execution", runId: null },
    ]));
    expect(await waitForCondition(async () => {
      const runs = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.agentId, seeded.agentId));
      return runs.some((run) => run.id !== seeded.interactionRunId && run.status === "succeeded"
        && run.contextSnapshot?.wakeCommentId === commentId);
    }, 10_000)).toBe(true);
  });

  it("still coalesces a second comment into a queued tree-hold interaction run while the hold stays active", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const busyIssueId = randomUUID();
    const heldIssueId = randomUUID();
    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `Q${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId, companyId, name: "CodexCoder", role: "engineer", status: "active", adapterType: "codex_local", adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 1 } }, permissions: {},
    });
    await db.insert(issues).values([
      { id: busyIssueId, companyId, title: "Busy", status: "todo", priority: "medium", assigneeAgentId: agentId, responsibleUserId: "responsible-user" },
      { id: heldIssueId, companyId, title: "Held", status: "todo", priority: "medium", assigneeAgentId: agentId, responsibleUserId: "responsible-user" },
    ]);
    await db.insert(issueTreeHolds).values({
      companyId, rootIssueId: heldIssueId, mode: "pause", status: "active", reason: "hold", releasePolicy: { strategy: "manual" },
    });

    let finishBusyRun!: () => void;
    const busyRunCanFinish = new Promise<void>((resolve) => { finishBusyRun = resolve; });
    onTestFinished(() => finishBusyRun());
    mockAdapterExecute.mockImplementationOnce(async () => {
      await busyRunCanFinish;
      await db.update(issues).set({ status: "done" }).where(eq(issues.id, busyIssueId));
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Busy run.", provider: "test", model: "test-model" };
    });
    mockAdapterExecute.mockImplementationOnce(async (ctx) => {
      await db.insert(issueComments).values({
        companyId, issueId: heldIssueId, authorType: "agent", authorAgentId: agentId,
        createdByRunId: ctx.runId, body: "Answered the question while the hold remains active.",
      });
      return { exitCode: 0, signal: null, timedOut: false, errorMessage: null, summary: "Question answered.", provider: "test", model: "test-model" };
    });
    const busyRun = await heartbeat.wakeup(agentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: busyIssueId }, contextSnapshot: { issueId: busyIssueId, wakeReason: "issue_assigned" },
    });
    expect(await waitForCondition(async () => {
      const run = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, busyRun!.id)).then((rows) => rows[0]);
      return run?.status === "running";
    })).toBe(true);

    const commentWake = async (idempotencyKey: string) => {
      const commentId = randomUUID();
      await db.insert(issueComments).values({
        id: commentId, companyId, issueId: heldIssueId, authorType: "user", authorUserId: "responsible-user", body: "Question.",
      });
      return heartbeat.wakeup(agentId, {
        source: "automation", triggerDetail: "system", reason: "issue_commented",
        payload: { issueId: heldIssueId, commentId },
        requestedByActorType: "user", requestedByActorId: "responsible-user", idempotencyKey,
        contextSnapshot: { issueId: heldIssueId, commentId, wakeCommentId: commentId, wakeReason: "issue_commented", source: "issue.comment" },
      });
    };
    const interactionRun = await commentWake(`first-comment:${heldIssueId}`);
    const queued = await db.select().from(heartbeatRuns).where(eq(heartbeatRuns.id, interactionRun!.id)).then((rows) => rows[0]);
    await commentWake(`second-comment:${heldIssueId}`);
    const secondWake = await db.select({ status: agentWakeupRequests.status, runId: agentWakeupRequests.runId })
      .from(agentWakeupRequests).where(eq(agentWakeupRequests.idempotencyKey, `second-comment:${heldIssueId}`));
    finishBusyRun();

    expect(queued).toMatchObject({ status: "queued", contextSnapshot: expect.objectContaining({ treeHoldInteraction: true }) });
    expect(secondWake).toEqual([{ status: "coalesced", runId: interactionRun!.id }]);
  });

  it("honors maxConcurrentRuns 1 by leaving a second assignment wake queued", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const firstIssueId = randomUUID();
    const secondIssueId = randomUUID();
    let finishFirstRun!: () => void;
    const firstRunFinished = new Promise<void>((resolve) => {
      finishFirstRun = resolve;
    });

    mockAdapterExecute.mockImplementationOnce(async () => {
      await firstRunFinished;
      return {
        exitCode: 0,
        signal: null,
        timedOut: false,
        errorMessage: null,
        summary: "First assignment run completed.",
        provider: "test",
        model: "test-model",
      };
    });

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "CodexCoder",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: firstIssueId,
        companyId,
        title: "First assignment",
        status: "todo",
        priority: "high",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      {
        id: secondIssueId,
        companyId,
        title: "Second assignment",
        status: "todo",
        priority: "high",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
    ]);

    try {
      const firstWake = await heartbeat.wakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: firstIssueId },
        contextSnapshot: { issueId: firstIssueId, wakeReason: "issue_assigned" },
      });
      expect(firstWake).not.toBeNull();
      await db.insert(issueComments).values({
        companyId,
        issueId: firstIssueId,
        authorAgentId: agentId,
        authorType: "agent",
        createdByRunId: firstWake!.id,
        body: "First assignment run completed.",
      });

      const firstRunStarted = await waitForCondition(async () => {
        const run = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, firstWake!.id))
          .then((rows) => rows[0] ?? null);
        return run?.status === "running";
      });
      expect(firstRunStarted).toBe(true);
      const firstAdapterStarted = await waitForCondition(async () => mockAdapterExecute.mock.calls.length === 1, 30_000);
      expect(firstAdapterStarted).toBe(true);

      const secondWake = await heartbeat.wakeup(agentId, {
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: secondIssueId },
        contextSnapshot: { issueId: secondIssueId, wakeReason: "issue_assigned" },
      });
      expect(secondWake).not.toBeNull();
      await db.insert(issueComments).values({
        companyId,
        issueId: secondIssueId,
        authorAgentId: agentId,
        authorType: "agent",
        createdByRunId: secondWake!.id,
        body: "Second assignment run completed.",
      });

      const secondRunWhileFirstRunning = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, secondWake!.id))
        .then((rows) => rows[0] ?? null);
      expect(secondRunWhileFirstRunning?.status).toBe("queued");
      expect(mockAdapterExecute).toHaveBeenCalledTimes(1);

      finishFirstRun();

      const firstRunSucceeded = await waitForCondition(async () => {
        const run = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, firstWake!.id))
          .then((rows) => rows[0] ?? null);
        return run?.status === "succeeded";
      });
      expect(firstRunSucceeded).toBe(true);

      const secondRunSucceeded = await waitForCondition(async () => {
        const run = await db
          .select({ status: heartbeatRuns.status })
          .from(heartbeatRuns)
          .where(eq(heartbeatRuns.id, secondWake!.id))
          .then((rows) => rows[0] ?? null);
        return run?.status === "succeeded";
      }, 10_000);
      expect(secondRunSucceeded).toBe(true);
      expect(mockAdapterExecute.mock.calls.length).toBeGreaterThanOrEqual(2);
    } finally {
      finishFirstRun();
    }
  }, 40_000);

  it("cancels stale queued runs when issue blockers are still unresolved", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const blockerId = randomUUID();
    const blockedIssueId = randomUUID();
    const readyIssueId = randomUUID();
    const blockedWakeupRequestId = randomUUID();
    const readyWakeupRequestId = randomUUID();
    const blockedRunId = randomUUID();
    const readyRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "QAChecker",
      role: "qa",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 2,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: blockerId,
        companyId,
        title: "Security review",
        status: "blocked",
        priority: "high",
        responsibleUserId: "responsible-user",
      },
      {
        id: blockedIssueId,
        companyId,
        title: "QA validation",
        status: "blocked",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      {
        id: readyIssueId,
        companyId,
        title: "Ready QA task",
        status: "todo",
        priority: "low",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
    ]);
    await db.insert(issueRelations).values({
      companyId,
      issueId: blockerId,
      relatedIssueId: blockedIssueId,
      type: "blocks",
    });
    await db.insert(agentWakeupRequests).values([
      {
        id: blockedWakeupRequestId,
        companyId,
        agentId,
        source: "automation",
        triggerDetail: "system",
        reason: "transient_failure_retry",
        payload: { issueId: blockedIssueId },
        status: "queued",
      },
      {
        id: readyWakeupRequestId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: readyIssueId },
        status: "queued",
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: blockedRunId,
        companyId,
        agentId,
        invocationSource: "automation",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: blockedWakeupRequestId,
        contextSnapshot: {
          issueId: blockedIssueId,
          wakeReason: "transient_failure_retry",
        },
      },
      {
        id: readyRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: readyWakeupRequestId,
        contextSnapshot: {
          issueId: readyIssueId,
          wakeReason: "issue_assigned",
        },
      },
    ]);
    await db
      .update(agentWakeupRequests)
      .set({ runId: blockedRunId })
      .where(eq(agentWakeupRequests.id, blockedWakeupRequestId));
    await db
      .update(agentWakeupRequests)
      .set({ runId: readyRunId })
      .where(eq(agentWakeupRequests.id, readyWakeupRequestId));
    await db.insert(issueComments).values({
      companyId,
      issueId: readyIssueId,
      authorAgentId: agentId,
      authorType: "agent",
      createdByRunId: readyRunId,
      body: "Ready queued run completed.",
    });
    await db
      .update(issues)
      .set({
        executionRunId: blockedRunId,
        executionAgentNameKey: "qa-checker",
        executionLockedAt: new Date(),
      })
      .where(eq(issues.id, blockedIssueId));

    await heartbeat.resumeQueuedRuns();

    await waitForCondition(async () => {
      const run = await db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, readyRunId))
        .then((rows) => rows[0] ?? null);
      return run?.status === "succeeded";
    });

    const [blockedRun, blockedWakeup, blockedIssue, readyRun] = await Promise.all([
      db
        .select({
          status: heartbeatRuns.status,
          errorCode: heartbeatRuns.errorCode,
          finishedAt: heartbeatRuns.finishedAt,
          resultJson: heartbeatRuns.resultJson,
        })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, blockedRunId))
        .then((rows) => rows[0] ?? null),
      db
        .select({
          status: agentWakeupRequests.status,
          error: agentWakeupRequests.error,
        })
        .from(agentWakeupRequests)
        .where(eq(agentWakeupRequests.id, blockedWakeupRequestId))
        .then((rows) => rows[0] ?? null),
      db
        .select({
          executionRunId: issues.executionRunId,
          executionAgentNameKey: issues.executionAgentNameKey,
          executionLockedAt: issues.executionLockedAt,
        })
        .from(issues)
        .where(eq(issues.id, blockedIssueId))
        .then((rows) => rows[0] ?? null),
      db
        .select({ status: heartbeatRuns.status })
        .from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, readyRunId))
        .then((rows) => rows[0] ?? null),
    ]);

    expect(blockedRun?.status).toBe("cancelled");
    expect(blockedRun?.errorCode).toBe("issue_dependencies_blocked");
    expect(blockedRun?.finishedAt).toBeTruthy();
    expect(blockedRun?.resultJson).toMatchObject({ stopReason: "issue_dependencies_blocked" });
    expect(blockedWakeup?.status).toBe("skipped");
    expect(blockedWakeup?.error).toContain("dependencies are still blocked");
    expect(blockedIssue).toMatchObject({
      executionRunId: null,
      executionAgentNameKey: null,
      executionLockedAt: null,
    });
    expect(readyRun?.status).toBe("succeeded");
    expect(mockAdapterExecute.mock.calls.length).toBeGreaterThanOrEqual(1);
  });

  it("starts the agent's other queued runs when one queued run cannot be claimed", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const unclaimableIssueId = randomUUID();
    const readyIssueId = randomUUID();
    const unclaimableWakeupRequestId = randomUUID();
    const readyWakeupRequestId = randomUUID();
    const unclaimableRunId = randomUUID();
    const readyRunId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "Engineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: { heartbeat: { wakeOnDemand: true, maxConcurrentRuns: 2 } },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: unclaimableIssueId,
        companyId,
        title: "Interrupted task",
        status: "in_progress",
        priority: "high",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      {
        id: readyIssueId,
        companyId,
        title: "Ready task",
        status: "todo",
        priority: "low",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
    ]);
    // An interrupt key whose receipt does not exist: identity resolution rejects
    // this run on every claim attempt.
    await db.insert(agentWakeupRequests).values([
      {
        id: unclaimableWakeupRequestId,
        companyId,
        agentId,
        source: "on_demand",
        triggerDetail: "manual",
        reason: "issue_commented",
        payload: { issueId: unclaimableIssueId },
        status: "queued",
        idempotencyKey: `queued-comment-interrupt:${randomUUID()}`,
        requestedByActorType: "user",
        requestedByActorId: "board-user",
      },
      {
        id: readyWakeupRequestId,
        companyId,
        agentId,
        source: "assignment",
        triggerDetail: "system",
        reason: "issue_assigned",
        payload: { issueId: readyIssueId },
        status: "queued",
      },
    ]);
    await db.insert(heartbeatRuns).values([
      {
        id: unclaimableRunId,
        companyId,
        agentId,
        invocationSource: "on_demand",
        triggerDetail: "manual",
        status: "queued",
        wakeupRequestId: unclaimableWakeupRequestId,
        contextSnapshot: { issueId: unclaimableIssueId, wakeReason: "issue_commented" },
      },
      {
        id: readyRunId,
        companyId,
        agentId,
        invocationSource: "assignment",
        triggerDetail: "system",
        status: "queued",
        wakeupRequestId: readyWakeupRequestId,
        contextSnapshot: { issueId: readyIssueId, wakeReason: "issue_assigned" },
      },
    ]);
    await db.update(agentWakeupRequests).set({ runId: unclaimableRunId })
      .where(eq(agentWakeupRequests.id, unclaimableWakeupRequestId));
    await db.update(agentWakeupRequests).set({ runId: readyRunId })
      .where(eq(agentWakeupRequests.id, readyWakeupRequestId));

    await heartbeat.resumeQueuedRuns();

    const readySucceeded = await waitForCondition(async () => {
      const [run] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, readyRunId));
      return run?.status === "succeeded";
    }, 15_000);
    // Upstream settles a run it cannot start: the claim is rejected and cancelled,
    // or the claim lands and execution setup fails. Either way it must not stay
    // queued, and its writes must land before teardown.
    const unclaimableSettled = await waitForCondition(async () => {
      const [run] = await db.select({ status: heartbeatRuns.status }).from(heartbeatRuns)
        .where(eq(heartbeatRuns.id, unclaimableRunId));
      return run?.status === "cancelled" || run?.status === "failed";
    }, 15_000);
    await heartbeat.drainActiveRunExecutions();

    expect(unclaimableSettled).toBe(true);
    expect(readySucceeded).toBe(true);
  });

  it("suppresses normal wakeups while allowing comment interaction wakes under a pause hold", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const rootIssueId = randomUUID();
    const issueChain = Array.from({ length: 17 }, () => randomUUID());
    const deepDescendantIssueId = issueChain.at(-1)!;

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SecurityEngineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values([
      {
        id: rootIssueId,
        companyId,
        title: "Paused root",
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      },
      ...issueChain.map((issueId, index) => ({
        id: issueId,
        companyId,
        parentId: index === 0 ? rootIssueId : issueChain[index - 1],
        title: `Paused desc ${index + 1}`,
        status: "todo",
        priority: "medium",
        assigneeAgentId: agentId,
        responsibleUserId: "responsible-user",
      })),
    ]);
    const [hold] = await db
      .insert(issueTreeHolds)
      .values({
        companyId,
        rootIssueId,
        mode: "pause",
        status: "active",
        reason: "security test hold",
        releasePolicy: { strategy: "manual" },
      })
      .returning();

    const blockedWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_blockers_resolved",
      payload: { issueId: deepDescendantIssueId },
      contextSnapshot: { issueId: deepDescendantIssueId, wakeReason: "issue_blockers_resolved" },
    });

    expect(blockedWake).toBeNull();
    const skippedWake = await db
      .select({
        status: agentWakeupRequests.status,
        reason: agentWakeupRequests.reason,
      })
      .from(agentWakeupRequests)
      .where(sql`${agentWakeupRequests.payload} ->> 'issueId' = ${deepDescendantIssueId}`)
      .then((rows) => rows[0] ?? null);
    expect(skippedWake).toMatchObject({ status: "skipped", reason: "issue_tree_hold_active" });

    const childCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: childCommentId,
      companyId,
      issueId: deepDescendantIssueId,
      authorUserId: "board-user",
      body: "Please respond while this hold is active.",
    });

    const forgedChildCommentWake = await heartbeat.wakeup(agentId, {
      source: "on_demand",
      triggerDetail: "manual",
      reason: "issue_commented",
      payload: { issueId: deepDescendantIssueId, commentId: childCommentId },
      requestedByActorType: "agent",
      requestedByActorId: agentId,
    });
    expect(forgedChildCommentWake).toBeNull();

    const childCommentWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: deepDescendantIssueId, commentId: childCommentId },
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      contextSnapshot: {
        issueId: deepDescendantIssueId,
        commentId: childCommentId,
        wakeCommentId: childCommentId,
        wakeReason: "issue_commented",
        source: "issue.comment",
      },
    });

    expect(childCommentWake).not.toBeNull();
    const childRun = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, childCommentWake!.id))
      .then((rows) => rows[0] ?? null);
    expect(childRun?.contextSnapshot).toMatchObject({
      treeHoldInteraction: true,
      activeTreeHold: {
        holdId: hold.id,
        rootIssueId,
        mode: "pause",
        interaction: true,
      },
    });
  });

  it("allows comment interaction wakes when a legacy hold has a full_pause note", async () => {
    const companyId = randomUUID();
    const agentId = randomUUID();
    const rootIssueId = randomUUID();

    await db.insert(companies).values({
      id: companyId,
      name: "Paperclip",
      issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
      requireBoardApprovalForNewAgents: false,
      defaultResponsibleUserId: "responsible-user",
    });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
    await db.insert(agents).values({
      id: agentId,
      companyId,
      name: "SecurityEngineer",
      role: "engineer",
      status: "active",
      adapterType: "codex_local",
      adapterConfig: {},
      runtimeConfig: {
        heartbeat: {
          wakeOnDemand: true,
          maxConcurrentRuns: 1,
        },
      },
      permissions: {},
    });
    await db.insert(issues).values({
      id: rootIssueId,
      companyId,
      title: "Paused root",
      status: "todo",
      priority: "medium",
      assigneeAgentId: agentId,
      responsibleUserId: "responsible-user",
    });
    await db.insert(issueTreeHolds).values({
      companyId,
      rootIssueId,
      mode: "pause",
      status: "active",
      reason: "full pause",
      releasePolicy: { strategy: "manual", note: "full_pause" },
    });

    const rootCommentId = randomUUID();
    await db.insert(issueComments).values({
      id: rootCommentId,
      companyId,
      issueId: rootIssueId,
      authorUserId: "board-user",
      body: "Please respond while this hold is active.",
    });

    const rootCommentWake = await heartbeat.wakeup(agentId, {
      source: "automation",
      triggerDetail: "system",
      reason: "issue_commented",
      payload: { issueId: rootIssueId, commentId: rootCommentId },
      requestedByActorType: "user",
      requestedByActorId: "board-user",
      contextSnapshot: {
        issueId: rootIssueId,
        commentId: rootCommentId,
        wakeCommentId: rootCommentId,
        wakeReason: "issue_commented",
        source: "issue.comment",
      },
    });

    expect(rootCommentWake).not.toBeNull();
    const rootRun = await db
      .select({ contextSnapshot: heartbeatRuns.contextSnapshot })
      .from(heartbeatRuns)
      .where(eq(heartbeatRuns.id, rootCommentWake!.id))
      .then((rows) => rows[0] ?? null);
    expect(rootRun?.contextSnapshot).toMatchObject({
      treeHoldInteraction: true,
      activeTreeHold: {
        rootIssueId,
        mode: "pause",
        interaction: true,
      },
    });
  });

  describe("platform unblock request for a blocked issue", () => {
    const ACTION = "Approve or return the release.";

    async function seedBlockedIssue(input: { assigned: boolean; dependencyBlocked?: boolean }) {
      const companyId = randomUUID();
      const assigneeId = randomUUID();
      const unblockerId = randomUUID();
      const bystanderId = randomUUID();
      const blockerId = randomUUID();
      const blockedIssueId = randomUUID();
      const blockedTransitionAt = new Date(Date.now() - 60_000);
      await db.insert(companies).values({
        id: companyId,
        name: "Paperclip",
        issuePrefix: `T${companyId.replace(/-/g, "").slice(0, 6).toUpperCase()}`,
        requireBoardApprovalForNewAgents: false,
        defaultResponsibleUserId: "responsible-user",
      });
      await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "responsible-user", status: "active", membershipRole: "member" });
      await db.insert(agents).values([
        ["Implementer", assigneeId],
        ["Approver", unblockerId],
        ["Bystander", bystanderId],
      ].map(([name, id]) => ({
        id,
        companyId,
        name,
        role: "engineer",
        status: "active",
        adapterType: "codex_local",
        adapterConfig: {},
        runtimeConfig: { heartbeat: { enabled: true, intervalSec: 86_400, wakeOnDemand: true, maxConcurrentRuns: 2 } },
        permissions: {},
      })));
      await db.insert(issues).values([
        {
          id: blockerId,
          companyId,
          title: "Review waiting on the approver",
          status: "in_progress",
          priority: "high",
          responsibleUserId: "responsible-user",
        },
        {
          id: blockedIssueId,
          companyId,
          title: "Release waiting on approval",
          status: "blocked",
          priority: "high",
          assigneeAgentId: input.assigned ? assigneeId : null,
          unblockDescriptor: { owner: { agentId: unblockerId }, action: ACTION },
          blockedTransitionAt,
          responsibleUserId: "responsible-user",
        },
      ]);
      if (input.dependencyBlocked !== false) {
        await db.insert(issueRelations).values({ companyId, issueId: blockerId, relatedIssueId: blockedIssueId, type: "blocks" });
      }
      const scope = { issueId: blockedIssueId, blockedTransitionAt: blockedTransitionAt.toISOString(), action: ACTION };
      return { companyId, assigneeId, unblockerId, bystanderId, blockerId, blockedIssueId, blockedTransitionAt, scope };
    }

    async function runStatus(runId: string) {
      return db.select({ status: heartbeatRuns.status, errorCode: heartbeatRuns.errorCode, contextSnapshot: heartbeatRuns.contextSnapshot })
        .from(heartbeatRuns).where(eq(heartbeatRuns.id, runId)).then((rows) => rows[0] ?? null);
    }

    async function latestWake(agentId: string, issueId: string) {
      return db.select({ status: agentWakeupRequests.status, reason: agentWakeupRequests.reason })
        .from(agentWakeupRequests)
        .where(and(eq(agentWakeupRequests.agentId, agentId), sql`${agentWakeupRequests.payload} ->> 'issueId' = ${issueId}`))
        .orderBy(sql`${agentWakeupRequests.requestedAt} desc`)
        .limit(1)
        .then((rows) => rows[0] ?? null);
    }

    async function expectSkippedForDependencies(agentId: string, issueId: string, run: unknown) {
      expect(run).toBeNull();
      expect(await latestWake(agentId, issueId))
        .toMatchObject({ status: "skipped", reason: "issue_dependencies_blocked" });
    }

    function platformUnblockWake(issueId: string, extra: Record<string, unknown> = {}) {
      return {
        source: "automation" as const,
        triggerDetail: "system" as const,
        reason: "issue_unblock_requested",
        idempotencyKey: `issue-unblock:${issueId}:${randomUUID()}`,
        payload: { issueId, action: ACTION },
        contextSnapshot: { wakeReason: "issue_unblock_requested", issueId, taskId: issueId },
        ...extra,
      };
    }

    it.each([
      ["another agent owns the issue", true],
      ["the issue has no assignee", false],
    ])("runs the platform's unblock request while blockers are unresolved, in unblock scope, when %s; every other wake keeps waiting", async (_name, assigned) => {
      const fx = await seedBlockedIssue({ assigned });
      expect((await db.select({ status: issues.status }).from(issues).where(eq(issues.id, fx.blockerId)))[0]?.status)
        .toBe("in_progress");

      const forgedScope = { issueId: fx.blockedIssueId, blockedTransitionAt: "2000-01-01T00:00:00.000Z", action: "Anything" };
      const unblockerWake = await heartbeat.wakeup(fx.unblockerId, platformUnblockWake(fx.blockedIssueId, {
        contextSnapshot: { wakeReason: "issue_unblock_requested", issueId: fx.blockedIssueId, taskId: fx.blockedIssueId, unblockRequest: forgedScope },
      }));
      expect(unblockerWake).not.toBeNull();
      await waitForCondition(async () => (await runStatus(unblockerWake!.id))?.status === "succeeded", 10_000);
      const unblockerRun = await runStatus(unblockerWake!.id);
      expect(unblockerRun?.status).toBe("succeeded");
      expect(unblockerRun?.contextSnapshot).toMatchObject({ unblockRequest: fx.scope });
      expect(unblockerRun?.contextSnapshot).not.toHaveProperty("dependencyBlockedInteraction");
      const adapterInput = mockAdapterExecute.mock.calls
        .map(([call]) => call as { runId?: string; context?: Record<string, unknown> })
        .find((call) => call.runId === unblockerWake!.id);
      const prompt = renderPaperclipWakePrompt(adapterInput?.context?.paperclipWake);
      expect(prompt).toContain(`requested unblock action: ${ACTION}`);
      expect(prompt).not.toContain("respond or triage the human comment");

      for (const [requestedByActorType, requestedByActorId] of [["agent", fx.unblockerId], ["user", "responsible-user"]] as const) {
        const forged = await heartbeat.wakeup(fx.unblockerId, platformUnblockWake(fx.blockedIssueId, {
          requestedByActorType,
          requestedByActorId,
          contextSnapshot: { wakeReason: "issue_unblock_requested", issueId: fx.blockedIssueId, unblockRequest: fx.scope },
        }));
        await expectSkippedForDependencies(fx.unblockerId, fx.blockedIssueId, forged);
      }

      const unblockerTimer = await heartbeat.wakeup(fx.unblockerId, {
        source: "timer",
        triggerDetail: "system",
        reason: "heartbeat_timer",
        payload: { issueId: fx.blockedIssueId },
        contextSnapshot: { issueId: fx.blockedIssueId },
      });
      await expectSkippedForDependencies(fx.unblockerId, fx.blockedIssueId, unblockerTimer);

      const bystanderWake = await heartbeat.wakeup(fx.bystanderId, platformUnblockWake(fx.blockedIssueId));
      await expectSkippedForDependencies(fx.bystanderId, fx.blockedIssueId, bystanderWake);

      if (assigned) {
        const assigneeWake = await heartbeat.wakeup(fx.assigneeId, {
          source: "assignment",
          triggerDetail: "system",
          reason: "issue_assigned",
          payload: { issueId: fx.blockedIssueId },
          contextSnapshot: { issueId: fx.blockedIssueId, wakeReason: "issue_assigned" },
        });
        await expectSkippedForDependencies(fx.assigneeId, fx.blockedIssueId, assigneeWake);
      }
    });

    async function queueRun(companyId: string, agentId: string, issueId: string, unblockRequest?: unknown) {
      const wakeupRequestId = randomUUID();
      const runId = randomUUID();
      await db.insert(agentWakeupRequests).values({
        id: wakeupRequestId, companyId, agentId, source: "automation", triggerDetail: "system",
        reason: "issue_unblock_requested", payload: { issueId }, status: "queued",
      });
      await db.insert(heartbeatRuns).values({
        id: runId, companyId, agentId, invocationSource: "automation", triggerDetail: "system",
        status: "queued", wakeupRequestId,
        contextSnapshot: {
          issueId, taskId: issueId, wakeReason: "issue_unblock_requested",
          ...(unblockRequest === undefined ? {} : { unblockRequest }),
        },
      });
      await db.update(agentWakeupRequests).set({ runId }).where(eq(agentWakeupRequests.id, wakeupRequestId));
      return runId;
    }

    it.each([
      ["another agent owns the issue", true],
      ["the issue has no assignee", false],
    ])("starts a queued run holding the unblock request at claim time, and cancels the named agent's other runs, when %s", async (_name, assigned) => {
      const held = await seedBlockedIssue({ assigned });
      const unscoped = await seedBlockedIssue({ assigned });
      const renamed = await seedBlockedIssue({ assigned });
      const reblocked = await seedBlockedIssue({ assigned });
      await db.update(issues)
        .set({ unblockDescriptor: { owner: { agentId: renamed.bystanderId }, action: "Someone else decides now." } })
        .where(eq(issues.id, renamed.blockedIssueId));
      await db.update(issues)
        .set({ blockedTransitionAt: new Date() })
        .where(eq(issues.id, reblocked.blockedIssueId));

      const runs = {
        held: await queueRun(held.companyId, held.unblockerId, held.blockedIssueId, held.scope),
        unscoped: await queueRun(unscoped.companyId, unscoped.unblockerId, unscoped.blockedIssueId),
        renamed: await queueRun(renamed.companyId, renamed.unblockerId, renamed.blockedIssueId, renamed.scope),
        reblocked: await queueRun(reblocked.companyId, reblocked.unblockerId, reblocked.blockedIssueId, reblocked.scope),
      };

      await heartbeat.resumeQueuedRuns();
      await waitForCondition(async () => {
        const statuses = await Promise.all(Object.values(runs).map(async (id) => (await runStatus(id))?.status));
        return statuses.every((status) => status === "succeeded" || status === "cancelled");
      }, 10_000);

      expect(await runStatus(runs.held)).toMatchObject({ status: "succeeded", errorCode: null });
      for (const runId of [runs.unscoped, runs.renamed, runs.reblocked]) {
        expect(await runStatus(runId)).toMatchObject({ status: "cancelled", errorCode: "issue_dependencies_blocked" });
      }
    });

    it("starts the unblock request on a blocked issue without dependencies, and cancels the named agent's other runs as reassigned", async () => {
      const fx = await seedBlockedIssue({ assigned: true, dependencyBlocked: false });
      const runs = {
        held: await queueRun(fx.companyId, fx.unblockerId, fx.blockedIssueId, fx.scope),
        unscoped: await queueRun(fx.companyId, fx.unblockerId, fx.blockedIssueId),
      };

      await heartbeat.resumeQueuedRuns();
      await waitForCondition(async () => {
        const statuses = await Promise.all(Object.values(runs).map(async (id) => (await runStatus(id))?.status));
        return statuses.every((status) => status === "succeeded" || status === "cancelled");
      }, 10_000);

      expect(await runStatus(runs.held)).toMatchObject({ status: "succeeded", errorCode: null });
      expect(await runStatus(runs.unscoped)).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    });

    it("drops an unblock scope a caller brings to any other wake", async () => {
      const fx = await seedBlockedIssue({ assigned: true, dependencyBlocked: false });
      const wake = await heartbeat.wakeup(fx.unblockerId, {
        source: "on_demand",
        triggerDetail: "manual",
        reason: "manual",
        payload: { issueId: fx.blockedIssueId },
        contextSnapshot: { issueId: fx.blockedIssueId, taskId: fx.blockedIssueId, unblockRequest: fx.scope },
      });
      expect(wake).not.toBeNull();
      await waitForCondition(async () => ["succeeded", "cancelled"].includes((await runStatus(wake!.id))?.status ?? ""), 10_000);
      const run = await runStatus(wake!.id);
      expect(run?.contextSnapshot).not.toHaveProperty("unblockRequest");
      expect(run).toMatchObject({ status: "cancelled", errorCode: "issue_assignee_changed" });
    });
  });
});
