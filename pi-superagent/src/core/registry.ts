import fs from "node:fs";
import path from "node:path";
import YAML from "yaml";
import type {
  AgentBudget,
  AgentLifecycle,
  AgentNode,
  Blueprint,
  Capabilities,
  ThinkingLevel,
  WorkspaceMode
} from "./model.js";
import { nowIso, slugify } from "./ids.js";
import type { SuperAgentStore } from "../store/sqlite.js";

const DEFAULT_CAPABILITIES: Capabilities = {
  canSpawnSuper: false,
  canSpawnSub: false,
  canRoute: false,
  canTalkHuman: false,
  canRegisterBlueprint: false,
  canUpdatePolicy: false,
  allowDockerSim: true,
  enableMcp: true,
  tools: ["read", "bash", "edit", "write", "grep", "find", "ls"],
  workspaceMode: "isolated_worktree"
};

const DEFAULT_BUDGET: AgentBudget = {
  maxDepth: 3,
  maxChildren: 6,
  timeoutMs: 30 * 60 * 1000
};

interface FrontmatterDoc {
  id?: string;
  name?: string;
  description?: string;
  lifecycle?: AgentLifecycle;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  tags?: string[];
  capabilities?: Partial<Capabilities>;
  budget?: Partial<AgentBudget>;
}

export function parseBlueprintMarkdown(fileName: string, raw: string): Blueprint {
  const match = raw.match(/^---\r?\n([\s\S]*?)\r?\n---\r?\n?([\s\S]*)$/);
  let fm: FrontmatterDoc = {};
  let body = raw.trim();

  if (match) {
    fm = (YAML.parse(match[1]) as FrontmatterDoc) ?? {};
    body = match[2].trim();
  }

  const fallbackId = slugify(path.basename(fileName, path.extname(fileName)), 48);
  const id = fm.id ? slugify(fm.id, 48) : fallbackId;
  const caps: Capabilities = {
    ...DEFAULT_CAPABILITIES,
    ...(fm.capabilities ?? {}),
    tools: fm.capabilities?.tools ?? DEFAULT_CAPABILITIES.tools,
    workspaceMode: (fm.capabilities?.workspaceMode ?? DEFAULT_CAPABILITIES.workspaceMode) as WorkspaceMode
  };

  return {
    id,
    name: fm.name ?? id,
    description: fm.description ?? "",
    systemPrompt: body,
    capabilities: caps,
    defaultLifecycle: fm.lifecycle ?? "ephemeral",
    defaultBudget: {
      ...DEFAULT_BUDGET,
      ...(fm.budget ?? {})
    },
    model: fm.model,
    thinkingLevel: fm.thinkingLevel,
    tags: fm.tags ?? [],
    source: "file",
    version: 1,
    updatedAt: nowIso()
  };
}

export function serializeBlueprintMarkdown(bp: Blueprint): string {
  const frontmatter = YAML.stringify({
    id: bp.id,
    name: bp.name,
    description: bp.description,
    lifecycle: bp.defaultLifecycle,
    model: bp.model,
    thinkingLevel: bp.thinkingLevel,
    tags: bp.tags,
    capabilities: bp.capabilities,
    budget: bp.defaultBudget
  });
  return `---\n${frontmatter}---\n\n${bp.systemPrompt.trim()}\n`;
}

export interface RegisterBlueprintInput {
  id: string;
  name?: string;
  description?: string;
  systemPrompt: string;
  capabilities?: Partial<Capabilities>;
  defaultLifecycle?: AgentLifecycle;
  defaultBudget?: Partial<AgentBudget>;
  model?: string;
  thinkingLevel?: ThinkingLevel;
  tags?: string[];
  persistToDisk?: boolean;
  source?: "runtime" | "promoted";
}

/**
 * Dynamic Blueprint Registry:
 * - Loads declarative Markdown+YAML blueprints from blueprintsDir (hot-reloadable)
 * - Allows runtime registration and promotion of successful ad-hoc agents
 * - Stores versioned blueprints in SQLite
 */
export class BlueprintRegistry {
  constructor(
    private readonly store: SuperAgentStore,
    private readonly blueprintsDir?: string,
    private readonly writableDir = blueprintsDir
  ) {}

  reloadFromDir(): Blueprint[] {
    const loaded = new Map<string, Blueprint>();
    for (const dir of new Set([this.blueprintsDir, this.writableDir])) {
      if (!dir || !fs.existsSync(dir)) continue;
      for (const file of fs.readdirSync(dir).filter((f) => f.endsWith(".md"))) {
        const parsed = parseBlueprintMarkdown(file, fs.readFileSync(path.join(dir, file), "utf8"));
        loaded.set(parsed.id, parsed);
      }
    }
    for (const parsed of loaded.values()) {
      const existing = this.store.getBlueprint(parsed.id);
      if (existing) parsed.version = existing.version + 1;
      this.store.saveBlueprint(parsed);
    }
    return [...loaded.values()];
  }

  get(id: string): Blueprint | undefined {
    return this.store.getBlueprint(id);
  }

  list(): Blueprint[] {
    return this.store.listBlueprints();
  }

  register(input: RegisterBlueprintInput): Blueprint {
    const id = slugify(input.id, 48);
    const existing = this.store.getBlueprint(id);
    const bp: Blueprint = {
      id,
      name: input.name ?? id,
      description: input.description ?? "",
      systemPrompt: input.systemPrompt,
      capabilities: {
        ...DEFAULT_CAPABILITIES,
        ...(input.capabilities ?? {}),
        tools: input.capabilities?.tools ?? DEFAULT_CAPABILITIES.tools
      },
      defaultLifecycle: input.defaultLifecycle ?? "ephemeral",
      defaultBudget: {
        ...DEFAULT_BUDGET,
        ...(input.defaultBudget ?? {})
      },
      model: input.model,
      thinkingLevel: input.thinkingLevel,
      tags: input.tags ?? [],
      source: input.source ?? "runtime",
      version: existing ? existing.version + 1 : 1,
      updatedAt: nowIso()
    };

    this.store.saveBlueprint(bp);

    if (input.persistToDisk && this.writableDir) {
      fs.mkdirSync(this.writableDir, { recursive: true });
      fs.writeFileSync(path.join(this.writableDir, `${bp.id}.md`), serializeBlueprintMarkdown(bp), "utf8");
    }

    return bp;
  }

  promoteFromNode(
    node: AgentNode,
    options: { id: string; name?: string; description?: string; tags?: string[]; persistToDisk?: boolean }
  ): Blueprint {
    return this.register({
      id: options.id,
      name: options.name ?? node.name,
      description: options.description ?? `Promoted from agent ${node.id}: ${node.taskSummary}`,
      systemPrompt: node.systemPrompt,
      capabilities: node.capabilities,
      defaultLifecycle: node.lifecycle,
      defaultBudget: node.budget,
      model: node.model,
      thinkingLevel: node.thinkingLevel,
      tags: options.tags ?? ["promoted"],
      persistToDisk: options.persistToDisk ?? true,
      source: "promoted"
    });
  }
}
