// 岩松自建三台（JP/TW/US）共享的 GCP 免费出站额度：直接从 Cloudflare Worker 查。
//
// Worker 在 Cloudflare 边缘有完整外网出口，且 WebCrypto 原生支持 RS256，
// 不需要绕源站探针：只读服务账号密钥放 Secret「GCP_EGRESS_KEY_JSON」，
// 用 JWT bearer 换 monitoring.read access_token，再查 Cloud Monitoring 的
// sent_bytes_count 当月总和（账单月按太平洋时间 1 日 00:00 起算）。
// 与 ~/Downloads/gcp_egress_check.py 同口径；结果由 quota.js 写进 KV，
// 订阅渲染只读 KV，不在请求路径里挂外网调用。

const SCOPE = "https://www.googleapis.com/auth/monitoring.read";
const METRIC = "compute.googleapis.com/instance/network/sent_bytes_count";
const TIMEOUT_MS = 20000;

function b64url(bytes) {
  let s = "";
  for (const b of bytes) s += String.fromCharCode(b);
  return btoa(s).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function pemToDer(pem) {
  const b64 = String(pem)
    .replace(/-----BEGIN [^-]+-----/g, "")
    .replace(/-----END [^-]+-----/g, "")
    .replace(/\s+/g, "");
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

function billingMonthStartUtc(now) {
  // 太平洋时间当月 1 日 00:00 对应的 UTC；用 Intl 反推偏移，自动处理 PST/PDT。
  const fmt = new Intl.DateTimeFormat("en-US", {
    timeZone: "America/Los_Angeles", year: "numeric", month: "2-digit",
    day: "2-digit", hour: "2-digit", minute: "2-digit", second: "2-digit",
    hourCycle: "h23",
  });
  const parts = (d) => Object.fromEntries(fmt.formatToParts(d).map((p) => [p.type, p.value]));
  const cur = parts(now);
  const guess = Date.UTC(+cur.year, +cur.month - 1, 1, 0, 0, 0);
  const atGuess = parts(new Date(guess));
  const asUtc = Date.UTC(
    +atGuess.year, +atGuess.month - 1, +atGuess.day,
    +atGuess.hour, +atGuess.minute, +atGuess.second
  );
  return new Date(guess - (asUtc - guess));
}

async function accessToken(keyData) {
  const now = Math.floor(Date.now() / 1000);
  const tokenUri = keyData.token_uri || "https://oauth2.googleapis.com/token";
  const enc = new TextEncoder();
  const header = b64url(enc.encode(JSON.stringify({ alg: "RS256", typ: "JWT" })));
  const claim = b64url(enc.encode(JSON.stringify({
    iss: keyData.client_email, scope: SCOPE, aud: tokenUri, iat: now, exp: now + 3600,
  })));
  const signingInput = `${header}.${claim}`;
  const privKey = await crypto.subtle.importKey(
    "pkcs8", pemToDer(keyData.private_key),
    { name: "RSASSA-PKCS1-v1_5", hash: "SHA-256" }, false, ["sign"]
  );
  const sig = await crypto.subtle.sign("RSASSA-PKCS1-v1_5", privKey, enc.encode(signingInput));
  const assertion = `${signingInput}.${b64url(new Uint8Array(sig))}`;
  const res = await fetch(tokenUri, {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams({
      grant_type: "urn:ietf:params:oauth:grant-type:jwt-bearer", assertion,
    }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  if (!res.ok) throw new Error("Google OAuth HTTP " + res.status + ": " + (await res.text()).slice(0, 200));
  const data = await res.json();
  if (!data.access_token) throw new Error("Google OAuth 未返回 access_token");
  return data.access_token;
}

export async function gcpEgressBytes(env) {
  const raw = env && env.GCP_EGRESS_KEY_JSON;
  if (!raw) throw new Error("GCP 出站用量未配置（GCP_EGRESS_KEY_JSON）");
  let keyData;
  try { keyData = typeof raw === "string" ? JSON.parse(raw) : raw; }
  catch { throw new Error("GCP_EGRESS_KEY_JSON 不是合法 JSON"); }
  const projectId = keyData && keyData.project_id;
  if (!projectId || !keyData.client_email || !keyData.private_key) {
    throw new Error("GCP_EGRESS_KEY_JSON 缺少 project_id / client_email / private_key");
  }

  const token = await accessToken(keyData);
  const nowUtc = new Date();
  const startUtc = billingMonthStartUtc(nowUtc);
  const base = `https://monitoring.googleapis.com/v3/projects/${projectId}/timeSeries`;

  // 按整点小时对齐分段求和（与 ~/Downloads/gcp_egress_check.py 口径一致）：
  // 用 86400s 对齐会把 UTC 滚动 24h 的上个月流量算进来；用 3600s 对齐但
  // 不落到整点边界时，Cloud Monitoring 会只返回最近几个桶、漏掉月初小时。
  // 因此：整月起点 -> 当前整点 用 3600s（桶边界正好落在整点），
  // 当前整点 -> now 用 60s 补上不足一小时的尾巴，两段相加。
  const hourEnd = new Date(nowUtc);
  hourEnd.setUTCMinutes(0, 0, 0);
  const sumWindow = async (from, to, align) => {
    let total = 0;
    let pageToken = null;
    do {
      const params = new URLSearchParams({
        filter: `metric.type="${METRIC}"`,
        "interval.startTime": from.toISOString().replace(/\.\d{3}Z$/, "Z"),
        "interval.endTime": to.toISOString().replace(/\.\d{3}Z$/, "Z"),
        "aggregation.alignmentPeriod": align,
        "aggregation.perSeriesAligner": "ALIGN_SUM",
        "aggregation.crossSeriesReducer": "REDUCE_SUM",
      });
      if (pageToken) params.set("pageToken", pageToken);
      const res = await fetch(`${base}?${params}`, {
        headers: { Authorization: `Bearer ${token}` },
        signal: AbortSignal.timeout(TIMEOUT_MS),
      });
      if (!res.ok) throw new Error("Cloud Monitoring HTTP " + res.status + ": " + (await res.text()).slice(0, 200));
      const data = await res.json();
      for (const ts of data.timeSeries || []) {
        for (const pt of ts.points || []) {
          const v = pt.value || {};
          total += Number(v.int64Value != null ? v.int64Value : (v.doubleValue || 0));
        }
      }
      pageToken = data.nextPageToken || null;
    } while (pageToken);
    return total;
  };
  let total = await sumWindow(startUtc, hourEnd, "3600s");
  if (hourEnd.getTime() < nowUtc.getTime()) total += await sumWindow(hourEnd, nowUtc, "60s");
  return total;
}
