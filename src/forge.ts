import type { Env } from './config.js';
import { REQUEST_TIMEOUT_MS } from './limits.js';

export type CiState = 'pending' | 'success' | 'failure';
export type CiFailure = { context: string; description: string; targetUrl: string };

export type Forge = {
  openPull(input: { branch: string; title: string; body: string }): Promise<number>;
  setPullBody(pull: number, body: string): Promise<void>;
  ciState(sha: string, required: string[]): Promise<{ state: CiState; failed: CiFailure[] }>;
  mergeable(pull: number): Promise<boolean>;
  merge(pull: number, sha: string): Promise<{ merged: boolean; reason: string }>;
  pull(pull: number): Promise<PullState>;
};

export type PullState = { merged: boolean; headSha: string };

type Reply = { status: number; json: unknown };
type ContextStatus = { status: string; description: string; targetUrl: string };

const PULL_PAGE_SIZE = 50;
const MAX_PULL_PAGES = 100;
const MESSAGE_LENGTH = 300;
const SHA_PATTERN = /^[0-9a-f]{40}$/;
const BRANCH_PATTERN = /^[A-Za-z0-9._/-]+$/;

function checkPull(pull: number): void {
  if (!Number.isInteger(pull) || pull <= 0) {
    throw new Error('Invalid pull number');
  }
}

function checkBranch(branch: string): void {
  if (!BRANCH_PATTERN.test(branch)) {
    throw new Error('Invalid branch name');
  }
}

function checkSha(sha: string): void {
  if (!SHA_PATTERN.test(sha)) {
    throw new Error('Invalid commit sha');
  }
}

function asRecord(value: unknown): Record<string, unknown> {
  const isRecord = typeof value === 'object' && value !== null && !Array.isArray(value);
  if (!isRecord) {
    throw new Error('Unexpected forge response');
  }
  const record = value as Record<string, unknown>;
  return record;
}

function asArray(value: unknown): unknown[] {
  if (!Array.isArray(value)) {
    throw new Error('Unexpected forge response');
  }
  return value;
}

function pullNumber(value: unknown): number {
  const record = asRecord(value);
  const number = record.number;
  if (typeof number !== 'number' || !Number.isInteger(number) || number <= 0) {
    throw new Error('Unexpected forge response');
  }
  return number;
}

function optionalText(value: unknown): string {
  const text = typeof value === 'string' ? value : '';
  return text;
}

function newestStatuses(statuses: unknown[]): Map<string, ContextStatus> {
  const newest = new Map<string, ContextStatus>();
  for (const entry of statuses) {
    const record = asRecord(entry);
    const context = record.context;
    const status = record.status;
    if (typeof context === 'string' && typeof status === 'string' && !newest.has(context)) {
      newest.set(context, { status, description: optionalText(record.description), targetUrl: optionalText(record.target_url) });
    }
  }
  return newest;
}

function forgeMessage(json: unknown): string {
  const isRecord = typeof json === 'object' && json !== null && !Array.isArray(json);
  const raw = isRecord ? optionalText((json as Record<string, unknown>).message) : '';
  const collapsed = raw.replace(/\s+/g, ' ').trim();
  const message = collapsed.slice(0, MESSAGE_LENGTH);
  return message;
}

export function makeForge(env: Pick<Env, 'forgeUrl' | 'forgeToken' | 'forgeRepo'>): Forge {
  const base = `${env.forgeUrl}/api/v1/repos/${env.forgeRepo}`;

  async function request(method: string, path: string, body?: unknown): Promise<Reply> {
    const headers: Record<string, string> = { Authorization: `token ${env.forgeToken}` };
    const init: RequestInit = { method, headers, signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS) };
    if (body !== undefined) {
      headers['Content-Type'] = 'application/json';
      init.body = JSON.stringify(body);
    }
    let response: Response;
    try {
      response = await fetch(`${base}${path}`, init);
    } catch {
      throw new Error(`Forge request failed: ${method} ${path}`);
    }
    const text = await response.text().catch(() => '');
    let json: unknown = null;
    if (text !== '') {
      try {
        json = JSON.parse(text);
      } catch {
        json = null;
      }
    }
    const reply: Reply = { status: response.status, json };
    return reply;
  }

  function expectOk(reply: Reply, method: string, path: string): unknown {
    if (reply.status < 200 || reply.status > 299) {
      throw new Error(`Forge request failed: ${method} ${path} returned ${reply.status}`);
    }
    return reply.json;
  }

  async function findOpenPull(branch: string): Promise<number | null> {
    for (let page = 1; page <= MAX_PULL_PAGES; page += 1) {
      const path = `/pulls?state=open&limit=${PULL_PAGE_SIZE}&page=${page}`;
      const reply = await request('GET', path);
      const pulls = asArray(expectOk(reply, 'GET', path));
      for (const entry of pulls) {
        const pull = asRecord(entry);
        const head = asRecord(pull.head);
        const target = asRecord(pull.base);
        if (head.ref === branch && target.ref === 'main') {
          const found = pullNumber(pull);
          return found;
        }
      }
      if (pulls.length === 0) {
        return null;
      }
    }
    return null;
  }

  async function openPull(input: { branch: string; title: string; body: string }): Promise<number> {
    checkBranch(input.branch);
    const existing = await findOpenPull(input.branch);
    if (existing !== null) {
      return existing;
    }
    const payload = { head: input.branch, base: 'main', title: input.title, body: input.body };
    const reply = await request('POST', '/pulls', payload);
    if (reply.status === 409) {
      const raced = await findOpenPull(input.branch);
      if (raced === null) {
        throw new Error('Forge request failed: POST /pulls returned 409');
      }
      return raced;
    }
    const created = pullNumber(expectOk(reply, 'POST', '/pulls'));
    return created;
  }

  async function setPullBody(pull: number, body: string): Promise<void> {
    checkPull(pull);
    const path = `/pulls/${pull}`;
    const reply = await request('PATCH', path, { body });
    expectOk(reply, 'PATCH', path);
  }

  async function ciState(sha: string, required: string[]): Promise<{ state: CiState; failed: CiFailure[] }> {
    checkSha(sha);
    const path = `/commits/${sha}/status`;
    const reply = await request('GET', path);
    const combined = asRecord(expectOk(reply, 'GET', path));
    const statuses = asArray(combined.statuses ?? []);
    const newest = newestStatuses(statuses);
    const failed: CiFailure[] = [];
    for (const context of required) {
      const found = newest.get(context);
      if (found !== undefined && (found.status === 'failure' || found.status === 'error')) {
        failed.push({ context, description: found.description, targetUrl: found.targetUrl });
      }
    }
    const allSuccess = required.every((context) => newest.get(context)?.status === 'success');
    let state: CiState = 'pending';
    if (failed.length > 0) {
      state = 'failure';
    } else if (allSuccess) {
      state = 'success';
    }
    const result = { state, failed };
    return result;
  }

  async function mergeable(pull: number): Promise<boolean> {
    checkPull(pull);
    const path = `/pulls/${pull}`;
    const reply = await request('GET', path);
    const record = asRecord(expectOk(reply, 'GET', path));
    const can = record.mergeable === true;
    return can;
  }

  async function merge(pull: number, sha: string): Promise<{ merged: boolean; reason: string }> {
    checkPull(pull);
    checkSha(sha);
    const path = `/pulls/${pull}/merge`;
    const reply = await request('POST', path, { Do: 'merge', delete_branch_after_merge: true, head_commit_id: sha });
    if (reply.status === 405 || reply.status === 409) {
      const message = forgeMessage(reply.json);
      const detail = message.length === 0 ? '' : `: ${message}`;
      const refused = { merged: false, reason: `Merge refused with HTTP ${reply.status}${detail}` };
      return refused;
    }
    expectOk(reply, 'POST', path);
    const done = { merged: true, reason: '' };
    return done;
  }

  async function pull(number: number): Promise<PullState> {
    checkPull(number);
    const path = `/pulls/${number}`;
    const reply = await request('GET', path);
    const record = asRecord(expectOk(reply, 'GET', path));
    const head = asRecord(record.head);
    const sha = head.sha;
    if (typeof sha !== 'string' || !SHA_PATTERN.test(sha)) {
      throw new Error('Unexpected forge response');
    }
    const state: PullState = { merged: record.merged === true, headSha: sha };
    return state;
  }

  const forge: Forge = { openPull, setPullBody, ciState, mergeable, merge, pull };
  return forge;
}
