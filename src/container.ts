import { spawn } from 'node:child_process';
import { readFile } from 'node:fs/promises';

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

function appendTail(current: string, chunk: Buffer): string {
  const joined = current + chunk.toString('utf8');
  const tail = joined.length > OUTPUT_LIMIT ? joined.slice(joined.length - OUTPUT_LIMIT) : joined;
  return tail;
}

function killContainer(name: string): Promise<void> {
  const done = new Promise<void>((resolve) => {
    const killer = spawn('docker', ['kill', name], { stdio: 'ignore', env: childEnvironment({}) });
    killer.on('error', () => resolve());
    killer.on('close', () => resolve());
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
    const finish = (exitCode: number): void => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      resolve({ exitCode, stdout, stderr, timedOut });
    };
    const timer = setTimeout(() => {
      timedOut = true;
      void killContainer(request.name);
      child.kill('SIGKILL');
    }, request.timeoutMs);
    child.stdout?.on('data', (chunk: Buffer) => {
      stdout = appendTail(stdout, chunk);
    });
    child.stderr?.on('data', (chunk: Buffer) => {
      stderr = appendTail(stderr, chunk);
    });
    if (input !== null && child.stdin) {
      child.stdin.on('error', () => undefined);
      child.stdin.end(input);
    }
    child.on('error', (error) => {
      stderr = appendTail(stderr, Buffer.from(error.message));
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
