import { existsSync, mkdtempSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main, wireStages } from '../src/cli.js';
import type { CliDeps, Parts } from '../src/cli.js';
import type { Env } from '../src/config.js';
import type { Forge } from '../src/forge.js';
import type { Stages } from '../src/graph.js';
import { isRunId, newRunId } from '../src/runs.js';
import type { Run, Stage, StageResult } from '../src/state.js';
import { fakeAgent, fakeWorkspace, run as runState } from './stages/fakes.js';

const FORGE_TOKEN = 'forge-secret-token-1234';
const CLAUDE_TOKEN = 'claude-secret-token-5678';
const done: StageResult = { outcome: 'done', reason: 'ok' };
const requirement = { summary: 'Add a goal', criteria: ['saved'], assumed: [] };

type Script = Partial<Record<Stage, Array<StageResult | Error>>>;

function fakeStages(script: Script = {}) {
  const calls: Record<Stage, number> = { gate: 0, build: 0, verify: 0, deploy: 0 };
  const seen: Run[] = [];
  const step = (stage: Stage) => async (state: Run): Promise<StageResult> => {
    const index = calls[stage];
    calls[stage] += 1;
    seen.push(state);
    const queue = script[stage] ?? [];
    const item = queue[Math.min(index, queue.length - 1)] ?? done;
    if (item instanceof Error) throw item;
    return item;
  };
  const stages: Stages = { gate: step('gate'), build: step('build'), verify: step('verify'), deploy: step('deploy') };
  const fake = { stages, calls, seen };
  return fake;
}

let dataDir: string;
let lines: string[];

const deps = (over: Partial<CliDeps> = {}): CliDeps => ({
  dataDir,
  env: {},
  print: (line) => lines.push(line),
  ...over,
});

const runIdOf = (): string => {
  const line = lines.find((entry) => entry.startsWith('run '));
  return line?.slice(4) ?? '';
};

beforeEach(() => {
  dataDir = mkdtempSync(path.join(tmpdir(), 'cli-test-'));
  lines = [];
});

afterEach(() => {
  rmSync(dataDir, { recursive: true, force: true });
});

describe('newRunId', () => {
  it('is 12 characters of lowercase letters and digits', () => {
    const id = newRunId();
    expect(id).toMatch(/^[a-z0-9]{12}$/);
    expect(isRunId(id)).toBe(true);
  });
});

describe('submit', () => {
  it('runs to done, prints one line per stage and exits 0', async () => {
    const { stages } = fakeStages();
    const code = await main(['submit', 'add', 'a goal'], deps({ stages: () => stages }));
    expect(code).toBe(0);
    expect(lines.filter((line) => /^(gate|build|verify|deploy) /.test(line))).toEqual([
      'gate done: ok',
      'build done: ok',
      'verify done: ok',
      'deploy done: ok',
    ]);
    expect(lines[lines.length - 1]).toBe(`done ${runIdOf()}`);
  });

  it('gives the stages the input text', async () => {
    const { stages, seen } = fakeStages();
    await main(['submit', 'add', 'a goal'], deps({ stages: () => stages }));
    expect(seen[0]?.input.text).toBe('add a goal');
  });

  it('reads the input from stdin when the argument is -', async () => {
    const { stages, seen } = fakeStages();
    const code = await main(['submit', '-'], deps({ stages: () => stages, readStdin: async () => 'from stdin\n' }));
    expect(code).toBe(0);
    expect(seen[0]?.input.text).toBe('from stdin');
  });

  it('refuses an empty input with exit 1 and starts nothing', async () => {
    const { stages, calls } = fakeStages();
    const code = await main(['submit', ''], deps({ stages: () => stages }));
    expect(code).toBe(1);
    expect(calls.gate).toBe(0);
    expect(existsSync(path.join(dataDir, 'runs'))).toBe(false);
  });

  it('that pauses exits 2 and status shows the run as paused with the reason', async () => {
    const { stages } = fakeStages({ gate: [{ outcome: 'red', reason: 'Which table?\nWhich user?' }] });
    const code = await main(['submit', 'do it'], deps({ stages: () => stages }));
    expect(code).toBe(2);
    const id = runIdOf();
    expect(lines).toContain('  Which table?');
    expect(lines).toContain('  Which user?');
    lines = [];
    const listed = await main(['status'], deps());
    expect(listed).toBe(0);
    expect(lines).toEqual([`${id} running gate red: Which table? Which user? [paused]`]);
  });

  it('prints a stage that throws as again and never the secret', async () => {
    const { stages } = fakeStages({ gate: [new Error(`boom ${FORGE_TOKEN}`), done] });
    const env = { FORGE_TOKEN };
    const code = await main(['submit', 'do it'], deps({ stages: () => stages, env }));
    expect(code).toBe(0);
    const text = lines.join('\n');
    expect(text).not.toContain(FORGE_TOKEN);
    expect(text).toContain('gate again: boom [redacted]');
  });

  it('prints an error without a stack and without the secret', async () => {
    const failing = () => {
      throw new Error(`cannot ${CLAUDE_TOKEN}`);
    };
    const code = await main(['submit', 'do it'], deps({ stages: failing, env: { ANTHROPIC_API_KEY: CLAUDE_TOKEN } }));
    expect(code).toBe(1);
    expect(lines).toEqual(['error: cannot [redacted]']);
  });

  it('refuses a data dir with whitespace, a colon or a comma', async () => {
    const { stages } = fakeStages();
    for (const bad of ['/tmp/a b', '/tmp/a:b', '/tmp/a,b']) {
      lines = [];
      const code = await main(['submit', 'x'], deps({ stages: () => stages, dataDir: bad }));
      expect(code).toBe(1);
      expect(lines[0]).toContain('DATA_DIR');
    }
  });

  it('without injected stages needs the environment and says which names are missing', async () => {
    const code = await main(['submit', 'x'], deps({ env: {} }));
    expect(code).toBe(1);
    expect(lines).toEqual(['error: Invalid environment: FORGE_URL, FORGE_TOKEN, FORGE_REPO']);
  });
});

describe('resume', () => {
  it('in a new main call, as a new process would, continues at the escaped stage and ends done', async () => {
    const first = fakeStages({ gate: [{ outcome: 'red', reason: 'which table?' }] });
    await main(['submit', 'do it'], deps({ stages: () => first.stages }));
    const id = runIdOf();
    lines = [];
    const second = fakeStages();
    const code = await main(['resume', id, 'the', 'goals', 'table'], deps({ stages: () => second.stages }));
    expect(code).toBe(0);
    expect(second.calls).toEqual({ gate: 1, build: 1, verify: 1, deploy: 1 });
    expect(second.seen[0]?.input.notes).toEqual(['the goals table']);
    expect(lines[lines.length - 1]).toBe(`done ${id}`);
  });

  it('pauses again with exit 2 when the stage is still red', async () => {
    const first = fakeStages({ gate: [{ outcome: 'red', reason: 'which table?' }] });
    await main(['submit', 'do it'], deps({ stages: () => first.stages }));
    const id = runIdOf();
    const code = await main(['resume', id, 'unsure'], deps({ stages: () => first.stages }));
    expect(code).toBe(2);
  });

  it('of a run that is not paused exits 1', async () => {
    const { stages, calls } = fakeStages();
    await main(['submit', 'do it'], deps({ stages: () => stages }));
    const id = runIdOf();
    lines = [];
    const code = await main(['resume', id, 'more'], deps({ stages: () => stages }));
    expect(code).toBe(1);
    expect(lines).toEqual([`error: run ${id} is not paused`]);
    expect(calls.gate).toBe(1);
  });

  it('of an unknown run exits 1 and creates nothing', async () => {
    const { stages } = fakeStages();
    const code = await main(['resume', 'zzzzzz', 'x'], deps({ stages: () => stages }));
    expect(code).toBe(1);
    expect(lines).toEqual(['error: no such run: zzzzzz']);
    expect(existsSync(path.join(dataDir, 'runs'))).toBe(false);
  });
});

describe('run ids', () => {
  it.each(['../x', 'a/b', '..', 'ABCDEF', 'abc', 'abcdefghijklm', 'abc def'])('%s is refused before the filesystem is touched', async (id) => {
    const { stages } = fakeStages();
    const statusCode = await main(['status', id], deps({ stages: () => stages }));
    const resumeCode = await main(['resume', id], deps({ stages: () => stages }));
    expect(statusCode).toBe(1);
    expect(resumeCode).toBe(1);
    expect(lines.filter((line) => line.startsWith('error: invalid run id'))).toHaveLength(2);
    expect(existsSync(path.join(dataDir, 'runs'))).toBe(false);
  });

  it('status of an unknown valid id fails cleanly', async () => {
    const code = await main(['status', 'zzzzzz'], deps());
    expect(code).toBe(1);
    expect(lines).toEqual(['error: no such run: zzzzzz']);
  });
});

describe('status', () => {
  it('two runs have separate folders and both appear', async () => {
    const { stages } = fakeStages();
    await main(['submit', 'one'], deps({ stages: () => stages }));
    const first = runIdOf();
    lines = [];
    await main(['submit', 'two'], deps({ stages: () => stages }));
    const second = runIdOf();
    expect(second).not.toBe(first);
    const folders = readdirSync(path.join(dataDir, 'runs')).sort();
    expect(folders).toEqual([first, second].sort());
    expect(existsSync(path.join(dataDir, 'runs', first, 'checkpoints.sqlite'))).toBe(true);
    expect(existsSync(path.join(dataDir, 'runs', second, 'checkpoints.sqlite'))).toBe(true);
    lines = [];
    await main(['status'], deps());
    const ids = lines.map((line) => line.split(' ')[0]);
    expect(ids.sort()).toEqual([first, second].sort());
    expect(lines[0]).toContain('done deploy done: ok');
  });

  it('with an id shows the stage, outcome, reason, rounds, pull and requirement and changes nothing', async () => {
    const found = {
      source: 'ci' as const,
      rule: 'ci-failed',
      file: null,
      line: null,
      what: 'lint',
      why: 'x',
    };
    const { stages } = fakeStages({
      gate: [{ outcome: 'done', reason: 'ready', requirement }],
      verify: [{ outcome: 'back', reason: '1 finding(s)', change: { branch: 'b', sha: 's', pull: 7 }, findings: [found] }],
    });
    await main(['submit', 'do it'], deps({ stages: () => stages }));
    const id = runIdOf();
    lines = [];
    const before = readdirSync(path.join(dataDir, 'runs', id)).sort();
    const code = await main(['status', id], deps());
    expect(code).toBe(0);
    expect(lines[0]).toMatch(new RegExp(`^${id} running verify escape: no progress`));
    expect(lines).toContain('pull: 7');
    expect(lines).toContain('requirement: Add a goal');
    expect(lines).toContain('finding: ci/ci-failed lint');
    expect(lines.some((line) => line.startsWith('rounds: '))).toBe(true);
    expect(readdirSync(path.join(dataDir, 'runs', id)).sort()).toEqual(before);
  });

  it('with no runs prints nothing and exits 0', async () => {
    const code = await main(['status'], deps());
    expect(code).toBe(0);
    expect(lines).toEqual([]);
  });
});

describe('usage', () => {
  it.each([[[]], [['bogus']], [['status', 'abcdef', 'extra']]])('%j exits 1 with usage', async (argv) => {
    const code = await main(argv, deps());
    expect(code).toBe(1);
    expect(lines.some((line) => line.startsWith('usage:'))).toBe(true);
  });
});

const env: Env = {
  forgeUrl: 'https://forge.example.invalid',
  forgeToken: FORGE_TOKEN,
  forgeRepo: 'owner/name',
  claudeAuth: { name: 'ANTHROPIC_API_KEY', value: CLAUDE_TOKEN },
  dataDir: '/data',
  agentImage: 'factory-graph-agent',
};

function fakeParts() {
  const sha = 'b'.repeat(40);
  const forge: Forge = {
    openPull: vi.fn(async () => 7),
    setPullBody: vi.fn(async () => undefined),
    ciState: vi.fn(async () => ({ state: 'success' as const, failed: [] })),
    mergeable: vi.fn(async () => true),
    merge: vi.fn(async () => ({ merged: true, reason: '' })),
    headSha: vi.fn(async () => sha),
  };
  const { workspace } = fakeWorkspace({ changedFiles: vi.fn(async () => ['src/a.ts']) });
  const review = fakeAgent({ ok: true, value: { reviewed: true, summary: 's', findings: [] } });
  const parts = {
    makeForge: vi.fn(() => forge),
    openWorkspace: vi.fn(() => workspace),
    makeRunAgent: vi.fn(() => review.agent),
    runChecks: vi.fn(async () => ({ green: true, findings: [] })),
    runContainer: vi.fn(),
    runShell: vi.fn(),
    health: vi.fn(),
  };
  const fake = { parts: parts as unknown as Parts, mocks: parts, forge, workspace };
  return fake;
}

describe('wireStages', () => {
  it('gives the forge token only to the forge and the workspace remote', async () => {
    const { parts, mocks } = fakeParts();
    wireStages(env, 'abcdefabcdef', { dataDir: '/data', parts });
    expect(mocks.makeForge).toHaveBeenCalledWith({ forgeUrl: env.forgeUrl, forgeToken: FORGE_TOKEN, forgeRepo: env.forgeRepo });
    const [runDir, remote, secrets] = mocks.openWorkspace.mock.calls[0] as unknown as [string, { url: string; token: string }, string[]];
    expect(runDir).toBe('/data/runs/abcdefabcdef');
    expect(remote.token).toBe(FORGE_TOKEN);
    expect(remote.url).toBe('https://forge.example.invalid/owner/name.git');
    expect(remote.url).not.toContain(FORGE_TOKEN);
    expect(secrets).toEqual([FORGE_TOKEN, CLAUDE_TOKEN]);
  });

  it('gives the agent runner only the Claude credential and a prompts folder outside the work tree', () => {
    const { parts, mocks } = fakeParts();
    wireStages(env, 'abcdefabcdef', { dataDir: '/data', parts });
    const agentCalls = mocks.makeRunAgent.mock.calls as unknown as Record<string, unknown>[][];
    const given = agentCalls[0]?.[0] as Record<string, unknown>;
    expect(given.auth).toEqual(env.claudeAuth);
    expect(JSON.stringify(given)).not.toContain(FORGE_TOKEN);
    expect(given.promptsDir).toBe('/data/runs/abcdefabcdef/prompts');
    expect(given.runId).toBe('abcdefabcdef');
  });

  it('runs the checks with no credential at all', async () => {
    const { parts, mocks } = fakeParts();
    const stages = wireStages(env, 'abcdefabcdef', { dataDir: '/data', parts });
    await stages.build(runState({ requirement }));
    const calls = mocks.runChecks.mock.calls as unknown as unknown[][];
    expect(calls).toHaveLength(1);
    const text = JSON.stringify(calls[0]);
    expect(text).not.toContain(FORGE_TOKEN);
    expect(text).not.toContain(CLAUDE_TOKEN);
    expect(Object.keys(calls[0]?.[1] as object).sort()).toEqual(['config', 'image', 'run', 'runId']);
  });

  it('binds verify to the workspace changed files and deploy to the forge head sha', async () => {
    const { parts, workspace, forge } = fakeParts();
    const stages = wireStages(env, 'abcdefabcdef', { dataDir: '/data', parts });
    const change = { branch: 'factory/abcdefabcdef-1', sha: 'a'.repeat(40), pull: null };
    const verified = await stages.verify(runState({ requirement, change }));
    expect(verified.outcome).toBe('done');
    expect(workspace.changedFiles).toHaveBeenCalled();
    const deployed = await stages.deploy(runState({ requirement, change: { ...change, pull: 7 } }));
    expect(forge.headSha).toHaveBeenCalledWith(7);
    expect(deployed.reason).toBe('pull request head moved');
  });
});
