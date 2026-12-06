import { describe, expect, it } from 'vitest';

import { ApiError, ConnectionError, DEFAULT_BASE_URL, FrameCraftClient, FrameCraftError } from '../src/client.js';
import { BASE, KEY, respond, routedApi } from './helpers.js';

function client(fetch: any, sleeps: number[] = []) {
  return new FrameCraftClient({ apiKey: KEY, baseUrl: `${BASE}/`, fetch, sleep: async (ms) => void sleeps.push(ms) });
}

describe('FrameCraftClient', () => {
  it('needs a key, and says where to get one', () => {
    const saved = process.env.FRAMECRAFT_API_KEY;
    delete process.env.FRAMECRAFT_API_KEY;
    try {
      expect(() => new FrameCraftClient()).toThrow(FrameCraftError);
      expect(() => new FrameCraftClient()).toThrow(/FRAMECRAFT_API_KEY.*fc_sk_.*API Keys page/);
    } finally {
      if (saved !== undefined) process.env.FRAMECRAFT_API_KEY = saved;
    }
  });

  it('defaults to the production API and honours FRAMECRAFT_BASE_URL', async () => {
    expect(DEFAULT_BASE_URL).toBe('https://framecraft-api.alphaaiservice.com/api/v1');
    const saved = process.env.FRAMECRAFT_BASE_URL;
    process.env.FRAMECRAFT_BASE_URL = `${BASE}/`;
    try {
      const api = routedApi({ 'GET /credits/balance': { total_available: 5 } });
      await new FrameCraftClient({ apiKey: KEY, fetch: api.fetch }).request('GET', '/credits/balance');
      expect(api.last.url.toString()).toBe(`${BASE}/credits/balance`);
    } finally {
      if (saved === undefined) delete process.env.FRAMECRAFT_BASE_URL;
      else process.env.FRAMECRAFT_BASE_URL = saved;
    }
  });

  it('sends the key, JSON and query; drops empty params; trims the base URL', async () => {
    const api = routedApi({ 'POST /documents/': [201, { document_id: 'd1' }] });
    const out = await client(api.fetch).request('POST', '/documents/', { json: { doc_type: 'flyer' }, params: { a: 1, b: undefined } });
    expect(out).toEqual({ document_id: 'd1' });
    expect(api.last.url.toString()).toBe(`${BASE}/documents/?a=1`);
    expect(api.last.headers).toMatchObject({ authorization: `Bearer ${KEY}`, 'content-type': 'application/json' });
    expect(api.last.headers['user-agent']).toMatch(/^framecraft-mcp\//);
    expect(api.last.body).toEqual({ doc_type: 'flyer' });
  });

  it('retries 429 (Retry-After) and 5xx for GET, but not 5xx for POST', async () => {
    const replies = [
      new Response('{}', { status: 429, headers: { 'retry-after': '2' } }),
      respond(503, { detail: 'busy' }),
      respond(200, { ok: true }),
    ];
    const sleeps: number[] = [];
    const calls: string[] = [];
    const fetch = async (url: string, init: RequestInit) => {
      calls.push(`${init.method} ${url}`);
      return replies.shift()!;
    };
    expect(await client(fetch, sleeps).request('GET', '/x')).toEqual({ ok: true });
    expect(calls).toHaveLength(3);
    expect(sleeps[0]).toBe(2000);

    const post = async () => respond(502, { detail: 'bad gateway' });
    await expect(client(post).request('POST', '/generate/image', { json: {} })).rejects.toMatchObject({ status: 502 });
  });

  it('maps errors: detail text, status, body; connection errors', async () => {
    const api = routedApi({ 'GET /account/export': [403, { detail: 'This endpoint is not available with an API key' }] });
    const err = await client(api.fetch).request('GET', '/account/export').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(403);
    expect(err.message).toBe('This endpoint is not available with an API key');
    const down = async () => {
      throw new TypeError('fetch failed');
    };
    await expect(client(down).request('POST', '/documents/')).rejects.toBeInstanceOf(ConnectionError);
  });
});
