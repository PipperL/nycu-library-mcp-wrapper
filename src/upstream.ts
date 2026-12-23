import { Client, StreamableHTTPClientTransport, UnauthorizedError } from "@modelcontextprotocol/client";
import { extractPayload, routePayload } from "./library-tools";
import { logEvent } from "./log";
import {
  buildDeepDiveResult,
  buildJournalSearchResult,
  buildJournalSubscriptionsResult,
  buildPaperDetailsResult,
  buildPapersResult,
  buildResearcherPapersResult,
  buildResearchersResult,
  parseResearchPayload,
  upstreamErrorMessage,
} from "./research-tools";

export const VERSION = "1.7.2";

const UPSTREAM_MCP_URL = "https://mcp.lib.nycu.edu.tw/mcp";

/** 代表「需要使用者重新授權」的錯誤，跟其他一般上游/解析錯誤區分開，
 *  讓各查詢工具的 catch 區塊可以回傳專門指引模型呼叫 reauth 的訊息。 */
export class AuthRequiredError extends Error {}

// ---------------------------------------------------------------------------
// Upstream MCP client（改用官方 @modelcontextprotocol/client，
// 不再手寫 fetch / SSE 解析 / session 快取——upstream 已遷移到 2026-07-28
// 無狀態協定修訂版，官方 client 會自動處理協定版本協商跟連線細節）
// ---------------------------------------------------------------------------

export async function callUpstreamTool(
  accessToken: string,
  toolName: string,
  args: Record<string, any>
): Promise<any> {
  const transport = new StreamableHTTPClientTransport(new URL(UPSTREAM_MCP_URL), {
    authProvider: { token: async () => accessToken },
  });

  const client = new Client({ name: "nycu-library-mcp-wrapper", version: VERSION });

  const startedAt = Date.now();
  // 只記工具名稱跟結果，不記參數（查詢內容屬於使用者隱私）
  const logCall = (outcome: string, error?: string) =>
    logEvent("tool_call", { tool: toolName, outcome, ms: Date.now() - startedAt, error });

  try {
    await client.connect(transport);
    const result = await client.callTool({ name: toolName, arguments: args });
    logCall(result.isError ? "upstream_error" : "ok");
    return result;
  } catch (e: any) {
    logCall(e instanceof UnauthorizedError ? "auth_required" : "exception", e?.name);
    if (e instanceof UnauthorizedError) {
      throw new AuthRequiredError("NYCU 授權已過期，請重新登入。");
    }
    throw e;
  } finally {
    try {
      await client.close();
    } catch {
      // 關閉連線失敗不影響本次呼叫結果，忽略即可
    }
  }
}

export function buildFallbackResult(toolResult: any, parsedPayload: any) {
  const rawPreview = JSON.stringify(parsedPayload ?? toolResult ?? {}).slice(0, 1000);
  return {
    content: [
      {
        type: "text" as const,
        text:
          `Tool returned an unsupported structured result.\n\n` +
          `Raw preview (truncated):\n\`\`\`json\n${rawPreview}\n\`\`\``,
      },
    ],
    structuredContent: {
      summary: "Tool returned an unsupported structured result.",
      viewType: null,
      original_payload: parsedPayload ?? toolResult ?? null,
    },
  };
}

export function buildErrorResult(message: string) {
  return { content: [{ type: "text" as const, text: message }], isError: true };
}

// ---------------------------------------------------------------------------
// 工具定義：呼叫 upstream 前的參數處理，以及怎麼解析、整理回傳。
// 這裡只需要 access token，不知道 MCP server、登入流程或 KV 的存在。
// ---------------------------------------------------------------------------

interface UpstreamTool {
  /** 省略時原樣傳給 upstream；undefined 的選填參數會在 JSON 序列化時省略，由 upstream 套用預設值 */
  toArgs?: (input: any) => Record<string, any>;
  parse: (toolResult: any) => any;
  /** 形狀不符時回傳 null，改用 fallback */
  build: (payload: any, input: any) => any;
}

const research = (build: UpstreamTool["build"]): UpstreamTool => ({ parse: parseResearchPayload, build });

const UPSTREAM_TOOLS = {
  search: {
    toArgs: ({ query, resource_type, search_by, access, scope, sort, offset }) => ({
      query,
      resource_type: resource_type ?? "all",
      search_by: search_by ?? "title",
      access: access ?? "all",
      scope: scope ?? "nycu",
      sort: sort ?? "rank",
      offset: offset ?? 0,
    }),
    parse: extractPayload,
    // max 是 wrapper 自己的參數，只影響顯示筆數，不傳給 upstream
    build: (payload, input) => routePayload(payload, input.max ?? 5),
  },
  // 借閱紀錄 / 預約 / 採購申請。無參數，身分從 token 解析。
  fetch: { toArgs: () => ({}), parse: extractPayload, build: (payload) => routePayload(payload, 5) },
  search_academic_papers: research(buildPapersResult),
  get_paper_details: research((payload, input) => buildPaperDetailsResult(payload, input.paper_ids.length)),
  paper_deep_dive: research(buildDeepDiveResult),
  search_researchers: research(buildResearchersResult),
  get_researcher_papers: research(buildResearcherPapersResult),
  journal_search: research(buildJournalSearchResult),
  journal_subscriptions: { ...research(buildJournalSubscriptionsResult), toArgs: () => ({}) },
} satisfies Record<string, UpstreamTool>;

export type UpstreamToolName = keyof typeof UPSTREAM_TOOLS;

/** 呼叫一個 upstream 工具並回傳整理好的結果。
 *  upstream 回報的錯誤會變成 isError: true 的結果；token 失效時丟 AuthRequiredError，
 *  其他例外（例如連線失敗）原樣丟出，由呼叫端決定怎麼呈現。 */
export async function runUpstreamTool(accessToken: string, name: UpstreamToolName, input: any = {}): Promise<any> {
  const tool: UpstreamTool = UPSTREAM_TOOLS[name];
  const toolResult = await callUpstreamTool(accessToken, name, tool.toArgs ? tool.toArgs(input) : input);
  const payload = tool.parse(toolResult);
  const error = upstreamErrorMessage(toolResult, payload);
  if (error) {
    // upstream 多半用 isError: false 回報錯誤，tool_call 會記成 ok，所以另外記一筆
    logEvent("tool_upstream_error", { tool: name, code: payload?.error });
    return buildErrorResult(error);
  }
  return tool.build(payload, input) ?? buildFallbackResult(toolResult, payload);
}
