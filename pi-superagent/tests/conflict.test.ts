import { describe, expect, it } from "vitest";
import { detectScopeConflicts, patternsOverlap } from "../src/core/conflict.js";
import type { ScopeLease } from "../src/core/model.js";

describe("scope conflict detection", () => {
  it("correctly distinguishes overlapping and disjoint patterns", () => {
    expect(patternsOverlap("kernels/gemm/**", "kernels/attention/**")).toBe(false);
    expect(patternsOverlap("kernels/gemm/**", "kernels/gemm/fp8_kernel.hip")).toBe(true);
    expect(patternsOverlap("kernels/gemm/*.hip", "kernels/gemm/fp8.hip")).toBe(true);
    expect(patternsOverlap("kernels/gemm/*.hip", "kernels/gemm/README.md")).toBe(false);
    expect(patternsOverlap("src/common", "src/common/utils.cpp")).toBe(true);
    expect(patternsOverlap("**", "anything/here.ts")).toBe(true);
  });

  it("blocks write-write overlaps in the same repo while allowing disjoint or read-only scopes", () => {
    const activeLeases: ScopeLease[] = [
      {
        id: "lease-1",
        agentId: "super-a",
        repoRoot: "/tmp/repo-x",
        patterns: ["kernels/gemm/**"],
        mode: "write",
        active: true,
        createdAt: new Date().toISOString()
      }
    ];

    const disjoint = detectScopeConflicts("/tmp/repo-x", ["kernels/attention/**"], "write", activeLeases);
    expect(disjoint.hasWriteConflict).toBe(false);

    const otherRepo = detectScopeConflicts("/tmp/repo-y", ["kernels/gemm/**"], "write", activeLeases);
    expect(otherRepo.hasWriteConflict).toBe(false);

    const readOverlap = detectScopeConflicts("/tmp/repo-x", ["kernels/gemm/fp8.hip"], "read", activeLeases);
    expect(readOverlap.hasWriteConflict).toBe(false);
    expect(readOverlap.advisoryOverlaps.length).toBe(1);

    const writeOverlap = detectScopeConflicts("/tmp/repo-x", ["kernels/gemm/fp8.hip"], "write", activeLeases);
    expect(writeOverlap.hasWriteConflict).toBe(true);
    expect(writeOverlap.blockingConflicts[0].lease.agentId).toBe("super-a");
  });
});
