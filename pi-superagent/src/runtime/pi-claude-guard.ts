import { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { assertClaudeEnvironmentAllowed, assertClaudeModelAllowed, getClaudeModelExclusion, type GuardedModel } from "../core/claude-guard.js";

function providerTarget(runtime: ModelRuntime, provider: string): GuardedModel {
  return { provider, baseUrl: runtime.getProvider(provider)?.baseUrl };
}

export function assertPiModelAllowed(runtime: ModelRuntime, model: GuardedModel | undefined): void {
  assertClaudeModelAllowed(model);
  if (model?.provider) assertClaudeModelAllowed(providerTarget(runtime, model.provider));
}

export async function createGuardedPiModelRuntime({ refresh = true } = {}): Promise<ModelRuntime> {
  assertClaudeEnvironmentAllowed();
  // Install the policy before any authenticated catalog discovery.
  const runtime = await ModelRuntime.create({ refreshOnCreate: false });
  guardPiModelRuntime(runtime);
  try {
    if (refresh) await runtime.refresh({ allowNetwork: false });
    return runtime;
  } catch (error) {
    await runtime.dispose();
    throw error;
  }
}

/** Guard discovery, automatic selection, virtual routes and request-time endpoint overrides. */
export function guardPiModelRuntime(runtime: ModelRuntime): void {
  const getProviders = runtime.getProviders.bind(runtime);
  runtime.getProviders = () => getProviders().filter(({ id }) => !getClaudeModelExclusion(providerTarget(runtime, id)));

  const getAvailableSnapshot = runtime.getAvailableSnapshot.bind(runtime);
  runtime.getAvailableSnapshot = () => getAvailableSnapshot().filter((model) =>
    !getClaudeModelExclusion(model) && !getClaudeModelExclusion(providerTarget(runtime, model.provider)));

  const refresh = runtime.refresh.bind(runtime);
  runtime.refresh = async (options = {}) => {
    assertClaudeEnvironmentAllowed();
    const providers = options.providers ?? runtime.getProviders().map(({ id }) => id);
    for (const id of providers) assertClaudeModelAllowed(providerTarget(runtime, id));
    return refresh({ ...options, providers });
  };

  const registerProvider = runtime.registerProvider.bind(runtime);
  runtime.registerProvider = (id, config) => {
    assertClaudeModelAllowed({ provider: id, baseUrl: config.baseUrl });
    registerProvider(id, config);
  };
  const registerNativeProvider = runtime.registerNativeProvider.bind(runtime);
  runtime.registerNativeProvider = (provider) => {
    assertClaudeModelAllowed({ provider: provider.id, baseUrl: provider.baseUrl });
    registerNativeProvider(provider);
  };
  const resolveModel = runtime.resolveModel.bind(runtime);
  runtime.resolveModel = async (...args) => {
    assertClaudeEnvironmentAllowed();
    assertPiModelAllowed(runtime, args[0]);
    const route = await resolveModel(...args);
    assertPiModelAllowed(runtime, route.model);
    return route;
  };

  const getAuth = runtime.getAuth.bind(runtime);
  runtime.getAuth = async (
    model: string | Parameters<ModelRuntime["getAuth"]>[0],
    options?: Parameters<ModelRuntime["getAuth"]>[1]
  ) => {
    assertClaudeEnvironmentAllowed();
    if (options?.env) assertClaudeEnvironmentAllowed(options.env);
    assertPiModelAllowed(runtime, typeof model === "string" ? { provider: model } : model);
    const result = typeof model === "string" ? await getAuth(model, options) : await getAuth(model, options);
    assertClaudeModelAllowed({ baseUrl: result?.auth.baseUrl });
    return result;
  };
}
