import { afterEach, describe, expect, it } from 'vitest';
import { runShell } from '../src/shell.js';

const options = { cwd: process.cwd(), timeoutMs: 10_000 };

describe('runShell', () => {
  afterEach(() => {
    delete process.env.FORGE_TOKEN;
    delete process.env.CLAUDE_CODE_OAUTH_TOKEN;
    delete process.env.ANTHROPIC_API_KEY;
  });

  it('returns the exit code of a failing command without throwing', async () => {
    const result = await runShell('exit 3', options);
    expect(result).toEqual({ exitCode: 3, output: '', timedOut: false });
  });

  it('combines stdout and stderr', async () => {
    const result = await runShell('echo out; echo err 1>&2', options);
    expect(result.exitCode).toBe(0);
    expect(result.output).toContain('out');
    expect(result.output).toContain('err');
  });

  it('runs in the given directory', async () => {
    const result = await runShell('pwd', { cwd: '/', timeoutMs: 10_000 });
    expect(result.output.trim()).toBe('/');
  });

  it('keeps only the last megabyte of output', async () => {
    const result = await runShell('head -c 1500000 /dev/zero | tr "\\0" a; echo end', options);
    expect(result.output.length).toBe(1_000_000);
    expect(result.output.endsWith('end\n')).toBe(true);
  });

  it('kills a command that runs too long, children included', async () => {
    const started = Date.now();
    const result = await runShell('sleep 30 & sleep 30', { cwd: process.cwd(), timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    expect(Date.now() - started).toBeLessThan(5_000);
  });

  it("child does not see FORGE_TOKEN, the Claude token or the API key", async () => {
    process.env.FORGE_TOKEN = 'forge-secret';
    process.env.CLAUDE_CODE_OAUTH_TOKEN = 'claude-secret';
    process.env.ANTHROPIC_API_KEY = 'api-secret';
    process.env.FACTORY_VISIBLE = 'visible';
    const result = await runShell('env', options);
    delete process.env.FACTORY_VISIBLE;
    expect(result.output).not.toContain('secret');
    expect(result.output).toContain('FACTORY_VISIBLE=visible');
  });
});
