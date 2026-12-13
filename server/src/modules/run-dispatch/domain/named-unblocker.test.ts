import { describe, expect, it } from "vitest";
import { isNamedUnblocker } from "./named-unblocker.js";

const UNBLOCKER = "agent-unblocker";
const ASSIGNEE = "agent-assignee";

function input(overrides: Partial<Parameters<typeof isNamedUnblocker>[0]> = {}) {
  return {
    agentId: UNBLOCKER,
    issueStatus: "blocked",
    issueAssigneeAgentId: ASSIGNEE,
    unblockDescriptor: { owner: { agentId: UNBLOCKER }, action: "Approve the release" },
    ...overrides,
  };
}

describe("isNamedUnblocker", () => {
  it.each([
    ["another agent owns the issue", input()],
    ["the issue has no assignee", input({ issueAssigneeAgentId: null })],
  ])("admits the agent a blocked issue names to unblock it when %s", (_name, facts) => {
    expect(facts.issueStatus).toBe("blocked");
    expect(isNamedUnblocker(facts)).toBe(true);
  });

  it.each([
    ["the named unblocker is the assignee, whom blockers-resolved wakes", input({ issueAssigneeAgentId: UNBLOCKER })],
    ["the issue names a different agent", input({ agentId: "agent-other" })],
    ["the issue names the board", input({ unblockDescriptor: { owner: "board", action: "Decide" } })],
    ["the issue names a user", input({ unblockDescriptor: { owner: { userId: UNBLOCKER }, action: "Decide" } })],
    ["the issue is no longer blocked", input({ issueStatus: "in_progress" })],
    ["the issue names no one", input({ unblockDescriptor: null })],
    ["the stored descriptor has no owner", input({ unblockDescriptor: { action: "Decide" } })],
    ["the stored descriptor is not an object", input({ unblockDescriptor: "agent-unblocker" })],
    ["the owner agent id is not a string", input({ unblockDescriptor: { owner: { agentId: 7 }, action: "Decide" } })],
  ])("does not admit the agent when %s", (_name, facts) => {
    expect(isNamedUnblocker(facts)).toBe(false);
  });
});
