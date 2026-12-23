// ---------------------------------------------------------------------------
// 論文／教授／期刊工具的正規化與輸出（純函式，不碰網路跟 KV）。
// 欄位以 2026-12-23 實際呼叫 upstream 的回傳為準，不是照 description 寫的：
// 例如引用數 description 寫 citationCount，實際是 citations（兩個都接受）。
// ---------------------------------------------------------------------------

/** 解析 upstream 的 tool result。三種形狀都要處理：
 *  - 有 UI 卡片的工具：structuredContent
 *  - 其他工具：content text 是純 JSON（可能是陣列，所以不能用 extractPayload 找第一個 "{"）
 *  - 查無結果的清單類工具：content 是空陣列，回傳 [] */
export function parseResearchPayload(toolResult: any): any {
  if (toolResult?.structuredContent) return toolResult.structuredContent;
  if (Array.isArray(toolResult?.content) && toolResult.content.length === 0) return [];

  const text = toolResult?.content?.find((c: any) => c.type === "text")?.text;
  if (typeof text !== "string") return null;
  const marker = "[ui_payload]";
  const idx = text.indexOf(marker);
  try {
    return JSON.parse(idx >= 0 ? text.slice(idx + marker.length) : text);
  } catch {
    return null;
  }
}

/** upstream 的錯誤大多以 isError: false 回傳，內容是 { error, message }，所以不能只看 isError。
 *  REQUEST_FAILED 的 message 會帶 upstream 內部服務的網址，不能原樣轉給使用者。
 *  不是錯誤時回傳 null。 */
export function upstreamErrorMessage(toolResult: any, payload: any): string | null {
  if (payload && !Array.isArray(payload) && typeof payload.error === "string") {
    const message = typeof payload.message === "string" ? payload.message : "";
    if (payload.error === "REQUEST_FAILED") {
      return /\b404\b/.test(message)
        ? "圖書館服務查無這筆資料，請確認識別碼是否正確。"
        : "圖書館服務暫時無法完成這個查詢，請稍後再試。";
    }
    return `圖書館服務回報錯誤（${payload.error}）：${redactUrls(message)}`;
  }
  if (toolResult?.isError) {
    const text = toolResult.content?.find((c: any) => c.type === "text")?.text ?? "";
    return `圖書館服務回報錯誤：${redactUrls(text) || "未知錯誤"}`;
  }
  return null;
}

const redactUrls = (s: string) => s.replace(/https?:\/\/[^\s'"]+/g, "[網址已隱藏]");

function buildResult(viewType: string, summary: string, body: string, normalized: any, original: any) {
  const text = body ? `${summary}\n\n${body}` : summary;
  return {
    content: [{ type: "text" as const, text }],
    structuredContent: {
      summary,
      viewType,
      normalized_data: normalized,
      model_content: text,
      original_payload: original,
    },
  };
}

const str = (v: any): string => (v === null || v === undefined ? "" : String(v));
const num = (v: any): number | null => (typeof v === "number" ? v : null);
const doiUrl = (doi: string) => `https://doi.org/${encodeURI(doi)}`;
const field = (label: string, value: string | number | null) =>
  value === null || value === "" ? "" : `- ${label}：${value}\n`;

// --- search_academic_papers ------------------------------------------------

export function normalizePaper(raw: any) {
  return {
    title: str(raw.title),
    author: str(raw.author),
    year: str(raw.year),
    venue: str(raw.venue),
    doi: str(raw.doi),
    citations: num(raw.citations ?? raw.citationCount),
    /** global 才有，可直接當 paper_deep_dive 的 paper_id（數字 corpus ID 或 DOI） */
    graphId: str(raw.graph_id),
    /** taiwan 才有 */
    primoId: str(raw.primo_id),
    openUrl: str(raw.open_url),
  };
}

export function buildPapersResult(payload: any) {
  if (!Array.isArray(payload?.data)) return null;
  const papers = payload.data.map(normalizePaper);
  const body = papers
    .map(
      (p: ReturnType<typeof normalizePaper>, i: number) =>
        `#### ${i + 1}. ${p.title}\n` +
        field("作者", p.author) +
        field("年份", p.year) +
        field("期刊／會議", p.venue) +
        field("被引用次數", p.citations) +
        field("DOI", p.doi && `${p.doi}（${doiUrl(p.doi)}）`) +
        // graph_id 有時就是 DOI，重複時不再列一次
        field("Paper ID", p.graphId !== p.doi ? p.graphId : "") +
        field("Primo ID", p.primoId) +
        field("全文連結", p.openUrl)
    )
    .join("\n");
  const summary = papers.length ? `找到 ${papers.length} 篇論文。` : "查無符合的論文。";
  return buildResult("academic_papers", summary, body, { papers }, payload);
}

// --- get_paper_details -----------------------------------------------------

export function buildPaperDetailsResult(payload: any, requestedCount: number) {
  if (!Array.isArray(payload)) return null;
  const papers = payload.map((raw: any) => ({
    title: str(raw.title),
    doi: str(raw.doi),
    arxivId: str(raw.arxiv_id),
    abstract: str(raw.abstract),
  }));
  const body = papers
    .map(
      (p, i) =>
        `#### ${i + 1}. ${p.title}\n` +
        field("DOI", p.doi && `${p.doi}（${doiUrl(p.doi)}）`) +
        field("arXiv", p.arxivId && `${p.arxivId}（https://arxiv.org/abs/${p.arxivId}）`) +
        field("摘要", p.abstract || "（無摘要）")
    )
    .join("\n");
  // upstream 對查不到的 ID 直接略過、不說明，這裡補上，免得模型以為全部都查到了
  const missing = requestedCount - papers.length;
  const summary =
    (papers.length ? `取得 ${papers.length} 篇論文的詳細資料。` : "查無這些論文的詳細資料。") +
    (papers.length && missing > 0 ? `另有 ${missing} 個識別碼查無資料。` : "");
  return buildResult("paper_details", summary, body, { papers }, payload);
}

// --- paper_deep_dive -------------------------------------------------------

function normalizeRelatedPaper(raw: any) {
  return {
    title: str(raw.title),
    year: str(raw.year),
    venue: str(raw.venue),
    corpusId: str(raw.corpusid),
    influentialCitations: num(raw.influentialcitationcount),
    overlapRefs: num(raw.overlap_ref),
    tldr: str(raw.tldr),
  };
}

export function buildDeepDiveResult(payload: any) {
  if (!payload?.seed) return null;
  const list = (v: any) => (Array.isArray(v) ? v.map(normalizeRelatedPaper) : []);
  const seed = {
    title: str(payload.seed.title),
    year: str(payload.seed.year),
    corpusId: str(payload.seed.corpusid),
    citations: num(payload.seed.citationcount),
    abstract: str(payload.seed.abstract),
  };
  const data = {
    seed,
    upstream: list(payload.upstream),
    downstream_papers: list(payload.downstream?.papers),
    downstream_surveys: list(payload.downstream?.surveys),
    parallel_work: list(payload.parallel_work),
  };

  const section = (heading: string, items: ReturnType<typeof normalizeRelatedPaper>[]) =>
    `#### ${heading}（${items.length}）\n\n` +
    (items.length
      ? items
          .map((p, i) => {
            const meta = [
              p.year,
              p.venue,
              p.influentialCitations === null ? "" : `具影響力引用 ${p.influentialCitations}`,
              p.overlapRefs === null ? "" : `共同參考文獻 ${p.overlapRefs}`,
              p.corpusId && `Paper ID ${p.corpusId}`,
            ].filter(Boolean);
            return `${i + 1}. **${p.title}**\n   - ${meta.join("｜")}\n` + (p.tldr ? `   - ${p.tldr}\n` : "");
          })
          .join("")
      : "（無）\n");

  const body =
    `### ${seed.title}\n` +
    field("年份", seed.year) +
    field("被引用次數", seed.citations) +
    field("Paper ID", seed.corpusId) +
    field("摘要", seed.abstract) +
    "\n" +
    [
      section("上游：重要參考文獻", data.upstream),
      section("下游：引用它的論文", data.downstream_papers),
      section("下游：引用它的綜述", data.downstream_surveys),
      ...(data.parallel_work.length ? [section("同期相關研究", data.parallel_work)] : []),
    ].join("\n");
  // 列出的是 upstream 挑選過的代表論文，不是完整清單，要講明白
  const summary = "論文上下游分析（以下為挑選過的代表論文，不是完整的引用清單）。";
  return buildResult("paper_deep_dive", summary, body, data, payload);
}

// --- search_researchers / get_researcher_papers ----------------------------

const UUID = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/i;

function normalizePublication(raw: any) {
  return {
    title: str(raw.title),
    year: str(raw.year),
    doi: str(raw.doi),
    type: str(raw.type),
    subjects: (Array.isArray(raw.subjects) ? raw.subjects : []).map(str),
  };
}

const renderPublication = (p: ReturnType<typeof normalizePublication>, i: number, indent = "") =>
  `${indent}${i + 1}. ${p.title}${p.year ? `（${p.year}）` : ""}${p.doi ? `　DOI：${p.doi}` : ""}\n`;

export function buildResearchersResult(payload: any) {
  if (!Array.isArray(payload)) return null;
  const researchers = payload.map((raw: any) => ({
    // upstream 沒有獨立的 id 欄位，get_researcher_papers 要用的 UUID 只出現在 portal_url 裡
    researcherId: str(raw.portal_url).match(UUID)?.[0] ?? "",
    nameZh: str(raw.name_zh),
    nameEn: str(raw.name_en),
    title: str(raw.title),
    orcid: str(raw.orcid),
    researchInterests: str(raw.research_interests),
    portalUrl: str(raw.portal_url),
    matchingPapers: num(raw.matching_papers),
    papers: (Array.isArray(raw.papers) ? raw.papers : []).map(normalizePublication),
  }));
  const body = researchers
    .map(
      (r, i) =>
        `#### ${i + 1}. ${[r.nameZh, r.nameEn].filter(Boolean).join(" ")}\n` +
        field("職稱", r.title) +
        field("研究興趣", r.researchInterests.replace(/\s*\n\s*/g, "；")) +
        field("ORCID", r.orcid) +
        field("個人頁面", r.portalUrl) +
        field("Researcher ID", r.researcherId) +
        field("符合的論文數", r.matchingPapers) +
        (r.papers.length
          ? `- 近期論文：\n${r.papers.map((p: any, j: number) => renderPublication(p, j, "  ")).join("")}`
          : "")
    )
    .join("\n");
  const summary = researchers.length ? `找到 ${researchers.length} 位教授／研究人員。` : "查無符合的教授／研究人員。";
  return buildResult("researchers", summary, body, { researchers }, payload);
}

export function buildResearcherPapersResult(payload: any) {
  if (!Array.isArray(payload)) return null;
  const papers = payload.map(normalizePublication);
  const summary = papers.length ? `取得 ${papers.length} 篇著作。` : "查無符合條件的著作。";
  return buildResult("researcher_papers", summary, papers.map((p, i) => renderPublication(p, i)).join(""), { papers }, payload);
}

// --- journal_search / journal_subscriptions --------------------------------

/** 期刊的共用欄位。journal_search 的 query 模式只有基本資料，issn 模式跟
 *  journal_subscriptions 才有最新一期。後者有資料時的欄位是依 upstream 的 UI 程式碼
 *  （ui://widget/dashboard.html）確認的，還沒有真實資料可對照。 */
export function normalizeJournal(raw: any) {
  return {
    id: num(raw.id),
    title: str(raw.title),
    issn: str(raw.issn),
    sjr: num(raw.sjrValue),
    issueTitle: str(raw.issueTitle),
    publishDate: str(raw.publishDate),
    totalArticles: num(raw.total_articles),
    articles: (Array.isArray(raw.articles) ? raw.articles : []).map((a: any) => ({
      title: str(a.title),
      author: str(a.author),
      doi: str(a.doi),
      openUrl: str(a.open_url),
    })),
  };
}

type Journal = ReturnType<typeof normalizeJournal>;

const renderJournal = (j: Journal, heading: string, offset = 0) =>
  `#### ${heading}\n` +
  field("ISSN", j.issn) +
  field("SJR", j.sjr) +
  field("最新一期", [j.issueTitle, j.publishDate].filter(Boolean).join("，")) +
  field("本期文章數", j.totalArticles) +
  (j.articles.length
    ? `- 文章：\n` +
      j.articles
        .map(
          (a: Journal["articles"][number], i: number) =>
            `  ${offset + i + 1}. ${a.title}${a.author ? `｜${a.author}` : ""}${a.doi ? `｜DOI：${a.doi}` : ""}\n` +
            (a.openUrl ? `     - 全文：${a.openUrl}\n` : "")
        )
        .join("")
    : "");

const renderJournals = (journals: Journal[]) =>
  journals.map((j, i) => renderJournal(j, `${i + 1}. ${j.title}`)).join("\n");

export function buildJournalSearchResult(payload: any) {
  const data = payload?.data;
  if (Array.isArray(data?.journals)) {
    const journals: Journal[] = data.journals.map(normalizeJournal);
    const summary = journals.length ? `找到 ${journals.length} 本期刊。` : "查無符合的期刊。";
    return buildResult("journal_search", summary, renderJournals(journals), { journals }, payload);
  }
  if (Array.isArray(data?.articles)) {
    const journal = normalizeJournal(data);
    const offset = num(data.offset) ?? 0;
    const next = offset + journal.articles.length;
    const hasMore = journal.articles.length > 0 && next < (journal.totalArticles ?? 0);
    const summary =
      `${journal.title} 最新一期，本次顯示 ${journal.articles.length} 篇，共 ${journal.totalArticles ?? next} 篇。` +
      (hasMore ? `還有更多，用 offset=${next} 取得下一頁。` : "");
    return buildResult(
      "journal_issue",
      summary,
      renderJournal(journal, journal.title, offset),
      { journal, offset, has_more: hasMore },
      payload
    );
  }
  return null;
}

export function buildJournalSubscriptionsResult(payload: any) {
  if (!Array.isArray(payload?.data?.journals)) return null;
  const journals: Journal[] = payload.data.journals.map(normalizeJournal);
  const summary = journals.length ? `目前追蹤 ${journals.length} 本期刊。` : "目前沒有追蹤任何期刊。";
  return buildResult("journal_subscriptions", summary, renderJournals(journals), { journals }, payload);
}
