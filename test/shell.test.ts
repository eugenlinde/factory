import { existsSync, mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { runShell } from '../src/shell.js';

function stopBackground(pidFile: string): void {
  if (!existsSync(pidFile)) {
    return;
  }
  const text = readFileSync(pidFile, 'utf8').trim();
  const pid = Number(text);
  if (!Number.isInteger(pid) || pid <= 0) {
    return;
  }
  try {
    process.kill(pid);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
      throw error;
    }
  }
}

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
    const printed = result.output.trim();
    expect(printed).toBe('/');
  });

  it('keeps a multi-byte character that arrives split across two chunks', async () => {
    const result = await runShell("printf '\\303'; sleep 0.2; printf '\\251\\n'", options);
    expect(result.output).toBe('é\n');
  });

  it('keeps only the last megabyte of output', async () => {
    const result = await runShell('head -c 1500000 /dev/zero | tr "\\0" a; echo end', options);
    expect(result.output.length).toBe(1_000_000);
    const endsWithEnd = result.output.endsWith('end\n');
    expect(endsWithEnd).toBe(true);
  });

  it('kills a command that runs too long, children included', async () => {
    const marker = join(mkdtempSync(join(tmpdir(), 'shell-')), 'marker');
    const command = `(sleep 1; touch ${marker}) & sleep 30`;
    const result = await runShell(command, { cwd: process.cwd(), timeoutMs: 200 });
    expect(result.timedOut).toBe(true);
    await new Promise((done) => setTimeout(done, 1500));
    const survived = existsSync(marker);
    expect(survived).toBe(false);
  });

  it('a command that exits 0 and leaves a background process holding the pipe still resolves', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'shell-')), 'pid');
    const started = Date.now();
    try {
      const result = await runShell(`sleep 31 & echo $! > ${pidFile}; echo started; exit 0`, options);
      const elapsed = Date.now() - started;
      expect(result).toEqual({ exitCode: 0, output: 'started\n', timedOut: false });
      expect(elapsed).toBeLessThan(2000);
    } finally {
      stopBackground(pidFile);
    }
  });

  it('a timeout shorter than the drain grace does not mark a command that already exited', async () => {
    const pidFile = join(mkdtempSync(join(tmpdir(), 'shell-')), 'pid');
    try {
      const result = await runShell(`sleep 31 & echo $! > ${pidFile}; exit 0`, { cwd: process.cwd(), timeoutMs: 200 });
      expect(result.exitCode).toBe(0);
      expect(result.timedOut).toBe(false);
    } finally {
      stopBackground(pidFile);
    }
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
