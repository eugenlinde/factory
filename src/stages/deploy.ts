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
  const result = await deps.shell(config.rollback, { cwd, timeoutMs: DEPLOY_TIMEOUT_MS });
  const restored = result.exitCode === 0 && !result.timedOut;
  const answer = restored ? 'yes' : 'no';
  return answer;
}

async function failedDeploy(what: string, output: string, restoredIn: { config: DeployConfig; cwd: string }, deps: DeployDeps): Promise<Finding> {
  const restored = await restore(restoredIn.config, restoredIn.cwd, deps);
  const why = `${output.slice(-OUTPUT_TAIL)}\nprevious version restored: ${restored}`;
  const finding: Finding = { source: 'deploy', rule: 'deploy-failed', file: null, line: null, what, why };
  return finding;
}

function commandFailed(result: ShellResult): boolean {
  const failed = result.exitCode !== 0 || result.timedOut;
  return failed;
}

export async function deploy(state: Run, deps: DeployDeps): Promise<StageResult> {
  const change = state.change;
  if (change === null || change.pull === null) {
    return again('no pull request to merge', change);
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
  const merge = await deps.forge.merge(pull);
  if (!merge.merged) {
    return again(`merge refused: ${merge.reason}`, change);
  }
  const cwd = await deps.workspace.mergedMain();
  const ran = await deps.shell(config.command, { cwd, timeoutMs: DEPLOY_TIMEOUT_MS });
  let what: string | null = null;
  if (commandFailed(ran)) {
    what = 'deploy command failed';
  } else if (config.healthUrl !== null && !(await waitForHealth(config.healthUrl, deps))) {
    what = 'health check failed';
  }
  if (what !== null) {
    const finding = await failedDeploy(what, ran.output, { config, cwd }, deps);
    const back: StageResult = { outcome: 'back', reason: what, change, findings: [finding], merged: true };
    return back;
  }
  const done: StageResult = { outcome: 'done', reason: 'deployed', change };
  return done;
}
