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
};

type DeployConfig = { command: string; rollback: string | null; healthUrl: string | null };

const HEALTH_POLL_MS = 2000;
const MERGEABLE_TRIES = 5;
const MERGEABLE_POLL_MS = 2000;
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

function failedAfterMerge(what: string, why: string, change: Run['change']): StageResult {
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

async function deployMerged(change: Run['change'], config: DeployConfig, deps: DeployDeps): Promise<StageResult> {
  let cwd: string;
  try {
    cwd = await deps.workspace.mergedMain();
  } catch {
    const unprepared: StageResult = { outcome: 'again', reason: 'the merged main could not be checked out', change, merged: true };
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

async function isMergeable(pull: number, deps: DeployDeps): Promise<boolean> {
  for (let attempt = 1; attempt <= MERGEABLE_TRIES; attempt += 1) {
    const mergeable = await deps.forge.mergeable(pull);
    if (mergeable) {
      return true;
    }
    if (attempt < MERGEABLE_TRIES) {
      await deps.sleep(MERGEABLE_POLL_MS);
    }
  }
  return false;
}

async function mergePull(change: Change, pull: number, deps: DeployDeps): Promise<StageResult | null> {
  const current = await deps.forge.pull(pull);
  if (current.merged) {
    return null;
  }
  if (current.headSha !== change.sha) {
    const moved = mergeBack('pull request head moved', change, mergeFinding('head-moved', 'the pull request head is not the verified commit'));
    return moved;
  }
  const mergeable = await isMergeable(pull, deps);
  if (!mergeable) {
    const conflict = mergeBack('conflicts with main', change, mergeFinding('conflict', 'the pull request conflicts with main'));
    return conflict;
  }
  const merge = await deps.forge.merge(pull, change.sha);
  if (!merge.merged) {
    const refused = again(`merge refused: ${merge.reason}`, change);
    return refused;
  }
  return null;
}

export async function deploy(state: Run, deps: DeployDeps): Promise<StageResult> {
  const change = state.change;
  if (change === null && state.undeployed) {
    const config = (await deps.workspace.trustedConfig()).deploy;
    const redeployed = await deployMerged(null, config, deps);
    return redeployed;
  }
  if (change === null || change.pull === null) {
    const nothing = again('no pull request to merge', change);
    return nothing;
  }
  const config = (await deps.workspace.trustedConfig()).deploy;
  const stopped = await mergePull(change, change.pull, deps);
  if (stopped !== null) {
    return stopped;
  }
  const result = await deployMerged(change, config, deps);
  return result;
}
