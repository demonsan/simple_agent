// Router extension: registers the Router's sa_* tools (DESIGN.md §4.3). The Router process is started with
// `--tools <exactly these names>` (an allowlist: `--no-tools` would also disable extension tools and cannot be undone
// with setActiveTools); activating them here as well keeps the extension correct if it is ever started another way.
//
// Evaluation generation: every evaluation prompt carries `Evaluation id: <id>`. This extension reads it from the prompt
// of the run that is starting (`before_agent_start`) and sends it as `x-sa-eval` with each tool call of that run, so the
// daemon can refuse a late call of an old turn: the generation travels with the TURN, not with the process.
import { ROUTER_TOOLS } from '../src/server/tool-specs';
import { registerTools, setActiveIfChanged, type PiLike } from './bridge-client';

const EVAL_ID = /Evaluation id: (\S+)/;

export default function routerExtension(pi: PiLike): void {
  let evalId: string | undefined;
  registerTools(pi, ROUTER_TOOLS, (): Record<string, string> => (evalId ? { 'x-sa-eval': evalId } : {}));
  const names = ROUTER_TOOLS.map((t) => t.name);
  const activate = (): void => setActiveIfChanged(pi, names);
  pi.on('session_start', activate);
  pi.on('before_agent_start', (e: { prompt?: string }) => {
    evalId = typeof e?.prompt === 'string' ? EVAL_ID.exec(e.prompt)?.[1] : undefined; // a run without a marker has no generation
    activate();
  });
}
