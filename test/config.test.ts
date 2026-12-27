import { describe, expect, it } from 'vitest';
import { parseProjectConfig, readEnv } from '../src/config.js';

const validEnv = {
  FORGE_URL: 'https://forge.example',
  FORGE_TOKEN: 'tok-secret',
  FORGE_REPO: 'owner/app',
  CLAUDE_CODE_OAUTH_TOKEN: 'oauth-secret',
};

const fullConfig = {
  setup: 'npm ci',
  checks: [{ name: 'test', command: 'npm test' }],
  writablePaths: ['src', 'test'],
  outOfReach: ['secrets'],
  requiredChecks: ['test'],
  deploy: { command: 'make deploy', rollback: 'make rollback', healthUrl: 'https://app.example/health' },
};

describe('readEnv', () => {
  it('accepts a valid environment and applies defaults', () => {
    const env = readEnv(validEnv);
    expect(env.forgeUrl).toBe('https://forge.example');
    expect(env.forgeRepo).toBe('owner/app');
    expect(env.claudeAuth).toEqual({ name: 'CLAUDE_CODE_OAUTH_TOKEN', value: 'oauth-secret' });
    expect(env.dataDir).toBe('./data');
    expect(env.agentImage).toBe('factory-graph-agent');
  });

  it('strips trailing slashes from FORGE_URL', () => {
    const env = readEnv({ ...validEnv, FORGE_URL: 'https://forge.example/git//' });
    expect(env.forgeUrl).toBe('https://forge.example/git');
  });

  it('prefers ANTHROPIC_API_KEY when both Claude variables are set', () => {
    const env = readEnv({ ...validEnv, ANTHROPIC_API_KEY: 'key-secret' });
    expect(env.claudeAuth).toEqual({ name: 'ANTHROPIC_API_KEY', value: 'key-secret' });
  });

  it.each([
    ['FORGE_URL', { FORGE_URL: 'http://x' }],
    ['FORGE_REPO', { FORGE_REPO: 'owner/app;rm' }],
    ['FORGE_REPO', { FORGE_REPO: '../x' }],
    ['FORGE_REPO', { FORGE_REPO: 'a/..' }],
    ['FORGE_TOKEN', { FORGE_TOKEN: undefined }],
    ['CLAUDE_CODE_OAUTH_TOKEN', { CLAUDE_CODE_OAUTH_TOKEN: undefined }],
  ])('refuses a bad %s', (name, override) => {
    expect(() => readEnv({ ...validEnv, ...override })).toThrow(name);
  });

  it('treats blank variables as unset', () => {
    const env = readEnv({
      ...validEnv,
      ANTHROPIC_API_KEY: '',
      DATA_DIR: '',
      AGENT_IMAGE: '',
    });
    expect(env.claudeAuth.name).toBe('CLAUDE_CODE_OAUTH_TOKEN');
    expect(env.dataDir).toBe('./data');
    expect(env.agentImage).toBe('factory-graph-agent');
  });

  it('refuses a blank FORGE_TOKEN as missing', () => {
    expect(() => readEnv({ ...validEnv, FORGE_TOKEN: '' })).toThrow('FORGE_TOKEN');
  });

  it('does not put any value into the error', () => {
    const source = { ...validEnv, FORGE_REPO: 'owner/app;rm' };
    let message = '';
    try {
      readEnv(source);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toContain('FORGE_REPO');
    for (const value of Object.values(source)) {
      expect(message).not.toContain(value);
    }
  });
});

describe('parseProjectConfig', () => {
  it('accepts a full config', () => {
    const config = parseProjectConfig(JSON.stringify(fullConfig));
    expect(config.checks).toHaveLength(1);
    expect(config.deploy.healthUrl).toBe('https://app.example/health');
  });

  it('defaults optional fields', () => {
    const minimal = { checks: [{ name: 'test', command: 'npm test' }], deploy: { command: 'make deploy' } };
    const config = parseProjectConfig(JSON.stringify(minimal));
    expect(config.setup).toBeNull();
    expect(config.writablePaths).toEqual([]);
    expect(config.deploy.rollback).toBeNull();
    expect(config.deploy.healthUrl).toBeNull();
  });

  it.each([
    ['dotdot', { writablePaths: ['src/../x'] }],
    ['dot', { writablePaths: ['.'] }],
    ['dot slash', { writablePaths: ['./'] }],
    ['dot doubled slash', { writablePaths: ['.//'] }],
    ['absolute', { writablePaths: ['/etc'] }],
    ['factory dir', { writablePaths: ['.factory/config.json'] }],
    ['dotted factory dir', { writablePaths: ['./.factory/config.json'] }],
    ['doubled slash factory dir', { writablePaths: ['.//.factory/x'] }],
    ['empty checks', { checks: [] }],
    ['unknown key', { extra: 1 }],
    ['bad health url', { deploy: { command: 'x', rollback: null, healthUrl: 'ftp://x' } }],
  ])('refuses %s', (_label, override) => {
    expect(() => parseProjectConfig(JSON.stringify({ ...fullConfig, ...override }))).toThrow();
  });

  it('refuses invalid JSON without quoting the input', () => {
    const input = '{"setup": "secret-text"';
    let message = '';
    try {
      parseProjectConfig(input);
    } catch (error) {
      message = (error as Error).message;
    }
    expect(message).toBe('Invalid project config: not valid JSON');
  });
});
