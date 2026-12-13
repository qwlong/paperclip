import { describe, expect, it } from "vitest";
import { admitUnblockRequest, holdsUnblockRequest } from "./unblock-request.js";

const UNBLOCKER = "agent-unblocker";
const ASSIGNEE = "agent-assignee";
const BLOCKED_AT = new Date("2026-12-13T07:00:00.000Z");
const ACTION = "Approve or return the release";

function issue(overrides: Partial<Parameters<typeof admitUnblockRequest>[0]["issue"]> = {}) {
  return {
    id: "issue-1",
    status: "blocked",
    assigneeAgentId: ASSIGNEE,
    unblockDescriptor: { owner: { agentId: UNBLOCKER }, action: ACTION },
    blockedTransitionAt: BLOCKED_AT,
    ...overrides,
  };
}

const PLATFORM_WAKE = { source: "automation", reason: "issue_unblock_requested", requestedByActorType: null };

function admit(overrides: { agentId?: string; wake?: Partial<typeof PLATFORM_WAKE> | Record<string, unknown>; issue?: ReturnType<typeof issue> } = {}) {
  return admitUnblockRequest({
    agentId: overrides.agentId ?? UNBLOCKER,
    wake: { ...PLATFORM_WAKE, ...(overrides.wake ?? {}) } as Parameters<typeof admitUnblockRequest>[0]["wake"],
    issue: overrides.issue ?? issue(),
  });
}

const SCOPE = { issueId: "issue-1", blockedTransitionAt: BLOCKED_AT.toISOString(), action: ACTION };

describe("admitUnblockRequest", () => {
  it.each([
    ["another agent owns the issue", issue()],
    ["the issue has no assignee", issue({ assigneeAgentId: null })],
  ])("admits the platform's unblock request to the agent the blocked issue names when %s", (_name, row) => {
    expect(row.status).toBe("blocked");
    expect(admit({ issue: row })).toEqual(SCOPE);
  });

  it.each([
    ["it is a timer wake", { source: "timer", reason: "heartbeat_timer" }],
    ["it is an on-demand wake", { source: "on_demand", reason: "manual" }],
    ["an automation wake gives another reason", { reason: "issue_blockers_resolved" }],
    ["a wake from another source reuses the reason", { source: "on_demand" }],
    ["an agent requested it through the API", { requestedByActorType: "agent" }],
    ["a user requested it through the API", { requestedByActorType: "user" }],
  ])("does not admit the wake when %s", (_name, wake) => {
    expect(admit({ wake })).toBeNull();
  });

  it.each([
    ["the named unblocker is the assignee, whom blockers-resolved wakes", issue({ assigneeAgentId: UNBLOCKER })],
    ["the issue names the board", issue({ unblockDescriptor: { owner: "board", action: ACTION } })],
    ["the issue names a user", issue({ unblockDescriptor: { owner: { userId: UNBLOCKER }, action: ACTION } })],
    ["the issue is no longer blocked", issue({ status: "in_progress" })],
    ["the issue names no one", issue({ unblockDescriptor: null })],
    ["the stored descriptor has no owner", issue({ unblockDescriptor: { action: ACTION } })],
    ["the stored descriptor is not an object", issue({ unblockDescriptor: UNBLOCKER })],
    ["the owner agent id is not a string", issue({ unblockDescriptor: { owner: { agentId: 7 }, action: ACTION } })],
    ["the action is not a string", issue({ unblockDescriptor: { owner: { agentId: UNBLOCKER }, action: 7 } })],
    ["the blocked transition time is unknown", issue({ blockedTransitionAt: null })],
  ])("does not admit the platform's wake when %s", (_name, row) => {
    expect(admit({ issue: row })).toBeNull();
  });

  it("does not admit an agent the issue does not name", () => {
    expect(admit({ agentId: "agent-other" })).toBeNull();
  });
});

describe("holdsUnblockRequest", () => {
  function holds(overrides: { agentId?: string; scope?: unknown; issue?: ReturnType<typeof issue> } = {}) {
    return holdsUnblockRequest({
      agentId: overrides.agentId ?? UNBLOCKER,
      scope: "scope" in overrides ? overrides.scope : SCOPE,
      issue: overrides.issue ?? issue(),
    });
  }

  it("holds while the issue is still blocked in the same episode and names the agent", () => {
    expect(holds()).toBe(true);
    expect(holds({ issue: issue({ assigneeAgentId: null }) })).toBe(true);
  });

  it.each([
    ["the run has no scope", undefined],
    ["the scope is not an object", "issue-1"],
    ["the scope is for another issue", { ...SCOPE, issueId: "issue-2" }],
    ["the scope has no blocked transition time", { ...SCOPE, blockedTransitionAt: 7 }],
  ])("does not hold when %s", (_name, scope) => {
    expect(holds({ scope })).toBe(false);
  });

  it.each([
    ["the issue was blocked again since", issue({ blockedTransitionAt: new Date("2026-12-13T08:00:00.000Z") })],
    ["the issue now names another agent", issue({ unblockDescriptor: { owner: { agentId: "agent-other" }, action: ACTION } })],
    ["the issue left blocked", issue({ status: "todo", unblockDescriptor: null })],
    ["the agent became the assignee", issue({ assigneeAgentId: UNBLOCKER })],
  ])("does not hold when %s", (_name, row) => {
    expect(holds({ issue: row })).toBe(false);
  });

  it("does not hold a scope without a blocked transition time on an issue without one", () => {
    const { blockedTransitionAt: _omitted, ...scope } = SCOPE;
    expect(holds({ scope, issue: issue({ blockedTransitionAt: null }) })).toBe(false);
  });

  it("does not hold for another agent", () => {
    expect(holds({ agentId: "agent-other" })).toBe(false);
  });
});
