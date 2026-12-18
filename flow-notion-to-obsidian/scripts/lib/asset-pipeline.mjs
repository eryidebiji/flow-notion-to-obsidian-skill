/**
 * scripts/lib/asset-pipeline.mjs
 * 高准确率附件管线（魔数 + MIME 双门禁 + 退出码优先 + 断点续传 + 防盗链 UA/Referer + 代理/直连自动回退 + 按域名熔断 + 12 并发异步流水线）
 */

import { spawn } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";

const DEFAULT_UA =
  "Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36";

const DOMAIN_REFERER_RULES = [
  { match: /(?:^|\.)sspai\.com$/i, referer: "https://sspai.com/" },
  { match: /(?:^|\.)twimg\.com$/i, referer: "https://x.com/" },
  { match: /(?:^|\.)zhimg\.com$/i, referer: "https://www.zhihu.com/" },
  { match: /(?:^|\.)qpic\.cn$/i, referer: "https://mp.weixin.qq.com/" },
  { match: /(?:^|\.)myqcloud\.com$/i, referer: "https://cloud.tencent.com/" },
  { match: /(?:^|\.)hdslb\.com$/i, referer: "https://www.bilibili.com/" }
];

const EXTERNAL_VIDEO_HOSTS = [
  /(?:^|\.)youtube\.com$/i,
  /(?:^|\.)youtu\.be$/i,
  /(?:^|\.)bilibili\.com$/i,
  /(?:^|\.)b23\.tv$/i,
  /(?:^|\.)vimeo\.com$/i,
  /(?:^|\.)loom\.com$/i,
  /(?:^|\.)ixigua\.com$/i,
  /(?:^|\.)douyin\.com$/i,
  /(?:^|\.)tiktok\.com$/i
];

export function isExternalVideoPageUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return false;
  try {
    const u = new URL(urlStr);
    const pathname = u.pathname.toLowerCase();
    // 直接指向裸视频文件（如 .mp4/.webm/.mov）的不算网页播放器
    if (/\.(mp4|mov|webm|m4v|mkv)$/i.test(pathname)) return false;
    return EXTERNAL_VIDEO_HOSTS.some((re) => re.test(u.hostname));
  } catch {
    return false;
  }
}

export function isS3OrRefreshableUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return false;
  if (/prod-files-secure\.s3|s3\.[a-z0-9-]+\.amazonaws\.com|notion-static\.com|file\.notion\.so|X-Amz-Signature=/i.test(urlStr)) {
    return true;
  }
  // 本地测试回环地址允许参与 S3 403 刷新回归测试
  try {
    const u = new URL(urlStr);
    if ((u.hostname === "127.0.0.1" || u.hostname === "localhost") && /s3-|sig=expired/i.test(urlStr)) {
      return true;
    }
  } catch {
    // ignore
  }
  return false;
}

export function getUrlHostname(urlStr) {
  try {
    return new URL(urlStr).hostname.toLowerCase();
  } catch {
    return "";
  }
}

export function stripUrlQuery(urlStr) {
  try {
    const u = new URL(urlStr);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(urlStr || "").split("?")[0];
  }
}

export function hasProxyEnv() {
  return Boolean(
    process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      process.env.ALL_PROXY ||
      process.env.https_proxy ||
      process.env.http_proxy ||
      process.env.all_proxy
  );
}

function getHeadersForUrl(urlStr) {
  const host = getUrlHostname(urlStr);
  const headers = { "User-Agent": DEFAULT_UA };
  for (const rule of DOMAIN_REFERER_RULES) {
    if (rule.match.test(host)) {
      headers.Referer = rule.referer;
      break;
    }
  }
  return headers;
}

// ============================================================================
// 文件头魔数 + Content-Type 双门禁校验（消灭 14 个 HTML 假图 + 8 个文档强改 .png + 10 个错后缀）
// ============================================================================

export function mediaLabelCn(mediaKind) {
  switch (mediaKind) {
    case "image":
      return "图片";
    case "video":
      return "视频";
    case "audio":
      return "音频";
    case "pdf":
      return "PDF";
    default:
      return "附件";
  }
}

export function mediaKindFromTag(tag, urlStr = "") {
  const t = String(tag || "").toLowerCase();
  if (t === "pdf" || /\.pdf(?:$|\?)/i.test(urlStr)) return "pdf";
  if (t === "video" || /\.(?:mp4|mov|webm|m4v|mkv)(?:$|\?)/i.test(urlStr)) return "video";
  if (t === "audio" || /\.(?:mp3|m4a|wav|ogg|flac)(?:$|\?)/i.test(urlStr)) return "audio";
  if (t === "file" || /\.(?:zip|gz|tar|docx?|xlsx?|pptx?|csv|md|txt|json)(?:$|\?)/i.test(urlStr)) return "file";
  return "image";
}

function getUrlExt(urlStr) {
  try {
    const ext = path.extname(new URL(urlStr).pathname).toLowerCase();
    return ext === ".jpeg" ? ".jpg" : ext;
  } catch {
    return "";
  }
}

function looksLikeHtmlOrErrorXml(buf, contentType = "") {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("text/html") || ct.includes("application/xhtml+xml")) {
    return true;
  }
  const head = buf.subarray(0, 512).toString("utf8").trimStart().toLowerCase();
  if (
    head.startsWith("<!doctype html") ||
    head.startsWith("<html") ||
    head.startsWith("<head") ||
    head.startsWith("<body") ||
    head.startsWith("<script")
  ) {
    return true;
  }
  // S3 / COS / OSS XML Error 响应伪装
  if (
    (head.startsWith("<?xml") || head.startsWith("<error")) &&
    /<error[\s>]|<code\s*>\s*(?:accessdenied|expiredtoken|nosuchkey|invalidrequest)/i.test(head)
  ) {
    return true;
  }
  return false;
}

/**
 * 校验字节缓冲区的真实文件魔数与完整性
 * 返回：{ ok, ext, mediaKind, embedStyle: 'embed'|'link', labelCn, reason }
 */
export function inspectAssetBuffer(buf, { urlStr = "", contentType = "", strictTrailer = false } = {}) {
  if (!Buffer.isBuffer(buf) || buf.length === 0) {
    return { ok: false, reason: "empty_buffer", retryable: true };
  }

  // 1) 硬拒绝 HTML 网页 / XML 报错伪装
  if (looksLikeHtmlOrErrorXml(buf, contentType)) {
    return { ok: false, reason: "html_or_error_page", retryable: false };
  }

  const urlExt = getUrlExt(urlStr);
  const ct = String(contentType || "").toLowerCase();

  // 2) PNG: 89 50 4E 47 0D 0A 1A 0A
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    if (strictTrailer && buf.length > 24 && !buf.subarray(Math.max(0, buf.length - 32)).includes(Buffer.from("IEND"))) {
      return { ok: false, reason: "truncated_png", retryable: true };
    }
    return { ok: true, ext: ".png", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
  }

  // 3) JPEG: FF D8 FF
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    if (strictTrailer && buf.length > 32) {
      const tail = buf.subarray(Math.max(0, buf.length - 16));
      let hasEoi = false;
      for (let i = 0; i < tail.length - 1; i += 1) {
        if (tail[i] === 0xff && tail[i + 1] === 0xd9) {
          hasEoi = true;
          break;
        }
      }
      if (!hasEoi) return { ok: false, reason: "truncated_jpeg", retryable: true };
    }
    return { ok: true, ext: ".jpg", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
  }

  // 4) GIF: GIF87a / GIF89a
  if (buf.length >= 6 && (buf.subarray(0, 6).toString("ascii") === "GIF87a" || buf.subarray(0, 6).toString("ascii") === "GIF89a")) {
    return { ok: true, ext: ".gif", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
  }

  // 5) WebP: RIFF....WEBP
  if (
    buf.length >= 12 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.subarray(8, 12).toString("ascii") === "WEBP"
  ) {
    return { ok: true, ext: ".webp", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
  }

  // 6) BMP / ICO
  if (buf.length >= 4 && buf[0] === 0x00 && buf[1] === 0x00 && buf[2] === 0x01 && buf[3] === 0x00) {
    return { ok: true, ext: ".ico", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
  }
  if (buf.length >= 2 && buf[0] === 0x42 && buf[1] === 0x4d) {
    return { ok: true, ext: ".bmp", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
  }

  // 7) PDF: %PDF-
  if (buf.length >= 5 && buf.subarray(0, 5).toString("ascii") === "%PDF-") {
    if (strictTrailer && buf.length > 64 && !buf.subarray(Math.max(0, buf.length - 1024)).includes(Buffer.from("%%EOF"))) {
      return { ok: false, reason: "truncated_pdf", retryable: true };
    }
    return { ok: true, ext: ".pdf", mediaKind: "pdf", embedStyle: "embed", labelCn: "PDF" };
  }

  // 8) ZIP / Office (docx/xlsx/pptx/epub/xmind)
  if (buf.length >= 4 && buf[0] === 0x50 && buf[1] === 0x4b && (buf[2] === 0x03 || buf[2] === 0x05 || buf[2] === 0x07)) {
    const officeExts = new Set([".docx", ".xlsx", ".pptx", ".epub", ".xmind", ".zip", ".pages", ".key", ".numbers"]);
    const ext = officeExts.has(urlExt) ? urlExt : ".zip";
    return { ok: true, ext, mediaKind: "file", embedStyle: "link", labelCn: "附件" };
  }

  // 9) GZIP
  if (buf.length >= 2 && buf[0] === 0x1f && buf[1] === 0x8b) {
    return { ok: true, ext: urlExt === ".tgz" ? ".tgz" : ".gz", mediaKind: "file", embedStyle: "link", labelCn: "附件" };
  }

  // 10) MP4 / MOV / M4A / AVIF / HEIC (ISO BMFF ftyp at offset 4)
  if (buf.length >= 12 && buf.subarray(4, 8).toString("ascii") === "ftyp") {
    const brand = buf.subarray(8, 12).toString("ascii").toLowerCase();
    if (brand.includes("avif")) {
      return { ok: true, ext: ".avif", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
    }
    if (brand.includes("heic") || brand.includes("heix") || brand.includes("mif1")) {
      return { ok: true, ext: ".heic", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
    }
    if (brand.includes("m4a") || urlExt === ".m4a") {
      return { ok: true, ext: ".m4a", mediaKind: "audio", embedStyle: "embed", labelCn: "音频" };
    }
    const ext = urlExt === ".mov" ? ".mov" : ".mp4";
    return { ok: true, ext, mediaKind: "video", embedStyle: "embed", labelCn: "视频" };
  }

  // 11) WebM / MKV (1A 45 DF A3)
  if (buf.length >= 4 && buf[0] === 0x1a && buf[1] === 0x45 && buf[2] === 0xdf && buf[3] === 0xa3) {
    return { ok: true, ext: urlExt === ".mkv" ? ".mkv" : ".webm", mediaKind: "video", embedStyle: "embed", labelCn: "视频" };
  }

  // 12) Audio: MP3 / WAV / OGG / FLAC
  if (
    (buf.length >= 3 && buf.subarray(0, 3).toString("ascii") === "ID3") ||
    (buf.length >= 2 && buf[0] === 0xff && (buf[1] === 0xfb || buf[1] === 0xf3 || buf[1] === 0xf2))
  ) {
    return { ok: true, ext: ".mp3", mediaKind: "audio", embedStyle: "embed", labelCn: "音频" };
  }
  if (buf.length >= 12 && buf.subarray(0, 4).toString("ascii") === "RIFF" && buf.subarray(8, 12).toString("ascii") === "WAVE") {
    return { ok: true, ext: ".wav", mediaKind: "audio", embedStyle: "embed", labelCn: "音频" };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "OggS") {
    return { ok: true, ext: ".ogg", mediaKind: "audio", embedStyle: "embed", labelCn: "音频" };
  }
  if (buf.length >= 4 && buf.subarray(0, 4).toString("ascii") === "fLaC") {
    return { ok: true, ext: ".flac", mediaKind: "audio", embedStyle: "embed", labelCn: "音频" };
  }

  // 13) SVG（排除 HTML 伪装后检查 <svg）
  const headStr = buf.subarray(0, 1024).toString("utf8").trimStart();
  if (/^(?:<\?xml[\s\S]*?)?<svg[\s>]/i.test(headStr)) {
    return { ok: true, ext: ".svg", mediaKind: "image", embedStyle: "embed", labelCn: "图片" };
  }

  // 14) 合法纯文本文档（.md / .csv / .json / .txt / .yaml / .xml）——绝不强改 .png！
  const hasNul = buf.subarray(0, Math.min(buf.length, 4096)).includes(0x00);
  if (!hasNul) {
    const textExts = new Set([".md", ".csv", ".json", ".txt", ".yaml", ".yml", ".xml", ".opml", ".ics"]);
    if (textExts.has(urlExt)) {
      return { ok: true, ext: urlExt, mediaKind: "file", embedStyle: "link", labelCn: "附件" };
    }
    if (ct.includes("text/markdown")) return { ok: true, ext: ".md", mediaKind: "file", embedStyle: "link", labelCn: "附件" };
    if (ct.includes("text/csv")) return { ok: true, ext: ".csv", mediaKind: "file", embedStyle: "link", labelCn: "附件" };
    if (ct.includes("application/json")) return { ok: true, ext: ".json", mediaKind: "file", embedStyle: "link", labelCn: "附件" };
    if (ct.includes("text/plain")) return { ok: true, ext: ".txt", mediaKind: "file", embedStyle: "link", labelCn: "附件" };
  }

  // 15) 兜底其他二进制文档后缀（绝不把未知文档强行标为 .png）
  if (urlExt && /^\.[a-z0-9]{1,8}$/i.test(urlExt) && ![".png", ".jpg", ".gif", ".webp", ".svg"].includes(urlExt)) {
    return { ok: true, ext: urlExt, mediaKind: "file", embedStyle: "link", labelCn: "附件" };
  }

  return { ok: false, reason: `unrecognized_or_corrupt_asset(ct=${ct || "none"})`, retryable: false };
}

// ============================================================================
// 异步退出码优先 curl 下载器 + 代理/直连按域记忆 + 域名熔断 + 12 并发池
// ============================================================================

function sleepMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export function buildCurlArgs(urlStr, { headers = {}, noProxy = false, resumePath = null, hdrPath = "headers.txt", bodyPath = "body.bin", platform = process.platform } = {}) {
  const curlArgs = [
    "-sSL",
    "--connect-timeout",
    "15",
    "--speed-limit",
    "10240",
    "--speed-time",
    "20",
    "-D",
    hdrPath,
    "-o",
    bodyPath,
    "-w",
    "%{http_code}"
  ];

  if (platform === "win32") {
    curlArgs.push("--ssl-no-revoke");
  }
  if (noProxy) {
    curlArgs.push("--noproxy", "*");
  }
  if (resumePath && fs.existsSync(resumePath) && fs.statSync(resumePath).size > 0) {
    curlArgs.push("-C", "-");
  }
  for (const [k, v] of Object.entries(headers || {})) {
    if (v) curlArgs.push("-H", `${k}: ${v}`);
  }
  curlArgs.push(urlStr);
  return curlArgs;
}

function runCurlAsync(urlStr, { headers = {}, noProxy = false, resumePath = null } = {}) {
  return new Promise((resolve) => {
    const tmpDir = resumePath ? path.dirname(resumePath) : fs.mkdtempSync(path.join(os.tmpdir(), "flow-asset-v3-"));
    const hdrPath = path.join(tmpDir, "headers.txt");
    const bodyPath = resumePath || path.join(tmpDir, "body.bin");

    const curlArgs = buildCurlArgs(urlStr, { headers, noProxy, resumePath, hdrPath, bodyPath, platform: process.platform });

    const child = spawn("curl", curlArgs, { stdio: ["ignore", "pipe", "pipe"] });
    let stdout = "";
    let stderr = "";
    let timedOut = false;

    const killTimer = setTimeout(() => {
      timedOut = true;
      try {
        child.kill("SIGKILL");
      } catch {
        // ignore
      }
    }, 180_000);

    child.stdout.on("data", (d) => {
      stdout += d.toString("utf8");
    });
    child.stderr.on("data", (d) => {
      stderr += d.toString("utf8");
    });

    child.on("error", (err) => {
      clearTimeout(killTimer);
      resolve({
        ok: false,
        exitCode: -1,
        status: 0,
        error: err.message,
        tmpDir,
        bodyPath,
        isTlsOrProxyErr: false
      });
    });

    child.on("close", (code) => {
      clearTimeout(killTimer);
      const exitCode = code ?? -1;
      const statusCode = Number(stdout.trim()) || 0;
      let contentType = "";
      let retryAfter = null;

      if (fs.existsSync(hdrPath)) {
        try {
          const hdrText = fs.readFileSync(hdrPath, "utf8");
          const ctRe = /^content-type:\s*(.+)$/gim;
          let m;
          while ((m = ctRe.exec(hdrText)) !== null) contentType = m[1].trim();
          const raRe = /^retry-after:\s*(.+)$/gim;
          while ((m = raRe.exec(hdrText)) !== null) retryAfter = m[1].trim();
        } catch {
          // ignore
        }
      }

      // 退出码优先于 HTTP 200 判断，避免断流时误判成功
      if (exitCode !== 0 || timedOut) {
        const isTlsOrProxyErr = exitCode === 35 || exitCode === 56 || exitCode === 7 || exitCode === 5;
        resolve({
          ok: false,
          exitCode,
          status: statusCode,
          retryAfter,
          contentType,
          tmpDir,
          bodyPath,
          isTlsOrProxyErr,
          error: timedOut
            ? "curl 超时"
            : `curl(${exitCode})${statusCode ? `/HTTP ${statusCode}` : ""}${stderr.trim() ? `: ${stderr.trim().slice(0, 120)}` : ""}`
        });
        return;
      }

      if (statusCode >= 200 && statusCode < 300 && fs.existsSync(bodyPath)) {
        try {
          const buffer = fs.readFileSync(bodyPath);
          resolve({ ok: true, exitCode: 0, status: statusCode, buffer, contentType, tmpDir, bodyPath });
        } catch (readErr) {
          resolve({ ok: false, exitCode: -1, status: statusCode, error: readErr.message, tmpDir, bodyPath });
        }
        return;
      }

      resolve({
        ok: false,
        exitCode: 0,
        status: statusCode,
        retryAfter,
        contentType,
        tmpDir,
        bodyPath,
        isTlsOrProxyErr: false,
        error: statusCode ? `HTTP ${statusCode}` : stderr.trim() || "下载失败"
      });
    });
  });
}

async function fetchViaNodeFetch(urlStr, headers) {
  try {
    const resp = await fetch(urlStr, {
      headers,
      redirect: "follow",
      signal: AbortSignal.timeout(30_000)
    });
    if (resp.ok) {
      const ab = await resp.arrayBuffer();
      return {
        ok: true,
        status: resp.status,
        buffer: Buffer.from(ab),
        contentType: resp.headers.get("content-type") || ""
      };
    }
    return {
      ok: false,
      status: resp.status,
      retryAfter: resp.headers.get("retry-after"),
      error: `HTTP ${resp.status}`
    };
  } catch (err) {
    return { ok: false, status: 0, error: err?.message || "fetch failed", networkError: true };
  }
}

export class AssetDownloadManager {
  constructor({
    globalConcurrency = 12,
    perDomainConcurrency = 4,
    s3DomainConcurrency = 6,
    circuitBreakerThreshold = 3,
    allowLoopbackCircuitBreaker = false,
    curlRunner = null,
    fetchRunner = null,
    initialTrippedDomains = null,
    platform = process.platform
  } = {}) {
    this.globalConcurrency = globalConcurrency;
    this.perDomainConcurrency = perDomainConcurrency;
    this.s3DomainConcurrency = s3DomainConcurrency;
    this.circuitBreakerThreshold = Math.max(1, Number(circuitBreakerThreshold) || 3);
    this.allowLoopbackCircuitBreaker = Boolean(allowLoopbackCircuitBreaker);
    this._customCurlRunner = Boolean(curlRunner);
    this._curlRunner = curlRunner || runCurlAsync;
    this._fetchRunner = fetchRunner || fetchViaNodeFetch;
    this._platform = platform;
    this.globalActive = 0;
    this.domainActive = new Map();
    this.domainChannel = new Map(); // host -> 'proxy' | 'direct'
    this.domainFailureStreak = new Map(); // host -> consecutive unrecoverable error count (TLS 35 / HTTP 403 / 4xx)
    this.domain4xxStreak = this.domainFailureStreak; // backwards-compatible alias
    this.domainTripped = new Set(); // tripped hosts (fast-skip 0ms!)
    this.domainTrippedMeta = new Map(); // host -> { count, lastError, trippedAt }
    this.pageRefreshCache = new Map(); // pageId -> Promise<string[]>
    if (initialTrippedDomains) {
      this.loadTrippedDomains(initialTrippedDomains);
    }
  }

  loadTrippedDomains(domains) {
    if (!domains) return;
    if (Array.isArray(domains)) {
      for (const h of domains) {
        const host = String(h || "").trim().toLowerCase();
        if (!host) continue;
        this.domainTripped.add(host);
        if (!this.domainTrippedMeta.has(host)) {
          this.domainTrippedMeta.set(host, {
            count: this.circuitBreakerThreshold,
            lastError: "tripped_previously",
            trippedAt: new Date().toISOString()
          });
        }
      }
      return;
    }
    if (typeof domains === "object") {
      for (const [k, meta] of Object.entries(domains)) {
        const host = String(k || "").trim().toLowerCase();
        if (!host) continue;
        this.domainTripped.add(host);
        this.domainTrippedMeta.set(host, {
          count: Number(meta?.count) || this.circuitBreakerThreshold,
          lastError: String(meta?.lastError || "tripped_previously"),
          trippedAt: meta?.trippedAt || new Date().toISOString()
        });
      }
    }
  }

  exportTrippedDomains() {
    const out = {};
    for (const host of this.domainTripped) {
      out[host] = this.domainTrippedMeta.get(host) || {
        count: this.domainFailureStreak.get(host) || this.circuitBreakerThreshold,
        lastError: "unrecoverable_error",
        trippedAt: new Date().toISOString()
      };
    }
    return out;
  }

  _domainLimit(host) {
    if (/amazonaws\.com|notion-static\.com|notion\.so/i.test(host)) {
      return this.s3DomainConcurrency;
    }
    return this.perDomainConcurrency;
  }

  async _acquireSlot(host) {
    const limit = this._domainLimit(host);
    while (true) {
      const domCur = this.domainActive.get(host) || 0;
      if (this.globalActive < this.globalConcurrency && domCur < limit) {
        this.globalActive += 1;
        this.domainActive.set(host, domCur + 1);
        return;
      }
      await sleepMs(15);
    }
  }

  _releaseSlot(host) {
    this.globalActive = Math.max(0, this.globalActive - 1);
    const domCur = Math.max(0, (this.domainActive.get(host) || 1) - 1);
    if (domCur === 0) this.domainActive.delete(host);
    else this.domainActive.set(host, domCur);
  }

  recordDomainSuccess(host) {
    if (!host) return;
    this.domainFailureStreak.set(host, 0);
  }

  recordDomainUnrecoverableFailure(host, reason = "unrecoverable_error") {
    const normHost = String(host || "").trim().toLowerCase();
    if (!normHost) return false;
    if (isS3OrRefreshableUrl(`https://${normHost}/`)) return false;
    if (!this.allowLoopbackCircuitBreaker && (normHost === "127.0.0.1" || normHost === "localhost")) return false;
    const next = (this.domainFailureStreak.get(normHost) || 0) + 1;
    this.domainFailureStreak.set(normHost, next);
    if (next >= this.circuitBreakerThreshold) {
      this.domainTripped.add(normHost);
      this.domainTrippedMeta.set(normHost, {
        count: next,
        lastError: String(reason || "unrecoverable_error").slice(0, 160),
        trippedAt: new Date().toISOString()
      });
      return true;
    }
    return false;
  }

  recordDomainPermanent4xx(host, reason = "HTTP_4xx") {
    return this.recordDomainUnrecoverableFailure(host, reason);
  }

  isDomainTripped(host) {
    const normHost = String(host || "").trim().toLowerCase();
    return Boolean(normHost && this.domainTripped.has(normHost));
  }

  async fetchAssetBuffer(urlStr, { maxRetries = 3, refreshUrlFn = null } = {}) {
    if (process.env.FLOW_MIGRATE_OFFLINE_ASSETS === "skip") {
      throw Object.assign(new Error("离线复演模式跳过网络附件下载"), {
        retryable: true,
        permanent: false,
        offlineSkipped: true
      });
    }
    const host = getUrlHostname(urlStr);
    if (this.isDomainTripped(host)) {
      throw Object.assign(new Error(`域名 ${host} 连续不可恢复错误已熔断秒跳过`), {
        retryable: false,
        permanent: true,
        circuitTripped: true,
        host
      });
    }

    await this._acquireSlot(host);
    const retryScale = Number(process.env.FLOW_MIGRATE_RETRY_SCALE || "1");
    const proxyAvailable = hasProxyEnv();
    let currentUrl = urlStr;
    let refreshed = false;
    let toggledChannel = false;
    let triedWinFetchFallback = false;
    let useDirectNoProxy = this.domainChannel.get(host) === "direct";
    let useCurl = this._customCurlRunner || proxyAvailable || useDirectNoProxy;
    let attempt = 0;
    let resumeTmpDir = null;
    let resumeBodyPath = null;

    try {
      while (true) {
        const headers = getHeadersForUrl(currentUrl);
        let res;
        if (useCurl) {
          res = await this._curlRunner(currentUrl, {
            headers,
            noProxy: useDirectNoProxy,
            resumePath: resumeBodyPath
          });
          if (!resumeTmpDir && res.tmpDir) {
            resumeTmpDir = res.tmpDir;
            resumeBodyPath = res.bodyPath;
          }
        } else {
          res = await this._fetchRunner(currentUrl, headers);
        }

        if (res.ok) {
          const check = inspectAssetBuffer(res.buffer, {
            urlStr: currentUrl,
            contentType: res.contentType,
            strictTrailer: true
          });
          if (check.ok) {
            this.recordDomainSuccess(host);
            if (useCurl) {
              this.domainChannel.set(host, useDirectNoProxy ? "direct" : "proxy");
            }
            return {
              buffer: res.buffer,
              contentType: res.contentType,
              inspection: check
            };
          }
          // 魔数校验不通过：HTML/XML 报错伪装直接判不可重试；截断文件允许重试
          if (!check.retryable) {
            const tripped = this.recordDomainUnrecoverableFailure(host, check.reason);
            throw Object.assign(new Error(`资源校验被拒绝（${check.reason}）`), {
              retryable: false,
              permanent: true,
              circuitTripped: tripped || this.isDomainTripped(host),
              host,
              reason: check.reason
            });
          }
          if (attempt < maxRetries) {
            attempt += 1;
            // 截断重试前清理损坏半截文件
            if (resumeBodyPath && fs.existsSync(resumeBodyPath)) {
              try {
                fs.unlinkSync(resumeBodyPath);
              } catch {
                // ignore
              }
            }
            await sleepMs(Math.max(10, Math.round(600 * Math.pow(2, attempt - 1) * retryScale)));
            continue;
          }
          throw Object.assign(new Error(`资源完整性校验失败（${check.reason}）`), { retryable: true });
        }

        // S3 签名链接过期（403 / 400 / 401）：严格限定 S3/可刷新域名，且单页缓存
        if ((res.status === 403 || res.status === 400 || res.status === 401) && refreshUrlFn && !refreshed && isS3OrRefreshableUrl(currentUrl)) {
          refreshed = true;
          try {
            const freshUrl = await refreshUrlFn();
            if (freshUrl && /^https?:\/\//i.test(freshUrl)) {
              currentUrl = freshUrl;
              if (resumeBodyPath && fs.existsSync(resumeBodyPath)) {
                try {
                  fs.unlinkSync(resumeBodyPath);
                } catch {
                  // ignore
                }
              }
              continue;
            }
          } catch {
            // ignore refresh failure
          }
        }

        // TLS 35 / 代理通道异常：自动在「代理 ↔ 直连」切换 1 次并按域记忆！
        if (useCurl && res.isTlsOrProxyErr && !toggledChannel && proxyAvailable) {
          toggledChannel = true;
          useDirectNoProxy = !useDirectNoProxy;
          continue;
        }

        // Windows 下若 curl 缺失（exitCode === -1）或 Schannel 报 35，先尝试回退 Node fetch 1 次再判熔断
        if (this._platform === "win32" && useCurl && !triedWinFetchFallback && (res.exitCode === -1 || res.exitCode === 35)) {
          triedWinFetchFallback = true;
          useCurl = false;
          continue;
        }

        // 外站图床不可恢复 TLS/SSL 错误（如 curl 35 / 60 / 证书握手失败）：立即记入按域熔断，绝不白耗多次指数退避！
        const isTlsUnrecoverable =
          !isS3OrRefreshableUrl(currentUrl) &&
          (res.exitCode === 35 ||
            res.exitCode === 60 ||
            /\bcurl\(35\)|\bcurl\(60\)|SSL|TLS|handshake|certificate|ERR_SSL|UNABLE_TO_VERIFY/i.test(String(res.error || "")));
        if (isTlsUnrecoverable) {
          const tripped = this.recordDomainUnrecoverableFailure(host, res.error || `TLS(${res.exitCode || 35})`);
          throw Object.assign(new Error(`下载资源失败（${res.error || `TLS ${res.exitCode || 35}`}）`), {
            retryable: false,
            permanent: true,
            circuitTripped: tripped || this.isDomainTripped(host),
            host,
            httpStatus: res.status || 0,
            exitCode: res.exitCode || 0
          });
        }

        // Node fetch 网络错误切换 curl 再试
        if (res.networkError && !useCurl && attempt < maxRetries) {
          useCurl = true;
          attempt += 1;
          await sleepMs(Math.max(10, Math.round(500 * attempt * retryScale)));
          continue;
        }

        // 不可恢复 4xx：立即更新域名熔断器并标记 retryable: false
        const isPermanent4xx = [400, 401, 403, 404, 410, 451].includes(res.status) && !isS3OrRefreshableUrl(currentUrl);
        if (isPermanent4xx) {
          const tripped = this.recordDomainUnrecoverableFailure(host, res.error || `HTTP ${res.status}`);
          throw Object.assign(new Error(`下载资源失败（${res.error || `HTTP ${res.status}`}）`), {
            retryable: false,
            permanent: true,
            circuitTripped: tripped || this.isDomainTripped(host),
            host,
            httpStatus: res.status || 0
          });
        }

        // 退出码非零（如 curl 28/18/56 断流）或 429/5xx：指数退避重试（curl 自动带 -C - 断点续传）
        const isRetryableStatus =
          (res.exitCode !== undefined && res.exitCode !== 0) ||
          res.status === 429 ||
          res.status >= 500 ||
          res.status === 0;
        if (isRetryableStatus && attempt < maxRetries) {
          attempt += 1;
          const raMs =
            res.retryAfter && Number.isFinite(Number(res.retryAfter))
              ? Number(res.retryAfter) * 1000
              : 700 * Math.pow(2, attempt - 1);
          await sleepMs(Math.max(10, Math.round(raMs * retryScale)));
          continue;
        }

        throw Object.assign(new Error(`下载资源失败（${res.error || `HTTP ${res.status}`}）`), {
          retryable: true,
          permanent: false,
          host,
          httpStatus: res.status || 0
        });
      }
    } finally {
      this._releaseSlot(host);
      if (resumeTmpDir && fs.existsSync(resumeTmpDir)) {
        try {
          fs.rmSync(resumeTmpDir, { recursive: true, force: true });
        } catch {
          // ignore
        }
      }
    }
  }

  /**
   * 并发批量执行任务（遵循全局 12 并发）
   */
  async mapConcurrent(items, workerFn) {
    const results = new Array(items.length);
    let cursor = 0;
    const workers = [];
    const count = Math.min(this.globalConcurrency, items.length);

    const runWorker = async () => {
      while (true) {
        const idx = cursor;
        cursor += 1;
        if (idx >= items.length) break;
        results[idx] = await workerFn(items[idx], idx);
      }
    };

    for (let i = 0; i < count; i += 1) {
      workers.push(runWorker());
    }
    await Promise.all(workers);
    return results;
  }
}

export function makePendingAssetId(pageId, kind, hintName, fileIndex = 0) {
  return crypto
    .createHash("sha1")
    .update(`${pageId || "p"}:${kind || "img"}:${hintName || "asset"}:${fileIndex}`)
    .digest("hex")
    .slice(0, 10);
}

export function makePendingAssetComment(
  assetId,
  hintName,
  mediaKind = "image",
  { externalUrl = null, circuitTripped = false, inline = false } = {}
) {
  const safeHint = String(hintName || mediaLabelCn(mediaKind))
    .replace(/[\\/:*?"<>|#[\]^]/gu, "-")
    .trim()
    .slice(0, 40);
  const label = mediaLabelCn(mediaKind);
  const hasSafeExternal =
    typeof externalUrl === "string" && /^https?:\/\//i.test(externalUrl) && !isS3OrRefreshableUrl(externalUrl);
  const marker = `<!-- flow-asset-pending:${assetId} 提示：${label}「${safeHint}」暂未下载，${circuitTripped ? "外站受限已自动跳过" : "可运行补图命令自动还原"} -->`;
  if (hasSafeExternal) {
    return `[${label}暂未下载：${safeHint}（查看原链接）](${externalUrl}) ${marker}`;
  }
  const visible = inline
    ? `（${label}「${safeHint}」暂未下载，可稍后一键补齐）`
    : `> （${label}「${safeHint}」暂未下载，可稍后一键补齐）`;
  return `${visible} ${marker}`;
}
