// Worker extension (DESIGN.md §4.2, §4.3):
//  - registers the Worker sa_* tools;
//  - `--agent SuperAgent` restricts the tool set to SuperAgent's own list, which drops sa_*. Verified against the
//    real Pi 1.6.0: a plain `setActiveTools()` is not enough, because pi-agent-suite's system-prompt extension
//    fixes the turn's tool set in `event.systemPromptOptions.selectedTools` (the provider's tool declarations come
//    from it). So every turn (before_agent_start) this extension edits `selectedTools` AND the active tools,
//    narrowed to the ticket's locked WorkerProfile (the daemon's bridge enforces the same list; this only keeps
//    the model from seeing tools it may not use);
//  - reports how many `subagent_*` tool executions are in flight, so the daemon never evicts a Worker that
//    still has live subagents.
import { WORKER_TOOLS } from '../src/server/tool-specs';
import { callBridge, registerTools, setActiveIfChanged, type PiLike } from './bridge-client';

const ALL = WORKER_TOOLS.map((t) => t.name);

export default function workerExtension(pi: PiLike): void {
  registerTools(pi, WORKER_TOOLS);

  let allowed: string[] | null = null;
  const loadAllowed = async (): Promise<string[]> => {
    if (allowed) return allowed;
    try {
      const res = await callBridge('/v1/ext/config', {});
      if (res.ok) allowed = ((res.result as { tools: string[] }).tools ?? []).filter((n) => ALL.includes(n));
    } catch {
      // fall through: fail closed below, retry next turn
    }
    return allowed ?? ['sa_report'];
  };

  const activate = async (event?: { systemPromptOptions?: { selectedTools?: string[] } }): Promise<void> => {
    const tools = await loadAllowed();
    const keep = pi.getActiveTools().filter((n) => !ALL.includes(n)); // SuperAgent's own tools stay as they are
    setActiveIfChanged(pi, [...keep, ...tools]);
    const selected = event?.systemPromptOptions?.selectedTools;
    if (Array.isArray(selected)) {
      for (let i = selected.length - 1; i >= 0; i--) if (ALL.includes(selected[i]!) && !tools.includes(selected[i]!)) selected.splice(i, 1);
      for (const n of tools) if (!selected.includes(n)) selected.push(n);
    }
  };
  pi.on('session_start', () => activate());
  pi.on('before_agent_start', (e) => activate(e));

  const inflight = new Set<string>();
  // reports are sent one after another, so the daemon always ends with the latest count
  let chain: Promise<unknown> = Promise.resolve();
  const report = (): void => {
    const active = inflight.size;
    chain = chain.then(() => callBridge('/v1/subagents', { active })).catch(() => undefined);
  };
  pi.on('tool_execution_start', (e: { toolName?: string; toolCallId?: string }) => {
    if (e.toolName?.startsWith('subagent_') && e.toolCallId) {
      inflight.add(e.toolCallId);
      report();
    }
  });
  pi.on('tool_execution_end', (e: { toolCallId?: string }) => {
    if (e.toolCallId && inflight.delete(e.toolCallId)) report();
  });
}
