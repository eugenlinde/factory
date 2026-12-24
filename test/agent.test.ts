import { mkdtemp, readFile, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { beforeEach, describe, expect, it } from 'vitest';
import { z } from 'zod';
import { dockerArgs } from '../src/container.js';
import { makeRunAgent } from '../src/agent.js';
import type { AgentRequest } from '../src/agent.js';
import type { ContainerRequest, ContainerResult } from '../src/container.js';

const SECRET = 'sk-ant-very-secret-token';
const Verdict = z.object({ verdict: z.enum(['pass', 'fail']), notes: z.string() });

type Seen = { request: ContainerRequest; stdin: string };

let base: string;
let seen: Seen[];

function reply(overrides: Record<string, unknown> = {}): ContainerResult {
  const body = { is_error: false, subtype: 'success', result: 'text', structured_output: { verdict: 'pass', notes: 'fine' }, ...overrides };
  const result = { exitCode: 0, stdout: JSON.stringify(body), stderr: '', timedOut: false };
  return result;
}

function build(result: ContainerResult) {
  const run = async (request: ContainerRequest): Promise<ContainerResult> => {
    const stdin = request.stdinFile === undefined ? '' : await readFile(request.stdinFile, 'utf8');
    seen.push({ request, stdin });
    return result;
  };
  const runAgent = makeRunAgent({
    run,
    image: 'factory-graph-agent',
    auth: { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: SECRET },
    runId: 'abcdef123456',
    promptsDir: join(base, 'prompts'),
    logsDir: join(base, 'logs'),
  });
  return runAgent;
}

function request(prompt = 'review this'): AgentRequest<z.infer<typeof Verdict>> {
  const value = { role: 'review' as const, prompt, schema: Verdict, workspaceDir: join(base, 'work'), tools: ['Read', 'Grep'], readOnly: true };
  return value;
}

beforeEach(async () => {
  base = await mkdtemp(join(tmpdir(), 'fg-agent-'));
  seen = [];
});

describe('makeRunAgent', () => {
  it('a valid reply returns the parsed value', async () => {
    const result = await build(reply())(request());
    expect(result).toEqual({ ok: true, value: { verdict: 'pass', notes: 'fine' } });
  });

  it('builds the claude command from the request', async () => {
    await build(reply())(request());
    const container = seen[0]?.request;
    expect(container?.name).toBe('fg-abcdef123456-review-1');
    expect(container?.workdir).toBe(join(base, 'work'));
    expect(container?.timeoutMs).toBe(1_800_000);
    const command = container?.command ?? [];
    expect(command.slice(0, 5)).toEqual(['claude', '-p', '--output-format', 'json', '--json-schema']);
    expect(JSON.parse(command[5] ?? '')).toMatchObject({ type: 'object', required: ['verdict', 'notes'] });
    expect(command.slice(6)).toEqual(['--permission-mode', 'dontAsk', '--allowedTools', 'Read,Grep', '--tools', 'Read,Grep']);
  });

  it('passes the read-only flag to the container', async () => {
    const runAgent = build(reply());
    await runAgent(request());
    await runAgent({ ...request(), readOnly: false });
    const flags = seen.map((entry) => entry.request.readOnly);
    expect(flags).toEqual([true, false]);
  });

  it('counts container names per call', async () => {
    const runAgent = build(reply());
    await runAgent(request());
    await runAgent({ ...request(), role: 'gate' });
    const names = seen.map((entry) => entry.request.name);
    expect(names).toEqual(['fg-abcdef123456-review-1', 'fg-abcdef123456-gate-2']);
  });

  it('output that is not JSON is not ok', async () => {
    const result = await build({ exitCode: 0, stdout: 'plain text', stderr: '', timedOut: false })(request());
    expect(result).toEqual({ ok: false, reason: 'agent reply is not JSON' });
  });

  it('a JSON reply of the wrong shape is not ok', async () => {
    const result = await build({ exitCode: 0, stdout: '{"hello":1}', stderr: '', timedOut: false })(request());
    expect(result).toEqual({ ok: false, reason: 'agent reply has the wrong shape' });
  });

  it('structured_output of the wrong shape is not ok', async () => {
    const result = await build(reply({ structured_output: { verdict: 'maybe' } }))(request());
    expect(result).toEqual({ ok: false, reason: 'agent reply has the wrong shape' });
  });

  it('a missing structured_output is not ok', async () => {
    const result = await build(reply({ structured_output: undefined }))(request());
    expect(result.ok).toBe(false);
  });

  it('is_error is not ok', async () => {
    const result = await build(reply({ is_error: true }))(request());
    expect(result).toEqual({ ok: false, reason: 'agent reported an error' });
  });

  it('a subtype other than success is not ok', async () => {
    const result = await build(reply({ subtype: 'error_max_turns' }))(request());
    expect(result).toEqual({ ok: false, reason: 'agent reported an error' });
  });

  it('a non-zero exit code is not ok', async () => {
    const result = await build({ exitCode: 3, stdout: '', stderr: 'boom', timedOut: false })(request());
    expect(result).toEqual({ ok: false, reason: 'agent exited with code 3' });
  });

  it('a timeout is not ok', async () => {
    const result = await build({ exitCode: 137, stdout: '', stderr: '', timedOut: true })(request());
    expect(result).toEqual({ ok: false, reason: 'agent timed out' });
  });

  it('the container env has only the Claude variable', async () => {
    await build(reply())(request());
    expect(seen[0]?.request.env).toEqual({ CLAUDE_CODE_OAUTH_TOKEN: SECRET });
  });

  it('a prompt with quotes, $(...) and newlines appears in no argument and is the content of the stdin file', async () => {
    const prompt = 'say "hi" and \'bye\'\n$(rm -rf /) `id`\nline three';
    await build(reply())(request(prompt));
    const container = seen[0]?.request;
    const strings = [...(container?.command ?? []), ...Object.values(container?.env ?? {})];
    const leaking = strings.filter((text) => text.includes('rm -rf') || text.includes('line three'));
    expect(leaking).toEqual([]);
    expect(seen[0]?.stdin).toBe(prompt);
  });

  it('a 100 000 character prompt is passed whole', async () => {
    const prompt = 'x'.repeat(100_000);
    await build(reply())(request(prompt));
    expect(seen[0]?.stdin).toHaveLength(100_000);
    const strings = [...(seen[0]?.request.command ?? []), ...Object.values(seen[0]?.request.env ?? {})];
    const carriesPrompt = strings.some((text) => text.includes('xxxxxxxxxx'));
    expect(carriesPrompt).toBe(false);
  });

  it('the stdin file is outside the workspace and unique per call', async () => {
    const runAgent = build(reply());
    await runAgent(request());
    await runAgent(request());
    const files = seen.map((entry) => entry.request.stdinFile ?? '');
    expect(files[0]).not.toBe(files[1]);
    const outside = files.every((file) => file.startsWith(join(base, 'prompts')));
    expect(outside).toBe(true);
  });

  it('refuses a prompts directory inside the workspace', async () => {
    const runAgent = makeRunAgent({
      run: async () => reply(),
      image: 'factory-graph-agent',
      auth: { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: SECRET },
      runId: 'abcdef123456',
      promptsDir: join(base, 'work', 'prompts'),
      logsDir: join(base, 'logs'),
    });
    const result = await runAgent(request());
    expect(result).toEqual({ ok: false, reason: 'prompts directory is inside the workspace' });
    expect(seen).toEqual([]);
  });

  it('the reason does not contain the auth value even when stderr does', async () => {
    const cases: ContainerResult[] = [
      { exitCode: 1, stdout: SECRET, stderr: `auth failed ${SECRET}`, timedOut: false },
      { exitCode: 0, stdout: `not json ${SECRET}`, stderr: SECRET, timedOut: false },
      { exitCode: 0, stdout: JSON.stringify({ is_error: true, subtype: SECRET }), stderr: SECRET, timedOut: false },
      { exitCode: 0, stdout: JSON.stringify({ x: SECRET }), stderr: SECRET, timedOut: false },
    ];
    for (const item of cases) {
      const result = await build(item)(request());
      expect(JSON.stringify(result)).not.toContain(SECRET);
      expect(result.ok).toBe(false);
    }
  });

  it('an unwritable promptsDir is not started', async () => {
    const blocker = join(base, 'blocker');
    await writeFile(blocker, 'file');
    const runAgent = makeRunAgent({
      run: async () => reply(),
      image: 'factory-graph-agent',
      auth: { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: SECRET },
      runId: 'abcdef123456',
      promptsDir: join(blocker, 'prompts'),
      logsDir: join(base, 'logs'),
    });
    const result = await runAgent(request());
    expect(result).toEqual({ ok: false, reason: 'agent could not be started' });
  });

  it('a run that throws is not started', async () => {
    const runAgent = makeRunAgent({
      run: async () => {
        throw new Error(`boom ${SECRET}`);
      },
      image: 'factory-graph-agent',
      auth: { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: SECRET },
      runId: 'abcdef123456',
      promptsDir: join(base, 'prompts'),
      logsDir: join(base, 'logs'),
    });
    const result = await runAgent(request());
    expect(result).toEqual({ ok: false, reason: 'agent could not be started' });
  });

  it('an invalid runId rejected by the real dockerArgs is not started', async () => {
    const runAgent = makeRunAgent({
      run: async (container) => {
        dockerArgs(container);
        const answer = reply();
        return answer;
      },
      image: 'factory-graph-agent',
      auth: { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: SECRET },
      runId: 'BAD ID',
      promptsDir: join(base, 'prompts'),
      logsDir: join(base, 'logs'),
    });
    const result = await runAgent(request());
    expect(result).toEqual({ ok: false, reason: 'agent could not be started' });
  });

  it('a failing run leaves a log with the exit code and the output, the secret redacted, readable only by the owner', async () => {
    const result = await build({ exitCode: 2, stdout: `partial ${SECRET}`, stderr: 'it broke', timedOut: false })(request());
    expect(result).toEqual({ ok: false, reason: 'agent exited with code 2' });
    const file = join(base, 'logs', 'review-1.txt');
    const log = await readFile(file, 'utf8');
    expect(log).toContain('exit code: 2');
    expect(log).toContain('timed out: false');
    expect(log).toContain('partial [redacted]');
    expect(log).toContain('it broke');
    expect(log).not.toContain(SECRET);
    const mode = (await stat(file)).mode & 0o777;
    expect(mode).toBe(0o600);
  });

  it('keeps only the last 200 KB of output in the log', async () => {
    const long = `${'x'.repeat(300_000)}END`;
    await build({ exitCode: 1, stdout: long, stderr: '', timedOut: false })(request());
    const log = await readFile(join(base, 'logs', 'review-1.txt'), 'utf8');
    expect(log.length).toBeLessThan(200 * 1024 + 100);
    expect(log).toContain('END');
  });

  it('a log that cannot be written does not change the result', async () => {
    const blocker = join(base, 'blocker');
    await writeFile(blocker, 'file');
    const runAgent = makeRunAgent({
      run: async () => reply(),
      image: 'factory-graph-agent',
      auth: { name: 'CLAUDE_CODE_OAUTH_TOKEN', value: SECRET },
      runId: 'abcdef123456',
      promptsDir: join(base, 'prompts'),
      logsDir: join(blocker, 'logs'),
    });
    const result = await runAgent(request());
    expect(result).toEqual({ ok: true, value: { verdict: 'pass', notes: 'fine' } });
  });
});
