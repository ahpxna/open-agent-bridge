import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { McpAgentBridge } from "../mcp/adapter.js";

async function connectAs(clientName: string) {
  const bridge = new McpAgentBridge({ registryUrl: "http://127.0.0.1:9", auto: false, projectPath: "/tmp/desktop", identity: "global" });
  // biome-ignore lint/suspicious/noExplicitAny: drive the adapter's MCP server without stdio
  const internals = bridge as any;
  internals.registerMetaTools();
  expect(Object.keys(internals.server._registeredTools).length).toBeGreaterThan(0);
  internals.setupClientDetection();
  const [serverSide, clientSide] = InMemoryTransport.createLinkedPair();
  await internals.server.connect(serverSide);
  const client = new Client({ name: clientName, version: "1.0.0" }, { capabilities: { roots: {} } });
  await client.connect(clientSide);
  return { internals, client };
}

describe("Claude Desktop's shared connection for Code-tab chats", () => {
  it("offers no tools and registers nobody, so each chat's own bridge answers its calls", async () => {
    const { internals, client } = await connectAs("local-agent-mode-agent-bridge-desktop");
    expect((await client.listTools()).tools).toEqual([]);
    expect(internals.clientAgentId).toBeNull();
    expect(internals.clientRegistration).toBeUndefined();
    await client.close();
  });

  it("under the chats' own server name, answers every call with what to do instead and registers nobody", async () => {
    const { internals, client } = await connectAs("local-agent-mode-open-agent-bridge");
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("argon_project");
    const result = await client.callTool({ name: "argon_project", arguments: {} });
    expect(result.isError).toBe(true);
    expect(JSON.stringify(result.content)).toContain("oab argon");
    expect(internals.clientAgentId).toBeNull();
    expect(internals.clientRegistration).toBeUndefined();
    await client.close();
  });
});
