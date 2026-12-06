#!/usr/bin/env node
/**
 * `framecraft-mcp` / `npx @framecraft/mcp`: the server on stdio, for local
 * clients (Claude Desktop, Claude Code, Cursor). Needs FRAMECRAFT_API_KEY;
 * FRAMECRAFT_BASE_URL is optional. stdout is the protocol: logs go to stderr.
 */
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { FrameCraftClient, FrameCraftError } from './client.js';
import { Toolkit } from './core.js';
import { buildServer } from './server.js';
import { VERSION } from './version.js';

async function main(): Promise<number> {
  const arg = process.argv[2];
  if (arg === '--version' || arg === '-v') {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }
  if (arg === '--help' || arg === '-h') {
    process.stdout.write(
      'framecraft-mcp: the FrameCraft MCP server on stdio.\n' +
        'Environment: FRAMECRAFT_API_KEY (required, an fc_sk_… key), FRAMECRAFT_BASE_URL (optional),\n' +
        'FRAMECRAFT_MCP_ALLOW_UNCONFIRMED=1 (UNSAFE: spend points without a confirmation preview).\n',
    );
    return 0;
  }
  let client: FrameCraftClient;
  try {
    client = new FrameCraftClient({ userAgent: `framecraft-mcp/${VERSION} stdio` });
  } catch (err) {
    process.stderr.write(`framecraft-mcp: ${err instanceof FrameCraftError ? err.message : String(err)}\n`);
    return 2;
  }
  const toolkit = new Toolkit(client);
  if (toolkit.allowUnconfirmed) {
    process.stderr.write(
      'framecraft-mcp: FRAMECRAFT_MCP_ALLOW_UNCONFIRMED is set: tools spend points WITHOUT a confirmation step.\n',
    );
  }
  await buildServer(toolkit).connect(new StdioServerTransport());
  return 0;
}

main().then(
  (code) => {
    // The server keeps running until stdin closes; exitCode does not stop it.
    process.exitCode = code;
  },
  (err) => {
    process.stderr.write(`framecraft-mcp: ${err instanceof Error ? (err.stack ?? err.message) : String(err)}\n`);
    process.exitCode = 1;
  },
);
