import type { Forge } from '../forge.js';
import { DEPLOY_TIMEOUT_MS, HEALTH_TIMEOUT_S } from '../limits.js';
import type { RunShell, ShellResult } from '../shell.js';
import type { Change, Finding, Run, StageResult } from '../state.js';
import type { Workspace } from '../workspace.js';

export type DeployDeps = {
  forge: Forge;
  workspace: Workspace;
  shell: RunShell;
  health: (url: string) => Promise<boolean>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
  headSha: (pull: number) => Promise<string>;
};

type DeployConfig = { command: string; rollback: string | null; healthUrl: string | null };

const HEALTH_POLL_MS = 2000;
const OUTPUT_TAIL = 4000;

function again(reason: string, change: Run['change']): StageResult {
  const result: StageResult = { outcome: 'again', reason, change };
  return result;
}

function mergeBack(reason: string, change: Change, finding: Finding): StageResult {
  const result: StageResult = { outcome: 'back', reason, change, findings: [finding] };
  return result;
}

function mergeFinding(rule: string, what: string): Finding {
  const finding: Finding = { source: 'merge', rule, file: null, line: null, what, why: '' };
  return finding;
}

async function isHealthy(url: string, deps: DeployDeps): Promise<boolean> {
  try {
    const healthy = await deps.health(url);
    return healthy;
  } catch {
    return false;
  }
}

async function waitForHealth(url: string, deps: DeployDeps): Promise<boolean> {
  const start = deps.now();
  for (;;) {
    if (await isHealthy(url, deps)) {
      return true;
    }
    if (deps.now() - start >= HEALTH_TIMEOUT_S * 1000) {
      return false;
    }
    await deps.sleep(HEALTH_POLL_MS);
  }
}

async function restore(config: DeployConfig, cwd: string, deps: DeployDeps): Promise<string> {
  if (config.rollback === null) {
    return 'not configured';
  }
  try {
    const result = await deps.shell(config.rollback, { cwd, timeoutMs: DEPLOY_TIMEOUT_MS });
    const restored = result.exitCode === 0 && !result.timedOut;
    const answer = restored ? 'yes' : 'no';
    return answer;
  } catch {
    return 'no';
  }
}

function failedAfterMerge(what: string, why: string, change: Change): StageResult {
  const finding: Finding = { source: 'deploy', rule: 'deploy-failed', file: null, line: null, what, why };
  const back: StageResult = { outcome: 'back', reason: what, change, findings: [finding], merged: true };
  return back;
}

function commandFailed(result: ShellResult): boolean {
  const failed = result.exitCode !== 0 || result.timedOut;
  return failed;
}

async function runDeploy(config: DeployConfig, cwd: string, deps: DeployDeps): Promise<{ what: string; output: string } | null> {
  const ran = await deps.shell(config.command, { cwd, timeoutMs: DEPLOY_TIMEOUT_MS });
  if (commandFailed(ran)) {
    const commandFailure = { what: 'deploy command failed', output: ran.output };
    return commandFailure;
  }
  if (config.healthUrl !== null && !(await waitForHealth(config.healthUrl, deps))) {
    const healthFailure = { what: 'health check failed', output: ran.output };
    return healthFailure;
  }
  return null;
}

async function deployMerged(change: Change, config: DeployConfig, deps: DeployDeps): Promise<StageResult> {
  let cwd: string;
  try {
    cwd = await deps.workspace.mergedMain();
  } catch {
    const unprepared = failedAfterMerge(
      'deploy could not run',
      'the merged main could not be checked out\nprevious version restored: not needed',
      change,
    );
    return unprepared;
  }
  let failure: { what: string; output: string } | null;
  try {
    failure = await runDeploy(config, cwd, deps);
  } catch {
    failure = { what: 'deploy could not run', output: 'the deploy command could not be run' };
  }
  if (failure === null) {
    const done: StageResult = { outcome: 'done', reason: 'deployed', change };
    return done;
  }
  const restored = await restore(config, cwd, deps);
  const why = `${failure.output.slice(-OUTPUT_TAIL)}\nprevious version restored: ${restored}`;
  const back = failedAfterMerge(failure.what, why, change);
  return back;
}

export async function deploy(state: Run, deps: DeployDeps): Promise<StageResult> {
  const change = state.change;
  if (change === null || change.pull === null) {
    const nothing = again('no pull request to merge', change);
    return nothing;
  }
  const pull = change.pull;
  const config = (await deps.workspace.trustedConfig()).deploy;
  const head = await deps.headSha(pull);
  if (head !== change.sha) {
    const moved = mergeBack('pull request head moved', change, mergeFinding('head-moved', 'the pull request head is not the verified commit'));
    return moved;
  }
  const mergeable = await deps.forge.mergeable(pull);
  if (!mergeable) {
    const conflict = mergeBack('conflicts with main', change, mergeFinding('conflict', 'the pull request conflicts with main'));
    return conflict;
  }
  const merge = await deps.forge.merge(pull, change.sha);
  if (!merge.merged) {
    const refused = again(`merge refused: ${merge.reason}`, change);
    return refused;
  }
  const result = await deployMerged(change, config, deps);
  return result;
}
