import { describe, expect, it } from 'vitest';
import { dockerArgs, removeContainers } from '../src/container.js';
import type { ContainerRequest } from '../src/container.js';

const request: ContainerRequest = {
  name: 'fg-abcdef123456-agent-1',
  image: 'factory-graph-agent',
  workdir: '/data/run/work',
  command: ['claude', '-p'],
  env: { CLAUDE_CODE_OAUTH_TOKEN: 'super-secret-value', MODE: 'plain' },
  timeoutMs: 1000,
};

describe('dockerArgs', () => {
  it('never contains an env value', () => {
    const args = dockerArgs(request);
    const joined = args.join(' ');
    expect(joined).not.toContain('super-secret-value');
    expect(joined).not.toContain('plain');
    expect(args).toContain('CLAUDE_CODE_OAUTH_TOKEN');
    expect(args).toContain('MODE');
    expect(args.filter((arg) => arg.includes('='))).toEqual([]);
  });

  it('builds the run command in order', () => {
    const args = dockerArgs(request);
    expect(args).toEqual([
      'run',
      '--rm',
      '--name',
      'fg-abcdef123456-agent-1',
      '-v',
      '/data/run/work:/work',
      '-w',
      '/work',
      '-e',
      'CLAUDE_CODE_OAUTH_TOKEN',
      '-e',
      'MODE',
      'factory-graph-agent',
      'claude',
      '-p',
    ]);
  });

  it('refuses a name outside the pattern', () => {
    expect(() => dockerArgs({ ...request, name: 'bad name; rm' })).toThrow(/container name/);
    expect(() => dockerArgs({ ...request, name: 'Fg-upper' })).toThrow(/container name/);
  });

  it('refuses an env name outside the pattern', () => {
    expect(() => dockerArgs({ ...request, env: { 'A=B': 'x' } })).toThrow(/environment name/);
  });

  it('dockerArgs adds -i only when stdinFile is set', () => {
    const without = dockerArgs(request);
    const withFile = dockerArgs({ ...request, stdinFile: '/tmp/prompt.txt' });
    expect(without).not.toContain('-i');
    expect(withFile).toContain('-i');
    expect(withFile.indexOf('-i')).toBeLessThan(withFile.indexOf('factory-graph-agent'));
  });

  it('mounts the folder read-only for a read-only request', () => {
    const readOnly = dockerArgs({ ...request, readOnly: true });
    const writable = dockerArgs({ ...request, readOnly: false });
    expect(readOnly).toContain('/data/run/work:/work:ro');
    expect(writable).toContain('/data/run/work:/work');
    expect(writable).not.toContain('/data/run/work:/work:ro');
  });
});

describe('removeContainers', () => {
  it('lists the containers of the run by name and removes them', async () => {
    const calls: string[][] = [];
    const docker = async (args: string[]) => {
      calls.push(args);
      const reply = { exitCode: 0, stdout: args[0] === 'ps' ? 'abcdef123456\n0123456789ab\n' : '' };
      return reply;
    };
    await removeContainers('abcdef123456', docker);
    expect(calls).toEqual([
      ['ps', '-aq', '--filter', 'name=^fg-abcdef123456-'],
      ['rm', '-f', 'abcdef123456', '0123456789ab'],
    ]);
  });

  it('removes nothing when none is left and ignores a failing docker', async () => {
    const calls: string[][] = [];
    const empty = async (args: string[]) => {
      calls.push(args);
      const reply = { exitCode: 0, stdout: '' };
      return reply;
    };
    await removeContainers('abcdef123456', empty);
    expect(calls).toHaveLength(1);
    const broken = async (): Promise<{ exitCode: number; stdout: string }> => {
      throw new Error('no daemon');
    };
    await expect(removeContainers('abcdef123456', broken)).resolves.toBeUndefined();
  });

  it('refuses a run id outside the pattern', async () => {
    await expect(removeContainers('x; rm', async () => ({ exitCode: 0, stdout: '' }))).rejects.toThrow('Invalid run id');
  });
});
