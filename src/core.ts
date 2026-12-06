/**
 * The tool catalogue, run against the FrameCraft API.
 *
 * Independent of the MCP transport (stdio and Streamable HTTP share it): the
 * tool / resource / prompt definitions come from `catalogue.json`, every tool
 * is one API call (`list_creations`: two), and tools whose `risk` is `confirm`
 * spend points, so they go through a preview + `confirm_token` step first.
 */
import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { readFileSync } from 'node:fs';

import { ApiError as APIError, FrameCraftError, type FrameCraftClient } from './client.js';

export const ALLOW_UNCONFIRMED_ENV = 'FRAMECRAFT_MCP_ALLOW_UNCONFIRMED';
const LOCAL_ARGS = new Set(['confirm_token', 'wait_seconds']);
const PLACEHOLDER = /\{(\w+)\}/g;
const PROMPT_ARG = /\{\{(\w+)\}\}/g;
const POLL_MS = 2000;
const MAX_WAIT_SECONDS = 60;

export type Json = any;
export type Args = Record<string, Json>;

export interface ToolSpec {
  name: string;
  title?: string;
  description: string;
  risk: 'read' | 'low' | 'confirm';
  annotations: { readOnlyHint: boolean; destructiveHint: boolean; idempotentHint: boolean; openWorldHint: boolean };
  http: { method: string; path: string; query?: string[]; body?: string[]; handler?: 'creations' | 'default_workspace' };
  /** After the call, poll this path while the job runs (placeholders from the result, then the arguments). */
  wait?: { path: string; status_field?: string };
  preview?: string;
  /** The document field holding this tool's fixed price (document previews). */
  price_field?: string;
  untrusted?: boolean;
  result_note?: string;
  input_schema: { type: 'object'; properties: Record<string, any>; required?: string[]; [k: string]: Json };
}

export interface ResourceSpec {
  uri_template: string;
  name: string;
  title?: string;
  description?: string;
  mime_type?: string;
  untrusted?: boolean;
  requests: { key: string; method: string; path: string; params?: Record<string, Json>; pick?: string[] }[];
}

export interface PromptSpec {
  name: string;
  title?: string;
  description?: string;
  arguments?: { name: string; description?: string; required?: boolean }[];
  template: string;
}

export interface McpSpec {
  spec_version: number;
  server: { name: string; instructions?: string };
  confirm_ttl_seconds: number;
  untrusted_note: string;
  running_statuses: string[];
  tools: ToolSpec[];
  resources: ResourceSpec[];
  prompts: PromptSpec[];
}

let cached: McpSpec | undefined;

/** The bundled catalogue (`catalogue.json` next to this module). */
export function loadSpec(): McpSpec {
  cached ??= JSON.parse(readFileSync(new URL('./catalogue.json', import.meta.url), 'utf8')) as McpSpec;
  return cached;
}

/** Stable JSON (sorted keys, no spaces): what a confirm_token signs. */
export function canonicalJson(value: Json): string {
  if (Array.isArray(value)) return `[${value.map(canonicalJson).join(',')}]`;
  if (value && typeof value === 'object') {
    return `{${Object.keys(value)
      .sort()
      .map((k) => `${JSON.stringify(k)}:${canonicalJson(value[k])}`)
      .join(',')}}`;
  }
  return JSON.stringify(value) ?? 'null';
}

/** A tool was called wrongly (unknown tool or argument, bad confirm_token). */
export class ToolError extends FrameCraftError {}

export function renderPath(template: string, args: Args): string {
  return template.replace(PLACEHOLDER, (_, name: string) => {
    const value = args[name];
    if (value === undefined || value === null || value === '') throw new ToolError(`missing required argument ${name}`);
    return encodeURIComponent(String(value));
  });
}

function envFlag(name: string): boolean {
  const v = (typeof process !== 'undefined' ? process.env?.[name] : undefined) ?? '';
  return ['1', 'true', 'yes', 'on'].includes(v.trim().toLowerCase());
}

function escapeRegex(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\/]/g, '\\$&');
}

/**
 * Mints and checks confirm tokens: `<expiry>.<HMAC-SHA256(secret, expiry,
 * subject, tool, canonical args)>`. Tokens are single use and expire after
 * `ttl` seconds. One store is shared by every session of a process, so the
 * HTTP server's per-request toolkits honour each other's tokens; `subject`
 * (a hash of the API key there) stops one key's token working for another.
 */
export class ConfirmStore {
  private readonly secret: Uint8Array;
  private readonly used = new Map<string, number>();

  constructor(
    secret?: Uint8Array | string,
    readonly ttl = 300,
    private readonly clock: () => number = () => Date.now() / 1000,
  ) {
    this.secret = typeof secret === 'string' ? Buffer.from(secret, 'utf8') : (secret ?? randomBytes(32));
  }

  private signature(subject: string, name: string, args: Args, expires: number): string {
    const signed: Args = {};
    for (const [k, v] of Object.entries(args)) if (k !== 'confirm_token') signed[k] = v;
    return createHmac('sha256', this.secret)
      .update(`${expires}.${subject}.${name}.${canonicalJson(signed)}`, 'utf8')
      .digest('hex');
  }

  mint(subject: string, name: string, args: Args): string {
    const expires = Math.floor(this.clock()) + this.ttl;
    return `${expires}.${this.signature(subject, name, args, expires)}`;
  }

  /** Throws unless `token` was minted for exactly these arguments, is unexpired and unused. */
  verify(subject: string, name: string, args: Args, token: string): void {
    const failure = new ToolError(
      'confirm_token is invalid, expired, already used, or the arguments changed. ' +
        'Call the tool again without confirm_token to get a new preview, and show it to the user.',
    );
    const text = String(token);
    const dot = text.indexOf('.');
    const expiresS = dot > 0 ? text.slice(0, dot) : '';
    const sig = dot > 0 ? text.slice(dot + 1) : '';
    if (!/^\d+$/.test(expiresS) || !sig) throw failure;
    const expires = Number(expiresS);
    const now = Math.floor(this.clock());
    if (now > expires) throw failure;
    const expected = Buffer.from(this.signature(subject, name, args, expires), 'utf8');
    const given = Buffer.from(sig, 'utf8');
    if (expected.length !== given.length || !timingSafeEqual(expected, given)) throw failure;
    for (const [usedToken, exp] of this.used) if (exp < now) this.used.delete(usedToken);
    if (this.used.has(text)) throw failure;
    this.used.set(text, expires);
  }
}

export interface ToolkitOptions {
  spec?: McpSpec;
  /** Shared token store; a private one (random secret) by default. */
  confirm?: ConfirmStore;
  /** Who tokens are bound to (the HTTP server passes a hash of the API key). */
  subject?: string;
  /** Skip previews (also `FRAMECRAFT_MCP_ALLOW_UNCONFIRMED=1`). Unsafe. */
  allowUnconfirmed?: boolean;
  /** Waiting between polls (tests replace it). */
  sleep?: (ms: number) => Promise<void>;
  /** Milliseconds clock for wait_seconds (tests replace it). */
  now?: () => number;
}

export type Envelope = Record<string, Json>;

const defaultSleep = (ms: number) => new Promise<void>((resolve) => setTimeout(resolve, ms));

/** Runs the catalogue's tools, resources and prompts for one API key. */
export class Toolkit {
  readonly spec: McpSpec;
  readonly tools: ToolSpec[];
  readonly byName: Map<string, ToolSpec>;
  readonly resources: ResourceSpec[];
  readonly prompts: Map<string, PromptSpec>;
  readonly ttl: number;
  readonly allowUnconfirmed: boolean;
  readonly confirm: ConfirmStore;
  private readonly subject: string;
  private readonly running: Set<string>;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(
    readonly client: FrameCraftClient,
    options: ToolkitOptions = {},
  ) {
    this.spec = options.spec ?? loadSpec();
    this.tools = [...this.spec.tools];
    this.byName = new Map(this.tools.map((t) => [t.name, t]));
    this.resources = [...(this.spec.resources ?? [])];
    this.prompts = new Map((this.spec.prompts ?? []).map((p) => [p.name, p]));
    this.confirm = options.confirm ?? new ConfirmStore(undefined, this.spec.confirm_ttl_seconds ?? 300);
    this.ttl = this.confirm.ttl;
    this.subject = options.subject ?? '';
    this.running = new Set(this.spec.running_statuses ?? []);
    this.allowUnconfirmed = options.allowUnconfirmed ?? envFlag(ALLOW_UNCONFIRMED_ENV);
    this.sleep = options.sleep ?? defaultSleep;
    this.now = options.now ?? (() => Date.now());
  }

  // -- catalogue -------------------------------------------------------------

  tool(name: string): ToolSpec {
    const tool = this.byName.get(name);
    if (!tool) throw new ToolError(`Unknown tool '${name}'`);
    return tool;
  }

  checkArgs(tool: ToolSpec, args: Args): Args {
    const props = tool.input_schema.properties ?? {};
    const unknown = Object.keys(args).filter((k) => !(k in props)).sort();
    if (unknown.length) throw new ToolError(`${tool.name}: unknown argument(s) ${unknown.join(', ')}`);
    const missing = (tool.input_schema.required ?? []).filter(
      (k) => args[k] === undefined || args[k] === null || args[k] === '',
    );
    if (missing.length) throw new ToolError(`${tool.name}: missing required argument(s) ${missing.join(', ')}`);
    for (const [key, prop] of Object.entries(props)) {
      if (Array.isArray(prop.enum) && args[key] !== undefined && args[key] !== null && !prop.enum.includes(args[key])) {
        throw new ToolError(`${tool.name}: ${key} must be one of ${prop.enum.join(', ')}`);
      }
    }
    const out: Args = {};
    for (const [k, v] of Object.entries(args)) if (v !== undefined && v !== null) out[k] = v;
    return out;
  }

  // -- running a tool --------------------------------------------------------

  /**
   * Run a tool the way an MCP client would: resolves to `{ payload, isError }`.
   * A confirm-tool called without `confirm_token` returns a preview and a token
   * instead of running (unless unconfirmed calls are allowed).
   */
  async call(name: string, argumentsIn: Args = {}): Promise<{ payload: Envelope; isError: boolean }> {
    try {
      const tool = this.tool(name);
      const args = this.checkArgs(tool, { ...(argumentsIn ?? {}) });
      if (tool.risk === 'confirm' && !this.allowUnconfirmed) {
        const token = args.confirm_token;
        if (!token) return { payload: await this.confirmationRequest(tool, args), isError: false };
        this.confirm.verify(this.subject, name, args, token);
      }
      return { payload: await this.execute(tool, args), isError: false };
    } catch (err) {
      if (err instanceof ToolError) return { payload: { error: { type: 'tool_error', message: err.message } }, isError: true };
      if (err instanceof APIError) {
        return {
          payload: { error: { type: 'api_error', status: err.status, message: err.message, body: err.body ?? null } },
          isError: true,
        };
      }
      if (err instanceof FrameCraftError) return { payload: { error: { type: err.name, message: err.message } }, isError: true };
      throw err;
    }
  }

  async confirmationRequest(tool: ToolSpec, args: Args): Promise<Envelope> {
    return {
      status: 'confirmation_required',
      tool: tool.name,
      preview: await this.preview(tool, args),
      confirm_token: this.confirm.mint(this.subject, tool.name, args),
      expires_in_seconds: this.ttl,
      next_step:
        `Show this preview, including the points it will use, to the user and ask them to confirm. ` +
        `Only after they explicitly agree, call ${tool.name} again with exactly the same arguments plus ` +
        `"confirm_token". Never confirm on the user's behalf.`,
    };
  }

  async preview(tool: ToolSpec, args: Args): Promise<Envelope> {
    const builder = tool.preview ? PREVIEWS[tool.preview] : undefined;
    if (!builder) return { summary: `Run ${tool.name}.`, arguments: publicArgs(args) };
    return builder(this, tool, { ...args });
  }

  async execute(tool: ToolSpec, args: Args): Promise<Envelope> {
    const http = tool.http;
    let params: Record<string, Json> | undefined;
    for (const k of http.query ?? []) {
      if (args[k] !== undefined && args[k] !== null) (params ??= {})[k] = args[k];
    }
    let body: Args | undefined;
    if (http.body) {
      body = {};
      for (const k of http.body) if (args[k] !== undefined && args[k] !== null) body[k] = args[k];
    }

    let data: Json;
    if (http.handler === 'creations') {
      const generations = await this.client.request('GET', http.path, params ? { params } : {});
      const documents = await this.client.request('GET', '/documents/');
      data = { generations: generations ?? null, documents: documents ?? null };
    } else {
      if (http.handler === 'default_workspace' && body && !body.workspace_id) {
        body.workspace_id = await this.defaultWorkspace();
      }
      data = await this.client.request(http.method, renderPath(http.path, args), {
        ...(body !== undefined ? { json: body } : {}),
        ...(params ? { params } : {}),
      });
    }

    const envelope: Envelope = {};
    if (tool.untrusted) envelope.untrusted_content_warning = this.spec.untrusted_note;
    if (tool.result_note) envelope.note = tool.result_note;
    envelope.result = data ?? null;
    const waitSeconds = Math.min(Number(args.wait_seconds ?? 0) || 0, MAX_WAIT_SECONDS);
    if (tool.wait && waitSeconds > 0) Object.assign(envelope, await this.waitFor(tool.wait, data, args, waitSeconds));
    return envelope;
  }

  private async defaultWorkspace(): Promise<string> {
    const list = await this.client.request('GET', '/workspaces');
    const items: Json[] = Array.isArray(list?.workspaces) ? list.workspaces : [];
    const chosen = items.find((w) => w?.is_default) ?? items[0];
    if (!chosen?.workspace_id) throw new ToolError('No workspace found: pass workspace_id (see list_workspaces).');
    return String(chosen.workspace_id);
  }

  /** Poll `wait.path` every 2 s while the job's status (or `wait.status_field`) is a running one, up to `seconds`. */
  private async waitFor(wait: { path: string; status_field?: string }, data: Json, args: Args, seconds: number): Promise<Envelope> {
    let path: string;
    try {
      path = renderPath(wait.path, { ...args, ...(data && typeof data === 'object' ? data : {}) });
    } catch {
      return { wait_note: 'Could not tell which job to wait for; check it with the matching get_ tool.' };
    }
    const field = wait.status_field ?? 'status';
    const deadline = this.now() + seconds * 1000;
    let last: Json = data;
    while (this.isRunning(last, field) && this.now() < deadline) {
      await this.sleep(Math.min(POLL_MS, deadline - this.now()));
      try {
        last = await this.client.request('GET', path);
      } catch (err) {
        if (!(err instanceof FrameCraftError)) throw err;
        return { final: last ?? null, still_running: this.isRunning(last, field), wait_note: `Stopped waiting: ${err.message}` };
      }
    }
    return { final: last ?? null, still_running: this.isRunning(last, field) };
  }

  private isRunning(value: Json, field = 'status'): boolean {
    const status = value && typeof value === 'object' ? value[field] : undefined;
    return typeof status === 'string' && this.running.has(status.toLowerCase());
  }

  // -- resources -------------------------------------------------------------

  matchResource(uri: string): { resource: ResourceSpec; params: Record<string, string> } {
    for (const resource of this.resources) {
      const names: string[] = [];
      const pattern = resource.uri_template
        .split(/(\{\w+\})/)
        .map((part) => {
          const m = /^\{(\w+)\}$/.exec(part);
          if (m) {
            names.push(m[1]!);
            return '([^/]+)';
          }
          return escapeRegex(part);
        })
        .join('');
      const match = new RegExp(`^${pattern}$`).exec(uri);
      if (match) {
        const params: Record<string, string> = {};
        names.forEach((n, i) => (params[n] = decodeURIComponent(match[i + 1]!)));
        return { resource, params };
      }
    }
    throw new ToolError(`Unknown resource '${uri}'`);
  }

  async readResource(uri: string): Promise<string> {
    const { resource, params } = this.matchResource(uri);
    const results: Record<string, Json> = {};
    for (const req of resource.requests) {
      let data = await this.client.request(req.method, renderPath(req.path, params), req.params ? { params: req.params } : {});
      if (req.pick && data && typeof data === 'object') {
        const picked: Args = {};
        for (const k of req.pick) picked[k] = data[k] ?? null;
        data = picked;
      }
      results[req.key] = data ?? null;
    }
    const data: Json = resource.requests.length === 1 ? results[resource.requests[0]!.key] : results;
    const envelope: Envelope = {};
    if (resource.untrusted) envelope.untrusted_content_warning = this.spec.untrusted_note;
    envelope.result = data;
    return JSON.stringify(envelope, null, 2);
  }

  // -- prompts ---------------------------------------------------------------

  renderPrompt(name: string, args: Record<string, string | undefined> = {}): string {
    const prompt = this.prompts.get(name);
    if (!prompt) throw new ToolError(`Unknown prompt '${name}'`);
    for (const arg of prompt.arguments ?? []) {
      if (arg.required && !args[arg.name]) throw new ToolError(`${name}: missing required argument ${arg.name}`);
    }
    return prompt.template.replace(PROMPT_ARG, (_, key: string) => (args[key] ? String(args[key]) : '(not given)'));
  }
}

function publicArgs(args: Args): Args {
  const out: Args = {};
  for (const [k, v] of Object.entries(args)) if (!LOCAL_ARGS.has(k)) out[k] = v;
  return out;
}

/** A preview lookup that must not stop the preview: errors become a note. */
async function safe(p: Promise<Json>): Promise<Json> {
  try {
    return await p;
  } catch (err) {
    if (err instanceof FrameCraftError) return { _unavailable: String(err instanceof APIError ? `${err.status}: ${err.message}` : err.message) };
    throw err;
  }
}

function ok(v: Json): boolean {
  return !!v && typeof v === 'object' && !('_unavailable' in v);
}

const enc = (v: Json) => encodeURIComponent(String(v));
const num = (v: Json): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null);

function only(args: Args, keys: string[]): Args {
  const out: Args = {};
  for (const k of keys) if (args[k] !== undefined && args[k] !== null) out[k] = args[k];
  return out;
}

/** The points block every preview carries: the price (or null) and the balance. */
async function points(kit: Toolkit, estimate: number | null, note?: string): Promise<Envelope> {
  const balance = await safe(kit.client.request('GET', '/credits/balance'));
  const available = ok(balance) ? num(balance.total_available) : null;
  const out: Envelope = { estimate, balance: available };
  if (estimate !== null && available !== null && estimate > available) {
    out.warning = `Not enough points: this needs about ${estimate} and the balance is ${available}.`;
  }
  if (note) out.note = note;
  return out;
}

const priceText = (estimate: number | null) => (estimate === null ? 'points (price unavailable right now)' : `about ${estimate} points`);

type PreviewBuilder = (kit: Toolkit, tool: ToolSpec, args: Args) => Promise<Envelope>;

async function generationPreview(kit: Toolkit, args: Args, kind: 'image' | 'video'): Promise<Envelope> {
  const quoteBody =
    kind === 'image'
      ? { kind, ...only(args, ['model_id', 'width', 'height', 'num_outputs']) }
      : { kind, ...only(args, ['model_id', 'duration', 'resolution']) };
  const quote = await safe(kit.client.request('POST', '/generate/quote', { json: quoteBody }));
  const estimate = ok(quote) ? num(quote.credits) : null;
  const what = kind === 'image' ? `${args.num_outputs ?? 1} image(s)` : `a ${args.duration ?? 5}-second video`;
  return {
    summary: `Make ${what} with model ${args.model_id}. This uses ${priceText(estimate)}, charged only if it succeeds.`,
    prompt: args.prompt,
    model_id: args.model_id,
    points: await points(kit, estimate),
    ...(ok(quote) ? {} : { quote_error: quote._unavailable }),
  };
}

const PREVIEWS: Record<string, PreviewBuilder> = {
  async generate_image(kit, _tool, args) {
    return generationPreview(kit, args, 'image');
  },

  async generate_video(kit, _tool, args) {
    return generationPreview(kit, args, 'video');
  },

  async run_plan(kit, _tool, args) {
    // A plan has studio `actions` (each carrying its own points) or recipe `workflow` steps.
    const plan = args.plan && typeof args.plan === 'object' ? args.plan : {};
    const actions: Json[] = Array.isArray(plan.actions) ? plan.actions : [];
    const steps: Json[] = actions.length ? actions : Array.isArray(plan.workflow) ? plan.workflow : [];
    const fromActions = actions.length ? actions.reduce((sum, a) => sum + (num(a?.points) ?? 0), 0) : null;
    const estimate = num(args.estimate_credits) ?? fromActions;
    return {
      summary: `Make the ${steps.length}-step plan${plan.title ? ` '${plan.title}'` : ''}. This uses ${priceText(estimate)}.`,
      steps,
      points: await points(kit, estimate, 'The estimate comes from the plan; each step is charged when it succeeds.'),
    };
  },

  async document_price(kit, tool, args) {
    const doc = await safe(kit.client.request('GET', `/documents/${enc(args.document_id)}`));
    const field = tool.price_field ?? '';
    const estimate = ok(doc) ? num(doc[field]) : null;
    const name = ok(doc) ? doc.title || doc.doc_type || args.document_id : args.document_id;
    const action = tool.name === 'export_document' ? 'Export' : 'Write';
    return {
      summary: `${action} '${name}'. This uses ${estimate === 0 ? 'no points (already paid)' : priceText(estimate)}.`,
      document: ok(doc)
        ? { document_id: args.document_id, title: doc.title ?? null, doc_type: doc.doc_type ?? null, status: doc.status ?? null }
        : { document_id: args.document_id, lookup_error: doc._unavailable },
      ...(args.brief ? { brief: args.brief } : {}),
      points: await points(kit, estimate),
    };
  },

  async make_catalogue(kit, _tool, args) {
    // Like the backend: a pasted product list sets the count (one product per non-blank line).
    const mine = String(args.my_products ?? '').split(/\r?\n/).filter((line) => line.trim()).length;
    const params = { products: mine || (args.products ?? 8), with_pictures: args.with_pictures ?? true };
    const est = await safe(kit.client.request('GET', '/documents/catalogue-estimate', { params }));
    const estimate = ok(est) ? num(est.total) : null;
    return {
      summary: `Make a ${params.products}-product catalogue${params.with_pictures ? ' with AI pictures' : ''}. This uses ${priceText(estimate)}.`,
      brief: args.brief,
      breakdown: ok(est) ? est : null,
      points: await points(kit, estimate),
    };
  },

  async create_campaign_pack(kit, _tool, args) {
    const est = await safe(kit.client.request('POST', '/campaign-packs/estimate', { json: only(args, ['sizes']) }));
    const estimate = ok(est) ? num(est.total) : null;
    return {
      summary: `Make a campaign pack for '${args.product}'${ok(est) && est.sizes ? ` in ${est.sizes} sizes` : ''}. This uses ${priceText(estimate)}.`,
      product: args.product,
      offer: args.offer ?? null,
      breakdown: ok(est) ? est : null,
      points: await points(kit, estimate),
    };
  },

  async post_copy(kit, _tool, args) {
    const platforms: Json[] | undefined = Array.isArray(args.platforms) ? args.platforms : undefined;
    return {
      summary: `Write captions for ${args.source?.kind ?? 'a creation'} ${args.source?.id ?? ''} (${platforms ? platforms.join(', ') : 'all platforms'}). This uses a small fixed number of points.`,
      points: await points(kit, null, 'A small fixed charge (a few points), set by FrameCraft.'),
    };
  },
};
