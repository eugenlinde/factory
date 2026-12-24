import { makeRunAgent } from './agent.js';
import { runChecks } from './checks.js';
import type { Env } from './config.js';
import { runContainer } from './container.js';
import { makeForge } from './forge.js';
import type { Stages } from './graph.js';
import { health } from './health.js';
import { describeError, oneLine, redact } from './redact.js';
import { logsDirectory, promptsDirectory, runDirectory } from './runs.js';
import { runShell } from './shell.js';
import { build } from './stages/build.js';
import { deploy } from './stages/deploy.js';
import { gate } from './stages/gate.js';
import { verify } from './stages/verify.js';
import type { Forge } from './forge.js';
import type { Finding, Requirement, Run, Stage, StageResult } from './state.js';
import { openWorkspace } from './workspace.js';
import type { Workspace } from './workspace.js';

const MAX_FINDINGS = 100;

export type Parts = {
  makeForge: typeof makeForge;
  openWorkspace: typeof openWorkspace;
  makeRunAgent: typeof makeRunAgent;
  runChecks: typeof runChecks;
  runContainer: typeof runContainer;
  runShell: typeof runShell;
  health: typeof health;
};

export const realParts: Parts = { makeForge, openWorkspace, makeRunAgent, runChecks, runContainer, runShell, health };

function redactedForge(forge: Forge, secrets: string[]): Forge {
  const wrapped: Forge = {
    ...forge,
    openPull: (input) => forge.openPull({ ...input, title: redact(input.title, secrets), body: redact(input.body, secrets) }),
    setPullBody: (pull, body) => forge.setPullBody(pull, redact(body, secrets)),
  };
  return wrapped;
}

function redactedWorkspace(workspace: Workspace, secrets: string[]): Workspace {
  const wrapped: Workspace = { ...workspace, commitAndPush: (message) => workspace.commitAndPush(redact(message, secrets)) };
  return wrapped;
}

export function wireStages(env: Env, runId: string, options: { dataDir: string; parts?: Parts }): Stages {
  const { dataDir, parts = realParts } = options;
  const secrets = [env.forgeToken, env.claudeAuth.value];
  const madeForge = parts.makeForge({ forgeUrl: env.forgeUrl, forgeToken: env.forgeToken, forgeRepo: env.forgeRepo });
  const forge = redactedForge(madeForge, secrets);
  const remote = { url: `${env.forgeUrl}/${env.forgeRepo}.git`, token: env.forgeToken };
  const opened = parts.openWorkspace(runDirectory(dataDir, runId), remote, secrets);
  const workspace = redactedWorkspace(opened, secrets);
  const agent = parts.makeRunAgent({
    run: parts.runContainer,
    image: env.agentImage,
    auth: env.claudeAuth,
    runId,
    promptsDir: promptsDirectory(dataDir, runId),
    logsDir: logsDirectory(dataDir, runId),
  });
  const checks: Parameters<typeof build>[1]['checks'] = (dir, config) =>
    parts.runChecks(dir, { config, image: env.agentImage, run: parts.runContainer, runId });
  const sleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));
  const now = () => Date.now();
  const changed = () => workspace.changedFiles();
  const stages: Stages = {
    gate: (state) => gate(state, { agent, workspace }),
    build: (state) => build(state, { agent, workspace, checks }),
    verify: (state) => verify(state, { forge, agent, workspace, changed, sleep, now }),
    deploy: (state) => deploy(state, { forge, workspace, shell: parts.runShell, health: parts.health, sleep, now }),
  };
  return stages;
}

function cleanResult(result: StageResult, secrets: string[]): StageResult {
  const cleanFinding = (finding: Finding): Finding => ({
    ...finding,
    file: finding.file === null ? null : redact(finding.file, secrets),
    what: redact(finding.what, secrets),
    why: redact(finding.why, secrets),
  });
  const cleanRequirement = (requirement: Requirement): Requirement => ({
    summary: redact(requirement.summary, secrets),
    criteria: requirement.criteria.map((line) => redact(line, secrets)),
    assumed: requirement.assumed.map((line) => redact(line, secrets)),
  });
  const cleaned: StageResult = { ...result, reason: redact(result.reason, secrets) };
  if (result.findings !== undefined) {
    const kept = result.findings.slice(0, MAX_FINDINGS);
    cleaned.findings = kept.map(cleanFinding);
  }
  if (result.requirement !== undefined) {
    cleaned.requirement = cleanRequirement(result.requirement);
  }
  return cleaned;
}

export function guarded(stages: Stages, options: { secrets: string[]; say: (line: string) => void }): Stages {
  const { secrets, say } = options;
  const wrap = (stage: Stage) => async (state: Run): Promise<StageResult> => {
    try {
      const result = await stages[stage](state);
      const cleaned = cleanResult(result, secrets);
      say(oneLine(`${stage} ${cleaned.outcome}: ${cleaned.reason}`));
      return cleaned;
    } catch (error) {
      const message = redact(describeError(error), secrets);
      say(oneLine(`${stage} again: ${message}`));
      throw new Error(message);
    }
  };
  const wrapped: Stages = { gate: wrap('gate'), build: wrap('build'), verify: wrap('verify'), deploy: wrap('deploy') };
  return wrapped;
}
