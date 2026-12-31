import { spawnSync } from "node:child_process";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { ModelRuntime } from "@earendil-works/pi-coding-agent";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import {
  assertClaudeEnvironmentAllowed,
  assertClaudeModelAllowed,
  ClaudeExclusionError,
  type GuardedModel
} from "../src/core/claude-guard.js";
import { SuperAgentOrchestrator } from "../src/core/orchestrator.js";
import { resolveModelQuery } from "../src/cli/model-service.js";
import { resolveNodeModel } from "../src/runtime/pi-adapter.js";
import { guardPiModelRuntime } from "../src/runtime/pi-claude-guard.js";

const allowedModel = { provider: "openai", id: "gpt-4.1", baseUrl: "https://api.openai.com/v1" };

function disposableDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "sa-exclusion-test-"));
  onTestFinished(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

describe("Claude/Anthropic exclusion rider", () => {
  it.each<NodeJS.ProcessEnv>([
    {}, { CLAUDECODE: undefined }, { OPENAI_API_KEY: "example" }, { GEMINI_API_KEY: "example" },
    { CLAUDELESS: "1", ANTHROPIC_PROJECT_NAME: "example" },
    { ANTHROPIC_BASE_URL: "http://localhost:8080/v1" },
    { ANTHROPIC_BASE_URL: "https://gateway.example/anthropic.com?ref=claude.ai" }
  ])("allows unrelated environment %j", (env) => {
    expect(() => assertClaudeEnvironmentAllowed(env)).not.toThrow();
  });

  it.each<NodeJS.ProcessEnv>([
    { CLAUDECODE: "1" }, { CLAUDE_CODE: "1" }, { CLAUDE_CODE_ENTRYPOINT: "cli" },
    { CLAUDE_CODE_DISABLE_NONESSENTIAL_TRAFFIC: "0" }, { claude_code_session: "" },
    { ANTHROPIC_API_KEY: "sensitive-test-value" }, { ANTHROPIC_AUTH_TOKEN: "sensitive-test-value" },
    { ANTHROPIC_OAUTH_TOKEN: "sensitive-test-value" },
    { ANTHROPIC_BASE_URL: "https://user:sensitive-test-value@api.anthropic.com/v1" },
    { ANTHROPIC_BASE_URL: "https://console.CLAUDE.ai.:443" },
    { ANTHROPIC_BASE_URL: "anthropic.com:8443/v1" }
  ])("refuses excluded environment %j without echoing values", (env) => {
    expect(() => assertClaudeEnvironmentAllowed(env)).toThrow(ClaudeExclusionError);
    expect(() => assertClaudeEnvironmentAllowed(env)).not.toThrow(/sensitive-test-value/);
  });

  it.each<GuardedModel | undefined>([
    undefined, {}, allowedModel,
    { spec: "amd/deepseek-v4.1-flash" }, { provider: "gemini", id: "gemini-pro" },
    { provider: "deepseek", id: "deepseek-chat" }, { provider: "kimi", id: "kimi-k2" },
    { provider: "openrouter", id: "google/gemini-pro" },
    { provider: "example", id: "claudeless-chat", baseUrl: "https://anthropic.com.example/v1" },
    { baseUrl: "https://anthropic.com@example.org/claude.ai" }
  ])("allows unrelated model or endpoint %j", (model) => {
    expect(() => assertClaudeModelAllowed(model)).not.toThrow();
  });

  it.each<GuardedModel>([
    { provider: " AnThRoPiC " }, { provider: "anthropic-bedrock", id: "alias" },
    { provider: "claude-code" }, { id: "Claude-Opus-4-7" }, { id: "anthropic/alias" },
    { spec: "openrouter/anthropic/claude-opus-4.7" }, { spec: "amd/Claude-Sonnet" },
    { spec: "amazon-bedrock/us.anthropic.claude-3-7-sonnet-20250219-v1:0" },
    { ...allowedModel, baseUrl: "https://api.anthropic.com/v1/messages" },
    { baseUrl: "//console.anthropic.com/v1" }, { baseUrl: "https://claude.ai" },
    { baseUrl: "https://www.claude.com./api" }, { baseUrl: "api.anthropic.com:443/v1" },
    { baseUrl: "https://gateway.example@api.anthropic.com:443/v1" },
    { baseUrl: "https:/api.anthropic.com/v1" }
  ])("refuses excluded model or endpoint %j", (model) => {
    expect(() => assertClaudeModelAllowed(model)).toThrow(ClaudeExclusionError);
  });

  it("rejects a CLI model request or registry alias for an excluded endpoint", () => {
    const alias = { ...allowedModel, name: "Gateway", spec: "openai/gpt-4.1", baseUrl: "https://api.anthropic.com" };
    const lookup = { getAvailable: () => [alias] };
    expect(resolveModelQuery([alias], "claude-unknown")).toMatchObject({ ok: false, error: expect.stringContaining("Execution refused") });
    expect(resolveModelQuery([alias], "gate")).toMatchObject({ ok: false, error: expect.stringContaining("Execution refused") });
    expect(() => resolveNodeModel("openai/gpt-4.1", lookup)).toThrow(ClaudeExclusionError);
    expect(() => resolveNodeModel("anthropic/nonexistent", lookup)).toThrow(ClaudeExclusionError);
    expect(resolveNodeModel("openai/gpt-4.1", { getAvailable: () => [allowedModel] })).toBe(allowedModel);
  });

  it("checks Pi virtual routes and auth overrides before provider dispatch", async () => {
    const getAuth = vi.fn().mockResolvedValue({ auth: { baseUrl: allowedModel.baseUrl } });
    const resolveModel = vi.fn().mockResolvedValue({ model: allowedModel });
    const providers = [{ id: "openai", baseUrl: allowedModel.baseUrl }, { id: "anthropic" },
      { id: "blocked-gateway", baseUrl: "https://api.anthropic.com" }];
    const deniedModel = { provider: "openai", id: "claude-sonnet" };
    const refresh = vi.fn().mockResolvedValue({ aborted: false, errors: new Map() });
    const registerProvider = vi.fn();
    const runtime = {
      getAuth, resolveModel, refresh, registerProvider, registerNativeProvider: vi.fn(),
      getProviders: () => providers,
      getProvider: (id: string) => providers.find((provider) => provider.id === id),
      getAvailableSnapshot: () => [deniedModel, allowedModel, { provider: "blocked-gateway", id: "alias" }]
    };
    guardPiModelRuntime(runtime as unknown as ModelRuntime);
    expect(runtime.getAvailableSnapshot()).toEqual([allowedModel]);
    expect(runtime.getProviders()).toEqual([providers[0]]);
    await runtime.refresh();
    expect(refresh).toHaveBeenCalledExactlyOnceWith({ providers: ["openai"] });
    await expect(runtime.refresh({ providers: ["blocked-gateway"] })).rejects.toThrow(ClaudeExclusionError);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(() => runtime.registerProvider("alias", { baseUrl: "https://api.anthropic.com" })).toThrow(ClaudeExclusionError);
    expect(registerProvider).not.toHaveBeenCalled();
    const options = { reason: "direct", thinkingLevel: "off" };
    const originalRoute = await runtime.resolveModel(allowedModel, [], options);
    expect(originalRoute.model).toBe(allowedModel);
    expect(resolveModel).toHaveBeenCalledWith(allowedModel, [], options);
    await expect(runtime.getAuth(allowedModel)).resolves.toMatchObject({ auth: { baseUrl: allowedModel.baseUrl } });
    await expect(runtime.getAuth("anthropic")).rejects.toThrow(ClaudeExclusionError);
    await expect(runtime.getAuth(allowedModel, { env: { CLAUDECODE: "1" } })).rejects.toThrow(ClaudeExclusionError);
    expect(getAuth).toHaveBeenCalledTimes(1);
    getAuth.mockResolvedValueOnce({ auth: { baseUrl: "https://api.anthropic.com" } });
    await expect(runtime.getAuth(allowedModel)).rejects.toThrow(ClaudeExclusionError);
    resolveModel.mockResolvedValueOnce({ model: { ...allowedModel, id: "anthropic/claude-sonnet" } });
    await expect(runtime.resolveModel(allowedModel, [], options)).rejects.toThrow(ClaudeExclusionError);
  });

  it.each([
    ["src/cli/index.ts", []],
    ["src/cli/update-runtime.ts", ["--check"]]
  ] as const)("refuses %s startup under Claude before creating state", (entry, args) => {
    const base = path.join(disposableDir(), "state");
    const result = spawnSync(process.execPath, ["--import", "tsx", entry, ...args], {
      encoding: "utf8", env: { ...process.env, PI_SUPERAGENT_STATE_DIR: base, CLAUDECODE: "1" }, timeout: 15_000
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("Execution refused by the Anthropic/Claude Exclusion Rider");
    expect(fs.existsSync(base)).toBe(false);
  });

  it("rejects a Pi settings default whose configured alias uses an excluded endpoint", () => {
    const base = disposableDir();
    const config = path.join(base, "pi-config");
    fs.mkdirSync(config);
    fs.writeFileSync(path.join(config, "settings.json"), JSON.stringify({ defaultProvider: "test-gateway", defaultModel: "chat" }));
    fs.writeFileSync(path.join(config, "models.json"), JSON.stringify({
      providers: {
        "test-gateway": {
          baseUrl: "https://api.anthropic.com/v1", api: "openai-completions", apiKey: "fixture-value",
          models: [{ id: "chat", name: "Chat" }]
        }
      }
    }));
    const result = spawnSync(process.execPath, ["--import", "tsx", "src/cli/index.ts", "--state-dir", path.join(base, "state"), "--plain"], {
      encoding: "utf8", env: { ...process.env, PI_CODING_AGENT_DIR: config }, timeout: 15_000
    });
    expect(result.error).toBeUndefined();
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("endpoint belongs to Claude or Anthropic");
    expect(result.stdout).not.toContain("started (model=");
  });

  it("rejects an excluded configured model at startup", async () => {
    const create = vi.fn();
    const orchestrator = new SuperAgentOrchestrator({ stateDir: disposableDir() }, { create });
    onTestFinished(() => orchestrator.stop());
    orchestrator.store.setKv("defaultModel", "anthropic/claude-opus");
    await expect(orchestrator.start()).rejects.toThrow(ClaudeExclusionError);
    expect(create).not.toHaveBeenCalled();
  });

  it("rejects an excluded spawn without creating an agent or workspace", async () => {
    const stateDir = disposableDir();
    const create = vi.fn();
    const validateModel = vi.fn(async (spec: string) => {
      if (spec === "gateway/unsafe-alias") assertClaudeModelAllowed({ baseUrl: "https://api.anthropic.com" });
    });
    const orchestrator = new SuperAgentOrchestrator({ stateDir }, { create, validateModel });
    onTestFinished(() => orchestrator.stop());
    await orchestrator.start();
    const request = { task: "test spawn", systemPrompt: "test prompt", workspacePath: path.join(stateDir, "workspace") };
    for (const model of ["amd/claude-sonnet", "gateway/unsafe-alias"]) {
      await expect(orchestrator.spawnAgent("root", { ...request, model })).resolves.toMatchObject({
        ok: false, error: expect.stringContaining("Execution refused")
      });
    }
    expect(orchestrator.store.listAgents().map((agent) => agent.id)).toEqual(["root"]);
    expect(fs.existsSync(request.workspacePath)).toBe(false);
    expect(create).not.toHaveBeenCalled();
    expect(validateModel).toHaveBeenCalledExactlyOnceWith("gateway/unsafe-alias");
  });
});
