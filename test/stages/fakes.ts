import { vi } from 'vitest';
import type { AgentRequest, AgentResult, RunAgent } from '../../src/agent.js';
import type { ProjectConfig } from '../../src/config.js';
import type { Finding, Run } from '../../src/state.js';
import type { Workspace } from '../../src/workspace.js';

export const config: ProjectConfig = {
  setup: null,
  checks: [{ name: 'unit', command: 'npm test' }],
  writablePaths: ['src', 'test'],
  outOfReach: ['payments provider', 'database migrations'],
  requiredChecks: [],
  deploy: { command: 'true', rollback: null, healthUrl: null },
};

export function run(over: Partial<Run> = {}): Run {
  const state: Run = {
    runId: 'abcdef123456',
    input: { source: 'owner', text: 'add a goal', notes: [] },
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
  };
  return state;
}

export function finding(over: Partial<Finding> = {}): Finding {
  const value: Finding = { source: 'checks', rule: 'check-failed', file: null, line: null, what: 'unit', why: 'boom', ...over };
  return value;
}

export function fakeAgent(reply: AgentResult<unknown>) {
  const requests: AgentRequest<unknown>[] = [];
  const agent = (async (request: AgentRequest<unknown>) => {
    requests.push(request);
    return reply;
  }) as RunAgent;
  const fake = { agent, requests };
  return fake;
}

export function fakeWorkspace(over: Partial<Workspace> = {}) {
  const calls: string[] = [];
  const record = <T>(name: string, value: T) =>
    vi.fn(async () => {
      calls.push(name);
      return value;
    });
  const workspace: Workspace = {
    dir: '/work/repo',
    prepare: vi.fn(async (branch: string) => {
      calls.push(`prepare ${branch}`);
    }),
    trustedConfig: record('trustedConfig', config),
    refusals: record('refusals', [] as Finding[]),
    isEmpty: record('isEmpty', false),
    commitAndPush: vi.fn(async (message: string) => {
      calls.push(`commitAndPush ${message}`);
      return 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';
    }),
    mergedMain: record('mergedMain', '/work/main'),
    snapshot: record('snapshot', '/work/snapshot'),
    reviewCopy: record('reviewCopy', '/work/review'),
    changedFiles: record('changedFiles', [] as string[]),
    ...over,
  };
  const fake = { workspace, calls };
  return fake;
}
