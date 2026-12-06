# Security

## Reporting a vulnerability

Please do not open a public issue. Report it privately through GitHub's
**Security → Report a vulnerability** on this repository, with steps to
reproduce. We aim to acknowledge within 3 working days.

## How the server protects you

- **No data or credentials of its own.** Every tool is a call to the
  FrameCraft API with the caller's API key. Points, plan limits and rate
  limits are enforced by the API, never here.
- **Keys.** A FrameCraft key (`fc_sk_…`) reaches only the API routes this
  server uses: it can never buy points, change the plan or account, manage
  keys, publish to social accounts or delete anything. Use a **Read only**
  key if the assistant only needs to look. Revoke a key on the API Keys page
  in FrameCraft and it stops working at once. Never commit a key to a client
  config that is checked in.
- **Confirmation.** Every tool that spends points first returns a preview
  with the price and the balance, and a `confirm_token` (HMAC-SHA256 over the
  tool, the exact arguments and the caller's key; 5-minute expiry; single
  use). The assistant must show the preview and ask you.
  `FRAMECRAFT_MCP_ALLOW_UNCONFIRMED=1` disables this and should only be used
  for unattended automation you trust.
- **Prompt injection.** Document text, plan results and the planner's
  replies are returned with an `untrusted_content_warning`.
  Anything that spends points still needs your confirmation, which shows the
  real price.
- **Logging.** The HTTP server logs method, path, status and duration only:
  never keys, tool arguments or results.
- **No URL fetching.** The server never fetches URLs itself.

## Hosted deployment notes

- Run behind TLS. `POST /mcp` requires `Authorization: Bearer fc_sk_…`;
  other bearer tokens are refused before any API call.
- Set `FRAMECRAFT_MCP_CONFIRM_SECRET` (32+ random bytes) from a secret store,
  the same on every replica.
- Single use of a `confirm_token` is enforced per process. With several
  replicas, a used token could be accepted once more by another replica
  within its 5 minutes (for example on a client retry). Run one replica until
  a shared used-token store is added.
- Set `FRAMECRAFT_MCP_ALLOWED_ORIGINS` when browsers can reach the server.
- The image runs as the unprivileged `node` user and contains no key.
