import { createHash } from 'node:crypto';
import { MAX_BUILD_PASSES, MAX_STAGE_TRIES } from './limits.js';
import type { Finding, Run, Stage, StageResult } from './state.js';

const FOLLOWING: Record<Stage, Stage | 'end'> = {
  gate: 'build',
  build: 'verify',
  verify: 'deploy',
  deploy: 'end',
};

export function fingerprint(findings: Finding[]): string {
  const lines = findings.map((f) => `${f.source}|${f.rule}|${f.file}|${f.what}`);
  const sorted = lines.sort();
  const digest = createHash('sha256').update(sorted.join('\n')).digest('hex');
  return digest;
}

const BUILD_SOURCES: Finding['source'][] = ['diff', 'checks'];

function carriedFindings(state: Run, stage: Stage, result: StageResult): Finding[] | undefined {
  const findings = result.findings;
  if (findings === undefined || stage !== 'build' || result.outcome !== 'again') {
    return findings;
  }
  const kept = state.findings.filter((finding) => !BUILD_SOURCES.includes(finding.source));
  const merged = [...kept, ...findings];
  return merged;
}

function carried(state: Run, stage: Stage, result: StageResult): Partial<Run> {
  const carry: Partial<Run> = {};
  const findings = carriedFindings(state, stage, result);
  if (result.requirement !== undefined) carry.requirement = result.requirement;
  if (result.change !== undefined) carry.change = result.change;
  if (findings !== undefined) carry.findings = findings;
  return carry;
}

function escaped(stage: Stage, reason: string): Run['last'] {
  const last = { stage, outcome: 'escape' as const, reason };
  return last;
}

function afterMerge(state: Run, result: StageResult): Partial<Run> {
  if (result.merged !== true) {
    const none: Partial<Run> = {};
    return none;
  }
  const merges = state.change === null ? state.merges : state.merges + 1;
  const update: Partial<Run> = { merges, change: null, undeployed: true };
  return update;
}

function advanceBack(state: Run, stage: Stage, result: StageResult): Partial<Run> {
  const print = fingerprint(result.findings ?? []);
  if (state.rounds.builds >= MAX_BUILD_PASSES) {
    const last = escaped(stage, `limit: ${MAX_BUILD_PASSES} build passes`);
    const update = { last };
    return update;
  }
  if (state.seen.includes(print)) {
    const last = escaped(stage, 'no progress: the same findings again');
    const update = { last };
    return update;
  }
  const rounds = { builds: state.rounds.builds + 1, tries: 0 };
  const seen = [...state.seen, print];
  const last = { stage, outcome: result.outcome, reason: result.reason };
  const update = { rounds, seen, last };
  return update;
}

function advanceAgain(state: Run, stage: Stage, result: StageResult): Partial<Run> {
  const tries = state.rounds.tries + 1;
  const rounds = { ...state.rounds, tries };
  if (tries >= MAX_STAGE_TRIES) {
    const last = escaped(stage, `${stage}: ${result.reason} (${MAX_STAGE_TRIES} tries)`);
    const update = { rounds, last };
    return update;
  }
  const last = { stage, outcome: result.outcome, reason: result.reason };
  const update = { rounds, last };
  return update;
}

function advanceDone(state: Run, stage: Stage, result: StageResult): Partial<Run> {
  const builds = stage === 'gate' ? 1 : state.rounds.builds;
  const rounds = { builds, tries: 0 };
  const last = { stage, outcome: result.outcome, reason: result.reason };
  const finished: Partial<Run> = stage === 'deploy' ? { status: 'done', undeployed: false } : {};
  const update = { ...finished, rounds, last };
  return update;
}

export function advance(state: Run, stage: Stage, result: StageResult): Partial<Run> {
  const carry = carried(state, stage, result);
  const plain = { last: { stage, outcome: result.outcome, reason: result.reason } };
  const handlers: Record<StageResult['outcome'], () => Partial<Run>> = {
    done: () => advanceDone(state, stage, result),
    again: () => advanceAgain(state, stage, result),
    back: () => advanceBack(state, stage, result),
    red: () => plain,
    escape: () => plain,
  };
  const routed = handlers[result.outcome]();
  const merged = afterMerge(state, result);
  const update = { ...carry, ...routed, ...merged };
  return update;
}

export function next(state: Run): Stage | 'escape' | 'end' {
  const last = state.last;
  if (last === null) return 'gate';
  if (last.outcome === 'escape' || last.outcome === 'red') return 'escape';
  if (last.outcome === 'again') return last.stage;
  if (last.outcome === 'back') return 'build';
  const redeploys = last.stage === 'build' && state.change === null && state.undeployed;
  if (redeploys) return 'deploy';
  const following = FOLLOWING[last.stage];
  return following;
}

export function resumed(state: Run, text: string): Partial<Run> {
  const rounds = { builds: 1, tries: 0 };
  if (state.last?.stage === 'gate') {
    const input = { ...state.input, notes: [...state.input.notes, text] };
    const update = { rounds, seen: [], input };
    return update;
  }
  const guidance = [...state.guidance, text];
  const update = { rounds, seen: [], guidance };
  return update;
}
