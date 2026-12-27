import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { main } from '../src/cli.js';
import type { CliDeps } from '../src/cli.js';
import { guarded, wireStages } from '../src/wire.js';
import type { Parts } from '../src/wire.js';
import type { Env } from '../src/config.js';
import type { Forge } from '../src/forge.js';
import type { Stages } from '../src/graph.js';
import { buildGraph } from '../src/graph.js';
import { acquireLock, isRunId, newRunId, openCheckpointer, removeStaleLock } from '../src/runs.js';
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
  const id = line?.slice(4) ?? '';
  return id;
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

  it('strips escape sequences and control characters from every printed line', async () => {
    const { stages } = fakeStages({ gate: [{ outcome: 'red', reason: 'which \u001b[31mtable\u001b[0m?\r\u0007\u009b\u0085' }] });
    await main(['submit', 'do it'], deps({ stages: () => stages }));
    const text = lines.join('\n');
    expect(text).not.toMatch(/[\u0000-\u0008\u000b-\u001f\u007f-\u009f]/);
    expect(lines).toContain('  which table?');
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

  it('of a run whose process died mid-stage continues it to done', async () => {
    const id = newRunId();
    const first = fakeStages();
    const saver = await openCheckpointer(dataDir, id);
    const graph = buildGraph(first.stages).compile({ checkpointer: saver });
    const input = { runId: id, input: { source: 'owner' as const, text: 'do it', notes: [] as string[] } };
    await expect(graph.invoke(input, { configurable: { thread_id: id }, recursionLimit: 2 })).rejects.toThrow();
    saver.db.close();
    expect(first.calls.verify).toBe(0);
    const second = fakeStages();
    const code = await main(['resume', id, 'some', 'advice'], deps({ stages: () => second.stages }));
    expect(code).toBe(0);
    expect(lines).toContain('continuing an interrupted run');
    expect(lines).toContain('guidance ignored: the run was not paused');
    expect(second.calls.gate).toBe(0);
    expect(second.calls.deploy).toBe(1);
    expect(lines[lines.length - 1]).toBe(`done ${id}`);
  });

  it('of an unknown run exits 1 and creates nothing', async () => {
    const { stages } = fakeStages();
    const code = await main(['resume', 'zzzzzzzzzzzz', 'x'], deps({ stages: () => stages }));
    expect(code).toBe(1);
    expect(lines).toEqual(['error: no such run: zzzzzzzzzzzz']);
    expect(existsSync(path.join(dataDir, 'runs'))).toBe(false);
  });
});

describe('secrets in stage output', () => {
  const checkpointBytes = (id: string): string => {
    const bytes = readFileSync(path.join(dataDir, 'runs', id, 'checkpoints.sqlite'));
    const text = bytes.toString('latin1');
    return text;
  };

  it('a thrown error with the token is stored and shown redacted, also by status without secrets', async () => {
    const boom = new Error(`failed with ${FORGE_TOKEN}`);
    const { stages } = fakeStages({ gate: [boom] });
    const code = await main(['submit', 'do it'], deps({ stages: () => stages, env: { FORGE_TOKEN } }));
    expect(code).toBe(2);
    const id = runIdOf();
    lines = [];
    await main(['status', id], deps({ env: {} }));
    await main(['status'], deps({ env: {} }));
    const shown = lines.join('\n');
    expect(shown).not.toContain(FORGE_TOKEN);
    expect(shown).toContain('[redacted]');
    expect(checkpointBytes(id)).not.toContain(FORGE_TOKEN);
  });

  it('a returned finding and reason with the token are stored redacted', async () => {
    const leaky = {
      source: 'checks' as const,
      rule: 'check-failed',
      file: null,
      line: null,
      what: `unit ${CLAUDE_TOKEN}`,
      why: `output ${FORGE_TOKEN}`,
    };
    const { stages } = fakeStages({ gate: [{ outcome: 'done', reason: `ok ${FORGE_TOKEN}`, requirement }], build: [{ outcome: 'back', reason: `r ${CLAUDE_TOKEN}`, findings: [leaky] }] });
    const env = { FORGE_TOKEN, ANTHROPIC_API_KEY: CLAUDE_TOKEN };
    await main(['submit', 'do it'], deps({ stages: () => stages, env }));
    const id = runIdOf();
    lines = [];
    await main(['status', id], deps({ env: {} }));
    const shown = lines.join('\n');
    const stored = checkpointBytes(id);
    for (const secret of [FORGE_TOKEN, CLAUDE_TOKEN]) {
      expect(shown).not.toContain(secret);
      expect(stored).not.toContain(secret);
    }
    expect(shown).toContain('finding: checks/check-failed unit [redacted]');
  });

  it('a requirement from a stage is stored redacted', async () => {
    const leaky = { summary: `s ${FORGE_TOKEN}`, criteria: [`c ${CLAUDE_TOKEN}`], assumed: [`a ${FORGE_TOKEN}`] };
    const { stages } = fakeStages({ gate: [{ outcome: 'done', reason: 'ready', requirement: leaky }], build: [{ outcome: 'red', reason: 'stop' }] });
    const env = { FORGE_TOKEN, ANTHROPIC_API_KEY: CLAUDE_TOKEN };
    await main(['submit', 'do it'], deps({ stages: () => stages, env }));
    const id = runIdOf();
    const stored = checkpointBytes(id);
    expect(stored).not.toContain(FORGE_TOKEN);
    expect(stored).not.toContain(CLAUDE_TOKEN);
  });

  it('resume guidance is stored redacted', async () => {
    const first = fakeStages({ gate: [{ outcome: 'red', reason: 'which?' }] });
    const env = { FORGE_TOKEN };
    await main(['submit', 'do it'], deps({ stages: () => first.stages, env }));
    const id = runIdOf();
    const second = fakeStages();
    await main(['resume', id, `use ${FORGE_TOKEN}`], deps({ stages: () => second.stages, env }));
    expect(second.seen[0]?.input.notes).toEqual(['use [redacted]']);
    expect(checkpointBytes(id)).not.toContain(FORGE_TOKEN);
  });
});

describe('the run lock', () => {
  it('a second process on a locked run gets a clean error and exit 1', async () => {
    const first = fakeStages({ gate: [{ outcome: 'red', reason: 'which?' }] });
    await main(['submit', 'do it'], deps({ stages: () => first.stages }));
    const id = runIdOf();
    const lock = path.join(dataDir, 'runs', id, 'lock');
    writeFileSync(lock, '');
    lines = [];
    const second = fakeStages();
    const code = await main(['resume', id, 'x'], deps({ stages: () => second.stages }));
    expect(code).toBe(1);
    expect(lines).toEqual([`error: run ${id} is already running`]);
    expect(second.calls.gate).toBe(0);
    expect(existsSync(lock)).toBe(true);
  });

  it('is gone after a normal submit, a pause, a resume and a failed resume', async () => {
    const first = fakeStages({ gate: [{ outcome: 'red', reason: 'which?' }] });
    await main(['submit', 'do it'], deps({ stages: () => first.stages }));
    const id = runIdOf();
    const lock = path.join(dataDir, 'runs', id, 'lock');
    expect(existsSync(lock)).toBe(false);
    await main(['resume', id, 'a'], deps({ stages: () => fakeStages().stages }));
    expect(existsSync(lock)).toBe(false);
    await main(['resume', id, 'again'], deps({ stages: () => fakeStages().stages }));
    expect(existsSync(lock)).toBe(false);
  });

  it('a lock holding the pid of a dead process is taken over', async () => {
    const first = fakeStages({ gate: [{ outcome: 'red', reason: 'which?' }] });
    await main(['submit', 'do it'], deps({ stages: () => first.stages }));
    const id = runIdOf();
    const lock = path.join(dataDir, 'runs', id, 'lock');
    const dead = spawnSync('true').pid;
    writeFileSync(lock, `${dead}\n`);
    lines = [];
    const code = await main(['resume', id, 'x'], deps({ stages: () => fakeStages().stages }));
    expect(code).toBe(0);
    expect(existsSync(lock)).toBe(false);
  });

  it('a lock holding the pid of a live process refuses', async () => {
    const first = fakeStages({ gate: [{ outcome: 'red', reason: 'which?' }] });
    await main(['submit', 'do it'], deps({ stages: () => first.stages }));
    const id = runIdOf();
    const lock = path.join(dataDir, 'runs', id, 'lock');
    writeFileSync(lock, `${process.pid}\n`);
    lines = [];
    const code = await main(['resume', id, 'x'], deps({ stages: () => fakeStages().stages }));
    expect(code).toBe(1);
    expect(lines).toEqual([`error: run ${id} is already running`]);
  });

  it('a stale lock is removed only if it still holds the same dead pid right before the unlink', async () => {
    const id = newRunId();
    const lock = path.join(dataDir, 'runs', id, 'lock');
    const dead = spawnSync('true').pid;
    const release = await acquireLock(dataDir, id);
    writeFileSync(lock, `${dead}\n`);
    const raced = await removeStaleLock(lock, async () => {
      writeFileSync(lock, `${process.pid}\n`);
    });
    expect(raced).toBe(false);
    expect(readFileSync(lock, 'utf8')).toBe(`${process.pid}\n`);
    const attempt = acquireLock(dataDir, id);
    await expect(attempt).rejects.toThrow(`run ${id} is already running`);
    writeFileSync(lock, `${dead}\n`);
    const removed = await removeStaleLock(lock);
    expect(removed).toBe(true);
    expect(existsSync(lock)).toBe(false);
    await release();
  });

  it('the lock file holds the pid and a signal handler is set only while it is held', async () => {
    const id = newRunId();
    const before = process.listenerCount('SIGTERM');
    const release = await acquireLock(dataDir, id);
    const held = readFileSync(path.join(dataDir, 'runs', id, 'lock'), 'utf8').trim();
    expect(held).toBe(String(process.pid));
    expect(process.listenerCount('SIGTERM')).toBe(before + 1);
    expect(process.listenerCount('SIGINT')).toBeGreaterThan(0);
    await release();
    expect(process.listenerCount('SIGTERM')).toBe(before);
  });

  it('status takes no lock and works while a run is locked', async () => {
    const { stages } = fakeStages();
    await main(['submit', 'do it'], deps({ stages: () => stages }));
    const id = runIdOf();
    writeFileSync(path.join(dataDir, 'runs', id, 'lock'), '');
    lines = [];
    const code = await main(['status', id], deps());
    expect(code).toBe(0);
  });
});

describe('checkpoint durability', () => {
  it('a second, separately opened database sees the pause of the first and resumes it', async () => {
    const first = fakeStages({ gate: [{ outcome: 'red', reason: 'which table?' }] });
    const firstCode = await main(['submit', 'do it'], deps({ stages: () => first.stages }));
    expect(firstCode).toBe(2);
    const id = runIdOf();
    const reader = SqliteSaver.fromConnString(path.join(dataDir, 'runs', id, 'checkpoints.sqlite'));
    const tuple = await reader.getTuple({ configurable: { thread_id: id } });
    reader.db.close();
    expect(tuple?.checkpoint).toBeDefined();
    expect(tuple?.pendingWrites?.length).toBeGreaterThan(0);
    const second = fakeStages();
    const secondCode = await main(['resume', id, 'goals'], deps({ stages: () => second.stages }));
    expect(secondCode).toBe(0);
    expect(second.seen[0]?.input.notes).toEqual(['goals']);
  });
});

describe('run ids', () => {
  it.each(['../x', 'a/b', '..', 'ABCDEF', 'abc', 'abcdef', 'abcdefghijk', 'abcdefghijklm', 'abc def'])('%s is refused before the filesystem is touched', async (id) => {
    const { stages } = fakeStages();
    const statusCode = await main(['status', id], deps({ stages: () => stages }));
    const resumeCode = await main(['resume', id], deps({ stages: () => stages }));
    expect(statusCode).toBe(1);
    expect(resumeCode).toBe(1);
    expect(lines.filter((line) => line.startsWith('error: invalid run id'))).toHaveLength(2);
    expect(existsSync(path.join(dataDir, 'runs'))).toBe(false);
  });

  it('status of an unknown valid id fails cleanly', async () => {
    const code = await main(['status', 'zzzzzzzzzzzz'], deps());
    expect(code).toBe(1);
    expect(lines).toEqual(['error: no such run: zzzzzzzzzzzz']);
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
    const expected = [first, second].sort();
    expect(folders).toEqual(expected);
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
    const after = readdirSync(path.join(dataDir, 'runs', id)).sort();
    expect(after).toEqual(before);
  });

  it('with an id says undeployed when merged work waits for a deploy', async () => {
    const change = { branch: 'b', sha: 's', pull: 7 };
    const failed = { source: 'deploy' as const, rule: 'deploy-failed', file: null, line: null, what: 'deploy command failed', why: 'x' };
    const { stages } = fakeStages({
      build: [{ outcome: 'done', reason: 'ok', change }],
      deploy: [{ outcome: 'back', reason: 'deploy command failed', change, findings: [failed], merged: true }],
    });
    await main(['submit', 'do it'], deps({ stages: () => stages }));
    const id = runIdOf();
    lines = [];
    await main(['status', id], deps());
    expect(lines).toContain('undeployed');
    const { stages: clean } = fakeStages();
    await main(['submit', 'other'], deps({ stages: () => clean }));
    const other = runIdOf();
    lines = [];
    await main(['status', other], deps());
    expect(lines).not.toContain('undeployed');
  });

  it('with no runs prints nothing and exits 0', async () => {
    const code = await main(['status'], deps());
    expect(code).toBe(0);
    expect(lines).toEqual([]);
  });
});

describe('usage', () => {
  it.each([[[]], [['bogus']], [['status', 'abcdefabcdef', 'extra']]])('%j exits 1 with usage', async (argv) => {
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
    pull: vi.fn(async () => ({ merged: false, headSha: sha })),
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

describe('guarded', () => {
  it('keeps at most 100 findings of a stage result', async () => {
    const many = Array.from({ length: 150 }, (_, index) => ({
      source: 'review' as const,
      rule: 'no-test',
      file: null,
      line: null,
      what: `w${index}`,
      why: 'y',
    }));
    const { stages } = fakeStages({ verify: [{ outcome: 'back', reason: 'many', findings: many }] });
    const wrapped = guarded(stages, { secrets: [], say: () => undefined });
    const result = await wrapped.verify(runState());
    expect(result.findings).toHaveLength(100);
    expect(result.findings?.[99]?.what).toBe('w99');
  });
});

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
    expect(given.logsDir).toBe('/data/runs/abcdefabcdef/logs');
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
    const keys = Object.keys(calls[0]?.[1] as object).sort();
    expect(keys).toEqual(['config', 'image', 'run', 'runId']);
  });

  it('redacts the secrets from the pull title and body, the review summary and the commit message', async () => {
    const { parts, forge, workspace } = fakeParts();
    const stages = wireStages(env, 'abcdefabcdef', { dataDir: '/data', parts });
    const leaky = { summary: `Add ${FORGE_TOKEN}\nsecond line ${CLAUDE_TOKEN}`, criteria: [`c ${CLAUDE_TOKEN}`], assumed: [] };
    await stages.build(runState({ requirement: leaky }));
    const message = vi.mocked(workspace.commitAndPush).mock.calls[0]?.[0] ?? '';
    expect(message).toContain('[redacted]');
    const change = { branch: 'factory/abcdefabcdef-1', sha: 'a'.repeat(40), pull: null };
    await stages.verify(runState({ requirement: leaky, change }));
    const opened = vi.mocked(forge.openPull).mock.calls[0]?.[0];
    expect(opened?.title).toBe('Add [redacted]');
    const body = vi.mocked(forge.setPullBody).mock.calls[0]?.[1] ?? '';
    const sent = JSON.stringify([message, opened, body]);
    expect(sent).not.toContain(FORGE_TOKEN);
    expect(sent).not.toContain(CLAUDE_TOKEN);
  });

  it('binds verify to the workspace changed files and deploy to the forge pull state', async () => {
    const { parts, workspace, forge } = fakeParts();
    const stages = wireStages(env, 'abcdefabcdef', { dataDir: '/data', parts });
    const change = { branch: 'factory/abcdefabcdef-1', sha: 'a'.repeat(40), pull: null };
    const verified = await stages.verify(runState({ requirement, change }));
    expect(verified.outcome).toBe('done');
    expect(workspace.changedFiles).toHaveBeenCalled();
    const deployed = await stages.deploy(runState({ requirement, change: { ...change, pull: 7 } }));
    expect(forge.pull).toHaveBeenCalledWith(7);
    expect(deployed.reason).toBe('pull request head moved');
  });
});
