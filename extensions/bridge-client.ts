// Shared by router-ext and worker-ext. These files run INSIDE a Pi process (loaded through jiti), so they
// depend on nothing but Node's globals and src/server/tool-specs.ts; the Pi API is described structurally.
import { jsonSchemaOf, SA_ENV, type ToolSpec } from '../src/server/tool-specs';

export interface PiLike {
  registerTool(def: Record<string, unknown>): void;
  on(event: string, handler: (event: any, ctx?: any) => unknown): void;
  getActiveTools(): string[];
  setActiveTools(names: string[]): void;
}

export interface BridgeResponse {
  ok: boolean;
  result?: unknown;
  error?: { code: string; message: string };
}

const env = (name: string): string => process.env[name] ?? '';

/** POST to the daemon's internal bridge with this process's identity (env set by the executor at spawn). */
export async function callBridge(path: string, body: unknown, signal?: AbortSignal, extraHeaders: Record<string, string> = {}): Promise<BridgeResponse> {
  const url = env(SA_ENV.url);
  if (!url) throw new Error(`${SA_ENV.url} is not set: this extension must be started by the simple-agent daemon`);
  const headers: Record<string, string> = {
    'content-type': 'application/json',
    authorization: `Bearer ${env(SA_ENV.token)}`,
    'x-sa-role': env(SA_ENV.role),
    ...extraHeaders,
  };
  if (env(SA_ENV.ticket)) headers['x-sa-ticket-id'] = env(SA_ENV.ticket);
  const res = await fetch(`${url}${path}`, { method: 'POST', headers, body: JSON.stringify(body), ...(signal ? { signal } : {}) });
  return (await res.json()) as BridgeResponse;
}

export function registerTools(pi: PiLike, specs: readonly ToolSpec[], extraHeaders: () => Record<string, string> = () => ({})): void {
  for (const spec of specs) {
    pi.registerTool({
      name: spec.name,
      label: spec.label,
      description: spec.description,
      promptSnippet: spec.snippet,
      ...(spec.guidelines.length ? { promptGuidelines: spec.guidelines } : {}),
      parameters: jsonSchemaOf(spec),
      async execute(_toolCallId: string, params: unknown, signal?: AbortSignal) {
        const res = await callBridge('/v1/tool', { tool: spec.name, args: params }, signal, extraHeaders());
        if (!res.ok) throw new Error(`${res.error?.code ?? 'error'}: ${res.error?.message ?? 'tool call failed'}`);
        return { content: [{ type: 'text', text: JSON.stringify(res.result) }], details: res.result ?? {} };
      },
    });
  }
}

/** Makes exactly `names` (plus, when `keep` is given, those of the current set it selects) the active tools. */
export function setActiveIfChanged(pi: PiLike, next: string[]): void {
  const cur = pi.getActiveTools();
  if (cur.length === next.length && cur.every((n, i) => n === next[i])) return;
  pi.setActiveTools(next);
}
