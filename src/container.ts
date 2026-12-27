import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';
import { StringDecoder } from 'node:string_decoder';

export type ContainerRequest = {
  name: string;
  image: string;
  workdir: string;
  command: string[];
  env: Record<string, string>;
  timeoutMs: number;
  stdinFile?: string;
  readOnly?: boolean;
};

export type ContainerResult = { exitCode: number; stdout: string; stderr: string; timedOut: boolean };

export type RunContainer = (request: ContainerRequest) => Promise<ContainerResult>;

const NAME_PATTERN = /^fg-[a-z0-9-]+$/;
const ENV_NAME_PATTERN = /^[A-Za-z_][A-Za-z0-9_]*$/;
const WORKDIR_PATTERN = /^\/[^\s:,]*$/;
const IMAGE_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._\/:@-]*$/;
const PASSED_FROM_PARENT = ['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONTEXT', 'DOCKER_CONFIG'];
const OUTPUT_LIMIT = 1_000_000;
const KILL_WAIT_MS = 5000;

export function dockerArgs(request: ContainerRequest): string[] {
  if (!NAME_PATTERN.test(request.name)) {
    throw new Error('Invalid container name');
  }
  if (!IMAGE_PATTERN.test(request.image)) {
    throw new Error('Invalid container image');
  }
  if (!WORKDIR_PATTERN.test(request.workdir)) {
    throw new Error('Invalid container workdir');
  }
  const envNames = Object.keys(request.env);
  if (!envNames.every((name) => ENV_NAME_PATTERN.test(name))) {
    throw new Error('Invalid environment name');
  }
  const envArgs = envNames.flatMap((name) => ['-e', name]);
  const interactive = request.stdinFile === undefined ? [] : ['-i'];
  const mount = request.readOnly === true ? `${request.workdir}:/work:ro` : `${request.workdir}:/work`;
  const args = [
    'run',
    '--rm',
    ...interactive,
    '--name',
    request.name,
    '-v',
    mount,
    '-w',
    '/work',
    ...envArgs,
    request.image,
    ...request.command,
  ];
  return args;
}

function childEnvironment(env: Record<string, string>): Record<string, string> {
  const inherited: Record<string, string> = {};
  for (const name of PASSED_FROM_PARENT) {
    const value = process.env[name];
    if (value !== undefined) {
      inherited[name] = value;
    }
  }
  const merged = { ...inherited, ...env };
  return merged;
}

function appendTail(current: string, chunk: string): string {
  const joined = current + chunk;
  const tail = joined.length > OUTPUT_LIMIT ? joined.slice(joined.length - OUTPUT_LIMIT) : joined;
  return tail;
}

function killContainer(name: string): Promise<void> {
  const done = new Promise<void>((resolve) => {
    const killer = spawn('docker', ['kill', name], { stdio: 'ignore', env: childEnvironment({}) });
    const finish = (): void => {
      clearTimeout(timer);
      resolve();
    };
    const timer = setTimeout(() => {
      killer.kill('SIGKILL');
      finish();
    }, KILL_WAIT_MS);
    killer.on('error', finish);
    killer.on('close', finish);
  });
  return done;
}

export const runContainer: RunContainer = async (request) => {
  const args = dockerArgs(request);
  const input = request.stdinFile === undefined ? null : await readFile(request.stdinFile);
  const result = await new Promise<ContainerResult>((resolve) => {
    const child = spawn('docker', args, {
      stdio: [input === null ? 'ignore' : 'pipe', 'pipe', 'pipe'],
      env: childEnvironment(request.env),
    });
    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;
    const outDecoder = new StringDecoder('utf8');
    const errDecoder = new StringDecoder('utf8');
    const finish = (exitCode: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      stdout = appendTail(stdout, outDecoder.end());
      stderr = appendTail(stderr, errDecoder.end());
      resolve({ exitCode, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void killContainer(request.name);
      child.kill('SIGKILL');
    }, request.timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendTail(stdout, outDecoder.write(chunk));
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendTail(stderr, errDecoder.write(chunk));
    });
    if (input !== null && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    }
    child.on('error', (error) => {
      stderr = appendTail(stderr, error.message);
      finish(127);
    });
    child.on('close', (code) => {
      const exitCode = code ?? 137;
      if (!timedOut) {
        finish(exitCode);
        return;
      }
      void killContainer(request.name).then(() => finish(exitCode));
    });
  });
  return result;
};

export type RunDocker = (args: string[]) => Promise<{ exitCode: number; stdout: string }>;

const RUN_ID_PATTERN = /^[a-z0-9]{12}$/;
const CONTAINER_ID_PATTERN = /^[0-9a-f]{12,64}$/;
const DOCKER_CLEANUP_TIMEOUT_MS = 30_000;

export const runDocker: RunDocker = (args) => {
  const result = new Promise<{ exitCode: number; stdout: string }>((resolve) => {
    const child = spawn('docker', args, { stdio: ['ignore', 'pipe', 'ignore'], env: childEnvironment({}) });
    let stdout = '';
    const timer = setTimeout(() => child.kill('SIGKILL'), DOCKER_CLEANUP_TIMEOUT_MS);
    const decoder = new StringDecoder('utf8');
    child.stdout.on('data', (chunk: Buffer) => {
      stdout = appendTail(stdout, decoder.write(chunk));
    });
    child.on('error', () => {
      clearTimeout(timer);
      resolve({ exitCode: 127, stdout: '' });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({ exitCode: code ?? 1, stdout });
    });
  });
  return result;
};

export async function removeContainers(runId: string, docker: RunDocker = runDocker): Promise<void> {
  if (!RUN_ID_PATTERN.test(runId)) {
    throw new Error('Invalid run id');
  }
  try {
    const listed = await docker(['ps', '-aq', '--filter', `name=^fg-${runId}-`]);
    const lines = listed.stdout.split('\n');
    const ids = lines.map((line) => line.trim()).filter((id) => CONTAINER_ID_PATTERN.test(id));
    if (listed.exitCode !== 0 || ids.length === 0) {
      return;
    }
    await docker(['rm', '-f', ...ids]);
  } catch {
    return;
  }
}
