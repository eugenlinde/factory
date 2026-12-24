import { describe, expect, it } from 'vitest';
import { advance, fingerprint, next, resumed } from '../src/route.js';
import type { Finding, Run } from '../src/state.js';

const finding = (rule: string, what = 'broken'): Finding => ({
  source: 'checks',
  rule,
  file: 'a.ts',
  line: 1,
  what,
  why: 'because',
});

const run = (over: Partial<Run> = {}): Run => ({
  runId: 'r1',
  input: { source: 'owner', text: 'do it', notes: [] },
  requirement: null,
  change: null,
  merges: 0,
  findings: [],
  seen: [],
  rounds: { builds: 1, tries: 0 },
  last: null,
  guidance: [],
  status: 'running',
  undeployed: false,
  ...over,
});

const apply = (state: Run, update: Partial<Run>): Run => ({ ...state, ...update });

describe('routing', () => {
  it('done moves gate to build and starts build pass 1', () => {
    const state = run({ rounds: { builds: 0, tries: 2 } });
    const update = advance(state, 'gate', { outcome: 'done', reason: 'ok' });
    const after = apply(state, update);
    expect(after.rounds).toEqual({ builds: 1, tries: 0 });
    expect(next(after)).toBe('build');
  });

  it('done from deploy ends the run', () => {
    const state = run();
    const after = apply(state, advance(state, 'deploy', { outcome: 'done', reason: 'ok' }));
    expect(after.status).toBe('done');
    expect(next(after)).toBe('end');
  });

  it('done carries the requirement, change and findings from the result', () => {
    const requirement = { summary: 's', criteria: ['c'], assumed: [] };
    const change = { branch: 'b', sha: 'abc', pull: 4 };
    const findings = [finding('x')];
    const update = advance(run(), 'build', { outcome: 'done', reason: 'ok', requirement, change, findings });
    expect(update).toMatchObject({ requirement, change, findings });
    expect(update.last).toEqual({ stage: 'build', outcome: 'done', reason: 'ok' });
  });

  it('an again from build replaces only its own findings and keeps those that sent the run back', () => {
    const review = { ...finding('r'), source: 'review' as const };
    const ci = { ...finding('c'), source: 'ci' as const };
    const deployed = { ...finding('d'), source: 'deploy' as const };
    const merge = { ...finding('m'), source: 'merge' as const };
    const oldChecks = finding('old');
    const refused = { ...finding('refused'), source: 'diff' as const };
    const state = run({ findings: [review, ci, deployed, merge, oldChecks, refused] });
    const newChecks = finding('new');
    const update = advance(state, 'build', { outcome: 'again', reason: 'checks failed', findings: [newChecks] });
    expect(update.findings).toEqual([review, ci, deployed, merge, newChecks]);
  });

  it('an again from build without findings keeps the findings', () => {
    const review = { ...finding('r'), source: 'review' as const };
    const state = run({ findings: [review] });
    const update = advance(state, 'build', { outcome: 'again', reason: 'agent timed out' });
    expect(update.findings).toBeUndefined();
  });

  it('a build done clears all findings', () => {
    const review = { ...finding('r'), source: 'review' as const };
    const state = run({ findings: [review] });
    const update = advance(state, 'build', { outcome: 'done', reason: 'pushed', findings: [] });
    expect(update.findings).toEqual([]);
  });

  it('again repeats the stage and counts tries', () => {
    const state = run();
    const after = apply(state, advance(state, 'build', { outcome: 'again', reason: 'flaky' }));
    expect(after.rounds.tries).toBe(1);
    expect(next(after)).toBe('build');
  });

  it('the third again escapes', () => {
    const state = run({ rounds: { builds: 1, tries: 2 } });
    const after = apply(state, advance(state, 'verify', { outcome: 'again', reason: 'flaky' }));
    expect(after.last).toEqual({ stage: 'verify', outcome: 'escape', reason: 'verify: flaky (3 tries)' });
    expect(next(after)).toBe('escape');
  });

  it('back from verify goes to build and counts a pass', () => {
    const state = run({ rounds: { builds: 1, tries: 2 } });
    const findings = [finding('x')];
    const after = apply(state, advance(state, 'verify', { outcome: 'back', reason: 'red', findings }));
    expect(after.rounds).toEqual({ builds: 2, tries: 0 });
    expect(after.seen).toEqual([fingerprint(findings)]);
    expect(next(after)).toBe('build');
  });

  it('back at pass 3 escapes with the limit reason', () => {
    const state = run({ rounds: { builds: 3, tries: 0 } });
    const after = apply(state, advance(state, 'verify', { outcome: 'back', reason: 'red', findings: [finding('x')] }));
    expect(after.last?.outcome).toBe('escape');
    expect(after.last?.reason).toBe('limit: 3 build passes');
    expect(next(after)).toBe('escape');
  });

  it('back with findings seen before escapes with no progress', () => {
    const findings = [finding('x')];
    const state = run({ rounds: { builds: 2, tries: 0 }, seen: [fingerprint(findings)] });
    const after = apply(state, advance(state, 'verify', { outcome: 'back', reason: 'red', findings }));
    expect(after.last?.outcome).toBe('escape');
    expect(after.last?.reason).toBe('no progress: the same findings again');
    expect(next(after)).toBe('escape');
  });

  it('back after a merge clears the change and counts the merge', () => {
    const change = { branch: 'b', sha: 'abc', pull: 4 };
    const state = run({ change });
    const after = apply(state, advance(state, 'deploy', { outcome: 'back', reason: 'down', findings: [finding('d')], merged: true }));
    expect(after.change).toBeNull();
    expect(after.merges).toBe(1);
    expect(next(after)).toBe('build');
  });

  it('back at pass 3 with findings seen before escapes with the limit reason', () => {
    const findings = [finding('x')];
    const state = run({ rounds: { builds: 3, tries: 0 }, seen: [fingerprint(findings)] });
    const after = apply(state, advance(state, 'verify', { outcome: 'back', reason: 'red', findings }));
    expect(after.last?.reason).toBe('limit: 3 build passes');
  });

  it('a merged back that escapes still clears the change and counts the merge', () => {
    const change = { branch: 'b', sha: 'abc', pull: 4 };
    const state = run({ change, rounds: { builds: 3, tries: 0 } });
    const after = apply(state, advance(state, 'deploy', { outcome: 'back', reason: 'down', findings: [finding('d')], merged: true }));
    expect(after.last?.outcome).toBe('escape');
    expect(after.change).toBeNull();
    expect(after.merges).toBe(1);
  });

  it('a merged back marks main as undeployed and clears the change', () => {
    const change = { branch: 'b', sha: 'abc', pull: 4 };
    const state = run({ change });
    const after = apply(state, advance(state, 'deploy', { outcome: 'back', reason: 'down', change, findings: [finding('d')], merged: true }));
    expect(after.undeployed).toBe(true);
    expect(after.change).toBeNull();
  });

  it('a merged again marks main as undeployed, clears the change and repeats deploy', () => {
    const change = { branch: 'b', sha: 'abc', pull: 4 };
    const state = run({ change });
    const after = apply(state, advance(state, 'deploy', { outcome: 'again', reason: 'checkout', change, merged: true }));
    expect(after.undeployed).toBe(true);
    expect(after.change).toBeNull();
    expect(after.merges).toBe(1);
    expect(next(after)).toBe('deploy');
  });

  it('a build with no change goes straight to deploy while merged work is undeployed', () => {
    const state = run({ change: null, undeployed: true });
    const result = { outcome: 'done' as const, reason: 'no change', change: null, findings: [] };
    const after = apply(state, advance(state, 'build', result));
    expect(next(after)).toBe('deploy');
  });

  it('a merged result without a change does not count another merge', () => {
    const state = run({ change: null, undeployed: true, merges: 1 });
    const after = apply(state, advance(state, 'deploy', { outcome: 'back', reason: 'down', change: null, findings: [finding('d')], merged: true }));
    expect(after.merges).toBe(1);
    expect(after.undeployed).toBe(true);
  });

  it('a deploy done clears undeployed', () => {
    const state = run({ undeployed: true });
    const after = apply(state, advance(state, 'deploy', { outcome: 'done', reason: 'deployed', change: null }));
    expect(after.undeployed).toBe(false);
    expect(after.status).toBe('done');
  });

  it('red from the gate goes to escape', () => {
    const state = run();
    const after = apply(state, advance(state, 'gate', { outcome: 'red', reason: 'unclear' }));
    expect(next(after)).toBe('escape');
  });

  it('escape goes to escape', () => {
    const state = run();
    const after = apply(state, advance(state, 'build', { outcome: 'escape', reason: 'stuck' }));
    expect(next(after)).toBe('escape');
  });

  it('a new run starts at the gate', () => {
    expect(next(run())).toBe('gate');
  });

  it('fingerprint ignores the order of findings', () => {
    const a = finding('a');
    const b = finding('b', 'other');
    expect(fingerprint([a, b])).toBe(fingerprint([b, a]));
    expect(fingerprint([a])).not.toBe(fingerprint([b]));
    expect(fingerprint([a])).toMatch(/^[0-9a-f]{64}$/);
  });

  it('resumed resets rounds and files the text by stage', () => {
    const atGate = run({ last: { stage: 'gate', outcome: 'red', reason: 'r' }, seen: ['x'], rounds: { builds: 3, tries: 2 } });
    const gateUpdate = resumed(atGate, 'more detail');
    expect(gateUpdate.rounds).toEqual({ builds: 1, tries: 0 });
    expect(gateUpdate.seen).toEqual([]);
    expect(gateUpdate.input?.notes).toEqual(['more detail']);
    expect(gateUpdate.guidance).toBeUndefined();

    const atBuild = run({ last: { stage: 'build', outcome: 'escape', reason: 'r' }, seen: ['x'] });
    const buildUpdate = resumed(atBuild, 'try this');
    expect(buildUpdate.guidance).toEqual(['try this']);
    expect(buildUpdate.input).toBeUndefined();
    expect(buildUpdate.rounds).toEqual({ builds: 1, tries: 0 });
  });
});
