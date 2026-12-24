import { readFile } from 'node:fs/promises';
import type { RunAgent } from '../agent.js';
import type { ChecksResult } from '../checks.js';
import type { ProjectConfig } from '../config.js';
import { BuildReply } from '../schemas.js';
import type { Finding, Requirement, Run, StageResult } from '../state.js';
import type { Workspace } from '../workspace.js';
import { branchName } from './gate.js';
import { bullets, fence, fillPrompt } from './prompt.js';

export type BuildDeps = {
  agent: RunAgent;
  workspace: Workspace;
  checks: (dir: string, config: ProjectConfig) => Promise<ChecksResult>;
};

const TEMPLATE = new URL('../../prompts/build.md', import.meta.url);
const TOOLS = ['Read', 'Glob', 'Grep', 'Edit', 'Write', 'Bash'];
const MESSAGE_LENGTH = 72;
const STARTS_FROM_MAIN = 'The folder holds the current main branch. Build the requirement from there.';
const STARTS_FROM_ATTEMPT = 'The folder holds your earlier attempt. Repair the findings below on top of it; do not start over.';

function again(reason: string, findings?: Finding[]): StageResult {
  const result: StageResult = findings === undefined ? { outcome: 'again', reason } : { outcome: 'again', reason, findings };
  return result;
}

function describeRequirement(requirement: Requirement): string {
  const text = [
    `Summary: ${requirement.summary}`,
    'Acceptance criteria:',
    bullets(requirement.criteria),
    'Assumptions already made:',
    bullets(requirement.assumed),
  ].join('\n');
  return text;
}

function describeFindings(findings: Finding[]): string {
  const lines = findings.map((finding) => {
    const place = finding.file === null ? '' : ` (${finding.file}${finding.line === null ? '' : `:${finding.line}`})`;
    const line = `[${finding.source}/${finding.rule}]${place} ${finding.what}\n${finding.why}`;
    return line;
  });
  const text = lines.length === 0 ? '(none)' : lines.join('\n\n');
  return text;
}

function commitMessage(requirement: Requirement): string {
  const firstLine = requirement.summary.split('\n')[0] ?? '';
  const title = firstLine.slice(0, MESSAGE_LENGTH).trim();
  const message = `factory: ${title.length === 0 ? 'change' : title}`;
  return message;
}

export async function build(state: Run, deps: BuildDeps): Promise<StageResult> {
  const { agent, workspace } = deps;
  const requirement = state.requirement;
  if (requirement === null) {
    const missing = again('no requirement');
    return missing;
  }
  const merged = state.findings.some((finding) => finding.source === 'merge');
  const branch = branchName(state);
  const fresh = (state.change === null || merged) && state.rounds.tries === 0;
  if (fresh) {
    await workspace.prepare(branch);
  }
  const repairing = !fresh && state.findings.length > 0;
  const start = repairing ? STARTS_FROM_ATTEMPT : STARTS_FROM_MAIN;
  const config = await workspace.trustedConfig();
  const template = await readFile(TEMPLATE, 'utf8');
  const setupLines = config.setup === null ? [] : [`setup: ${config.setup}`];
  const checkLines = config.checks.map((check) => `${check.name}: ${check.command}`);
  const commandLines = [...setupLines, ...checkLines];
  const prompt = fillPrompt(template, {
    start,
    requirement: fence('requirement', describeRequirement(requirement)),
    findings: fence('findings', describeFindings(state.findings)),
    guidance: fence('guidance', bullets(state.guidance)),
    writablePaths: bullets(config.writablePaths),
    checks: bullets(commandLines),
  });
  const reply = await agent({ role: 'build', prompt, schema: BuildReply, workspaceDir: workspace.dir, tools: TOOLS, readOnly: false });
  if (!reply.ok) {
    const failed = again(reply.reason);
    return failed;
  }
  const refused = await workspace.refusals(config);
  if (refused.length > 0) {
    const refusedResult = again('change refused', refused);
    return refusedResult;
  }
  const empty = await workspace.isEmpty();
  if (empty && state.undeployed) {
    const redeploy: StageResult = { outcome: 'done', reason: 'no change; redeploying main', change: null, findings: [] };
    return redeploy;
  }
  if (empty) {
    const unchanged = again('no change');
    return unchanged;
  }
  const snapshot = await workspace.snapshot();
  const checked = await deps.checks(snapshot, config);
  if (!checked.green) {
    const red = again('checks failed', checked.findings);
    return red;
  }
  const sha = await workspace.commitAndPush(commitMessage(requirement));
  const done: StageResult = {
    outcome: 'done',
    reason: `pushed ${sha.slice(0, 7)}`,
    change: { branch, sha, pull: state.change?.pull ?? null },
    findings: [],
  };
  return done;
}
