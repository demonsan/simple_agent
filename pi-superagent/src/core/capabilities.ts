import type { AgentBudget, AgentNode, Capabilities, WorkspaceMode } from "./model.js";

const WORKSPACE_RANK: Record<WorkspaceMode, number> = {
  none: 0,
  shared_ro: 1,
  inherit_parent: 2,
  isolated_worktree: 3
};

export interface AttenuationResult {
  capabilities: Capabilities;
  clamped: string[];
}

/**
 * Capability attenuation: a dynamically spawned child can never exceed
 * the capabilities granted to its parent (except a parent with canSpawnSuper
 * or canSpawnSub can grant workspace/coding tools if explicitly permitted by
 * its own allow-list, i.e., tools are intersected unless parent is root).
 */
export function attenuateCapabilities(
  parent: AgentNode,
  requested: Partial<Capabilities>,
  options?: { allowRootDelegation?: boolean }
): AttenuationResult {
  const clamped: string[] = [];
  const p = parent.capabilities;
  const isRoot = parent.parentId === null && (options?.allowRootDelegation ?? true);

  const clampBool = (field: keyof Capabilities, req: boolean | undefined, parentVal: boolean): boolean => {
    const desired = req ?? false;
    if (desired && !parentVal) {
      clamped.push(`${String(field)}: denied (parent lacks capability)`);
      return false;
    }
    return desired;
  };

  const canSpawnSuper = clampBool("canSpawnSuper", requested.canSpawnSuper, p.canSpawnSuper);
  const canSpawnSub = clampBool("canSpawnSub", requested.canSpawnSub, p.canSpawnSub);
  const canRoute = clampBool("canRoute", requested.canRoute, p.canRoute);
  const canTalkHuman = clampBool("canTalkHuman", requested.canTalkHuman, p.canTalkHuman);
  const canRegisterBlueprint = clampBool(
    "canRegisterBlueprint",
    requested.canRegisterBlueprint,
    p.canRegisterBlueprint
  );
  const canUpdatePolicy = clampBool("canUpdatePolicy", requested.canUpdatePolicy, p.canUpdatePolicy);
  const allowDockerSim = clampBool("allowDockerSim", requested.allowDockerSim, p.allowDockerSim);
  const parentMcp = p.enableMcp ?? true;
  const enableMcp = clampBool("enableMcp", requested.enableMcp ?? parentMcp, parentMcp);

  const additionalExtensionPaths = requested.additionalExtensionPaths
    ? isRoot
      ? Array.from(new Set(requested.additionalExtensionPaths))
      : requested.additionalExtensionPaths.filter((ext) =>
          (p.additionalExtensionPaths ?? []).includes(ext)
        )
    : p.additionalExtensionPaths;

  // Tools: root orchestrator intentionally doesn't hold edit/write itself so it stays a router,
  // but it is allowed to delegate coding tools to spawned teams when allowRootDelegation is true.
  const requestedTools = requested.tools ?? ["read", "grep", "find", "ls"];
  let tools: string[];
  if (isRoot) {
    tools = Array.from(new Set(requestedTools));
  } else {
    const parentSet = new Set(p.tools);
    tools = [];
    for (const t of new Set(requestedTools)) {
      if (parentSet.has(t)) {
        tools.push(t);
      } else {
        clamped.push(`tool:${t}: denied (not in parent tools)`);
      }
    }
  }

  let workspaceMode: WorkspaceMode = requested.workspaceMode ?? "none";
  if (!isRoot && WORKSPACE_RANK[workspaceMode] > WORKSPACE_RANK[p.workspaceMode]) {
    clamped.push(`workspaceMode:${workspaceMode}: clamped to ${p.workspaceMode}`);
    workspaceMode = p.workspaceMode;
  }

  return {
    capabilities: {
      canSpawnSuper,
      canSpawnSub,
      canRoute,
      canTalkHuman,
      canRegisterBlueprint,
      canUpdatePolicy,
      allowDockerSim,
      enableMcp,
      additionalExtensionPaths,
      tools,
      workspaceMode
    },
    clamped
  };
}

export function attenuateBudget(parent: AgentBudget, requested?: Partial<AgentBudget>): AgentBudget {
  return {
    maxDepth: Math.min(parent.maxDepth, requested?.maxDepth ?? parent.maxDepth),
    maxChildren: Math.min(parent.maxChildren, requested?.maxChildren ?? parent.maxChildren),
    timeoutMs: Math.min(parent.timeoutMs, requested?.timeoutMs ?? parent.timeoutMs)
  };
}

export interface BudgetCheckResult {
  ok: boolean;
  reason?: string;
}

export function validateSpawnBudget(
  parent: AgentNode,
  activeChildrenOfParent: number,
  totalActiveAgents: number,
  maxGlobalAgents: number,
  spawningSuper: boolean
): BudgetCheckResult {
  if (spawningSuper && !parent.capabilities.canSpawnSuper) {
    return { ok: false, reason: `Agent ${parent.id} does not have canSpawnSuper capability.` };
  }
  if (!spawningSuper && !parent.capabilities.canSpawnSub) {
    return { ok: false, reason: `Agent ${parent.id} does not have canSpawnSub capability.` };
  }
  if (parent.depth + 1 > parent.budget.maxDepth) {
    return {
      ok: false,
      reason: `Max agent depth (${parent.budget.maxDepth}) exceeded at depth ${parent.depth}.`
    };
  }
  if (activeChildrenOfParent >= parent.budget.maxChildren) {
    return {
      ok: false,
      reason: `Parent ${parent.id} reached maxChildren limit (${parent.budget.maxChildren}).`
    };
  }
  if (totalActiveAgents >= maxGlobalAgents) {
    return {
      ok: false,
      reason: `Global active agent limit (${maxGlobalAgents}) reached.`
    };
  }
  return { ok: true };
}
