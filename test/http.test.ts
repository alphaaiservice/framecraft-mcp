// The Streamable HTTP entry: health endpoints, auth, a real MCP client over
// HTTP calling a tool with the caller's key, and confirm tokens shared across
// stateless requests but bound to the key that asked for the preview.
import type { AddressInfo } from 'node:net';
import type { Server } from 'node:http';

import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { afterEach, describe, expect, it } from 'vitest';

import { loadSpec } from '../src/core.js';
import { createHttpServer } from '../src/http.js';
import { routedApi, type Api } from './helpers.js';

const KEY_A = 'fc_sk_aaaaaaaaaaaa';
const KEY_B = 'fc_sk_bbbbbbbbbbbb';
const TOOL_COUNT = loadSpec().tools.length;

let server: Server | undefined;

afterEach(async () => {
  await new Promise<void>((resolve) => (server ? server.close(() => resolve()) : resolve()));
  server = undefined;
});

async function start(api: Api, options: Record<string, unknown> = {}): Promise<string> {
  server = createHttpServer({ baseUrl: 'https://api.example.test/api/v1', fetch: api.fetch, confirmSecret: 'test', log: () => {}, ...options });
  await new Promise<void>((resolve) => server!.listen(0, '127.0.0.1', resolve));
  return `http://127.0.0.1:${(server!.address() as AddressInfo).port}`;
}

async function connect(base: string, key: string): Promise<Client> {
  const client = new Client({ name: 'vitest-http', version: '0' });
  const transport = new StreamableHTTPClientTransport(new URL(`${base}/mcp`), {
    requestInit: { headers: { Authorization: `Bearer ${key}` } },
  });
  await client.connect(transport);
  return client;
}

const IMAGE = { model_id: 'm1', prompt: 'a diya' };
const imageRoutes = () =>
  routedApi({
    'GET /credits/balance': { total_available: 900 },
    'POST /generate/quote': { credits: 52 },
    'POST /generate/image': [201, { generation_id: 'g9', status: 'pending' }],
  });

describe('HTTP entry', () => {
  it('answers /healthz and /readyz without a key', async () => {
    const base = await start(routedApi());
    const health = await fetch(`${base}/healthz`);
    expect(health.status).toBe(200);
    expect(await health.json()).toMatchObject({ status: 'ok' });
    const ready = await fetch(`${base}/readyz`);
    expect(await ready.json()).toMatchObject({ status: 'ready', tools: TOOL_COUNT });
    expect((await fetch(`${base}/nope`)).status).toBe(404);
  });

  it('rejects a missing or non-fc_sk_ key', async () => {
    const api = routedApi();
    const base = await start(api);
    const init = { jsonrpc: '2.0', id: 1, method: 'tools/list' };
    const variants: Record<string, string>[] = [{}, { authorization: 'Bearer eyJhbGciOiJSUzI1NiJ9.session' }, { authorization: 'Bearer vm_sk_test_abcdefgh' }];
    for (const headers of variants) {
      const r = await fetch(`${base}/mcp`, { method: 'POST', body: JSON.stringify(init), headers: { 'content-type': 'application/json', ...headers } });
      expect(r.status).toBe(401);
      expect(r.headers.get('www-authenticate')).toContain('Bearer');
      expect(JSON.stringify(await r.json())).toContain('fc_sk_');
    }
    expect(api.calls).toEqual([]);
  });

  it('refuses GET, bad JSON, oversized bodies and foreign origins', async () => {
    const base = await start(routedApi(), { allowedOrigins: ['https://allowed.example'] });
    const auth = { authorization: `Bearer ${KEY_A}` };
    let r = await fetch(`${base}/mcp`, { headers: auth });
    expect(r.status).toBe(405);
    r = await fetch(`${base}/mcp`, { method: 'POST', body: '{nope', headers: auth });
    expect(r.status).toBe(400);
    r = await fetch(`${base}/mcp`, { method: 'POST', body: 'x'.repeat(1024 * 1024 + 10), headers: auth });
    expect(r.status).toBe(413);
    r = await fetch(`${base}/mcp`, {
      method: 'POST',
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
      headers: { ...auth, origin: 'https://evil.example' },
    });
    expect(r.status).toBe(403);
  });

  it('serves MCP over HTTP with the caller key', async () => {
    const api = imageRoutes();
    const base = await start(api);
    const client = await connect(base, KEY_A);
    try {
      const { tools } = await client.listTools();
      expect(tools).toHaveLength(TOOL_COUNT);
      const result = await client.callTool({ name: 'points_balance', arguments: {} });
      expect(JSON.parse((result.content as any)[0].text).result.total_available).toBe(900);
      expect(api.last.headers.authorization).toBe(`Bearer ${KEY_A}`);
      expect(api.last.headers['user-agent']).toMatch(/^framecraft-mcp\/.* http$/);
    } finally {
      await client.close();
    }
  });

  it('honours a confirm token across requests, only for the key that previewed', async () => {
    const api = imageRoutes();
    const base = await start(api);
    const a = await connect(base, KEY_A);
    const b = await connect(base, KEY_B);
    try {
      const preview = await a.callTool({ name: 'generate_image', arguments: IMAGE });
      const token = JSON.parse((preview.content as any)[0].text).confirm_token;
      const stolen = await b.callTool({ name: 'generate_image', arguments: { ...IMAGE, confirm_token: token } });
      expect(stolen.isError).toBe(true);
      expect(api.seen()).not.toContain('POST /generate/image');
      const done = await a.callTool({ name: 'generate_image', arguments: { ...IMAGE, confirm_token: token } });
      expect(done.isError).toBeFalsy();
      expect(api.seen().filter((s) => s === 'POST /generate/image')).toHaveLength(1);
    } finally {
      await a.close();
      await b.close();
    }
  });
});
