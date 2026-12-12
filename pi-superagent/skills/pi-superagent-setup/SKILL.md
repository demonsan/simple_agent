---
name: pi-superagent-setup
description: Install and configure Pi (@earendil-works/pi-coding-agent), pi-superagent, and AMD LLM Gateway custom providers/models (~/.pi/agent/models.json and settings.json). Use when bootstrapping a new machine, setting up pi-superagent, or registering AMD Gateway models in Pi.
---

# pi-superagent + AMD LLM Gateway Setup

Follow this workflow step by step when installing or configuring **Pi** (`@earendil-works/pi-coding-agent`), **pi-superagent**, and **AMD LLM Gateway** custom providers/models on Linux.

> **Security rule**: Never hardcode real API keys, tokens, or secrets in `~/.pi/agent/models.json`, `settings.json`, or any tracked repository file. Always reference the environment variable `${AMD_LLM_API_KEY}`.

---

## 1. Environment & Prerequisites Check

Verify the following tools before installing:

```bash
# Node >= 22.19.0 is required for built-in node:sqlite.
# Note: bin/pi-superagent automatically prepends ~/.local/share/pi-node/current/bin if present.
node -v
git --version
command -v pi || echo "pi CLI not found in PATH"
command -v docker || echo "docker not found (optional, only needed for sa_sim_run)"
```

If `pi` is not yet installed globally, install `@earendil-works/pi-coding-agent` (or use the copy bundled with `pi-superagent/node_modules/.bin/pi`):

```bash
npm install -g @earendil-works/pi-coding-agent
```

---

## 2. Configure AMD LLM Gateway in Pi (`~/.pi/agent/models.json` & `settings.json`)

### 2.1 Export the AMD Gateway API Key

Ensure the user exports their key in `~/.bashrc` or `~/.zshrc` (do not commit the real key anywhere):

```bash
export AMD_LLM_API_KEY="YOUR_AMD_GATEWAY_API_KEY"
```

### 2.2 Write `~/.pi/agent/models.json`

Create `~/.pi/agent` if needed and merge/write `~/.pi/agent/models.json` with the AMD LLM Gateway providers:

```json
{
  "$schema": "https://pi.dev/schemas/models.schema.json",
  "providers": {
    "amd-gateway": {
      "name": "AMD LLM Gateway",
      "baseUrl": "https://llm-api.amd.com/Unified/v1",
      "api": "openai-completions",
      "apiKey": "placeholder",
      "headers": {
        "Ocp-Apim-Subscription-Key": "${AMD_LLM_API_KEY}"
      },
      "models": [
        {
          "id": "Claude-Opus-5-5",
          "name": "Claude Opus 5.5",
          "api": "anthropic-messages",
          "baseUrl": "https://llm-api.amd.com/Unified",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 1000000,
          "maxTokens": 128000,
          "cost": { "input": 4, "output": 20, "cacheRead": 0.2, "cacheWrite": 5 },
          "promptCache": { "short": 300, "long": 3600 },
          "compat": { "forceAdaptiveThinking": true, "supportsTemperature": false },
          "thinkingLevelMap": {
            "off": null,
            "minimal": null,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": "xhigh",
            "max": "max"
          }
        },
        {
          "id": "Claude-Sonnet-5-5",
          "name": "Claude Sonnet 5.5",
          "api": "anthropic-messages",
          "baseUrl": "https://llm-api.amd.com/Unified",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 1000000,
          "maxTokens": 128000,
          "cost": { "input": 2, "output": 10, "cacheRead": 0.1, "cacheWrite": 2.5 },
          "promptCache": { "short": 300, "long": 3600 },
          "compat": { "forceAdaptiveThinking": true, "supportsTemperature": false },
          "thinkingLevelMap": {
            "off": null,
            "minimal": null,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": "xhigh",
            "max": "max"
          }
        },
        {
          "id": "Claude-Fable-5-2",
          "name": "Claude Fable 5.2",
          "api": "anthropic-messages",
          "baseUrl": "https://llm-api.amd.com/Unified",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 1000000,
          "maxTokens": 128000,
          "cost": { "input": 8, "output": 40, "cacheRead": 0.2, "cacheWrite": 10 },
          "promptCache": { "short": 300, "long": 3600 },
          "compat": { "forceAdaptiveThinking": true },
          "thinkingLevelMap": {
            "off": null,
            "minimal": null,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": "xhigh",
            "max": "max"
          }
        },
        {
          "id": "GPT-6.2-Astra",
          "name": "GPT-6.2 Astra",
          "api": "openai-completions",
          "baseUrl": "https://llm-api.amd.com/Unified/v1",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 1050000,
          "maxTokens": 128000,
          "cost": { "input": 8, "output": 40, "cacheRead": 0.4, "cacheWrite": 10 },
          "compat": {
            "maxTokensField": "max_completion_tokens",
            "supportsDeveloperRole": true,
            "supportsReasoningEffort": true,
            "supportsStore": false
          },
          "thinkingLevelMap": {
            "off": null,
            "minimal": null,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": "xhigh",
            "max": "max"
          }
        },
        {
          "id": "GPT-6.2-Sol",
          "name": "GPT-6.2 Sol",
          "api": "openai-completions",
          "baseUrl": "https://llm-api.amd.com/Unified/v1",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 1050000,
          "maxTokens": 128000,
          "cost": {
            "input": 2,
            "output": 10,
            "cacheRead": 0.1,
            "cacheWrite": 2.5,
            "tiers": [
              { "inputTokensAbove": 272000, "input": 4, "output": 15, "cacheRead": 0.2, "cacheWrite": 5 }
            ]
          },
          "compat": {
            "maxTokensField": "max_completion_tokens",
            "supportsDeveloperRole": true,
            "supportsReasoningEffort": true,
            "supportsStore": false
          },
          "thinkingLevelMap": {
            "off": null,
            "minimal": null,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": "xhigh",
            "max": "max"
          }
        },
        {
          "id": "DeepSeek-V4.1-Flash",
          "name": "DeepSeek V4.1 Flash",
          "api": "openai-completions",
          "baseUrl": "https://llm-api.amd.com/Unified/v1",
          "reasoning": true,
          "input": ["text"],
          "contextWindow": 1000000,
          "maxTokens": 384000,
          "cost": { "input": 0.255, "output": 1.02, "cacheRead": 0.00544, "cacheWrite": 0 },
          "compat": {
            "requiresReasoningContentOnAssistantMessages": true,
            "supportsLongCacheRetention": false,
            "thinkingFormat": "openai"
          },
          "thinkingLevelMap": {
            "off": null,
            "minimal": null,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": null,
            "max": null
          }
        }
      ]
    },
    "amd-gemini-4-neon": {
      "name": "AMD Gateway · Gemini 4 Neon",
      "baseUrl": "https://llm-api.amd.com/Unified/v1",
      "api": "openai-completions",
      "apiKey": "placeholder",
      "headers": {
        "Ocp-Apim-Subscription-Key": "${AMD_LLM_API_KEY}"
      },
      "models": [
        {
          "id": "gemini-4-neon",
          "name": "Gemini 4 Neon",
          "reasoning": true,
          "input": ["text", "image"],
          "contextWindow": 1048576,
          "maxTokens": 65536,
          "cost": { "input": 3, "output": 15, "cacheRead": 0.15, "cacheWrite": 0 },
          "thinkingLevelMap": {
            "off": null,
            "minimal": null,
            "low": "low",
            "medium": "medium",
            "high": "high",
            "xhigh": "xhigh",
            "max": null
          }
        }
      ]
    }
  }
}
```

### 2.3 Write `~/.pi/agent/settings.json`

Set the default provider and model (and optional default thinking level):

```json
{
  "defaultProvider": "amd-gemini-4-neon",
  "defaultModel": "gemini-4-neon",
  "defaultThinkingLevel": "medium"
}
```

### 2.4 Known Gateway Caveats

- **`apiKey: "placeholder"` is intentional**: AMD LLM Gateway authenticates via the `Ocp-Apim-Subscription-Key` header (`${AMD_LLM_API_KEY}`), while Pi expects a non-empty `apiKey` field to mark the provider as configured.
- **Region / entitlement restrictions**: Depending on your network region or key entitlement, Anthropic/Claude models (`Claude-Opus-5-5`, `Claude-Sonnet-5-5`, `Claude-Fable-5-2`) may return a region-blocked or forbidden error. If that happens, switch to `amd-gemini-4-neon/gemini-4-neon`, `amd-gateway/GPT-6.2-Astra`, `amd-gateway/GPT-6.2-Sol`, or `amd-gateway/DeepSeek-V4.1-Flash` using `/model`.
- **Anthropic vs OpenAI base URL**: Note that `anthropic-messages` models use `https://llm-api.amd.com/Unified` (no `/v1`), whereas `openai-completions` models use `https://llm-api.amd.com/Unified/v1`.
- **Use `openai-completions` (not `openai-responses`) for `GPT-6.2-Astra` & `GPT-6.2-Sol`**: AMD Gateway's `/Unified/v1/responses` endpoint injects `access_programs.cyber`, which causes HTTP 400 (`The access_programs parameter is not enabled for this organization`) when routed to AzureOpenAI backends without that program enabled. Using `openai-completions` (`/Unified/v1/chat/completions`) with `compat: { maxTokensField: "max_completion_tokens", supportsDeveloperRole: true, supportsReasoningEffort: true, supportsStore: false }` avoids the error while preserving streaming, tool calls, and reasoning effort.

---

## 3. Install & Configure `pi-superagent`

```bash
# 1. Clone (or pull) the feat/pi-superagent branch
git clone -b feat/pi-superagent git@github.com:demonsan/simple_agent.git ~/repo/simple_agent
cd ~/repo/simple_agent/pi-superagent

# 2. Install dependencies and verify typecheck + unit tests
# (pi-superagent runs via tsx directly through ./bin/pi-superagent — no separate build step required)
npm install --ignore-scripts
npm run typecheck
npm test
```

### Optional: Register Default MCP Server (`commons_remote`)

```bash
pi mcp add commons_remote \
  --url https://mcp-platform.amd.com/mcp/commons_remote/ \
  --description "Collection of everyday utilities—research, web search, time zones, calculations, and more."
pi mcp list
```

### Optional: Install Global Launcher (`~/.local/bin/pi-superagent`)

```bash
mkdir -p ~/.local/bin
ln -sf "$HOME/repo/simple_agent/pi-superagent/bin/pi-superagent" ~/.local/bin/pi-superagent
```

---

## 4. Usage & TUI Shortcuts

Launch the interactive TUI:

```bash
pi-superagent
# or from the repo directory:
npm start
# with optional CPU simulation Docker image & custom state directory:
pi-superagent --sim-image <your-sim-image:tag> --state-dir ~/.pi-superagent
```

Key shortcuts & commands inside `pi-superagent`:

- **`Ctrl+P`**: Open the **Global Task Panel** (running-first priority sorting, color-coded status badges `● RUNNING(<tool>)`, `▲ WAITING`, `○ IDLE`, `⏸ PAUSED`, `✓ READY`, `✗ FAILED`, `■ STOPPED`, and header summary counts).
- **`Ctrl+O`**: Expand or collapse tool call outputs and thinking blocks.
- **`Ctrl+N` / `Ctrl+B` / `Alt+0..9`**: Switch between Global Feed and active agent windows.
- **`/model [provider/id]`**: Open the interactive Pi Runtime model selector or switch active default model directly.
- **`/reload`**: Hot-reload `pi-superagent` in place (launcher handles exit code `75`).
- **`/subagent`**: Jump directly into a child subagent window.
- **`/tree [--all]`**, **`/prune`**, **`/leases`**, **`/blueprints [reload]`**, **`/memory`**, **`/dream`**.

---

## 5. Smoke Verification Checklist

Run these checks to confirm everything works end-to-end:

```bash
# 1. Confirm env var is set (without printing the secret value)
test -n "${AMD_LLM_API_KEY:-}" && echo "AMD_LLM_API_KEY is set" || echo "ERROR: AMD_LLM_API_KEY is unset"

# 2. Validate Pi JSON configs
node -e 'JSON.parse(require("fs").readFileSync(process.env.HOME + "/.pi/agent/models.json", "utf8")); JSON.parse(require("fs").readFileSync(process.env.HOME + "/.pi/agent/settings.json", "utf8")); console.log("Pi configs valid JSON");'

# 3. Run pi-superagent typecheck & unit tests
cd ~/repo/simple_agent/pi-superagent
npm run typecheck && npm test

# 4. Non-destructive CLI smoke test (verifies SQLite, blueprints, memory, and model registry)
printf "/model\n/tree\n/blueprints\n/memory\n/exit\n" | ./bin/pi-superagent
```
