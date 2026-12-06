// Confirm-tools: preview first (with the price), then run only with a valid,
// unexpired, unused token minted for exactly the same arguments and key.
import { afterEach, describe, expect, it } from 'vitest';

import { ConfirmStore, Toolkit } from '../src/core.js';
import { clientFor, routedApi } from './helpers.js';
import { kit } from './kit.js';

const IMAGE = { model_id: 'm1', prompt: 'a diya', num_outputs: 2 };
const imageApi = () =>
  routedApi({
    'POST /generate/quote': { credits: 52 },
    'GET /credits/balance': { total_available: 900 },
    'POST /generate/image': [201, { generation_id: 'g9', status: 'pending', credits_estimated: 104 }],
  });

afterEach(() => {
  delete process.env.FRAMECRAFT_MCP_ALLOW_UNCONFIRMED;
});

describe('generate_image', () => {
  it('previews the quoted points and the balance, then runs with the token', async () => {
    const api = imageApi();
    const toolkit = kit(api);
    const first = await toolkit.call('generate_image', IMAGE);
    expect(first.isError).toBe(false);
    expect(first.payload.status).toBe('confirmation_required');
    expect(api.seen()).not.toContain('POST /generate/image');
    const quote = api.calls.find((c) => c.path === '/generate/quote')!;
    expect(quote.body).toMatchObject({ kind: 'image', model_id: 'm1', num_outputs: 2 });
    expect(first.payload.preview.points).toMatchObject({ estimate: 52, balance: 900 });
    expect(first.payload.preview.summary).toContain('52 points');
    const done = await toolkit.call('generate_image', { ...IMAGE, confirm_token: first.payload.confirm_token });
    expect(done.isError).toBe(false);
    expect(done.payload.result.generation_id).toBe('g9');
    expect(api.last.body).toEqual(IMAGE);
  });

  it('a token works once', async () => {
    const api = imageApi();
    const toolkit = kit(api);
    const token = (await toolkit.call('generate_image', IMAGE)).payload.confirm_token;
    expect((await toolkit.call('generate_image', { ...IMAGE, confirm_token: token })).isError).toBe(false);
    const again = await toolkit.call('generate_image', { ...IMAGE, confirm_token: token });
    expect(again.isError).toBe(true);
    expect(again.payload.error.message).toContain('already used');
    expect(api.seen().filter((s) => s === 'POST /generate/image')).toHaveLength(1);
  });

  it('refuses an expired token', async () => {
    let now = 1_000_000;
    const api = imageApi();
    const toolkit = kit(api, { confirm: new ConfirmStore('s', 300, () => now) });
    const token = (await toolkit.call('generate_image', IMAGE)).payload.confirm_token;
    now += 301;
    expect((await toolkit.call('generate_image', { ...IMAGE, confirm_token: token })).isError).toBe(true);
    expect(api.seen()).not.toContain('POST /generate/image');
  });

  it('refuses changed arguments, forged tokens and other keys', async () => {
    const api = imageApi();
    const shared = new ConfirmStore('s');
    const toolkit = kit(api, { confirm: shared, subject: 'key-a' });
    const token = (await toolkit.call('generate_image', IMAGE)).payload.confirm_token;
    expect((await toolkit.call('generate_image', { ...IMAGE, num_outputs: 4, confirm_token: token })).isError).toBe(true);
    expect((await toolkit.call('generate_image', { ...IMAGE, confirm_token: 'garbage' })).isError).toBe(true);
    const otherKey = new Toolkit(clientFor(api), { confirm: shared, subject: 'key-b' });
    expect((await otherKey.call('generate_image', { ...IMAGE, confirm_token: token })).isError).toBe(true);
    expect(api.seen()).not.toContain('POST /generate/image');
  });

  it('FRAMECRAFT_MCP_ALLOW_UNCONFIRMED=1 skips the preview', async () => {
    process.env.FRAMECRAFT_MCP_ALLOW_UNCONFIRMED = '1';
    const toolkit = new Toolkit(clientFor(imageApi()));
    expect(toolkit.allowUnconfirmed).toBe(true);
    expect((await toolkit.call('generate_image', IMAGE)).payload.result.generation_id).toBe('g9');
  });
});

describe('run_plan', () => {
  const PLAN = { title: 'Diwali', summary: '', output: {}, actions: [{ type: 'campaign_pack', points: 77 }, { type: 'post_copy', points: 63 }] };
  const planApi = () =>
    routedApi({ 'GET /credits/balance': { total_available: 500 }, 'POST /agent/chat/s1/run': [202, { run_id: 'r1', status: 'running' }] });

  it('previews the plan steps and its estimate', async () => {
    const { payload } = await kit(planApi()).call('run_plan', { session_id: 's1', plan: PLAN });
    expect(payload.preview.steps).toHaveLength(2);
    expect(payload.preview.points).toMatchObject({ estimate: 140, balance: 500 });
  });

  it('a changed plan needs a new preview', async () => {
    const api = planApi();
    const toolkit = kit(api);
    const token = (await toolkit.call('run_plan', { session_id: 's1', plan: PLAN })).payload.confirm_token;
    const bigger = { ...PLAN, actions: [...PLAN.actions, { type: 'prompt_video', points: 30 }] };
    expect((await toolkit.call('run_plan', { session_id: 's1', plan: bigger, confirm_token: token })).isError).toBe(true);
    expect(api.seen()).not.toContain('POST /agent/chat/s1/run');
    expect((await toolkit.call('run_plan', { session_id: 's1', plan: PLAN, confirm_token: token })).isError).toBe(false);
  });
});

describe('other previews', () => {
  it('write_document and export_document show the document and its fixed price', async () => {
    const api = routedApi({
      'GET /documents/doc_1': { document_id: 'doc_1', title: 'Diwali menu', doc_type: 'menu', write_points: 47, export_points: 5 },
      'GET /credits/balance': { total_available: 60 },
    });
    const write = (await kit(api).call('write_document', { document_id: 'doc_1', brief: 'sweets' })).payload.preview;
    expect(write.points).toMatchObject({ estimate: 47, balance: 60 });
    expect(write.summary).toContain('Diwali menu');
    const exp = (await kit(api).call('export_document', { document_id: 'doc_1' })).payload.preview;
    expect(exp.points.estimate).toBe(5);
  });

  it('make_catalogue and create_campaign_pack use the API estimates', async () => {
    const api = routedApi({
      'GET /documents/catalogue-estimate': { text: 100, per_picture: 50, pictures: 8, total: 500 },
      'POST /campaign-packs/estimate': { total: 320, sizes: 4 },
      'GET /credits/balance': { total_available: 1000 },
    });
    const cat = (await kit(api).call('make_catalogue', { brief: 'sweets', products: 8 })).payload.preview;
    expect(cat.points.estimate).toBe(500);
    const pack = (await kit(api).call('create_campaign_pack', { product: 'Kaju katli', sizes: ['a', 'b'] })).payload.preview;
    expect(pack.points.estimate).toBe(320);
    expect(api.calls.find((c) => c.path === '/campaign-packs/estimate')!.body).toEqual({ sizes: ['a', 'b'] });
  });

  it('previews survive lookup failures', async () => {
    const r = await kit(routedApi()).call('generate_video', { model_id: 'v1', prompt: 'p' });
    expect(r.isError).toBe(false);
    expect(r.payload.status).toBe('confirmation_required');
    expect(r.payload.preview.points.estimate).toBeNull();
  });
});

describe('run_plan with real plan shapes', () => {
  const balance = () => routedApi({ 'GET /credits/balance': { total_available: 500 } });

  it('a studio plan is priced from its actions', async () => {
    const plan = { title: 'Diwali', summary: '', output: {}, actions: [{ type: 'campaign_pack', points: 77 }, { type: 'prompt_video', points: 30 }] };
    const { preview } = (await kit(balance()).call('run_plan', { session_id: 's1', plan })).payload;
    expect(preview.steps).toHaveLength(2);
    expect(preview.points.estimate).toBe(107);
    expect(preview.summary).toContain('2-step');
  });

  it('a workflow plan uses the estimate_credits plan_content returned', async () => {
    const plan = { title: 'Reel', summary: '', output: {}, workflow: [{ id: 'a' }, { id: 'b' }, { id: 'c' }] };
    const { preview } = (await kit(balance()).call('run_plan', { session_id: 's1', plan, estimate_credits: 140 })).payload;
    expect(preview.steps).toHaveLength(3);
    expect(preview.points.estimate).toBe(140);
  });
});

describe('make_catalogue with the user\'s own products', () => {
  it('prices the number of pasted products, like the backend', async () => {
    const api = routedApi({ 'GET /documents/catalogue-estimate': { total: 999 }, 'GET /credits/balance': { total_available: 5000 } });
    const lines = Array.from({ length: 20 }, (_, i) => `Sweet ${i + 1} - Rs ${100 + i}`).join('\n') + '\n\n';
    const { preview } = (await kit(api).call('make_catalogue', { brief: 'sweets', products: 8, my_products: lines })).payload;
    const est = api.calls.find((c) => c.path === '/documents/catalogue-estimate')!;
    expect(est.url.searchParams.get('products')).toBe('20');
    expect(preview.summary).toContain('20-product');
  });
});
