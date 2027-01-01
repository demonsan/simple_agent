# pi-superagent

Dynamic, extensible **Always-On SuperAgent & Agent Team** orchestrator built on **Pi Runtime** (`@earendil-works/pi-coding-agent`), inspired by [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) and Anthropic's [*Building always-on agents*](https://claude.com/resources/articles/building-always-on-agents).

> **One-click setup (Agent or Human)**: see [`SETUP.md`](./SETUP.md).
> **Ready-to-use Pi Skill (Pi + `pi-superagent` + model provider registration)**: [`skills/pi-superagent-setup/SKILL.md`](./skills/pi-superagent-setup/SKILL.md) (copy into `~/.pi/agent/skills/` or hand directly to Pi / any coding agent).

## Core Capabilities

- **No Fixed Roles: Dynamic SuperAgent & Subagent Expansion**:
  - Every running agent is a unified `AgentNode` backed by a Pi SDK `AgentSession`.
  - Spawn new SuperAgents (recursive team leads) or Subagents either from **hot-reloadable declarative blueprints** (`blueprints/*.md`) OR **ad-hoc at runtime** (`sa_spawn_agent` with inline `systemPrompt` + `capabilities`).
  - Promote successful ad-hoc agents into reusable blueprints via `sa_blueprint_promote` / `sa_blueprint_register`.
  - **Capability Attenuation & Tree Quotas**: child capabilities are strictly clamped to parent capabilities, with `maxDepth`, `maxChildren`, and global concurrency guardrails.
- **No Fixed Workspace + Strict Worktree & Conflict Isolation**:
  - Any local directory or git repository can be passed dynamically as `workspacePath`.
  - Git repos in `isolated_worktree` mode automatically receive an isolated `git worktree` (`<stateDir>/worktrees/<repo>/<agentId>`) on branch `sa/<agentId>-<slug>`, plus isolated `BUILD_DIR` and `TMPDIR`.
  - **Path Scope Leases** (`sa_claim_scope`) detect and block write-write path overlaps across parallel teams before files collide.
  - **Worktree-Isolated CPU Docker Simulation** (`sa_sim_run`): configure your CPU simulation Docker image via `/sim <image>` (or `--sim-image`); each container mounts strictly the agent's own worktree, build dir, and tmp dir.
- **Human Jumping Instructions**:
  - Human-priority Inbox preempts background events.
  - Direct steering via `@<agent_id> <message>` using Pi SDK's native `steer()` / `followUp()`.
  - Preemption (`/pause`, `/resume-agent`, `/stop` with subtree cascade & lease release).
  - Global cross-task policy broadcast (`/policy <text>` or `sa_policy_update`).
  - **Handback** (`sa_handback`) bubbles out-of-scope human instructions back to the parent/Root SuperAgent for re-routing.
- **Always-On Primitives (Single-Writer SQLite via `node:sqlite`)**:
  - Event Inbox (priority + deduplication + crash recovery)
  - Timers (`follow_up` and recurring `schedule`)
  - Claude-style 5-Layer Memory (`instructions.md`, `user_notes/*.md + INDEX`, `knowledge/*.md + INDEX`, `tasks/<id>.md + INDEX`, recent `past_messages` injection, anti-pollution write boundaries, `experiments.jsonl` ledger, and background **Dreaming** via `/dream` or `sa_memory_dream`)
  - Deferred Tool Call Approvals (`sa_request_approval` suspends only the requesting agent without blocking parallel teams)
  - Low-noise Outbox
- **Multi-Terminal Independent Sessions**: each terminal runs its own process with its own SQLite database, so the Event Inbox and Outbox of one terminal never mix with another. See [Terminal sessions](#terminal-sessions).
- **Token & Cost Tracking**: `/billing` (aliases `/cost`, `/usage`) records per-session, per-agent, per-model token counts and USD cost into the SQLite `usage_records` table and reports daily, monthly, and per-agent efficiency views.
- **SQLite Durability**: leased Inbox delivery, expiry sweep, bounded retry backoff, `budget.timeoutMs` turn cancellation, atomic timer polling, `dedupeKey` idempotency, and structured approval outcomes. See [Durability](#durability).

## Quick Start

```bash
cd pi-superagent
npm install --ignore-scripts
npm run typecheck
npm test

# Launch interactive CLI (optionally pass your CPU simulation Docker image)
npm start -- --sim-image <your-sim-docker-image>
```

Linux, macOS, and WSL only. `bin/pi-superagent` is a bash launcher.

## Terminal sessions

Run `pi-superagent` in each terminal. The first terminal opens `default` in `~/.pi-superagent` and uses its existing SQLite database and root history. If `default` is busy, the next terminal starts an independent `sess-…` session. Look for `[session:<id>]` in the terminal header.

```bash
pi-superagent --new experiments        # Create a fresh named session; reject an existing name
pi-superagent --session experiments    # Create or open a session by name
pi-superagent --resume experiments     # Open an existing exited session; fail if it is unknown
pi-superagent --resume                 # Open the most recently updated exited session, or list sessions
pi-superagent --list-sessions          # List status, PID, last update, root turns, and last prompt
```

`--session` and `-s`, `--resume` and `-r`, `--list-sessions` and `-l` are equivalent. `--new` accepts an optional name; without one it allocates `sess-<epoch-ms>-<random>`. Only one of `--session`, `--new`, `--resume`, `--list-sessions` may be given.

In either interface, `/sessions` lists every session and marks the current one with `*`. `/resume <id>` saves the current scrollback, switches to `<id>`, and restores that session's own root conversation and scrollback. A live target stays in its original terminal and the command reports its PID. `/reload` reloads the current session. Use `/resume-agent <agent_id>` to resume a paused agent.

Named sessions live under `~/.pi-superagent/instances/<id>/`, each with a separate `state.db` (its own Event Inbox, Outbox, approvals, timers, usage records), `session.lock`, `meta.json`, `reload-state.json`, and root JSONL history. The catalog always includes the legacy `default` session, whose database stays at `~/.pi-superagent/superagent.sqlite` so pre-upgrade installs keep their state. `--new default` is rejected. On Linux, a running pre-upgrade `default` process without a `session.lock` is still detected through procfs.

`session.lock` holds the owning PID, a random token, and the process start time. A second process on the same session name fails with the owner PID instead of corrupting the database; a stale lock whose process is gone is reclaimed. Lock check, reclaim, and release run inside a short SQLite `BEGIN IMMEDIATE` transaction on `<stateDir>/.lock-guard.sqlite`, so two terminals cannot both reclaim the same stale lock. The installed blueprints, or the directory selected by `--blueprints-dir`, are shared as read-only inputs; blueprint registrations, policy, and memory stay in the session that wrote them. Use `--state-dir <base>` to select a different session catalog.

## Reload and state restore

`/reload` restarts the process in place through `process.execve` and re-enters the same session with `--resume <id>` plus an internal handoff token, so the PID and the `session.lock` owner never change and no other terminal can claim the session in between. Blueprints and the CLI/TUI code are re-read from disk.

Before the relaunch, pi-superagent writes `reload-state.json` in the session directory with the active window, expanded-tool flag, input history, per-window unread counts, and the transcript entries of every window (user input, prompts, thinking, assistant text, errors, outbox items, tool calls, command output), capped at 200 entries per window. On start the snapshot is restored, so the TUI shows the same windows and transcript after `/reload` as before it. A one-shot snapshot that predates this file is read from the store once and migrated to the file.

## Billing

`/billing [today|daily [YYYY-MM-DD]|month [YYYY-MM]|monthly|agents [today|month|all]|sync]` reports spend. `/cost` and `/usage` are aliases; with no argument it prints today's spend, the by-model and by-agent breakdown, and the 7-day trend.

Each Pi response is converted into a row of the SQLite `usage_records` table with the agent, model spec, provider, input/output/cache-read/cache-write/reasoning tokens, the pricing tier applied, and the resulting USD cost, indexed by day, month, agent, and model. Rows are keyed by a `dedupe_key`, so re-importing a session file or repeating a sync adds no duplicate. Pricing comes from the Pi Runtime model registry when available and falls back to a built-in table otherwise. `/billing sync` re-imports session JSONL files (and, for the default session with the default state directory, an external subagent usage database) to backfill rows written while pi-superagent was not running. The footer of the TUI shows the running spend summary.

## Durability

Every Inbox delivery runs under a claim in SQLite rather than in memory:

- **Leased claims**: `claimNextInboxEvent` moves one event from `pending` to `processing` with a 30 s lease and an incremented attempt counter. Human input is claimed before background events. A stale writer that lost its lease cannot finish the event, because completion is fenced on both the attempt number and the lease.
- **Expiry sweep**: every 2 s timer poll calls the sweep that requeues `processing` events whose lease expired, so a crash or a lost process resumes the work after the lease runs out.
- **Bounded backoff retry**: a failed attempt waits `2 s × 2^(attempt-1)`, capped at 60 s, and the fifth exhausted attempt marks the event `failed` with the reason. Lease renewal during a long turn keeps a live turn from being swept.
- **Turn cancellation**: the agent budget `budget.timeoutMs` (root default one hour) sets the turn deadline; on expiry the Pi stream is aborted, the turn is retried under the same rules, and only the successful reply is published.
- **Atomic timer polling**: each poll finds due timers, advances or fires them, and enqueues their events in one SQLite transaction, so a failing enqueue rolls the whole batch back and the same scheduled tick is deduplicated.
- **`dedupeKey` idempotency**: enqueue with an explicit key returns the original event id, also after that event finished, so a retried spawn, report, steer, timer tick, or approval response never duplicates work.
- **Structured approval outcomes**: `resolveApproval` records the decision and enqueues the response event in one transaction and returns `delivered`, `duplicate`, `closed` (the agent stopped or the approval was already resolved the other way), or `not_found`, so a repeated click or a late reply has a defined answer instead of a silent second effect.

## License & usage restriction

[LICENSE](LICENSE) combines the MIT base text with a binding Anthropic/Claude Exclusion Rider. It is a custom source-available license and is not standard MIT or OSI-approved. The rider excludes Anthropic PBC, Claude, Claude Code, and their associated services, agents, crawlers, and training pipelines. The runtime rejects Claude or Anthropic providers, models, and endpoints. The presence of `CLAUDE*` or `ANTHROPIC*` environment variables alone does not prevent startup or use of other models. [NOTICE](NOTICE), [.aiexclude](.aiexclude), and [CLAUDE.md](CLAUDE.md) state the access policy; crawler notices depend on client compliance.

## CLI Commands

- `<message>`: send any jumping instruction to Root SuperAgent
- `@<agent_id> <message>`: steer a specific active agent directly
- `/tree`: display the live dynamic SuperAgent / Subagent tree
- `/leases`: inspect active write/read path scope leases
- `/blueprints [reload]`: list or hot-reload blueprints from `blueprints/`
- `/approvals`, `/approve <id> [note]`, `/reject <id> [note]`: handle deferred approvals
- `/pause <id>`, `/resume-agent <id>`, `/stop <id>`: preempt or cascade-stop subtrees
- `/sessions`, `/resume <session_id>`: list or switch terminal sessions
- `/reload`: hot-reload the CLI, TUI, and blueprints in place and restore the transcript
- `/billing [today|daily|month|agents|sync]`: report token usage and USD cost (`/cost`, `/usage`)
- `/policy [instructions]`: view or broadcast global policy rules
- `/sim [docker_image]`: view or set default CPU simulation Docker image
- `/ledger [limit]`: inspect recent simulation/optimization experiment records
- `/memory [section]`: inspect 5-layer memory (`instructions|notes|knowledge|tasks|past`)
- `/dream [focus]`: trigger background Dreaming memory curation & synthesis
