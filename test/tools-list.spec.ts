import { createExecutionContext, env } from "cloudflare:test";
import { describe, it, expect } from "vitest";
import { apiHandler } from "../src/mcp-server";

async function rpc(method: string, params: object = {}): Promise<any> {
  const request = new Request("https://example.com/mcp", {
    method: "POST",
    headers: { "content-type": "application/json", accept: "application/json, text/event-stream" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  const body = await (await apiHandler.fetch(request, env as any, createExecutionContext())).text();
  // 回應可能是純 JSON，也可能是 SSE 的 data: 行
  return JSON.parse(body.match(/^data: (.*)$/m)?.[1] ?? body);
}

describe("MCP server 對外的工具", () => {
  it("tools/list 列出所有工具，且不含會改動帳號的 journal_subscribe", async () => {
    const { result } = await rpc("tools/list");
    expect(result.tools.map((t: any) => t.name).sort()).toEqual([
      "fetch",
      "get_paper_details",
      "get_researcher_papers",
      "journal_search",
      "journal_subscriptions",
      "paper_deep_dive",
      "reauth",
      "remove_auth",
      "search",
      "search_academic_papers",
      "search_researchers",
    ]);
  });

  it("tools/call 會套用輸入驗證並走到處理函式", async () => {
    const invalid = await rpc("tools/call", { name: "get_paper_details", arguments: { paper_ids: [] } });
    expect(invalid.error ?? invalid.result.isError).toBeTruthy();

    // 沒有登入資訊，所以走到處理函式後會得到 reauth 指引
    const { result } = await rpc("tools/call", { name: "journal_search", arguments: { query: "nature" } });
    expect(result.content[0].text).toContain("reauth");
  });
});
