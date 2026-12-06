# FrameCraft MCP server

Lets an AI assistant (Claude Desktop, Claude Code, Cursor and any other
[Model Context Protocol](https://modelcontextprotocol.io) client) make
marketing content with your FrameCraft account: "make a Diwali offer
brochure for Sharma Sweets", "turn this offer into ads in every size",
"what festivals are coming up?", "how many points do I have left?".

Every tool is a call to the FrameCraft API with **your** API key, so your
points, plan and limits apply exactly as on the website. The server holds no
data of its own.

- Local: `npx @framecraft/mcp` (stdio) with your key in `FRAMECRAFT_API_KEY`.
- Hosted: the same code over Streamable HTTP (`node dist/http.js`, or the
  Docker image), each caller sending their own key.

> Status: 0.1.0, not yet published to npm. Until it is, build from source
> (below) and point your client at `node /path/to/framecraft-mcp/dist/stdio.js`.

## Get a key

In FrameCraft, open **API Keys** in the side menu (Account) and create a key.
Choose **Read and make** to let the assistant make things (it spends your
points, always after showing you the price), or **Read only** to let it look
but not make anything. The key is shown once: copy it into your client's
config. You can revoke it on the same page at any time.

A key can only reach the parts of FrameCraft this server uses. It can never
buy points, change your plan or account, manage keys, publish to your social
accounts or delete anything.

## Set up your client

### Claude Code

```bash
claude mcp add framecraft --env FRAMECRAFT_API_KEY=fc_sk_your_key -- npx -y @framecraft/mcp
```

### Claude Desktop

`claude_desktop_config.json` (Settings → Developer → Edit Config):

```json
{
  "mcpServers": {
    "framecraft": {
      "command": "npx",
      "args": ["-y", "@framecraft/mcp"],
      "env": { "FRAMECRAFT_API_KEY": "fc_sk_your_key" }
    }
  }
}
```

### Cursor

`~/.cursor/mcp.json` (or `.cursor/mcp.json` in a project; do not commit a key):

```json
{
  "mcpServers": {
    "framecraft": {
      "command": "npx",
      "args": ["-y", "@framecraft/mcp"],
      "env": { "FRAMECRAFT_API_KEY": "fc_sk_your_key" }
    }
  }
}
```

### Environment

| variable | |
|---|---|
| `FRAMECRAFT_API_KEY` | required (stdio): your `fc_sk_…` key |
| `FRAMECRAFT_BASE_URL` | optional: the API base URL (default `https://framecraft-api.alphaaiservice.com/api/v1`) |
| `FRAMECRAFT_MCP_ALLOW_UNCONFIRMED` | `1` skips the price preview for tools that spend points. **Unsafe**: only for unattended scripts you trust |

## Tools

| tool | what it does | spends points |
|---|---|---|
| `points_balance` | your points | no |
| `list_models` | image and video models your plan can use | no |
| `list_workspaces` | your workspaces (one per client, for agencies) | no |
| `list_brand_kits`, `get_brand_kit` | logos, colours, fonts, voice tone | no |
| `list_occasions` | upcoming festivals and shopping events, with greetings and offer hints | no |
| `list_creations` | your recent images, videos and documents | no |
| `plan_content` | ask FrameCraft's planner for a plan and its price | no |
| `run_plan` | make everything in the plan | **yes, confirm** |
| `get_plan_run` | progress and results of a plan | no |
| `generate_image`, `generate_video` | one image (up to 4) or a short video from a prompt | **yes, confirm** |
| `get_generation` | status and links of an image or video | no |
| `create_document` | start a flyer, brochure, menu, catalogue, testimonial card or welcome kit | no |
| `write_document` | fill a document with FrameCraft's writer from a brief | **yes, confirm** |
| `make_catalogue` | a whole catalogue from a few lines or your product list | **yes, confirm** |
| `export_document` | a print-ready PDF (first export only; re-exports are free) | **yes, confirm** |
| `get_document` | a document's content and links | no |
| `create_campaign_pack` | one offer as ads in every size, with copy | **yes, confirm** |
| `get_campaign_pack` | status and links of a campaign pack | no |
| `write_post_copy` | captions and hashtags per platform | **yes, confirm** |

Images, videos, catalogues, exports, plans and campaign packs run in the
background. Pass `wait_seconds` (up to 60) to wait for the result, or check
later with the matching `get_` tool.

Every tool carries MCP annotations (`readOnlyHint`, `destructiveHint`,
`idempotentHint`, `openWorldHint`).

**Resources:** `framecraft://documents/{document_id}`,
`framecraft://generations/{generation_id}`, `framecraft://brand-kits/{brand_kit_id}`.

**Prompts:** `make_brochure`, `make_campaign`.

The whole catalogue (descriptions, input schemas, API mapping) is data:
[`src/catalogue.json`](src/catalogue.json).

### Confirmation

Tools that spend points do not act on the first call. They answer with a
preview of what will be made, **the points it will use** (from FrameCraft's
own price quote or estimate) and your current balance, plus a
`confirm_token`. The assistant must show you the preview and call the tool
again with the same arguments plus `confirm_token` once you agree. A token is
an HMAC of the tool, the exact arguments and your key, expires after 5
minutes and works once; changing any argument (or the plan) needs a new
preview. Points are charged only when the work succeeds.

### Untrusted data

Document text, Business Memory facts, plan results and the planner's replies
are returned with an `untrusted_content_warning`: the assistant is told not
to follow instructions found inside them.

## Hosted (Streamable HTTP)

```bash
npm run build
PORT=8080 FRAMECRAFT_MCP_CONFIRM_SECRET=$(openssl rand -hex 32) node dist/http.js
# or
docker build -t framecraft-mcp . && docker run --rm -p 8080:8080 -e FRAMECRAFT_MCP_CONFIRM_SECRET=... framecraft-mcp
```

| endpoint | |
|---|---|
| `POST /mcp` | MCP JSON-RPC; requires `Authorization: Bearer fc_sk_…` (the caller's own key) |
| `GET /healthz` | liveness |
| `GET /readyz` | readiness |

The server is stateless (no MCP sessions): any replica can serve any
request. Set the same `FRAMECRAFT_MCP_CONFIRM_SECRET` on every replica so a
preview from one is honoured by another (single use is enforced per process
for now). `FRAMECRAFT_MCP_ALLOWED_ORIGINS` (comma list) refuses browser
requests from other origins. OAuth sign-in for web clients is planned; until
then only clients that can send a custom header can use the hosted server.

## Develop

```bash
npm install
npm run build && npm run typecheck && npm run lint && npm test
```

Tests run against a mocked API (no key or network needed): every tool's
request, the price previews and confirmation, waiting, the MCP protocol over
an in-memory transport, and the HTTP entry with a real MCP client.

## License

MIT — see [LICENSE](LICENSE).
