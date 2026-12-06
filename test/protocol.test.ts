// MCP protocol smoke test over the in-memory transport: initialize,
// tools/list (with annotations), a read tool against the mocked API, the
// confirm flow, resources and prompts.
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import { describe, expect, it } from 'vitest';

import { loadSpec } from '../src/core.js';
import { buildServer } from '../src/server.js';
import { VERSION } from '../src/version.js';
import { routedApi } from './helpers.js';
import { kit } from './kit.js';

const text = (result: any): any => JSON.parse(result.content[0].text);

describe('MCP protocol (in memory)', () => {
  it('serves the catalogue', async () => {
    const api = routedApi({
      'GET /credits/balance': { total_available: 300 },
      'POST /generate/quote': { credits: 52 },
      'GET /documents/doc_1': { document_id: 'doc_1', title: 'Diwali menu' },
    });
    const server = buildServer(kit(api));
    const [clientT, serverT] = InMemoryTransport.createLinkedPair();
    const client = new Client({ name: 'vitest', version: '0' });
    await Promise.all([server.connect(serverT), client.connect(clientT)]);
    try {
      expect(client.getServerVersion()).toMatchObject({ name: 'framecraft', version: VERSION });
      expect(client.getInstructions()).toContain('confirm_token');

      const spec = Object.fromEntries(loadSpec().tools.map((t) => [t.name, t]));
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual(Object.keys(spec));
      const image = tools.find((t) => t.name === 'generate_image')!;
      expect(image.annotations).toMatchObject({ readOnlyHint: false, title: 'Generate an image' });
      const balance = tools.find((t) => t.name === 'points_balance')!;
      expect(balance.annotations?.readOnlyHint).toBe(true);
      expect(balance.inputSchema).toEqual(spec.points_balance!.input_schema);

      const result = await client.callTool({ name: 'points_balance', arguments: {} });
      expect(result.isError).toBeFalsy();
      expect(text(result).result.total_available).toBe(300);

      const preview = await client.callTool({ name: 'generate_image', arguments: { model_id: 'm1', prompt: 'a diya' } });
      expect(text(preview).status).toBe('confirmation_required');
      expect(text(preview).preview.points.estimate).toBe(52);

      const bad = await client.callTool({ name: 'get_document', arguments: {} });
      expect(bad.isError).toBe(true);

      const { resourceTemplates } = await client.listResourceTemplates();
      expect(new Set(resourceTemplates.map((t) => t.uriTemplate))).toEqual(new Set(loadSpec().resources.map((r) => r.uri_template)));
      const res = await client.readResource({ uri: 'framecraft://documents/doc_1' });
      expect(String((res.contents[0] as { text: string }).text)).toContain('Diwali menu');

      const { prompts } = await client.listPrompts();
      expect(new Set(prompts.map((p) => p.name))).toEqual(new Set(['make_brochure', 'make_campaign']));
      const got = await client.getPrompt({ name: 'make_campaign', arguments: { product: 'Kaju katli' } });
      expect((got.messages[0]!.content as { text: string }).text).toContain('Kaju katli');
    } finally {
      await client.close();
    }
    expect(api.seen()).not.toContain('POST /generate/image');
  });
});
