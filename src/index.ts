#!/usr/bin/env node

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { RushApiClient } from "./api-client.js";
import { registerCoreTools } from "./tools/core.js";

const server = new McpServer({
  name: "rush-analytics-mcp",
  version: "1.0.0",
});

// Client is constructed unconditionally — the API key is validated lazily
// only when a tool that makes an actual API call is invoked.
// This allows `tools/list` and `rush_modules` to work without a key.
const client = new RushApiClient();

registerCoreTools(server, client);

const transport = new StdioServerTransport();
await server.connect(transport);
