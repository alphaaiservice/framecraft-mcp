# Changelog

This project follows [semantic versioning](https://semver.org).

## 0.1.0

First release.

- 20 tools over the FrameCraft API: points balance, AI models, workspaces,
  brand kits, upcoming occasions, recent creations; planning with Remi
  (`plan_content`, `run_plan`, `get_plan_run`); images and videos; documents
  (start, write, catalogue, PDF export, read); campaign packs in every size;
  post captions.
- Confirmation for every tool that spends points: a preview with
  FrameCraft's own price and the balance, plus a single-use `confirm_token`
  (HMAC, 5 minutes, bound to the arguments and the API key).
  `FRAMECRAFT_MCP_ALLOW_UNCONFIRMED=1` turns it off (unsafe).
- `wait_seconds` on tools that start background work.
- MCP tool annotations on every tool; document text and agent output marked
  as untrusted.
- Resources `framecraft://documents/{id}`, `framecraft://generations/{id}`,
  `framecraft://brand-kits/{id}`; prompts `make_brochure`, `make_campaign`.
- stdio server (`framecraft-mcp` / `npx @framecraft/mcp`) and a stateless
  Streamable HTTP server (`dist/http.js`: `/mcp`, `/healthz`, `/readyz`,
  bearer API key) with a Dockerfile.
