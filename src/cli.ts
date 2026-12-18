#!/usr/bin/env node
import { realpathSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Command } from '@langchain/langgraph';
import { z } from 'zod';
import { readEnv } from './config.js';
import { removeContainers } from './container.js';
import { buildGraph } from './graph.js';
import type { Stages } from './graph.js';
import { RECURSION_LIMIT } from './limits.js';
import { clip, describeError, oneLine, printable, redact } from './redact.js';
import { acquireLock, isRunId, listRunIds, newRunId, openCheckpointer, runExists } from './runs.js';
import { guarded, wireStages } from './wire.js';
import { StageSchema } from './state.js';
import type { Run } from './state.js';

export type CliDeps = {
  print: (line: string) => void;
  stages?: (runId: string) => Stages;
  dataDir?: string;
  env?: Record<string, string | undefined>;
  readStdin?: () => Promise<string>;
};

const USAGE = ['usage:', '  factory-graph submit <text | ->', '  factory-graph status [id]', '  factory-graph resume <id> [guidance...]'];
const DATA_DIR_PATTERN = /^\/[^\s:,]*$/;
const SECRET_NAMES = ['FORGE_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY'];
const EXIT_DONE = 0;
const EXIT_ERROR = 1;
const EXIT_PAUSED = 2;

const PauseSchema = z.object({ stage: StageSchema, outcome: z.enum(['red', 'escape']), reason: z.string() });

class UsageError extends Error {}

function secretValues(env: Record<string, string | undefined>): string[] {
  const values = SECRET_NAMES.map((name) => env[name] ?? '');
  const present = values.filter((value) => value.length > 0);
  return present;
}

const INERT: Stages = {
  gate: () => Promise.reject(new Error('inert')),
  build: () => Promise.reject(new Error('inert')),
  verify: () => Promise.reject(new Error('inert')),
  deploy: () => Promise.reject(new Error('inert')),
};

function rawEnv(deps: CliDeps): Record<string, string | undefined> {
  const env = deps.env ?? process.env;
  return env;
}

function resolveDataDir(deps: CliDeps): string {
  const configured = rawEnv(deps).DATA_DIR;
  const chosen = deps.dataDir ?? (configured === undefined || configured === '' ? './data' : configured);
  const resolved = path.resolve(chosen);
  return resolved;
}

function checkedDataDir(deps: CliDeps): string {
  const dataDir = resolveDataDir(deps);
  if (!DATA_DIR_PATTERN.test(dataDir)) {
    throw new Error('DATA_DIR must be a path without whitespace, ":" or ","');
  }
  return dataDir;
}

type Wiring = { stages: Stages; cleanup: () => Promise<void> };

function wiringFor(runId: string, dataDir: string, deps: CliDeps): Wiring {
  if (deps.stages !== undefined) {
    const given: Wiring = { stages: deps.stages(runId), cleanup: async () => undefined };
    return given;
  }
  const env = readEnv(rawEnv(deps));
  const wired: Wiring = { stages: wireStages(env, runId, { dataDir }), cleanup: () => removeContainers(runId) };
  return wired;
}

async function readAllStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of process.stdin) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text;
}

function pauseOf(result: unknown): z.infer<typeof PauseSchema> | null {
  const interrupts = (result as { __interrupt__?: Array<{ value: unknown }> }).__interrupt__;
  const first = interrupts?.[0];
  if (first === undefined) {
    return null;
  }
  const parsed = PauseSchema.safeParse(first.value);
  const pause = parsed.success ? parsed.data : null;
  return pause;
}

function threadConfig(runId: string) {
  const config = { configurable: { thread_id: runId }, recursionLimit: RECURSION_LIMIT };
  return config;
}

async function withRun<T>(dataDir: string, runId: string, use: (saver: Awaited<ReturnType<typeof openCheckpointer>>) => Promise<T>): Promise<T> {
  const saver = await openCheckpointer(dataDir, runId);
  try {
    const outcome = await use(saver);
    return outcome;
  } finally {
    saver.db.close();
  }
}

async function finish(result: unknown, runId: string, say: (line: string) => void): Promise<number> {
  const pause = pauseOf(result);
  if (pause !== null) {
    say(`paused ${runId} at ${pause.stage} (${pause.outcome})`);
    const reasonLines = pause.reason.split('\n');
    for (const line of reasonLines) {
      say(clip(`  ${line.trim()}`));
    }
    say(`resume with: factory-graph resume ${runId} <guidance>`);
    return EXIT_PAUSED;
  }
  const status = (result as { status?: string }).status;
  if (status !== 'done') {
    say(`error: run ${runId} ended without finishing`);
    return EXIT_ERROR;
  }
  const pull = (result as Partial<Run>).change?.pull ?? null;
  say(pull === null ? `done ${runId}` : `done ${runId} (pull ${pull})`);
  return EXIT_DONE;
}

async function submit(args: string[], deps: CliDeps, say: (line: string) => void): Promise<number> {
  const fromStdin = args.length === 1 && args[0] === '-';
  const read = deps.readStdin ?? readAllStdin;
  const raw = fromStdin ? await read() : args.join(' ');
  const text = raw.trim();
  if (text.length === 0) {
    throw new UsageError('empty input');
  }
  const dataDir = checkedDataDir(deps);
  const runId = newRunId();
  const wiring = wiringFor(runId, dataDir, deps);
  const stages = guarded(wiring.stages, { secrets: secretValues(rawEnv(deps)), say });
  say(`run ${runId}`);
  const release = await acquireLock(dataDir, runId);
  try {
    await wiring.cleanup();
    const code = await withRun(dataDir, runId, async (saver) => {
      const graph = buildGraph(stages).compile({ checkpointer: saver });
      const input = { runId, input: { source: 'owner' as const, text, notes: [] as string[] } };
      const result = await graph.invoke(input, threadConfig(runId));
      const exit = await finish(result, runId, say);
      return exit;
    });
    return code;
  } finally {
    await release();
  }
}

async function snapshotOf(dataDir: string, runId: string) {
  const snapshot = await withRun(dataDir, runId, async (saver) => {
    const graph = buildGraph(INERT).compile({ checkpointer: saver });
    const state = await graph.getState(threadConfig(runId));
    const paused = state.tasks.some((task) => task.interrupts.length > 0);
    const known = Object.keys(state.values).length > 0;
    const view = { values: state.values as Partial<Run>, paused, known };
    return view;
  });
  return snapshot;
}

function requireId(value: string | undefined): string {
  if (value === undefined || !isRunId(value)) {
    throw new UsageError('invalid run id');
  }
  return value;
}

async function resume(args: string[], deps: CliDeps, say: (line: string) => void): Promise<number> {
  const runId = requireId(args[0]);
  const typed = args.slice(1).join(' ').trim();
  const guidance = redact(typed, secretValues(rawEnv(deps)));
  const dataDir = checkedDataDir(deps);
  if (!runExists(dataDir, runId)) {
    throw new Error(`no such run: ${runId}`);
  }
  const release = await acquireLock(dataDir, runId);
  try {
    const before = await snapshotOf(dataDir, runId);
    const finished = before.values.status === 'done';
    if (!before.known || (!before.paused && finished)) {
      throw new Error(`run ${runId} is not paused`);
    }
    const wiring = wiringFor(runId, dataDir, deps);
    const stages = guarded(wiring.stages, { secrets: secretValues(rawEnv(deps)), say });
    await wiring.cleanup();
    if (!before.paused) {
      say('continuing an interrupted run');
    }
    if (!before.paused && guidance.length > 0) {
      say('guidance ignored: the run was not paused');
    }
    const code = await withRun(dataDir, runId, async (saver) => {
      const graph = buildGraph(stages).compile({ checkpointer: saver });
      const config = threadConfig(runId);
      const result = before.paused ? await graph.invoke(new Command({ resume: guidance }), config) : await graph.invoke(null, config);
      const exit = await finish(result, runId, say);
      return exit;
    });
    return code;
  } finally {
    await release();
  }
}

function summaryLine(runId: string, view: Awaited<ReturnType<typeof snapshotOf>>): string {
  const last = view.values.last;
  const where = last === null || last === undefined ? '-' : `${last.stage} ${last.outcome}: ${last.reason}`;
  const flag = view.paused ? ' [paused]' : '';
  const line = oneLine(`${runId} ${view.values.status ?? 'running'} ${where}${flag}`);
  return line;
}

async function status(args: string[], deps: CliDeps, say: (line: string) => void): Promise<number> {
  const dataDir = resolveDataDir(deps);
  if (args.length === 0) {
    const ids = await listRunIds(dataDir);
    for (const runId of ids) {
      const view = await snapshotOf(dataDir, runId);
      say(summaryLine(runId, view));
    }
    return EXIT_DONE;
  }
  const runId = requireId(args[0]);
  if (args.length > 1) {
    throw new UsageError('status takes at most one run id');
  }
  if (!runExists(dataDir, runId)) {
    throw new Error(`no such run: ${runId}`);
  }
  const view = await snapshotOf(dataDir, runId);
  say(summaryLine(runId, view));
  const values = view.values;
  const rounds = values.rounds;
  say(`rounds: ${rounds?.builds ?? 0} builds, ${rounds?.tries ?? 0} tries`);
  say(`pull: ${values.change?.pull ?? 'none'}`);
  if (values.undeployed === true) {
    say('undeployed');
  }
  say(oneLine(`requirement: ${values.requirement?.summary ?? 'none'}`));
  for (const finding of values.findings ?? []) {
    say(oneLine(`finding: ${finding.source}/${finding.rule} ${finding.what}`));
  }
  return EXIT_DONE;
}

async function dispatch(argv: string[], deps: CliDeps, say: (line: string) => void): Promise<number> {
  const [command, ...args] = argv;
  if (command === 'submit') {
    const code = await submit(args, deps, say);
    return code;
  }
  if (command === 'resume') {
    const code = await resume(args, deps, say);
    return code;
  }
  if (command === 'status') {
    const code = await status(args, deps, say);
    return code;
  }
  throw new UsageError('unknown command');
}

export async function main(argv: string[], deps: CliDeps): Promise<number> {
  const secrets = secretValues(rawEnv(deps));
  const say = (line: string) => deps.print(printable(redact(line, secrets)));
  try {
    const code = await dispatch(argv, deps, say);
    return code;
  } catch (error) {
    say(oneLine(`error: ${describeError(error)}`));
    if (error instanceof UsageError) {
      for (const line of USAGE) {
        say(line);
      }
    }
    return EXIT_ERROR;
  }
}

function isEntryPoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  const resolved = realpathSync(entry);
  const invoked = resolved === fileURLToPath(import.meta.url);
  return invoked;
}

if (isEntryPoint()) {
  const argv = process.argv.slice(2);
  main(argv, { print: (line) => console.log(line) }).then((code) => {
    process.exitCode = code;
  });
}
