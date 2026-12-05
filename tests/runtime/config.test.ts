import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join, resolve } from 'node:path';
import { describe, expect, it } from 'vitest';
import { loadConfig, parseConfig, resolveConfigPaths } from '../../src/runtime/config';

describe('configuration paths are resolved once, against the state directory (#17)', () => {
  it('relative repos / workspaceRoot / piCliPath become absolute under the state dir, whatever the working directory is', () => {
    const stateDir = mkdtempSync(join(tmpdir(), 'sa-cfg-'));
    try {
      mkdirSync(stateDir, { recursive: true });
      writeFileSync(
        join(stateDir, 'config.json'),
        JSON.stringify({ repos: { 'a/b': '..\\clones\\b', 'c/d': 'C:/abs/d' }, workspaceRoot: 'ws', piCliPath: 'pi/cli.js' }),
      );
      const raw = loadConfig(stateDir);
      const cfg = resolveConfigPaths(raw, stateDir);
      expect(cfg.repos['a/b']).toBe(resolve(stateDir, '..\\clones\\b'));
      expect(isAbsolute(cfg.repos['a/b']!)).toBe(true);
      expect(cfg.repos['c/d']).toBe(resolve('C:/abs/d'));
      expect(cfg.workspaceRoot).toBe(resolve(stateDir, 'ws'));
      expect(cfg.piCliPath).toBe(resolve(stateDir, 'pi/cli.js'));
      // idempotent: resolving an already resolved configuration changes nothing
      expect(resolveConfigPaths(cfg, stateDir)).toEqual(cfg);
      // the working directory plays no part
      const cwd = process.cwd();
      process.chdir(tmpdir());
      try {
        expect(resolveConfigPaths(raw, stateDir)).toEqual(cfg);
      } finally {
        process.chdir(cwd);
      }
    } finally {
      rmSync(stateDir, { recursive: true, force: true });
    }
  });

  it('defaults stay absent when not configured', () => {
    const cfg = resolveConfigPaths(parseConfig({}), 'C:/state');
    expect(cfg.workspaceRoot).toBeUndefined();
    expect(cfg.piCliPath).toBeUndefined();
    expect(cfg.repos).toEqual({});
  });
});
