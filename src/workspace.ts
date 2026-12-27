import { execFile } from 'node:child_process';
import { lstat, mkdir, rm, stat } from 'node:fs/promises';
import path from 'node:path';
import { parseProjectConfig } from './config.js';
import type { ProjectConfig } from './config.js';
import { redact } from './redact.js';
import type { Finding } from './state.js';

export type Remote = { url: string; token: string };

export type Workspace = {
  dir: string;
  prepare(branch: string): Promise<void>;
  trustedConfig(): Promise<ProjectConfig>;
  refusals(config: ProjectConfig): Promise<Finding[]>;
  isEmpty(): Promise<boolean>;
  commitAndPush(message: string): Promise<string>;
  mergedMain(): Promise<string>;
  snapshot(): Promise<string>;
  reviewCopy(sha: string): Promise<string>;
  changedFiles(): Promise<string[]>;
};

type DiffEntry = {
  status: string;
  oldMode: string;
  newMode: string;
  newSha: string;
  oldPath: string | null;
  path: string;
};

type RunOptions = { auth?: boolean; cwd?: string; bound?: boolean };

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_REFUSALS = 50;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const SYMLINK_MODE = '120000';
const GITLINK_MODE = '160000';
const PROTECTED_DIRS = new Set(['.factory', '.forgejo', '.github', '.claude']);
const PROTECTED_NAMES = new Set(['claude.md', 'claude.local.md', 'agents.md']);
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const URL_PATTERN = /^[^\s-]\S*$/;
const TOKEN_PATTERN = /^\S+$/;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const BASE_REF = 'refs/factory/base';
const SAFE_CONFIG = [
  'core.hooksPath=/dev/null',
  'core.fsmonitor=false',
  'core.excludesFile=/dev/null',
  'core.attributesFile=/dev/null',
  'fetch.recurseSubmodules=false',
  'submodule.recurse=false',
  'diff.ignoreSubmodules=none',
];
const INHERITED_ENV = ['PATH', 'HOME', 'LANG'];
const AUTHOR = { name: 'factory', email: 'factory@forgejo.invalid' };

function normaliseWritable(entry: string): string {
  const normalised = path.posix.normalize(entry);
  const trimmed = normalised.replace(/\/+$/, '');
  return trimmed;
}

function isWritable(file: string, writable: string[]): boolean {
  const inside = writable.some((entry) => file === entry || file.startsWith(`${entry}/`));
  return inside;
}

function isProtected(file: string): boolean {
  const segments = file.toLowerCase().split('/');
  const folders = segments.slice(0, -1);
  const last = segments[segments.length - 1] ?? '';
  const protectedPath = folders.some((segment) => PROTECTED_DIRS.has(segment)) || PROTECTED_NAMES.has(last);
  return protectedPath;
}

function loadsInstructions(entry: string): boolean {
  const rawSegments = entry.toLowerCase().split('/');
  const segments = rawSegments.filter((segment) => segment.length > 0);
  const last = segments[segments.length - 1] ?? '';
  const isFile = !entry.endsWith('/');
  const named = isFile && PROTECTED_NAMES.has(last);
  const loads = named || segments.includes('.claude');
  return loads;
}

function capRefusals(findings: Finding[]): Finding[] {
  if (findings.length <= MAX_REFUSALS) {
    return findings;
  }
  const more = findings.length - MAX_REFUSALS;
  const rest: Finding = {
    source: 'diff',
    rule: 'diff-refused',
    file: null,
    line: null,
    what: `…and ${more} more refused paths`,
    why: 'Only the first refused paths are listed.',
  };
  const capped = [...findings.slice(0, MAX_REFUSALS), rest];
  return capped;
}

function parseRaw(output: string): DiffEntry[] {
  const tokens = output.split('\0');
  const entries: DiffEntry[] = [];
  let index = 0;
  while (index < tokens.length) {
    const header = tokens[index] ?? '';
    if (!header.startsWith(':')) {
      index += 1;
      continue;
    }
    const [oldMode = '', newMode = '', , newSha = '', status = ''] = header.slice(1).split(' ');
    const letter = status.charAt(0);
    const twoPaths = letter === 'R' || letter === 'C';
    const first = tokens[index + 1] ?? '';
    const second = tokens[index + 2] ?? '';
    const entry: DiffEntry = {
      status: letter,
      oldMode,
      newMode,
      newSha,
      oldPath: twoPaths ? first : null,
      path: twoPaths ? second : first,
    };
    entries.push(entry);
    index += twoPaths ? 3 : 2;
  }
  return entries;
}

export function openWorkspace(runDir: string, remote: Remote, secrets: string[]): Workspace {
  if (!URL_PATTERN.test(remote.url)) {
    throw new Error('Invalid remote url');
  }
  if (!TOKEN_PATTERN.test(remote.token)) {
    throw new Error('Invalid remote token');
  }
  const hidden = [remote.token, ...secrets].filter((secret) => secret.length > 0);
  const dir = path.join(runDir, 'repo');
  const gitDir = path.join(runDir, 'git');
  const mainDir = path.join(runDir, 'main');
  const snapshotDir = path.join(runDir, 'snapshot');
  const reviewDir = path.join(runDir, 'review');
  let branch: string | null = null;
  let base: string | null = null;
  let expected: string | null | undefined;

  const inherited = INHERITED_ENV.filter((name) => process.env[name] !== undefined);
  const inheritedEntries = inherited.map((name) => [name, process.env[name] as string]);
  const environment: Record<string, string> = {
    ...Object.fromEntries(inheritedEntries),
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
    GIT_CONFIG_NOSYSTEM: '1',
    GIT_NO_REPLACE_OBJECTS: '1',
    GIT_TERMINAL_PROMPT: '0',
    GIT_AUTHOR_NAME: AUTHOR.name,
    GIT_AUTHOR_EMAIL: AUTHOR.email,
    GIT_COMMITTER_NAME: AUTHOR.name,
    GIT_COMMITTER_EMAIL: AUTHOR.email,
  };

  function execute(args: string[], cwd: string): Promise<Buffer> {
    const settled = new Promise<Buffer>((resolve, reject) => {
      const callback = (error: (Error & { stderr?: Buffer | string }) | null, stdout: Buffer, stderr: Buffer) => {
        if (error) {
          const detail = (stderr.length > 0 ? stderr : Buffer.from(error.message)).toString('utf8');
          const safe = redact(detail, hidden).trim();
          const subcommand = args.find((arg) => !arg.startsWith('-') && !arg.includes('=')) ?? '';
          const failure = new Error(`git ${subcommand} failed: ${safe}`);
          failure.stack = `Error: ${failure.message}`;
          reject(failure);
          return;
        }
        resolve(stdout);
      };
      execFile('git', args, { cwd, env: environment, encoding: 'buffer', maxBuffer: MAX_OUTPUT_BYTES }, callback);
    });
    return settled;
  }

  async function run(args: string[], options: RunOptions = {}): Promise<Buffer> {
    const { auth = false, cwd = dir, bound = true } = options;
    const header = `http.extraHeader=Authorization: token ${remote.token}`;
    const location = bound ? [`--git-dir=${gitDir}`, `--work-tree=${dir}`] : [];
    const prefix = SAFE_CONFIG.flatMap((setting) => ['-c', setting]);
    const authPrefix = auth ? ['-c', header] : [];
    const output = await execute([...location, ...prefix, ...authPrefix, ...args], cwd);
    return output;
  }

  async function text(args: string[], options: RunOptions = {}): Promise<string> {
    const output = await run(args, options);
    const decoded = output.toString('utf8');
    return decoded;
  }

  async function isCloned(): Promise<boolean> {
    const present = await stat(path.join(gitDir, 'HEAD')).then(
      () => true,
      () => false,
    );
    return present;
  }

  async function refSha(ref: string): Promise<string | null> {
    const output = await text(['rev-parse', '--verify', '-q', `${ref}^{commit}`]).catch(() => '');
    const sha = output.trim();
    const found = SHA_PATTERN.test(sha) ? sha : null;
    return found;
  }

  async function recordRemoteState(name: string): Promise<string> {
    const main = await refSha('refs/remotes/origin/main');
    if (main === null) {
      throw new Error('Remote has no main branch');
    }
    await text(['update-ref', BASE_REF, main]);
    base = main;
    expected = await refSha(`refs/remotes/origin/${name}`);
    return main;
  }

  async function pushedSha(name: string): Promise<string | null> {
    if (expected !== undefined) {
      return expected;
    }
    await text(['fetch', '--prune', '--no-recurse-submodules', 'origin'], { auth: true });
    const known = await refSha(`refs/remotes/origin/${name}`);
    expected = known;
    return known;
  }

  async function currentBranch(): Promise<string> {
    if (branch !== null) {
      return branch;
    }
    const head = await text(['symbolic-ref', '--short', 'HEAD']);
    const name = head.trim();
    if (!BRANCH_PATTERN.test(name) || name.includes('..')) {
      throw new Error('Workspace is not prepared');
    }
    branch = name;
    return name;
  }

  async function baseSha(): Promise<string> {
    await currentBranch();
    if (base !== null) {
      return base;
    }
    const recorded = await refSha(BASE_REF);
    if (recorded === null) {
      throw new Error('Workspace is not prepared');
    }
    base = recorded;
    return recorded;
  }

  async function prepare(name: string): Promise<void> {
    if (!BRANCH_PATTERN.test(name) || name.includes('..')) {
      throw new Error('Invalid branch name');
    }
    await mkdir(runDir, { recursive: true });
    const cloned = await isCloned();
    if (cloned) {
      await text(['fetch', '--prune', '--no-recurse-submodules', 'origin'], { auth: true });
    } else {
      await rm(dir, { recursive: true, force: true });
      await rm(gitDir, { recursive: true, force: true });
      await text(['clone', '-q', `--separate-git-dir=${gitDir}`, '--', remote.url, dir], { auth: true, cwd: runDir, bound: false });
    }
    await rm(path.join(dir, '.git'), { recursive: true, force: true });
    const start = await recordRemoteState(name);
    await text(['checkout', '-q', '-f', '-B', name, start]);
    await text(['reset', '-q', '--hard', start]);
    await text(['clean', '-q', '-f', '-f', '-d', '-x']);
    branch = name;
  }

  async function trustedConfig(): Promise<ProjectConfig> {
    const sha = await baseSha();
    const raw = await text(['show', `${sha}:.factory/graph.json`]);
    const config = parseProjectConfig(raw);
    return config;
  }

  async function diffEntries(): Promise<DiffEntry[]> {
    const sha = await baseSha();
    await text(['reset', '-q', sha]);
    await text(['add', '-A']);
    const raw = await text(['diff', '--cached', '--raw', '-z', '-M', '--no-abbrev', '--ignore-submodules=none', sha]);
    const entries = parseRaw(raw);
    return entries;
  }

  async function blobSize(sha: string): Promise<number> {
    const raw = await text(['cat-file', '-s', sha]);
    const size = Number(raw.trim());
    return size;
  }

  async function plantedGit(): Promise<boolean> {
    const planted = await lstat(path.join(dir, '.git')).then(
      () => true,
      () => false,
    );
    return planted;
  }

  async function ignoredFiles(): Promise<string[]> {
    const raw = await text(['ls-files', '-z', '--others', '--ignored', '--exclude-standard', '--directory']);
    const listed = raw.split('\0').filter((entry) => entry.length > 0);
    const holdsOthers = (entry: string): boolean => listed.some((other) => other !== entry && other.startsWith(entry));
    const entries = listed.filter((entry) => !entry.endsWith('/') || !holdsOthers(entry));
    return entries;
  }

  async function refusals(config: ProjectConfig): Promise<Finding[]> {
    const writable = config.writablePaths.map(normaliseWritable);
    const entries = await diffEntries();
    const ignored = await ignoredFiles();
    const findings: Finding[] = [];
    const refuse = (file: string, what: string, why: string): void => {
      const finding: Finding = {
        source: 'diff',
        rule: 'diff-refused',
        file: redact(file, hidden),
        line: null,
        what,
        why,
      };
      findings.push(finding);
    };
    const planted = await plantedGit();
    if (planted) {
      refuse('.git', 'git metadata entry in the work tree', 'A .git file or folder may not be created in the work tree.');
    }
    const hiddenInstructions = ignored.filter(loadsInstructions);
    for (const file of hiddenInstructions) {
      refuse(file, 'ignored instruction file', 'Agent configuration and instruction files may not be created, even when git-ignored.');
    }
    for (const entry of entries) {
      const deleted = entry.status === 'D';
      if (entry.oldPath !== null && !isWritable(entry.oldPath, writable)) {
        refuse(entry.oldPath, 'renamed file outside writablePaths', 'Files outside writablePaths may not be moved or removed.');
      }
      if (!deleted && !isWritable(entry.path, writable)) {
        refuse(entry.path, 'path outside writablePaths', 'Only the project writablePaths may be changed.');
      }
      if (deleted && !isWritable(entry.path, writable)) {
        refuse(entry.path, 'deleted file outside writablePaths', 'Files outside writablePaths may not be removed.');
      }
      const touched = entry.oldPath === null ? [entry.path] : [entry.oldPath, entry.path];
      if (touched.some(isProtected)) {
        refuse(entry.path, 'protected path', 'Factory, workflow, agent configuration and instruction files may not be changed.');
      }
      const modes = [entry.oldMode, entry.newMode];
      if (modes.includes(SYMLINK_MODE)) {
        refuse(entry.path, 'symbolic link', 'Symbolic links may not be committed.');
        continue;
      }
      if (modes.includes(GITLINK_MODE)) {
        refuse(entry.path, 'nested repository', 'Nested repositories and submodules may not be committed.');
        continue;
      }
      if (entry.status !== 'A' && !deleted && entry.oldMode !== entry.newMode) {
        refuse(entry.path, 'file mode change', 'File modes may not be changed.');
      }
      if (deleted) {
        continue;
      }
      const size = await blobSize(entry.newSha);
      if (size > MAX_FILE_BYTES) {
        refuse(entry.path, 'file over 1 MB', 'Files over 1 MB may not be committed.');
        continue;
      }
      const content = await run(['cat-file', 'blob', entry.newSha]);
      const leaksInContent = hidden.some((secret) => content.includes(secret));
      const leaksInPath = hidden.some((secret) => entry.path.includes(secret));
      if (leaksInContent || leaksInPath) {
        refuse(entry.path, 'secret value in the change', 'A token value may not appear in a committed change.');
      }
    }
    const capped = capRefusals(findings);
    return capped;
  }

  async function isEmpty(): Promise<boolean> {
    const sha = await baseSha();
    await text(['reset', '-q', sha]);
    const status = await text(['status', '--porcelain', '--untracked-files=all', '--ignore-submodules=dirty']);
    const empty = status.trim().length === 0;
    return empty;
  }

  async function commitAndPush(message: string): Promise<string> {
    const current = await currentBranch();
    const sha = await baseSha();
    await text(['reset', '-q', sha]);
    await text(['add', '-A']);
    await text(['commit', '-q', '--no-verify', '-m', message]);
    const leased = await pushedSha(current);
    const lease = `--force-with-lease=refs/heads/${current}:${leased ?? ''}`;
    await text(['push', '-q', lease, 'origin', `HEAD:refs/heads/${current}`], { auth: true });
    const head = await text(['rev-parse', 'HEAD']);
    const pushed = head.trim();
    expected = pushed;
    return pushed;
  }

  async function mergedMain(): Promise<string> {
    await rm(mainDir, { recursive: true, force: true });
    await text(['clone', '-q', '--branch', 'main', '--single-branch', '--', remote.url, mainDir], {
      auth: true,
      cwd: runDir,
      bound: false,
    });
    return mainDir;
  }

  async function snapshot(): Promise<string> {
    const sha = await baseSha();
    await text(['reset', '-q', sha]);
    await text(['add', '-A']);
    await rm(snapshotDir, { recursive: true, force: true });
    await mkdir(snapshotDir, { recursive: true });
    await text(['checkout-index', '-a', '-f', `--prefix=${snapshotDir}/`]);
    return snapshotDir;
  }

  async function reviewCopy(sha: string): Promise<string> {
    if (!SHA_PATTERN.test(sha)) {
      throw new Error('Invalid commit sha');
    }
    const head = await text(['rev-parse', '--verify', 'HEAD^{commit}']);
    if (head.trim() !== sha) {
      throw new Error('The commit to review is not the branch head');
    }
    await rm(reviewDir, { recursive: true, force: true });
    await mkdir(reviewDir, { recursive: true });
    const location = [`--git-dir=${gitDir}`, `--work-tree=${reviewDir}`];
    await text([...location, 'restore', `--source=${sha}`, '--worktree', '--', '.'], { bound: false, cwd: reviewDir });
    return reviewDir;
  }

  async function changedFiles(): Promise<string[]> {
    const sha = await baseSha();
    const raw = await text(['diff', '--name-only', '-z', '--no-renames', '--ignore-submodules=none', `${sha}...HEAD`]);
    const files = raw.split('\0').filter((file) => file.length > 0);
    return files;
  }

  const workspace: Workspace = {
    dir,
    prepare,
    trustedConfig,
    refusals,
    isEmpty,
    commitAndPush,
    mergedMain,
    snapshot,
    reviewCopy,
    changedFiles,
  };
  return workspace;
}
