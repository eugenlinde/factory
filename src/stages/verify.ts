import { readFile } from 'node:fs/promises';
import type { RunAgent } from '../agent.js';
import type { Forge } from '../forge.js';
import { CI_POLL_MS, CI_TIMEOUT_MS } from '../limits.js';
import { ReviewReply } from '../schemas.js';
import type { Finding, Requirement, Run, StageResult } from '../state.js';
import type { Workspace } from '../workspace.js';
import { bullets, fence, fillPrompt } from './prompt.js';

export type VerifyDeps = {
  forge: Forge;
  agent: RunAgent;
  workspace: Workspace;
  changed: () => Promise<string[]>;
  sleep: (ms: number) => Promise<void>;
  now: () => number;
};

type CiOutcome = { timedOut: boolean; failed: string[] };
type ReviewOutcome = { ok: true; reviewed: boolean; summary: string; findings: Finding[] } | { ok: false; reason: string };

const REVIEW_TEMPLATE = new URL('../../prompts/review.md', import.meta.url);
const RUBRIC = new URL('../../prompts/rubric.md', import.meta.url);
const TOOLS = ['Read', 'Glob', 'Grep'];
const TITLE_LENGTH = 200;

function again(reason: string, change: Run['change']): StageResult {
  const result: StageResult = { outcome: 'again', reason, change };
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

export function pullTitle(summary: string): string {
  const firstLine = summary.split('\n')[0] ?? '';
  const cut = firstLine.slice(0, TITLE_LENGTH).trim();
  const title = cut.length === 0 ? 'factory change' : cut;
  return title;
}

export function pullBody(state: Run, review: string | null): string {
  const requirement = state.requirement;
  if (requirement === null) {
    return '';
  }
  const parts = [requirement.summary, '## Acceptance criteria', bullets(requirement.criteria)];
  if (requirement.assumed.length > 0) {
    parts.push('## Assumptions', bullets(requirement.assumed));
  }
  if (review !== null) {
    parts.push('## Review', review);
  }
  const body = parts.join('\n\n');
  return body;
}

async function waitForCi(sha: string, required: string[], deps: VerifyDeps): Promise<CiOutcome> {
  if (required.length === 0) {
    return { timedOut: false, failed: [] };
  }
  const start = deps.now();
  for (;;) {
    const ci = await deps.forge.ciState(sha, required);
    if (ci.state === 'success') {
      return { timedOut: false, failed: [] };
    }
    if (ci.state === 'failure') {
      return { timedOut: false, failed: ci.failed.length > 0 ? ci.failed : ['required checks'] };
    }
    if (deps.now() - start >= CI_TIMEOUT_MS) {
      return { timedOut: true, failed: [] };
    }
    await deps.sleep(CI_POLL_MS);
  }
}

async function review(requirement: Requirement, deps: VerifyDeps): Promise<ReviewOutcome> {
  const paths = await deps.changed();
  const folder = await deps.workspace.reviewCopy();
  const [template, rubric] = await Promise.all([readFile(REVIEW_TEMPLATE, 'utf8'), readFile(RUBRIC, 'utf8')]);
  const prompt = fillPrompt(template, {
    requirement: fence('requirement', describeRequirement(requirement)),
    changed: fence('changed-files', bullets(paths)),
    rubric,
  });
  const reply = await deps.agent({
    role: 'review',
    prompt,
    schema: ReviewReply,
    workspaceDir: folder,
    tools: TOOLS,
    readOnly: true,
  });
  if (!reply.ok) {
    return { ok: false, reason: reply.reason };
  }
  const findings = reply.value.findings.map((item): Finding => ({
    source: 'review',
    rule: item.rule,
    file: item.file,
    line: item.line,
    what: item.what,
    why: item.why,
  }));
  return { ok: true, reviewed: reply.value.reviewed, summary: reply.value.summary, findings };
}

function ciFindings(failed: string[]): Finding[] {
  const findings = failed.map(
    (name): Finding => ({ source: 'ci', rule: 'ci-failed', file: null, line: null, what: name, why: 'required check failed' }),
  );
  return findings;
}

export async function verify(state: Run, deps: VerifyDeps): Promise<StageResult> {
  const requirement = state.requirement;
  const change = state.change;
  if (change === null) {
    return again('no change', null);
  }
  if (requirement === null) {
    return again('no requirement', change);
  }
  const pull = await deps.forge.openPull({
    branch: change.branch,
    title: pullTitle(requirement.summary),
    body: pullBody(state, null),
  });
  const kept = { ...change, pull };
  const config = await deps.workspace.trustedConfig();
  const settled = await Promise.allSettled([waitForCi(change.sha, config.requiredChecks, deps), review(requirement, deps)]);
  const [ciSettled, reviewSettled] = settled;
  if (ciSettled.status === 'rejected') {
    throw ciSettled.reason;
  }
  if (reviewSettled.status === 'rejected') {
    throw reviewSettled.reason;
  }
  const ci = ciSettled.value;
  const outcome = reviewSettled.value;
  if (ci.timedOut) {
    return again('CI timed out', kept);
  }
  if (!outcome.ok) {
    return again(`review did not complete: ${outcome.reason}`, kept);
  }
  if (!outcome.reviewed) {
    return again('review was not carried out', kept);
  }
  const findings = [...ciFindings(ci.failed), ...outcome.findings];
  if (findings.length > 0) {
    const back: StageResult = { outcome: 'back', reason: `${findings.length} finding(s)`, change: kept, findings };
    return back;
  }
  await deps.forge.setPullBody(pull, pullBody(state, outcome.summary));
  const done: StageResult = { outcome: 'done', reason: 'verified', change: kept, findings: [] };
  return done;
}
