#!/usr/bin/env node
/**
 * mcp-assistant — a minimal MCP server exposing ONE tool, `assistant`, that runs
 * a query through OpenWebUI (research uses the full agentic model; quick uses a
 * fast model) and returns the answer as a plain string, persisting nothing.
 *
 * Transport: native Streamable HTTP (@modelcontextprotocol/sdk) on
 * 0.0.0.0:${PORT}/mcp — no supergateway. Stateless: a fresh server+transport per
 * request (no session state to leak or wedge), which suits a single-tool RPC
 * behind an MCP gateway.
 *
 * Stdio: when MCP_TRANSPORT=stdio, speak MCP over stdin/stdout instead (for
 * in-process spawning by a gateway like MetaMCP). The tool + logic are identical.
 */

import express from 'express';
import { z } from 'zod';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StreamableHTTPServerTransport } from '@modelcontextprotocol/sdk/server/streamableHttp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';

import { loadConfig, modelForMode } from './config.js';
import { askOpenWebUI } from './owui.js';

const cfg = loadConfig();

/** Build a fresh MCP server with the `assistant` tool registered. */
function buildServer() {
  const server = new McpServer({ name: 'mcp-assistant', version: '0.2.0' });

  server.registerTool(
    'assistant',
    {
      title: 'Assistant',
      description:
        'Ask the OpenWebUI assistant a question and get the answer as text. ' +
        'mode="research" uses the full agentic model (with tools) for deep, ' +
        'tool-using answers; mode="quick" uses a fast model for simple lookups. ' +
        'The chat is ephemeral — nothing is persisted.',
      inputSchema: {
        query: z.string().min(1).describe('The question or task to send to the assistant.'),
        mode: z
          .enum(['quick', 'research'])
          .default('research')
          .describe('research = full agentic model with tools; quick = fast model.'),
      },
    },
    async ({ query, mode }) => {
      const plan = modelForMode(cfg, mode);
      try {
        const answer = await askOpenWebUI(cfg, plan, query);
        return {
          content: [{ type: 'text', text: answer || '(assistant returned no text)' }],
        };
      } catch (err) {
        return {
          isError: true,
          content: [{ type: 'text', text: `assistant error: ${err.message}` }],
        };
      }
    }
  );

  return server;
}

// Stdio mode: speak MCP over stdin/stdout (for gateway in-process spawning).
if (process.env.MCP_TRANSPORT === 'stdio') {
  const server = buildServer();
  await server.connect(new StdioServerTransport());
} else {
  const app = express();
  app.use(express.json({ limit: '1mb' }));

  // Liveness probe (Docker / container health checks).
  app.get('/healthz', (_req, res) => res.json({ ok: true, service: 'mcp-assistant' }));

  // Streamable HTTP MCP endpoint — stateless: new server + transport per request.
  app.post('/mcp', async (req, res) => {
    const server = buildServer();
    const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: undefined });
    res.on('close', () => {
      transport.close();
      server.close();
    });
    try {
      await server.connect(transport);
      await transport.handleRequest(req, res, req.body);
    } catch (err) {
      if (!res.headersSent) {
        res.status(500).json({
          jsonrpc: '2.0',
          error: { code: -32603, message: `internal error: ${err.message}` },
          id: null,
        });
      }
    }
  });

  // Stateless server: GET/DELETE (session ops) are not supported.
  const methodNotAllowed = (_req, res) =>
    res.status(405).json({
      jsonrpc: '2.0',
      error: { code: -32000, message: 'Method not allowed (stateless server).' },
      id: null,
    });
  app.get('/mcp', methodNotAllowed);
  app.delete('/mcp', methodNotAllowed);

  app.listen(cfg.port, '0.0.0.0', () => {
    // eslint-disable-next-line no-console
    console.log(`mcp-assistant listening on http://0.0.0.0:${cfg.port}/mcp (owui=${cfg.owuiUrl})`);
  });
}
