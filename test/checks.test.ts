import { describe, expect, it } from 'vitest';
import { runChecks } from '../src/checks.js';
import type { ContainerRequest, ContainerResult, RunContainer } from '../src/container.js';
import type { ProjectConfig } from '../src/config.js';

const config: ProjectConfig = {
  setup: null,
  checks: [
    { name: 'test', command: 'npm test' },
    { name: 'lint', command: 'npm run lint' },
  ],
  writablePaths: [],
  outOfReach: [],
  requiredChecks: [],
  deploy: { command: 'true', rollback: null, healthUrl: null },
};

const ok: ContainerResult = { exitCode: 0, stdout: '', stderr: '', timedOut: false };

function fake(results: Record<string, ContainerResult>): { run: RunContainer; requests: ContainerRequest[] } {
  const requests: ContainerRequest[] = [];
  const run: RunContainer = async (request) => {
    requests.push(request);
    const script = request.command[2] ?? '';
    const result = results[script] ?? ok;
    return result;
  };
  const fake = { run, requests };
  return fake;
}

const deps = (run: RunContainer, projectConfig: ProjectConfig = config) => ({
  config: projectConfig,
  image: 'img',
  run,
  runId: 'abcdef123456',
});

describe('runChecks', () => {
  it('is green when every command exits 0', async () => {
    const { run, requests } = fake({});
    const result = await runChecks('/work', deps(run));
    expect(result).toEqual({ green: true, findings: [] });
    const commands = requests.map((request) => request.command);
    expect(commands).toEqual([
      ['sh', '-c', 'npm test'],
      ['sh', '-c', 'npm run lint'],
    ]);
    const names = requests.map((request) => request.name);
    expect(names).toEqual(['fg-abcdef123456-checks-1', 'fg-abcdef123456-checks-2']);
    expect(requests[0]!.timeoutMs).toBe(900_000);
    expect(requests[0]!.workdir).toBe('/work');
    expect(requests[0]!.image).toBe('img');
  });

  it('reports each failed check with the tail of its output', async () => {
    const long = 'x'.repeat(5000) + 'END';
    const { run } = fake({
      'npm test': { exitCode: 1, stdout: long, stderr: 'boom', timedOut: false },
      'npm run lint': { exitCode: 2, stdout: 'bad', stderr: '', timedOut: false },
    });
    const result = await runChecks('/work', deps(run));
    expect(result.green).toBe(false);
    expect(result.findings).toHaveLength(2);
    expect(result.findings[0]).toMatchObject({ source: 'checks', rule: 'check-failed', file: null, line: null, what: 'test' });
    expect(result.findings[0]!.why).toHaveLength(4000);
    const endsWithStderr = result.findings[0]!.why.endsWith('boom');
    expect(endsWithStderr).toBe(true);
    expect(result.findings[1]!.what).toBe('lint');
    expect(result.findings[1]!.why).toBe('bad');
  });

  it('reports a timed out check as a finding that says so', async () => {
    const { run } = fake({ 'npm test': { exitCode: 137, stdout: 'partial', stderr: '', timedOut: true } });
    const result = await runChecks('/work', deps(run));
    expect(result.green).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]!.why).toMatch(/timed out/);
  });

  it('keeps the timeout marker when the output is long', async () => {
    const { run } = fake({ 'npm test': { exitCode: 137, stdout: 'y'.repeat(5000), stderr: '', timedOut: true } });
    const result = await runChecks('/work', deps(run));
    const why = result.findings[0]!.why;
    expect(why).toMatch(/timed out/);
    expect(why.length).toBeLessThanOrEqual(4000);
  });

  it('passes no environment to the container', async () => {
    const { run, requests } = fake({});
    await runChecks('/work', deps(run, { ...config, setup: 'npm ci' }));
    expect(requests).toHaveLength(3);
    const envs = requests.map((request) => request.env);
    expect(envs).toEqual([{}, {}, {}]);
  });

  it('a failed setup stops before the checks', async () => {
    const { run, requests } = fake({ 'npm ci': { exitCode: 1, stdout: 'no net', stderr: '', timedOut: false } });
    const result = await runChecks('/work', deps(run, { ...config, setup: 'npm ci' }));
    expect(requests).toHaveLength(1);
    expect(requests[0]!.name).toBe('fg-abcdef123456-checks-1');
    expect(result.green).toBe(false);
    expect(result.findings).toHaveLength(1);
    expect(result.findings[0]).toMatchObject({ what: 'setup', why: 'no net' });
  });

  it('numbers checks after setup', async () => {
    const { run, requests } = fake({});
    await runChecks('/work', deps(run, { ...config, setup: 'npm ci' }));
    const names = requests.map((request) => request.name);
    expect(names).toEqual([
      'fg-abcdef123456-checks-1',
      'fg-abcdef123456-checks-2',
      'fg-abcdef123456-checks-3',
    ]);
  });

  it('refuses a runId outside the pattern', async () => {
    const { run } = fake({});
    await expect(runChecks('/work', { ...deps(run), runId: 'Bad Id' })).rejects.toThrow(/run id/);
  });
});
