// Kitchen Magic read-only proxy. Server-side only: the credential lives in Netlify
// environment variables (KM_BASE_URL, KM_CLIENT_ID, KM_CLIENT_KEY) and is never sent to
// the browser. GET only, ONE Kitchen Magic request per invocation; the browser spaces
// the calls and applies the retry rules. Only whitelisted endpoints are reachable.
// Nothing is logged except status, code and request id.

const OPS = { stores: "/api/v1/stores", "item-sales": "item-sales", "modifier-sales": "modifier-sales" };
const DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const STORE_RE = /^[A-Za-z0-9_-]{1,40}$/;

function reply(status, body, extra) {
  return { statusCode: status, headers: Object.assign({ "Content-Type": "application/json", "Cache-Control": "no-store" }, extra || {}), body: JSON.stringify(body) };
}
function bad(msg) { return reply(400, { ok: false, status: 400, code: "invalid_request", message: msg }); }

exports.handler = async function (event) {
  if (event.httpMethod !== "GET") return reply(405, { ok: false, status: 405, code: "method_not_allowed" });

  const { KM_BASE_URL, KM_CLIENT_ID, KM_CLIENT_KEY, KM_ACCESS_TOKEN } = process.env;
  if (!KM_BASE_URL || !KM_CLIENT_ID || !KM_CLIENT_KEY) return reply(500, { ok: false, status: 500, code: "not_configured", message: "Kitchen Magic environment variables are not set on this site." });
  if (!KM_ACCESS_TOKEN) return reply(500, { ok: false, status: 500, code: "not_configured", message: "KM_ACCESS_TOKEN is not set on this site." });
  if ((event.headers["x-zazzos-token"] || "") !== KM_ACCESS_TOKEN) return reply(401, { ok: false, status: 401, code: "app_unauthorized", message: "Access code missing or wrong." });

  const q = event.queryStringParameters || {};
  const op = q.op;
  if (!Object.prototype.hasOwnProperty.call(OPS, op)) return bad("Unknown op.");

  let path;
  if (op === "stores") {
    path = OPS.stores;
  } else {
    if (!q.store || !STORE_RE.test(q.store)) return bad("Bad store.");
    if (!DATE_RE.test(q.from || "") || !DATE_RE.test(q.to || "")) return bad("from and to must be YYYY-MM-DD.");
    const params = new URLSearchParams({ from: q.from, to: q.to });
    if (q.category) {
      if (q.category.length > 60 || /[\u0000-\u001f]/.test(q.category)) return bad("Bad category.");
      params.append("category", q.category);
    }
    path = "/api/v1/stores/" + encodeURIComponent(q.store) + "/" + OPS[op] + "?" + params.toString();
  }

  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 9000);
  try {
    const res = await fetch(KM_BASE_URL.replace(/\/+$/, "") + path, {
      method: "GET",
      headers: { "X-KitchenMagic-Client-Id": KM_CLIENT_ID, Authorization: "Bearer " + KM_CLIENT_KEY, Accept: "application/json" },
      signal: ctrl.signal,
    });
    const requestId = res.headers.get("x-request-id") || null;
    const retryAfter = res.headers.get("retry-after") || null;
    let json = null;
    try { json = await res.json(); } catch (e) {}
    if (!res.ok) {
      const code = (json && json.code) || "error";
      console.log("km", op, res.status, code, requestId);
      return reply(200, { ok: false, status: res.status, code, request_id: requestId, retry_after: retryAfter ? Number(retryAfter) : null, message: (json && json.title) || null });
    }
    console.log("km", op, res.status, requestId);
    return reply(200, { ok: true, status: res.status, request_id: requestId, data: json.data, notices: json.notices || [], remaining: res.headers.get("ratelimit-remaining") });
  } catch (e) {
    console.log("km", op, "network", e && e.name);
    return reply(200, { ok: false, status: 504, code: "request_timeout", message: "No answer from Kitchen Magic." });
  } finally {
    clearTimeout(timer);
  }
};
