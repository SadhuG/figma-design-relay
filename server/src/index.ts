#!/usr/bin/env node

import { fileURLToPath } from "node:url";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { Election } from "./election.js";
import { CallHistory, defaultHistoryPath } from "./history.js";
import { imageRunner } from "./image-runner.js";
import { RELAY_INSTRUCTIONS } from "./instructions.js";
import { Node } from "./node.js";
import { readSlotPort, resolvePort } from "./port.js";
import { registerTools } from "./tools.js";
import { errorText } from "./types.js";
import { VERSION } from "./version.js";

function startupPort(): number {
  try {
    const slot = readSlotPort(fileURLToPath(new URL("../../.dev-slot.json", import.meta.url)));
    return resolvePort(process.env.FIGMA_DESIGN_RELAY_PORT, slot);
  } catch (err) {
    console.error(errorText(err));
    process.exit(1);
  }
}

async function main(): Promise<void> {
  const port = startupPort();
  // Opened lazily: only a leader reads or writes it.
  const node = new Node(port, { history: new CallHistory(defaultHistoryPath(port)) });
  const election = new Election(node);
  await election.start();

  const transport = new StdioServerTransport();
  let shuttingDown = false;
  const shutdown = async (reason: string, code = 0): Promise<void> => {
    if (shuttingDown) return;
    shuttingDown = true;
    console.error(`Shutting down (${reason})...`);
    setTimeout(() => {
      console.error("Shutdown timeout exceeded, forcing exit");
      process.exit(code);
    }, 5000).unref();
    election.stop();
    node.stop();
    imageRunner.close();
    await transport.close().catch((err) => console.error("Transport close error:", err));
    process.exit(code);
  };
  for (const event of ["end", "close"]) {
    process.stdin.on(event, () => void shutdown(`stdin ${event}`));
  }
  for (const signal of ["SIGINT", "SIGTERM", "SIGHUP"]) {
    process.on(signal, () => void shutdown(signal));
  }
  process.on("uncaughtException", (err) => {
    console.error("Uncaught exception:", err);
    void shutdown("uncaughtException", 1);
  });
  process.on("unhandledRejection", (reason) => console.error("Unhandled rejection:", reason));

  const server = new McpServer(
    { name: "figma-design-relay", version: VERSION },
    { instructions: RELAY_INSTRUCTIONS }
  );
  // The client names itself in `initialize`; the plugin panel shows it ("Claude Code is working").
  server.server.oninitialized = () => {
    const client = server.server.getClientVersion();
    node.setAgentName(client?.name);
    console.error(`MCP client: ${client?.name ?? "(none)"} ${client?.version ?? ""}`);
  };
  registerTools(server, node, port);

  console.error(`Starting MCP server (role: ${node.roleName})`);
  await server.connect(transport);
}

main().catch((err) => {
  console.error("Fatal error:", err);
  process.exit(1);
});
