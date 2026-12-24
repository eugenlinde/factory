import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { main } from '../src/cli.js';
import type { Env } from '../src/config.js';
import type { ContainerRequest, ContainerResult } from '../src/container.js';
import type { RunShell } from '../src/shell.js';
import { realParts, wireStages } from '../src/wire.js';
import type { Parts } from '../src/wire.js';
import { openWorkspace } from '../src/workspace.js';

const FORGE_TOKEN = 'forge-secret-token-1234';
const CLAUDE_TOKEN = 'claude-secret-token-5678';
const REPO = 'owner/name';
const API = `/api/v1/repos/${REPO}`;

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

type Pull = { number: number; branch: string; merged: boolean; mergedHead: string };
type Merge = { pull: number; body: Record<string, unknown> };

let root: string;
let remoteDir: string;
let dataDir: string;
let server: Server;
let forgeUrl: string;
let pulls: Pull[];
let merges: Merge[];
let opened: Record<string, unknown>[];
let lines: string[];
let reviewFailures: number;
let deployFails: boolean;
let builds: number;

function seedRemote(): void {
  git(root, 'init', '--bare', '-q', '-b', 'main', remoteDir);
  const seed = path.join(root, 'seed');
  git(root, 'clone', '-q', remoteDir, seed);
  git(seed, 'checkout', '-q', '-b', 'main');
  mkdirSync(path.join(seed, '.factory'));
  mkdirSync(path.join(seed, 'src'));
  const graph = { checks: [{ name: 'test', command: 'true' }], writablePaths: ['src'], requiredChecks: ['ci/test'], deploy: { command: './deploy.sh' } };
  writeFileSync(path.join(seed, '.factory/graph.json'), JSON.stringify(graph));
  writeFileSync(path.join(seed, 'src/a.txt'), 'a\n');
  writeFileSync(path.join(seed, '.gitignore'), 'node_modules/\n');
  git(seed, 'add', '-A');
  git(seed, 'commit', '-q', '-m', 'seed');
  git(seed, 'push', '-q', 'origin', 'main');
}

function remoteRef(ref: string): string {
  const sha = git(remoteDir, 'rev-parse', ref).trim();
  return sha;
}

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text;
}

function answer(response: ServerResponse, status: number, body: unknown): void {
  response.statusCode = status;
  response.setHeader('content-type', 'application/json');
  response.end(JSON.stringify(body));
}

function pullView(pull: Pull): Record<string, unknown> {
  const head = pull.merged ? pull.mergedHead : remoteRef(`refs/heads/${pull.branch}`);
  const view = { number: pull.number, merged: pull.merged, mergeable: !pull.merged, head: { ref: pull.branch, sha: head }, base: { ref: 'main' } };
  return view;
}

async function forgeStub(request: IncomingMessage, response: ServerResponse): Promise<void> {
  const body = await readBody(request);
  const method = request.method ?? '';
  const url = request.url ?? '';
  if (request.headers.authorization !== `token ${FORGE_TOKEN}`) {
    answer(response, 401, { message: 'no token' });
    return;
  }
  if (method === 'GET' && url.startsWith(`${API}/pulls?state=open`)) {
    const page = new URL(url, 'http://stub').searchParams.get('page');
    const open = pulls.filter((pull) => !pull.merged);
    const listed = page === '1' ? open.map(pullView) : [];
    answer(response, 200, listed);
    return;
  }
  if (method === 'POST' && url === `${API}/pulls`) {
    const sent = JSON.parse(body) as Record<string, unknown>;
    opened.push(sent);
    const pull: Pull = { number: pulls.length + 1, branch: String(sent.head), merged: false, mergedHead: '' };
    pulls.push(pull);
    answer(response, 201, { number: pull.number });
    return;
  }
  const single = url.match(/^\/api\/v1\/repos\/owner\/name\/pulls\/(\d+)(\/merge)?$/);
  const pull = single === null ? undefined : pulls.find((entry) => entry.number === Number(single[1]));
  if (pull !== undefined && single?.[2] === '/merge' && method === 'POST') {
    const sent = JSON.parse(body) as Record<string, unknown>;
    merges.push({ pull: pull.number, body: sent });
    git(remoteDir, 'update-ref', 'refs/heads/main', String(sent.head_commit_id));
    pull.merged = true;
    pull.mergedHead = String(sent.head_commit_id);
    answer(response, 200, {});
    return;
  }
  if (pull !== undefined && method === 'PATCH') {
    answer(response, 201, {});
    return;
  }
  if (pull !== undefined && method === 'GET') {
    answer(response, 200, pullView(pull));
    return;
  }
  if (method === 'GET' && url.startsWith(`${API}/commits/`)) {
    answer(response, 200, { state: 'success', statuses: [{ context: 'ci/test', status: 'success' }] });
    return;
  }
  answer(response, 404, { message: 'not found' });
}

function reply(structured: unknown): ContainerResult {
  const stdout = JSON.stringify({ is_error: false, subtype: 'success', structured_output: structured });
  const result = { exitCode: 0, stdout, stderr: '', timedOut: false };
  return result;
}

const requirement = { summary: 'Add a feature file', criteria: ['src/feature.txt exists'], assumed: [] };

const runContainer = async (request: ContainerRequest): Promise<ContainerResult> => {
  const role = request.name.split('-')[2];
  if (role === 'gate') {
    const gated = reply({ verdict: 'green', kind: 'ready', questions: [], reason: '', requirement });
    return gated;
  }
  if (role === 'build') {
    builds += 1;
    writeFileSync(path.join(request.workdir, 'src/feature.txt'), `feature ${builds}\n`);
    const dependency = path.join(request.workdir, 'node_modules/pkg/.github');
    mkdirSync(dependency, { recursive: true });
    writeFileSync(path.join(dependency, 'FUNDING.yml'), 'x\n');
    const built = reply({ summary: 'added the feature file' });
    return built;
  }
  if (role === 'review') {
    if (reviewFailures > 0) {
      reviewFailures -= 1;
      const failed = { exitCode: 1, stdout: '', stderr: 'review crashed', timedOut: false };
      return failed;
    }
    const reviewed = reply({ reviewed: true, summary: 'Read src/feature.txt.', findings: [] });
    return reviewed;
  }
  const checked = { exitCode: 0, stdout: 'ok', stderr: '', timedOut: false };
  return checked;
};

const runShell: RunShell = async () => {
  const result = deployFails ? { exitCode: 1, output: 'host down', timedOut: false } : { exitCode: 0, output: 'deployed', timedOut: false };
  return result;
};

function parts(): Parts {
  const wired: Parts = {
    ...realParts,
    openWorkspace: (runDir, remote, secrets) => openWorkspace(runDir, { url: remoteDir, token: remote.token }, secrets),
    runContainer,
    runShell,
    health: async () => true,
  };
  return wired;
}

function env(): Env {
  const value: Env = {
    forgeUrl,
    forgeToken: FORGE_TOKEN,
    forgeRepo: REPO,
    claudeAuth: { name: 'ANTHROPIC_API_KEY', value: CLAUDE_TOKEN },
    dataDir,
    agentImage: 'factory-graph-agent',
  };
  return value;
}

function cli(argv: string[]): Promise<number> {
  const code = main(argv, {
    dataDir,
    env: { FORGE_TOKEN, ANTHROPIC_API_KEY: CLAUDE_TOKEN },
    print: (line) => lines.push(line),
    stages: (runId) => wireStages(env(), runId, { dataDir, parts: parts() }),
  });
  return code;
}

function runIdOf(): string {
  const line = lines.find((entry) => entry.startsWith('run '));
  const id = line?.slice(4) ?? '';
  return id;
}

beforeEach(async () => {
  root = mkdtempSync(path.join(tmpdir(), 'e2e-test-'));
  remoteDir = path.join(root, 'remote.git');
  dataDir = path.join(root, 'data');
  seedRemote();
  pulls = [];
  merges = [];
  opened = [];
  lines = [];
  reviewFailures = 0;
  deployFails = false;
  builds = 0;
  server = createServer((request, response) => {
    void forgeStub(request, response);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  forgeUrl = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
  rmSync(root, { recursive: true, force: true });
});

describe('end to end', () => {
  it('a clean run is done: one commit on main is pushed, a pull is opened and merged at that commit', async () => {
    const main0 = remoteRef('refs/heads/main');
    const code = await cli(['submit', 'add', 'a', 'feature', 'file']);
    expect(code).toBe(0);
    const id = runIdOf();
    expect(lines[lines.length - 1]).toBe(`done ${id} (pull 1)`);
    const branch = `factory/${id}-1`;
    const head = remoteRef(`refs/heads/${branch}`);
    expect(remoteRef(`${head}^`)).toBe(main0);
    const count = git(remoteDir, 'rev-list', '--count', `${main0}..${head}`).trim();
    expect(count).toBe('1');
    const committed = git(remoteDir, 'ls-tree', '-r', '--name-only', head);
    expect(committed).not.toContain('node_modules');
    const dependency = path.join(dataDir, 'runs', id, 'repo', 'node_modules/pkg/.github/FUNDING.yml');
    expect(existsSync(dependency)).toBe(true);
    expect(opened).toHaveLength(1);
    expect(opened[0]).toMatchObject({ head: branch, base: 'main', title: 'Add a feature file' });
    expect(merges).toEqual([{ pull: 1, body: { Do: 'merge', delete_branch_after_merge: true, head_commit_id: head } }]);
    const shown = lines.join('\n');
    expect(shown).not.toContain(FORGE_TOKEN);
    expect(shown).not.toContain(CLAUDE_TOKEN);
  });

  it('a run that pauses in verify is resumed by a second process and is done', async () => {
    reviewFailures = 3;
    const first = await cli(['submit', 'add a feature file']);
    expect(first).toBe(2);
    const id = runIdOf();
    expect(lines).toContain(`paused ${id} at verify (escape)`);
    expect(merges).toEqual([]);
    lines = [];
    const second = await cli(['resume', id, 'try', 'again']);
    expect(second).toBe(0);
    expect(lines[lines.length - 1]).toBe(`done ${id} (pull 1)`);
    expect(opened).toHaveLength(1);
    const head = remoteRef(`refs/heads/factory/${id}-1`);
    expect(merges).toEqual([{ pull: 1, body: { Do: 'merge', delete_branch_after_merge: true, head_commit_id: head } }]);
  });

  it('a deploy that fails after the merge pauses, and resume deploys without merging again', async () => {
    deployFails = true;
    const first = await cli(['submit', 'add a feature file']);
    expect(first).toBe(2);
    const id = runIdOf();
    expect(lines).toContain(`paused ${id} at deploy (escape)`);
    const mergedPulls = merges.map((entry) => entry.pull);
    expect(mergedPulls).toEqual([1, 2]);
    lines = [];
    await cli(['status', id]);
    expect(lines).toContain('undeployed');
    deployFails = false;
    lines = [];
    const second = await cli(['resume', id, 'the host is back']);
    expect(second).toBe(0);
    expect(lines).toContain('deploy done: deployed');
    const mergedAfter = merges.map((entry) => entry.pull);
    expect(mergedAfter).toEqual([1, 2]);
  });
});
