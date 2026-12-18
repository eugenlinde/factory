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
    return again('no requirement');
  }
  const merged = state.findings.some((finding) => finding.source === 'merge');
  const branch = branchName(state);
  if (state.change === null || merged) {
    await workspace.prepare(branch);
  }
  const config = await workspace.trustedConfig();
  const template = await readFile(TEMPLATE, 'utf8');
  const checkLines = config.checks.map((check) => `${check.name}: ${check.command}`);
  const prompt = fillPrompt(template, {
    requirement: fence('requirement', describeRequirement(requirement)),
    findings: fence('findings', describeFindings(state.findings)),
    guidance: fence('guidance', bullets(state.guidance)),
    writablePaths: bullets(config.writablePaths),
    checks: bullets(checkLines),
  });
  const reply = await agent({ role: 'build', prompt, schema: BuildReply, workspaceDir: workspace.dir, tools: TOOLS });
  if (!reply.ok) {
    return again(reply.reason);
  }
  const refused = await workspace.refusals(config);
  if (refused.length > 0) {
    return again('change refused', refused);
  }
  const empty = await workspace.isEmpty();
  if (empty) {
    return again('no change');
  }
  const snapshot = await workspace.snapshot();
  const checked = await deps.checks(snapshot, config);
  if (!checked.green) {
    return again('checks failed', checked.findings);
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
