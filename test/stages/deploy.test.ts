import { describe, expect, it, vi } from 'vitest';
import type { Forge } from '../../src/forge.js';
import { DEPLOY_TIMEOUT_MS, HEALTH_TIMEOUT_S } from '../../src/limits.js';
import type { RunShell, ShellResult } from '../../src/shell.js';
import { deploy } from '../../src/stages/deploy.js';
import { config, fakeWorkspace, run } from './fakes.js';

const change = { branch: 'factory/abcdef123456-1', sha: 'a1b2c3d', pull: 7 };
const ok: ShellResult = { exitCode: 0, output: 'fine', timedOut: false };
const failed: ShellResult = { exitCode: 1, output: 'boom', timedOut: false };

type Setup = {
  mergeable?: boolean | boolean[];
  merged?: { merged: boolean; reason: string };
  head?: string;
  alreadyMerged?: boolean;
  shell?: (ShellResult | Error)[];
  mergedMainFails?: boolean;
  health?: (url: string) => Promise<boolean>;
  deploy?: { command: string; rollback: string | null; healthUrl: string | null };
};

function setup(over: Setup = {}) {
  const forge: Forge = {
    openPull: vi.fn(async () => 7),
    setPullBody: vi.fn(async () => undefined),
    ciState: vi.fn(async () => ({ state: 'success' as const, failed: [] })),
    mergeable: vi.fn(async () => {
      const answers = over.mergeable ?? true;
      const answer = Array.isArray(answers) ? (answers.shift() ?? false) : answers;
      return answer;
    }),
    merge: vi.fn(async () => over.merged ?? { merged: true, reason: '' }),
    pull: vi.fn(async () => ({ merged: over.alreadyMerged ?? false, headSha: over.head ?? change.sha })),
  };
  const replies = [...(over.shell ?? [ok])];
  const commands: { command: string; cwd: string; timeoutMs: number }[] = [];
  const shell: RunShell = vi.fn(async (command, options) => {
    commands.push({ command, ...options });
    const reply = replies.shift() ?? ok;
    if (reply instanceof Error) {
      throw reply;
    }
    return reply;
  });
  const trusted = { ...config, deploy: over.deploy ?? { command: 'make deploy', rollback: 'make rollback', healthUrl: null } };
  const { workspace, calls } = fakeWorkspace({
    trustedConfig: vi.fn(async () => {
      calls.push('trustedConfig');
      return trusted;
    }),
    mergedMain: vi.fn(async () => {
      calls.push('mergedMain');
      if (over.mergedMainFails) {
        throw new Error('disk full /secret/path');
      }
      return '/work/main';
    }),
  });
  let clock = 0;
  const sleep = vi.fn(async (ms: number) => {
    clock += ms;
  });
  const health = vi.fn(over.health ?? (async () => true));
  const deps = { forge, workspace, shell, health, sleep, now: () => clock };
  const fake = { forge, deps, commands, sleep, health, calls };
  return fake;
}

describe('deploy', () => {
  it('a green deploy is done', async () => {
    const { deps, forge, commands } = setup();
    const result = await deploy(run({ change }), deps);
    expect(result).toEqual({ outcome: 'done', reason: 'deployed', change });
    expect(forge.merge).toHaveBeenCalledWith(7, change.sha);
    expect(commands).toEqual([{ command: 'make deploy', cwd: '/work/main', timeoutMs: DEPLOY_TIMEOUT_MS }]);
  });

  it('reads the config before the merge and the deploy runs on the merged main', async () => {
    const { deps, calls, forge } = setup();
    forge.merge = vi.fn(async () => {
      calls.push('merge');
      const merged = { merged: true, reason: '' };
      return merged;
    });
    await deploy(run({ change }), deps);
    expect(calls).toEqual(['trustedConfig', 'merge', 'mergedMain']);
  });

  it('without a pull number it is again and calls nothing', async () => {
    const { deps, forge, calls } = setup();
    const result = await deploy(run({ change: { ...change, pull: null } }), deps);
    expect(result.outcome).toBe('again');
    expect(forge.merge).not.toHaveBeenCalled();
    expect(calls).toEqual([]);
    const none = await deploy(run({ change: null }), deps);
    expect(none).toEqual({ outcome: 'again', reason: 'no pull request to merge', change: null });
  });

  it('a pull whose head moved is back with a head-moved finding and no merge call', async () => {
    const { deps, forge } = setup({ head: 'ffffffff' });
    const result = await deploy(run({ change }), deps);
    expect(result.outcome).toBe('back');
    expect(result.findings).toEqual([
      { source: 'merge', rule: 'head-moved', file: null, line: null, what: 'the pull request head is not the verified commit', why: '' },
    ]);
    expect(result.merged).toBeUndefined();
    expect(forge.merge).not.toHaveBeenCalled();
  });

  it('a pull that is not mergeable is back with a merge finding and no merge call', async () => {
    const { deps, forge } = setup({ mergeable: false });
    const result = await deploy(run({ change }), deps);
    expect(result).toEqual({
      outcome: 'back',
      reason: 'conflicts with main',
      change,
      findings: [{ source: 'merge', rule: 'conflict', file: null, line: null, what: 'the pull request conflicts with main', why: '' }],
    });
    expect(forge.merge).not.toHaveBeenCalled();
  });

  it('mergeable is asked up to 5 times, 2 s apart, before it counts as a conflict', async () => {
    const { deps, forge, sleep } = setup({ mergeable: false });
    const result = await deploy(run({ change }), deps);
    expect(result.reason).toBe('conflicts with main');
    expect(forge.mergeable).toHaveBeenCalledTimes(5);
    expect(sleep).toHaveBeenCalledTimes(4);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('a pull that becomes mergeable while the forge computes is merged', async () => {
    const { deps, forge } = setup({ mergeable: [false, false, true] });
    const result = await deploy(run({ change }), deps);
    expect(result.outcome).toBe('done');
    expect(forge.mergeable).toHaveBeenCalledTimes(3);
    expect(forge.merge).toHaveBeenCalledTimes(1);
  });

  it('a refused merge is again', async () => {
    const { deps, commands } = setup({ merged: { merged: false, reason: 'branch protected' } });
    const result = await deploy(run({ change }), deps);
    expect(result).toEqual({ outcome: 'again', reason: 'merge refused: branch protected', change });
    expect(commands).toEqual([]);
  });

  it('a failed command is back with merged true and runs the rollback', async () => {
    const { deps, commands } = setup({ shell: [failed, ok] });
    const result = await deploy(run({ change }), deps);
    expect(result.outcome).toBe('back');
    expect(result.reason).toBe('deploy command failed');
    expect(result.merged).toBe(true);
    expect(result.findings).toEqual([
      { source: 'deploy', rule: 'deploy-failed', file: null, line: null, what: 'deploy command failed', why: 'boom\nprevious version restored: yes' },
    ]);
    const ran = commands.map((entry) => entry.command);
    expect(ran).toEqual(['make deploy', 'make rollback']);
  });

  it('a timed-out command counts as failed', async () => {
    const { deps } = setup({ shell: [{ exitCode: 1, output: 'slow', timedOut: true }, ok] });
    const result = await deploy(run({ change }), deps);
    expect(result.reason).toBe('deploy command failed');
    expect(result.merged).toBe(true);
  });

  it('a failed health check is back and says whether the rollback succeeded', async () => {
    const withUrl = { command: 'make deploy', rollback: 'make rollback', healthUrl: 'http://localhost:3000/health' };
    const { deps, health, sleep } = setup({ deploy: withUrl, health: async () => false, shell: [ok, failed] });
    const result = await deploy(run({ change }), deps);
    expect(result.outcome).toBe('back');
    expect(result.reason).toBe('health check failed');
    expect(result.merged).toBe(true);
    expect(result.findings?.[0]?.what).toBe('health check failed');
    const why = result.findings?.[0]?.why ?? '';
    const endsNo = why.endsWith('previous version restored: no');
    expect(endsNo).toBe(true);
    expect(health).toHaveBeenCalledWith('http://localhost:3000/health');
    const slept = sleep.mock.calls.reduce((sum, [ms]) => sum + ms, 0);
    expect(slept).toBeGreaterThanOrEqual(HEALTH_TIMEOUT_S * 1000);
  });

  it('a health check that turns green in time is done', async () => {
    const withUrl = { command: 'make deploy', rollback: null, healthUrl: 'http://localhost:3000/health' };
    let calls = 0;
    const health = async () => {
      calls += 1;
      const green = calls >= 3;
      return green;
    };
    const { deps, sleep } = setup({ deploy: withUrl, health });
    const result = await deploy(run({ change }), deps);
    expect(result.outcome).toBe('done');
    expect(sleep).toHaveBeenCalledTimes(2);
    expect(sleep).toHaveBeenCalledWith(2000);
  });

  it('a health check that throws counts as false', async () => {
    const withUrl = { command: 'make deploy', rollback: null, healthUrl: 'http://localhost:3000/health' };
    const { deps } = setup({
      deploy: withUrl,
      health: async () => {
        throw new Error('refused');
      },
    });
    const result = await deploy(run({ change }), deps);
    expect(result.reason).toBe('health check failed');
  });

  it('no rollback configured is reported as not configured', async () => {
    const bare = { command: 'make deploy', rollback: null, healthUrl: null };
    const { deps, commands } = setup({ deploy: bare, shell: [failed] });
    const result = await deploy(run({ change }), deps);
    expect(result.findings?.[0]?.why).toBe('boom\nprevious version restored: not configured');
    expect(commands).toHaveLength(1);
  });

  it('no healthUrl skips the health check', async () => {
    const { deps, health } = setup();
    await deploy(run({ change }), deps);
    expect(health).not.toHaveBeenCalled();
  });

  it('a long output is cut from the front and the restored line stays intact', async () => {
    const long = { exitCode: 1, output: `${'x'.repeat(10_000)}END`, timedOut: false };
    const { deps } = setup({ shell: [long, ok] });
    const result = await deploy(run({ change }), deps);
    const why = result.findings?.[0]?.why ?? '';
    const intact = why.endsWith('END\nprevious version restored: yes');
    expect(intact).toBe(true);
    expect(why.length).toBe(4000 + '\nprevious version restored: yes'.length);
  });

  it('a throw while checking out the merged main is again with merged true, no finding and no rollback', async () => {
    const { deps, commands } = setup({ mergedMainFails: true });
    const result = await deploy(run({ change }), deps);
    expect(result).toEqual({ outcome: 'again', reason: 'the merged main could not be checked out', change, merged: true });
    expect(commands).toEqual([]);
  });

  it('with no change but undeployed merged work it deploys main without merging', async () => {
    const { deps, forge, commands } = setup();
    const result = await deploy(run({ change: null, undeployed: true }), deps);
    expect(result).toEqual({ outcome: 'done', reason: 'deployed', change: null });
    expect(forge.pull).not.toHaveBeenCalled();
    expect(forge.mergeable).not.toHaveBeenCalled();
    expect(forge.merge).not.toHaveBeenCalled();
    expect(commands).toEqual([{ command: 'make deploy', cwd: '/work/main', timeoutMs: DEPLOY_TIMEOUT_MS }]);
  });

  it('with no change but undeployed merged work a failed deploy is back with merged true', async () => {
    const { deps, forge } = setup({ shell: [failed, ok] });
    const result = await deploy(run({ change: null, undeployed: true }), deps);
    expect(result.outcome).toBe('back');
    expect(result.merged).toBe(true);
    expect(result.findings?.[0]?.what).toBe('deploy command failed');
    expect(forge.merge).not.toHaveBeenCalled();
  });

  it('a pull that was merged at another head is back with a head-moved finding and is not deployed', async () => {
    const { deps, forge, commands } = setup({ alreadyMerged: true, head: 'f'.repeat(40) });
    const result = await deploy(run({ change }), deps);
    expect(result.outcome).toBe('back');
    expect(result.reason).toBe('pull request head moved');
    expect(result.findings?.[0]?.rule).toBe('head-moved');
    expect(forge.merge).not.toHaveBeenCalled();
    expect(commands).toEqual([]);
  });

  it('a pull that is already merged is not merged again and is deployed', async () => {
    const { deps, forge, commands } = setup({ alreadyMerged: true });
    const result = await deploy(run({ change }), deps);
    expect(result).toEqual({ outcome: 'done', reason: 'deployed', change });
    expect(forge.pull).toHaveBeenCalledWith(7);
    expect(forge.mergeable).not.toHaveBeenCalled();
    expect(forge.merge).not.toHaveBeenCalled();
    expect(commands).toHaveLength(1);
  });

  it('a deploy command that throws is back with merged true and runs the rollback', async () => {
    const { deps, commands } = setup({ shell: [new Error('spawn failed /secret'), ok] });
    const result = await deploy(run({ change }), deps);
    expect(result.outcome).toBe('back');
    expect(result.merged).toBe(true);
    expect(result.findings?.[0]?.what).toBe('deploy could not run');
    expect(result.findings?.[0]?.why).toBe('the deploy command could not be run\nprevious version restored: yes');
    expect(commands).toHaveLength(2);
  });

  it('a rollback that throws is reported as not restored', async () => {
    const { deps } = setup({ shell: [failed, new Error('rollback blew up')] });
    const result = await deploy(run({ change }), deps);
    expect(result.outcome).toBe('back');
    expect(result.merged).toBe(true);
    expect(result.findings?.[0]?.what).toBe('deploy command failed');
    expect(result.findings?.[0]?.why).toBe('boom\nprevious version restored: no');
  });
});
