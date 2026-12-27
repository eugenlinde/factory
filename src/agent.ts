import { randomUUID } from 'node:crypto';
import { mkdir, rm, writeFile } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { z } from 'zod';
import type { Env } from './config.js';
import type { ContainerResult, RunContainer } from './container.js';
import { AGENT_TIMEOUT_MS } from './limits.js';
import { redact } from './redact.js';

export type AgentRequest<T> = {
  role: 'gate' | 'build' | 'review';
  prompt: string;
  schema: z.ZodType<T>;
  workspaceDir: string;
  tools: string[];
  readOnly: boolean;
};

export type AgentResult<T> = { ok: true; value: T } | { ok: false; reason: string };

export type RunAgent = <T>(request: AgentRequest<T>) => Promise<AgentResult<T>>;

type AgentDeps = {
  run: RunContainer;
  image: string;
  auth: Env['claudeAuth'];
  runId: string;
  promptsDir: string;
  logsDir: string;
};

const ReplySchema = z.object({
  is_error: z.boolean(),
  subtype: z.string(),
  structured_output: z.unknown().optional(),
});

function isInside(parent: string, child: string): boolean {
  const path = relative(resolve(parent), resolve(child));
  const inside = path === '' || (!path.startsWith('..') && !isAbsolute(path));
  return inside;
}

const NOT_PARSED = { ok: false as const };

function parseJson(text: string): { ok: true; value: unknown } | { ok: false } {
  try {
    const value: unknown = JSON.parse(text);
    const parsed = { ok: true as const, value };
    return parsed;
  } catch {
    return NOT_PARSED;
  }
}

function rejected(reason: string): { ok: false; reason: string } {
  const outcome = { ok: false as const, reason };
  return outcome;
}

const LOG_TAIL = 200 * 1024;

async function writeLog(file: string, result: ContainerResult, secrets: string[]): Promise<void> {
  const output = redact(`--- stdout ---\n${result.stdout}\n--- stderr ---\n${result.stderr}\n`, secrets);
  const text = `exit code: ${result.exitCode}\ntimed out: ${result.timedOut}\n${output.slice(-LOG_TAIL)}`;
  try {
    await mkdir(dirname(file), { recursive: true, mode: 0o700 });
    await writeFile(file, text, { encoding: 'utf8', mode: 0o600 });
  } catch {
    return;
  }
}

const PROMPTS_INSIDE = rejected('prompts directory is inside the workspace');
const NOT_STARTED = rejected('agent could not be started');
const TIMED_OUT = rejected('agent timed out');
const NOT_JSON = rejected('agent reply is not JSON');
const REPORTED_ERROR = rejected('agent reported an error');
const WRONG_SHAPE = rejected('agent reply has the wrong shape');

export function makeRunAgent(deps: AgentDeps): RunAgent {
  let calls = 0;
  const runAgent: RunAgent = async (request) => {
    if (isInside(request.workspaceDir, deps.promptsDir)) {
      return PROMPTS_INSIDE;
    }
    calls += 1;
    const promptFile = join(deps.promptsDir, `${randomUUID()}.txt`);
    try {
      const jsonSchema = JSON.stringify(z.toJSONSchema(request.schema, { target: 'draft-7' }));
      const toolList = request.tools.join(',');
      await mkdir(deps.promptsDir, { recursive: true });
      await writeFile(promptFile, request.prompt, { encoding: 'utf8', mode: 0o600 });
      const result = await deps.run({
        name: `fg-${deps.runId}-${request.role}-${calls}`,
        image: deps.image,
        workdir: request.workspaceDir,
        command: [
          'claude',
          '-p',
          '--output-format',
          'json',
          '--json-schema',
          jsonSchema,
          '--permission-mode',
          'dontAsk',
          '--allowedTools',
          toolList,
          '--tools',
          toolList,
        ],
        env: { [deps.auth.name]: deps.auth.value },
        timeoutMs: AGENT_TIMEOUT_MS,
        stdinFile: promptFile,
        readOnly: request.readOnly,
      });
      await writeLog(join(deps.logsDir, `${request.role}-${calls}.txt`), result, [deps.auth.value]);
      if (result.timedOut) {
        return TIMED_OUT;
      }
      if (result.exitCode !== 0) {
        const exited = rejected(`agent exited with code ${result.exitCode}`);
        return exited;
      }
      const json = parseJson(result.stdout);
      if (!json.ok) {
        return NOT_JSON;
      }
      const reply = ReplySchema.safeParse(json.value);
      if (!reply.success) {
        return WRONG_SHAPE;
      }
      if (reply.data.is_error || reply.data.subtype !== 'success') {
        return REPORTED_ERROR;
      }
      const parsed = request.schema.safeParse(reply.data.structured_output);
      if (!parsed.success) {
        return WRONG_SHAPE;
      }
      const ok = { ok: true as const, value: parsed.data };
      return ok;
    } catch {
      return NOT_STARTED;
    } finally {
      await rm(promptFile, { force: true }).catch(() => undefined);
    }
  };
  return runAgent;
}
