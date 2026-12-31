// browser-tools.ts — the MCP tools of SCOPE's browser, one per action of its catalog, each one a call to the SCOPE API.
import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { BROWSER_ACTIONS } from "../browser/catalog.ts";
import type { ApiResult, ScopeApiClient } from "./api-client.ts";
import { toToolResult } from "./tools.ts";

export function registerBrowserTools(server: McpServer, client: ScopeApiClient): void {
  for (const [name, action] of Object.entries(BROWSER_ACTIONS)) {
    const reads = "reads" in action;
    const path = reads ? `/browser/${name}` : `/browser/actions/${name}`;
    const handler = async (args: Record<string, unknown>) => {
      const result = reads ? await client.get(path) : await client.send("POST", path, args);
      return name === "screenshot" ? picture(path, result) : toToolResult(path, result);
    };
    const annotations = { readOnlyHint: reads, destructiveHint: false, openWorldHint: true };
    server.registerTool(`scope_browser_${name}`, { title: action.title, description: action.description, inputSchema: action.input, annotations }, handler as never);
  }
}

/** A picture goes to the agent as an image, not as text. */
function picture(path: string, result: ApiResult) {
  const data = result.reachable && result.httpStatus === 200 ? (result.envelope?.data as { base64?: string; mimeType?: string } | undefined) : undefined;
  return data?.base64 ? { content: [{ type: "image" as const, data: data.base64, mimeType: data.mimeType! }] } : toToolResult(path, result);
}
