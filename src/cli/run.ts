// simple-agent CLI (DESIGN.md §7.1). Thin: every command is a call to the daemon's loopback JSON API,
// except `start`, which launches the daemon (detached by default, in this process with --foreground).
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, openSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { defaultStateDir } from '../runtime/config';
import { flagInt, flagString, parseArgs, UsageError, type ParsedArgs } from './args';
import { ApiClient, ApiError, DaemonNotRunning, discoverPort, readOperatorToken } from './client';
import { probe } from './probe';
import { clip, json, table, when } from './format';

export interface CliIo {
  out(text: string): void;
  err(text: string): void;
  env: NodeJS.ProcessEnv;
}

const USAGE = `simple-agent <command>

  start [--foreground] [--port N]      start the daemon (background by default)
  stop                                 stop the daemon gracefully
  status                               one-screen summary
  inbox                                what needs a person now
  ask "<text>" [--campaign ID] [--no-wait]
  answer <ticketId> "<text>"           answer a Worker's question
  ticket list [--all] | show <id> | steer <id> "<text>" | retry <id> | stop <id>
  worker list | show <id> | upsert <id> --file profile.json [--base-revision N] | history <id>
  worker proposals | approve <proposalId> | reject <proposalId>   (profile changes the Router proposed)
  policy show | proposals | approve <id> | reject <id> | history | rollback <rev> [--reason TEXT]
  campaign list | show <id> | metrics <id>
  gpu status

Options: --json (raw JSON), --state-dir DIR (default %USERPROFILE%\\.simple-agent, or SA_STATE_DIR), --port N`;

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms));

function need(a: ParsedArgs, index: number, what: string): string {
  const v = a.positionals[index];
  if (!v) throw new UsageError(`missing ${what}`);
  return v;
}

const text = (a: ParsedArgs, from: number, what: string): string => {
  const t = a.positionals.slice(from).join(' ').trim();
  if (!t) throw new UsageError(`missing ${what}`);
  return t;
};

export async function runCli(argv: readonly string[], io: CliIo): Promise<number> {
  try {
    const a = parseArgs(argv);
    const [cmd, sub] = a.positionals;
    if (!cmd || a.flags.has('help') || cmd === 'help') {
      io.out(`${USAGE}\n`);
      return !cmd && !a.flags.has('help') ? 1 : 0;
    }
    const stateDir = resolve(flagString(a, 'state-dir') ?? defaultStateDir(io.env)); // absolute, once
    const portFlag = flagInt(a, 'port');
    const raw = a.flags.has('json');
    const show = (value: unknown, pretty: () => string): void => io.out(`${raw ? json(value) : pretty()}\n`);

    if (cmd === 'start') return await start(a, stateDir, portFlag, io);
    const client = clientFor(stateDir, portFlag);

    switch (cmd) {
      case 'stop':
        return await stop(stateDir, portFlag, io);
      case 'status': {
        const s = await client.get<any>('status');
        show(s, () => renderStatus(s, client.port));
        return 0;
      }
      case 'inbox': {
        const items = await client.get<any[]>('inbox');
        show(items, () => (items.length ? items.map(renderInboxItem).join('\n') : 'Nothing needs you.'));
        return 0;
      }
      case 'ask':
        return await ask(client, a, raw, io);
      case 'answer': {
        const id = need(a, 1, 'ticket id');
        const r = await client.post<{ triggerId: string }>(`tickets/${encodeURIComponent(id)}/answer`, { text: text(a, 2, 'answer text') });
        show(r, () => `Answer sent to ${id}; its Worker is being woken.`);
        return 0;
      }
      case 'ticket':
        return await ticket(client, a, sub, raw, show);
      case 'worker':
        return await worker(client, a, sub, show);
      case 'policy':
        return await policy(client, a, sub, show);
      case 'campaign':
        return await campaign(client, a, sub, show);
      case 'gpu': {
        if (sub !== 'status') throw new UsageError('usage: gpu status');
        const g = await client.get<any>('gpu');
        show(g, () =>
          g.leases.length
            ? table(['LEASE', 'TARGET/SLOT', 'GPUS', 'STATE', 'TICKET', 'PURPOSE'], g.leases.map((l: any) => [l.id, `${l.targetId}/${l.slotName}`, l.gpus.join(','), l.state, l.ticketId, clip(l.purpose, 40)]))
            : 'No active or queued GPU leases.',
        );
        return 0;
      }
      default:
        throw new UsageError(`unknown command "${cmd}"`);
    }
  } catch (err) {
    if (err instanceof UsageError) {
      io.err(`error: ${err.message}\n\n${USAGE}\n`);
      return 2;
    }
    if (err instanceof DaemonNotRunning || err instanceof ApiError) {
      io.err(`error: ${err.message}\n`);
      return 1;
    }
    io.err(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    return 1;
  }
}

// ------------------------------------------------------------------ start / stop

/** `--port 0` means "any free port" for the daemon; it is never a port to connect to. */
const usablePort = (p: number | undefined): number | undefined => (p !== undefined && p > 0 ? p : undefined);

function clientFor(stateDir: string, port: number | undefined): ApiClient {
  return new ApiClient(discoverPort(stateDir, usablePort(port)), () => readOperatorToken(stateDir));
}

/** Something answers on the daemon's port. A 401 (stale or missing token) is still an answer. */
async function alive(client: ApiClient): Promise<boolean> {
  try {
    await client.get('health');
    return true;
  } catch (err) {
    return err instanceof ApiError;
  }
}

/**
 * Launches the daemon detached from this process. On Windows a plain `spawn` leaks this process's inheritable
 * stdout/stderr pipe handles into the daemon, so a caller that captures our output (`$x = simple-agent start`,
 * a pipeline, a test harness) would wait for the daemon to exit. `Start-Process` (ShellExecute) does not
 * inherit handles, so it is used there; the daemon then writes its own log file (`--log-file`).
 */
function launchDetached(args: string[], env: NodeJS.ProcessEnv, logFile: string): void {
  const full = [...process.execArgv, process.argv[1]!, ...args, '--log-file', logFile];
  if (process.platform === 'win32') {
    const quote = (s: string): string => `'"${s.replaceAll("'", "''")}"'`;
    const script = `Start-Process -WindowStyle Hidden -FilePath '${process.execPath.replaceAll("'", "''")}' -ArgumentList @(${full.map(quote).join(',')})`;
    const encoded = Buffer.from(script, 'utf16le').toString('base64');
    const ps = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-WindowStyle', 'Hidden', '-EncodedCommand', encoded], {
      stdio: 'ignore',
      windowsHide: true,
      env,
    });
    ps.unref();
    return;
  }
  const fd = openSync(logFile, 'a');
  spawn(process.execPath, full, { detached: true, stdio: ['ignore', fd, fd], env }).unref();
}

async function start(a: ParsedArgs, stateDir: string, port: number | undefined, io: CliIo): Promise<number> {
  const found = await probe(stateDir, port);
  if (found.kind === 'running') {
    io.out(`The daemon is already running on http://127.0.0.1:${found.port}/\n`);
    return 0;
  }
  if (found.kind === 'foreign') {
    // an unrelated listener (or another state directory's daemon) is on the port: never "already running", never a second daemon beside it
    io.err(`error: port conflict: ${found.detail}.\n  Use another port (--port N, or --port 0 for any free port) or stop the other service.\n`);
    return 1;
  }
  const logFlag = flagString(a, 'log-file');
  if (a.flags.has('foreground')) {
    const { Daemon } = await import('../runtime/daemon');
    const log = logFlag ? (m: string): void => appendFileSync(logFlag, `${new Date().toISOString()} ${m}\n`) : undefined;
    let daemon;
    try {
      daemon = await Daemon.start({ stateDir, ...(port !== undefined ? { port } : {}), ...(log ? { log } : {}) });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (logFlag) appendFileSync(logFlag, `${new Date().toISOString()} FATAL: ${msg}\n`);
      io.err(`error: ${msg}\n`);
      return 1;
    }
    const stop = (): void => void daemon.stop();
    process.once('SIGINT', stop);
    process.once('SIGTERM', stop);
    await daemon.stopped;
    return 0;
  }
  mkdirSync(join(stateDir, 'logs'), { recursive: true });
  const logFile = join(stateDir, 'logs', 'daemon.log');
  let offset = 0;
  try {
    offset = readFileSync(logFile).length;
  } catch {
    // first start
  }
  const launchedAt = Date.now();
  launchDetached(['start', '--foreground', '--state-dir', stateDir, ...(port !== undefined ? ['--port', String(port)] : [])], io.env, logFile);
  const newLog = (): string => {
    try {
      return readFileSync(logFile).subarray(offset).toString('utf8');
    } catch {
      return '';
    }
  };
  const deadline = Date.now() + 40_000;
  let fatal = false;
  while (Date.now() < deadline && !fatal) {
    await sleep(250);
    fatal = newLog().includes('FATAL:');
    // the port comes from the daemon's own metadata (daemon.json), which is how `--port 0` is discovered; and only an
    // authenticated answer that names THIS state directory counts
    const up = await probe(stateDir, port);
    if (up.kind !== 'running') continue; // not up yet (or still somebody else's)
    const h = up.health;
    if (h.startedAt < launchedAt - 2_000) continue; // an older daemon's answer, not the one we launched
    io.out(`simple-agent daemon started (pid ${h.pid}).\n  panel/API: http://127.0.0.1:${h.port}/\n  needs you: ${h.needsAttentionCount}\n  log: ${logFile}\n`);
    return 0;
  }
  io.err(`error: the daemon did not start${fatal ? '' : ' within 40 s'}\n${newLog().split(/\r?\n/).slice(-15).join('\n')}\n`);
  return 1;
}

async function stop(stateDir: string, port: number | undefined, io: CliIo): Promise<number> {
  const found = await probe(stateDir, port);
  if (found.kind === 'down') {
    io.out('The daemon is not running.\n');
    return 0;
  }
  if (found.kind === 'foreign') {
    io.err(`error: this state directory's daemon is not what answers: ${found.detail}\n`);
    return 1;
  }
  const client = new ApiClient(found.port, () => readOperatorToken(stateDir));
  // The daemon answers only after its Router, Workers and git processes were stopped and verified gone.
  const result = await client.post<{ ok: boolean; failures: string[] }>('stop', {}, 150_000);
  const deadline = Date.now() + 30_000;
  while (Date.now() < deadline && (await alive(client))) await sleep(250);
  if (!result.ok) {
    io.err(`error: the daemon stopped, but cleanup was incomplete:\n${result.failures.map((f) => `  - ${f}`).join('\n')}\n`);
    return 1;
  }
  if (await alive(client)) {
    io.err('error: the daemon is still answering after its shutdown finished\n');
    return 1;
  }
  io.out('The daemon stopped.\n');
  return 0;
}

// ------------------------------------------------------------------ rendering

function renderStatus(s: any, port: number): string {
  const stages = Object.entries(s.tickets as Record<string, number>).map(([k, v]) => `${k} ${v}`).join(', ') || 'none';
  const lines = [
    `simple-agent on http://127.0.0.1:${port}/`,
    `needs you: ${s.needsAttention}`,
    `tickets: ${stages}`,
    `campaigns active: ${s.campaigns}   policy: revision ${s.policy.revision}${s.policy.paused ? ' (PAUSED)' : ''}   pending proposals: ${s.pendingProposals}`,
    `GPU leases: ${s.leases}   pending effects: ${s.pendingEffects}   router: ${s.routerRunning ? 'running' : 'idle'}`,
  ];
  if (s.workers.length) {
    lines.push('workers:', ...s.workers.map((w: any) => `  ${w.ticketId} pid ${w.pid ?? '-'} ${w.starting ? 'starting' : w.turnActive ? 'working' : 'idle'}${w.subagents ? ` subagents ${w.subagents}` : ''}`));
  }
  return lines.join('\n');
}

function renderInboxItem(i: any): string {
  const head = `[${i.type}] ${i.ticketId ? `${i.ticketId}  ` : ''}${i.title}`;
  const body = String(i.text ?? '').split(/\r?\n/).map((l) => `    ${l}`).join('\n');
  const hint =
    i.type === 'answer'
      ? `\n    -> simple-agent answer ${i.ticketId} "<text>"`
      : i.type === 'proposal'
        ? `\n    -> simple-agent policy approve ${i.ref}   |   policy reject ${i.ref}`
        : i.type === 'profile_proposal'
          ? `\n    -> simple-agent worker approve ${i.ref}   |   worker reject ${i.ref}`
          : '';
  return `${head}\n${body}${hint}`;
}

// ------------------------------------------------------------------ ask

async function ask(client: ApiClient, a: ParsedArgs, raw: boolean, io: CliIo): Promise<number> {
  const campaignId = flagString(a, 'campaign');
  const { triggerId } = await client.post<{ triggerId: string }>('ask', { text: text(a, 1, 'instruction'), ...(campaignId ? { campaignId } : {}) });
  if (a.flags.has('no-wait')) {
    io.out(raw ? `${json({ triggerId })}\n` : `Sent (trigger ${triggerId}).\n`);
    return 0;
  }
  if (!raw) io.out('Sent. Waiting for the Router...\n');
  const waitS = flagInt(a, 'wait') ?? 180;
  const deadline = Date.now() + waitS * 1000;
  // Polling is non-destructive and a receipt is acknowledged only AFTER it was shown to the user. Text mode shows each
  // reply as it arrives and acknowledges it right after printing it. `--json` shows nothing until the end: it buffers
  // every receipt of the whole wait, prints ONE JSON document, and only then acknowledges them (also on a timeout,
  // where the document carries the receipts and `timedOut: true`); a failure before that leaves them unacknowledged.
  const seen = new Map<string, { id: string; text: string }>();
  const ackIds = (ids: string[]): Promise<unknown> | undefined =>
    ids.length ? client.post(`triggers/${encodeURIComponent(triggerId)}/ack`, { receiptIds: ids }) : undefined;
  let last: any = null;
  while (Date.now() < deadline) {
    const o = await client.get<any>(`triggers/${encodeURIComponent(triggerId)}`);
    last = o;
    const fresh = (o.receipts as Array<{ id: string; text: string }>).filter((r) => !seen.has(r.id));
    for (const r of fresh) seen.set(r.id, r);
    if (!raw) {
      for (const r of fresh) io.out(`Router: ${r.text}\n`);
      await ackIds(fresh.map((r) => r.id));
    }
    const d = o.decision;
    if (d && d.kind !== 'unavailable') {
      if (raw) {
        io.out(`${json({ ...o, receipts: [...seen.values()] })}\n`);
        await ackIds([...seen.keys()]);
      } else io.out(`${renderDecision(o)}\n`);
      return 0;
    }
    await sleep(500);
  }
  if (raw) {
    io.out(`${json({ ...(last ?? { trigger: null, decision: null, ticket: null }), triggerId, timedOut: true, receipts: [...seen.values()] })}\n`);
    await ackIds([...seen.keys()]);
  } else io.out(`Still waiting for the Router (trigger ${triggerId}). Check later with: simple-agent ticket list\n`);
  return 0;
}

function renderDecision(o: any): string {
  const d = o.decision;
  const t = o.ticket;
  switch (d.kind) {
    case 'accept':
      return `Accepted as ticket ${t?.id ?? '?'} "${t?.title ?? ''}" (${t?.shortName ?? ''}), worker profile ${t?.profile ?? '?'}, stage ${t?.stage ?? '?'}.`;
    case 'attach':
      return `Attached to ticket ${t?.id ?? '?'} "${t?.title ?? ''}" (${t?.stage ?? '?'}).`;
    case 'stop':
      return 'Stopped as instructed.';
    default:
      return `Router decision: ${d.kind}${d.reason?.reason ? ` (${d.reason.reason})` : ''}.`;
  }
}

// ------------------------------------------------------------------ resources

type Show = (value: unknown, pretty: () => string) => void;

async function ticket(client: ApiClient, a: ParsedArgs, sub: string | undefined, _raw: boolean, show: Show): Promise<number> {
  switch (sub) {
    case 'list': {
      const rows = await client.get<any[]>(`tickets${a.flags.has('all') ? '?all=1' : ''}`);
      show(rows, () =>
        rows.length ? table(['ID', 'STAGE', 'PROFILE', 'TITLE', 'UPDATED'], rows.map((t) => [t.id, t.stage, t.profile, clip(t.title, 50), when(t.updatedAt)])) : 'No tickets.',
      );
      return 0;
    }
    case 'show': {
      const t = await client.get<any>(`tickets/${encodeURIComponent(need(a, 2, 'ticket id'))}`);
      show(t, () => renderTicket(t));
      return 0;
    }
    case 'steer': {
      const id = need(a, 2, 'ticket id');
      const r = await client.post(`tickets/${encodeURIComponent(id)}/steer`, { text: text(a, 3, 'message') });
      show(r, () => `Message sent to ${id}.`);
      return 0;
    }
    case 'retry':
    case 'stop': {
      const id = need(a, 2, 'ticket id');
      const reason = flagString(a, 'reason');
      const r = await client.post(`tickets/${encodeURIComponent(id)}/${sub}`, reason ? { reason } : {});
      show(r, () => (sub === 'retry' ? `Retry requested for ${id}.` : `Ticket ${id} stopped.`));
      return 0;
    }
    default:
      throw new UsageError('usage: ticket list|show|steer|retry|stop');
  }
}

function renderTicket(t: any): string {
  const lines = [
    `${t.id}  ${t.title}`,
    `stage: ${t.stage}   profile: ${t.profile}   campaign: ${t.campaignId ?? '-'}`,
    `short name: ${t.shortName}   created: ${when(t.createdAt)}   updated: ${when(t.updatedAt)}`,
    `workspace: ${t.workspaceDir ?? '(not prepared yet)'}`,
    ...Object.entries(t.worktrees as Record<string, any>).map(([repo, w]) => `  ${repo}: ${w.path} [${w.branch}]`),
  ];
  if (t.attention) lines.push(`QUESTION: ${t.attention.question}`);
  if (t.ended) lines.push(`ended: ${t.ended.kind}${t.ended.reason ? ` (${t.ended.reason})` : ''}`);
  if (t.latestReport) lines.push(`latest report: ${t.latestReport.state} - ${clip(t.latestReport.summary, 200)}`);
  if (t.openPrs.length) lines.push(`open PRs: ${t.openPrs.join(', ')}`);
  lines.push(`assignments: ${t.assignments.map((x: any) => `${x.id}:${x.state}${x.endReason ? `(${x.endReason})` : ''}`).join(', ') || 'none'}   pending inputs: ${t.pendingInputs}`);
  if (t.deliveryFailed) lines.push(`delivery failed: ${t.deliveryFailed.error}`);
  return lines.join('\n');
}

async function worker(client: ApiClient, a: ParsedArgs, sub: string | undefined, show: Show): Promise<number> {
  switch (sub) {
    case 'list': {
      const rows = await client.get<any[]>('workers');
      show(rows, () => table(['ID', 'REV', 'MODEL', 'DESCRIPTION'], rows.map((p) => [p.id, String(p.revision), p.model ?? '-', clip(p.description, 60)])));
      return 0;
    }
    case 'show': {
      const p = await client.get<any>(`workers/${encodeURIComponent(need(a, 2, 'profile id'))}`);
      show(p, () => json(p));
      return 0;
    }
    case 'history': {
      const h = await client.get<any[]>(`workers/${encodeURIComponent(need(a, 2, 'profile id'))}/history`);
      show(h, () => table(['REV', 'ORIGIN', 'BY', 'AT', 'DESCRIPTION'], h.map((r) => [String(r.revision), r.origin, r.changedBy, when(r.createdAt), clip(r.doc.description, 50)])));
      return 0;
    }
    case 'upsert': {
      const id = need(a, 2, 'profile id');
      const file = flagString(a, 'file');
      if (!file) throw new UsageError('worker upsert needs --file profile.json');
      let doc: unknown;
      try {
        doc = JSON.parse(readFileSync(file, 'utf8').replace(/^\uFEFF/, ''));
      } catch (err) {
        throw new UsageError(`cannot read ${file}: ${(err as Error).message}`);
      }
      const base = flagInt(a, 'base-revision');
      const r = await client.post<{ id: string; revision: number }>(`workers/${encodeURIComponent(id)}`, { doc, ...(base !== undefined ? { baseRevision: base } : {}) });
      show(r, () => `Profile ${r.id} is now at revision ${r.revision}. Running tickets keep the revision they started with.`);
      return 0;
    }
    case 'proposals': {
      const rows = await client.get<any[]>(`workers/proposals${a.flags.has('all') ? '?all=1' : ''}`);
      show(rows, () =>
        rows.length
          ? rows
              .map(
                (p) =>
                  `${p.id}  ${p.state}  profile ${p.profileId} (${p.baseRevision === null ? 'new' : `from revision ${p.baseRevision}`})\n  asked by: ${p.requestText}\n  charter: ${clip(p.doc.charter, 200)}\n  model: ${p.doc.model ?? '-'}  tools: ${p.doc.tools ? p.doc.tools.join(',') : 'all'}  defaultRepos: ${(p.doc.defaultRepos ?? []).join(',') || '-'}`,
              )
              .join('\n\n')
          : 'No pending worker profile proposals.',
      );
      return 0;
    }
    case 'approve':
    case 'reject': {
      const id = need(a, 2, 'proposal id');
      const r = await client.post<{ id: string; revision?: number }>(`workers/proposals/${encodeURIComponent(id)}/${sub}`);
      show(r, () => (sub === 'approve' ? `Approved. Profile ${r.id} is now at revision ${r.revision}.` : `Rejected ${id}.`));
      return 0;
    }
    default:
      throw new UsageError('usage: worker list|show <id>|upsert <id> --file F|history <id>|proposals|approve <id>|reject <id>');
  }
}

async function policy(client: ApiClient, a: ParsedArgs, sub: string | undefined, show: Show): Promise<number> {
  switch (sub) {
    case 'show': {
      const p = await client.get<any>('policy');
      show(p, () => json(p));
      return 0;
    }
    case 'proposals': {
      const rows = await client.get<any[]>(`policy/proposals${a.flags.has('all') ? '?all=1' : ''}`);
      show(rows, () =>
        rows.length
          ? rows.map((p) => `${p.id}  [${p.classification}] ${p.state}  base revision ${p.baseRevision}\n  reason: ${p.reason}\n  asked by: ${p.requestText ?? '(unknown)'}\n${String(p.diffSummary).split('\n').map((l) => `  ${l}`).join('\n')}`).join('\n\n')
          : 'No pending proposals.',
      );
      return 0;
    }
    case 'approve': {
      const id = need(a, 2, 'proposal id');
      const base = flagInt(a, 'base');
      const digest = flagString(a, 'digest');
      const r = await client.post<{ revision: number }>(`policy/proposals/${encodeURIComponent(id)}/approve`, {
        ...(base !== undefined ? { expectedBase: base } : {}),
        ...(digest ? { expectedDigest: digest } : {}),
      });
      show(r, () => `Approved. Policy is now revision ${r.revision}.`);
      return 0;
    }
    case 'reject': {
      const id = need(a, 2, 'proposal id');
      const r = await client.post(`policy/proposals/${encodeURIComponent(id)}/reject`);
      show(r, () => `Rejected ${id}.`);
      return 0;
    }
    case 'history': {
      const h = await client.get<any[]>('policy/history');
      show(h, () => table(['REV', 'ORIGIN', 'BY', 'AT', 'HASH', 'REASON'], h.map((r) => [String(r.revision), r.origin, r.changedBy, when(r.createdAt), r.versionHash.slice(0, 8), clip(r.changeReason, 50)])));
      return 0;
    }
    case 'rollback': {
      const rev = Number(need(a, 2, 'revision'));
      if (!Number.isInteger(rev)) throw new UsageError('revision must be an integer');
      const r = await client.post<{ revision: number }>('policy/rollback', { toRevision: rev, reason: flagString(a, 'reason') ?? 'rollback from the console' });
      show(r, () => `Rolled back: policy is now revision ${r.revision} (a copy of revision ${rev}).`);
      return 0;
    }
    default:
      throw new UsageError('usage: policy show|proposals|approve <id>|reject <id>|history|rollback <rev>');
  }
}

async function campaign(client: ApiClient, a: ParsedArgs, sub: string | undefined, show: Show): Promise<number> {
  switch (sub) {
    case 'list': {
      const rows = await client.get<any[]>('campaigns');
      show(rows, () => (rows.length ? table(['ID', 'STATUS', 'MODEL', 'HARDWARE', 'POINTS'], rows.map((c) => [c.id, c.status, c.model, c.hardware, String(c.matrix.length)])) : 'No campaigns.'));
      return 0;
    }
    case 'show': {
      const c = await client.get<any>(`campaigns/${encodeURIComponent(need(a, 2, 'campaign id'))}`);
      show(c, () => {
        const k = c.campaign;
        return [
          `${k.id}  ${k.name} [${k.status}]`,
          `model: ${k.model}   hardware: ${k.hardware}   repos: ${k.repos.join(', ')}`,
          table(['POINT', 'BASELINE', 'TARGET'], k.matrix.map((m: any) => [m.point, JSON.stringify(m.baseline), JSON.stringify(m.target)])),
          `tickets: ${c.tickets.map((t: any) => `${t.id} (${t.stage})`).join(', ') || 'none'}`,
        ].join('\n');
      });
      return 0;
    }
    case 'metrics': {
      const id = need(a, 2, 'campaign id');
      const m = await client.get<any>(`campaigns/${encodeURIComponent(id)}/metrics`);
      show(m, () =>
        m.items.length
          ? table(['POINT', 'TICKET', 'ACC', 'ANTI', 'METRICS', 'NOTE'], m.items.map((r: any) => [r.point, r.ticketId ?? '-', r.passedAccuracy === null ? '-' : r.passedAccuracy ? 'pass' : 'FAIL', r.isAntiPattern ? 'yes' : '', clip(JSON.stringify(r.metrics), 50), clip(r.note ?? '', 30)]))
          : 'No metric records yet.',
      );
      return 0;
    }
    default:
      throw new UsageError('usage: campaign list|show <id>|metrics <id>');
  }
}
