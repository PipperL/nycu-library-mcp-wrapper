/** 寫一筆結構化 log 到 Workers Logs（JSON 會自動建立欄位索引，可以用 event、flow 篩選）。
 *  不要傳入 token、授權碼、state、nonce、grantId，也不要傳入使用者的查詢內容或借閱資料。 */
export function logEvent(event: string, fields: Record<string, string | number | null | undefined> = {}): void {
  console.log(JSON.stringify({ event, ...fields }));
}
