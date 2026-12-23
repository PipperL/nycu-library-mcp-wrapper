// ---------------------------------------------------------------------------
// 館藏查詢（search）與借閱帳戶（fetch）的正規化與輸出。純函式，不碰網路跟 KV。
// ---------------------------------------------------------------------------

// ---------------------------------------------------------------------------
// Catalog normalize（search 工具用）
// ---------------------------------------------------------------------------

export interface LocationInfo {
  location: string;
  availability: string;
  callNumber: string;
  unavailableReason: string;
  dueDate: string;
}

export interface CatalogItem {
  title: string;
  author: string;
  year: string;
  resourceType: string;
  access: string;
  primoId: string;
  link: string;
  locations: LocationInfo[];
}

export function normalizeCatalogItem(raw: any): CatalogItem {
  return {
    title: raw.title ?? "",
    author: raw.author ?? "",
    year: raw.year ?? "",
    resourceType: raw.type ?? "",
    access: raw.access ?? "",
    primoId: raw.primo_id ?? "",
    link: raw.link ?? "",
    locations: (raw.locations ?? []).map((loc: any) => ({
      location: loc.location ?? "",
      availability: loc.status ?? "",
      callNumber: loc.callNumber ?? "",
      unavailableReason: loc.unavailableReason ?? "",
      dueDate: loc.dueDate ?? "",
    })),
  };
}

/** upstream locations[].status 的已知值。available_in_institution 出現在 scope: "ust"（台聯大）的結果，
 *  代表書在聯盟其他學校可借，不是不可借閱。未知的值直接顯示原字串，不要猜。 */
const AVAILABILITY_LABELS: Record<string, string> = {
  available: "可借閱",
  available_in_institution: "他校館藏可借閱",
  unavailable: "不可借閱",
};

/** 電子資源沒有 locations，不標示的話看起來會像沒有館藏。 */
const ACCESS_LABELS: Record<string, string> = {
  online: "電子版（線上使用）",
  physical: "實體館藏",
};

/** upstream locations[].unavailableReason 的已知值，未知的值直接顯示原字串。 */
const UNAVAILABLE_REASON_LABELS: Record<string, string> = {
  Loan: "借出中",
  Acquisition: "採購中",
  "In Process": "處理中",
};

/** upstream 給的是 UTC 時間，Worker 的時區也是 UTC，要指定台灣時間才不會差一天。 */
const formatDate = (d: string) => (d ? new Date(d).toLocaleDateString("zh-TW", { timeZone: "Asia/Taipei" }) : "");

/** 例如「不可借閱（借出中，2026/12/30 到期）」。 */
function availabilityText(loc: LocationInfo): string {
  const label = AVAILABILITY_LABELS[loc.availability] ?? loc.availability;
  const details = [
    UNAVAILABLE_REASON_LABELS[loc.unavailableReason] ?? loc.unavailableReason,
    loc.dueDate && `${formatDate(loc.dueDate)} 到期`,
  ].filter(Boolean);
  return details.length ? `${label}（${details.join("，")}）` : label;
}

export function renderCatalogMarkdown(
  items: CatalogItem[],
  total: number,
  shown: number,
  hasMore: boolean
): string {
  let md = `### Catalog Results\n\n`;
  md +=
    hasMore || total > shown
      ? `Showing first ${shown} of ${total}+ catalog items.\n\n`
      : `Found ${total} catalog items.\n\n`;

  items.forEach((it, i) => {
    md += `#### ${i + 1}. ${it.title}\n`;
    if (it.author) md += `- Author: ${it.author}\n`;
    if (it.year) md += `- Year: ${it.year}\n`;
    if (it.resourceType) md += `- Type: ${it.resourceType}\n`;
    if (it.access) md += `- Access: ${ACCESS_LABELS[it.access] ?? it.access}\n`;
    if (it.locations.length) {
      md += `- Locations:\n`;
      it.locations.forEach((loc) => {
        md += `  - ${loc.location}｜${loc.callNumber}｜${availabilityText(loc)}\n`;
      });
    }
    if (it.link) md += `- Link: ${it.link}\n`;
    md += `\n`;
  });
  return md;
}

export function renderCatalogModelContent(items: CatalogItem[], total: number): string {
  let out = `Catalog search returned ${total} items.\n`;
  items.forEach((it, i) => {
    out += `${i + 1}. ${it.title}\n   Author: ${it.author}\n   Year: ${it.year}\n   Access: ${it.access}\n`;
    it.locations.forEach((loc) => {
      out += `   Location: ${loc.location} | CallNumber: ${loc.callNumber} | Status: ${loc.availability}${loc.unavailableReason && ` | Reason: ${loc.unavailableReason}`}${loc.dueDate && ` | Due: ${loc.dueDate}`}\n`;
    });
    out += `   Link: ${it.link}\n`;
  });
  return out;
}

// ---------------------------------------------------------------------------
// Account dashboard normalize（fetch 工具用：loans / requests / purchase_requests）
// 欄位名稱依「實際觀察到的 structuredContent」為準（snake_case）。
// requests / purchase_requests 目前沒有真實資料可驗證，欄位依 upstream fetch 工具的
// description 跟 upstream 自己的 dashboard UI（ui://widget/dashboard.html）實際讀取的欄位為準
// （2026-10-08 確認），舊版猜測的欄位名稱保留當 fallback。
// ---------------------------------------------------------------------------

export interface LoanItem {
  title: string;
  author: string;
  dueDate: string;
  loanDate: string;
  lastRenewDate: string;
  circDesk: string;
  resourceType: string;
  loanFine: string;
}

export interface RequestItem {
  title: string;
  author: string;
  status: string;
  pickupLocation: string;
  requestDate: string;
}

export interface PurchaseRequestItem {
  requestId: string;
  title: string;
  author: string;
  isbn: string;
  status: string;
  requestDate: string;
}

export function normalizeLoan(raw: any): LoanItem {
  return {
    title: raw.title ?? "",
    author: raw.author ?? "",
    dueDate: raw.due_date ?? "",
    loanDate: raw.loan_date ?? "",
    lastRenewDate: raw.last_renew_date ?? "",
    circDesk: raw.circ_desk ?? "",
    resourceType: raw.resource_type ?? "",
    loanFine: raw.loan_fine ?? "",
  };
}

/** upstream 的狀態欄位可能是字串，也可能是 Alma 風格的 { value, desc } 物件（upstream 自己的 UI 兩種都處理）。 */
function statusText(v: any): string {
  if (typeof v === "string") return v.trim();
  if (v && typeof v === "object") return String(v.desc || v.value || "");
  return "";
}

export function normalizeRequest(raw: any): RequestItem {
  return {
    title: raw.title ?? "",
    author: raw.author ?? "",
    status: statusText(raw.request_status) || statusText(raw.status),
    pickupLocation: raw.pickup_location ?? raw.pickupLocation ?? "",
    requestDate: raw.request_date ?? "",
  };
}

export function normalizePurchaseRequest(raw: any): PurchaseRequestItem {
  return {
    requestId: raw.request_id ?? "",
    title: raw.title ?? "",
    author: raw.author ?? "",
    isbn: raw.isbn ?? "",
    // 跟 upstream UI 一樣：status 優先，取不到才用 request_status
    status: statusText(raw.status) || statusText(raw.request_status),
    requestDate: raw.request_date ?? raw.created_at ?? raw.createdAt ?? "",
  };
}

export function renderAccountMarkdown(loans: LoanItem[], requests: RequestItem[], purchaseRequests: PurchaseRequestItem[]): string {
  let md = `### My Library Account\n\n`;
  md += `${loans.length} loans, ${requests.length} requests, ${purchaseRequests.length} purchase requests\n\n`;

  if (loans.length) {
    md += `#### 借閱中\n\n`;
    loans.forEach((l, i) => {
      const due = formatDate(l.dueDate);
      md += `${i + 1}. **${l.title}**（${l.author}）\n   - 到期日：${due}${l.loanFine ? `　罰款：${l.loanFine}` : ""}\n`;
      const history = [
        l.loanDate && `借出日期：${formatDate(l.loanDate)}`,
        l.lastRenewDate && `最後續借：${formatDate(l.lastRenewDate)}`,
        l.circDesk && `借出館別：${l.circDesk}`,
      ].filter(Boolean);
      if (history.length) md += `   - ${history.join("　")}\n`;
    });
    md += `\n`;
  }
  if (requests.length) {
    md += `#### 預約中\n\n`;
    requests.forEach((r, i) => {
      md += `${i + 1}. **${r.title}**${r.author ? `（${r.author}）` : ""}\n   - 狀態：${r.status || "未知"}`;
      if (r.pickupLocation) md += `　取書地點：${r.pickupLocation}`;
      if (r.requestDate) md += `　預約日期：${formatDate(r.requestDate)}`;
      md += `\n`;
    });
    md += `\n`;
  }
  if (purchaseRequests.length) {
    md += `#### 採購申請\n\n`;
    purchaseRequests.forEach((p, i) => {
      md += `${i + 1}. **${p.title}**${p.author ? `（${p.author}）` : ""}\n   - 狀態：${p.status || "未知"}`;
      if (p.isbn) md += `　ISBN：${p.isbn}`;
      if (p.requestDate) md += `　申請日期：${formatDate(p.requestDate)}`;
      md += `\n`;
    });
  }
  return md;
}

export function renderAccountModelContent(loans: LoanItem[], requests: RequestItem[], purchaseRequests: PurchaseRequestItem[]): string {
  let out = `Account dashboard: ${loans.length} loans, ${requests.length} requests, ${purchaseRequests.length} purchase requests.\n`;
  loans.forEach((l, i) => {
    out += `Loan ${i + 1}: ${l.title} | Author: ${l.author} | Due: ${l.dueDate} | Loaned: ${l.loanDate} | Renewed: ${l.lastRenewDate || "none"} | Desk: ${l.circDesk} | Fine: ${l.loanFine || "none"}\n`;
  });
  requests.forEach((r, i) => {
    out += `Request ${i + 1}: ${r.title} | Author: ${r.author} | Status: ${r.status} | Pickup: ${r.pickupLocation} | Requested: ${r.requestDate}\n`;
  });
  purchaseRequests.forEach((p, i) => {
    out += `PurchaseRequest ${i + 1}: ${p.title} | Author: ${p.author} | ISBN: ${p.isbn} | Status: ${p.status} | Requested: ${p.requestDate}\n`;
  });
  return out;
}

/** 優先讀 structuredContent（乾淨的 JSON），content[].text 可能帶 "[ui_payload]" 前綴，作為備援才嘗試清洗解析。 */
export function extractPayload(toolResult: any): any {
  if (toolResult?.structuredContent) return toolResult.structuredContent;

  const textBlock = toolResult?.content?.find((c: any) => c.type === "text");
  if (textBlock?.text) {
    const idx = textBlock.text.indexOf("{");
    if (idx >= 0) {
      try {
        return JSON.parse(textBlock.text.slice(idx));
      } catch {
        return null;
      }
    }
  }
  return null;
}

// ---------------------------------------------------------------------------
// 正規化輸出建構
// ---------------------------------------------------------------------------

export function buildCatalogResult(payload: any, max: number) {
  const items: CatalogItem[] = (payload.data ?? []).map(normalizeCatalogItem);
  const shown = items.slice(0, max);
  const hasMore = items.length > shown.length;

  const summary = hasMore
    ? `Showing first ${shown.length} of ${items.length}+ catalog items.`
    : `Found ${items.length} catalog items.`;

  const content = renderCatalogMarkdown(shown, items.length, shown.length, hasMore);
  const modelContent = renderCatalogModelContent(shown, items.length);

  return {
    content: [{ type: "text" as const, text: content }],
    structuredContent: {
      summary,
      viewType: "catalog",
      normalized_data: { items: shown, has_more: hasMore },
      model_content: modelContent,
      original_payload: payload,
    },
  };
}

export function buildAccountResult(payload: any) {
  const loans: LoanItem[] = (payload.data.loans ?? []).map(normalizeLoan);
  const requests: RequestItem[] = (payload.data.requests ?? []).map(normalizeRequest);
  const purchaseRequests: PurchaseRequestItem[] = (payload.data.purchase_requests ?? []).map(normalizePurchaseRequest);

  const summary = `${loans.length} loans, ${requests.length} requests, ${purchaseRequests.length} purchase requests.`;
  const content = renderAccountMarkdown(loans, requests, purchaseRequests);
  const modelContent = renderAccountModelContent(loans, requests, purchaseRequests);

  return {
    content: [{ type: "text" as const, text: content }],
    structuredContent: {
      summary,
      viewType: "account_dashboard",
      normalized_data: { loans, requests, purchase_requests: purchaseRequests },
      model_content: modelContent,
      original_payload: payload,
    },
  };
}

/** 依實際 payload 形狀判斷是 catalog 還是 account dashboard，viewType 缺失時用形狀推斷。
 *  catalog 的 data 是陣列本身（不是 { items: [...] }），account dashboard 才是帶 loans/requests 的物件。
 *
 *  upstream 實際回傳的 account dashboard payload，viewType 欄位的值是 "dashboard"，
 *  不是原本以為（也是這個 wrapper 自己 structuredContent.viewType 對外用的）"account_dashboard"——
 *  兩者容易搞混。這裡兩個字串都接受，靠後面的形狀推斷當保險，避免 upstream 未來又換一種
 *  拼法時，這個明確比對分支又悄悄變成永遠不會命中的死碼（先前只靠形狀推斷硬撐，沒被發現）。 */
export function routePayload(payload: any, max: number) {
  if (!payload) return null;

  if (payload.viewType === "catalog" || Array.isArray(payload.data)) {
    return buildCatalogResult(payload, max);
  }
  if (
    payload.viewType === "dashboard" ||
    payload.viewType === "account_dashboard" ||
    Array.isArray(payload.data?.loans) ||
    Array.isArray(payload.data?.requests) ||
    Array.isArray(payload.data?.purchase_requests)
  ) {
    return buildAccountResult(payload);
  }
  return null;
}
