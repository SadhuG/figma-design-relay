import { writeFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
const [, , dir, out] = process.argv;
const u = (f) => pathToFileURL(`${dir}/${f}`).href;
const { McpServer } = await import(
  u("node_modules/@modelcontextprotocol/sdk/dist/esm/server/mcp.js")
);
const { Client } = await import(
  u("node_modules/@modelcontextprotocol/sdk/dist/esm/client/index.js")
);
const { InMemoryTransport } = await import(
  u("node_modules/@modelcontextprotocol/sdk/dist/esm/inMemory.js")
);
const { registerTools } = await import(u("src/tools.ts"));
const { Node } = await import(u("src/node.ts"));
const { RELAY_INSTRUCTIONS } = await import(u("src/instructions.ts"));
const s = new McpServer({ name: "x", version: "1" });
registerTools(s, new Node(1), 1);
const [a, b] = InMemoryTransport.createLinkedPair();
const c = new Client({ name: "c", version: "1" });
await Promise.all([s.connect(a), c.connect(b)]);
const { tools } = await c.listTools();
writeFileSync(out, JSON.stringify({ RELAY_INSTRUCTIONS, tools }, null, 1));
console.log(tools.length);
process.exit(0);
