# simple_agent

SuperAgent control plane for ATOMLowering end-to-end inference optimization, running on Pi 1.6.0 and Windows PowerShell. The design is in `docs/DESIGN.md`.

## Status

- **M1** (done): the pure domain core (`src/core`), the `node:sqlite` store and the durable effects queue (`src/store`).
- **M2** (done): the local system runs end to end — PowerShell CLI → daemon → Router Pi process → Ticket → Worker Pi process in a per-ticket multi-repo worktree → structured `sa_*` tool calls back to the daemon, all state in SQLite.
  - `src/engine` — persistent engine with role-scoped views (`router`, `worker(ticketId)`, `people`, `system`); every command is one `Store.atomic`.
  - `src/runtime` — Pi locator, strict-LF JSONL RPC client, `PiExecutor` (Router + Worker pool, `maxActiveTurns`, `maxWarmWorkers`, eviction, resume), worktree manager, effect handlers, daemon.
  - `src/server` — loopback JSON API for the CLI/web panel (`x-sa-request: 1`) and the separate internal tool bridge (random port, per-boot secret, role/ticket-bound tokens).
  - `extensions/router-ext.ts`, `extensions/worker-ext.ts` — the `sa_*` tools inside the Pi processes.
  - `src/cli`, `bin/simple-agent.ps1`, `bin/simple-agent.cmd` — the CLI.
- GitHub source, GPU job runner (`sa_job_*` return a "not enabled until M3" error) and the web panel follow in M3–M4.

## Development

Requires Node.js 24.10.0 or newer, because the store uses `DatabaseSync.setAuthorizer`.

```powershell
npm install
npm run typecheck
npm test                       # no model calls
$env:SA_REAL_PI = '1'; npm test   # adds the real Pi smoke tests (tests/e2e), which DO call models
```

## Using it (Windows PowerShell 5.1)

```powershell
.\bin\simple-agent.ps1 start            # background daemon; state in %USERPROFILE%\.simple-agent (or SA_STATE_DIR / --state-dir)
.\bin\simple-agent.ps1 ask "把 ATOM 的 xxx 改成 yyy"
.\bin\simple-agent.ps1 inbox
.\bin\simple-agent.ps1 answer T-1a2b3c4d "继续"
.\bin\simple-agent.ps1 status
.\bin\simple-agent.ps1 stop
```

`bin\simple-agent.cmd` does the same from `cmd.exe` / `PATH`. Run `simple-agent --help` for every command (`ticket`, `worker`, `policy`, `campaign`, `gpu`). Add `--json` for raw JSON.

Configuration is `<stateDir>\config.json` (all keys optional), for example:

```json
{
  "port": 8799,
  "repos": {
    "ROCm/ATOM": "C:/Users/blyu/Documents/ATOMLowering/ATOM",
    "coderfeli/plugin_poc": "C:/Users/blyu/Documents/ATOMLowering/plugin_poc"
  },
  "router": { "model": "amd-claude-sonnet-5.5/claude-sonnet-5.5", "thinking": "medium" },
  "gpuTargets": { "crusoe-v3-046": { "slotA": [0, 1, 2, 3], "slotB": [4, 5, 6, 7], "full": [0, 1, 2, 3, 4, 5, 6, 7] } }
}
```

A repo can only be given to a ticket when it is configured here **and** the policy gives it write access (`policy` → `repoRules`); widen the policy by asking the Router and approving the proposal with `policy approve`. Worktrees are created under `<stateDir>\workspaces\<short_name>\<repo>` on branch `sa/<short_name>` and are kept after the ticket ends.

Relative paths in `config.json` (`repos`, `workspaceRoot`, `piCliPath`) are resolved once against the state directory, never against the working directory. `"port": 0` (or `--port 0`) means any free port: the CLI then finds the daemon through `<stateDir>\daemon.json` and never guesses (or contacts) port 8799. A repo with policy `mandate_only` opens only for an explicit human mandate whose request names that exact repository identifier (`org/library` does not name `org/lib`); the policy is re-checked before worktrees are created and before every Worker start, so a tightened policy blocks the ticket (`person/blocked`).

### Who can change what (trust model)

- The daemon writes a random **operator token** to `<stateDir>\operator.token` at every start. Every call of the people API (everything the CLI does) needs it; the CLI reads it from the state directory. Workers and the Router never receive the token or the API port: their environment is stripped of every `SA_*` variable except their own bridge identity.
- Approving, rejecting or rolling back **policy**, and creating, revising or approving a **worker profile**, exist only in the people API. The Router can only *propose*: `sa_policy_propose` (a widening waits for you; one direct tightening per human request) and `sa_worker_profile_upsert` (always a pending proposal). Review them with `simple-agent policy proposals` / `worker proposals` (they show what you actually asked) and decide with `approve` / `reject`; both also appear in `inbox`.
- Router tools act only inside the one Router evaluation that is running, and `stop` / `retry` need your request to name the ticket.
- This stops accidents and ordinary prompt injection. It does **not** stop a Worker that deliberately reads the token file or edits the SQLite database: Workers run as the same Windows user with shell access, and OS-level isolation (a separate Windows account) is out of scope.

The CLI passes its arguments to node losslessly (base64 JSON in `SA_CLI_ARGS_B64`), so quotes, `%`, `$` and Chinese text survive Windows PowerShell 5.1. `simple-agent stop` reports success only after every Router, Worker and git process is verified gone (orphaned subagent processes are reaped); incomplete cleanup is listed and returns a non-zero exit code. `start --port 0` picks a free port and the CLI finds it from `daemon.json`.
