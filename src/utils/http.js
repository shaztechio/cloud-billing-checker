/**
 * HTTP JSON fetch helper with timeout and concise error formatting.
 */

export async function httpGetJson(url, headers = {}, timeoutMs = 30000) {
  let resp;
  try {
    resp = await fetch(url, {
      method: "GET",
      headers,
      signal: AbortSignal.timeout(timeoutMs),
    });
  } catch (err) {
    throw new Error(`Network error: ${err?.message || String(err)}`);
  }

  const text = await resp.text();
  if (!resp.ok) {
    const snippet = text.slice(0, 300).trim();
    throw new Error(`HTTP ${resp.status}:${snippet ? ` ${snippet}` : ""}`);
  }
  if (!text.trim()) return {};
  try {
    return JSON.parse(text);
  } catch (err) {
    throw new Error(`Invalid JSON response: ${err?.message || String(err)}`);
  }
}
