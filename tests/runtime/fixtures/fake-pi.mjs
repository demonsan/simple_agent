// A small stand-in for `pi --mode rpc`: strict LF JSONL on stdin/stdout, the commands and events of docs/rpc.md
// that the executor uses, and (for daemon-level tests) a scripted "extension" that calls the internal tool bridge.
// Behaviour is steered by environment variables so one script covers every test:
//   FAKE_PI_COLD_MS          delay before stdin is read (cold start)
//   FAKE_PI_TURN_MS          length of a turn (default 20)
//   FAKE_PI_IGNORE_STDIN_END keep running after stdin ends (forces the taskkill path)
//   FAKE_PI_UI_REQUEST       emit a blocking extension_ui_request at the start of every turn
//   FAKE_PI_CRASH_ON_PROMPT  exit(3) when a prompt arrives
//   FAKE_PI_CRASH_AT_START   exit(5) before answering anything (a cold start that never succeeds); `worker`/`router` = only that role
//   FAKE_PI_FAIL_SET_MODEL   answer set_model with an error
//   FAKE_PI_IGNORE_ABORT     an abort does not end the running turn
//   FAKE_PI_NO_USER_ECHO     do not emit the user message_end of a prompt (its delivery is never confirmed)
//   FAKE_PI_DROP_PROMPT      never answer a prompt and never run it (`router`/`worker` = only that role)
//   FAKE_PI_PROMPT_DELAY_MS  answer a prompt late (the run starts at once)
//   FAKE_PI_CMD_DELAY_MS     process a follow-up/steer prompt only after this delay (the running turn may settle first)
//   a prompt containing SPAWN_CHILD starts a long-lived child whose command line has --subagent
//   FAKE_PI_ECHO_LIMIT       append only the first N user messages to the session file (a crash before the later appends landed)
//   FAKE_PI_START_DELAY_MS   acknowledge a prompt at once but emit its agent_start only after N ms
//   FAKE_PI_SELF_RUN_MS      N ms after the first prompt Pi starts a run of its own (an intervening turn nobody prompted)
//   FAKE_PI_LOG              append every received command (JSON line) to this file
//   FAKE_PI_ARGS_FILE        write {argv, env} here at start
//   FAKE_PI_BRIDGE=1         act as router-ext / worker-ext: call the bridge (SA_INTERNAL_URL/TOKEN/ROLE/TICKET_ID)
import { spawn } from 'node:child_process';
import { appendFileSync, mkdirSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { StringDecoder } from 'node:string_decoder';

const argv = process.argv.slice(2);
const flag = (name) => {
  const i = argv.indexOf(name);
  return i === -1 ? undefined : argv[i + 1];
};
const env = process.env;
if (env.FAKE_PI_ARGS_FILE) {
  writeFileSync(env.FAKE_PI_ARGS_FILE, JSON.stringify({ argv, env: Object.fromEntries(Object.entries(env).filter(([k]) => /^(SA_|PI_|FAKE_)/.test(k))), cwd: process.cwd() }));
}

const sessionDir = flag('--session-dir');
const sessionId = flag('--session-id') ?? 'fake-session';
const sessionFile = flag('--session') ?? (sessionDir ? join(sessionDir, `${sessionId}.jsonl`) : null);
if (sessionFile) {
  mkdirSync(dirname(sessionFile), { recursive: true });
  appendFileSync(sessionFile, '');
}

const out = (obj) => process.stdout.write(`${JSON.stringify(obj)}\n`);
const log = (obj) => env.FAKE_PI_LOG && appendFileSync(env.FAKE_PI_LOG, `${JSON.stringify({ pid: process.pid, ...obj })}\n`);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

log({ start: { argv, env: Object.fromEntries(Object.entries(env).filter(([k]) => /^(SA_|PI_)/.test(k))), cwd: process.cwd() } });

let userMessages = 0;
let selfRunScheduled = false;
let streaming = false;
let aborted = false;
let model = { provider: 'fake', id: 'fake-model' };
let thinking = 'medium';
const queue = [];
const uiWaiters = new Map();

// Like router-ext: the evaluation generation read from the prompt of the run in progress
let currentEval;

async function bridge(tool, args) {
  const res = await fetch(`${env.SA_INTERNAL_URL}/v1/tool`, {
    method: 'POST',
    headers: {
      'content-type': 'application/json',
      authorization: `Bearer ${env.SA_INTERNAL_TOKEN}`,
      'x-sa-role': env.SA_ROLE ?? '',
      'x-sa-ticket-id': env.SA_TICKET_ID ?? '',
      ...(env.SA_ROLE === 'router' && currentEval ? { 'x-sa-eval': currentEval } : {}),
    },
    body: JSON.stringify({ tool, args }),
  });
  const body = await res.json();
  log({ bridge: tool, ok: body.ok, error: body.error?.message });
  return body;
}

async function scripted(message) {
  if (env.SA_ROLE === 'router') {
    const m = /<sa_eval>([\s\S]*?)<\/sa_eval>/.exec(message);
    if (!m) return;
    const ev = JSON.parse(m[1]);
    const decisions = ev.triggers.map((t) => {
      const text = String(t.payload?.text ?? '');
      if (text.includes('IGNORE')) return { kind: 'ignore', trigger_id: t.id, reason: 'fake: ignore' };
      const repo = env.FAKE_PI_ROUTER_REPO;
      return {
        kind: 'accept',
        trigger_id: t.id,
        title: text.split('\n')[0].slice(0, 60),
        ...(repo ? { repo } : {}),
        ...(env.FAKE_PI_ROUTER_BASE_REF ? { base_ref: env.FAKE_PI_ROUTER_BASE_REF } : {}),
        note: 'fake router accepted',
      };
    });
    await bridge('sa_route', { decisions });
    return;
  }
  if (env.SA_ROLE === 'worker') {
    const { writeFileSync: w } = await import('node:fs');
    if (/Human answer/.test(message)) {
      await bridge('sa_report', { state: 'ready', summary: 'done after the answer' });
      return;
    }
    if (/Request that created this ticket/.test(message) || /Your process exited|daemon restarted/.test(message)) {
      w(join(process.cwd(), 'fake-pi-was-here.txt'), `edited by fake pi for ${env.SA_TICKET_ID}\n`);
      if (/ASKME/.test(message)) {
        await bridge('sa_report', { state: 'waiting', summary: 'need a decision', human_action: 'Proceed with approach X?' });
      } else if (/STAY_BUSY/.test(message)) {
        await sleep(Number(env.FAKE_PI_BUSY_MS ?? 60000));
      } else {
        await bridge('sa_report', { state: 'ready', summary: 'edit done' });
      }
    }
  }
}

// Like Pi: a run drains the follow-up queue before it settles (`agent_settled` = nothing left to do).
async function runTurn(first) {
  if (env.FAKE_PI_CRASH_ON_PROMPT) process.exit(3);
  streaming = true;
  aborted = false;
  if (env.FAKE_PI_START_DELAY_MS) await sleep(Number(env.FAKE_PI_START_DELAY_MS)); // the prompt was acknowledged, the run starts late
  out({ type: 'agent_start' });
  for (let message = first; message !== undefined; message = queue.shift()) {
    await oneMessage(message);
    if (aborted) break;
  }
  streaming = false;
  out({ type: 'agent_settled', aborted });
}

async function oneMessage(message) {
  out({ type: 'turn_start' });
  if (!env.FAKE_PI_NO_USER_ECHO) {
    out({ type: 'message_start', message: { role: 'user', content: [{ type: 'text', text: message }] } });
    out({ type: 'message_end', message: { role: 'user', content: [{ type: 'text', text: message }] } });
    // like Pi 1.6.0: message_end is announced BEFORE the message is appended to the session file
    userMessages++;
    if (sessionFile && (!env.FAKE_PI_ECHO_LIMIT || userMessages <= Number(env.FAKE_PI_ECHO_LIMIT))) {
      setTimeout(() => appendFileSync(sessionFile, `${JSON.stringify({ type: 'message', message: { role: 'user', content: [{ type: 'text', text: message }] } })}\n`), 60);
    }
  }
  currentEval = /Evaluation id: (\S+)/.exec(message)?.[1];
  if (message.includes('SPAWN_CHILD')) {
    // a long-running descendant (like a Pi subagent) that outlives this turn, and even this process
    const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)', '--', '--subagent', 'fake-child'], { stdio: 'ignore' });
    log({ child: child.pid });
  }
  if (env.FAKE_PI_UI_REQUEST) {
    const id = `ui-${Date.now()}`;
    const answered = new Promise((resolve) => uiWaiters.set(id, resolve));
    out({ type: 'extension_ui_request', id, method: 'confirm', title: 'Allow?', message: 'blocking dialog' });
    const reply = await Promise.race([answered, sleep(3000).then(() => ({ timeout: true }))]);
    out({ type: 'fake_ui_result', reply });
  }
  if (message.includes('END_SUBAGENT')) out({ type: 'tool_execution_end', toolCallId: 'sub1', toolName: 'subagent_wait', isError: false });
  else if (message.includes('SUBAGENT')) out({ type: 'tool_execution_start', toolCallId: 'sub1', toolName: 'subagent_start', args: {} });
  out({ type: 'message_update', assistantMessageEvent: { type: 'text_delta', delta: `echo: ${message.slice(0, 40)} \u2028 end` } });
  try {
    if (env.FAKE_PI_BRIDGE === '1') await scripted(message);
  } catch (err) {
    log({ scriptError: String(err) });
  }
  const until = Date.now() + Number(env.FAKE_PI_TURN_MS ?? 20);
  while (Date.now() < until && !aborted) await sleep(5);
  out({ type: 'turn_end' });
  out({ type: 'agent_end', messages: [], willRetry: false });
}

function handle(cmd) {
  // FAKE_PI_CMD_DELAY_MS: a follow-up/steer prompt is only processed after a delay: the running turn may settle meanwhile
  if (cmd.type === 'prompt' && cmd.streamingBehavior && env.FAKE_PI_CMD_DELAY_MS && !cmd.delayed) {
    setTimeout(() => handle({ ...cmd, delayed: true }), Number(env.FAKE_PI_CMD_DELAY_MS));
    return;
  }
  log({ cmd: cmd.type, ...(cmd.type === 'prompt' ? { message: cmd.message, streamingBehavior: cmd.streamingBehavior } : {}), ...(cmd.provider ? { provider: cmd.provider, modelId: cmd.modelId } : {}), ...(cmd.level ? { level: cmd.level } : {}) });
  const ok = (data) => out({ id: cmd.id, type: 'response', command: cmd.type, success: true, ...(data === undefined ? {} : { data }) });
  switch (cmd.type) {
    case 'get_state':
      return ok({ model, thinkingLevel: thinking, isStreaming: streaming, sessionFile, sessionId, pendingMessageCount: queue.length });
    case 'set_model':
      if (env.FAKE_PI_FAIL_SET_MODEL) return out({ id: cmd.id, type: 'response', command: 'set_model', success: false, error: 'unknown model' });
      model = { provider: cmd.provider, id: cmd.modelId };
      return ok(model);
    case 'set_thinking_level':
      thinking = cmd.level;
      return ok({});
    case 'prompt':
      if (env.FAKE_PI_DROP_PROMPT && (env.FAKE_PI_DROP_PROMPT === '1' || env.FAKE_PI_DROP_PROMPT === env.SA_ROLE)) return; // never answered, never run (an outcome the client cannot know)
      if (streaming) {
        if (!cmd.streamingBehavior) return out({ id: cmd.id, type: 'response', command: 'prompt', success: false, error: 'Agent is already processing' });
        queue.push(cmd.message);
        return ok({ disposition: 'queued' });
      }
      if (env.FAKE_PI_PROMPT_DELAY_MS) setTimeout(() => ok({ disposition: 'started' }), Number(env.FAKE_PI_PROMPT_DELAY_MS));
      else ok({ disposition: 'started' });
      void runTurn(cmd.message);
      if (env.FAKE_PI_SELF_RUN_MS && !selfRunScheduled) {
        selfRunScheduled = true;
        setTimeout(() => {
          if (!streaming) void runTurn('(self-started run)');
        }, Number(env.FAKE_PI_SELF_RUN_MS));
      }
      return;
    case 'steer':
    case 'follow_up':
      queue.push(cmd.message);
      return ok({});
    case 'abort':
      if (!env.FAKE_PI_IGNORE_ABORT) aborted = true; // FAKE_PI_IGNORE_ABORT: a turn that survives its abort
      return ok({});
    default:
      return ok({});
  }
}

if (env.FAKE_PI_CRASH_AT_START && (env.FAKE_PI_CRASH_AT_START === '1' || env.FAKE_PI_CRASH_AT_START === env.SA_ROLE)) process.exit(5);
if (env.FAKE_PI_IGNORE_STDIN_END) setInterval(() => undefined, 1000);

async function main() {
  if (env.FAKE_PI_COLD_MS) await sleep(Number(env.FAKE_PI_COLD_MS));
  const decoder = new StringDecoder('utf8');
  let buf = '';
  process.stdin.on('data', (chunk) => {
    buf += decoder.write(chunk);
    for (let i = buf.indexOf('\n'); i !== -1; i = buf.indexOf('\n')) {
      let line = buf.slice(0, i);
      buf = buf.slice(i + 1);
      if (line.endsWith('\r')) line = line.slice(0, -1);
      if (!line) continue;
      const cmd = JSON.parse(line);
      if (cmd.type === 'extension_ui_response') {
        uiWaiters.get(cmd.id)?.(cmd);
        continue;
      }
      handle(cmd);
    }
  });
  process.stdin.on('end', () => {
    log({ stdin: 'end' });
    if (!env.FAKE_PI_IGNORE_STDIN_END) setTimeout(() => process.exit(0), 10);
  });
}
void main();
