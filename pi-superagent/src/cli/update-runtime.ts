import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertClaudeEnvironmentAllowed } from "../core/claude-guard.js";

const entryPoint = fileURLToPath(import.meta.url);
const packageRoot = path.resolve(path.dirname(entryPoint), "../..");
const packages = ["@earendil-works/pi-coding-agent", "@earendil-works/pi-tui"] as const;
type RuntimePackage = typeof packages[number];

type UpdateIO = {
  installedVersion: (name: RuntimePackage) => string;
  latestVersion: (name: RuntimePackage) => string;
  installAndTypecheck: () => void;
  print: (line: string) => void;
};

export function parseUpdateArgs(args: readonly string[]): "check" | "install" {
  if (args.length === 0) return "install";
  if (args.length === 1 && args[0] === "--check") return "check";
  throw new Error("Usage: pi-superagent update [--check]");
}

function readVersion(value: unknown, name: RuntimePackage): string {
  if (typeof value !== "string" || value.trim() === "") {
    throw new Error(`Could not determine the version of ${name}.`);
  }
  return value;
}

function installedVersion(name: RuntimePackage): string {
  const manifest = path.join(packageRoot, "node_modules", name, "package.json");
  try {
    return readVersion(JSON.parse(readFileSync(manifest, "utf8")).version, name);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") return "not installed";
    throw error;
  }
}

const npm = process.platform === "win32" ? "npm.cmd" : "npm";
const defaultIO: UpdateIO = {
  installedVersion,
  latestVersion(name) {
    const output = execFileSync(npm, ["view", `${name}@latest`, "version", "--json"], {
      cwd: packageRoot,
      encoding: "utf8",
      shell: process.platform === "win32"
    });
    return readVersion(JSON.parse(output), name);
  },
  installAndTypecheck() {
    execFileSync(npm, ["run", "update-runtime"], {
      cwd: packageRoot,
      stdio: "inherit",
      shell: process.platform === "win32"
    });
  },
  print: (line) => console.log(line)
};

export function runRuntimeUpdate(args: readonly string[], io: UpdateIO = defaultIO): void {
  assertClaudeEnvironmentAllowed();
  const mode = parseUpdateArgs(args);
  const before = packages.map((name) => ({ name, version: io.installedVersion(name) }));
  if (mode === "check") {
    for (const { name, version } of before) {
      io.print(`${name}: ${version} (current) -> ${io.latestVersion(name)} (latest)`);
    }
    return;
  }

  for (const { name, version } of before) io.print(`${name}: ${version} (before)`);
  io.installAndTypecheck();
  for (const { name } of before) io.print(`${name}: ${io.installedVersion(name)} (after)`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === entryPoint) {
  try {
    runRuntimeUpdate(process.argv.slice(2));
  } catch (error) {
    console.error(`Error: ${error instanceof Error ? error.message : String(error)}`);
    process.exitCode = 1;
  }
}
