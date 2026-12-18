import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { health } from '../src/health.js';

let server: Server;
let url: string;
let status: number;

beforeEach(async () => {
  status = 200;
  server = createServer((_request, response) => {
    response.statusCode = status;
    response.end('x');
  });
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address() as AddressInfo;
  url = `http://127.0.0.1:${port}/up`;
});

afterEach(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

describe('health', () => {
  it('is true for a 2xx answer', async () => {
    expect(await health(url)).toBe(true);
  });

  it.each([404, 500, 302])('is false for %i', async (code) => {
    status = code;
    expect(await health(url)).toBe(false);
  });
});

describe('health with nothing listening', () => {
  it('is false', async () => {
    const closed = createServer();
    await new Promise<void>((resolve) => closed.listen(0, '127.0.0.1', resolve));
    const { port } = closed.address() as AddressInfo;
    await new Promise<void>((resolve) => closed.close(() => resolve()));
    const healthy = await health(`http://127.0.0.1:${port}/up`);
    expect(healthy).toBe(false);
  });
});
