// Entry point: `node --import <tsx loader> src/cli/index.ts <command>` (see bin/simple-agent.ps1).
import { decodeArgv } from './argv';
import { runCli } from './run';

// bin/simple-agent.ps1 hands the arguments over losslessly (Windows PowerShell 5.1 drops embedded double quotes when
// it re-quotes arguments for a native command): UTF-8 JSON in base64 in SA_CLI_ARGS_B64. The variable is removed
// here so nothing started by the CLI (the detached daemon) inherits it.
const transferred = process.env.SA_CLI_ARGS_B64;
delete process.env.SA_CLI_ARGS_B64;
const argv = transferred !== undefined ? decodeArgv(transferred) : process.argv.slice(2);

runCli(argv, {
  out: (t) => void process.stdout.write(t),
  err: (t) => void process.stderr.write(t),
  env: process.env,
}).then(
  (code) => {
    process.exitCode = code;
  },
  (err: unknown) => {
    process.stderr.write(`error: ${err instanceof Error ? err.message : String(err)}\n`);
    process.exitCode = 1;
  },
);
