import { execFile } from 'node:child_process';
import { cp, mkdir, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { parseProjectConfig } from './config.js';
import type { ProjectConfig } from './config.js';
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
};

type DiffEntry = {
  status: string;
  oldMode: string;
  newMode: string;
  newSha: string;
  oldPath: string | null;
  path: string;
};

type RunOptions = { auth?: boolean; cwd?: string };

const MAX_FILE_BYTES = 1024 * 1024;
const MAX_OUTPUT_BYTES = 256 * 1024 * 1024;
const SYMLINK_MODE = '120000';
const GITLINK_MODE = '160000';
const PROTECTED_DIRS = new Set(['.factory', '.forgejo', '.github', '.claude']);
const PROTECTED_NAMES = new Set(['claude.md', 'agents.md']);
const BRANCH_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._/-]*$/;
const URL_PATTERN = /^[^\s-]\S*$/;
const TOKEN_PATTERN = /^\S+$/;
const AUTHOR = { name: 'factory', email: 'factory@forgejo.invalid' };

function redact(text: string, secrets: string[]): string {
  let result = text;
  for (const secret of secrets) {
    result = result.split(secret).join('[redacted]');
  }
  return result;
}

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
  const first = segments[0] ?? '';
  const last = segments[segments.length - 1] ?? '';
  const protectedPath = PROTECTED_DIRS.has(first) || PROTECTED_NAMES.has(last);
  return protectedPath;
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
  const mainDir = path.join(runDir, 'main');
  const snapshotDir = path.join(runDir, 'snapshot');
  let branch: string | null = null;

  const environment = {
    ...process.env,
    GIT_CONFIG_GLOBAL: '/dev/null',
    GIT_CONFIG_SYSTEM: '/dev/null',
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
    const { auth = false, cwd = dir } = options;
    const header = `http.extraHeader=Authorization: token ${remote.token}`;
    const prefix = ['-c', 'core.hooksPath=/dev/null', '-c', 'core.fsmonitor=false'];
    const authPrefix = auth ? ['-c', header] : [];
    const output = await execute([...prefix, ...authPrefix, ...args], cwd);
    return output;
  }

  async function text(args: string[], options: RunOptions = {}): Promise<string> {
    const output = await run(args, options);
    const decoded = output.toString('utf8');
    return decoded;
  }

  async function restoreGitConfig(): Promise<void> {
    const gitDir = path.join(dir, '.git');
    const lines = [
      '[core]',
      '\trepositoryformatversion = 0',
      '\tfilemode = true',
      '\tbare = false',
      '\tlogallrefupdates = true',
      '[remote "origin"]',
      `\turl = ${remote.url}`,
      '\tfetch = +refs/heads/*:refs/remotes/origin/*',
      '',
    ];
    await writeFile(path.join(gitDir, 'config'), lines.join('\n'));
    await rm(path.join(gitDir, 'hooks'), { recursive: true, force: true });
  }

  async function inRepo(args: string[], options: RunOptions = {}): Promise<string> {
    await restoreGitConfig();
    const output = await text(args, options);
    return output;
  }

  function requireBranch(): string {
    if (branch === null) {
      throw new Error('Workspace is not prepared');
    }
    return branch;
  }

  async function realign(): Promise<void> {
    const current = requireBranch();
    await inRepo(['symbolic-ref', 'HEAD', `refs/heads/${current}`]);
    await inRepo(['reset', '-q', 'origin/main']);
  }

  async function isCloned(): Promise<boolean> {
    const present = await stat(path.join(dir, '.git')).then(
      () => true,
      () => false,
    );
    return present;
  }

  async function prepare(name: string): Promise<void> {
    if (!BRANCH_PATTERN.test(name) || name.includes('..')) {
      throw new Error('Invalid branch name');
    }
    await mkdir(runDir, { recursive: true });
    const cloned = await isCloned();
    if (cloned) {
      await restoreGitConfig();
      await text(['fetch', '--prune', 'origin'], { auth: true });
    } else {
      await text(['clone', '--', remote.url, dir], { auth: true, cwd: runDir });
      await restoreGitConfig();
    }
    await text(['checkout', '-q', '-f', '-B', name, 'origin/main']);
    await text(['reset', '-q', '--hard', 'origin/main']);
    await text(['clean', '-q', '-f', '-f', '-d', '-x']);
    branch = name;
  }

  async function trustedConfig(): Promise<ProjectConfig> {
    const raw = await inRepo(['show', 'origin/main:.factory/graph.json']);
    const config = parseProjectConfig(raw);
    return config;
  }

  async function diffEntries(): Promise<DiffEntry[]> {
    await realign();
    await inRepo(['add', '-A']);
    const raw = await inRepo(['diff', '--cached', '--raw', '-z', '-M', '--no-abbrev', 'HEAD']);
    const entries = parseRaw(raw);
    return entries;
  }

  async function blobSize(sha: string): Promise<number> {
    const raw = await inRepo(['cat-file', '-s', sha]);
    const size = Number(raw.trim());
    return size;
  }

  async function blobContent(sha: string): Promise<Buffer> {
    await restoreGitConfig();
    const content = await run(['cat-file', 'blob', sha]);
    return content;
  }

  async function refusals(config: ProjectConfig): Promise<Finding[]> {
    const writable = config.writablePaths.map(normaliseWritable);
    const entries = await diffEntries();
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
      const content = await blobContent(entry.newSha);
      const leaksInContent = hidden.some((secret) => content.includes(secret));
      const leaksInPath = hidden.some((secret) => entry.path.includes(secret));
      if (leaksInContent || leaksInPath) {
        refuse(entry.path, 'secret value in the change', 'A token value may not appear in a committed change.');
      }
    }
    return findings;
  }

  async function isEmpty(): Promise<boolean> {
    await realign();
    const status = await inRepo(['status', '--porcelain', '--untracked-files=all']);
    const empty = status.trim().length === 0;
    return empty;
  }

  async function commitAndPush(message: string): Promise<string> {
    const current = requireBranch();
    await realign();
    await inRepo(['add', '-A']);
    await inRepo(['commit', '-q', '--no-verify', '-m', message]);
    await inRepo(['push', '-q', '--force-with-lease', 'origin', `HEAD:refs/heads/${current}`], { auth: true });
    const sha = await inRepo(['rev-parse', 'HEAD']);
    const trimmed = sha.trim();
    return trimmed;
  }

  async function mergedMain(): Promise<string> {
    await rm(mainDir, { recursive: true, force: true });
    await text(['clone', '-q', '--branch', 'main', '--single-branch', '--', remote.url, mainDir], { auth: true, cwd: runDir });
    return mainDir;
  }

  async function snapshot(): Promise<string> {
    await rm(snapshotDir, { recursive: true, force: true });
    const withoutGit = (source: string): boolean => path.basename(source) !== '.git';
    await cp(dir, snapshotDir, { recursive: true, verbatimSymlinks: true, filter: withoutGit });
    return snapshotDir;
  }

  const workspace: Workspace = { dir, prepare, trustedConfig, refusals, isEmpty, commitAndPush, mergedMain, snapshot };
  return workspace;
}
