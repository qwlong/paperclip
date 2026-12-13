/**
 * The platform's unblock request: when an issue enters `blocked`, the
 * platform wakes the agent its unblock descriptor names
 * (deliverAgentUnblockNotification). Dependency gates hold the issue's own
 * work until blockers resolve, and blockers-resolved wakes only reach the
 * assignee, so this one request (and the retries of its run) must pass them
 * for the rest of that blocked episode. Any other wake of the named agent
 * gets no exemption.
 */
export type UnblockRequestScope = {
  issueId: string;
  blockedTransitionAt: string;
  action: string;
};

type UnblockIssueRow = {
  id: string;
  status: string | null;
  assigneeAgentId: string | null;
  unblockDescriptor: unknown;
  blockedTransitionAt: Date | null;
};

/**
 * Admits a wake at enqueue. Public wake endpoints let callers pick any
 * source and reason but always record them as the requesting agent or user,
 * so only a server-originated wake reaches the scope.
 */
export function admitUnblockRequest(input: {
  agentId: string;
  wake: { source: string; reason: string | null; requestedByActorType: string | null | undefined };
  issue: UnblockIssueRow;
}): UnblockRequestScope | null {
  const { wake, issue } = input;
  if (wake.source !== "automation" || wake.reason !== "issue_unblock_requested") return null;
  if (wake.requestedByActorType === "agent" || wake.requestedByActorType === "user") return null;
  const action = namedUnblockAction(input.agentId, issue);
  if (action === null || !issue.blockedTransitionAt) return null;
  return { issueId: issue.id, blockedTransitionAt: issue.blockedTransitionAt.toISOString(), action };
}

/** Whether a run's admitted scope still matches the issue's current blocked episode. */
export function holdsUnblockRequest(input: {
  agentId: string;
  scope: unknown;
  issue: UnblockIssueRow;
}): boolean {
  const scope = input.scope;
  if (!scope || typeof scope !== "object") return false;
  const { issueId, blockedTransitionAt } = scope as Partial<UnblockRequestScope>;
  if (issueId !== input.issue.id) return false;
  if (!input.issue.blockedTransitionAt) return false;
  if (blockedTransitionAt !== input.issue.blockedTransitionAt.toISOString()) return false;
  return namedUnblockAction(input.agentId, input.issue) !== null;
}

function namedUnblockAction(agentId: string, issue: UnblockIssueRow): string | null {
  if (issue.status !== "blocked") return null;
  if (issue.assigneeAgentId === agentId) return null;
  const descriptor = issue.unblockDescriptor;
  if (!descriptor || typeof descriptor !== "object") return null;
  const { owner, action } = descriptor as { owner?: unknown; action?: unknown };
  if (!owner || typeof owner !== "object") return null;
  if ((owner as { agentId?: unknown }).agentId !== agentId) return null;
  return typeof action === "string" ? action : null;
}
