# pi-superagent

Dynamic, extensible **Always-On SuperAgent & Agent Team** orchestrator built on **Pi Runtime** (`@earendil-works/pi-coding-agent`), inspired by [`deepseek-ai/dsh-superagent-prototype`](https://github.com/deepseek-ai/dsh-superagent-prototype) and Anthropic's [*Building always-on agents*](https://claude.com/resources/articles/building-always-on-agents).

> This package lives independently under `pi-superagent/` on branch `feat/pi-superagent` and does not modify the existing PowerShell implementation on `main`.
>
> **One-click setup (Agent or Human)**: see [`SETUP.md`](./SETUP.md).
> **Ready-to-use Pi Skill (Pi + `pi-superagent` + AMD Gateway model registration)**: [`skills/pi-superagent-setup/SKILL.md`](./skills/pi-superagent-setup/SKILL.md) (copy into `~/.pi/agent/skills/` or hand directly to Pi / any coding agent).

## Core Capabilities

- **No Fixed Roles — Dynamic SuperAgent & Subagent Expansion**:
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
  - Preemption (`/pause`, `/resume`, `/stop` with subtree cascade & lease release).
  - Global cross-task policy broadcast (`/policy <text>` or `sa_policy_update`).
  - **Handback** (`sa_handback`) bubbles out-of-scope human instructions back to the parent/Root SuperAgent for re-routing.
- **Always-On Primitives (Single-Writer SQLite via `node:sqlite`)**:
  - Event Inbox (priority + deduplication + crash recovery)
  - Timers (`follow_up` and recurring `schedule`)
  - Claude-style 5-Layer Memory (`instructions.md`, `user_notes/*.md + INDEX`, `knowledge/*.md + INDEX`, `tasks/<id>.md + INDEX`, recent `past_messages` injection, anti-pollution write boundaries, `experiments.jsonl` ledger, and background **Dreaming** via `/dream` or `sa_memory_dream`)
  - Deferred Tool Call Approvals (`sa_request_approval` suspends only the requesting agent without blocking parallel teams)
  - Low-noise Outbox

## Quick Start

```bash
cd pi-superagent
npm install --ignore-scripts
npm run typecheck
npm test

# Launch interactive CLI (optionally pass your CPU simulation Docker image)
npm start -- --sim-image <your-sim-docker-image>
```

## CLI Commands

- `<message>` — send any jumping instruction to Root SuperAgent
- `@<agent_id> <message>` — steer a specific active agent directly
- `/tree` — display the live dynamic SuperAgent / Subagent tree
- `/leases` — inspect active write/read path scope leases
- `/blueprints [reload]` — list or hot-reload blueprints from `blueprints/`
- `/approvals`, `/approve <id> [note]`, `/reject <id> [note]` — handle deferred approvals
- `/pause <id>`, `/resume <id>`, `/stop <id>` — preempt or cascade-stop subtrees
- `/policy [instructions]` — view or broadcast global policy rules
- `/sim [docker_image]` — view or set default CPU simulation Docker image
- `/ledger [limit]` — inspect recent simulation/optimization experiment records
- `/memory [section]` — inspect 5-layer memory (`instructions|notes|knowledge|tasks|past`)
- `/dream [focus]` — trigger background Dreaming memory curation & synthesis
