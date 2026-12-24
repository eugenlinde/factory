import { readFile } from 'node:fs/promises';
import type { RunAgent } from '../agent.js';
import { GateReply } from '../schemas.js';
import type { Run, StageResult } from '../state.js';
import type { Workspace } from '../workspace.js';
import { bullets, fence, fillPrompt } from './prompt.js';

export type GateDeps = { agent: RunAgent; workspace: Workspace };

const TEMPLATE = new URL('../../prompts/gate.md', import.meta.url);
const TOOLS = ['Read', 'Glob', 'Grep'];

export function branchName(state: Run): string {
  const name = `factory/${state.runId}-${state.merges + 1}`;
  return name;
}

function again(reason: string): StageResult {
  const result: StageResult = { outcome: 'again', reason };
  return result;
}

export async function gate(state: Run, deps: GateDeps): Promise<StageResult> {
  await deps.workspace.prepare(branchName(state));
  const config = await deps.workspace.trustedConfig();
  const template = await readFile(TEMPLATE, 'utf8');
  const prompt = fillPrompt(template, {
    input: fence('request', state.input.text),
    notes: fence('notes', bullets(state.input.notes)),
    outOfReach: bullets(config.outOfReach),
    writablePaths: bullets(config.writablePaths),
  });
  const reply = await deps.agent({
    role: 'gate',
    prompt,
    schema: GateReply,
    workspaceDir: deps.workspace.dir,
    tools: TOOLS,
    readOnly: true,
  });
  if (!reply.ok) {
    const failed = again(reply.reason);
    return failed;
  }
  const verdict = reply.value;
  const contradicts = (verdict.verdict === 'green') !== (verdict.kind === 'ready');
  if (contradicts) {
    const confused = again('verdict and kind disagree');
    return confused;
  }
  if (verdict.verdict === 'green') {
    if (verdict.requirement.criteria.length === 0) {
      const bare = again('requirement has no criteria');
      return bare;
    }
    const ready: StageResult = { outcome: 'done', reason: 'requirement ready', requirement: verdict.requirement };
    return ready;
  }
  const reason = verdict.questions.length > 0 ? verdict.questions.join('\n') : verdict.reason;
  if (reason.trim().length === 0) {
    const silent = again('red verdict without a question or a reason');
    return silent;
  }
  const red: StageResult = { outcome: 'red', reason };
  return red;
}
