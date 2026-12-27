import { CHECKS_TIMEOUT_MS } from './limits.js';
import type { ProjectConfig } from './config.js';
import type { ContainerResult, RunContainer } from './container.js';
import type { Finding } from './state.js';

export type ChecksResult = { green: boolean; findings: Finding[] };

export type ChecksDeps = { config: ProjectConfig; image: string; run: RunContainer; runId: string };

const RUN_ID_PATTERN = /^[a-z0-9]{12}$/;
const TAIL_LENGTH = 4000;

function failure(name: string, result: ContainerResult): Finding {
  const output = result.stdout + result.stderr;
  const marker = result.timedOut ? `timed out after ${CHECKS_TIMEOUT_MS} ms\n` : '';
  const room = TAIL_LENGTH - marker.length;
  const why = marker + output.slice(-room);
  const finding: Finding = { source: 'checks', rule: 'check-failed', file: null, line: null, what: name, why };
  return finding;
}

export async function runChecks(workspaceDir: string, deps: ChecksDeps): Promise<ChecksResult> {
  if (!RUN_ID_PATTERN.test(deps.runId)) {
    throw new Error('Invalid run id');
  }
  const setup = deps.config.setup === null ? [] : [{ name: 'setup', command: deps.config.setup }];
  const findings: Finding[] = [];
  let counter = 0;
  const execute = async (step: { name: string; command: string }): Promise<boolean> => {
    counter += 1;
    const result = await deps.run({
      name: `fg-${deps.runId}-checks-${counter}`,
      image: deps.image,
      workdir: workspaceDir,
      command: ['sh', '-c', step.command],
      env: {},
      timeoutMs: CHECKS_TIMEOUT_MS,
    });
    const passed = result.exitCode === 0 && !result.timedOut;
    if (!passed) {
      findings.push(failure(step.name, result));
    }
    return passed;
  };
  for (const step of setup) {
    const passed = await execute(step);
    if (!passed) {
      const stopped: ChecksResult = { green: false, findings };
      return stopped;
    }
  }
  for (const step of deps.config.checks) {
    await execute(step);
  }
  const outcome: ChecksResult = { green: findings.length === 0, findings };
  return outcome;
}
