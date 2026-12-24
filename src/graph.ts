import { Command, END, interrupt, START, StateGraph } from '@langchain/langgraph';
import { advance, next, resumed } from './route.js';
import { State } from './state.js';
import type { Run, Stage, StageResult } from './state.js';

export type Stages = Record<Stage, (state: Run) => Promise<StageResult>>;
export type Pause = { stage: Stage; outcome: 'red' | 'escape'; reason: string };

const STAGE_NAMES: Stage[] = ['gate', 'build', 'verify', 'deploy'];

function stageNode(stage: Stage, stages: Stages) {
  const node = async (state: Run): Promise<Partial<Run>> => {
    let result: StageResult;
    try {
      result = await stages[stage](state);
    } catch (error) {
      const reason = error instanceof Error ? error.message : String(error);
      result = { outcome: 'again', reason };
    }
    const update = advance(state, stage, result);
    return update;
  };
  return node;
}

function escapeNode(state: Run) {
  const last = state.last;
  if (last === null || (last.outcome !== 'red' && last.outcome !== 'escape')) {
    throw new Error('escape reached without a pause reason');
  }
  const pause: Pause = { stage: last.stage, outcome: last.outcome, reason: last.reason };
  const text: string = interrupt(pause);
  const command = new Command({ goto: last.stage, update: resumed(state, text) });
  return command;
}

export function buildGraph(stages: Stages) {
  const pathMap = { gate: 'gate', build: 'build', verify: 'verify', deploy: 'deploy', escape: 'escape', end: END } as const;
  let graph = new StateGraph(State)
    .addNode('gate', stageNode('gate', stages))
    .addNode('build', stageNode('build', stages))
    .addNode('verify', stageNode('verify', stages))
    .addNode('deploy', stageNode('deploy', stages))
    .addNode('escape', escapeNode, { ends: STAGE_NAMES })
    .addEdge(START, 'gate');
  for (const name of STAGE_NAMES) {
    graph = graph.addConditionalEdges(name, next, pathMap);
  }
  return graph;
}
