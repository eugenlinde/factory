import { createServer, type IncomingMessage, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { makeForge } from '../src/forge.js';

type Seen = { method: string; url: string; auth: string | undefined; body: string };
type Answer = { status: number; body?: unknown };

const TOKEN = 'secret-token-123';
const SHA = 'a'.repeat(40);
const REPO = 'owner/name';
const API = `/api/v1/repos/${REPO}`;

let server: Server;
let seen: Seen[];
let answers: Record<string, Answer | Answer[]>;
let url: string;

async function readBody(request: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of request) {
    chunks.push(chunk as Buffer);
  }
  const text = Buffer.concat(chunks).toString('utf8');
  return text;
}

beforeEach(async () => {
  seen = [];
  answers = {};
  server = createServer(async (request, response) => {
    const body = await readBody(request);
    const method = request.method ?? '';
    const path = request.url ?? '';
    seen.push({ method, url: path, auth: request.headers.authorization, body });
    const configured = answers[`${method} ${path}`] ?? { status: 404 };
    const answer = Array.isArray(configured) ? (configured.shift() ?? { status: 404 }) : configured;
    response.statusCode = answer.status;
    response.setHeader('content-type', 'application/json');
    const payload = answer.body === undefined ? '' : JSON.stringify(answer.body);
    response.end(payload);
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  url = `http://127.0.0.1:${port}`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

const forge = () => makeForge({ forgeUrl: url, forgeToken: TOKEN, forgeRepo: REPO });

describe('openPull', () => {
  it('creates a pull and sends the token', async () => {
    answers[`GET ${API}/pulls?state=open&limit=50&page=1`] = { status: 200, body: [] };
    answers[`POST ${API}/pulls`] = { status: 201, body: { number: 7 } };
    const number = await forge().openPull({ branch: 'factory/x', title: 'T', body: 'B' });
    expect(number).toBe(7);
    const post = seen.find((entry) => entry.method === 'POST');
    const sent = JSON.parse(post?.body ?? '');
    expect(sent).toEqual({ head: 'factory/x', base: 'main', title: 'T', body: 'B' });
    expect(post?.auth).toBe(`token ${TOKEN}`);
  });

  it('returns the existing pull for the branch', async () => {
    answers[`GET ${API}/pulls?state=open&limit=50&page=1`] = {
      status: 200,
      body: [
        { number: 3, base: { ref: 'main' }, head: { ref: 'other' } },
        { number: 4, base: { ref: 'main' }, head: { ref: 'factory/x' } },
      ],
    };
    const number = await forge().openPull({ branch: 'factory/x', title: 'T', body: 'B' });
    expect(number).toBe(4);
    expect(seen.some((entry) => entry.method === 'POST')).toBe(false);
  });

  it('finds the existing pull on the second page', async () => {
    const full = Array.from({ length: 50 }, (_, index) => ({
      number: index + 100,
      base: { ref: 'main' },
      head: { ref: `b${index}` },
    }));
    answers[`GET ${API}/pulls?state=open&limit=50&page=1`] = { status: 200, body: full };
    answers[`GET ${API}/pulls?state=open&limit=50&page=2`] = {
      status: 200,
      body: [{ number: 9, base: { ref: 'main' }, head: { ref: 'factory/x' } }],
    };
    const number = await forge().openPull({ branch: 'factory/x', title: 'T', body: 'B' });
    expect(number).toBe(9);
    expect(seen.some((entry) => entry.method === 'POST')).toBe(false);
  });

  it('reads the next page after a short page and stops only on an empty one', async () => {
    answers[`GET ${API}/pulls?state=open&limit=50&page=1`] = { status: 200, body: [{ number: 3, base: { ref: 'main' }, head: { ref: 'other' } }] };
    answers[`GET ${API}/pulls?state=open&limit=50&page=2`] = {
      status: 200,
      body: [{ number: 9, base: { ref: 'main' }, head: { ref: 'factory/x' } }],
    };
    const number = await forge().openPull({ branch: 'factory/x', title: 'T', body: 'B' });
    expect(number).toBe(9);
    answers[`GET ${API}/pulls?state=open&limit=50&page=1`] = { status: 200, body: [{ number: 3, base: { ref: 'main' }, head: { ref: 'other' } }] };
    answers[`GET ${API}/pulls?state=open&limit=50&page=2`] = { status: 200, body: [] };
    answers[`POST ${API}/pulls`] = { status: 201, body: { number: 10 } };
    const created = await forge().openPull({ branch: 'factory/y', title: 'T', body: 'B' });
    expect(created).toBe(10);
  });

  it('returns the existing pull when the forge answers 409 to the POST', async () => {
    const first = `GET ${API}/pulls?state=open&limit=50&page=1`;
    answers[first] = [
      { status: 200, body: [] },
      { status: 200, body: [{ number: 12, base: { ref: 'main' }, head: { ref: 'factory/x' } }] },
    ];
    answers[`POST ${API}/pulls`] = { status: 409, body: {} };
    const number = await forge().openPull({ branch: 'factory/x', title: 'T', body: 'B' });
    expect(number).toBe(12);
  });

  it('throws when a 409 is followed by an empty lookup', async () => {
    answers[`GET ${API}/pulls?state=open&limit=50&page=1`] = [
      { status: 200, body: [] },
      { status: 200, body: [] },
    ];
    answers[`POST ${API}/pulls`] = { status: 409, body: {} };
    const attempt = forge().openPull({ branch: 'factory/x', title: 'T', body: 'B' });
    await expect(attempt).rejects.toThrow('409');
  });

  it('ignores a pull from the same branch to another base', async () => {
    answers[`GET ${API}/pulls?state=open&limit=50&page=1`] = {
      status: 200,
      body: [{ number: 5, base: { ref: 'dev' }, head: { ref: 'factory/x' } }],
    };
    answers[`GET ${API}/pulls?state=open&limit=50&page=2`] = { status: 200, body: [] };
    answers[`POST ${API}/pulls`] = { status: 201, body: { number: 6 } };
    const number = await forge().openPull({ branch: 'factory/x', title: 'T', body: 'B' });
    expect(number).toBe(6);
  });

  it('refuses a branch with unsafe characters', async () => {
    const attempt = forge().openPull({ branch: 'a b?x', title: 'T', body: 'B' });
    await expect(attempt).rejects.toThrow('Invalid branch');
    expect(seen).toEqual([]);
  });
});

describe('setPullBody', () => {
  it('patches the body', async () => {
    answers[`PATCH ${API}/pulls/5`] = { status: 201, body: {} };
    await forge().setPullBody(5, 'new');
    const sent = JSON.parse(seen[0]?.body ?? '');
    expect(sent).toEqual({ body: 'new' });
  });

  it('refuses a pull that is not a positive integer', async () => {
    const zero = forge().setPullBody(0, 'x');
    const fraction = forge().setPullBody(1.5, 'x');
    await expect(zero).rejects.toThrow('Invalid pull');
    await expect(fraction).rejects.toThrow('Invalid pull');
    expect(seen).toEqual([]);
  });
});

describe('ciState', () => {
  const status = (statuses: { context: string; status: string; description?: string; target_url?: string }[]) => {
    answers[`GET ${API}/commits/${SHA}/status`] = { status: 200, body: { state: 'success', statuses } };
  };

  it('is success with no required contexts', async () => {
    status([{ context: 'ci', status: 'failure' }]);
    const outcome = await forge().ciState(SHA, []);
    expect(outcome).toEqual({ state: 'success', failed: [] });
  });

  it('is success when every required context is success', async () => {
    status([
      { context: 'a', status: 'success' },
      { context: 'b', status: 'success' },
      { context: 'extra', status: 'failure' },
    ]);
    const outcome = await forge().ciState(SHA, ['a', 'b']);
    expect(outcome).toEqual({ state: 'success', failed: [] });
  });

  it('is pending while a required context is missing', async () => {
    status([{ context: 'a', status: 'success' }]);
    const outcome = await forge().ciState(SHA, ['a', 'b']);
    expect(outcome).toEqual({ state: 'pending', failed: [] });
  });

  it('is pending while a required context is pending', async () => {
    status([{ context: 'a', status: 'pending' }]);
    const outcome = await forge().ciState(SHA, ['a']);
    expect(outcome).toEqual({ state: 'pending', failed: [] });
  });

  it('lists the failed contexts', async () => {
    status([
      { context: 'a', status: 'failure' },
      { context: 'b', status: 'error' },
      { context: 'c', status: 'success' },
    ]);
    const outcome = await forge().ciState(SHA, ['a', 'b', 'c']);
    const names = outcome.failed.map((entry) => entry.context);
    expect(outcome.state).toBe('failure');
    expect(names).toEqual(['a', 'b']);
  });

  it('a failed context carries its description and target url', async () => {
    status([{ context: 'a', status: 'failure', description: 'Failing after 3s', target_url: 'https://ci.example.invalid/1' }, { context: 'b', status: 'error' }]);
    const outcome = await forge().ciState(SHA, ['a', 'b']);
    expect(outcome.failed).toEqual([
      { context: 'a', description: 'Failing after 3s', targetUrl: 'https://ci.example.invalid/1' },
      { context: 'b', description: '', targetUrl: '' },
    ]);
  });

  it('uses the first entry of a repeated context as the newest', async () => {
    status([
      { context: 'a', status: 'success' },
      { context: 'a', status: 'failure' },
    ]);
    const outcome = await forge().ciState(SHA, ['a']);
    expect(outcome).toEqual({ state: 'success', failed: [] });
  });

  it('is failure when the first entry of a required context is failure', async () => {
    status([
      { context: 'a', status: 'failure' },
      { context: 'a', status: 'success' },
    ]);
    const outcome = await forge().ciState(SHA, ['a']);
    expect(outcome.state).toBe('failure');
    const names = outcome.failed.map((entry) => entry.context);
    expect(names).toEqual(['a']);
  });

  it('is pending for a status outside the known set', async () => {
    status([{ context: 'a', status: 'warning' }]);
    const outcome = await forge().ciState(SHA, ['a']);
    expect(outcome).toEqual({ state: 'pending', failed: [] });
  });

  it('is refused unless the sha matches ^[0-9a-f]{40}$', async () => {
    const short = forge().ciState('abc', []);
    const traversal = forge().ciState(`${SHA}/../x`, []);
    await expect(short).rejects.toThrow('Invalid commit sha');
    await expect(traversal).rejects.toThrow('Invalid commit sha');
    expect(seen).toEqual([]);
  });
});

describe('mergeable', () => {
  it('reads the mergeable flag', async () => {
    answers[`GET ${API}/pulls/9`] = { status: 200, body: { mergeable: true } };
    answers[`GET ${API}/pulls/10`] = { status: 200, body: { mergeable: false } };
    const yes = await forge().mergeable(9);
    const no = await forge().mergeable(10);
    expect(yes).toBe(true);
    expect(no).toBe(false);
  });
});

describe('pull', () => {
  it('reads the head sha and the merged flag of a pull', async () => {
    answers[`GET ${API}/pulls/9`] = { status: 200, body: { head: { sha: SHA }, merged: false } };
    answers[`GET ${API}/pulls/10`] = { status: 200, body: { head: { sha: SHA }, merged: true } };
    const open = await forge().pull(9);
    const merged = await forge().pull(10);
    expect(open).toEqual({ merged: false, headSha: SHA });
    expect(merged).toEqual({ merged: true, headSha: SHA });
  });

  it('rejects a sha that is not 40 hex characters', async () => {
    answers[`GET ${API}/pulls/9`] = { status: 200, body: { head: { sha: 'nope' } } };
    const attempt = forge().pull(9);
    await expect(attempt).rejects.toThrow('Unexpected forge response');
  });

  it('rejects an invalid pull number', async () => {
    const attempt = forge().pull(0);
    await expect(attempt).rejects.toThrow('Invalid pull number');
  });
});

describe('merge', () => {
  const SHA = 'a1b2c3d4e5f6a1b2c3d4e5f6a1b2c3d4e5f6a1b2';

  it('refuses a sha that is not 40 hex characters', async () => {
    const attempt = forge().merge(9, 'main; rm');
    await expect(attempt).rejects.toThrow('Invalid commit sha');
    expect(seen).toHaveLength(0);
  });

  it('merges and deletes the branch', async () => {
    answers[`POST ${API}/pulls/9/merge`] = { status: 200 };
    const outcome = await forge().merge(9, SHA);
    expect(outcome).toEqual({ merged: true, reason: '' });
    const sent = JSON.parse(seen[0]?.body ?? '');
    expect(sent).toEqual({ Do: 'merge', delete_branch_after_merge: true, head_commit_id: SHA });
  });

  it('a 405 on merge is merged false and names the forge message on one line', async () => {
    answers[`POST ${API}/pulls/9/merge`] = { status: 405, body: { message: 'not allowed:\nbranch protected' } };
    const result = await forge().merge(9, SHA);
    expect(result.merged).toBe(false);
    expect(result.reason).toBe('Merge refused with HTTP 405: not allowed: branch protected');
  });

  it('a long forge message is cut to 300 characters', async () => {
    answers[`POST ${API}/pulls/9/merge`] = { status: 409, body: { message: 'm'.repeat(500) } };
    const result = await forge().merge(9, SHA);
    expect(result.reason).toBe(`Merge refused with HTTP 409: ${'m'.repeat(300)}`);
  });

  it('a 409 on merge is merged false', async () => {
    answers[`POST ${API}/pulls/9/merge`] = { status: 409 };
    const result = await forge().merge(9, SHA);
    expect(result.merged).toBe(false);
  });

  it('throws on other failures', async () => {
    answers[`POST ${API}/pulls/9/merge`] = { status: 500 };
    const attempt = forge().merge(9, SHA);
    await expect(attempt).rejects.toThrow('500');
  });
});

describe('errors', () => {
  it('an error for a 500 does not contain the token', async () => {
    answers[`GET ${API}/pulls/9`] = { status: 500, body: { message: `token ${TOKEN}` } };
    const error = await forge().mergeable(9).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    const text = `${(error as Error).message}\n${(error as Error).stack}\n${String((error as Error).cause)}`;
    expect(text).not.toContain(TOKEN);
  });

  it('a connection failure does not leak the token', async () => {
    const probe = createServer();
    await new Promise<void>((resolve) => probe.listen(0, '127.0.0.1', resolve));
    const { port } = probe.address() as AddressInfo;
    await new Promise<void>((resolve) => probe.close(() => resolve()));
    const closed = makeForge({ forgeUrl: `http://127.0.0.1:${port}`, forgeToken: TOKEN, forgeRepo: REPO });
    const error = await closed.mergeable(9).catch((caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(Error);
    const failure = error as Error;
    expect(failure.cause).toBeUndefined();
    expect(`${failure.message}\n${failure.stack}`).not.toContain(TOKEN);
  });
});
