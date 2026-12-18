/**
 * scripts/lib/http-client.mjs
 * 只读 Notion REST HTTP/2 Keep-Alive 长连接引擎 + 全局令牌桶限流 + CLI 降级支持
 *
 * 安全红线：
 * 1. 代码层硬锁只读白名单（仅允许 GET 及指定只读 POST 查询路径）。
 * 2. 内存复用本机 ntn 已登录凭证或 NOTION_API_TOKEN，严禁任何日志/输出/落盘泄露 Token。
 * 3. 全局令牌桶 2.6 req/s（突发 6，并发 5），遇 429/529 尊重 Retry-After 自适应降档至 1.8 req/s，
 *    遇 public_api_request_blocked 立即硬熔断不重试。
 * 4. 保留 --transport cli 降级开关一键回切纯 ntn 子进程模式。
 */

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import http from "node:http";
import http2 from "node:http2";
import https from "node:https";
import os from "node:os";
import path from "node:path";

export const ALLOWED_READONLY_GET = [
  /^\/v1\/users\/me$/,
  /^\/v1\/databases\/[a-zA-Z0-9-]+$/,
  /^\/v1\/data_sources\/[a-zA-Z0-9-]+$/,
  /^\/v1\/pages\/[a-zA-Z0-9-]+$/,
  /^\/v1\/pages\/[a-zA-Z0-9-]+\/markdown$/,
  /^\/v1\/pages\/[a-zA-Z0-9-]+\/properties\/[^/?#]+$/,
  /^\/v1\/blocks\/[a-zA-Z0-9-]+$/,
  /^\/v1\/blocks\/[a-zA-Z0-9-]+\/children$/
];

export const ALLOWED_READONLY_POST = [
  /^\/v1\/data_sources\/[a-zA-Z0-9-]+\/query$/,
  /^\/v1\/databases\/[a-zA-Z0-9-]+\/query$/
];

export function assertReadOnlyApiCall(method, apiPath) {
  const upper = String(method || "").toUpperCase();
  const normalizedPath = apiPath.startsWith("/") ? apiPath : `/${apiPath}`;

  if (upper === "GET") {
    if (ALLOWED_READONLY_GET.some((re) => re.test(normalizedPath))) {
      return { method: upper, apiPath: normalizedPath };
    }
    throw new Error(`只读安全护栏拦截：禁止调用未授权的 GET 路径 ${normalizedPath}`);
  }
  if (upper === "POST") {
    if (ALLOWED_READONLY_POST.some((re) => re.test(normalizedPath))) {
      return { method: upper, apiPath: normalizedPath };
    }
    throw new Error(`只读安全护栏拦截：禁止调用非只读查询的 POST 路径 ${normalizedPath}`);
  }
  throw new Error(`只读安全护栏拦截：禁止使用非只读方法 ${upper}（仅允许只读 GET 与白名单查询 POST）`);
}

export function redactSecrets(text, token = "") {
  let out = String(text ?? "");
  if (token && token.length >= 6) {
    out = out.split(token).join("[REDACTED_TOKEN]");
  }
  out = out.replace(/\b(ntn_|secret_)[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]");
  out = out.replace(/Bearer\s+[A-Za-z0-9_.-]{8,}/gi, "Bearer [REDACTED_TOKEN]");
  return out;
}

function pickTokenFromValue(v, preferredId = null) {
  if (typeof v === "string" && v.trim().length >= 16) return v.trim();
  if (v && typeof v === "object") {
    const direct = v.accessToken || v.access_token || v.token || "";
    if (typeof direct === "string" && direct.trim().length >= 16) return direct.trim();
    if (preferredId && v[preferredId]) {
      const hit = pickTokenFromValue(v[preferredId], null);
      if (hit) return hit;
    }
    for (const val of Object.values(v)) {
      const hit = pickTokenFromValue(val, null);
      if (hit) return hit;
    }
  }
  return null;
}

function readPreferredWorkspaceId(notionCfgDir) {
  try {
    const cfgFile = path.join(notionCfgDir, "config.json");
    if (fs.existsSync(cfgFile)) {
      const cfg = JSON.parse(fs.readFileSync(cfgFile, "utf8"));
      const defWs = cfg?.defaultWorkspaceIds;
      if (defWs && typeof defWs === "object") {
        return defWs.prod || Object.values(defWs)[0] || null;
      }
    }
  } catch {
    // ignore
  }
  return null;
}

function getCandidateNotionConfigDirs({ homedir = os.homedir(), env = process.env, platform = process.platform } = {}) {
  const dirs = [];
  if (platform === "win32") {
    if (env?.APPDATA) dirs.push(path.join(env.APPDATA, "notion"));
    if (env?.LOCALAPPDATA) dirs.push(path.join(env.LOCALAPPDATA, "notion"));
  }
  dirs.push(path.join(homedir, ".config", "notion"));
  const seen = new Set();
  return dirs.filter((d) => {
    const key = platform === "win32" ? d.toLowerCase() : d;
    if (seen.has(key)) return false;
    seen.add(key);
    return true;
  });
}

/**
 * 仅在内存中尝试读取本机 ntn 已登录凭证（不打印、不落盘、不修改任何配置文件）
 * 优先级：
 *   1. 显式传入 authCtx.token / 环境变量 NOTION_API_TOKEN（或 NOTION_TOKEN）
 *   2. macOS Keychain（notion-cli，与 ntn 同源）
 *   3. auth.json（Windows 依次查 %APPDATA%\notion、%LOCALAPPDATA%\notion、~/.config/notion，结合 config.json 默认工作区）
 *   4. token 文件（历史受限文件，仅作最后兜底）
 */
export function resolveLocalNtnTokenInMemory(
  authCtx = null,
  { homedir = os.homedir(), env = process.env, platform = process.platform, keychainFn = null } = {}
) {
  // 1) 显式 authCtx.token 或环境变量 NOTION_API_TOKEN / NOTION_TOKEN
  if (authCtx?.token && String(authCtx.token).trim()) {
    return { token: String(authCtx.token).trim(), source: authCtx.source || "env" };
  }
  if (env?.NOTION_API_TOKEN && String(env.NOTION_API_TOKEN).trim()) {
    return { token: String(env.NOTION_API_TOKEN).trim(), source: "env:NOTION_API_TOKEN" };
  }
  if (env?.NOTION_TOKEN && String(env.NOTION_TOKEN).trim()) {
    return { token: String(env.NOTION_TOKEN).trim(), source: "env:NOTION_TOKEN" };
  }

  const candidateDirs = getCandidateNotionConfigDirs({ homedir, env, platform });
  let preferredId = null;
  for (const dir of candidateDirs) {
    preferredId = readPreferredWorkspaceId(dir);
    if (preferredId) break;
  }

  // 2) macOS 钥匙串 notion-cli（仅内存读取，严禁打印）
  if (platform === "darwin" && env?.NOTION_KEYRING !== "0") {
    try {
      const res = keychainFn
        ? keychainFn()
        : spawnSync("security", ["find-generic-password", "-s", "notion-cli", "-w"], {
            encoding: "utf8",
            timeout: 3_000
          });
      if (res && res.status === 0 && res.stdout) {
        const raw = String(res.stdout).trim();
        if (raw.startsWith("{")) {
          try {
            const parsed = JSON.parse(raw);
            const tok = pickTokenFromValue(parsed, preferredId);
            if (tok) return { token: tok, source: "ntn-keychain" };
          } catch {
            // ignore malformed JSON
          }
        } else if (raw.length >= 16) {
          return { token: raw, source: "ntn-keychain" };
        }
      }
    } catch {
      // ignore
    }
  }

  // 3) auth.json（结合 config.json 默认工作区；Windows 补齐 %APPDATA%\notion 与 %LOCALAPPDATA%\notion）
  for (const dir of candidateDirs) {
    try {
      const authFile = path.join(dir, "auth.json");
      if (fs.existsSync(authFile)) {
        const parsed = JSON.parse(fs.readFileSync(authFile, "utf8"));
        if (parsed && typeof parsed === "object") {
          const dirPrefId = readPreferredWorkspaceId(dir) || preferredId;
          const tok = pickTokenFromValue(parsed, dirPrefId);
          if (tok) return { token: tok, source: "ntn-file:auth.json" };
        }
      }
    } catch {
      // ignore
    }
  }

  // 4) 最后兜底 token 文件（避免历史残留受限文件劫持 ntn 同源凭证）
  for (const dir of candidateDirs) {
    try {
      const tokenFile = path.join(dir, "token");
      if (fs.existsSync(tokenFile)) {
        const raw = fs.readFileSync(tokenFile, "utf8").trim();
        if (raw && raw.length >= 16) {
          return { token: raw, source: "ntn-file:token" };
        }
      }
    } catch {
      // ignore read failure
    }
  }

  return { token: "", source: "none" };
}

export function extractNotionIdentity(user) {
  if (!user || typeof user !== "object") {
    return { id: "", name: "", workspace: "", workspaceId: "", type: "" };
  }
  const id = String(user.id || "").trim();
  const name =
    (typeof user.name === "string" && user.name.trim()) ||
    (typeof user.person?.email === "string" && user.person.email.trim()) ||
    id;
  const workspace = String(user.bot?.workspace_name || user.workspace_name || "").trim();
  const workspaceId = String(user.bot?.workspace_id || user.workspace_id || "").trim();
  const type = String(user.type || "").trim();
  return { id, name, workspace, workspaceId, type };
}

export function compareNotionIdentities(cliUser, httpUser) {
  const cli = extractNotionIdentity(cliUser);
  const http = extractNotionIdentity(httpUser);
  const reasons = [];
  if (cli.id && http.id && cli.id !== http.id) {
    reasons.push(`用户/Bot ID 不一致（ntn=${cli.id}，http=${http.id}）`);
  }
  if (cli.workspaceId && http.workspaceId && cli.workspaceId !== http.workspaceId) {
    reasons.push(`工作区 ID 不一致（ntn=${cli.workspaceId}，http=${http.workspaceId}）`);
  }
  if (!cli.id && !http.id && cli.name && http.name && cli.name !== http.name) {
    reasons.push(`身份名称不一致（ntn=${cli.name}，http=${http.name}）`);
  }
  if (cli.workspace && http.workspace && cli.workspace !== http.workspace) {
    reasons.push(`工作区名称不一致（ntn=${cli.workspace}，http=${http.workspace}）`);
  }
  return {
    consistent: reasons.length === 0,
    reasons,
    cli,
    http
  };
}

function sleepMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export class AdaptiveTokenBucket {
  constructor({
    ratePerSec = 2.6,
    burst = 6,
    maxConcurrency = 5,
    stepDownRate = 1.8,
    recoveryThreshold = 20,
    recoveryStep = 0.4
  } = {}) {
    this.ratePerSec = ratePerSec;
    this.initialRate = ratePerSec;
    this.stepDownRate = stepDownRate;
    this.recoveryThreshold = Math.max(1, Number(recoveryThreshold) || 20);
    this.recoveryStep = Math.max(0.1, Number(recoveryStep) || 0.4);
    this.consecutiveSuccesses = 0;
    this.burst = burst;
    this.maxConcurrency = maxConcurrency;
    this.tokens = burst;
    this.lastRefillAt = Date.now();
    this.activeCount = 0;
    this.globalPauseUntil = 0;
    this.steppedDown = false;
    this._waiters = [];
  }

  _refill() {
    const now = Date.now();
    const elapsedSec = Math.max(0, (now - this.lastRefillAt) / 1000);
    if (elapsedSec > 0) {
      this.tokens = Math.min(this.burst, this.tokens + elapsedSec * this.ratePerSec);
      this.lastRefillAt = now;
    }
  }

  notifyRateLimit(retryAfterMs) {
    const pauseMs = Math.max(10, Number(retryAfterMs) || 1000);
    this.globalPauseUntil = Math.max(this.globalPauseUntil, Date.now() + pauseMs);
    this.consecutiveSuccesses = 0;
    if (this.ratePerSec > this.stepDownRate) {
      this.ratePerSec = this.stepDownRate;
      this.steppedDown = true;
    }
    this.tokens = Math.min(this.tokens, 1);
  }

  /**
   * 遇 429 降档后，连续成功 20 次请求即阶梯恢复速率（1.8 -> 2.2 -> 2.6 req/s）
   */
  notifySuccess() {
    if (this.ratePerSec >= this.initialRate) {
      this.steppedDown = false;
      this.consecutiveSuccesses = 0;
      return;
    }
    this.consecutiveSuccesses += 1;
    if (this.consecutiveSuccesses >= this.recoveryThreshold) {
      this.consecutiveSuccesses = 0;
      this.ratePerSec = Math.min(this.initialRate, Number((this.ratePerSec + this.recoveryStep).toFixed(2)));
      if (this.ratePerSec >= this.initialRate) {
        this.steppedDown = false;
      }
    }
  }

  async acquire() {
    while (true) {
      const now = Date.now();
      if (this.globalPauseUntil > now) {
        await sleepMs(this.globalPauseUntil - now);
        continue;
      }
      this._refill();
      if (this.activeCount < this.maxConcurrency && this.tokens >= 1) {
        this.tokens -= 1;
        this.activeCount += 1;
        return;
      }
      const waitForToken =
        this.tokens < 1 ? Math.ceil(((1 - this.tokens) / Math.max(this.ratePerSec, 0.1)) * 1000) : 25;
      await sleepMs(Math.min(Math.max(waitForToken, 10), 250));
    }
  }

  release() {
    this.activeCount = Math.max(0, this.activeCount - 1);
  }
}

export function encodeQueryValueOnce(raw) {
  const str = String(raw);
  if (/%[0-9A-Fa-f]{2}/.test(str)) {
    try {
      const decoded = decodeURIComponent(str);
      return encodeURIComponent(decoded);
    } catch {
      return encodeURIComponent(str);
    }
  }
  return encodeURIComponent(str);
}

export function buildPathWithQuery(apiPath, query) {
  if (!query || typeof query !== "object") return apiPath;
  const params = [];
  for (const [k, v] of Object.entries(query)) {
    if (Array.isArray(v)) {
      for (const item of v) {
        if (item !== undefined && item !== null && item !== "") {
          params.push(`${encodeURIComponent(k)}=${encodeQueryValueOnce(item)}`);
        }
      }
    } else if (v !== undefined && v !== null && v !== "") {
      params.push(`${encodeURIComponent(k)}=${encodeQueryValueOnce(v)}`);
    }
  }
  return params.length > 0 ? `${apiPath}?${params.join("&")}` : apiPath;
}

function parseRetryAfterHeader(headers, parsedBody) {
  if (parsedBody && typeof parsedBody === "object") {
    const raObj = parsedBody.additional_data?.retry_after;
    if (raObj !== undefined && raObj !== null && Number.isFinite(Number(raObj))) {
      return Math.min(Math.max(Math.round(Number(raObj) * 1000), 10), 120_000);
    }
  }
  const raHdr = headers?.["retry-after"] || headers?.["Retry-After"];
  if (raHdr !== undefined && raHdr !== null && Number.isFinite(Number(raHdr))) {
    return Math.min(Math.max(Math.round(Number(raHdr) * 1000), 10), 120_000);
  }
  return null;
}

export function hasProxyEnv(env = process.env) {
  return Boolean(
    env?.HTTPS_PROXY ||
      env?.HTTP_PROXY ||
      env?.ALL_PROXY ||
      env?.https_proxy ||
      env?.http_proxy ||
      env?.all_proxy
  );
}

/**
 * Node 原生 HTTP/2 Keep-Alive 只读 Notion API 传输层
 * （优先尝试 HTTP/2 长连接，不因代理环境变量提前短路；若远端不支持 H2 则自动回退 Keep-Alive HTTP/1.1，绝不暴露 Token）
 */
export class NotionHttp2Transport {
  #token;

  constructor({
    token,
    notionVersion = "2026-12-01",
    baseUrl = process.env.NOTION_API_BASE_URL || "https://api.notion.com",
    ratePerSec = Number(process.env.FLOW_MIGRATE_HTTP_RATE || "2.6"),
    burst = Number(process.env.FLOW_MIGRATE_HTTP_BURST || "6"),
    maxConcurrency = Number(process.env.FLOW_MIGRATE_HTTP_CONCURRENCY || "5"),
    preferHttp2 = true
  } = {}) {
    this.#token = String(token || "");
    this.notionVersion = notionVersion;
    this.baseUrl = String(baseUrl || "https://api.notion.com").replace(/\/+$/, "");
    this.parsedBase = new URL(this.baseUrl);
    this.bucket = new AdaptiveTokenBucket({
      ratePerSec: Number.isFinite(ratePerSec) && ratePerSec > 0 ? ratePerSec : 2.6,
      burst: Number.isFinite(burst) && burst > 0 ? burst : 6,
      maxConcurrency: Number.isFinite(maxConcurrency) && maxConcurrency > 0 ? maxConcurrency : 5,
      stepDownRate: 1.8
    });
    this.preferHttp2 = Boolean(preferHttp2) && this.parsedBase.protocol === "https:";
    this._h2Session = null;
    this._h2Failed = false;
    this._httpAgent = new http.Agent({ keepAlive: true, maxSockets: 8 });
    this._httpsAgent = new https.Agent({ keepAlive: true, maxSockets: 8 });
    this.stats = {
      apiCalls: 0,
      retries: 0,
      h2Calls: 0,
      h1Calls: 0,
      rateLimit429Count: 0,
      serviceUnavailable5xxCount: 0
    };
  }

  hasToken() {
    return this.#token.length >= 16;
  }

  _getH2Session() {
    if (this._h2Session && !this._h2Session.closed && !this._h2Session.destroyed) {
      return this._h2Session;
    }
    const session = http2.connect(this.parsedBase.origin, {
      peerMaxConcurrentStreams: 16
    });
    session.on("error", () => {
      this._h2Failed = true;
      this._h2Session = null;
    });
    session.on("close", () => {
      if (this._h2Session === session) this._h2Session = null;
    });
    session.unref();
    this._h2Session = session;
    return session;
  }

  close() {
    try {
      if (this._h2Session && !this._h2Session.closed) {
        this._h2Session.close();
      }
    } catch {
      // ignore
    }
    this._h2Session = null;
    this._httpAgent.destroy();
    this._httpsAgent.destroy();
  }

  _requestViaHttp2(method, fullPath, bodyStr, timeoutMs = 45_000) {
    return new Promise((resolve, reject) => {
      let session;
      try {
        session = this._getH2Session();
      } catch (err) {
        this._h2Failed = true;
        reject(err);
        return;
      }

      const headers = {
        ":method": method,
        ":path": fullPath,
        authorization: `Bearer ${this.#token}`,
        "notion-version": this.notionVersion,
        accept: "application/json"
      };
      if (bodyStr !== null) {
        headers["content-type"] = "application/json";
        headers["content-length"] = Buffer.byteLength(bodyStr, "utf8");
      }

      const req = session.request(headers);
      let status = 0;
      const respHeaders = {};
      const chunks = [];
      let settled = false;

      const onSessionErr = (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          this._h2Failed = true;
          if (this._h2Session === session) this._h2Session = null;
          reject(Object.assign(err || new Error("HTTP/2 会话连接失败"), { isNetworkError: true }));
        }
      };
      session.once("error", onSessionErr);

      const cleanupSessionListener = () => {
        try {
          session.off("error", onSessionErr);
        } catch {
          // ignore
        }
      };

      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          cleanupSessionListener();
          try {
            req.close(http2.constants.NGHTTP2_CANCEL);
          } catch {
            // ignore
          }
          if (session.connecting || !status) {
            try {
              session.destroy();
            } catch {
              // ignore
            }
            if (this._h2Session === session) this._h2Session = null;
          }
          reject(Object.assign(new Error("HTTP/2 请求超时"), { code: "ETIMEDOUT", isNetworkError: true }));
        }
      }, timeoutMs);

      req.on("response", (hdrs) => {
        status = Number(hdrs[":status"]) || 0;
        for (const [k, v] of Object.entries(hdrs)) {
          if (!k.startsWith(":")) respHeaders[k.toLowerCase()] = v;
        }
      });
      req.on("data", (chunk) => chunks.push(chunk));
      req.on("end", () => {
        clearTimeout(timer);
        cleanupSessionListener();
        if (!settled) {
          settled = true;
          if (!status) {
            this._h2Session = null;
            reject(
              Object.assign(new Error("HTTP/2 连接提前断开（未收到响应状态码）"), {
                code: "ECONNRESET",
                isNetworkError: true
              })
            );
            return;
          }
          this.stats.h2Calls += 1;
          resolve({ status, headers: respHeaders, text: Buffer.concat(chunks).toString("utf8") });
        }
      });
      req.on("error", (err) => {
        clearTimeout(timer);
        cleanupSessionListener();
        if (!settled) {
          settled = true;
          reject(Object.assign(err, { isNetworkError: true }));
        }
      });

      if (bodyStr !== null) {
        req.write(bodyStr);
      }
      req.end();
    });
  }

  _requestViaHttp1(method, fullPath, bodyStr, timeoutMs = 45_000) {
    return new Promise((resolve, reject) => {
      const isHttps = this.parsedBase.protocol === "https:";
      const mod = isHttps ? https : http;
      const headers = {
        Authorization: `Bearer ${this.#token}`,
        "Notion-Version": this.notionVersion,
        Accept: "application/json"
      };
      if (bodyStr !== null) {
        headers["Content-Type"] = "application/json";
        headers["Content-Length"] = Buffer.byteLength(bodyStr, "utf8");
      }

      let settled = false;
      const timer = setTimeout(() => {
        if (!settled) {
          settled = true;
          const err = Object.assign(new Error("HTTP 请求超时"), { code: "ETIMEDOUT", isNetworkError: true });
          req.destroy();
          reject(err);
        }
      }, timeoutMs);

      const req = mod.request(
        {
          protocol: this.parsedBase.protocol,
          hostname: this.parsedBase.hostname,
          port: this.parsedBase.port || (isHttps ? 443 : 80),
          path: fullPath,
          method,
          headers,
          agent: isHttps ? this._httpsAgent : this._httpAgent,
          timeout: timeoutMs
        },
        (res) => {
          const chunks = [];
          res.on("data", (c) => chunks.push(c));
          res.on("end", () => {
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              this.stats.h1Calls += 1;
              resolve({
                status: res.statusCode || 0,
                headers: res.headers || {},
                text: Buffer.concat(chunks).toString("utf8")
              });
            }
          });
          res.on("error", (err) => {
            clearTimeout(timer);
            if (!settled) {
              settled = true;
              reject(Object.assign(err, { isNetworkError: true }));
            }
          });
        }
      );

      req.on("timeout", () => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          const err = Object.assign(new Error("HTTP 请求超时"), { code: "ETIMEDOUT", isNetworkError: true });
          req.destroy();
          reject(err);
        }
      });
      req.on("error", (err) => {
        clearTimeout(timer);
        if (!settled) {
          settled = true;
          reject(Object.assign(err, { isNetworkError: true }));
        }
      });

      if (bodyStr !== null) {
        req.write(bodyStr);
      }
      req.end();
    });
  }

  /**
   * 3 秒硬超时只读探活（GET /v1/users/me）：
   * - 返回 HTTP 200 且为有效 JSON：说明当前网络（直连或 TUN 透明代理）可直接跑高速长连接
   * - 返回 HTTP 401/403：明确标记鉴权错误（isAuthError=true，绝不误判为网络超时）
   * - 发生超时、连接失败或代理异常：严格在 timeoutMs 内快速返回 isNetworkError=true
   */
  async probeMe({ timeoutMs = 3_000 } = {}) {
    assertReadOnlyApiCall("GET", "/v1/users/me");
    const effectiveTimeout = Number.isFinite(Number(timeoutMs)) && Number(timeoutMs) > 0 ? Number(timeoutMs) : 3_000;
    const deadline = Date.now() + effectiveTimeout;
    let resp;
    let protocol = "http1";

    try {
      if (this.preferHttp2 && !this._h2Failed) {
        try {
          resp = await this._requestViaHttp2("GET", "/v1/users/me", null, effectiveTimeout);
          protocol = "http2";
        } catch (h2Err) {
          const remaining = deadline - Date.now();
          const isTimeoutOrUnreachable =
            h2Err?.code === "ETIMEDOUT" ||
            h2Err?.code === "ECONNREFUSED" ||
            h2Err?.code === "ENOTFOUND" ||
            h2Err?.code === "EHOSTUNREACH" ||
            h2Err?.code === "ENETUNREACH";
          // 仅在非超时/非不可达且仍有充裕剩余时间（如对端仅支持 HTTP/1.1）时尝试 H1 回退，总耗时绝不超出 3 秒硬上限
          if (!isTimeoutOrUnreachable && remaining >= 400) {
            this._h2Failed = true;
            resp = await this._requestViaHttp1("GET", "/v1/users/me", null, remaining);
            protocol = "http1";
          } else {
            throw h2Err;
          }
        }
      } else {
        resp = await this._requestViaHttp1("GET", "/v1/users/me", null, effectiveTimeout);
        protocol = "http1";
      }
    } catch (netErr) {
      return {
        ok: false,
        status: 0,
        protocol,
        isAuthError: false,
        isNetworkError: true,
        code: netErr?.code || "network_error",
        error: redactSecrets(netErr?.message || "网络连接超时", this.#token)
      };
    }

    let parsed = null;
    if (resp.text && resp.text.trim()) {
      try {
        parsed = JSON.parse(resp.text);
      } catch {
        parsed = null;
      }
    }

    if (resp.status === 200 && parsed && parsed.object !== "error") {
      this.stats.apiCalls += 1;
      this.bucket.notifySuccess();
      return {
        ok: true,
        status: 200,
        protocol,
        data: parsed,
        isAuthError: false,
        isNetworkError: false
      };
    }

    if (resp.status === 401 || resp.status === 403) {
      return {
        ok: false,
        status: resp.status,
        protocol,
        isAuthError: true,
        isNetworkError: false,
        code: parsed?.code || (resp.status === 401 ? "unauthorized" : "restricted_resource"),
        error: redactSecrets(parsed?.message || `HTTP ${resp.status}`, this.#token)
      };
    }

    // 其余非 200 且非 401/403（如 407 代理鉴权、502/503/504 网关异常、非 JSON 代理拦截页等）均视为网络直连受限
    return {
      ok: false,
      status: resp.status || 0,
      protocol,
      isAuthError: false,
      isNetworkError: true,
      code: parsed?.code || (!resp.status ? "ECONNRESET" : `http_${resp.status}`),
      error: redactSecrets(parsed?.message || `HTTP ${resp.status || "network_error"}`, this.#token)
    };
  }

  async api(method, rawPath, { body = null, query = null, maxRetries = 5, timeoutMs = 45_000 } = {}) {
    const { method: safeMethod, apiPath } = assertReadOnlyApiCall(method, rawPath);
    const fullPath = buildPathWithQuery(apiPath, query);
    const bodyStr = body !== null && body !== undefined ? JSON.stringify(body) : null;
    const retryScale = Number(process.env.FLOW_MIGRATE_RETRY_SCALE || "1");
    let attempt = 0;

    while (true) {
      await this.bucket.acquire();
      this.stats.apiCalls += 1;
      let resp;
      try {
        if (this.preferHttp2 && !this._h2Failed) {
          try {
            resp = await this._requestViaHttp2(safeMethod, fullPath, bodyStr, timeoutMs);
          } catch (h2Err) {
            // H2 会话不可用时无感回退到 Keep-Alive HTTP/1.1
            this._h2Failed = true;
            resp = await this._requestViaHttp1(safeMethod, fullPath, bodyStr, timeoutMs);
          }
        } else {
          resp = await this._requestViaHttp1(safeMethod, fullPath, bodyStr, timeoutMs);
        }
      } catch (netErr) {
        this.bucket.release();
        if (attempt < maxRetries) {
          attempt += 1;
          this.stats.retries += 1;
          const waitMs = Math.max(10, Math.round((Math.min(30_000, 800 * Math.pow(2, attempt - 1)) + Math.random() * 200) * retryScale));
          await sleepMs(waitMs);
          continue;
        }
        throw Object.assign(
          new Error(`Notion 只读请求网络失败（${apiPath}）：${redactSecrets(netErr.message, this.#token)}`),
          { code: netErr.code || "network_error", retryable: true, isBlocked: false }
        );
      }

      this.bucket.release();

      let parsed = null;
      if (resp.text && resp.text.trim()) {
        try {
          parsed = JSON.parse(resp.text);
        } catch {
          parsed = null;
        }
      }

      if (resp.status >= 200 && resp.status < 300 && parsed && parsed.object !== "error") {
        this.bucket.notifySuccess();
        return parsed;
      }

      const reason = parsed?.additional_data?.rate_limit_reason || "";
      const code = parsed?.code || "";

      // 硬熔断：public_api_request_blocked 严禁重试
      if (reason === "public_api_request_blocked" || /public_api_request_blocked/i.test(resp.text || "")) {
        throw Object.assign(
          new Error(
            `Notion API 连接已被封禁（public_api_request_blocked），已立即熔断停止：${redactSecrets(parsed?.message || "", this.#token)}`
          ),
          { isBlocked: true, retryable: false, httpStatus: resp.status || 429, code: "public_api_request_blocked", skipable: false }
        );
      }

      // 429 / 529 限流与过载：尊重 Retry-After 并自适应降档至 1.8 req/s
      if (resp.status === 429 || resp.status === 529 || code === "rate_limited" || code === "service_overload") {
        this.stats.rateLimit429Count += 1;
        const raMs = parseRetryAfterHeader(resp.headers, parsed);
        const baseMs = raMs !== null ? raMs : Math.min(30_000, 1000 * Math.pow(2, attempt));
        const waitMs = Math.max(10, Math.round((baseMs + Math.random() * 250) * retryScale));
        this.bucket.notifyRateLimit(waitMs);
        if (attempt < maxRetries) {
          attempt += 1;
          this.stats.retries += 1;
          await sleepMs(waitMs);
          continue;
        }
        throw Object.assign(
          new Error(`Notion API 限流重试耗尽（${apiPath}，HTTP ${resp.status}）`),
          { isBlocked: false, retryable: true, httpStatus: resp.status, code: code || "rate_limited", skipable: false }
        );
      }

      // 5xx 服务端瞬时错误重试
      if (resp.status >= 500) {
        this.stats.serviceUnavailable5xxCount += 1;
        if (attempt < maxRetries) {
          attempt += 1;
          this.stats.retries += 1;
          const waitMs = Math.max(10, Math.round((Math.min(30_000, 1000 * Math.pow(2, attempt - 1)) + Math.random() * 250) * retryScale));
          await sleepMs(waitMs);
          continue;
        }
      }

      // 非重试错误分类（与 CLI 分类器对齐）
      if (resp.status === 404 || code === "object_not_found") {
        throw Object.assign(
          new Error(`Notion 对象不存在（${apiPath}）：${redactSecrets(parsed?.message || "", this.#token)}`),
          { isBlocked: false, retryable: false, httpStatus: 404, code: "object_not_found", skipable: true }
        );
      }
      if (resp.status === 403 || code === "restricted_resource") {
        throw Object.assign(
          new Error(`Notion 对象无权限读取（${apiPath}）：${redactSecrets(parsed?.message || "", this.#token)}`),
          { isBlocked: false, retryable: false, httpStatus: 403, code: "restricted_resource", skipable: true }
        );
      }
      if (
        resp.status === 400 &&
        /ai_block\s+is\s+not\s+supported|block\s+type.*not\s+supported|unsupported\s+block|not supported/i.test(resp.text || "")
      ) {
        throw Object.assign(
          new Error(`Notion 块类型暂不支持（${apiPath}）：${redactSecrets(parsed?.message || "", this.#token)}`),
          { isBlocked: false, retryable: false, httpStatus: 400, code: "unsupported_block", skipable: true }
        );
      }

      throw Object.assign(
        new Error(
          `Notion API ${safeMethod} ${apiPath} 失败（HTTP ${resp.status}）：${redactSecrets(parsed?.message || resp.text || "", this.#token)}`
        ),
        {
          isBlocked: false,
          isNetworkError: !resp.status,
          retryable: !resp.status || resp.status >= 500,
          httpStatus: resp.status,
          code: !resp.status ? "ECONNRESET" : code || "api_error",
          skipable: false
        }
      );
    }
  }
}
