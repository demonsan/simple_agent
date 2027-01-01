import { describe, expect, it, onTestFinished, vi } from "vitest";
import { parseUpdateArgs, runRuntimeUpdate } from "../src/cli/update-runtime.js";

const codingAgent = "@earendil-works/pi-coding-agent";
const tui = "@earendil-works/pi-tui";

function mockUpdateIO() {
  let installed = "1.8.0";
  return {
    installedVersion: vi.fn(() => installed),
    latestVersion: vi.fn(() => "1.12.0"),
    installAndTypecheck: vi.fn(() => { installed = "1.12.0"; }),
    print: vi.fn()
  };
}

describe("pi-superagent update", () => {
  it("accepts the default install mode or a single --check flag", () => {
    expect(parseUpdateArgs([])).toBe("install");
    expect(parseUpdateArgs(["--check"])).toBe("check");
    const io = mockUpdateIO();
    expect(() => runRuntimeUpdate(["--check", "--check"], io)).toThrow("Usage: pi-superagent update [--check]");
    expect(() => runRuntimeUpdate(["--unknown"], io)).toThrow("Usage: pi-superagent update [--check]");
    expect(io.installedVersion).not.toHaveBeenCalled();
    expect(io.latestVersion).not.toHaveBeenCalled();
    expect(io.installAndTypecheck).not.toHaveBeenCalled();
  });

  it("checks versions without installing even with inherited Claude variables", () => {
    vi.stubEnv("CLAUDECODE", "1");
    vi.stubEnv("ANTHROPIC_API_KEY", "test-value");
    onTestFinished(() => { vi.unstubAllEnvs(); });
    const io = mockUpdateIO();
    runRuntimeUpdate(["--check"], io);
    expect(io.installAndTypecheck).not.toHaveBeenCalled();
    expect(io.latestVersion.mock.calls).toEqual([[codingAgent], [tui]]);
    expect(io.print.mock.calls).toEqual([
      [`${codingAgent}: 1.8.0 (current) -> 1.12.0 (latest)`],
      [`${tui}: 1.8.0 (current) -> 1.12.0 (latest)`]
    ]);
  });

  it("reports installed versions before and after the update script", () => {
    const io = mockUpdateIO();
    runRuntimeUpdate([], io);
    expect(io.installAndTypecheck).toHaveBeenCalledTimes(1);
    expect(io.latestVersion).not.toHaveBeenCalled();
    expect(io.print.mock.calls).toEqual([
      [`${codingAgent}: 1.8.0 (before)`],
      [`${tui}: 1.8.0 (before)`],
      [`${codingAgent}: 1.12.0 (after)`],
      [`${tui}: 1.12.0 (after)`]
    ]);
  });

  it("propagates update script failures without reporting success", () => {
    const io = mockUpdateIO();
    io.installAndTypecheck.mockImplementationOnce(() => { throw new Error("typecheck failed"); });
    expect(() => runRuntimeUpdate([], io)).toThrow("typecheck failed");
    expect(io.print).toHaveBeenCalledTimes(2);
  });
});
