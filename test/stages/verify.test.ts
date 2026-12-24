import { describe, expect, it, vi } from 'vitest';
import type { CiFailure, CiState, Forge } from '../../src/forge.js';
import { CI_POLL_MS, CI_TIMEOUT_MS } from '../../src/limits.js';
import { pullBody, pullTitle, verify } from '../../src/stages/verify.js';
import { config, fakeAgent, fakeWorkspace, run } from './fakes.js';

const requirement = { summary: 'Add a goal', criteria: ['goal is saved', 'goal below zero is refused'], assumed: ['default goal 8,000'] };
const change = { branch: 'factory/abcdef123456-1', sha: 'a1b2c3d', pull: null };
const clean = { reviewed: true, summary: 'Read the goal code and its tests.', findings: [] };
const issue = {
  severity: 'major',
  rule: 'no-test',
  file: 'src/goal.ts',
  line: 12,
  what: 'no test for the zero goal',
  why: 'test/goal.test.ts has no zero case',
};

function state() {
  const value = run({
    requirement,
    change,
    last: { stage: 'build', outcome: 'done', reason: 'BUILD-SUMMARY-SECRET-TEXT' },
  });
  return value;
}

const failure = (context: string, description = '', targetUrl = ''): CiFailure => ({ context, description, targetUrl });

function fakeForge(states: { state: CiState; failed?: CiFailure[] }[]) {
  let index = 0;
  const forge: Forge = {
    openPull: vi.fn(async () => 7),
    setPullBody: vi.fn(async () => undefined),
    ciState: vi.fn(async () => {
      const next = states[Math.min(index, states.length - 1)] ?? { state: 'success' as CiState };
      index += 1;
      const answer = { state: next.state, failed: next.failed ?? [] };
      return answer;
    }),
    mergeable: vi.fn(async () => true),
    merge: vi.fn(async () => ({ merged: true, reason: '' })),
    pull: vi.fn(async () => ({ merged: false, headSha: 'a'.repeat(40) })),
  };
  return forge;
}

function setup(over: { ci?: { state: CiState; failed?: CiFailure[] }[]; reply?: unknown; required?: string[] } = {}) {
  const forge = fakeForge(over.ci ?? [{ state: 'success' }]);
  const { agent, requests } = fakeAgent((over.reply ?? { ok: true, value: clean }) as never);
  const required = over.required ?? ['build'];
  const { workspace } = fakeWorkspace({ trustedConfig: vi.fn(async () => ({ ...config, requiredChecks: required })) });
  const reviewCopy = vi.mocked(workspace.reviewCopy);
  let clock = 0;
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  const deps = { forge, agent, workspace, changed: async () => ['src/goal.ts', 'test/goal.test.ts'], sleep, now: () => clock };
  const fake = { forge, requests, sleep, deps, reviewCopy };
  return fake;
}

describe('verify', () => {
  it('green CI and no findings is done and the pull body gets the review summary', async () => {
    const { forge, deps, requests, reviewCopy } = setup();
    const result = await verify(state(), deps);
    expect(reviewCopy).toHaveBeenCalledWith(change.sha);
    expect(result).toEqual({ outcome: 'done', reason: 'verified', change: { ...change, pull: 7 }, findings: [] });
    expect(forge.openPull).toHaveBeenCalledWith({ branch: change.branch, title: 'Add a goal', body: pullBody(state(), null) });
    const body = vi.mocked(forge.setPullBody).mock.calls[0];
    expect(body?.[0]).toBe(7);
    expect(body?.[1]).toContain('Read the goal code and its tests.');
    expect(requests[0]?.role).toBe('review');
    expect(requests[0]?.tools).toEqual(['Read', 'Glob', 'Grep']);
    expect(requests[0]?.workspaceDir).toBe('/work/review');
    expect(requests[0]?.readOnly).toBe(true);
  });

  it('a failed CI context is back with a ci finding', async () => {
    const { deps, forge } = setup({ ci: [{ state: 'pending' }, { state: 'failure', failed: [failure('build')] }] });
    const result = await verify(state(), deps);
    expect(result.outcome).toBe('back');
    expect(result.reason).toBe('1 finding(s)');
    expect(result.findings).toEqual([
      { source: 'ci', rule: 'ci-failed', file: null, line: null, what: 'build', why: 'required check failed' },
    ]);
    expect(result.change).toEqual({ ...change, pull: 7 });
    expect(forge.setPullBody).not.toHaveBeenCalled();
  });

  it('review findings are back with review findings', async () => {
    const { deps } = setup({ reply: { ok: true, value: { ...clean, findings: [issue] } } });
    const result = await verify(state(), deps);
    expect(result.outcome).toBe('back');
    expect(result.findings).toEqual([
      { source: 'review', rule: 'no-test', file: 'src/goal.ts', line: 12, what: issue.what, why: issue.why },
    ]);
  });

  it('a failed CI and review findings come back together', async () => {
    const { deps } = setup({ ci: [{ state: 'failure', failed: [failure('build'), failure('lint')] }], reply: { ok: true, value: { ...clean, findings: [issue] } } });
    const result = await verify(state(), deps);
    expect(result.reason).toBe('3 finding(s)');
    const sources = result.findings?.map((item) => item.source);
    expect(sources).toEqual(['ci', 'ci', 'review']);
  });

  it('reviewed false is again', async () => {
    const { deps, forge } = setup({ reply: { ok: true, value: { reviewed: false, summary: 'no files', findings: [] } } });
    const result = await verify(state(), deps);
    expect(result).toEqual({ outcome: 'again', reason: 'review was not carried out', change: { ...change, pull: 7 } });
    expect(forge.setPullBody).not.toHaveBeenCalled();
  });

  it('an agent that is not ok is again with its reason', async () => {
    const { deps } = setup({ reply: { ok: false, reason: 'agent timed out' } });
    const result = await verify(state(), deps);
    expect(result.outcome).toBe('again');
    expect(result.reason).toBe('review did not complete: agent timed out');
  });

  it('the CI wait times out as again', async () => {
    const { deps, sleep } = setup({ ci: [{ state: 'pending' }] });
    const result = await verify(state(), deps);
    expect(result).toEqual({ outcome: 'again', reason: 'CI timed out', change: { ...change, pull: 7 } });
    expect(sleep).toHaveBeenCalledWith(CI_POLL_MS);
    expect(sleep).toHaveBeenCalledTimes(CI_TIMEOUT_MS / CI_POLL_MS);
  });

  it('the review prompt contains every criterion and not the build summary', async () => {
    const { deps, requests } = setup();
    await verify(state(), deps);
    const prompt = requests[0]?.prompt ?? '';
    for (const criterion of requirement.criteria) {
      expect(prompt).toContain(criterion);
    }
    expect(prompt).toContain('default goal 8,000');
    expect(prompt).toContain('- src/goal.ts');
    expect(prompt).toContain('criterion-not-met');
    expect(prompt).not.toContain('BUILD-SUMMARY-SECRET-TEXT');
    expect(prompt).not.toContain('{{');
  });

  it('the CI wait and the review start before either finishes', async () => {
    const order: string[] = [];
    const { deps } = setup();
    const release: { ci: () => void } = { ci: () => undefined };
    deps.forge.ciState = vi.fn(async () => {
      order.push('ci start');
      await new Promise<void>((resolve) => {
        release.ci = resolve;
      });
      order.push('ci end');
      const green = { state: 'success' as CiState, failed: [] };
      return green;
    });
    deps.agent = (async () => {
      order.push('review start');
      release.ci();
      await Promise.resolve();
      order.push('review end');
      const reviewed = { ok: true, value: clean };
      return reviewed;
    }) as typeof deps.agent;
    await verify(state(), deps);
    expect(order.slice(0, 2)).toEqual(['ci start', 'review start']);
  });

  it('no required checks means no polling', async () => {
    const { deps, forge, sleep } = setup({ required: [] });
    const result = await verify(state(), deps);
    expect(result.outcome).toBe('done');
    expect(forge.ciState).not.toHaveBeenCalled();
    expect(sleep).not.toHaveBeenCalled();
  });

  it('a missing change or requirement is again before anything is called', async () => {
    const { deps, forge } = setup();
    const noChange = await verify(run({ requirement }), deps);
    const noRequirement = await verify(run({ change }), deps);
    expect(noChange.outcome).toBe('again');
    expect(noRequirement.outcome).toBe('again');
    expect(forge.openPull).not.toHaveBeenCalled();
  });

  it('a CI finding carries the description and the target url of the status, each cut to 300 characters', async () => {
    const long = `https://ci.example.invalid/${'x'.repeat(400)}`;
    const { deps } = setup({ ci: [{ state: 'failure', failed: [failure('build', 'Failing after 12s', long)] }] });
    const result = await verify(state(), deps);
    const why = result.findings?.[0]?.why ?? '';
    expect(why).toContain('required check failed');
    expect(why).toContain('Failing after 12s');
    expect(why).toContain(long.slice(0, 300));
    expect(why).not.toContain(long.slice(0, 301));
  });

  it('up to 3 failed CI polls in a row are tolerated', async () => {
    const { deps, sleep } = setup();
    let polls = 0;
    deps.forge.ciState = vi.fn(async () => {
      polls += 1;
      if (polls <= 3) {
        throw new Error('forge hiccup');
      }
      const green = { state: 'success' as CiState, failed: [] };
      return green;
    });
    const result = await verify(state(), deps);
    expect(result.outcome).toBe('done');
    expect(polls).toBe(4);
    expect(sleep).toHaveBeenCalledTimes(3);
  });

  it('a rejection of the CI wait is thrown and the review is not left unhandled', async () => {
    const { deps } = setup();
    deps.forge.ciState = vi.fn(async () => {
      throw new Error('forge down');
    });
    await expect(verify(state(), deps)).rejects.toThrow('forge down');
  });
});

describe('pullTitle', () => {
  it('is the first line of the summary cut to 200 characters', () => {
    expect(pullTitle('First line\nsecond line')).toBe('First line');
    expect(pullTitle('y'.repeat(300))).toHaveLength(200);
    expect(pullTitle('\nrest')).toBe('factory change');
  });
});

describe('pullBody', () => {
  it('lists the requirement and adds the review when given', () => {
    const body = pullBody(state(), 'All read.');
    expect(body).toContain('Add a goal');
    expect(body).toContain('- goal is saved');
    expect(body).toContain('- default goal 8,000');
    expect(body).toContain('All read.');
    expect(body).not.toContain('BUILD-SUMMARY');
  });

  it('omits empty assumptions and the review section', () => {
    const body = pullBody(run({ requirement: { ...requirement, assumed: [] } }), null);
    expect(body).not.toContain('Assumptions');
    expect(body).not.toContain('Review');
  });
});
