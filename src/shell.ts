import { spawn } from 'node:child_process';

export type ShellResult = { exitCode: number; output: string; timedOut: boolean };
export type RunShell = (command: string, options: { cwd: string; timeoutMs: number }) => Promise<ShellResult>;

const MAX_OUTPUT = 1_000_000;
const DRAIN_GRACE_MS = 500;
const WITHHELD = new Set(['FORGE_TOKEN', 'CLAUDE_CODE_OAUTH_TOKEN', 'ANTHROPIC_API_KEY']);

function childEnvironment(): NodeJS.ProcessEnv {
  const kept = Object.entries(process.env).filter(([name]) => !WITHHELD.has(name));
  const env = Object.fromEntries(kept);
  return env;
}

export const runShell: RunShell = (command, options) => {
  const promise = new Promise<ShellResult>((resolve) => {
    let output = '';
    let timedOut = false;
    let settled = false;
    let grace: NodeJS.Timeout | undefined;
    const child = spawn('sh', ['-c', command], {
      cwd: options.cwd,
      env: childEnvironment(),
      detached: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    const finish = (exitCode: number) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      clearTimeout(grace);
      child.stdout.destroy();
      child.stderr.destroy();
      const result: ShellResult = { exitCode, output, timedOut };
      resolve(result);
    };
    const collect = (chunk: Buffer) => {
      output = (output + chunk.toString('utf8')).slice(-MAX_OUTPUT);
    };
    const timer = setTimeout(() => {
      timedOut = true;
      try {
        process.kill(-(child.pid as number), 'SIGKILL');
      } catch {
        child.kill('SIGKILL');
      }
      finish(1);
    }, options.timeoutMs);
    child.stdout.on('data', collect);
    child.stderr.on('data', collect);
    child.on('error', (error) => {
      output += error.message;
      finish(127);
    });
    child.on('exit', (code) => {
      clearTimeout(timer);
      grace = setTimeout(() => finish(code ?? 1), DRAIN_GRACE_MS);
    });
    child.on('close', (code) => {
      finish(code ?? 1);
    });
  });
  return promise;
};
