import { describe, it, expect } from "vitest";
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
} from "../src/research-tools";

// ---------------------------------------------------------------------------
// Fixtures 的欄位與巢狀結構取自 2026-12-23 實際呼叫 upstream 的回傳（內容是公開的
// 書目資料，有刪減筆數）。例外：journal_subscriptions 有資料時的形狀沒有真實回傳
// 可用，是依 upstream 的 UI 程式碼組出來的。
// ---------------------------------------------------------------------------

const text = (t: string) => ({ content: [{ type: "text", text: t }], isError: false });

describe("parseResearchPayload", () => {
  it("優先用 structuredContent", () => {
    expect(parseResearchPayload({ structuredContent: { a: 1 }, content: [] })).toEqual({ a: 1 });
  });

  it("content text 是 JSON 陣列時，解析成陣列而不是第一個物件", () => {
    expect(parseResearchPayload(text('[{"title":"A"},{"title":"B"}]'))).toEqual([{ title: "A" }, { title: "B" }]);
  });

  it("沒有 structuredContent 時，解析 [ui_payload] 後面的 JSON", () => {
    expect(parseResearchPayload(text('Found 0 {x}.\n\n[ui_payload]{"data":[]}'))).toEqual({ data: [] });
  });

  it("content 是空陣列（upstream 查無結果）時回傳 []", () => {
    expect(parseResearchPayload({ content: [], isError: false })).toEqual([]);
  });

  it("不是 JSON 時回傳 null，不拋錯", () => {
    expect(parseResearchPayload(text("oops"))).toBeNull();
    expect(parseResearchPayload(undefined)).toBeNull();
  });
});

describe("upstreamErrorMessage", () => {
  const check = (r: any) => upstreamErrorMessage(r, parseResearchPayload(r));

  it("REQUEST_FAILED 404：說明查無資料，且不洩漏 upstream 內部網址", () => {
    const msg = check(
      text('{"error":"REQUEST_FAILED","message":"Client error \'404 Not Found\' for url \'http://192.0.2.1/papers/graph?id=x\'"}')
    );
    expect(msg).toContain("查無");
    expect(msg).not.toContain("192.0.2.1");
  });

  it("REQUEST_FAILED 其他狀態：說明暫時無法完成，且不洩漏內部網址", () => {
    const msg = check(text('{"error":"REQUEST_FAILED","message":"Server error \'500\' for url \'http://192.0.2.1/x404\'"}'));
    expect(msg).toContain("稍後再試");
    expect(msg).not.toContain("192.0.2.1");
  });

  it("VALIDATION_ERROR：保留 upstream 的說明讓模型能修正參數", () => {
    expect(check(text('{"error":"VALIDATION_ERROR","message":"Provide query or issn, not both"}'))).toContain(
      "Provide query or issn, not both"
    );
  });

  it("isError: true 的純文字錯誤也會被辨識", () => {
    expect(check({ isError: true, content: [{ type: "text", text: "Input validation error" }] })).toContain(
      "Input validation error"
    );
  });

  it("正常結果（物件、陣列、空結果）回傳 null", () => {
    expect(check({ structuredContent: { data: [] } })).toBeNull();
    expect(check(text('[{"title":"A"}]'))).toBeNull();
    expect(check({ content: [], isError: false })).toBeNull();
  });
});

describe("buildPapersResult", () => {
  it("global：列出引用數、DOI 與可用於 paper_deep_dive 的 Paper ID", () => {
    const r = buildPapersResult({
      data: [{ graph_id: "276779027", title: "NciaNet", year: 2025, doi: "10.1109/JBHI.2025.3547741", venue: "IEEE JBHI", citations: 0 }],
      viewType: "academic",
    })!;
    const md = r.content[0].text;
    expect(md).toContain("NciaNet");
    expect(md).toContain("被引用次數：0");
    expect(md).toContain("https://doi.org/10.1109/JBHI.2025.3547741");
    expect(md).toContain("Paper ID：276779027");
  });

  it("graph_id 就是 DOI 時不重複列出", () => {
    const md = buildPapersResult({ data: [{ graph_id: "10.1/x", doi: "10.1/x", title: "T" }] })!.content[0].text;
    expect(md).not.toContain("Paper ID");
  });

  it("taiwan：沒有 doi、citations、graph_id 時不留下空欄位", () => {
    const md = buildPapersResult({
      data: [{ title: "澳洲原住民權利與轉型正義", year: "2016-09-01", primo_id: "cdi_1", hasAbstract: true, venue: "台灣原住民族研究學報" }],
    })!.content[0].text;
    expect(md).toContain("Primo ID：cdi_1");
    expect(md).not.toMatch(/DOI|被引用次數|Paper ID|undefined|null/);
  });

  it("沒有結果時明確說查無", () => {
    expect(buildPapersResult({ data: [] })!.content[0].text).toContain("查無");
  });

  it("形狀不符時回傳 null，交給 fallback", () => {
    expect(buildPapersResult({ data: { loans: [] } })).toBeNull();
    expect(buildPapersResult(null)).toBeNull();
  });
});

describe("buildPaperDetailsResult", () => {
  const LORA = { arxiv_id: "2106.09685", title: "LoRA", abstract: "An important paradigm" };

  it("列出摘要與 arXiv 連結", () => {
    const md = buildPaperDetailsResult([LORA], 1)!.content[0].text;
    expect(md).toContain("An important paradigm");
    expect(md).toContain("https://arxiv.org/abs/2106.09685");
    expect(md).not.toContain("查無");
  });

  it("upstream 默默略過查不到的 ID 時，要說明少了幾個", () => {
    expect(buildPaperDetailsResult([LORA], 3)!.content[0].text).toContain("另有 2 個識別碼查無資料");
  });

  it("全部查不到時明確說查無", () => {
    expect(buildPaperDetailsResult([], 1)!.content[0].text).toContain("查無");
  });
});

describe("buildDeepDiveResult", () => {
  const related = (title: string, extra = {}) => ({ corpusid: 1, title, year: 2023, venue: "V", influentialcitationcount: 0, ...extra });

  it("上游、下游論文、綜述與同期研究都逐筆列出", () => {
    const r = buildDeepDiveResult({
      seed: { corpusid: 235458009, title: "LoRA", abstract: "ABS", year: 2021, citationcount: 19201 },
      upstream: [related("UP", { tldr: "TLDR", cocitation_count: 1.02 })],
      downstream: { papers: [related("DOWN", { overlap_ref: 25 })], surveys: [related("SURVEY", { overlap_ref: 17 })] },
      parallel_work: [related("PARALLEL")],
      summary: { n_cites_kept: 962, weak_coupling: false, regime: "dense" },
    })!;
    const md = r.content[0].text;
    for (const s of ["LoRA", "ABS", "19201", "UP", "TLDR", "DOWN", "共同參考文獻 25", "SURVEY", "PARALLEL"]) {
      expect(md).toContain(s);
    }
    expect(md).toContain("不是完整的引用清單");
  });

  it("downstream、parallel_work 缺漏時不拋錯", () => {
    expect(buildDeepDiveResult({ seed: { title: "T" } })!.content[0].text).toContain("（無）");
  });

  it("沒有 seed 時回傳 null", () => {
    expect(buildDeepDiveResult({})).toBeNull();
  });
});

describe("教授研究", () => {
  const ID = "63198d41-6ea7-42d5-ae5d-36058fca49e7";
  const PAPER = { title: "P1", year: 2026, doi: "10.1/p", type: "ContributionToJournal", subjects: ["Software"] };

  it("從 portal_url 取出 Researcher ID，讓模型能接著查著作", () => {
    const r = buildResearchersResult([
      {
        name_en: "Jen-Tzung Chien", name_zh: "簡仁宗", title: "Professor", orcid: "0000-0003-3466-8941",
        research_interests: "Machine Learning\nComputer Vision", portal_url: `https://scholar.nycu.edu.tw/en/persons/${ID}`,
        matching_papers: 320, papers: [PAPER],
      },
    ])!;
    expect(r.structuredContent.normalized_data.researchers[0].researcherId).toBe(ID);
    const md = r.content[0].text;
    expect(md).toContain(`Researcher ID：${ID}`);
    expect(md).toContain("簡仁宗 Jen-Tzung Chien");
    expect(md).toContain("Machine Learning；Computer Vision");
    expect(md).toContain("P1（2026）");
  });

  it("缺欄位時不拋錯", () => {
    expect(() => buildResearchersResult([{}])).not.toThrow();
  });

  it("查無教授、查無著作時都明確說查無", () => {
    expect(buildResearchersResult([])!.content[0].text).toContain("查無");
    expect(buildResearcherPapersResult([])!.content[0].text).toContain("查無");
  });

  it("著作清單逐筆列出", () => {
    expect(buildResearcherPapersResult([PAPER])!.content[0].text).toContain("1. P1（2026）　DOI：10.1/p");
  });
});

describe("期刊", () => {
  const ARTICLE = { title: "Article A", type: "article", author: "Wetzstein, Gordon", doi: "10.1/a", open_url: "https://nycu.example/a", locations: [] };

  it("query 模式：列出 ISSN 與 SJR", () => {
    const md = buildJournalSearchResult({
      data: { total: 1, journals: [{ id: 13191, title: "Nature", issn: "00280836", sjrValue: 19.713, browzineEnabled: true }] },
      viewType: "journal_search",
    })!.content[0].text;
    expect(md).toContain("ISSN：00280836");
    expect(md).toContain("SJR：19.713");
  });

  it("issn 模式：列出文章，還有下一頁時告訴模型 offset", () => {
    const r = buildJournalSearchResult({
      data: { issn: "01628828", title: "TPAMI", issueTitle: "Vol. 48 Issue 10", publishDate: "", total_articles: 100, offset: 10, articles: [ARTICLE] },
      viewType: "journal",
    })!;
    const md = r.content[0].text;
    expect(md).toContain("offset=11");
    expect(md).toContain("11. Article A"); // 編號接續前一頁
    expect(md).toContain("https://nycu.example/a");
    expect(md).toContain("最新一期：Vol. 48 Issue 10\n"); // publishDate 是空字串時不留下多餘標點
    expect(r.structuredContent.normalized_data.has_more).toBe(true);
  });

  it("issn 模式：最後一頁、以及 offset 超出範圍時，不再提示下一頁", () => {
    const page = (offset: number, articles: any[]) =>
      buildJournalSearchResult({ data: { title: "T", total_articles: 11, offset, articles } })!;
    expect(page(10, [ARTICLE]).structuredContent.normalized_data.has_more).toBe(false);
    expect(page(5, []).structuredContent.normalized_data.has_more).toBe(false);
  });

  it("訂閱清單：列出期刊與最新一期文章", () => {
    const md = buildJournalSubscriptionsResult({
      data: { total: 1, journals: [{ id: 1, title: "Nature", issn: "00280836", sjrValue: 19.7, issueTitle: "Vol. 661", publishDate: "2027-01-07", total_articles: 1, articles: [ARTICLE] }] },
    })!.content[0].text;
    expect(md).toContain("目前追蹤 1 本期刊");
    expect(md).toContain("最新一期：Vol. 661，2027-01-07");
    expect(md).toContain("Article A");
  });

  it("沒有訂閱、查無期刊時明確說明；形狀不符時回傳 null", () => {
    expect(buildJournalSubscriptionsResult({ data: { total: 0, journals: [] } })!.content[0].text).toContain("沒有追蹤");
    expect(buildJournalSearchResult({ data: { total: 0, journals: [] } })!.content[0].text).toContain("查無");
    expect(buildJournalSearchResult({})).toBeNull();
    expect(buildJournalSubscriptionsResult({})).toBeNull();
  });
});
