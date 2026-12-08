import { EMBEDDED_POSTGRES_TEST_TIMEOUT_MS } from "@paperclipai/db";
import { randomUUID } from "node:crypto";
import { spawn, type ChildProcess } from "node:child_process";
import { and, eq, sql } from "drizzle-orm";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import {
  agentWakeupRequests, agents, authUsers, companies, companyMemberships, createDb, heartbeatRuns, issueComments,
  issueRecoveryActions, issues,
} from "@paperclipai/db";
import { getEmbeddedPostgresTestSupport, startEmbeddedPostgresTestDatabase } from "./helpers/embedded-postgres.js";
import { heartbeatService } from "../services/heartbeat.js";
import { getExecutionBlocker } from "../services/execution-blocker.js";

const execute = vi.hoisted(() => vi.fn());
vi.mock("../adapters/index.js", async () => {
  const actual = await vi.importActual<typeof import("../adapters/index.js")>("../adapters/index.js");
  return { ...actual, getServerAdapter: vi.fn(() => ({ supportsLocalAgentJwt: false, execute })) };
});
const support = await getEmbeddedPostgresTestSupport();
const suite = support.supported ? describe : describe.skip;

function pidAlive(pid: number) {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

async function stopProcess(child: ChildProcess) {
  child.kill("SIGKILL");
  const deadline = Date.now() + 5_000;
  while (pidAlive(child.pid!) && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 25));
  expect(pidAlive(child.pid!)).toBe(false);
}

// Invariant: a wake deferred because a stopped run's process still owned the
// task is re-evaluated once that process exits, even though the stopped run
// released the task before the wake was deferred.
suite("deferred wakes after the previous execution owner exits", () => {
  let db: ReturnType<typeof createDb>;
  let temporary: Awaited<ReturnType<typeof startEmbeddedPostgresTestDatabase>>;
  const children = new Set<ChildProcess>();
  let releaseExecution: () => void = () => {};

  beforeAll(async () => {
    temporary = await startEmbeddedPostgresTestDatabase("owner-exit-deferred-wake-");
    db = createDb(temporary.connectionString);
  }, EMBEDDED_POSTGRES_TEST_TIMEOUT_MS);

  afterEach(async () => {
    // Closed tasks end the follow-up chain that released runs would start.
    await db.update(issues).set({ status: "cancelled" });
    releaseExecution();
    await heartbeatService(db).drainActiveRunExecutions();
    for (const child of children) child.kill("SIGKILL");
    children.clear();
    execute.mockReset();
  });

  afterAll(async () => {
    await db?.$client.end({ timeout: 0 });
    await temporary?.cleanup();
  });

  /** Seeds agent A's live legacy run on a task, then stops it the way the
   * reassignment route does while the provider process has not exited yet. */
  async function seedStoppedOwner(opts: { reassign: boolean }) {
    const gate = new Promise<void>(resolve => { releaseExecution = resolve; });
    execute.mockImplementation(async () => {
      await gate;
      return { exitCode: 0, signal: null, timedOut: false, summary: "Completed" };
    });
    const companyId = randomUUID(), ownerAgentId = randomUUID(), nextAgentId = randomUUID(), issueId = randomUUID();
    await db.insert(authUsers).values({ id: "owner", name: "Fixture user", email: "owner@example.test",
      createdAt: new Date(), updatedAt: new Date() }).onConflictDoNothing();
    await db.insert(companies).values({ id: companyId, name: "Owner exit", issuePrefix: `O${companyId.slice(0, 6)}`,
      defaultResponsibleUserId: "owner" });
    await db.insert(companyMemberships).values({ companyId, principalType: "user", principalId: "owner",
      status: "active", membershipRole: "member" });
    await db.insert(agents).values([ownerAgentId, nextAgentId].map((id, index) => ({
      id, companyId, name: index === 0 ? "GM" : "Worker", role: "engineer", status: "idle",
      adapterType: index === 0 ? "claude_local" : "process",
      adapterConfig: {}, permissions: {}, runtimeConfig: { heartbeat: { enabled: false, wakeOnDemand: true, maxConcurrentRuns: 20 } },
    })));
    const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], { stdio: "ignore" });
    children.add(child);
    const runId = randomUUID();
    await db.insert(heartbeatRuns).values({
      id: runId, companyId, agentId: ownerAgentId, status: "running", invocationSource: "assignment",
      runtimeMode: "legacy", runtimeModeResolvedAt: new Date(), startedAt: new Date(), responsibleUserId: "owner",
      contextSnapshot: { issueId }, processPid: child.pid!,
      runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
    });
    await db.insert(issues).values({ id: issueId, companyId, title: "Hand-off task", status: "in_progress",
      assigneeAgentId: ownerAgentId, responsibleUserId: "owner", executionRunId: runId, executionLockedAt: new Date() });

    const heartbeat = heartbeatService(db);
    const cancelled = await heartbeat.cancelRun(runId, "Cancelled before issue reassignment", {
      errorCode: "issue_reassigned",
      // The row an acknowledged stop of a conversation adapter leaves while its
      // provider process has not exited yet. An unacknowledged stop opens a
      // reconciliation hold instead, which has its own recovery path.
      resultJson: { reassignmentStopConfirmed: true, issueMutationStopId: randomUUID(),
        executionCancellation: { state: "acknowledged", acknowledgedAt: new Date().toISOString() },
        conversationContinuation: "continue_conversation_v1" },
      eventMessage: "run cancelled before issue reassignment",
      eventPayload: { issueId },
    });
    expect(cancelled?.status).toBe("cancelled");
    // Precondition: the stopped run's process still owns the task.
    expect(pidAlive(child.pid!)).toBe(true);
    expect(await getExecutionBlocker(db, companyId, issueId)).toMatchObject({ runId, cause: "execution_owner_active" });
    if (opts.reassign) {
      await db.update(issues).set({ assigneeAgentId: nextAgentId, status: "todo" }).where(eq(issues.id, issueId));
    }
    return { heartbeat, child, companyId, ownerAgentId, nextAgentId, issueId, runId };
  }

  /** The issue route's assignment wake for a PATCH that carries a comment. */
  async function wakeNewAssignee(f: Awaited<ReturnType<typeof seedStoppedOwner>>) {
    const [comment] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorType: "agent", authorAgentId: f.ownerAgentId, createdByRunId: f.runId, body: "Over to you." }).returning();
    await f.heartbeat.wakeup(f.nextAgentId, {
      source: "assignment", triggerDetail: "system", reason: "issue_assigned",
      payload: { issueId: f.issueId, commentId: comment!.id, mutation: "update", interruptedRunId: f.runId },
      requestedByActorType: "agent", requestedByActorId: f.ownerAgentId,
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId: comment!.id, wakeCommentId: comment!.id,
        source: "issue.update", interruptedRunId: f.runId },
    });
    const wakes = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.agentId, f.nextAgentId)));
    expect(wakes).toHaveLength(1);
    // Precondition: admission held the wake only because the old process is alive.
    expect(wakes[0]).toMatchObject({ status: "deferred_issue_execution", runId: null });
    expect((wakes[0]!.payload as { executionWait?: Record<string, unknown> }).executionWait)
      .toMatchObject({ recoveryActionId: null, reason: "execution_recovery" });
    return wakes[0]!.id;
  }

  async function readWake(id: string) {
    const [wake] = await db.select().from(agentWakeupRequests).where(eq(agentWakeupRequests.id, id));
    return wake!;
  }

  async function runsFor(companyId: string, agentId: string) {
    return db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, companyId), eq(heartbeatRuns.agentId, agentId)));
  }

  it(
    "promotes the new assignee's wake once the reassigned run's process exits",
    async () => {
      const f = await seedStoppedOwner({ reassign: true });
      const wakeId = await wakeNewAssignee(f);

      await stopProcess(f.child);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
      await f.heartbeat.resumeQueuedRuns();

      const wake = await readWake(wakeId);
      expect(wake.status).not.toBe("deferred_issue_execution");
      const runs = await runsFor(f.companyId, f.nextAgentId);
      expect(runs).toHaveLength(1);
      expect(runs[0]).toMatchObject({ id: wake.runId, wakeupRequestId: wakeId });
      expect(runs[0]!.contextSnapshot).toMatchObject({ issueId: f.issueId, wakeCommentId: expect.any(String) });
    },
    30_000,
  );

  it(
    "promotes the wake when a run that never started was cancelled after the owner",
    async () => {
      const f = await seedStoppedOwner({ reassign: true });
      const wakeId = await wakeNewAssignee(f);
      // A queued run that another reassignment cancelled before dispatch. Its
      // outcome is unproven, so on its own it holds the queue for reconciliation.
      await db.insert(heartbeatRuns).values({
        companyId: f.companyId, agentId: f.ownerAgentId, status: "cancelled", invocationSource: "assignment",
        runtimeMode: "legacy", errorCode: "issue_assignee_changed", contextSnapshot: { issueId: f.issueId },
        resultJson: { stopReason: "issue_assignee_changed" }, createdAt: new Date(Date.now() + 1_000),
        runnerProfileJson: { adapterDispatch: { adapterType: "claude_local" } },
      });

      await stopProcess(f.child);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();
      await f.heartbeat.resumeQueuedRuns();

      const wake = await readWake(wakeId);
      expect(wake.status).not.toBe("deferred_issue_execution");
      expect(await runsFor(f.companyId, f.nextAgentId)).toEqual([expect.objectContaining({ id: wake.runId })]);
    },
    30_000,
  );

  it(
    "promotes the wake when no run on the task ever started",
    async () => {
      const f = await seedStoppedOwner({ reassign: true });
      const wakeId = await wakeNewAssignee(f);
      await stopProcess(f.child);
      // The owner becomes a queued run that the reassignment cancelled before
      // dispatch: the task has no run that ever started.
      await db.update(heartbeatRuns).set({ startedAt: null, runtimeModeResolvedAt: null, processPid: null,
        errorCode: "issue_assignee_changed", resultJson: { stopReason: "issue_assignee_changed" } })
        .where(eq(heartbeatRuns.id, f.runId));
      expect(await db.select().from(heartbeatRuns).where(and(eq(heartbeatRuns.companyId, f.companyId),
        sql`${heartbeatRuns.startedAt} is not null`))).toHaveLength(0);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toBeNull();

      await f.heartbeat.resumeQueuedRuns();

      const wake = await readWake(wakeId);
      expect(wake.status).not.toBe("deferred_issue_execution");
      expect(await runsFor(f.companyId, f.nextAgentId)).toEqual([expect.objectContaining({ id: wake.runId })]);
    },
    30_000,
  );

  it(
    "keeps the new assignee deferred while a reconciliation hold is open after the owner exits",
    async () => {
      const f = await seedStoppedOwner({ reassign: true });
      const wakeId = await wakeNewAssignee(f);
      await db.insert(issueRecoveryActions).values({ companyId: f.companyId, sourceIssueId: f.issueId,
        kind: "active_run_watchdog", ownerType: "board", cause: "uncertain_provider_action", status: "active",
        fingerprint: randomUUID(), evidence: {}, nextAction: "Confirm what the stopped run did." });
      await stopProcess(f.child);
      expect(await getExecutionBlocker(db, f.companyId, f.issueId)).toMatchObject({ cause: "uncertain_provider_action" });

      await f.heartbeat.resumeQueuedRuns();
      await f.heartbeat.resumeQueuedRuns();

      expect(await readWake(wakeId)).toMatchObject({ status: "deferred_issue_execution", runId: null });
      expect(await runsFor(f.companyId, f.nextAgentId)).toHaveLength(0);
    },
    30_000,
  );

  it(
    "keeps the new assignee deferred while the reassigned run's process is alive",
    async () => {
      const f = await seedStoppedOwner({ reassign: true });
      const wakeId = await wakeNewAssignee(f);

      await f.heartbeat.resumeQueuedRuns();
      await f.heartbeat.resumeQueuedRuns();

      expect(await readWake(wakeId)).toMatchObject({ status: "deferred_issue_execution", runId: null });
      expect(await runsFor(f.companyId, f.nextAgentId)).toHaveLength(0);
    },
    30_000,
  );

  it("promotes only work admitted after an operator stop, not the work queued behind it", async () => {
    const f = await seedStoppedOwner({ reassign: false });
    const old = new Date(Date.now() - 60 * 60_000);
    const [queuedBefore] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorType: "user", authorUserId: "owner", body: "Queued while the run was working", createdAt: old }).returning();
    const queuedBeforeStopWakeId = randomUUID();
    await db.insert(agentWakeupRequests).values({
      id: queuedBeforeStopWakeId, companyId: f.companyId, agentId: f.ownerAgentId, source: "automation",
      triggerDetail: "system", reason: "issue_commented", status: "deferred_issue_execution",
      requestedByActorType: "user", requestedByActorId: "owner", requestedAt: old, updatedAt: old,
      payload: { issueId: f.issueId, commentId: queuedBefore!.id, mutation: "comment",
        _paperclipWakeContext: { issueId: f.issueId, commentId: queuedBefore!.id, wakeCommentId: queuedBefore!.id,
          wakeCommentIds: [queuedBefore!.id], wakeReason: "issue_commented" } },
    });
    const [afterStop] = await db.insert(issueComments).values({ companyId: f.companyId, issueId: f.issueId,
      authorType: "user", authorUserId: "owner", body: "Please continue" }).returning();
    await f.heartbeat.wakeup(f.ownerAgentId, {
      source: "automation", triggerDetail: "system", reason: "issue_commented",
      payload: { issueId: f.issueId, commentId: afterStop!.id, mutation: "comment" },
      requestedByActorType: "user", requestedByActorId: "owner",
      contextSnapshot: { issueId: f.issueId, taskId: f.issueId, commentId: afterStop!.id, wakeCommentId: afterStop!.id,
        wakeReason: "issue_commented", source: "issue.comment" },
    });
    const [admittedAfterStop] = await db.select().from(agentWakeupRequests).where(and(
      eq(agentWakeupRequests.companyId, f.companyId), eq(agentWakeupRequests.status, "deferred_issue_execution"),
      sql`${agentWakeupRequests.payload}->'executionWait' is not null`));
    expect(admittedAfterStop).toBeDefined();

    await stopProcess(f.child);
    await f.heartbeat.resumeQueuedRuns();

    const promoted = await readWake(admittedAfterStop!.id);
    expect(promoted.status).not.toBe("deferred_issue_execution");
    expect(promoted.runId).not.toBeNull();
    expect(await readWake(queuedBeforeStopWakeId)).toMatchObject({ status: "deferred_issue_execution", runId: null });
  }, 30_000);
});
