# simple_agent

SuperAgent control plane for long-running, human-supervised inference optimization work. A local daemon routes human requests to a Router Pi process, turns accepted work into tickets, and runs one Worker Pi process per ticket in its own git worktrees. All state lives in SQLite. The design is in `docs/DESIGN.md`; the standalone orchestrator package is in `pi-superagent/`.

## Status

- **M1** (done): the pure domain core (`src/core`), the `node:sqlite` store and the durable effects queue (`src/store`).
- **M2** (done): the local system runs end to end: CLI → daemon → Router Pi process → Ticket → Worker Pi process in a per-ticket multi-repo worktree → structured `sa_*` tool calls back to the daemon, with all state in SQLite.
  - `src/engine`: persistent engine with role-scoped views (`router`, `worker(ticketId)`, `people`, `system`); every command is one `Store.atomic`.
  - `src/runtime`: Pi locator, strict-LF JSONL RPC client, `PiExecutor` (Router + Worker pool, `maxActiveTurns`, `maxWarmWorkers`, eviction, resume), worktree manager, effect handlers, daemon.
  - `src/server`: loopback JSON API for the CLI and web panel (`x-sa-request: 1`) plus the separate internal tool bridge (random port, per-boot secret, role/ticket-bound tokens).
  - `extensions/router-ext.ts`, `extensions/worker-ext.ts`: the `sa_*` tools inside the Pi processes.
  - `src/cli`: the CLI.
- GitHub source, GPU job runner (`sa_job_*` returns a "not enabled until M3" error) and the web panel follow in M3–M4.

## License & usage restriction

The standalone `pi-superagent/` package is distributed under [LICENSE](LICENSE), which combines the MIT base text with a binding Anthropic/Claude Exclusion Rider. This is a custom source-available license and is not standard MIT or OSI-approved. [NOTICE](NOTICE), [.aiexclude](.aiexclude), and [CLAUDE.md](CLAUDE.md) record the access policy for Claude and Anthropic clients.

## Development

Requires Node.js 24.10.0 or newer, because the store uses `DatabaseSync.setAuthorizer`. Run every command from a bash shell on Linux, macOS, or WSL.

```bash
npm install
npm run typecheck
npm test                        # no model calls
SA_REAL_PI=1 npm test           # adds the real Pi smoke tests (tests/e2e), which DO call models
```

## Using it

The CLI entry point is `src/cli/index.ts` executed through the `tsx` loader. Define a shell function once per session so the commands below read cleanly:

```bash
simple-agent() { node --import ./node_modules/tsx/dist/loader.mjs ./src/cli/index.ts "$@"; }

simple-agent start              # background daemon; state in ~/.simple-agent (or SA_STATE_DIR / --state-dir)
simple-agent ask "change xxx in the kernel to yyy"
simple-agent inbox
simple-agent answer T-1a2b3c4d "continue"
simple-agent status
simple-agent stop
```

Run `simple-agent --help` for every command (`ticket`, `worker`, `policy`, `campaign`, `gpu`). Add `--json` for raw JSON.

Configuration is `<stateDir>/config.json` (all keys optional), for example:

```json
{
  "port": 8799,
  "repos": {
    "example-org/example-repo": "~/src/example-repo",
    "example-org/helper-lib": "~/src/helper-lib"
  },
  "router": { "model": "your-provider/your-model", "thinking": "medium" },
  "gpuTargets": { "gpu-host-1": { "slotA": [0, 1, 2, 3], "slotB": [4, 5, 6, 7], "full": [0, 1, 2, 3, 4, 5, 6, 7] } }
}
```

A repo can only be given to a ticket when it is configured here **and** the policy gives it write access (`policy` → `repoRules`); widen the policy by asking the Router and approving the proposal with `policy approve`. Worktrees are created under `<stateDir>/workspaces/<short_name>/<repo>` on branch `sa/<short_name>` and are kept after the ticket ends.

Relative paths in `config.json` (`repos`, `workspaceRoot`, `piCliPath`) are resolved once against the state directory, never against the working directory. `"port": 0` (or `--port 0`) means any free port: the CLI then finds the daemon through `<stateDir>/daemon.json` and never guesses (or contacts) port 8799. A repo with policy `mandate_only` opens only for an explicit human mandate whose request names that exact repository identifier (`org/library` does not name `org/lib`); the policy is re-checked before worktrees are created and before every Worker start, so a tightened policy blocks the ticket (`person/blocked`).

### Who can change what (trust model)

- The daemon writes a random **operator token** to `<stateDir>/operator.token` at every start. Every call of the people API (everything the CLI does) needs it; the CLI reads it from the state directory. Workers and the Router never receive the token or the API port: their environment is stripped of every `SA_*` variable except their own bridge identity.
- Approving, rejecting or rolling back **policy**, and creating, revising or approving a **worker profile**, exist only in the people API. The Router can only *propose*: `sa_policy_propose` (a widening waits for you; one direct tightening per human request) and `sa_worker_profile_upsert` (always a pending proposal). Review them with `simple-agent policy proposals` / `worker proposals` (they show what you actually asked) and decide with `approve` / `reject`; both also appear in `inbox`.
- Router tools act only inside the one Router evaluation that is running, and `stop` / `retry` need your request to name the ticket.
- This stops accidents and ordinary prompt injection. It does **not** stop a Worker that deliberately reads the token file or edits the SQLite database: Workers run as the same OS user with shell access, and OS-level isolation (a separate account) is out of scope.

The CLI forwards its arguments to node unchanged, so ordinary bash quoting applies. `simple-agent stop` reports success only after every Router, Worker and git process is verified gone (orphaned subagent processes are reaped); incomplete cleanup is listed and returns a non-zero exit code. `start --port 0` picks a free port and the CLI finds it from `daemon.json`.
