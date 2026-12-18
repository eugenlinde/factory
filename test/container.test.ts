import { describe, expect, it } from 'vitest';
import { dockerArgs } from '../src/container.js';
import type { ContainerRequest } from '../src/container.js';

const request: ContainerRequest = {
  name: 'fg-abc123-agent-1',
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
      'fg-abc123-agent-1',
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
