import { Command, MemorySaver } from '@langchain/langgraph';
import { describe, expect, it, vi } from 'vitest';
import type { Forge } from '../src/forge.js';
import { buildGraph } from '../src/graph.js';
import type { Pause, Stages } from '../src/graph.js';
import { MAX_BUILD_PASSES, RECURSION_LIMIT } from '../src/limits.js';
import type { RunShell, ShellResult } from '../src/shell.js';
import { deploy } from '../src/stages/deploy.js';
import type { Finding, Run, Stage, StageResult } from '../src/state.js';
import { fakeWorkspace } from './stages/fakes.js';

const finding = (what: string): Finding => ({
  source: 'checks',
  rule: 'r',
  file: 'a.ts',
  line: 1,
  what,
  why: 'because',
});

const done: StageResult = { outcome: 'done', reason: 'ok' };
const back = (what: string): StageResult => ({
  outcome: 'back',
  reason: 'findings',
  findings: [finding(what)],
});

type Script = Partial<Record<Stage, Array<StageResult | Error>>>;

function fakes(script: Script) {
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
  const stages: Stages = {
    gate: step('gate'),
    build: step('build'),
    verify: step('verify'),
    deploy: step('deploy'),
  };
  const fake = { stages, calls, seen };
  return fake;
}

const start = (threadId: string) => ({
  config: { configurable: { thread_id: threadId }, recursionLimit: RECURSION_LIMIT },
  input: { runId: threadId, input: { source: 'owner' as const, text: 'do it', notes: [] } },
});

const pauseOf = (result: unknown): Pause | undefined => {
  const interrupts = (result as { __interrupt__?: Array<{ value: Pause }> }).__interrupt__;
  const pause = interrupts?.[0]?.value;
  return pause;
};

const compiled = (stages: Stages) => buildGraph(stages).compile({ checkpointer: new MemorySaver() });

describe('graph', () => {
  it('a green run visits gate, build, verify, deploy once and ends done', async () => {
    const { stages, calls } = fakes({});
    const { config, input } = start('green');
    const result = await compiled(stages).invoke(input, config);
    expect(calls).toEqual({ gate: 1, build: 1, verify: 1, deploy: 1 });
    expect(result.status).toBe('done');
  });

  it('verify sending back twice then passing ends done with 3 build passes', async () => {
    const { stages, calls } = fakes({ verify: [back('one'), back('two'), done] });
    const { config, input } = start('twice');
    const result = await compiled(stages).invoke(input, config);
    expect(calls.build).toBe(3);
    expect(result.status).toBe('done');
    expect(result.rounds.builds).toBe(3);
  });

  it('verify sending back three times pauses with the limit reason', async () => {
    const { stages, calls } = fakes({ verify: [back('one'), back('two'), back('three')] });
    const { config, input } = start('limit');
    const result = await compiled(stages).invoke(input, config);
    expect(calls.build).toBe(MAX_BUILD_PASSES);
    expect(pauseOf(result)).toEqual({
      stage: 'verify',
      outcome: 'escape',
      reason: `limit: ${MAX_BUILD_PASSES} build passes`,
    });
  });

  it('a stage that throws three times pauses, and nothing is thrown out of invoke', async () => {
    const { stages, calls } = fakes({ build: [new Error('boom')] });
    const { config, input } = start('throws');
    const result = await compiled(stages).invoke(input, config);
    expect(calls.build).toBe(3);
    expect(pauseOf(result)).toEqual({
      stage: 'build',
      outcome: 'escape',
      reason: 'build: boom (3 tries)',
    });
  });

  it('a red gate pauses; resuming with text runs the gate again with the text in input.notes', async () => {
    const { stages, calls, seen } = fakes({ gate: [{ outcome: 'red', reason: 'unclear' }, done] });
    const { config, input } = start('red');
    const graph = compiled(stages);
    const paused = await graph.invoke(input, config);
    expect(pauseOf(paused)).toEqual({ stage: 'gate', outcome: 'red', reason: 'unclear' });
    const result = await graph.invoke(new Command({ resume: 'be specific' }), config);
    expect(calls.gate).toBe(2);
    expect(seen[1]?.input.notes).toEqual(['be specific']);
    expect(result.status).toBe('done');
  });

  it('resuming an escaped verify continues at verify with guidance set and rounds reset', async () => {
    const { stages, calls, seen } = fakes({
      verify: [{ outcome: 'escape', reason: 'stuck' }, done],
    });
    const { config, input } = start('escaped');
    const graph = compiled(stages);
    const paused = await graph.invoke(input, config);
    expect(pauseOf(paused)).toEqual({ stage: 'verify', outcome: 'escape', reason: 'stuck' });
    const result = await graph.invoke(new Command({ resume: 'try this' }), config);
    const resumedVerify = seen.filter((s) => s.guidance.length > 0)[0];
    expect(calls.verify).toBe(2);
    expect(calls.build).toBe(1);
    expect(resumedVerify?.guidance).toEqual(['try this']);
    expect(resumedVerify?.rounds).toEqual({ builds: 1, tries: 0 });
    expect(result.status).toBe('done');
  });

  it('deploy sending back after a merge runs build again with change null', async () => {
    const change = { branch: 'b', sha: 's', pull: 1 };
    const { stages, calls, seen } = fakes({
      build: [{ outcome: 'done', reason: 'ok', change }],
      deploy: [{ ...back('rolled back'), merged: true }, done],
    });
    const { config, input } = start('merged');
    const result = await compiled(stages).invoke(input, config);
    const secondBuild = seen.filter((s) => s.merges === 1)[0];
    expect(calls.build).toBe(2);
    expect(secondBuild?.change).toBeNull();
    expect(result.merges).toBe(1);
    expect(result.status).toBe('done');
  });

  it('a merged deploy that keeps failing escapes, and resume deploys the merged main without a second merge', async () => {
    const sha = 'c'.repeat(40);
    const change = { branch: 'b', sha, pull: 1 };
    const { stages, calls } = fakes({ build: [{ outcome: 'done', reason: 'ok', change }] });
    const forge: Forge = {
      openPull: vi.fn(async () => 1),
      setPullBody: vi.fn(async () => undefined),
      ciState: vi.fn(async () => ({ state: 'success' as const, failed: [] })),
      mergeable: vi.fn(async () => true),
      merge: vi.fn(async () => ({ merged: true, reason: '' })),
      pull: vi.fn(async () => ({ merged: false, headSha: sha })),
    };
    const failing: ShellResult = { exitCode: 1, output: 'down', timedOut: false };
    const replies: ShellResult[] = [failing, failing, failing];
    const shell: RunShell = vi.fn(async () => replies.shift() ?? { exitCode: 0, output: 'up', timedOut: false });
    const { workspace } = fakeWorkspace();
    const deps = { forge, workspace, shell, health: async () => true, sleep: async () => undefined, now: () => 0 };
    const deployed = { ...stages, deploy: (state: Run) => deploy(state, deps) };
    const { config, input } = start('undeployed');
    const graph = compiled(deployed);
    const paused = await graph.invoke(input, config);
    expect(pauseOf(paused)?.stage).toBe('deploy');
    expect(paused.undeployed).toBe(true);
    expect(paused.change).toBeNull();
    const merges = vi.mocked(forge.merge).mock.calls.length;
    replies.length = 0;
    const result = await graph.invoke(new Command({ resume: 'the host is back' }), config);
    expect(result.status).toBe('done');
    expect(result.undeployed).toBe(false);
    const mergesAfter = vi.mocked(forge.merge).mock.calls.length;
    expect(mergesAfter).toBe(merges);
    expect(calls.build).toBe(merges);
  });
});
