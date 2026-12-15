# pi-superagent 一键安装与配置指南 (Agent & Human Setup)

本指南同时面向 **Coding Agent 自动执行** 与 **人工一键部署**。

> **如果你正在使用 Pi / Claude Code 等 Coding Agent，只需直接对它说：**
>
> > 阅读 `pi-superagent/SETUP.md`，帮我一键完成 `pi-superagent` 的安装、环境检查与初始化配置。

---

## 0. Agent 自动执行协议（供 Coding Agent 遵循）

当你被要求执行本 `SETUP.md` 时，请按以下顺序自动完成（每步如遇缺失依赖仅询问必要参数，不改写仓库中已有的其它代码）：

1. **环境探测**：检查 `node -v`（需 `>= 22.19.0`）、`git --version`、`pi --version`（或 Pi 凭证目录 `~/.pi/agent`）、以及 `docker --version`（若用户启用 CPU 仿真容器）。
2. **依赖安装与验证**：在 `pi-superagent/` 下执行 `npm install --ignore-scripts && npm run typecheck && npm test`，确认全部测试通过。
3. **初始化状态目录与配置**：
   - 确认状态目录（默认 `~/.pi-superagent`，或用户通过 `PI_SUPERAGENT_STATE_DIR` 指定）。
   - 询问用户（如有）：
     - 是否要配置默认的 **CPU 仿真 Docker Image**（`PI_SUPERAGENT_SIM_IMAGE`）？
     - 是否有初始的全局约束写入 `~/.pi-superagent/memory/instructions.md`？
     - 是否需要把常用启动命令封装到 `~/.local/bin/pi-superagent`（全局一键启动）？
4. **冒烟验证**：运行非破坏性启动检查（`printf "/tree\n/blueprints\n/memory\n/exit\n" | npm start`），确认 SQLite、Blueprint 注册表与 5 层 Memory 目录初始化正常。
5. **汇报结果**：输出启动命令、状态目录路径以及常用 CLI 斜杠命令。

---

## 1. 环境前置要求

- **OS**：Linux（推荐 Ubuntu / RHEL / CentOS）、macOS 或 WSL；仅支持 bash 环境
- **Node.js**：`>= 22.19.0`（使用内置 `node:sqlite`，无需额外编译原生 SQLite 模块）
- **Git**：`>= 2.25`（用于隔离 `git worktree`）
- **Pi Runtime 凭证**：确保本机已通过 `pi` 完成模型 provider 登录（`/login` 或对应环境变量）
- **Docker**（可选）：如需使用 `sa_sim_run` 在 CPU 仿真镜像内运行隔离仿真

---

## 2. 人工一键安装脚本（Copy & Paste）

```bash
# 1. 拉取仓库并切换到 feat/pi-superagent-multisession-durable 分支（若已克隆则直接进入目录）
git clone -b feat/pi-superagent-multisession-durable git@github.com:demonsan/simple_agent.git ~/repo/simple_agent
cd ~/repo/simple_agent/pi-superagent

# 2. 安装依赖、类型检查与全量单测
npm install --ignore-scripts
npm run typecheck
npm test

# 2.5 （可选）配置默认 MCP Server（示例为 commons_remote，提供 web_search / research / calculate / time 等工具；
#     也可直接使用仓库内的 pi-superagent/mcp.example.json）
pi mcp add commons_remote \
  --url https://mcp.example.com/mcp/ \
  --description "Collection of everyday utilities—research, web search, time zones, calculations, and more."
pi mcp list

# 2.6 （可选）复用外部 Pi packages / skills（如 pi-agent-suite）
# 通过 `pi install <package>` 安装到 ~/.pi/agent/settings.json 后，pi-superagent 的每个 AgentNode 会自动加载其 skills 与工具；
# 队内小 Team 统一通过 `sa_spawn_agent(..., workspaceMode: "inherit_parent")` 拉起，以便全部纳管到 /tree、@agent_id 与 Scope Lease。

# 3. 安装全局快捷命令 ~/.local/bin/pi-superagent（可选）
mkdir -p ~/.local/bin
cat << 'EOF' > ~/.local/bin/pi-superagent
#!/usr/bin/env bash
set -euo pipefail
REPO_DIR="${PI_SUPERAGENT_HOME:-$HOME/repo/simple_agent/pi-superagent}"
exec npm --prefix "$REPO_DIR" start -- "$@"
EOF
chmod +x ~/.local/bin/pi-superagent

# 4. 冒烟验证
printf "/tree\n/blueprints\n/memory\n/exit\n" | ~/.local/bin/pi-superagent
```

---

## 3. 常用环境变量配置

可写入 `~/.bashrc` 或 `~/.zshrc`：

```bash
# 状态与持久化目录（SQLite、worktrees、memory、sessions 默认位于 ~/.pi-superagent）
export PI_SUPERAGENT_STATE_DIR="$HOME/.pi-superagent"

# 自定义声明式 Blueprint 目录（默认使用仓库内 pi-superagent/blueprints）
# export PI_SUPERAGENT_BLUEPRINTS_DIR="$HOME/.pi-superagent/blueprints"

# 默认 CPU 仿真 Docker Image（也可以在 CLI 内用 /sim <image> 动态修改）
export PI_SUPERAGENT_SIM_IMAGE="your-cpu-sim-image:latest"
```

---

## 4. 启动与日常使用

```bash
# 启动交互式 CLI
pi-superagent

# 或指定本次仿真镜像与状态目录
pi-superagent --sim-image your-cpu-sim-image:latest --state-dir ~/.pi-superagent

# 多终端独立会话：每个终端一个进程与独立 SQLite（Inbox/Outbox/usage 互不干扰）
pi-superagent --new experiments        # 新建命名会话，重名会被拒绝
pi-superagent --session experiments    # 按名字创建或打开会话
pi-superagent --resume experiments     # 打开已退出的会话
pi-superagent --list-sessions          # 列出状态、PID、更新时间、轮次
```

### 高频指令速查

| 输入 | 作用 |
|---|---|
| `<自然语言任务>` | 发送给 Root SuperAgent；不相关任务会自动拉起并行隔离 Team |
| `@<agent_id> <指令>` | 跳跃指令直接 `steer` 某个运行中的 SuperAgent / Subagent |
| `/tree` | 查看当前动态生长的 Agent 树、状态与各自隔离的 worktree 分支 |
| `/leases` | 查看所有活跃的写/读路径 Scope Lease（冲突治理） |
| `/blueprints [reload]` | 查看或热加载 `blueprints/*.md` 动态角色蓝图 |
| `/approvals` / `/approve <id>` / `/reject <id>` | 处理延迟审批（不阻塞其他并行 Team） |
| `/pause <id>` / `/resume-agent <id>` / `/stop <id>` | 抢占暂停、恢复或级联终止子树并释放租约 |
| `/sessions` / `/resume <session_id>` | 列出多终端会话（当前会话标 `*`）或切换到已退出的会话 |
| `/reload` | 原地热重载 CLI、TUI 与 Blueprint，并恢复当前会话的 transcript 与窗口状态 |
| `/billing [today\|daily\|month\|agents\|sync]` | 查看 token 与 USD 成本统计（别名 `/cost`、`/usage`），数据写入 SQLite `usage_records` |
| `/policy <全局规则>` | 更新全局 Policy 并广播给所有活跃 Agent |
| `/sim [docker_image]` | 查看或切换默认 CPU 仿真 Docker 镜像 |
| `/memory [instructions\|notes\|knowledge\|tasks\|past]` | 查看 Claude 风格 5 层记忆 |
| `/dream [focus]` | 触发后台 Dreaming 整理历史经验、去重并沉淀知识 |
| `/ledger [limit]` | 查看结构化仿真实验账本（`experiments.jsonl`） |

---

## 5. 动态扩展自定义 Blueprint 示例

无需修改任何源码，直接往 `blueprints/` 目录放入 `.md` 文件并执行 `/blueprints reload`（或在对话中让 SuperAgent 调用 `sa_blueprint_register` / `sa_blueprint_promote`）：

```markdown
---
id: cpu-sim-optimizer
name: CPU Sim Kernel Optimizer
description: Iteratively optimizes kernels and validates them inside the CPU simulation Docker image.
lifecycle: ticket
tags:
  - kernel
  - simulation
capabilities:
  canSpawnSub: true
  allowDockerSim: true
  tools:
    - read
    - bash
    - edit
    - write
    - grep
    - find
    - ls
  workspaceMode: isolated_worktree
---

You optimize GPU kernels using CPU-based simulation (`sa_sim_run`).
Always record every hypothesis and verified metric into `sa_ledger_append` and update `sa_memory_write(section='progress')`.
```
