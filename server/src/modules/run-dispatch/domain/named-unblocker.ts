/**
 * Whether an agent is the one a blocked issue names to clear its blocker
 * while someone else (or no one) owns the issue.
 *
 * Dependency gates hold an issue's work until its blockers resolve, and the
 * blockers-resolved wake only reaches the assignee. The named unblocker is
 * the agent that blocked state is waiting on, so gates admit its wakes.
 */
export function isNamedUnblocker(input: {
  agentId: string;
  issueStatus: string | null;
  issueAssigneeAgentId: string | null;
  unblockDescriptor: unknown;
}): boolean {
  if (input.issueStatus !== "blocked") return false;
  if (input.issueAssigneeAgentId === input.agentId) return false;
  return namedUnblockerAgentId(input.unblockDescriptor) === input.agentId;
}

function namedUnblockerAgentId(descriptor: unknown): string | null {
  if (!descriptor || typeof descriptor !== "object") return null;
  const owner = (descriptor as { owner?: unknown }).owner;
  if (!owner || typeof owner !== "object") return null;
  const agentId = (owner as { agentId?: unknown }).agentId;
  return typeof agentId === "string" ? agentId : null;
}
