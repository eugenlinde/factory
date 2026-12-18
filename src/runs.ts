import { randomInt } from 'node:crypto';
import { existsSync, rmSync } from 'node:fs';
import { mkdir, open, readdir, readFile, rm } from 'node:fs/promises';
import path from 'node:path';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';

const RUN_ID_PATTERN = /^[a-z0-9]{12}$/;
const PID_PATTERN = /^[1-9][0-9]{0,9}$/;
const SIGNALS: NodeJS.Signals[] = ['SIGINT', 'SIGTERM'];
const SIGNAL_EXIT: Record<string, number> = { SIGINT: 130, SIGTERM: 143 };
const ID_ALPHABET = 'abcdefghijklmnopqrstuvwxyz0123456789';
const ID_LENGTH = 12;

export function isRunId(value: string): boolean {
  const valid = RUN_ID_PATTERN.test(value);
  return valid;
}

export function newRunId(): string {
  let id = '';
  for (let index = 0; index < ID_LENGTH; index += 1) {
    id += ID_ALPHABET.charAt(randomInt(ID_ALPHABET.length));
  }
  return id;
}

export function runDirectory(dataDir: string, id: string): string {
  if (!isRunId(id)) {
    throw new Error('Invalid run id');
  }
  const directory = path.join(dataDir, 'runs', id);
  return directory;
}

export function promptsDirectory(dataDir: string, id: string): string {
  const directory = path.join(runDirectory(dataDir, id), 'prompts');
  return directory;
}

export function logsDirectory(dataDir: string, id: string): string {
  const directory = path.join(runDirectory(dataDir, id), 'logs');
  return directory;
}

function checkpointFile(dataDir: string, id: string): string {
  const file = path.join(runDirectory(dataDir, id), 'checkpoints.sqlite');
  return file;
}

export function runExists(dataDir: string, id: string): boolean {
  const exists = existsSync(checkpointFile(dataDir, id));
  return exists;
}

export async function listRunIds(dataDir: string): Promise<string[]> {
  const names = await readdir(path.join(dataDir, 'runs')).catch(() => [] as string[]);
  const candidates = names.filter(isRunId);
  const ids = candidates.filter((id) => runExists(dataDir, id)).sort();
  return ids;
}

export async function openCheckpointer(dataDir: string, id: string): Promise<SqliteSaver> {
  await mkdir(runDirectory(dataDir, id), { recursive: true, mode: 0o700 });
  const saver = SqliteSaver.fromConnString(checkpointFile(dataDir, id));
  return saver;
}

function isAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
  } catch (error) {
    const gone = (error as NodeJS.ErrnoException).code === 'ESRCH';
    const alive = !gone;
    return alive;
  }
  return true;
}

async function lockContent(file: string): Promise<string | null> {
  const content = await readFile(file, 'utf8').catch(() => null);
  return content;
}

export async function removeStaleLock(file: string, beforeUnlink: () => Promise<void> = async () => undefined): Promise<boolean> {
  const seen = await lockContent(file);
  if (seen === null) {
    return false;
  }
  const text = seen.trim();
  if (!PID_PATTERN.test(text) || isAlive(Number(text))) {
    return false;
  }
  await beforeUnlink();
  const current = await lockContent(file);
  if (current !== seen) {
    return false;
  }
  await rm(file, { force: true });
  return true;
}

async function createLock(file: string, id: string): Promise<void> {
  try {
    const handle = await open(file, 'wx', 0o600);
    await handle.writeFile(`${process.pid}\n`);
    await handle.close();
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`run ${id} is already running`);
    }
    throw error;
  }
}

export async function acquireLock(dataDir: string, id: string): Promise<() => Promise<void>> {
  const directory = runDirectory(dataDir, id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'lock');
  if (existsSync(file)) {
    await removeStaleLock(file);
  }
  await createLock(file, id);
  const onSignal = (signal: NodeJS.Signals): void => {
    rmSync(file, { force: true });
    process.exit(SIGNAL_EXIT[signal] ?? 1);
  };
  for (const signal of SIGNALS) {
    process.on(signal, onSignal);
  }
  const release = async (): Promise<void> => {
    for (const signal of SIGNALS) {
      process.off(signal, onSignal);
    }
    await rm(file, { force: true });
  };
  return release;
}
