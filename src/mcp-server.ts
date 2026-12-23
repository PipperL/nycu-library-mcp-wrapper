import { McpServer } from "@modelcontextprotocol/server";
import { createMcpHandler, getMcpAuthContext } from "agents/mcp";
import { z } from "zod";
import { AuthRequiredError, buildErrorResult, runUpstreamTool, VERSION, type UpstreamToolName } from "./upstream";

const REAUTH_NONCE_TTL_SECONDS = 600;

interface Env {
  OAUTH_KV: KVNamespace;
}

/** 授權過期／未授權時的專用回覆：明確指引模型接著呼叫 reauth。 */
export function buildAuthRequiredResult() {
  return {
    content: [
      {
        type: "text" as const,
        text:
          "NYCU 圖書館授權已過期或尚未完成登入，需要重新授權才能查詢。\n\n" +
          "請呼叫 reauth 這個工具取得一次性的重新登入連結，並將連結提供給使用者，" +
          "由使用者在瀏覽器中完成 NYCU 登入後再重試剛才的查詢。",
      },
    ],
    isError: true,
  };
}

// ---------------------------------------------------------------------------
// MCP server：search / fetch / 論文、教授、期刊工具（見 research-tools.ts）/ reauth / remove_auth
// （不包 journal_subscribe：會改動帳號，且 upstream 標明只給 UI 卡片用、不由模型呼叫）
//
// baseUrl 是每次請求動態算出來的（見檔案最下方 apiHandler），
// 不是寫死的常數或環境變數，本機 wrangler dev 跑出來就是 http://localhost:8787，
// 正式環境跑出來就是實際部署網址，兩邊都能各自完整測試 reauth 流程。
//
// annotations：readOnlyHint/destructiveHint 用來讓支援的 client 判斷是否需要
// 跳出確認框；openWorldHint 依使用者決定全部設為 false。
// ---------------------------------------------------------------------------

/** 所有工具的實際處理邏輯，抽成獨立函式（不依賴 McpServer 實例本身）。
 *  這樣測試可以直接呼叫這些函式、餵假的 env／baseUrl，不需要真的架一個
 *  MCP client-server 連線或動 upstream 網路——純粹是為了可測試性的抽取，
 *  邏輯本身跟抽取前完全一致。 */
export function createToolHandlers(env: Env, baseUrl: string) {
  function getGrantIdOrThrow(): string {
    const auth: any = getMcpAuthContext();
    const grantId = auth?.props?.grantId;
    if (!grantId) throw new AuthRequiredError("No NYCU grant found. Please re-authenticate.");
    return grantId;
  }

  async function getAccessTokenOrThrow(): Promise<{ grantId: string; accessToken: string }> {
    const grantId = getGrantIdOrThrow();

    const tokenRecord = await env.OAUTH_KV.get(`nycu_token:${grantId}`);
    if (!tokenRecord) throw new AuthRequiredError("No NYCU token found. Please re-authenticate.");

    const { access_token } = JSON.parse(tokenRecord);
    return { grantId, accessToken: access_token };
  }

  // 查詢工具的共用流程：取 token → 呼叫 upstream 並整理結果；授權有問題時指引模型呼叫 reauth。
  const query = (name: UpstreamToolName) => async (input: any = {}) => {
    try {
      const { accessToken } = await getAccessTokenOrThrow();
      return await runUpstreamTool(accessToken, name, input);
    } catch (e: any) {
      if (e instanceof AuthRequiredError) return buildAuthRequiredResult();
      return buildErrorResult(e.message);
    }
  };

  // reauth：授權過期時呼叫，回傳一次性、10 分鐘內有效的重新登入連結。
  // baseUrl 是這次請求實際打進來的網址（本機測試就是 localhost，正式環境就是正式網址）。
  async function reauth() {
    let grantId: string;
    try {
      grantId = getGrantIdOrThrow();
    } catch {
      return buildErrorResult(
        "目前沒有偵測到任何授權狀態，請透過原本的 MCP 連線設定流程完成一次初始授權。"
      );
    }

    const nonce = crypto.randomUUID();
    await env.OAUTH_KV.put(
      `reauth_nonce:${nonce}`,
      JSON.stringify({ grantId }),
      { expirationTtl: REAUTH_NONCE_TTL_SECONDS }
    );

    const reauthUrl = `${baseUrl}/reauth/${nonce}`;

    return {
      content: [
        {
          type: "text" as const,
          text:
            `請在瀏覽器中打開以下連結，重新登入 NYCU 帳號完成授權：\n\n` +
            `[點此重新登入](${reauthUrl})\n\n` +
            `此連結 10 分鐘內有效，且只能使用一次。登入完成後，回到這裡重新送出剛才的查詢即可。`,
        },
      ],
    };
  }

  // remove_auth：手動清除目前快取的 NYCU token。
  async function removeAuth() {
    let grantId: string;
    try {
      grantId = getGrantIdOrThrow();
    } catch {
      return buildErrorResult("目前沒有偵測到任何授權狀態，無需移除。");
    }

    await env.OAUTH_KV.delete(`nycu_token:${grantId}`);

    return {
      content: [
        {
          type: "text" as const,
          text:
            "已移除目前快取的 NYCU 授權。下次查詢會提示需要重新登入；" +
            "也可以直接呼叫 reauth 立即取得重新登入連結。",
        },
      ],
    };
  }

  return {
    search: query("search"),
    fetch: () => query("fetch")(),
    search_academic_papers: query("search_academic_papers"),
    get_paper_details: query("get_paper_details"),
    paper_deep_dive: query("paper_deep_dive"),
    search_researchers: query("search_researchers"),
    get_researcher_papers: query("get_researcher_papers"),
    journal_search: query("journal_search"),
    // 沒有 inputSchema 的工具，SDK 傳進來的第一個參數不是使用者輸入，所以不往下傳
    journal_subscriptions: () => query("journal_subscriptions")(),
    reauth,
    remove_auth: removeAuth,
  };
}

function buildServer(env: Env, baseUrl: string) {
  const server = new McpServer({ name: "nycu-library-mcp-wrapper", version: VERSION });
  const handlers = createToolHandlers(env, baseUrl);

  server.registerTool(
    "search",
    {
      description: "搜尋陽明交大圖書館館藏，包含各校區館藏狀態與索書號。",
      inputSchema: z.object({
        query: z.string(),
        resource_type: z.string().optional(),
        search_by: z.string().optional(),
        access: z.string().optional(),
        scope: z.string().optional(),
        sort: z.string().optional(),
        offset: z.number().optional().describe("分頁位移量，配合 has_more 往後翻頁"),
        max: z.number().optional().describe("這次顯示在 content 裡的筆數上限，預設 5"),
      }),
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handlers.search
  );

  server.registerTool(
    "fetch",
    {
      description: "查詢我目前的圖書館帳戶：借閱中、預約中、採購申請。",
      annotations: {
        readOnlyHint: true,
        destructiveHint: false,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handlers.fetch
  );

  const readOnly = {
    readOnlyHint: true,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  };

  server.registerTool(
    "search_academic_papers",
    {
      description:
        "依主題搜尋學術論文（不是館藏書籍，找書請用 search）。用簡短的自然語言關鍵字，不支援布林運算；" +
        "找綜述論文時在關鍵字後面加 survey。結果不含摘要，要判斷相關性時，" +
        "用結果裡的 DOI 呼叫 get_paper_details 讀摘要。",
      inputSchema: z.object({
        query: z.string(),
        year_start: z.number().int().optional().describe("只找這一年以後出版的"),
        year_end: z.number().int().optional().describe("只找這一年以前出版的"),
        scope: z
          .enum(["global", "taiwan"])
          .optional()
          .describe("global（預設）：全球論文，適合理工醫；taiwan：台灣與人文社科資料，含碩博士論文"),
        search_mode: z
          .enum(["keyword", "semantic"])
          .optional()
          .describe("只對 global 有效。keyword（預設）比對關鍵字；semantic 依語意，適合用一句話描述主題"),
      }),
      annotations: readOnly,
    },
    handlers.search_academic_papers
  );

  server.registerTool(
    "get_paper_details",
    {
      description: "用 DOI 或 arXiv ID 取得一篇或多篇論文的標題與摘要。不要自行編造識別碼。",
      inputSchema: z.object({
        paper_ids: z
          .array(z.string())
          .min(1)
          .describe('DOI 或 arXiv ID，例如 ["10.18653/v1/2020.acl-main.463", "arXiv:2106.15928"]'),
      }),
      annotations: readOnly,
    },
    handlers.get_paper_details
  );

  server.registerTool(
    "paper_deep_dive",
    {
      description: "分析一篇論文的上下游：它的重要參考文獻，以及後續引用它的論文與綜述。",
      inputSchema: z.object({
        paper_id: z
          .string()
          .describe("DOI、arXiv ID（例如 arXiv:2106.09685），或 search_academic_papers 結果裡的 Paper ID"),
      }),
      annotations: readOnly,
    },
    handlers.paper_deep_dive
  );

  server.registerTool(
    "search_researchers",
    {
      description: "依姓名或研究主題找陽明交大的教授與研究人員，回傳研究興趣與近期論文。name 和 topic 至少要給一個。",
      inputSchema: z.object({
        name: z.string().optional().describe("中文或英文姓名，可以只給一部分"),
        topic: z.string().optional().describe("研究主題關鍵字，請用英文；用中文常會查不到"),
        limit: z.number().int().min(1).max(10).optional().describe("人數上限，預設 5"),
      }),
      annotations: readOnly,
    },
    handlers.search_researchers
  );

  server.registerTool(
    "get_researcher_papers",
    {
      description: "取得一位陽明交大教授的著作清單，可以依年份篩選。",
      inputSchema: z.object({
        researcher_id: z.string().describe("search_researchers 結果裡的 Researcher ID"),
        year_min: z.number().int().optional(),
        year_max: z.number().int().optional(),
        limit: z.number().int().min(1).max(100).optional().describe("篇數上限，預設 20"),
      }),
      annotations: readOnly,
    },
    handlers.get_researcher_papers
  );

  server.registerTool(
    "journal_search",
    {
      description:
        "找期刊，或看某本期刊最新一期的文章。query 和 issn 只能擇一：" +
        "先用 query 找到期刊的 ISSN，再用 issn 看最新一期。",
      inputSchema: z.object({
        query: z.string().optional().describe("期刊名稱關鍵字，用全名比縮寫好，可以用 OR，例如 nature OR cell"),
        issn: z.string().optional().describe("期刊的 ISSN，回傳最新一期的文章，每頁 10 篇"),
        offset: z.number().int().min(0).optional().describe("看最新一期時的分頁位移量，每次加 10"),
      }),
      annotations: readOnly,
    },
    handlers.journal_search
  );

  server.registerTool(
    "journal_subscriptions",
    {
      description: "列出我在圖書館追蹤的期刊，以及各期刊最新一期的文章。",
      annotations: readOnly,
    },
    handlers.journal_subscriptions
  );

  server.registerTool(
    "reauth",
    {
      description: "當任何查詢工具回報授權過期時呼叫，取得重新登入連結。",
      annotations: {
        readOnlyHint: false,
        destructiveHint: false,
        idempotentHint: false,
        openWorldHint: false,
      },
    },
    handlers.reauth
  );

  server.registerTool(
    "remove_auth",
    {
      description: "手動清除目前快取的 NYCU 授權，用於登出或懷疑 token 異常時。",
      annotations: {
        readOnlyHint: false,
        destructiveHint: true,
        idempotentHint: true,
        openWorldHint: false,
      },
    },
    handlers.remove_auth
  );

  return server;
}

export const apiHandler = {
  async fetch(request: Request, env: Env, ctx: ExecutionContext) {
    const baseUrl = new URL(request.url).origin;
    const handler = createMcpHandler(() => buildServer(env, baseUrl), { route: "/mcp" });
    return handler(request, env, ctx);
  },
};
