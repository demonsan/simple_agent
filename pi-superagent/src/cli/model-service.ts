import {
  getAgentDir,
  ModelRegistry,
  type ModelRuntime,
  SettingsManager
} from "@earendil-works/pi-coding-agent";
import { assertClaudeEnvironmentAllowed, assertClaudeModelAllowed, ClaudeExclusionError, getClaudeModelExclusion } from "../core/claude-guard.js";
import type { SuperAgentOrchestrator } from "../core/orchestrator.js";
import { assertPiModelAllowed, createGuardedPiModelRuntime } from "../runtime/pi-claude-guard.js";

export interface PiModelInfo {
  provider: string;
  id: string;
  name: string;
  /** Canonical "provider/id" identifier */
  spec: string;
  baseUrl?: string;
}

export function filterModelsByEnabledPatterns(
  models: readonly PiModelInfo[],
  patterns: readonly string[] | undefined
): PiModelInfo[] {
  const matchers = (patterns ?? []).map((pattern) => {
    const glob = pattern.replace(/:(off|minimal|low|medium|high|xhigh|max)$/i, "");
    const escaped = glob.replace(/[.+^${}()|[\]\\]/g, "\\$&");
    const regex = new RegExp(`^${escaped.replace(/\*/g, ".*").replace(/\?/g, ".")}$`, "i");
    return (m: PiModelInfo) => regex.test(m.spec) || (!glob.includes("/") && regex.test(m.id));
  });
  const seen = new Set<string>();
  return models.filter((m) => {
    const key = m.spec.toLowerCase();
    if (seen.has(key) || (matchers.length && !matchers.some((matches) => matches(m)))) return false;
    seen.add(key);
    return true;
  });
}

export interface ActiveModelInfo {
  spec: string;
  provider?: string;
  id?: string;
  source: "override" | "settings" | "first_available" | "unset";
}

export interface ModelService {
  listAvailableModels(): PiModelInfo[];
  getActiveModel(): ActiveModelInfo;
  selectModel(query: string): Promise<{ ok: true; model: PiModelInfo } | { ok: false; error: string }>;
  refresh(): Promise<void>;
}

/**
 * Resolves a user-supplied model query ("provider/id" or "id") against Pi Runtime's available models.
 */
export function resolveModelQuery(
  models: readonly PiModelInfo[],
  rawQuery: string
): { ok: true; model: PiModelInfo } | { ok: false; error: string } {
  const query = rawQuery.trim();
  if (!query) {
    return { ok: false, error: "Please provide a model name (e.g. /model provider/model-id)." };
  }
  const exclusion = getClaudeModelExclusion({ spec: query });
  if (exclusion) return { ok: false, error: exclusion.message };
  const select = (model: PiModelInfo) => {
    const blocked = getClaudeModelExclusion(model);
    return blocked ? { ok: false as const, error: blocked.message } : { ok: true as const, model };
  };
  const lower = query.toLowerCase();

  // 1. Exact canonical spec match ("provider/id")
  const exactSpec = models.find((m) => m.spec.toLowerCase() === lower);
  if (exactSpec) return select(exactSpec);

  // 2. Exact model id match
  const exactIdMatches = models.filter((m) => m.id.toLowerCase() === lower);
  if (exactIdMatches.length === 1) return select(exactIdMatches[0]);
  if (exactIdMatches.length > 1) {
    return {
      ok: false,
      error: `Ambiguous model '${query}'. Matches: ${exactIdMatches.map((m) => m.spec).join(", ")}. Specify provider/model.`
    };
  }

  // 3. Unique substring match on spec or name
  const partialMatches = models.filter(
    (m) => m.spec.toLowerCase().includes(lower) || m.name.toLowerCase().includes(lower)
  );
  if (partialMatches.length === 1) return select(partialMatches[0]);
  if (partialMatches.length > 1) {
    return {
      ok: false,
      error: `Multiple models match '${query}': ${partialMatches.slice(0, 6).map((m) => m.spec).join(", ")}.`
    };
  }

  const availableList =
    models.length > 0
      ? ` Available Pi Runtime models: ${models.slice(0, 8).map((m) => m.spec).join(", ")}${models.length > 8 ? ` (+${models.length - 8} more)` : ""}`
      : " No configured models found in Pi Runtime.";
  return {
    ok: false,
    error: `Model '${query}' not found in Pi Runtime registry.${availableList}`
  };
}

/**
 * Bridges pi-superagent's CLI/TUI directly to Pi Runtime's ModelRegistry and SettingsManager.
 * Models are always sourced from Pi Runtime (never hardcoded or separately configured).
 */
export async function createPiModelService(
  orchestrator: SuperAgentOrchestrator,
  cwd = process.cwd()
): Promise<ModelService> {
  assertClaudeEnvironmentAllowed();
  const agentDir = getAgentDir();
  let runtime: ModelRuntime | undefined;
  let registry: ModelRegistry | undefined;
  let availableModels: PiModelInfo[] = [];

  function readSettings(): SettingsManager | undefined {
    try {
      return SettingsManager.create(cwd, agentDir);
    } catch {
      return undefined;
    }
  }

  const loadFromRegistry = () => {
    const models = (registry?.getAvailable() ?? []).map((m) => ({
      provider: m.provider,
      id: m.id,
      name: m.name || m.id,
      spec: `${m.provider}/${m.id}`
    }));
    availableModels = filterModelsByEnabledPatterns(models, readSettings()?.getEnabledModels());
  };

  const settings = readSettings();
  const defaultProvider = settings?.getDefaultProvider();
  const defaultModel = settings?.getDefaultModel();
  assertClaudeModelAllowed({ provider: defaultProvider, id: defaultModel });
  const storedSpec = orchestrator.store.getKv<string>("defaultModel");
  assertClaudeModelAllowed({ spec: storedSpec });

  try {
    runtime = await createGuardedPiModelRuntime();
    registry = new ModelRegistry(runtime);
    loadFromRegistry();
  } catch (error) {
    if (error instanceof ClaudeExclusionError) throw error;
    // Gracefully degrade if Pi runtime models/auth cannot be loaded (e.g. offline/unconfigured)
    availableModels = [];
  }

  try {
    if (runtime) {
      assertPiModelAllowed(runtime, { provider: defaultProvider, id: defaultModel });
      if (defaultProvider && defaultModel) assertPiModelAllowed(runtime, registry?.find(defaultProvider, defaultModel));
      if (storedSpec) {
        const candidates = registry?.getAll() ?? [];
        const spec = storedSpec.toLowerCase();
        assertPiModelAllowed(runtime, candidates.find((model) =>
          `${model.provider}/${model.id}`.toLowerCase() === spec || model.id.toLowerCase() === spec));
      }
    }
  } catch (error) {
    await runtime?.dispose();
    throw error;
  }

  return {
    listAvailableModels(): PiModelInfo[] {
      return availableModels;
    },

    getActiveModel(): ActiveModelInfo {
      // 1. Check pi-superagent store override set via /model
      const storedSpec = orchestrator.store.getKv<string>("defaultModel");
      if (storedSpec) {
        const slashIdx = storedSpec.indexOf("/");
        if (slashIdx > 0) {
          return {
            spec: storedSpec,
            provider: storedSpec.slice(0, slashIdx),
            id: storedSpec.slice(slashIdx + 1),
            source: "override"
          };
        }
        return { spec: storedSpec, id: storedSpec, source: "override" };
      }

      // 2. Check Pi Runtime's SettingsManager default model/provider
      const sm = readSettings();
      const defaultProvider = sm?.getDefaultProvider();
      const defaultModel = sm?.getDefaultModel();
      if (defaultModel) {
        const spec = defaultProvider ? `${defaultProvider}/${defaultModel}` : defaultModel;
        return {
          spec,
          provider: defaultProvider,
          id: defaultModel,
          source: "settings"
        };
      }

      // 3. Fallback to first available Pi Runtime model (matches createAgentSession behavior)
      if (availableModels.length > 0) {
        const first = availableModels[0];
        return {
          spec: first.spec,
          provider: first.provider,
          id: first.id,
          source: "first_available"
        };
      }

      return { spec: "(unset)", source: "unset" };
    },

    async selectModel(query: string): Promise<{ ok: true; model: PiModelInfo } | { ok: false; error: string }> {
      assertClaudeEnvironmentAllowed();
      const lower = query.trim().toLowerCase();
      const candidates = registry?.getAll() ?? [];
      const exact = candidates.find((model) => `${model.provider}/${model.id}`.toLowerCase() === lower) ??
        (!availableModels.some((model) => model.id.toLowerCase() === lower)
          ? candidates.find((model) => model.id.toLowerCase() === lower) : undefined);
      const resolved = resolveModelQuery(availableModels, query);
      try {
        if (runtime) assertPiModelAllowed(runtime, exact);
        if (runtime && resolved.ok) {
          const target = registry?.find(resolved.model.provider, resolved.model.id);
          assertPiModelAllowed(runtime, target);
          // OAuth can supply a different endpoint from the catalog entry. Avoid running
          // configured API-key commands just to update a selection.
          if (target && runtime.isUsingOAuth(target.provider)) await runtime.getAuth(target);
        }
      } catch (error) {
        if (error instanceof ClaudeExclusionError) return { ok: false, error: error.message };
        // Ordinary auth errors still surface through the usual request path.
      }
      if (!resolved.ok) return resolved;

      const { model } = resolved;

      // Persist in Pi Runtime's SettingsManager so newly spawned Pi AgentSessions pick it up
      const sm = readSettings();
      if (sm) {
        sm.setDefaultModelAndProvider(model.provider, model.id);
        await sm.flush();
      }

      // Persist in orchestrator store & root agent record
      orchestrator.store.setKv("defaultModel", model.spec);
      const root = orchestrator.store.getAgent("root");
      if (root) {
        root.model = model.spec;
        orchestrator.store.saveAgent(root);
      }

      return { ok: true, model };
    },

    async refresh(): Promise<void> {
      if (!registry) return;
      let refreshed: ModelRuntime | undefined;
      try {
        // Read models.json into a fresh guarded runtime so new providers are also checked.
        refreshed = await createGuardedPiModelRuntime({ refresh: false });
        await refreshed.refresh();
        const previous = runtime;
        runtime = refreshed;
        registry = new ModelRegistry(refreshed);
        refreshed = undefined;
        loadFromRegistry();
        await previous?.dispose();
      } catch (error) {
        await refreshed?.dispose();
        if (error instanceof ClaudeExclusionError) throw error;
        // Keep last known snapshot on refresh failure.
      }
    }
  };
}
