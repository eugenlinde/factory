import { describe, expect, it, vi } from 'vitest';
import type { ChecksResult } from '../../src/checks.js';
import { advance } from '../../src/route.js';
import { build } from '../../src/stages/build.js';
import { config, fakeAgent, fakeWorkspace, finding, run } from './fakes.js';

const requirement = { summary: 'Add a goal', criteria: ['goal is saved'], assumed: [] };
const ok = { ok: true as const, value: { summary: 'did it' } };
const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

function fakeChecks(result: ChecksResult = { green: true, findings: [] }) {
  const checks = vi.fn(async () => result);
  return checks;
}

describe('build', () => {
  it('a clean pass returns done with the pushed sha', async () => {
    const { agent, requests } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace();
    const checks = fakeChecks();
    const result = await build(run({ requirement }), { agent, workspace, checks });
    expect(result).toEqual({
      outcome: 'done',
      reason: 'pushed a1b2c3d',
      change: { branch: 'factory/abcdef123456-1', sha: SHA, pull: null },
      findings: [],
    });
    expect(calls).toEqual([
      'prepare factory/abcdef123456-1',
      'trustedConfig',
      'refusals',
      'isEmpty',
      'snapshot',
      'commitAndPush factory: Add a goal',
    ]);
    expect(checks).toHaveBeenCalledWith('/work/snapshot', config);
    expect(requests[0]?.tools).toEqual(['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash']);
    expect(requests[0]?.role).toBe('build');
    expect(requests[0]?.readOnly).toBe(false);
    expect(requests[0]?.workspaceDir).toBe('/work/repo');
  });

  it('keeps the pull number of the existing change', async () => {
    const { agent } = fakeAgent(ok);
    const { workspace } = fakeWorkspace();
    const change = { branch: 'factory/abcdef123456-1', sha: 'old', pull: 7 };
    const result = await build(run({ requirement, change }), { agent, workspace, checks: fakeChecks() });
    expect(result.change).toEqual({ branch: 'factory/abcdef123456-1', sha: SHA, pull: 7 });
  });

  it('an agent that is not ok is again and nothing is pushed', async () => {
    const { agent } = fakeAgent({ ok: false, reason: 'agent timed out' });
    const { workspace, calls } = fakeWorkspace();
    const result = await build(run({ requirement }), { agent, workspace, checks: fakeChecks() });
    expect(result).toEqual({ outcome: 'again', reason: 'agent timed out' });
    expect(calls.some((call) => call.startsWith('commitAndPush'))).toBe(false);
  });

  it('refusals return again and nothing is pushed', async () => {
    const refused = [finding({ source: 'diff', rule: 'diff-refused', what: 'protected path' })];
    const { agent } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace({ refusals: vi.fn(async () => refused) });
    const checks = fakeChecks();
    const result = await build(run({ requirement }), { agent, workspace, checks });
    expect(result.outcome).toBe('again');
    expect(result.findings).toEqual(refused);
    expect(checks).not.toHaveBeenCalled();
    expect(calls.some((call) => call.startsWith('commitAndPush'))).toBe(false);
  });

  it('an empty diff is again', async () => {
    const { agent } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace({ isEmpty: vi.fn(async () => true) });
    const checks = fakeChecks();
    const result = await build(run({ requirement }), { agent, workspace, checks });
    expect(result).toEqual({ outcome: 'again', reason: 'no change' });
    expect(checks).not.toHaveBeenCalled();
    expect(calls.some((call) => call.startsWith('commitAndPush'))).toBe(false);
  });

  it('no change while merged work is undeployed is done without a change', async () => {
    const { agent } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace({ isEmpty: vi.fn(async () => true) });
    const checks = fakeChecks();
    const state = run({ requirement, undeployed: true });
    const result = await build(state, { agent, workspace, checks });
    const pushed = calls.filter((call) => call.startsWith('commitAndPush'));
    expect(result).toEqual({ outcome: 'done', reason: 'no change; redeploying main', change: null, findings: [] });
    expect(pushed).toEqual([]);
  });

  it('red checks return again with the check findings and nothing is pushed', async () => {
    const failed = [finding({ what: 'unit', why: 'expected 1 got 2' })];
    const { agent } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace();
    const result = await build(run({ requirement }), { agent, workspace, checks: fakeChecks({ green: false, findings: failed }) });
    expect(result.outcome).toBe('again');
    expect(result.findings).toEqual(failed);
    expect(calls.some((call) => call.startsWith('commitAndPush'))).toBe(false);
  });

  it('a second pass does not prepare the workspace again', async () => {
    const { agent } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace();
    const change = { branch: 'factory/abcdef123456-1', sha: 'old', pull: null };
    await build(run({ requirement, change, findings: [finding()] }), { agent, workspace, checks: fakeChecks() });
    expect(calls.some((call) => call.startsWith('prepare'))).toBe(false);
  });

  it('the first try of a pass prepares the workspace', async () => {
    const { agent, requests } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace();
    await build(run({ requirement }), { agent, workspace, checks: fakeChecks() });
    expect(calls[0]).toBe('prepare factory/abcdef123456-1');
    expect(requests[0]?.prompt).toContain('current main branch');
  });

  it('a retry after red checks does not prepare the workspace and its prompt carries the check findings', async () => {
    const { agent, requests } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace();
    const failed = [finding({ what: 'unit', why: 'expected 1 got 2' })];
    const state = run({ requirement, rounds: { builds: 1, tries: 1 }, findings: failed });
    await build(state, { agent, workspace, checks: fakeChecks() });
    expect(calls.some((call) => call.startsWith('prepare'))).toBe(false);
    const prompt = requests[0]?.prompt ?? '';
    expect(prompt).toContain('expected 1 got 2');
    expect(prompt).toContain('holds your earlier attempt');
  });

  it('a merge finding does not prepare the workspace again on a retry', async () => {
    const { agent, requests } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace();
    const change = { branch: 'factory/abcdef123456-1', sha: 'old', pull: 3 };
    const conflict = finding({ source: 'merge', rule: 'conflict', what: 'main moved' });
    const state = run({ requirement, change, rounds: { builds: 2, tries: 1 }, findings: [conflict] });
    await build(state, { agent, workspace, checks: fakeChecks() });
    expect(calls.some((call) => call.startsWith('prepare'))).toBe(false);
    expect(requests[0]?.prompt).toContain('holds your earlier attempt');
  });

  it('red checks on a repair pass keep the review findings for the next try', async () => {
    const { agent } = fakeAgent(ok);
    const { workspace } = fakeWorkspace();
    const review = finding({ source: 'review', rule: 'no-test', what: 'no zero case' });
    const failed = [finding({ what: 'unit', why: 'expected 1 got 2' })];
    const change = { branch: 'factory/abcdef123456-1', sha: 'old', pull: 3 };
    const state = run({ requirement, change, rounds: { builds: 2, tries: 0 }, findings: [review] });
    const result = await build(state, { agent, workspace, checks: fakeChecks({ green: false, findings: failed }) });
    const after = { ...state, ...advance(state, 'build', result) };
    const retry = fakeAgent(ok);
    await build(after, { agent: retry.agent, workspace, checks: fakeChecks() });
    const prompt = retry.requests[0]?.prompt ?? '';
    expect(prompt).toContain('no zero case');
    expect(prompt).toContain('expected 1 got 2');
  });

  it('a merge finding prepares the workspace again', async () => {
    const { agent } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace();
    const change = { branch: 'factory/abcdef123456-1', sha: 'old', pull: 3 };
    const conflict = finding({ source: 'merge', rule: 'conflict', what: 'main moved' });
    await build(run({ requirement, change, merges: 1, findings: [conflict] }), { agent, workspace, checks: fakeChecks() });
    expect(calls[0]).toBe('prepare factory/abcdef123456-2');
  });

  it('the prompt on a later pass contains the findings and the guidance', async () => {
    const { agent, requests } = fakeAgent(ok);
    const { workspace } = fakeWorkspace();
    const change = { branch: 'factory/abcdef123456-1', sha: 'old', pull: null };
    const state = run({
      requirement,
      change,
      findings: [finding({ what: 'lint', why: 'unused variable', file: 'src/a.ts', line: 4 })],
      guidance: ['keep it small'],
    });
    await build(state, { agent, workspace, checks: fakeChecks() });
    const prompt = requests[0]?.prompt ?? '';
    expect(prompt).toContain('unused variable');
    expect(prompt).toContain('src/a.ts:4');
    expect(prompt).toContain('keep it small');
    expect(prompt).toContain('goal is saved');
    expect(prompt).toContain('- src');
    expect(prompt).toContain('unit: npm test');
  });

  it('the prompt names the setup command with the checks', async () => {
    const { agent, requests } = fakeAgent(ok);
    const { workspace } = fakeWorkspace({ trustedConfig: vi.fn(async () => ({ ...config, setup: 'npm ci' })) });
    await build(run({ requirement }), { agent, workspace, checks: fakeChecks() });
    const prompt = requests[0]?.prompt ?? '';
    expect(prompt).toContain('- setup: npm ci');
    expect(prompt).toContain('- unit: npm test');
    expect(prompt).not.toContain('no network');
  });

  it('without a requirement it is again before touching the workspace', async () => {
    const { agent } = fakeAgent(ok);
    const { workspace, calls } = fakeWorkspace();
    const result = await build(run(), { agent, workspace, checks: fakeChecks() });
    expect(result.outcome).toBe('again');
    expect(calls).toEqual([]);
  });
});
