import { defineConfig } from 'vitest/config';

export default defineConfig({
  test: {
    include: ['tests/**/*.test.ts'],
    environment: 'node',
    // child-process tests (fake Pi, PowerShell, git) are slow on Windows when the whole suite runs in parallel
    testTimeout: 60_000,
    hookTimeout: 60_000,
    // many files spawn Pi/PowerShell/git children: unbounded file parallelism starves them (and the machine); 2 keeps the timing-sensitive daemon tests from CPU starvation
    maxWorkers: 2,
  },
});
