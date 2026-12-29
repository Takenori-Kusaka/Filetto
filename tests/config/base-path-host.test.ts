import os from 'node:os';
import { describe, expect, it } from 'vitest';
import { ConfigError } from '../../src/config/index.js';
import { loadServerConfig } from '../../src/config/server.js';

describe('よそのホストと読まれるベースパス', () => {
  it.each(['//evil.example', '///evil.example/', '/\\\\evil.example', '/a//b'])('F-005/AC-13 %s は設定の誤りにする', (value) => {
    const load = (): unknown => loadServerConfig({ FILETTO_SOURCE_PATH: os.tmpdir(), FILETTO_BASE_PATH: value });
    expect(load).toThrow(ConfigError);
    expect(load).toThrow(/FILETTO_BASE_PATH/);
  });

  it.each([['/filetto', '/filetto'], ['/a/b//', '/a/b'], ['/', '']])('F-005/AC-13 %s は受け付ける', (value, expected) => {
    expect(loadServerConfig({ FILETTO_SOURCE_PATH: os.tmpdir(), FILETTO_BASE_PATH: value }).basePath).toBe(expected);
  });
});
