import { randomInt } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readdir, rm } from 'node:fs/promises';
import path from 'node:path';
import { SqliteSaver } from '@langchain/langgraph-checkpoint-sqlite';

const RUN_ID_PATTERN = /^[a-z0-9]{6,12}$/;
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

export async function acquireLock(dataDir: string, id: string): Promise<() => Promise<void>> {
  const directory = runDirectory(dataDir, id);
  await mkdir(directory, { recursive: true, mode: 0o700 });
  const file = path.join(directory, 'lock');
  let handle;
  try {
    handle = await open(file, 'wx', 0o600);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'EEXIST') {
      throw new Error(`run ${id} is already running`);
    }
    throw error;
  }
  await handle.close();
  const release = () => rm(file, { force: true });
  return release;
}
