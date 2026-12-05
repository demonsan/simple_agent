// Locates the managed Pi CLI on this machine (DESIGN.md §4.1). On Windows `spawn("pi")` is ENOENT and
// `shell: true` breaks signals and quoting, so the executor spawns `node <cli.js>` itself.
import { existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

export class PiLocatorError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'PiLocatorError';
  }
}

export interface PiLocation {
  /** The node binary that runs the CLI (`process.execPath`). */
  nodePath: string;
  /** `dist/bundle/cli.js` of the installed release, or a `piCliPath` override. */
  cliPath: string;
  /** Value for `PI_MANAGED_INSTALL_ROOT`. */
  installRoot: string;
}

export interface LocateOptions {
  /** Explicit CLI entry point (tests point this at a fake Pi). */
  piCliPath?: string;
  homeDir?: string;
  installRoot?: string;
  nodePath?: string;
}

export function locatePi(opts: LocateOptions = {}): PiLocation {
  const home = opts.homeDir ?? homedir();
  const installRoot = opts.installRoot ?? process.env.PI_MANAGED_INSTALL_ROOT ?? join(home, '.pi', 'agent', 'install');
  const nodePath = opts.nodePath ?? process.execPath;
  if (opts.piCliPath) {
    if (!existsSync(opts.piCliPath)) throw new PiLocatorError(`piCliPath does not exist: ${opts.piCliPath}`);
    return { nodePath, cliPath: opts.piCliPath, installRoot };
  }
  const versionFile = join(installRoot, 'current-version');
  if (!existsSync(versionFile)) throw new PiLocatorError(`Pi install not found: ${versionFile} is missing (set piCliPath in the config)`);
  const version = readFileSync(versionFile, 'utf8').trim();
  const pkgDir = join(installRoot, 'releases', version, 'node_modules', '@earendil-works', 'pi-coding-agent');
  const pkgFile = join(pkgDir, 'package.json');
  if (!existsSync(pkgFile)) throw new PiLocatorError(`Pi ${version} package not found at ${pkgFile}`);
  const pkg = JSON.parse(readFileSync(pkgFile, 'utf8')) as { bin?: string | Record<string, string> };
  const bin = typeof pkg.bin === 'string' ? pkg.bin : pkg.bin?.pi;
  if (!bin) throw new PiLocatorError(`${pkgFile} declares no bin.pi`);
  const cliPath = join(pkgDir, bin);
  if (!existsSync(cliPath)) throw new PiLocatorError(`Pi CLI entry point not found: ${cliPath}`);
  return { nodePath, cliPath, installRoot };
}

/**
 * Environment for a Pi child: the parent's, plus `PI_MANAGED_INSTALL_ROOT` and `extra`. A key that already exists
 * in a different case (Windows `Path` vs `PATH`) is updated in place so the child never sees two spellings.
 */
export function buildPiEnv(base: NodeJS.ProcessEnv, installRoot: string, extra: Record<string, string> = {}): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = { ...base };
  const set = (key: string, value: string): void => {
    const existing = Object.keys(env).find((k) => k.toLowerCase() === key.toLowerCase());
    env[existing ?? key] = value;
  };
  set('PI_MANAGED_INSTALL_ROOT', installRoot);
  for (const [k, v] of Object.entries(extra)) set(k, v);
  return env;
}
