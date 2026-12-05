# simple_agent 架构与工程方案设计（草案 · 待确认）

> 目标仓库：`https://github.com/demonsan/simple_agent`（本地工作目录：`C:\Users\blyu\Documents\ATOMLowering\simple_agent`）  
> 目标场景：面向 `ATOMLowering`（`ROCm/ATOM`、`coderfeli/plugin_poc`、`ROCm/aiter` 及远端 AMD GPU 集群）的端到端模型推理性能优化 SuperAgent。  
> 设计借鉴：`deepseek-ai/dsh-superagent-prototype` 的 Router/Worker 解耦、领域状态机与注意力最小化哲学，运行时全面迁移至 **Pi 1.6.0 (`--mode rpc`)** 与 **Windows PowerShell 5.1 / Node 24**。

---

## 1. 背景、痛点与核心设计原则

### 1.1 来自 `ATOMLowering` 的真实低效证据

对本地 `C:\Users\blyu\Documents\ATOMLowering` 与 Pi 历史会话日志的实证分析揭示了三个核心瓶颈：

| 根因 | 观测事实 | 直接后果 |
| --- | --- | --- |
| **单线程长对话过载与方向漂移** | 单条主会话（`01a211b1...jsonl`，17.3 MB，266 条用户消息）同时混杂 `ROCm/ATOM` 与 `coderfeli/plugin_poc` 20+ PR、热切换架构重构、TP4 c16 算子优化、DEP8 压测与 Crusoe 机器调度 | 上下文频繁压缩丢失细节；每次切换方向都需要人工重新对齐 PR 依赖链与历史约束 |
| **人工被迫充当调度器与轮询器** | 305 条历史用户消息中，53 条在手动催问进度/结果，10 条仅输入 `resume` 拉起中断循环 | 缺少事件驱动的自动唤醒（PR Review / CI 变化 / 900s–3600s 压测结束），人类注意力被高频切碎 |
| **工作区与远端脚本碎片化** | `wt/` 下散落 30+ worktree 与 35 个临时脚本；`.remote/` 下积累 737 个一次性 SSH/`spur exec` 脚本，手动拼接 `slotB.lock`、端口与 `rocm-smi` 清理 | 多任务并行时易冲突（GPU 争抢、端口碰撞、忘记回收显存），且优化产出难以沉淀为可复查台账 |

### 1.2 核心设计原则

1. **注意力最小化（继承自 `dsh-superagent`）**：系统仅在「需要人类拍板（`human_action`）」「有可审查/可用的阶段成果（`ready`）」或「任务阻塞/失败（`blocked`/`failed`）」时打扰人；正常执行与后台轮询保持静默。
2. **一方向一工单，三层职责隔离**：控制面 Router 只负责路由、仲裁、台账与策略维护，绝不亲自写业务代码或跑耗时命令；每个优化方向（Ticket）由一个独立 Pi Worker 进程接管，并复用 `pi-agent-suite` 作为该方向的专职 SuperAgent 按需拉起专职 subagent。
3. **Worker 种类不预设，按需动态建立**：系统不内置任何特定方向的 Worker 类型。首次启动只有一个通用 `default` WorkerProfile；之后随着实际使用，由人类在对话、CLI 或 Web 面板中提出需求，Router 运行时新建或修订 WorkerProfile（见 §3.5），同一 profile 可被多个 Ticket 复用。
4. **事件驱动取代人工轮询**：GitHub PR/Review/CI 变化、远端 GPU 压测结束、上游 PR 变基或合入、策略变更均作为不可变 `Trigger` 进入领域引擎，自动通过 Pi RPC `steer`/`follow_up` 唤醒归属 Worker。
5. **物理进程隔离与崩溃可恢复**：所有领域状态与待执行副作用在单一 SQLite 事务中原子落盘；守护进程、`pi-web-ui` 或单个 Worker 崩溃重启后均能幂等恢复，不丢输入、不重发外发消息、不泄漏 GPU 租约。
6. **外部数据与人类指令严格隔离**：GitHub 评论、CI 日志、代码文本一律视为不可信数据；只有本地 PowerShell CLI、本地 Web 面板或 `pi-web-ui` 发起的显式人类指令才能修改版本化 `Policy`、自治边界与 `WorkerProfile`。

---

## 2. 系统三层拓扑与总体架构

```mermaid
flowchart TB
  subgraph UI["人机交互层（本地回环）"]
    PS["PowerShell 5.1 CLI\nsimple-agent.ps1 / bin"]
    WEB["独立本地 Web 注意力面板\nhttp://127.0.0.1:<port>"]
    PWU["pi-web-ui (127.0.0.1:8787)\n轻量代理插件 /simple-agent"]
  end

  subgraph DAEMON["Tier 0: PowerShell CLI 守护进程 (Node 24 + node:sqlite)"]
    HTTP["Web/CLI HTTP + WS (127.0.0.1:8799)\n仅面向浏览器与 CLI，不暴露内部桥"]
    BRIDGE["独立内部工具桥 (127.0.0.1:<ephemeral>)\nBearer Token + 拒绝 Origin/Proxy 头"]
    ENG["Core Engine\nIntake / Evals / Tickets / Assignments /\nCampaigns / PRStack / GpuLeases / Policy"]
    DB[("SQLite WAL\nSAVEPOINT + afterCommit")]
    FX["Durable Effects Queue\n+ Passes Loop (2s / on-demand)"]
    SRC["Sources\nConsole / Multi-Repo GitHub (gh) /\nRemote GPU & Job Watcher / [V2 Feishu]"]
    EXEC["PiExecutor\nWindows RPC Supervisor"]
  end

  subgraph ROUTER["Tier 0b: Router Pi RPC 子进程"]
    RPI["pi --mode rpc --no-extensions --tools sa_*\n-e router-ext.mjs\n轻量路由 / 仲裁 / 生成策略提案"]
  end

  subgraph WORKERS["Tier 1: 方向 Worker Pi RPC 子进程（每 Ticket 一进程一多仓工作区，形态由运行时 WorkerProfile 决定）"]
    W1["Worker (Ticket A, profile = default)\npi --mode rpc --agent SuperAgent\n-e worker-ext.mjs --approve"]
    W2["Worker (Ticket B, profile = 运行中按需新建的任意 profile)\npi --mode rpc --agent SuperAgent\n-e worker-ext.mjs --skill ... --approve"]
  end

  subgraph SUBS["Tier 2: pi-agent-suite 子 agent (maxDepth: 2)"]
    S1["SuperAgent 当前可用的全部 subagent\n（不在本系统内固定名单）"]
  end

  PS & WEB --> HTTP
  PWU -->|"host.registerProxy /simple-agent"| HTTP
  HTTP --> ENG
  BRIDGE --> ENG
  SRC --> ENG
  ENG <--> DB
  ENG --> FX
  FX --> EXEC
  EXEC <-->|"LF JSONL stdin/stdout"| RPI
  EXEC <-->|"LF JSONL stdin/stdout"| W1 & W2
  RPI & W1 & W2 -->|"Bearer Token HTTP\n仅连接独立内部桥端口"| BRIDGE
  W1 & W2 -->|"pi-agent-suite run-subagent"| S1
```

### 2.1 三层职责边界

| 层级 | 运行体 | 模型与加载配置 | 核心职责 | 严禁越界行为 |
| --- | --- | --- | --- | --- |
| **Tier 0 控制面 + Router** | Node 24 守护进程 + 1 个轻量 Pi RPC 子进程 | `--no-extensions --no-mcp --no-skills --tools <Router sa_* 工具名> -e router-ext.mjs`（极速冷启，无 `pi-agent-suite` 负担） | 维护 Campaign/Ticket/PRStack/GpuLease/Policy 单源真相；接单、分流、防方向缠绕；转发 `human_action`；处理对话式策略变更 | 禁止写业务代码、禁止直接执行耗时 shell/压测、禁止替 Worker 做具体实现方案 |
| **Tier 1 方向 Worker** | 每活跃 Ticket 1 个独立 Pi RPC 子进程 + 独立 git worktree | `--agent SuperAgent -e worker-ext.mjs --approve`（加载完整 `pi-agent-suite`），再叠加该 Ticket 所选 WorkerProfile 的方向说明、skill 与模型 | 作为单一方向的专职 SuperAgent 端到端负责：调研、拆解、编码、申请 GPU 租约跑验证、提 PR、修 CI/Review、回报结构化 `sa_report` | 禁止擅自跨越 Mandate 范围、禁止绕过 `sa_gpu_*` 直接私占远端 GPU、禁止未经确认执行受限高危动作 |
| **Tier 2 子 agent** | Worker 内部由 `pi-agent-suite` 的 `run-subagent` 拉起 | 复用 `C:\Users\blyu\.pi\agent\agent-suite\agent-selection\agents\*.md` 与 `model-aliases\config.json`（`maxDepth: 2`） | 在单 Ticket 内按需使用 `SuperAgent` 当前可用的任意 subagent；名单由 `pi-agent-suite` 配置决定，本系统不固定 | 受所属 Worker 的 worktree 与 Mandate 约束，Worker 结束或交接时统一回收 |

---

## 3. 领域模型与 SQLite 持久化设计

### 3.1 领域概念（最小必要集合）

完整保留 `dsh-superagent-prototype` 经验证的核心领域机，并仅新增 3 个 `ATOMLowering` 必需概念（`Campaign`、`PRNode`、`GpuLease / RemoteJob`）：

| 概念 | 职责与核心不变量 |
| --- | --- |
| **Source** | 事件流适配器（`console`、`github`、`gpu-job`，V2 扩展 `feishu`），持有各自游标与健康状态，把外部事件归一化为不可变 `Trigger` |
| **Trigger** | 不可变外部/内部事件单元（幂等去重键 `source + externalId`），归属一个主 `Thread` 与可选关联 `Thread` |
| **Thread** | 按时间序聚合的 `Trigger` 序列；维护 `subscriptions`（强归属）与 `context`（只读上下文）以及串行运行的 `Eval` |
| **Eval & Decision** | 针对 `Thread` 待处理批次的准入（Gate）与研判（Assessment），输出 `accept / attach / stop / ignore / unavailable` |
| **Mandate** | `accept` 授予的不可变授权凭证，记录 `policyVersion`、`strength`（`explicit`/`inferred`）、允许改动仓库与路径范围、动作权限及停止条件 |
| **Campaign** | 一轮端到端推理优化战役（如 `dsv41-agentx-mi355`），锚定目标模型、并发/并行矩阵、基线指标、目标指标、仓库栈与结构化 `MetricRecord` 台账；每个优化 Ticket 可绑定一个 Campaign |
| **WorkerProfile** | 运行时登记、带版本号的 Worker 形态描述：方向说明（追加系统提示词）、可选模型与思考级别、可选 skill 路径、默认关联仓库、可选 `sa_*` 工具子集。首次启动只有 `default`，之后按需新建；只能收窄工具，不能扩大任何权限（见 §3.5） |
| **Ticket** | 单一方向的自治工作单元，引用 1 个 `WorkerProfile` 版本，绑定 1 个独立工作区目录及多仓库 `worktrees` 映射（如同时关联 `ROCm/ATOM` 与 `coderfeli/plugin_poc` 各自 worktree/branch）、1 个 Mandate、多个历史 `Assignment`、待投递 `Input`、可选 `Attention`（待人工拍板问题）与关联 `PRNode` |
| **Assignment** | Ticket 与一次 Pi Worker 进程生命周期的绑定（`pending -> running -> ended`）；重启或重试新建 Assignment 而复用同一 Ticket 的 worktree 与会话文件 |
| **PRNode & Dependency** | 跨仓库 PR 节点（`ROCm/ATOM#3961`、`coderfeli/plugin_poc#173` 等），记录分支、base、CI 状态、Review 状态与 `dependsOn` 边；上游 PR 合入/强推时自动向下游 Ticket 投递 Trigger |
| **GpuTarget / GpuLease / RemoteJob** | 远端 GPU 物理槽位拓扑（如 `crusoe-046` 的 `slotA=[0..3]`、`slotB=[4..7]`、`full=[0..7]` 及 `heliosr-*` 节点）、互斥租约（按 GPU 索引交集判冲突，含优先级与租期心跳）以及托管远端长时作业 |
| **Policy** | 版本化策略文档（不可变 `revision`），定义默认自治边界、受限审批规则、每仓库允许动作与 Worker 模型/并发上限 |
| **Outbox & Effects** | 持久化出站回执与事务型异步副作用队列，确保每条命令在单个 SQLite `SAVEPOINT` 内先落盘状态与副作用、提交后再异步执行 |

### 3.2 Ticket 阶段判定（优先级从上到下，首个命中生效）

完全沿用并扩展 `dsh-superagent` 的确定性阶段表，使 Web 面板与 CLI 一眼分清「需人工介入」与「后台自转」：

| 阶段 | 判定条件 | 注意力分类 |
| --- | --- | --- |
| `ended` | `ticket.ended` 非空（`completed / merged / closed / dropped / stopped`） | 归档 |
| `person/delivery` | 最近一次向 Worker 投递 Input 失败 | **需人工/系统关注** |
| `person/answer` | `ticket.attention` 非空（Worker 发出了结构化 `human_action`） | **置顶待人工回答** |
| `person/review` | 最新 Report 为 `ready` 且仍有关联未关闭 PR | **待人工 Review / Merge** |
| `person/blocked` / `person/failed` | 最新 Report 为 `blocked` 或 `failed` 且之后无新人类消息 | **待人工解阻或重试** |
| `working/waiting_job` | 存在活跃 `RemoteJob`（`queued / running`），Worker 释放槽位等待 JobWatcher 唤醒 | 后台执行中（折叠） |
| `working/queued` | 无 Assignment 或 Assignment 为 `pending` | 排队中（折叠） |
| `idle` | 最新 Report 为 `waiting` 或无活跃 turn，等待新 Trigger | 空闲（折叠） |
| `working` | Worker 正在执行 turn 或其子 agent 正在运行 | 后台执行中（折叠） |

> **关键优化（针对 900s / 3600s 压测与进程池管理）**：将本地并发拆分为两个独立上限——`maxActiveTurns`（默认 4 + 1 个人类高优槽，限制同时处于模型推理/工具执行中的 Worker 数）与 `maxWarmWorkers`（默认 6，限制常驻内存的温启动 Pi RPC 进程数）。当 Worker 提交 `RemoteJob` 且**当前无活跃 `pi-agent-suite` 子 agent**（在交接前须完成 `subagent_wait` 或显式回收）并主动结束当前 turn 后，Ticket 进入 `working/waiting_job` 并立即释放 `activeTurn` 槽位；若常驻进程数超出 `maxWarmWorkers` 或空闲超阈值，守护进程按 Windows 优雅停机序列（`stdin.end()`）驱逐该 Worker 进程并保留其 `--session` JSONL 文件。待远端压测结束，JobWatcher 生成 `Trigger` 通过 `--session <sessionFile>` 重新拉起并唤醒该 Worker，既防止子 agent 被意外误杀，又杜绝内存与 MCP 连接无限膨胀。

### 3.3 核心 TypeScript 类型定义（节选）

```ts
export type TicketStage =
  | 'ended'
  | 'person/delivery'
  | 'person/answer'
  | 'person/review'
  | 'person/blocked'
  | 'person/failed'
  | 'working/waiting_job'
  | 'working/queued'
  | 'idle'
  | 'working';

export interface Campaign {
  id: string;
  name: string;
  model: string;                // e.g. "deepseek-ai/DeepSeek-V4.1-Flash"
  hardware: string;             // e.g. "MI355X (gfx950)"
  repos: string[];              // e.g. ["ROCm/ATOM", "coderfeli/plugin_poc"]
  matrix: Array<{
    point: string;              // e.g. "TP4-c16", "DEP8-c512"
    baseline: Record<string, number>;
    target: Record<string, number>;
  }>;
  status: 'active' | 'paused' | 'completed';
  createdAt: number;
  updatedAt: number;
}

export interface PolicyDocument {
  revision: number;
  versionHash: string;
  origin: 'bootstrap' | 'cli' | 'web' | 'conversation';
  changedBy: string;
  changeReason: string;
  createdAt: number;
  autonomy: {
    autoCodeInWorktree: boolean;
    autoRunLeasedGpuJobs: boolean;
    autoPushOwnPrBranch: boolean;
    autoFixRoutineCiAndReview: boolean;
    requireHumanApproval: Array<
      | 'merge_pr'
      | 'edit_atom_core_outside_mandate'
      | 'allocate_new_gpu_node'
      | 'force_push_shared_branch'
      | string
    >;
  };
  repoRules: Record<string, {
    defaultAccess: 'read_only' | 'worktree_branch_pr' | 'mandate_only';
    protectedPaths?: string[];
    maxPrLines?: number;
  }>;
  limits: {
    maxActiveTurns: number;             // default 4 (+1 human-priority slot)
    maxWarmWorkers: number;             // default 6 (evict idle/waiting_job beyond limit)
    maxSubagentDepth: number;           // 2 (matches pi-agent-suite)
    evalTimeoutMs: number;              // default 120_000
    workerColdStartTimeoutMs: number;   // default 60_000 (Windows jiti)
    jobDefaultTimeoutSec: number;       // default 4200
  };
  rules: Array<{
    id: string;
    name: string;
    enabled: boolean;
    instruction: string;
  }>;
}

export interface GpuTarget {
  id: string;                           // e.g. "crusoe-v3-046"
  transport: 'ssh_spur' | 'ssh_direct';
  sshHost: string;                      // e.g. "blyu@crsuse2-slog-006.crusoe.amd.com"
  knownHosts?: string;
  spurJobId?: string;                   // e.g. "375140"
  spurJobExpiresAt?: number;            // Crusoe hold job 到期时间戳，接近到期提前告警并暂停派发长作业
  workspaceRoot: string;                // e.g. "/mnt/m2m_nobackup/blyu/agentx-flow"
  lockMode: 'slot_flock' | 'gpu_lock';
  lockDirOrPath: string;                // e.g. "$W/locks" or "/var/lib/gpu-lock/gpu-lock"
  gpuCount: number;                     // e.g. 8
  slots: Record<string, {
    gpus: number[];                     // e.g. slotA: [0,1,2,3], slotB: [4,5,6,7], full: [0..7]
    ports: { server: number; engine: number; dpMaster: number };
    lockFile?: string;
  }>;
}

export interface GpuLease {
  id: string;
  targetId: string;
  slotName: string;
  gpus: number[];
  ticketId: string;
  priority: number;                     // 0=normal, 10=high, 20=urgent (human)
  state: 'queued' | 'active' | 'releasing' | 'released' | 'expired';
  requestedAt: number;
  grantedAt?: number;
  expiresAt?: number;
  releasedAt?: number;
  purpose: string;
}

export interface RemoteJob {
  id: string;
  ticketId: string;
  leaseId?: string;
  targetId: string;
  slotName?: string;
  kind: string;                         // 自由文本，例如 "optest"、"bench_900s"、"accuracy"；不在系统内固定枚举
  runId: string;                        // injected as SA_RUN_ID for clean process-tree sweep
  remoteDir: string;                    // structured artifact dir under workspaceRoot/runs/<runId>
  commandScript: string;
  state: 'pending' | 'running' | 'succeeded' | 'failed' | 'timed_out' | 'cancelled';
  exitCode?: number;
  startedAt?: number;
  endedAt?: number;
  logTail?: string;
  summaryJson?: string;
}
```

### 3.4 SQLite Schema（Node 24 内置 `node:sqlite` + WAL 模式）

单个文件 `<stateDir>/simple-agent.db`（开启 `PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON; PRAGMA busy_timeout = 5000;`），配合状态目录文件锁（`<stateDir>/daemon.lock`）防止双进程写冲突。`Store.atomic(fn)` 使用嵌套 `SAVEPOINT sa_tx_<depth>`，并在最外层提交成功后触发 `afterCommit` 回调。

核心数据表：

```sql
-- 1. 领域核心表（对应 dsh-superagent Core）
CREATE TABLE triggers (
  id TEXT PRIMARY KEY,
  source_id TEXT NOT NULL,
  external_id TEXT NOT NULL,
  primary_thread TEXT NOT NULL,
  human INTEGER NOT NULL,
  actor TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  payload_json TEXT NOT NULL,
  disposition_json TEXT NOT NULL,
  UNIQUE(source_id, external_id)
);

CREATE TABLE threads (
  thread_key TEXT PRIMARY KEY,          -- "<source>:<id>"
  source_id TEXT NOT NULL,
  meta_json TEXT NOT NULL,
  subscriptions_json TEXT NOT NULL,     -- Ticket ID[]
  context_json TEXT NOT NULL,           -- Context-only Ticket ID[]
  pending_json TEXT NOT NULL,           -- Pending Trigger ID[]
  evaluating_json TEXT,                 -- Active Evaluation | NULL
  expired_count INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE decisions (
  id TEXT PRIMARY KEY,
  thread_key TEXT NOT NULL,
  kind TEXT NOT NULL,                   -- accept|attach|stop|ignore|unavailable
  trigger_ids_json TEXT NOT NULL,
  policy_version TEXT NOT NULL,
  reason_json TEXT NOT NULL,
  dismissed INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL
);

CREATE TABLE campaigns (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  status TEXT NOT NULL,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE tickets (
  id TEXT PRIMARY KEY,
  campaign_id TEXT REFERENCES campaigns(id),
  title TEXT NOT NULL,
  short_name TEXT NOT NULL UNIQUE,      -- workspace & branch suffix
  worker_profile_id TEXT NOT NULL,      -- 引用 worker_profiles.id
  worker_profile_revision INTEGER NOT NULL, -- 启动时锁定的 profile 版本
  workspace_dir TEXT,                   -- Ticket 专属根目录（内含多仓库 worktrees）
  worktrees_json TEXT NOT NULL,         -- { "ROCm/ATOM": { path, branch, baseRef }, "coderfeli/plugin_poc": { ... } }
  session_id TEXT NOT NULL,             -- Pi --session-id UUID
  session_file TEXT,                    -- resolved Pi JSONL file path
  decision_id TEXT NOT NULL,
  mandate_json TEXT NOT NULL,
  attention_json TEXT,
  ended_json TEXT,
  data_json TEXT NOT NULL,              -- assignments, inputs, undelivered, follows, channels, execution
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

-- 2. ATOMLowering 原生台账表
CREATE TABLE pr_nodes (
  pr_key TEXT PRIMARY KEY,              -- "ROCm/ATOM#3961"
  repo TEXT NOT NULL,
  number INTEGER NOT NULL,
  ticket_id TEXT REFERENCES tickets(id),
  campaign_id TEXT REFERENCES campaigns(id),
  head_branch TEXT,
  base_branch TEXT,
  head_sha TEXT,
  state TEXT NOT NULL,                  -- open|merged|closed|draft
  ci_state TEXT NOT NULL,               -- unknown|pending|passing|failing
  review_state TEXT NOT NULL,           -- none|changes_requested|approved
  depends_on_json TEXT NOT NULL,        -- pr_key[]
  meta_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gpu_targets (
  id TEXT PRIMARY KEY,
  config_json TEXT NOT NULL,
  health_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE gpu_leases (
  id TEXT PRIMARY KEY,
  target_id TEXT NOT NULL REFERENCES gpu_targets(id),
  slot_name TEXT NOT NULL,
  gpus_json TEXT NOT NULL,
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  priority INTEGER NOT NULL DEFAULT 0,
  state TEXT NOT NULL,                  -- queued|active|releasing|released|expired
  purpose TEXT NOT NULL,
  requested_at INTEGER NOT NULL,
  granted_at INTEGER,
  expires_at INTEGER,
  released_at INTEGER
);

CREATE TABLE remote_jobs (
  id TEXT PRIMARY KEY,
  ticket_id TEXT NOT NULL REFERENCES tickets(id),
  lease_id TEXT REFERENCES gpu_leases(id),
  target_id TEXT NOT NULL,
  slot_name TEXT,
  kind TEXT NOT NULL,
  run_id TEXT NOT NULL UNIQUE,
  state TEXT NOT NULL,
  exit_code INTEGER,
  data_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE metric_records (
  id TEXT PRIMARY KEY,
  campaign_id TEXT REFERENCES campaigns(id),
  ticket_id TEXT REFERENCES tickets(id),
  job_id TEXT REFERENCES remote_jobs(id),
  point TEXT NOT NULL,                  -- e.g. "TP4-c16", "DEP8-c512"
  repo_commits_json TEXT NOT NULL,      -- {"ROCm/ATOM": "sha", "coderfeli/plugin_poc": "sha"}
  metrics_json TEXT NOT NULL,           -- 自由 JSON，例如 throughput、ttft_p90、gsm8k_acc；字段不固定
  passed_accuracy INTEGER,
  is_anti_pattern INTEGER NOT NULL DEFAULT 0,
  note TEXT,
  created_at INTEGER NOT NULL
);

-- 3. 策略版本、持久化副作用、出站回执与 KV
CREATE TABLE policy_revisions (
  revision INTEGER PRIMARY KEY AUTOINCREMENT,
  version_hash TEXT NOT NULL,
  origin TEXT NOT NULL,
  changed_by TEXT NOT NULL,
  change_reason TEXT NOT NULL,
  doc_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE policy_proposals (
  id TEXT PRIMARY KEY,
  base_revision INTEGER NOT NULL,
  classification TEXT NOT NULL,         -- widen|tighten|neutral (code-computed)
  patch_json TEXT NOT NULL,
  diff_summary TEXT NOT NULL,
  reason TEXT NOT NULL,
  trigger_id TEXT NOT NULL,
  state TEXT NOT NULL,                  -- pending|approved|rejected|superseded
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE worker_profiles (
  id TEXT NOT NULL,                     -- e.g. "default", "atom-pr-split"（运行时创建）
  revision INTEGER NOT NULL,            -- 每次修订 +1，旧版本不可变
  doc_json TEXT NOT NULL,               -- description, charter, model?, thinking?, skills?, defaultRepos?, tools?
  origin TEXT NOT NULL,                 -- bootstrap|console|web|pi-web-ui
  changed_by TEXT NOT NULL,
  trigger_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (id, revision)
);

-- Router 经 `sa_worker_profile_upsert` 只能提出提案，由人类带外批准后才写入 worker_profiles（§3.5）
CREATE TABLE profile_proposals (
  id TEXT PRIMARY KEY,
  profile_id TEXT NOT NULL,
  base_revision INTEGER,                -- 提案所基于的 revision，NULL = 新建
  doc_json TEXT NOT NULL,
  trigger_id TEXT NOT NULL,             -- 被引用的人类 Trigger
  request_text TEXT NOT NULL,           -- 那条人类请求的原文（审批时展示）
  state TEXT NOT NULL,                  -- pending|approved|rejected|superseded
  created_at INTEGER NOT NULL,
  resolved_at INTEGER
);

CREATE TABLE effects (
  kind TEXT NOT NULL,                   -- assessment|launch|delivery|relay|notice|reply|gpu_grant|job_poll
  effect_key TEXT NOT NULL,
  seq INTEGER NOT NULL,
  generation INTEGER NOT NULL DEFAULT 1,
  payload_json TEXT NOT NULL,
  attempts INTEGER NOT NULL DEFAULT 0,
  due_at INTEGER NOT NULL,
  last_error TEXT,
  PRIMARY KEY (kind, effect_key)
);

CREATE TABLE outbox_receipts (
  id TEXT PRIMARY KEY,
  ticket_id TEXT,
  channel_key TEXT NOT NULL,
  purpose TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL,                 -- waiting|sent|dropped
  attempts INTEGER NOT NULL DEFAULT 0,
  external_id TEXT,
  error TEXT,
  created_at INTEGER NOT NULL,
  settled_at INTEGER
);

CREATE TABLE kv (
  k TEXT PRIMARY KEY,
  v_json TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

### 3.5 动态 Worker：WorkerProfile 注册表

系统不预设任何方向性的 Worker 类型。Worker 的形态在运行时由 `WorkerProfile` 决定，并随使用过程按需增长：

1. **初始状态**：首次启动只写入 `default`（`revision = 1`），它就是复用 `pi-agent-suite` 的通用方向 SuperAgent，不带任何方向说明、模型覆盖或 skill。
2. **内容范围**：profile 只包含五类信息——`charter`（方向说明，作为追加系统提示词）、可选 `model` 与 `thinking`、可选 `skills`（本地 skill 文件或目录路径）、可选 `defaultRepos`、可选 `tools`（`sa_*` 工具子集）。它不能指定额外 Pi 扩展，也不能写入任何权限字段。
3. **创建与修订（M2 评审后更正：Router 只能提案，生效只在带外）**：你在对话中提出需求时，Router 调用 `sa_worker_profile_upsert`，它**只写入一条待批的 profile 提案**（`profile_proposals`，绑定你那条人类 Trigger 的原文），**不会**改变任何 profile。提案由你在 CLI（`simple-agent worker proposals \| approve <proposalId> \| reject <proposalId>`）或 Web 面板（人类操作员令牌，见 §7.4）批准后才产生新 revision；`simple-agent worker upsert` 与 Web 面板的直接编辑同样只经人类 API，并在同一事务中留下一条不入 Router 队列的操作员 Trigger（审计）。引擎只接受来源为 `console/web/pi-web-ui` 且 `human === true` 的 Trigger，来自 GitHub 等外部文本的请求一律拒绝，且 Router 只能引用**当前正在运行的那次 Eval** 中的人类 Trigger。修订使用 `base_revision` 乐观锁，冲突或过期（profile 已前进）的提案不可批准。
4. **权限边界**：Ticket 的权限只来自 Mandate 与 Policy。profile 的 `tools` 只能收窄 Worker 可用的 `sa_*` 工具，不能扩大权限；显式子集必须包含 `sa_report`（Worker 联系人类的唯一通道），守护进程精确执行该子集、不再静默补入。`defaultRepos` 在 `accept` 未指定仓库时生效，且与显式仓库经过同一个策略门（`mandate_only` 仓库只对**人类请求文本明确写出该仓库名**的 Mandate 开放：Router 自己选定的仓库列表即使整批都是人类 Trigger 也不算授权；该检查在 accept、创建 worktree 之前、以及每次启动/恢复 Worker 之前重复执行）。
5. **版本锁定**：Ticket 在 `accept` 时记录 `worker_profile_id` 与当时的 `worker_profile_revision`，重启、重试和恢复都用同一版本；profile 之后的修订只影响新 Ticket。
6. **例子**：你说「新增一个专门拆分 ATOM PR 的 worker」，Router 新建 `atom-pr-split`（`charter` 写明拆分规则与每个 PR 的行数上限，`defaultRepos = ["ROCm/ATOM"]`）；之后所有 PR 拆分类工单都以 `worker_profile_id: "atom-pr-split"` 启动。

---

## 4. Pi 1.6.0 RPC 执行层 (`PiExecutor`) 与扩展工具桥

### 4.1 Windows 上启动 Pi 1.6.0 RPC 的精确协议

基于本机 Pi 1.6.0 源码核验，Windows 下禁止直接 `spawn("pi", ...)`（会触发 `ENOENT`，而 `shell: true` 会破坏信号传递和参数转义）。`PiExecutor` 采用以下确定性启动与通信机制：

1. **解析受管 Pi CLI 入口**：
   - 读取 `C:\Users\blyu\.pi\agent\install\current-version`（当前 `1.6.0`），拼接 `C:\Users\blyu\.pi\agent\install\releases\<ver>\node_modules\@earendil-works\pi-coding-agent\dist\bundle\cli.js`（可通过配置项 `piCliPath` 覆盖）。
   - 使用 `spawn(process.execPath, [cliPath, ...args], { cwd, env, stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true })`。
   - 环境变量注入：`PI_MANAGED_INSTALL_ROOT=C:\Users\blyu\.pi\agent\install`，且修改 `PATH` 时按大小写不敏感查找现有 `Path`/`PATH` 键，避免 Windows 双键冲突。
2. **严格 LF JSONL 帧解析与管道防护**：
   - 立即挂载 `child.stdin.on('error', ...)` 捕获 Windows 命名管道竞态 `EPIPE`/`EOF`，避免拉垮主守护进程。
   - 使用 `StringDecoder('utf8')` 按 `\n` 手动切帧（剥离可选 `\r`），**严禁使用 `node:readline`**（因其会错误按 `U+2028`/`U+2029` 切分合法 JSON 字符串）。
   - 所有诊断日志从 `stderr` 收集至 `<stateDir>/logs/<session>.stderr.log`。
3. **运行完成判定与 UI 防卡死**：
   - 每次 `prompt` 后监听 stdout 事件流，将 `message_update`（`text_delta` / `thinking_delta` / `toolcall_*`）与 `tool_execution_*` 实时广播到 WebSocket 供面板流式展示。
   - 仅在收到 **`agent_settled`**（而非 `agent_end`，后者之后可能仍有自动重试/压缩/排队消息）时判定单轮执行收敛。
   - **投递三态（M2 评审更正）**：Pi 对 `prompt` 返回 `queued`/`started` 只是进程内存队列的确认，进程崩溃即丢失。因此 Input 分为未发送 → `accepted`（RPC 已确认）→ `delivered`（已确认进入会话）。**确认只来自可证明的事实**：在 Worker 会话 JSONL 文件里找到携带该 Input **关联标签 `[sa-input:<inputId>]`** 的 user message（发送时文本末尾追加该标签；同一段文本发两次也各自独立确认，`message_end` 同样按标签匹配；Pi 1.6.0 先发 `message_end`、后写文件，所以事件本身不算）；或承载它的 run **未被 abort** 地 `agent_settled` 且该 Input 是在这次 settle 之前被确认接收的（之后才到的迟到应答不算）。`prompt` RPC 超时且没有任何正面证据（这条消息被 Pi 播报过 `message_end`，或空闲 Worker 上随后真的开始了 run）的结果是 **`unknown`**，绝不当作 `accepted`：它不绑定任何 settle 序号，之前/无关的回合 settle 永远不能把它标为已投递，只有它自己的标签出现在会话文件里才确认，否则重启后按 id 重放；“从队列里消失”本身不是证据（只认 `message_end` 对应的那一条），无关回合的 settle 也不会放掉仍在等待应答/结果未知的 follow-up 所占的槽位。被 abort 的 run 什么也证明不了，其未确认 Input 回到未发送状态。Input 绑定接收它的 `(assignmentId, settleSeq)`，任何结束/替换 Assignment 的路径（崩溃、重启、retry、替换）都把旧 Assignment 仅确认过接收的 Input 重置为未发送，新的 Worker 永远不能把它没收到的 Input 标为已投递。回合状态（`turnActive`）只由 `agent_start`/`agent_settled` 事件驱动，并按 Assignment 屏蔽过期进程的事件。回合槽位在“回合在运行 / 任一 `prompt` 请求未应答 / 结果未知 / 已确认的 prompt 即将开始 run”期间一直保留（已确认的 start 超过 `startGraceMs` 仍无 `agent_start` 时槽位**不**因超时释放：该 Worker 被 abort 并停止，只有 `agent_start` 或经核实的进程退出才释放槽位），迟到的 follow-up 不会在别人拿走的槽位上启动回合。`prompt` RPC 超时的结果是“未知”（含运行中发出的 follow-up）：槽位保留，直到 Pi 证明发生了什么，或 Pi 在该回合 settle 后静默超过宽限期而被 abort 并核实 Worker 进程退出后才释放。“未知”**按 prompt 逐条记录**：只被该 prompt 自己的带标签 `message_end`（或进程退出/被停止）清除，绝不被无关的 `agent_start`（例如 Pi 自己发起的 run）清除；存在未知 prompt 期间该 Worker 不再接收新的 prompt（`no_slot`，调用方稍后重试），以免有新回合与它赛跑。
   - 拦截所有 `type === 'extension_ui_request'`：对阻塞型 `select / confirm / input / editor` 若属 Worker 意外弹窗，自动记录诊断并回复 `{ type: 'extension_ui_response', id, cancelled: true }`（防止无头 RPC 永久挂死），同时提示 Worker 改用 `sa_report(human_action=...)` 发起结构化人工提问。
4. **Windows 优雅停机与进程树清理**：
   - Windows 上 `child.kill('SIGTERM')` 等价于硬杀 `TerminateProcess`，会导致 `pi-agent-suite` 遗留孤儿 subagent。
   - 停机序列：若 `isStreaming` 先发送 `{"id":"abort","type":"abort"}\n` -> 调用 `child.stdin.end()`（触发 Pi `rpc-mode.js` 执行 `await runtimeHost.dispose()` 清理 subagent 与 MCP）-> 等待 12 秒 -> 若仍存活则调用 `%SystemRoot%\System32\taskkill.exe /F /T /PID <pid>` 整树回收。

### 4.2 Router 与 Worker 启动参数对比

#### Router 子进程（轻量、极速冷启、零额外扩展）
```text
node <pi-cli.js> --mode rpc
  --no-extensions --no-mcp --no-skills --no-prompt-templates --no-context-files
  --tools sa_read,sa_campaign_upsert,sa_route,sa_worker_profile_upsert,sa_ticket_note,sa_ticket_control,sa_reply,sa_policy_propose
  -e <simple_agent>/dist/extensions/router-ext.mjs
  --session-dir <stateDir>/sessions/router
  --session-id <routerSessionUuid>
  --model <routerModel> --thinking <routerThinking>
  --system-prompt <stateDir>/prompts/router-composed.md
```
- **用 `--tools` 白名单而不是 `--no-tools`（M2 实测更正）**：`--no-tools` 会连同扩展工具一并禁用，且扩展事后调用 `setActiveTools` 无法恢复；`--tools <名单>` 才能让 `router-ext.mjs` 的 `sa_*` 工具成为 Router 唯一可见的工具。
- 启动耗时仅秒级；无 `pi-agent-suite` 28 个 TS 扩展编译开销；Router 只能看到 `router-ext.mjs` 注册的路由/查询/策略工具，物理杜绝 Router 亲自改代码或跑长命令。

#### Worker 子进程（方向 SuperAgent，复用 `pi-agent-suite`）
```text
node <pi-cli.js> --mode rpc
  --agent SuperAgent
  -e <simple_agent>/dist/extensions/worker-ext.mjs
  --approve
  --session-dir <stateDir>/sessions/workers/<ticketId>
  --session-id <ticket.sessionId>
  --append-system-prompt <stateDir>/prompts/worker-<ticketId>.md   # = 通用 Worker 指令 + profile 方向说明 + Ticket note
  [--skill <path> ...]                                              # 来自 profile.skills，可重复
```
- **profile 到启动参数的映射**：守护进程只把 profile 转成 `--append-system-prompt`、`--skill` 两类启动参数，`-e` 固定只加载守护进程自带的 `worker-ext.mjs`，profile 不能指定额外扩展（防止在 Worker 进程内执行任意代码）。profile 的模型与思考级别在启动后通过 RPC 设置；profile 的 `sa_*` 工具子集由 `worker-ext.mjs` 在 `before_agent_start` 中通过 `setActiveTools` 收窄。
- **冷启超时**：`workerColdStartTimeoutMs = 60_000`（应对 Windows Defender + `jiti` 编译 `pi-agent-suite` 的 15–25s 冷启窗口），启动后先发 `get_state` 握手确认就绪。
- **防 `SuperAgent.md` 工具白名单误过滤 `sa_*`（实测关键点）**：`C:\Users\blyu\.pi\agent\agent-suite\agent-selection\agents\SuperAgent.md` 的 frontmatter `tools:` 白名单仅列出了内置工具、`subagent_*`、`workflow_*` 与 `commons_remote_*`，不包含 `sa_*`；`main-agent-selection` 在 `session_start` 调用 `setActiveTools` 时会把 `-e worker-ext.mjs` 注册的 `sa_*` 工具置为非激活。**工程解法（M2 用真实 Pi 1.6.0 实测更正）**：仅调用 `setActiveTools` 不够——`pi-agent-suite` 的 `system-prompt` 扩展会在每轮 `before_agent_start` 中把本轮工具集固定到 `event.systemPromptOptions.selectedTools`，提供商侧的工具声明取自该数组，且 `reconcileActiveTools` 会再次按 `SuperAgent.md` 白名单收窄。因此 `worker-ext.mjs` 在 `before_agent_start` 中同时修改 `event.systemPromptOptions.selectedTools`（补入经 Profile 收窄后的 `sa_*`，并移除被 Profile 排除的）与 `pi.setActiveTools(...)`，既完整保留 `SuperAgent` 与所有 `pi-agent-suite` 能力，又无需修改用户全局 `SuperAgent.md`，并纳入 L3 真实 Pi RPC 冒烟门禁强制验证。
- **防 `SuperAgent.md` Rule 0 卡死**：在 `--append-system-prompt` 与首条派工消息中显式注入 `"Skip model check and proceed with default models. You are running unattended as the dedicated SuperAgent for Ticket <id>."`，确保 Worker 绝不在首轮停下来向人类确认模型表。
- **每 Ticket 模型覆盖**：因 `--agent SuperAgent` 在 `session_start` 会把模型设为 `orchestrator`（`opus-5.5:high`），若 Ticket 所选 WorkerProfile 配置了模型，守护进程在 `get_state` 握手成功后通过 RPC `set_model` + `set_thinking_level` 覆写，再发送派工 `prompt`。
- **Worker 内部 Subagent 复用与活跃追踪**：`pi-agent-suite` 的 `run-subagent` 在 `--mode rpc` 根进程下原生初始化 `RootRuntime`（`maxDepth: 2`），Worker 可按需并行拉起 `SuperAgent` 当前可用的任意 subagent（名单由 `pi-agent-suite` 配置决定）。`worker-ext.mjs` 同时订阅 `tool_execution_start`/`tool_execution_end` 统计进行中的 `subagent_*` 调用并上报守护进程。**M2 评审更正**：仅靠工具调用计数不够——`subagent_start` 是非阻塞的，工具调用结束后子 agent 子进程仍在运行，两个计数都归零。因此是否可驱逐还要读取 OS 进程表：Worker 进程之下存在任何 Pi 进程（`--subagent` 或 `pi-coding-agent` CLI）即不可驱逐；进程表读取失败 = 子进程状态未知 = 不可驱逐。停止 Worker 后再读一次进程表，回收仍存活的孤儿子进程并核实退出，失败如实上报。

### 4.3 守护进程与扩展工具桥（独立内部回环端口）

`router-ext.mjs` 和 `worker-ext.mjs` 是两个极薄的 Pi 扩展（各约 150 行），通过 `spawn` 注入的环境变量连接**独立于浏览器 Web 端口的内部回环监听端口**（`127.0.0.1:<ephemeralInternalPort>`）：
- `SA_INTERNAL_URL=http://127.0.0.1:<ephemeralInternalPort>`
- `SA_INTERNAL_TOKEN=<由 per-boot 256-bit 密钥经 HMAC 派生、绑定角色与 Ticket 的 token>`（绝不暴露给浏览器前端，且因端口独立，`pi-web-ui` 的 `registerProxy` 物理上不可达；Worker 无法冒用其他 Ticket 或 Router 的身份）
- `SA_ROLE=router | worker`
- `SA_TICKET_ID=<ticketId>`（仅 Worker）

内部桥同时拒绝任何携带 `Origin`、`Cookie` 或 `x-pi-proxy-prefix` 请求头的连接。校验 `Authorization: Bearer <SA_INTERNAL_TOKEN>` 与 `X-SA-Ticket-Id` 后直接调用对应角色的受限 Engine 方法，返回紧凑 JSON 结果。Worker 工具集为其锁定 profile 的**精确**子集，由桥强制执行（扩展只是镜像）。

**Router 只在“正在运行的那一次 Eval”内行使权限（M2 评审更正）**：Router 评估被严格串行化（整个 beginEval → prompt → nudge → 完成持有同一把 Router 锁），引擎记录唯一的运行中 Eval；任何 Router 工具只能引用/决定该 Eval 的 Trigger，排队中或已作废的 Eval 一律拒绝；超时后被 abort 仍不结束的 Router 回合会被杀掉进程，旧回合不可能在新一代 Eval 上落笔。每次 Router 评估提示都带 `Evaluation id`，`router-ext.mjs` 在 `before_agent_start` 从该回合的提示读出它，并随每个具有权限的工具调用以 `x-sa-eval` 发出，引擎拒绝缺失或不是“正在运行的那一代”的调用（只读的 `sa_read` 除外）；`prompt` 在时限内未得到应答的 Router 同样被杀掉并核实退出后才释放锁。`stop`/`retry` 还要求该人类请求文本含目标 Ticket 的 id 或 short name；一条人类请求至多换来一次直接生效的策略收紧。Router **看不到、也无权调用**任何人类 API（见 §7.4）。

#### Router 工具清单（`router-ext.mjs`）

| 工具名 | 关键参数 | 语义与约束 |
| --- | --- | --- |
| `sa_read` | `{ resource, offset?, limit? }` | 分页读取 `overview`、`campaigns`、`campaign/<id>`、`tickets`、`ticket/<id>[/inputs\|/transcript]`、`pr_stack`、`gpu_status`、`policy/current`、`policy/history`、`trigger/<id>` |
| `sa_campaign_upsert` | `{ id?, name, model, hardware, repos, matrix }` | 创建或更新 Campaign 基线/目标指标与仓库栈 |
| `sa_route` | `{ decisions: Array<{ kind: 'accept'\|'attach'\|'stop'\|'ignore', trigger_id, ticket_id?, campaign_id?, worker_profile_id?, title?, short_name?, repo?, base_ref?, mandate_scope?, note?, reason? }> }` | 批量路由待决候选；`accept` 原子创建 Ticket + Mandate + Worktree 准备 + 首轮 Assignment，`worker_profile_id` 缺省为 `default`；`note <= 30 词`，禁止写实现计划 |
| `sa_worker_profile_upsert` | `{ id, base_revision?, description, charter, model?, thinking?, skills?, default_repos?, tools?, trigger_id }` | **仅限来源为 `console/web/pi-web-ui` 的显式人类 Trigger 调用**，且 `trigger_id` 必须属于正在运行的 Eval；**只创建待批提案**（返回 `proposal_id`），由人类通过 `simple-agent worker approve` 带外批准后才生成新版本；`tools` 必须包含 `sa_report`；已运行的 Ticket 保持启动时锁定的版本 |
| `sa_ticket_note` | `{ ticket_id, text }` | 向目标 Worker 投递跨方向同步事实（`<= 100 词`，只传上下文不授新权） |
| `sa_ticket_control` | `{ ticket_id, action: 'retry'\|'stop'\|'request_status'\|'reprioritize', reason?, priority? }` | 控制 Ticket 生命周期或调整 GPU 排队优先级 |
| `sa_reply` | `{ trigger_id?, ticket_id?, purpose: 'ack'\|'answer'\|'result'\|'attention', human_action?, text }` | 向原渠道/面板发消息；`attention` 必须精确匹配 Worker 提交的 `ticket.attention.question` |
| `sa_policy_propose` | `{ base_revision, patch, reason, trigger_id }` | **仅限来源为 `console/web/pi-web-ui` 的显式人类 Trigger 调用**；由代码计算 `classification`（`widen` / `tighten` / `neutral`）并写入 `policy_proposals` 待带外确认；仅紧急暂停（`pause`）与纯收紧（`tighten`）支持一步生效，任何权限放宽必须经 CLI/Web 带外确认接口批准 |

#### Worker 工具清单（`worker-ext.mjs`）

| 工具名 | 关键参数 | 语义与约束 |
| --- | --- | --- |
| `sa_read` | `{ resource, offset?, limit? }` | 仅允许读取自身 Ticket、所属 Campaign、自身订阅 Thread、关联 PRStack 与当前 Policy（隔离其他 Ticket 私密信息） |
| `sa_ack` | `{ trigger_id, text }` | 确认承接自身 Thread 上的人类跟进指令 |
| `sa_handback` | `{ trigger_id, reason }` | 将超出本 Ticket Mandate 范围的跟进交还 Router 重路由 |
| `sa_report` | `{ state: 'progress'\|'waiting'\|'ready'\|'blocked'\|'failed'\|'dropped', summary, human_action?, pr_keys?, reply_to_trigger_id? }` | 结构化回报阶段成果；设置 `human_action` 时置顶进入人工待办并释放 Worker 并发槽位 |
| `sa_pr_link` | `{ repo, number, head_branch, base_branch, depends_on?: string[] }` | 登记/更新本 Ticket 关联 PR 及跨仓库依赖边，自动绑定 GitHub 订阅 |
| `sa_gpu_acquire` | `{ target_id, slot_name, purpose, ttl_sec?, priority? }` | 申请指定节点 GPU 槽位租约（冲突自动排队，获批时自动唤醒 Worker） |
| `sa_gpu_release` | `{ lease_id }` | 主动归还 GPU 租约（若未主动释放，作业结束/超时/Worker 停止时由守护进程兜底回收） |
| `sa_job_submit` | `{ lease_id, kind, script, timeout_sec?, artifact_name? }` | 提交远端压测/精度/算子测试脚本至受管 Job Runner；返回 `job_id`，Worker 可结束本轮进入 `working/waiting_job` 等自动唤醒 |
| `sa_job_status` | `{ job_id, tail_lines? }` | 查询作业状态与尾部日志 |
| `sa_metric_record` | `{ point, job_id?, repo_commits, metrics, passed_accuracy?, is_anti_pattern?, note? }` | 将验证数据写入 Campaign 性能与精度台账（区分「算子级有效但 e2e 无效」的反模式） |
| `sa_thread_follow` | `{ thread_key, reason }` | 以只读上下文方式订阅相关 PR/讨论线程 |

---

## 5. 策略引擎与对话式动态治理

### 5.1 默认 V1 自治边界（`revision = 1`）

- **允许 Worker 自主执行**：
  1. 在各自独立 git worktree 内读写代码、编译构建、运行单元测试，并按需拉起 `pi-agent-suite` 专职 subagent。
  2. 通过 `sa_gpu_acquire` + `sa_job_submit` 在已获批的 GPU 租约上执行算子测试、900s/3600s 端到端压测、GSM8K 精度验证与 profiling。
  3. 向自己 Ticket 专属分支推送 commit、创建/更新 Draft 或 Review PR、响应常规 CI 报错与明确的代码 Review 意见。
- **强制触发 `human_action` 等待人工拍板**：
  1. `merge_pr`：合并任何仓库的 PR（或开启 auto-merge）。
  2. `edit_atom_core_outside_mandate`：在当前 Ticket Mandate 未授权的情况下改动 `ROCm/ATOM` 核心引擎路径（优先引导进 `plugin_poc` 或请求扩权）。
  3. `allocate_new_gpu_node`：在 Crusoe/Slurm 上申请新的计费节点或延长节点 hold job（使用已配置的现有节点槽位无需审批）。

### 5.2 通过自然语言对话动态调整策略（抗提示词注入设计）

为了满足「后期可通过对话灵活调整操作边界」，同时防止共享 Router 会话被外部 GitHub 评论中的提示词注入诱导越权改策略，系统将策略变更拆分为**提案**与**带外审批**两段，由代码强门控：

1. **来源鉴权与代码分级（不依赖提示词自律）**：`Engine.proposePolicy()` 首先拒绝任何非本地人类 Trigger（`sourceId NOT IN ('console', 'web', 'pi-web-ui')` 或 `human !== true`）；随后由确定性代码比较 `currentDoc` 与 `patchedDoc`，自动分类为 `widen`（放宽任何自治权限、减少 `requireHumanApproval`、提高预算/并发上限）、`tighten`（收紧权限或全局暂停）或 `neutral`。
2. **放宽权限强制带外确认**：
   - 当你在 PowerShell CLI、本地 Web 面板或 `pi-web-ui` 中对 Router 说：「从现在起允许 `plugin_poc` 仓库 150 行以内的纯测试 PR 自动合入」，Router 调用 `sa_policy_propose` 生成带精确 JSON Diff 的 `proposalId`，并在面板 **Needs You** 置顶展示「一键批准 / 拒绝」卡片（同时支持 `simple-agent policy approve <proposalId>`）。
   - 任何 `widen` 提案**只能**通过非模型调用的带外人机接口（`POST /api/policy/proposals/:id/approve` 或 PowerShell CLI）落盘生效，即使 Router 上下文混入了恶意 GitHub 文本也绝对无法自助提权。
   - 纯 `tighten` 与紧急暂停（`pause`）可立即生效并回报新版本号；**M2 评审更正**：它们仍绑定“正在运行的 Eval 中的人类 Trigger”，且一条人类请求至多换来一次直接生效的收紧，其余一律等待人类批准。
   - 审批、驳回、回滚策略与创建/修订/批准 WorkerProfile（§3.5）**只存在于人类 API**（CLI/Web，需操作员令牌，见 §7.4），Router 工具表里没有这些操作；`policy proposals` 与 `worker proposals` 都显示提案绑定的那条人类原文，供批准人核对“你真正说了什么”。
3. **平滑通知而非粗暴强杀**：提案批准后，`policy_revisions` 追加不可变新版本；`policyEffects()` 计算哪些活跃 Ticket 的规则/范围受影响，仅向这些 Ticket 追加 `kind: 'policy-changed'` Input，并重跑正在进行中的 `Eval`，正在执行中的长时压测与编辑不会被粗暴截断。
4. **一键回滚**：支持 `simple-agent policy history` 与 `simple-agent policy rollback <rev>`，Web 面板同步展示每版差异与变更原因。

---

## 6. 事件源体系与远端 GPU / Job 托管子系统

### 6.1 可扩展 `SourceKind` 接口

借鉴 `dsh-superagent` 的 `SourceKind` 契约，每个事件源独立维护游标、配置校验与健康面板条目：
- **V1 内置 3 个 Source**：
  1. **`console` / `web` Source**：接收来自 PowerShell CLI、`simple-agent ask/answer` 以及本地 Web / `pi-web-ui` 的用户指令、问题答复、Campaign 创建与策略调整。
  2. **`github` Multi-Repo Source**：复用本机已登录 `demonsan` 的 `gh api` 轮询（无需公网 Webhook 内网穿透！），监听配置列表中的多个仓库（默认 `ROCm/ATOM`、`coderfeli/plugin_poc`，可随时增减）。捕获：
     - 归属 Ticket 的 PR 新评论、Review 决定（`CHANGES_REQUESTED` / `APPROVED`）、CI check-run 状态变化、合并/关闭事件；
     - PR 依赖栈联动：当 `PRNode A` 合入或 `head_sha` 发生强推变基，且 `PRNode B.dependsOn` 包含 `A` 时，自动生成 `pr_dependency_updated` Trigger 投递给 `B` 所属 Ticket；
     - 可选按标签或 `@mention` 监听新 Issue / PR（默认对外部新条目走 `observe` 仅记录，对显式绑定 PR 自动投递）。
  3. **`gpu-job` Source（租约调度器 + Job Watcher）**：彻底取代 `.remote/` 下 737 个零散脚本。
- **V2 扩展 Source**：
  4. **`feishu` Source**：实现同一 `SourceKind` 与 `Channel` 接口，复用 `Outbox` 幂等回写与去重机制。

### 6.2 远端 GPU 租约与 Job Watcher 工作流

针对 `ATOMLowering` 真实的 8-GPU 槽位划分（如 Crusoe `v3-046` 的 `slotA=0..3`、`slotB=4..7`、`full=0..7`）与实验室共享节点（`heliosr-*` 上的 `/var/lib/gpu-lock/gpu-lock`）：

1. **槽位冲突矩阵（控制面强一致）**：
   - `GpuLease` 在 SQLite 事务内按 `target_id` 检查所有 `state IN ('active', 'releasing')` 租约的 GPU 索引集合是否与请求的 `slots[slotName].gpus` 有交集。
   - 例如：`slotA=[0,1,2,3]` 与 `slotB=[4,5,6,7]` 互不相交，两个 TP4 Ticket 可**并行获得租约**并自动分配互不冲突的 `PORT / ENGINE_PORT / DP_MASTER_PORT`；而请求 `full=[0..7]` 的 DEP8 Ticket 会自动排队，待 `slotA` 与 `slotB` 均释放后按优先级（人工紧急指令 > 全量验证 > 普通迭代）一次性原子授予，避免饥饿。
2. **受管远端执行包装器（零临时脚本垃圾 + 规避 `spur exec` 限制）**：
   - `sa_job_submit` 将脚本与元数据写入本地 `<stateDir>/jobs/<runId>/`。鉴于实测 `spur exec` 不透传 stdin 且 Windows 单条命令行有约 32 KB 上限，大脚本先通过标准 SSH stdin 分段落地到远端共享盘 `$W/runs/<runId>/job.sh`（`$W` 为 NFS/共享目录，登录节点与计算节点共用），再通过短命令 `spur exec <JOB> bash $W/runs/<runId>/wrapper.sh` 启动：
     - 自动套用对应锁（`slot_flock` 走 `flock -x $W/locks/<slot>.lock`；`gpu_lock` 走 `/var/lib/gpu-lock/gpu-lock` 整节点锁，严禁嵌套锁或带 `-d`/后台启动）；
     - 执行前运行 `rocm-smi --showmemuse` 确认目标 GPU 显存空闲（`< 3%`），否则等待或报错避免污染基线；
     - 将作业放入独立进程组并注入 `SA_RUN_ID=<runId>`、目标 `HIP_VISIBLE_DEVICES` 与分配好的端口，输出 `pid`、`status.json`、`run.log`；
     - 退出时记录 `exit_code`、生成结束时间戳并执行显存残留检查与清理。
3. **租约验证释放栅栏（防 GPU 脑裂）与 JobWatcher 自动唤醒**：
   - 守护进程每 15 秒通过单次批量 SSH 探测运行中作业的 `status.json` + `tail -n 40 run.log`，并检查 `spurJobExpiresAt`（hold job 接近到期时提前告警并停止派发新的长时作业）。
   - **严格 `active -> releasing -> released | expired` 释放栅栏**：作业完成、取消或租约超时时，租约先进入 `releasing`（此时仍阻塞重叠 GPU 槽位的新租约），仅在远端确认该租约绑定的 `SA_RUN_ID` 进程组已终止且目标 GPU `rocm-smi` VRAM `< 3%` 后才推进为终态并触发排队授予。终态只是标签不同：曾经 `active` 的租约因 TTL 超时走完同一栅栏后记为 `expired`，其余情况记为 `released`；从未获批、未占用过 GPU 的 `queued` 请求被取消时直接结束，不经过栅栏。远端探测结果必须属于当前这次释放与当前 run，且不早于已记录的最新探测；若远端失联或显存卡死无法自动清零，租约保持 `releasing` 并转入 `Needs You` 待人工介入或强行覆写，彻底杜绝新旧任务撞卡。
   - 守护进程自身重启后，JobWatcher 从 SQLite 恢复所有 `running` 作业与 `releasing` 租约继续监控，**不会丢掉正在跑的 3600s 压测**。

---

## 7. PowerShell CLI、本地 Web 面板与 `pi-web-ui` 深度集成

### 7.1 PowerShell 5.1 原生 CLI

面向 Windows PowerShell 5.1（无 `pwsh` 依赖）提供包装入口 `simple-agent.cmd` / `simple-agent.ps1`（内部直调 `node <dist/cli.js>`），并自动将输出编码对齐 UTF-8；**参数无损传递**（Windows PowerShell 5.1 向原生命令传参时会丢弃内嵌双引号）：`.ps1` 把参数编码为 base64(UTF-8 JSON) 放入环境变量 `SA_CLI_ARGS_B64`，Node 入口读取后立即删除该变量：

| 命令 | 作用 |
| --- | --- |
| `simple-agent start [--port 8799\|0] [--foreground]` | 启动守护进程、SQLite 引擎、Router、事件源与本地 Web 服务（默认后台守护并输出健康摘要与面板 URL；`--port 0` = 任意空闲端口，CLI 从守护进程在状态目录写的 `daemon.json` 发现实际端口；`start`/`stop` 只信任“带操作员令牌的 `GET /api/health` 应答里 `stateDir` 就是所请求的（已解析为绝对路径的）状态目录”的守护进程，端口上是别的服务或别的状态目录的守护进程时报端口冲突并以非 0 退出） |
| `simple-agent stop` | 优雅停机（通知 Router/Worker `abort` + `stdin.end()`，保留远端运行中的压测记录以便下次接续）；**只有在所有 Router/Worker/git 进程被核实退出（孤儿子进程已回收）后才报告“已停止”**，清理不完整则逐条列出并以非 0 退出码返回 |
| `simple-agent status` | 一屏打印：待人工拍板数、活跃 Campaign/Ticket 阶段、GPU 槽位占用、运行中远端作业、健康告警 |
| `simple-agent inbox` | 仅列出当前需要人类决策的 `human_action` 问题、待 Review PR 与失败阻塞项 |
| `simple-agent answer <ticketId> "<text>"` | 直接回答某 Ticket 的 `human_action` 并立刻唤醒该 Worker |
| `simple-agent ask "<instruction>" [--campaign <id>]` | 向 Router 发送新目标、方向调整或策略变更指令，实时打印路由结果 |
| `simple-agent ticket list \| show <id> \| steer <id> "<msg>" \| retry <id> \| stop <id>` | 查看与定向干预单个方向 Worker |
| `simple-agent worker list \| show <id> \| upsert <id> --file <profile.json> \| history <id>` | 查看、新建或修订 WorkerProfile 及其版本历史 |
| `simple-agent worker proposals \| approve <proposalId> \| reject <proposalId>` | 审阅 Router 根据你的请求提出的 profile 提案（显示绑定的原文），并带外批准/驳回；待批提案同时出现在 `inbox` |
| `simple-agent campaign list \| show <id> \| metrics <id>` | 查看战役目标矩阵与最新吞吐/延迟/精度对比表 |
| `simple-agent pr list \| sync` | 查看跨仓库 PR 依赖栈与 CI/Review 状态，或手动触发一次 `gh` 同步 |
| `simple-agent gpu status \| cancel-job <jobId>` | 查看各节点槽位租约、排队队列与远端作业日志尾部 |
| `simple-agent policy show \| proposals \| approve <id> \| reject <id> \| history \| rollback <rev>` | 审批对话式策略放宽提案、审计或回滚自治策略 |
| `simple-agent install-webui-plugin [--data-dir <path>]` | 将轻量插件安装/更新到 `%USERPROFILE%\.pi-web\plugins\simple-agent\` |

### 7.2 注意力优先本地 Web 面板（V1 内置）

守护进程在 `http://127.0.0.1:<port>`（默认 `8799`）同时提供 REST API（`/api/*`）、实时事件流 WebSocket（`/ws`）与单页前端应用：

1. **Overview（注意力置顶首页）**：
   - 首屏顶部固定 **Needs You** 区块：结构化展示所有 `person/answer`（带一键答复框与关联上下文）、`person/review`（带 PR 链接、CI 状态与最新性能对比）、`person/blocked|failed`（带一键 Retry / Stop / Steer）。无待办时该区块显示极简绿灯。
   - 中部为 **Active Work** 折叠摘要表（每 Ticket 一行：方向名、Campaign、阶段徽标、当前 GPU/Job 进度条、最近更新）。
2. **Campaigns & Metric Ledger**：展示目标并发点矩阵（如 TP4-c16、DEP8-c512）的 Baseline vs 当前最优 vs Target，清晰标注精度门禁是否通过以及反模式记录。
3. **Ticket Cockpit（单方向驾驶舱）**：实时流式展示该 Worker 的 Pi RPC 输出（含子 agent 活动）、worktree 路径、Mandate 范围、关联 PR、Job 日志流、底栏 `Steer / Follow-up` 输入框以及「在 `pi-web-ui` 中打开工作区/会话」按钮。
4. **PR Stack DAG**：可视化展示 `ROCm/ATOM` 与 `coderfeli/plugin_poc` 等多仓库 PR 依赖链、base/head 状态与 CI/Review 进度。
5. **GPU & Jobs**：展示各物理节点槽位占用（`slotA / slotB / full`）、排队队列、实时日志尾与一键取消。
6. **Policy & Prompts**：展示当前生效策略版本、通过对话修改的历史 diff、一键回滚与暂停/恢复全局调度开关。

### 7.3 `pi-web-ui` 轻量插件集成（依据 `O2-1`）

为了让你在常用的 `pi-web-ui`（`http://127.0.0.1:8787`）中直接完成全部交互，同时保持守护进程与 Worker 的进程级故障隔离，项目内置一套极薄的 `pi-web-ui` 插件（安装到 `%USERPROFILE%\.pi-web\plugins\simple-agent\`）：

- **`manifest.json`**：
  ```json
  {
    "apiVersion": 2,
    "id": "simple-agent",
    "name": "SuperAgent 控制台",
    "nameEn": "SuperAgent Cockpit",
    "version": "0.1.0",
    "permissions": ["http", "ui"],
    "view": true,
    "alwaysOn": true,
    "settings": [
      { "key": "daemonPort", "type": "number", "default": 8799, "label": "守护进程端口" }
    ]
  }
  ```
- **`index.mjs`（服务端入口）**：
  - 调用 `host.registerProxy('/simple-agent', { port: daemonPort })`，由 `pi-web-ui` 自动剥离 `/simple-agent` 前缀并透明反向代理 HTTP 与 WebSocket 到 `127.0.0.1:<daemonPort>`。
  - 通过 `host.ui.register` 在 `topbar.primary` 注册一个轻量入口按钮与动态数字徽标（轮询守护进程 `/api/health` 的 `needsAttentionCount`，守护进程未启动时显示离线提示而非报错）。
- **`client/entry.mjs`（前端挂载入口，严格保持依赖在 `client/` 内）**：
  - 挂载 `plugin:simple-agent` 全页标签；前端 SPA 统一采用相对路径（Vite `base: './'`、API `./api/*`、WS `./ws` + 20 秒心跳 Ping 避免触碰 `pi-web-ui` 代理的 30 秒空闲超时），使其在直连 `127.0.0.1:8799/` 与经 `/simple-agent/` 反向代理时行为完全一致。
  - **并发写安全桥接 `window.__piWebUiHost`（客户端版本 19）**：
    - 活跃 Worker 的实时流式对话与转向统一在 `simple-agent` 面板内通过守护进程 RPC 完成，**绝不**对正在运行的 Worker JSONL 文件直接调用 `sessions.open(liveSessionFile)`（防止 `pi-web-ui` 进程内 `AgentSession` 与守护进程 RPC 子进程并发追加写损坏会话文件）。
    - 点击任意 Ticket 的**「打开代码与终端」**调用 `window.__piWebUiHost.openSession({ cwd: selectedWorktreePath, newChat: false })`，无缝复用 `pi-web-ui` 原生文件树、Git Diff 与终端；点击**「在原生会话回放」**时，若 Worker 已停止/归档则打开其只读 JSONL，若仍在运行则由守护进程先导出只读副本快照再调用 `window.__piWebUiHost.sessions.open(snapshotPath)`。

### 7.4 本地回环安全约束

- 面向浏览器的 Web/CLI HTTP 服务仅绑定 `127.0.0.1:8799`（拒绝 `0.0.0.0`），内部扩展工具桥绑定在独立的随机回环端口 `127.0.0.1:<ephemeralInternalPort>` 上，两者网络面物理隔离。
- 浏览器写入请求校验 `x-sa-request: 1` 且 `Origin` 白名单仅允许 `http://127.0.0.1:<daemonPort>`、`http://localhost:<daemonPort>`、`http://127.0.0.1:8787` 与 `http://localhost:8787`（支持配置自定义 `pi-web-ui` 端口）。
- 内部工具桥仅接受携带 `Authorization: Bearer <SA_INTERNAL_TOKEN>` 且不含 `Origin`、`Cookie`、`x-pi-proxy-prefix` 请求头的连接。
- **操作员令牌（M2 评审新增）**：守护进程每次启动生成随机操作员令牌，写入 `<stateDir>\operator.token`（停机时删除）。人类 API（CLI、以后的 Web 面板 / `pi-web-ui` 插件）的**每个请求**都必须带 `Authorization: Bearer <操作员令牌>`，在 `x-sa-request: 1`、Host、Origin 检查之外再加一道门；令牌与人类 API 端口**绝不进入** Worker/Router 的环境变量、追加提示词或工具输出（子进程环境会剔除守护进程自身所有 `SA_*` 变量，只注入它自己的桥身份）。策略批准/驳回/回滚、WorkerProfile 的创建/修订/批准、Ticket 控制都只存在于这套 API。
- **信任模型声明（必读）**：Worker 以**同一 Windows 用户**运行并拥有 shell。上述措施防的是事故和普通提示词注入（外部文本、排队中的请求、误改为工具调用），**不能**阻止一个有意读取令牌文件或直接修改 SQLite 数据库的 Worker。操作系统级隔离（独立 Windows 账户、文件 ACL）不在本项目范围内。

---

## 8. 代码目录结构、技术栈与分期交付计划

### 8.1 技术栈选择（精简零膨胀）

- **运行时与语言**：Node `v24.20.0`（ESM + TypeScript 5.8+），内置 `node:sqlite`（零 native 编译痛点，天然跨 Windows 稳定运行）。
- **核心依赖**：仅引入最小必需库——`zod`（工具与配置校验）、`ws`（实时流推送）、`tsx` / `tsdown`（开发与构建）、`vitest`（单元与集成测试）。
- **前端面板**：轻量 TypeScript + Preact/Vite（单产物输出至 `dist/web/`），样式自动读取并兼容 `pi-web-ui` CSS 主题变量，构建产物直接由守护进程提供静态托管。

### 8.2 仓库目录结构（`C:\Users\blyu\Documents\ATOMLowering\simple_agent`）

```text
simple_agent/
├─ docs/
│  └─ DESIGN.md                     # 本架构与工程方案设计
├─ prompts/
│  ├─ router.md                     # Router 系统提示词（严禁实现规划与轮询）
│  ├─ worker-overlay.md             # Worker 注入指令（跳过模型确认 + 租约/汇报规范）
│  └─ policy-default.json           # V1 默认自治边界模板
├─ src/
│  ├─ core/                         # 纯同步领域层（无外部 IO，100% 可单测）
│  │  ├─ model.ts                   # Ticket / Campaign / PRNode / GpuLease / Policy 类型
│  │  ├─ stage.ts                   # 确定性 Ticket 阶段计算
│  │  ├─ policy.ts                  # 版本化策略哈希、鉴权门控与 policyEffects
│  │  ├─ engine.ts                  # Engine 门面 + 角色受限视图 Pick
│  │  ├─ intake.ts                  # Trigger 去重、订阅扇出、followupOwners
│  │  ├─ evals.ts                   # Thread 串行评估、超时与暂停顺延
│  │  ├─ tickets.ts                 # Ticket 生命周期、恢复、Attention、Campaign 关联
│  │  ├─ pr-stack.ts                # 跨仓库 PR 依赖图与上游变更涟漪判定
│  │  └─ gpu-leases.ts              # 槽位交集互斥、优先级排队与过期回收
│  ├─ store/
│  │  ├─ sqlite.ts                  # node:sqlite 封装、schema 迁移、SAVEPOINT + afterCommit
│  │  └─ effects.ts                 # 持久化副作用队列与指数退避重试
│  ├─ runtime/
│  │  ├─ pi-locator.ts              # 解析本机 Pi 1.6.0 cli.js 与 Windows 环境变量
│  │  ├─ rpc-client.ts              # 严格 LF JSONL 帧、EPIPE 防护、Windows 优雅停机
│  │  ├─ pi-executor.ts             # Router & Worker 进程池、并发槽位、崩溃恢复
│  │  ├─ worktree.ts                # 多仓库 git worktree 自动化准备与清理；分支与所有权证明 `refs/sa/owners/<branch>`（内容为 ticket id 的 blob）在同一个 `git update-ref --stdin` 原子事务里创建，之后才 `worktree add`；已存在的分支只有“证明 ref 指向本 Ticket **且**分支最旧的 reflog 条目是同一事务写入的创建记录 `sa-create:<ticketId>:<baseSha>`（提交为 baseSha）”才会被接管（`git branch -D` 后遗留的旧证明 ref 不能为之后重建的同名分支背书）
│  │  ├─ job-helper.ts              # Windows：按需用系统自带 csc.exe 编译的 Job Object 小程序（内容哈希缓存于 %TEMP%，不入库），git 子进程在 KILL_ON_JOB_CLOSE 的 Job 内运行，退出后验证 Job 为空；Windows 上**失败即关闭**：helper 无法编译/加载时拒绝启动任何 git（报错、不降级为无约束的进程树遍历），进程表遍历只用于非 Windows
│  │  └─ daemon.ts                  # 组合根：锁目录、启停、Passes 循环、健康板
│  ├─ sources/
│  │  ├─ kind.ts                    # 可扩展 SourceKind / Channel 插件接口
│  │  ├─ github.ts                  # 多仓库 gh api 轮询与 PR 依赖同步
│  │  └─ gpu-job.ts                 # SSH/spur/gpu-lock 托管作业提交与 JobWatcher
│  ├─ extensions/
│  │  ├─ router-ext.ts              # 编译为 dist/extensions/router-ext.mjs
│  │  └─ worker-ext.ts              # 编译为 dist/extensions/worker-ext.mjs
│  ├─ server/
│  │  ├─ http.ts                    # 本地回环 REST API + WS 流 + /internal/tools 桥
│  │  └─ api.ts                     # 视图聚合（Overview / Ticket / PRStack / GPU / Policy）
│  └─ cli/
│     └─ index.ts                   # PowerShell 友好 CLI 入口
├─ web/                             # 注意力优先本地 Web 面板源码
├─ plugins/
│  └─ pi-web-ui/                    # 轻量 pi-web-ui 插件模板（manifest / index.mjs / client）
├─ bin/
│  ├─ simple-agent.ps1              # PowerShell 5.1 入口包装（UTF-8 编码对齐）
│  └─ simple-agent.cmd              # PATH 兼容命令入口
├─ tests/
│  ├─ core/                         # 状态机、Policy、PRStack、GpuLease 单元测试
│  ├─ runtime/                      # Fake Pi RPC、Effects、崩溃恢复、Windows 停机测试
│  └─ e2e/                          # 真实 Pi RPC 冒烟 + 本地 Web/代理挂载验证
├─ package.json
└─ tsconfig.json
```

### 8.3 分期交付里程碑

#### V1（核心闭环 + 本地 Web + `pi-web-ui` 联动）
- **M1：领域核心与持久化底座**
  - 完成 `src/core/*`、`src/store/*`（`node:sqlite` + `Effects` + `Passes`）、版本化 `Policy`（含对话式更新门控）、`WorkerProfile` 注册表（仅初始 `default`）、`Campaign`、`PRStack`、`GpuLease` 全部单元测试与崩溃恢复测试。
- **M2：Pi 1.6.0 RPC 执行层、扩展桥与 PowerShell CLI**
  - 完成 `PiExecutor`（Windows 启动解析、LF JSONL、60s 冷启、`agent_settled`、优雅停机）、`router-ext.mjs`、`worker-ext.mjs`（含 `SuperAgent` 集成与 Rule 0 防卡死）、`worktree.ts` 与 `bin/simple-agent.ps1` 全套子命令，通过真实 Pi 1.6.0 RPC 冒烟测试。
- **M3：多仓库 GitHub 源与远端 GPU / Job 托管子系统**
  - 完成 `github.ts`（`ROCm/ATOM` + `coderfeli/plugin_poc` 多仓库 `gh api` 轮询、PR 依赖涟漪唤醒）与 `gpu-job.ts`（Crusoe `slotA/slotB/full` + `gpu-lock` 包装执行、VRAM 守卫、JobWatcher 断电续监与自动唤醒）。
- **M4：注意力优先本地 Web 面板 + `pi-web-ui` 插件 + 端到端验收**
  - 完成 `server/http.ts`（REST + WS + 回环安全校验）、`web/` 六大视图、`plugins/pi-web-ui/` 与 `simple-agent install-webui-plugin`，在真实 `ATOMLowering` 工作区与本机 `pi-web-ui` (`127.0.0.1:8787`) 上完成端到端联调验收并推送至 `demonsan/simple_agent`。

#### V2（渠道扩展与自动化经验沉淀）
- **M5：飞书事件源与原线程回写通道**
  - 基于 `SourceKind` 接入飞书事件订阅/长连接与 `Outbox` 幂等回写（复用 45 分钟 UUID 去重窗口与 `manual reconciliation` 保护）。
- **M6：优化经验与反模式自动化沉淀流水线**
  - Ticket 完成且 `metric_record` 达标或识别出反模式时，自动生成结构化归档草案回写至 `plugin_poc/docs/` 或 `.agents/skills/`（参考 `agnes-harness` 迭代沉淀模式）。
- **M7：跨 Campaign 模型轮换与多集群异构调度**
  - 支持在优化循环中按策略自动轮换 Worker/Optimizer 模型（如 `opus-5.5` / `gpt-6.2-sol` / `gemini-4-carbon` / `DeepSeek-V4.1-Flash`），并支持 MI355X + MI450 多集群 GPU 节点池统一调度。

---

## 9. 验证策略与上线门禁

| 验证层级 | 验证内容 | 执行方式 |
| --- | --- | --- |
| **L1 领域单测** | `Ticket` 生命周期、`Attention`、对话式 `Policy` 鉴权（含外部文本注入拒绝）、`PRStack` 涟漪、`GpuLease` 槽位交集与防饥饿排队 | `vitest run tests/core` |
| **L2 运行时集成测** | Fake Pi RPC 子进程协议、LF JSONL 特殊字符（`U+2028`）、`EPIPE` 防护、守护进程重启恢复 `assignmentInterrupted` 与 `RemoteJob` 续监 | `vitest run tests/runtime` |
| **L3 真实 Pi RPC 冒烟** | 在 Windows PowerShell 下真实拉起 Router（`--no-extensions`）与 Worker（`--agent SuperAgent`），验证工具桥回环调用、流式推送与优雅停机无残留进程 | `vitest run tests/e2e/pi-rpc-smoke.test.ts` |
| **L4 `pi-web-ui` 联动测** | 安装插件到 `%USERPROFILE%\.pi-web\plugins\simple-agent\`，验证 `/simple-agent` HTTP+WS 反向代理、`topbar` 徽标以及点击打开 worktree/session | 手动 + 自动化 HTTP 代理健康检查 |
| **L5 真实 `ATOMLowering` 演练** | 只读接入 `ROCm/ATOM` + `coderfeli/plugin_poc` PR 状态，并在测试 Campaign 上演练一个真实小任务（申请 worktree、单 Worker 触发子 agent、发起 `human_action` 并通过 Web/CLI 回答继续） | 验收阶段在用户确认后执行 |
