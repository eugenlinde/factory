import { readFile } from 'node:fs/promises';
import type { RunAgent } from '../agent.js';
import type { CiFailure, Forge } from '../forge.js';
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

type CiOutcome = { timedOut: boolean; failed: CiFailure[] };
type ReviewOutcome = { ok: true; reviewed: boolean; summary: string; findings: Finding[] } | { ok: false; reason: string };

const REVIEW_TEMPLATE = new URL('../../prompts/review.md', import.meta.url);
const RUBRIC = new URL('../../prompts/rubric.md', import.meta.url);
const TOOLS = ['Read', 'Glob', 'Grep'];
const TITLE_LENGTH = 200;
const CI_DETAIL_LENGTH = 300;
const MAX_FAILED_POLLS = 3;
const SETTLED_CI: CiOutcome = { timedOut: false, failed: [] };
const TIMED_OUT_CI: CiOutcome = { timedOut: true, failed: [] };
const UNNAMED_FAILURE: CiFailure[] = [{ context: 'required checks', description: '', targetUrl: '' }];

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
    return SETTLED_CI;
  }
  const start = deps.now();
  let failedPolls = 0;
  for (;;) {
    let ci: Awaited<ReturnType<Forge['ciState']>>;
    try {
      ci = await deps.forge.ciState(sha, required);
      failedPolls = 0;
    } catch (error) {
      failedPolls += 1;
      if (failedPolls > MAX_FAILED_POLLS) {
        throw error;
      }
      await deps.sleep(CI_POLL_MS);
      continue;
    }
    if (ci.state === 'success') {
      return SETTLED_CI;
    }
    if (ci.state === 'failure') {
      const failed = ci.failed.length > 0 ? ci.failed : UNNAMED_FAILURE;
      const outcome: CiOutcome = { timedOut: false, failed };
      return outcome;
    }
    if (deps.now() - start >= CI_TIMEOUT_MS) {
      return TIMED_OUT_CI;
    }
    await deps.sleep(CI_POLL_MS);
  }
}

async function review(requirement: Requirement, sha: string, deps: VerifyDeps): Promise<ReviewOutcome> {
  const paths = await deps.changed();
  const folder = await deps.workspace.reviewCopy(sha);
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
    const failed: ReviewOutcome = { ok: false, reason: reply.reason };
    return failed;
  }
  const findings = reply.value.findings.map((item): Finding => ({
    source: 'review',
    rule: item.rule,
    file: item.file,
    line: item.line,
    what: item.what,
    why: item.why,
  }));
  const outcome: ReviewOutcome = { ok: true, reviewed: reply.value.reviewed, summary: reply.value.summary, findings };
  return outcome;
}

function ciWhy(failure: CiFailure): string {
  const details = [failure.description, failure.targetUrl].map((text) => text.slice(0, CI_DETAIL_LENGTH));
  const present = details.filter((text) => text.length > 0);
  const why = ['required check failed', ...present].join('\n');
  return why;
}

function ciFindings(failed: CiFailure[]): Finding[] {
  const findings = failed.map(
    (failure): Finding => ({ source: 'ci', rule: 'ci-failed', file: null, line: null, what: failure.context, why: ciWhy(failure) }),
  );
  return findings;
}

export async function verify(state: Run, deps: VerifyDeps): Promise<StageResult> {
  const requirement = state.requirement;
  const change = state.change;
  if (change === null) {
    const noChange = again('no change', null);
    return noChange;
  }
  if (requirement === null) {
    const noRequirement = again('no requirement', change);
    return noRequirement;
  }
  const pull = await deps.forge.openPull({
    branch: change.branch,
    title: pullTitle(requirement.summary),
    body: pullBody(state, null),
  });
  const kept = { ...change, pull };
  const config = await deps.workspace.trustedConfig();
  const waits = [waitForCi(change.sha, config.requiredChecks, deps), review(requirement, change.sha, deps)] as const;
  const settled = await Promise.allSettled(waits);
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
    const slow = again('CI timed out', kept);
    return slow;
  }
  if (!outcome.ok) {
    const incomplete = again(`review did not complete: ${outcome.reason}`, kept);
    return incomplete;
  }
  if (!outcome.reviewed) {
    const unreviewed = again('review was not carried out', kept);
    return unreviewed;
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
