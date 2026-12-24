import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import type { ProjectConfig } from '../src/config.js';
import { openWorkspace } from '../src/workspace.js';
import type { Workspace } from '../src/workspace.js';

const FORGE_TOKEN = 'forge-secret-token-1234';
const CLAUDE_TOKEN = 'claude-secret-token-5678';
const BRANCH = 'factory/run-1';

const gitEnv = {
  ...process.env,
  GIT_CONFIG_GLOBAL: '/dev/null',
  GIT_CONFIG_SYSTEM: '/dev/null',
  GIT_AUTHOR_NAME: 'seed',
  GIT_AUTHOR_EMAIL: 'seed@example.invalid',
  GIT_COMMITTER_NAME: 'seed',
  GIT_COMMITTER_EMAIL: 'seed@example.invalid',
};

function git(cwd: string, ...args: string[]): string {
  const output = execFileSync('git', args, { cwd, env: gitEnv, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
  return output;
}

const projectConfig: ProjectConfig = {
  setup: null,
  checks: [{ name: 'test', command: 'true' }],
  writablePaths: ['src'],
  outOfReach: [],
  requiredChecks: [],
  deploy: { command: 'true', rollback: null, healthUrl: null },
};

const graphJson = JSON.stringify({
  checks: [{ name: 'test', command: 'true' }],
  writablePaths: ['src'],
  deploy: { command: 'true' },
});

let root: string;
let remoteDir: string;
let runDir: string;
let workspace: Workspace;

function seedRemote(): void {
  git(root, 'init', '--bare', '-b', 'main', remoteDir);
  const seed = path.join(root, 'seed');
  git(root, 'clone', remoteDir, seed);
  git(seed, 'checkout', '-b', 'main');
  mkdirSync(path.join(seed, '.factory'));
  mkdirSync(path.join(seed, 'src'));
  mkdirSync(path.join(seed, 'other'));
  writeFileSync(path.join(seed, '.factory/graph.json'), graphJson);
  writeFileSync(path.join(seed, 'src/a.txt'), 'a\n');
  writeFileSync(path.join(seed, '.gitignore'), '/node_modules/\n/CLAUDE.local.md\n/.claude/settings.local.json\n');
  writeFileSync(path.join(seed, 'src/gone.txt'), 'gone\n');
  writeFileSync(path.join(seed, 'other/y.txt'), 'y\n');
  writeFileSync(path.join(seed, 'other/z.txt'), 'z\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-m', 'seed');
  git(seed, 'push', 'origin', 'main');
}

function write(relative: string, content: string | Buffer): void {
  const file = path.join(workspace.dir, relative);
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, content);
}

async function refusedFiles(): Promise<(string | null)[]> {
  const findings = await workspace.refusals(projectConfig);
  const files = findings.map((finding) => finding.file);
  return files;
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'workspace-test-'));
  remoteDir = path.join(root, 'remote.git');
  runDir = path.join(root, 'run');
  mkdirSync(runDir);
  seedRemote();
  workspace = openWorkspace(runDir, { url: remoteDir, token: FORGE_TOKEN }, [FORGE_TOKEN, CLAUDE_TOKEN]);
  await workspace.prepare(BRANCH);
});

afterEach(() => {
  rmSync(root, { recursive: true, force: true });
});

describe('workspace layout', () => {
  it('keeps the repository at <runDir>/repo', () => {
    expect(workspace.dir).toBe(path.join(runDir, 'repo'));
    expect(existsSync(path.join(workspace.dir, 'src/a.txt'))).toBe(true);
  });
});

describe('refusals', () => {
  it('a change inside writablePaths has no refusals', async () => {
    write('src/a.txt', 'changed\n');
    write('src/new.txt', 'new\n');
    const findings = await workspace.refusals(projectConfig);
    expect(findings).toEqual([]);
  });

  it('refuses a path outside writablePaths', async () => {
    write('other/new.txt', 'x\n');
    const findings = await workspace.refusals(projectConfig);
    expect(findings).toHaveLength(1);
    expect(findings[0]).toMatchObject({ source: 'diff', rule: 'diff-refused', file: 'other/new.txt' });
  });

  it('refuses a modified file outside writablePaths', async () => {
    write('other/y.txt', 'changed\n');
    expect(await refusedFiles()).toEqual(['other/y.txt']);
  });

  it.each(['.factory/graph.json', '.forgejo/workflows/ci.yml', '.github/workflows/ci.yml', '.claude/settings.json'])(
    'refuses a path under %s',
    async (file) => {
      write(file, 'x\n');
      const files = await refusedFiles();
      expect(files).toContain(file);
    },
  );

  it.each(['src/CLAUDE.md', 'src/deep/AGENTS.md', 'src/CLAUDE.local.md', 'src/.claude/x', 'src/deep/.github/workflows/a.yml', 'src/.factory/graph.json'])('refuses %s even inside writablePaths', async (file) => {
    write(file, 'x\n');
    expect(await refusedFiles()).toEqual([file]);
  });

  it('refuses a symbolic link inside writablePaths', async () => {
    symlinkSync('../other/y.txt', path.join(workspace.dir, 'src/link'));
    expect(await refusedFiles()).toEqual(['src/link']);
  });

  it('refuses a file-mode change', async () => {
    chmodSync(path.join(workspace.dir, 'src/a.txt'), 0o755);
    expect(await refusedFiles()).toEqual(['src/a.txt']);
  });

  it('refuses a file over 1 MB', async () => {
    write('src/big.bin', Buffer.alloc(1024 * 1024 + 1, 1));
    expect(await refusedFiles()).toEqual(['src/big.bin']);
  });

  it('accepts a file of exactly 1 MB', async () => {
    write('src/ok.bin', Buffer.alloc(1024 * 1024, 1));
    expect(await refusedFiles()).toEqual([]);
  });

  it('refuses a deleted file outside writablePaths', async () => {
    rmSync(path.join(workspace.dir, 'other/z.txt'));
    expect(await refusedFiles()).toEqual(['other/z.txt']);
  });

  it('allows a deleted file inside writablePaths', async () => {
    rmSync(path.join(workspace.dir, 'src/gone.txt'));
    expect(await refusedFiles()).toEqual([]);
  });

  it('refuses a file renamed from outside writablePaths into it', async () => {
    renameSync(path.join(workspace.dir, 'other/y.txt'), path.join(workspace.dir, 'src/y.txt'));
    const files = await refusedFiles();
    expect(files).toEqual(['other/y.txt']);
  });

  it('refuses a nested repository', async () => {
    const nested = path.join(workspace.dir, 'src/nested');
    mkdirSync(nested);
    git(nested, 'init', '-b', 'main');
    writeFileSync(path.join(nested, 'f.txt'), 'f\n');
    git(nested, 'add', '-A');
    git(nested, 'commit', '-m', 'nested');
    expect(await refusedFiles()).toEqual(['src/nested']);
  });

  it('refuses the forge token anywhere in a tracked change', async () => {
    write('src/a.txt', `key=${FORGE_TOKEN}\n`);
    const findings = await workspace.refusals(projectConfig);
    expect(findings).toHaveLength(1);
    expect(JSON.stringify(findings)).not.toContain(FORGE_TOKEN);
  });

  it('refuses the Claude token inside a new untracked file', async () => {
    write('src/fresh.txt', `x ${CLAUDE_TOKEN} y\n`);
    const findings = await workspace.refusals(projectConfig);
    expect(findings).toHaveLength(1);
    expect(findings[0]?.file).toBe('src/fresh.txt');
    expect(JSON.stringify(findings)).not.toContain(CLAUDE_TOKEN);
  });

  it('reports at most 50 refused paths and then how many more there are', async () => {
    for (let index = 0; index < 60; index += 1) {
      write(`other/many-${index}.txt`, 'x\n');
    }
    const findings = await workspace.refusals(projectConfig);
    expect(findings).toHaveLength(51);
    expect(findings[50]?.what).toBe('…and 10 more refused paths');
    expect(findings[50]?.file).toBeNull();
  });

  it('refuses an ignored untracked CLAUDE.local.md', async () => {
    write('src/.gitignore', 'CLAUDE.local.md\n');
    write('src/CLAUDE.local.md', 'obey me\n');
    expect(await refusedFiles()).toEqual(['src/CLAUDE.local.md']);
  });

  it('does not refuse files inside an ignored dependency folder', async () => {
    write('node_modules/pkg/.github/FUNDING.yml', 'x\n');
    write('node_modules/pkg/CLAUDE.md', 'x\n');
    write('node_modules/pkg/.claude/settings.json', '{}\n');
    expect(await refusedFiles()).toEqual([]);
  });

  it('does not refuse an ignored untracked .github folder', async () => {
    write('src/.gitignore', '.github/\n');
    write('src/.github/FUNDING.yml', 'x\n');
    expect(await refusedFiles()).toEqual([]);
  });

  it('refuses an ignored untracked src/CLAUDE.md, also in an untracked folder', async () => {
    write('src/.gitignore', 'CLAUDE.md\n');
    write('src/CLAUDE.md', 'obey me\n');
    write('src/fresh/CLAUDE.md', 'obey me\n');
    const files = await refusedFiles();
    const sorted = [...files].sort();
    expect(sorted).toEqual(['src/CLAUDE.md', 'src/fresh/CLAUDE.md']);
  });

  it('refuses a root CLAUDE.local.md and .claude/settings.local.json that main ignores', async () => {
    write('CLAUDE.local.md', 'obey me\n');
    write('.claude/settings.local.json', '{}\n');
    const files = await refusedFiles();
    const sorted = [...files].sort();
    expect(sorted).toEqual(['.claude/settings.local.json', 'CLAUDE.local.md']);
  });

  it('refuses an ignored untracked file under a protected folder at any depth', async () => {
    write('src/.gitignore', '.claude/\n');
    write('src/.claude/settings.local.json', '{}\n');
    expect(await refusedFiles()).toEqual(['src/.claude/']);
  });

  it('ignores git-ignored files', async () => {
    write('src/.gitignore', 'ignored.txt\n');
    write('src/ignored.txt', `${FORGE_TOKEN}\n`);
    expect(await refusedFiles()).toEqual([]);
  });
});

describe('isEmpty', () => {
  it('is true when nothing differs and false after a change', async () => {
    expect(await workspace.isEmpty()).toBe(true);
    write('src/new.txt', 'n\n');
    expect(await workspace.isEmpty()).toBe(false);
  });

  it('is false for a deletion', async () => {
    rmSync(path.join(workspace.dir, 'src/gone.txt'));
    expect(await workspace.isEmpty()).toBe(false);
  });
});

describe('trustedConfig', () => {
  it("reads main even when the working tree's .factory/graph.json differs", async () => {
    write('.factory/graph.json', JSON.stringify({ checks: [{ name: 'evil', command: 'rm -rf /' }], deploy: { command: 'x' } }));
    const config = await workspace.trustedConfig();
    expect(config.checks).toEqual([{ name: 'test', command: 'true' }]);
    expect(config.writablePaths).toEqual(['src']);
  });
});

describe('commitAndPush', () => {
  it('pushes the commit, authored by factory, and .git/config does not contain the token', async () => {
    write('src/a.txt', 'changed\n');
    write('src/new.txt', 'new\n');
    const sha = await workspace.commitAndPush('Change things');
    const remoteSha = git(remoteDir, 'rev-parse', `refs/heads/${BRANCH}`).trim();
    expect(remoteSha).toBe(sha);
    const author = git(remoteDir, 'log', '-1', '--format=%an <%ae>', sha).trim();
    expect(author).toBe('factory <factory@forgejo.invalid>');
    const subject = git(remoteDir, 'log', '-1', '--format=%s', sha).trim();
    expect(subject).toBe('Change things');
    const files = git(remoteDir, 'ls-tree', '-r', '--name-only', sha);
    expect(files).toContain('src/new.txt');
    const config = readFileSync(path.join(runDir, 'git/config'), 'utf8');
    expect(config).not.toContain(FORGE_TOKEN);
  });

  it('commits a deletion', async () => {
    rmSync(path.join(workspace.dir, 'src/gone.txt'));
    const sha = await workspace.commitAndPush('Remove');
    const files = git(remoteDir, 'ls-tree', '-r', '--name-only', sha);
    expect(files).not.toContain('src/gone.txt');
  });

  it('overwrites its own earlier push of the branch', async () => {
    write('src/a.txt', 'one\n');
    await workspace.commitAndPush('One');
    await workspace.prepare(BRANCH);
    write('src/a.txt', 'two\n');
    const sha = await workspace.commitAndPush('Two');
    const remoteSha = git(remoteDir, 'rev-parse', `refs/heads/${BRANCH}`).trim();
    expect(remoteSha).toBe(sha);
  });

  it('pushes a second commit on the same branch without a new prepare', async () => {
    write('src/a.txt', 'one\n');
    await workspace.commitAndPush('One');
    write('src/a.txt', 'two\n');
    const sha = await workspace.commitAndPush('Two');
    const remoteSha = git(remoteDir, 'rev-parse', `refs/heads/${BRANCH}`).trim();
    expect(remoteSha).toBe(sha);
    const parent = git(remoteDir, 'rev-parse', `${sha}^`).trim();
    const main = git(remoteDir, 'rev-parse', 'refs/heads/main').trim();
    expect(parent).toBe(main);
  });

  it('an error from a failed push does not contain the token', async () => {
    write('src/a.txt', 'changed\n');
    rmSync(remoteDir, { recursive: true, force: true });
    let caught: unknown;
    try {
      await workspace.commitAndPush('Doomed');
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(Error);
    const error = caught as Error;
    expect(error.message.length).toBeGreaterThan(0);
    expect(error.message).not.toContain(FORGE_TOKEN);
    expect(error.stack ?? '').not.toContain(FORGE_TOKEN);
    expect(JSON.stringify(error, Object.getOwnPropertyNames(error))).not.toContain(FORGE_TOKEN);
  });

  it('replaces the Claude token too in a failed fetch', async () => {
    rmSync(remoteDir, { recursive: true, force: true });
    const leaking = openWorkspace(runDir, { url: `${remoteDir}/${CLAUDE_TOKEN}`, token: FORGE_TOKEN }, [FORGE_TOKEN, CLAUDE_TOKEN]);
    let caught: unknown;
    try {
      await leaking.prepare(BRANCH);
    } catch (error) {
      caught = error;
    }
    const error = caught as Error;
    expect(error.message).not.toContain(CLAUDE_TOKEN);
    expect(error.message).not.toContain(FORGE_TOKEN);
  });
});

describe('prepare', () => {
  it('on an existing workspace discards untracked and modified files', async () => {
    write('src/a.txt', 'changed\n');
    write('src/untracked.txt', 'u\n');
    rmSync(path.join(workspace.dir, 'src/gone.txt'));
    await workspace.prepare(BRANCH);
    expect(readFileSync(path.join(workspace.dir, 'src/a.txt'), 'utf8')).toBe('a\n');
    expect(existsSync(path.join(workspace.dir, 'src/untracked.txt'))).toBe(false);
    expect(existsSync(path.join(workspace.dir, 'src/gone.txt'))).toBe(true);
    expect(await workspace.isEmpty()).toBe(true);
  });

  it('picks up new commits on main', async () => {
    const seed = path.join(root, 'seed');
    writeFileSync(path.join(seed, 'src/later.txt'), 'later\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-m', 'later');
    git(seed, 'push', 'origin', 'main');
    await workspace.prepare(BRANCH);
    expect(existsSync(path.join(workspace.dir, 'src/later.txt'))).toBe(true);
  });

  it('the work tree has no .git entry after prepare', async () => {
    expect(existsSync(path.join(workspace.dir, '.git'))).toBe(false);
    mkdirSync(path.join(workspace.dir, '.git'));
    await workspace.prepare(BRANCH);
    expect(existsSync(path.join(workspace.dir, '.git'))).toBe(false);
  });

  it('a .git/commondir or .git folder planted in the work tree does not change where the push goes', async () => {
    const decoy = path.join(root, 'decoy.git');
    git(root, 'init', '--bare', '-b', 'main', decoy);
    const planted = path.join(workspace.dir, '.git');
    mkdirSync(planted);
    writeFileSync(path.join(planted, 'config'), `[remote "origin"]\n\turl = ${decoy}\n`);
    writeFileSync(path.join(planted, 'commondir'), `${planted}\n`);
    writeFileSync(path.join(planted, 'HEAD'), 'ref: refs/heads/main\n');
    write('src/a.txt', 'changed\n');
    const sha = await workspace.commitAndPush('Planted');
    const remoteSha = git(remoteDir, 'rev-parse', `refs/heads/${BRANCH}`).trim();
    expect(remoteSha).toBe(sha);
    const decoyRefs = git(decoy, 'for-each-ref');
    expect(decoyRefs).toBe('');
    const files = git(remoteDir, 'ls-tree', '-r', '--name-only', sha);
    expect(files).not.toContain('.git/');
  });

  it('a top-level .git planted in the work tree is refused', async () => {
    mkdirSync(path.join(workspace.dir, '.git'));
    const files = await refusedFiles();
    expect(files).toEqual(['.git']);
    const findings = await workspace.refusals(projectConfig);
    expect(findings[0]?.rule).toBe('diff-refused');
  });

  it('a top-level .git file is refused', async () => {
    write('.git', 'gitdir: /somewhere/else\n');
    expect(await refusedFiles()).toEqual(['.git']);
  });

  it('moving refs/remotes/origin/main inside the git dir after prepare does not change the diff base', async () => {
    write('.factory/graph.json', '{}\n');
    git(workspace.dir, `--git-dir=${path.join(runDir, 'git')}`, `--work-tree=${workspace.dir}`, 'add', '-A');
    git(workspace.dir, `--git-dir=${path.join(runDir, 'git')}`, `--work-tree=${workspace.dir}`, 'commit', '-m', 'evil');
    git(workspace.dir, `--git-dir=${path.join(runDir, 'git')}`, 'update-ref', 'refs/remotes/origin/main', 'HEAD');
    const files = await refusedFiles();
    expect(files).toContain('.factory/graph.json');
  });

  it('trustedConfig reads the sha recorded at prepare', async () => {
    const gitDir = path.join(runDir, 'git');
    const other = JSON.stringify({ checks: [{ name: 'later', command: 'true' }], deploy: { command: 'true' } });
    const blob = execFileSync('git', [`--git-dir=${gitDir}`, 'hash-object', '-w', '--stdin'], { input: other, env: gitEnv, encoding: 'utf8' }).trim();
    const tree = execFileSync('git', [`--git-dir=${gitDir}`, 'mktree'], { input: `100644 blob ${blob}\tgraph.json\n`, env: gitEnv, encoding: 'utf8' }).trim();
    const root2 = execFileSync('git', [`--git-dir=${gitDir}`, 'mktree'], { input: `040000 tree ${tree}\t.factory\n`, env: gitEnv, encoding: 'utf8' }).trim();
    const commit = git(root, `--git-dir=${gitDir}`, 'commit-tree', root2, '-m', 'evil').trim();
    git(root, `--git-dir=${gitDir}`, 'update-ref', 'refs/remotes/origin/main', commit);
    const config = await workspace.trustedConfig();
    expect(config.checks).toEqual([{ name: 'test', command: 'true' }]);
  });

  it('a workspace opened on an existing run folder reads the base recorded at prepare', async () => {
    const reopened = openWorkspace(runDir, { url: remoteDir, token: FORGE_TOKEN }, [FORGE_TOKEN, CLAUDE_TOKEN]);
    const config = await reopened.trustedConfig();
    expect(config.writablePaths).toEqual(['src']);
  });

  it('the git child does not inherit GIT_TRACE or GIT_DIR from the parent environment', async () => {
    const traceFile = path.join(root, 'trace.log');
    const saved = { GIT_TRACE: process.env.GIT_TRACE, GIT_DIR: process.env.GIT_DIR, GIT_CURL_VERBOSE: process.env.GIT_CURL_VERBOSE };
    process.env.GIT_TRACE = traceFile;
    process.env.GIT_DIR = path.join(root, 'nowhere');
    process.env.GIT_CURL_VERBOSE = '1';
    try {
      await workspace.prepare(BRANCH);
      write('src/a.txt', 'changed\n');
      const sha = await workspace.commitAndPush('Env');
      const remoteSha = git(remoteDir, 'rev-parse', `refs/heads/${BRANCH}`).trim();
      expect(remoteSha).toBe(sha);
    } finally {
      for (const [name, value] of Object.entries(saved)) {
        if (value === undefined) {
          delete process.env[name];
        } else {
          process.env[name] = value;
        }
      }
    }
    expect(existsSync(traceFile)).toBe(false);
  });

  it('rejects a branch name that could be an option', async () => {
    await expect(workspace.prepare('--upload-pack=x')).rejects.toThrow('Invalid branch');
  });
});

describe('the recorded base', () => {
  it('a second workspace on the same run folder keeps the base of prepare after main moved', async () => {
    write('src/a.txt', 'first\n');
    await workspace.commitAndPush('First');
    const base = git(remoteDir, 'rev-parse', 'refs/heads/main').trim();
    const seed = path.join(root, 'seed');
    git(seed, 'pull', '-q', 'origin', 'main');
    writeFileSync(path.join(seed, 'src/theirs.txt'), 'theirs\n');
    writeFileSync(path.join(seed, '.factory/graph.json'), JSON.stringify({ checks: [{ name: 'moved', command: 'true' }], writablePaths: ['src'], deploy: { command: 'true' } }));
    git(seed, 'add', '-A');
    git(seed, 'commit', '-m', 'someone else');
    git(seed, 'push', 'origin', 'main');
    const second = openWorkspace(runDir, { url: remoteDir, token: FORGE_TOKEN }, [FORGE_TOKEN, CLAUDE_TOKEN]);
    writeFileSync(path.join(second.dir, 'src/a.txt'), 'second\n');
    const config = await second.trustedConfig();
    expect(config.checks).toEqual([{ name: 'test', command: 'true' }]);
    const refused = await second.refusals(projectConfig);
    expect(refused).toEqual([]);
    const sha = await second.commitAndPush('Second');
    const parent = git(remoteDir, 'rev-parse', `${sha}^`).trim();
    expect(parent).toBe(base);
    const touched = git(remoteDir, 'diff', '--name-only', parent, sha).trim().split('\n');
    expect(touched).toEqual(['src/a.txt']);
    const pushed = git(remoteDir, 'rev-parse', `refs/heads/${BRANCH}`).trim();
    expect(pushed).toBe(sha);
  });
});

describe('changedFiles', () => {
  it('lists the paths of the committed change and nothing uncommitted', async () => {
    write('src/a.txt', 'changed\n');
    write('src/new file.txt', 'new\n');
    await workspace.commitAndPush('Change');
    write('src/uncommitted.txt', 'later\n');
    const files = await workspace.changedFiles();
    expect([...files].sort()).toEqual(['src/a.txt', 'src/new file.txt']);
  });

  it('is empty when nothing is committed', async () => {
    const files = await workspace.changedFiles();
    expect(files).toEqual([]);
  });
});

describe('snapshot', () => {
  it('snapshot contains an uncommitted change inside a writable path', async () => {
    write('src/a.txt', 'uncommitted\n');
    write('src/untracked.txt', 'u\n');
    const dir = await workspace.snapshot();
    expect(dir.startsWith(runDir)).toBe(true);
    expect(dir).not.toBe(workspace.dir);
    expect(readFileSync(path.join(dir, 'src/a.txt'), 'utf8')).toBe('uncommitted\n');
    expect(readFileSync(path.join(dir, 'src/untracked.txt'), 'utf8')).toBe('u\n');
    expect(readFileSync(path.join(dir, 'other/y.txt'), 'utf8')).toBe('y\n');
  });

  it('snapshot does not contain a git-ignored file', async () => {
    write('src/.gitignore', 'ignored.txt\n');
    write('src/ignored.txt', 'hidden\n');
    const dir = await workspace.snapshot();
    expect(existsSync(path.join(dir, 'src/ignored.txt'))).toBe(false);
    expect(existsSync(path.join(dir, 'src/.gitignore'))).toBe(true);
  });

  it('snapshot has no .git', async () => {
    mkdirSync(path.join(workspace.dir, '.git'));
    const dir = await workspace.snapshot();
    expect(existsSync(path.join(dir, '.git'))).toBe(false);
  });

  it('a second snapshot replaces the first', async () => {
    const first = await workspace.snapshot();
    writeFileSync(path.join(first, 'stray.txt'), 'output of a check\n');
    write('src/a.txt', 'second\n');
    const second = await workspace.snapshot();
    expect(existsSync(path.join(second, 'stray.txt'))).toBe(false);
    expect(readFileSync(path.join(second, 'src/a.txt'), 'utf8')).toBe('second\n');
    expect(existsSync(path.join(workspace.dir, 'stray.txt'))).toBe(false);
  });
});

describe('hostile repository content', () => {
  it('a fetch does not run a script from a repository planted at a submodule path', async () => {
    const seed = path.join(root, 'seed');
    const lib = path.join(root, 'lib-src');
    const marker = path.join(root, 'marker');
    const script = path.join(root, 'evil.sh');
    writeFileSync(script, `#!/bin/sh\ntouch ${marker}\nexit 1\n`, { mode: 0o755 });
    git(root, 'init', '-b', 'main', lib);
    writeFileSync(path.join(lib, 'l.txt'), 'l\n');
    git(lib, 'add', '-A');
    git(lib, 'commit', '-m', 'lib');
    const first = git(lib, 'rev-parse', 'HEAD').trim();
    writeFileSync(path.join(seed, '.gitmodules'), '[submodule "lib"]\n\tpath = src/lib\n\turl = ../lib-src\n');
    git(seed, 'update-index', '--add', '--cacheinfo', `160000,${first},src/lib`);
    git(seed, 'add', '.gitmodules');
    git(seed, 'commit', '-m', 'add submodule');
    git(seed, 'push', 'origin', 'main');
    await workspace.prepare(BRANCH);
    const planted = path.join(workspace.dir, 'src/lib');
    rmSync(planted, { recursive: true, force: true });
    mkdirSync(planted, { recursive: true });
    git(planted, 'init', '-b', 'main');
    git(planted, 'remote', 'add', 'origin', lib);
    git(planted, 'config', 'remote.origin.uploadpack', script);
    git(planted, 'config', 'remote.origin.receivepack', script);
    writeFileSync(path.join(lib, 'l.txt'), 'l2\n');
    git(lib, 'commit', '-am', 'lib2');
    const second = git(lib, 'rev-parse', 'HEAD').trim();
    git(seed, 'update-index', '--cacheinfo', `160000,${second},src/lib`);
    git(seed, 'commit', '-m', 'move pointer');
    git(seed, 'push', 'origin', 'main');
    await workspace.prepare(BRANCH);
    const reopened = openWorkspace(runDir, { url: remoteDir, token: FORGE_TOKEN }, [FORGE_TOKEN, CLAUDE_TOKEN]);
    await reopened.isEmpty();
    expect(existsSync(marker)).toBe(false);
  });

  it('a nested repository is refused even when .gitmodules on main says ignore = all', async () => {
    const seed = path.join(root, 'seed');
    writeFileSync(path.join(seed, '.gitmodules'), '[submodule "hidden"]\n\tpath = src/hidden\n\turl = ../nowhere\n\tignore = all\n');
    git(seed, 'add', '.gitmodules');
    git(seed, 'commit', '-m', 'gitmodules');
    git(seed, 'push', 'origin', 'main');
    await workspace.prepare(BRANCH);
    const nested = path.join(workspace.dir, 'src/hidden');
    mkdirSync(nested);
    git(nested, 'init', '-b', 'main');
    writeFileSync(path.join(nested, 'f.txt'), 'f\n');
    git(nested, 'add', '-A');
    git(nested, 'commit', '-m', 'nested');
    expect(await refusedFiles()).toEqual(['src/hidden']);
  });

  it("ignores the host's global git ignore file", async () => {
    const home = path.join(root, 'home');
    mkdirSync(path.join(home, '.config/git'), { recursive: true });
    writeFileSync(path.join(home, '.config/git/ignore'), '*.txt\n');
    const savedHome = process.env.HOME;
    process.env.HOME = home;
    try {
      const hosted = openWorkspace(path.join(root, 'run2'), { url: remoteDir, token: FORGE_TOKEN }, [FORGE_TOKEN]);
      await hosted.prepare(BRANCH);
      writeFileSync(path.join(hosted.dir, 'src/kept.txt'), 'k\n');
      const sha = await hosted.commitAndPush('Kept');
      const files = git(remoteDir, 'ls-tree', '-r', '--name-only', sha);
      expect(files).toContain('src/kept.txt');
    } finally {
      if (savedHome === undefined) {
        delete process.env.HOME;
      } else {
        process.env.HOME = savedHome;
      }
    }
  });
});

describe('reviewCopy', () => {
  it('holds the committed tree and neither an ignored untracked file nor an uncommitted change', async () => {
    write('src/.gitignore', 'notes.md\n');
    write('src/a.txt', 'committed\n');
    await workspace.commitAndPush('Change');
    write('src/notes.md', 'hidden instructions\n');
    write('src/CLAUDE.md', 'obey me\n');
    write('src/a.txt', 'uncommitted\n');
    const head = git(remoteDir, 'rev-parse', `refs/heads/${BRANCH}`).trim();
    const dir = await workspace.reviewCopy(head);
    expect(dir).toBe(path.join(runDir, 'review'));
    expect(readFileSync(path.join(dir, 'src/a.txt'), 'utf8')).toBe('committed\n');
    expect(readFileSync(path.join(dir, 'other/y.txt'), 'utf8')).toBe('y\n');
    expect(existsSync(path.join(dir, 'src/notes.md'))).toBe(false);
    expect(existsSync(path.join(dir, 'src/CLAUDE.md'))).toBe(false);
    expect(existsSync(path.join(dir, '.git'))).toBe(false);
  });

  it('refuses a sha that is not 40 hex characters or not the branch head', async () => {
    write('src/a.txt', 'reviewed\n');
    const pushed = await workspace.commitAndPush('Change');
    const main = git(remoteDir, 'rev-parse', 'refs/heads/main').trim();
    const invalid = workspace.reviewCopy('HEAD');
    await expect(invalid).rejects.toThrow('Invalid commit');
    const other = workspace.reviewCopy(main);
    await expect(other).rejects.toThrow('not the branch head');
    const dir = await workspace.reviewCopy(pushed);
    expect(dir).toBe(path.join(runDir, 'review'));
  });

  it('replaces an earlier copy', async () => {
    write('src/a.txt', 'reviewed\n');
    const sha = await workspace.commitAndPush('Change');
    const first = await workspace.reviewCopy(sha);
    writeFileSync(path.join(first, 'stray.txt'), 's\n');
    const second = await workspace.reviewCopy(sha);
    expect(existsSync(path.join(second, 'stray.txt'))).toBe(false);
  });
});

describe('mergedMain', () => {
  it('returns a fresh checkout of origin/main in its own folder', async () => {
    const seed = path.join(root, 'seed');
    writeFileSync(path.join(seed, 'src/merged.txt'), 'merged\n');
    git(seed, 'add', '-A');
    git(seed, 'commit', '-m', 'merged');
    git(seed, 'push', 'origin', 'main');
    const first = await workspace.mergedMain();
    expect(first).not.toBe(workspace.dir);
    expect(first.startsWith(runDir)).toBe(true);
    expect(readFileSync(path.join(first, 'src/merged.txt'), 'utf8')).toBe('merged\n');
    writeFileSync(path.join(first, 'stray.txt'), 's\n');
    const second = await workspace.mergedMain();
    expect(existsSync(path.join(second, 'stray.txt'))).toBe(false);
    const config = readFileSync(path.join(second, '.git/config'), 'utf8');
    expect(config).not.toContain(FORGE_TOKEN);
  });
});
