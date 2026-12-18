/**
 * scripts/lib/ast-renderer.mjs
 * 零依赖四阶段确定性词法/标签栈 AST 正文转换管线 + 空壳/模板提示清理 + 残余 Notion 内链分流
 *
 * Stage 0: 保护区哨兵隔离（Frontmatter 跳过、围栏代码块含缩进/引用前缀、块级数学 $$、行内代码 CommonMark 等长反引号、行内数学 $）
 * Stage 1: 白名单状态机词法器（仅识别 Notion v2 协议标签，非白名单用户手写 XML 如 <response>/<instructions>/<mcfile> 原样透传）
 * Stage 2: 标签栈 DOM 树构建（免疫多层嵌套与跨标签错配）
 * Stage 3: 递归 AST 渲染器 + 三段式 <database> 空壳清理 + 模板分享提示 Callout 清理（混合手写零误删）+ 残余 Notion 链接精准分流 + 上下文安全去过度转义
 * Stage 4: 占位哨兵还原（Callout/Quote 内代码块与多行块自动补齐对应 > 前缀）
 */

const PUA_OPEN = "\uE000";
const PUA_CLOSE = "\uE001";
const DB_SHELL_SENTINEL = `${PUA_OPEN}DB_SHELL${PUA_CLOSE}`;
const BR_SENTINEL = `${PUA_OPEN}BR${PUA_CLOSE}`;

// 严格白名单：仅识别 Notion v2 Markdown 协议标签（非白名单用户手写 XML 一律作为 TEXT 原样透传）
export const NOTION_PROTOCOL_TAGS = new Set([
  // 容器与布局
  "columns",
  "column",
  "tabs",
  "tab",
  "synced-block",
  "synced-block-reference",
  "callout",
  "toggle",
  "details",
  "summary",
  "quote",
  "blockquote",
  "meeting-notes",
  "meeting-notes-section-summary",
  "meeting-notes-section-notes",
  "meeting-notes-section-transcript",
  // 块、列表、标题、表格
  "p",
  "empty-block",
  "br",
  "hr",
  "h1",
  "h2",
  "h3",
  "h4",
  "h5",
  "h6",
  "ul",
  "ol",
  "li",
  "todo",
  "table",
  "thead",
  "tbody",
  "tfoot",
  "colgroup",
  "col",
  "tr",
  "td",
  "th",
  "table-of-contents",
  // 行内格式
  "b",
  "strong",
  "i",
  "em",
  "s",
  "del",
  "u",
  "code",
  "span",
  "a",
  "sub",
  "sup",
  "mark",
  // 实体与媒体
  "page",
  "database",
  "mention",
  "folder",
  "date",
  "bookmark",
  "link-preview",
  "embed",
  "iframe",
  "image",
  "file",
  "pdf",
  "video",
  "audio",
  "unknown"
]);

const VOID_TAGS = new Set([
  "br",
  "hr",
  "col",
  "empty-block",
  "date",
  "table-of-contents",
  "unknown"
]);

const MEDIA_TAGS = new Set(["image", "file", "pdf", "video", "audio"]);

export function formatUuid32(hex32) {
  const h = String(hex32 || "").replace(/-/g, "").toLowerCase();
  if (h.length !== 32) return String(hex32 || "").toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

export function extractNotionIdFromUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return null;
  const noHash = urlStr.split("#")[0];
  const noQuery = noHash.split("?")[0];
  const matches = [
    ...noQuery.matchAll(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}|[0-9a-f]{32})/gi)
  ];
  if (matches.length === 0) return null;
  return formatUuid32(matches[matches.length - 1][1]);
}

function isNotionHostUrl(urlStr) {
  return /^https?:\/\/(?:www\.|app\.)?(?:notion\.so|notion\.com|[a-z0-9-]+\.notion\.site)(?:\/|$|\?|#)/i.test(
    String(urlStr || "")
  );
}

// ============================================================================
// Stage 0: 保护区哨兵隔离（Fenced Code / Display Math / Inline Code / Inline Math）
// ============================================================================

export function protectRegions(rawText, { skipFrontmatter = false } = {}) {
  let text = String(rawText ?? "").replace(/\r\n/g, "\n");
  const fences = [];
  const mathBlocks = [];
  const inlineCodes = [];
  const inlineMaths = [];

  // 0.1 仅在显式要求 skipFrontmatter 时跳过合法 YAML frontmatter（严禁把 Notion 正文开头的 --- 分割线误判为 frontmatter！）
  let frontmatterPrefix = "";
  if (skipFrontmatter && text.startsWith("---\n")) {
    const closeIdx = text.indexOf("\n---\n", 4);
    if (closeIdx >= 0) {
      const candidate = text.slice(4, closeIdx);
      const firstLine = candidate.split("\n")[0] || "";
      if (/^[^:\s<#>`*-][^:]*:/.test(firstLine)) {
        frontmatterPrefix = text.slice(0, closeIdx + 5);
        text = text.slice(closeIdx + 5);
      }
    }
  }

  // 0.2 围栏代码块（支持缩进与 > 引用前缀）与块级数学 $$
  const lines = text.split("\n");
  const outLines = [];
  let i = 0;

  while (i < lines.length) {
    const line = lines[i];

    // 围栏代码块开标签：允许前导空格及多个 "> " 引用前缀
    const fenceOpen = /^(\s*(?:>\s*)*)(`{3,}|~{3,})(.*)$/.exec(line);
    if (fenceOpen) {
      const quotePrefix = fenceOpen[1];
      const fenceMark = fenceOpen[2];
      const fenceChar = fenceMark[0];
      const fenceLen = fenceMark.length;
      const blockLines = [line];
      i += 1;
      const closeRe = new RegExp(`^\\s*(?:>\\s*)*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      while (i < lines.length) {
        blockLines.push(lines[i]);
        if (closeRe.test(lines[i])) {
          i += 1;
          break;
        }
        i += 1;
      }
      const idx = fences.length;
      // 如果代码块本身就在引用前缀内，保留原始每行内容；如果外层 AST 后续加 > 前缀，由 Stage 4 统一补齐
      fences.push({ raw: blockLines.join("\n"), basePrefix: quotePrefix });
      outLines.push(`${PUA_OPEN}FENCE_${idx}${PUA_CLOSE}`);
      continue;
    }

    // 块级数学 $$（单行或多行）
    const singleMath = /^(\s*(?:>\s*)*)\$\$([^\n]+)\$\$\s*$/.exec(line);
    if (singleMath) {
      const idx = mathBlocks.length;
      mathBlocks.push({ raw: line, basePrefix: singleMath[1] });
      outLines.push(`${PUA_OPEN}MATHBLK_${idx}${PUA_CLOSE}`);
      i += 1;
      continue;
    }
    const openMath = /^(\s*(?:>\s*)*)\$\$\s*$/.exec(line);
    if (openMath) {
      const blockLines = [line];
      i += 1;
      while (i < lines.length) {
        blockLines.push(lines[i]);
        if (/^\s*(?:>\s*)*\$\$\s*$/.test(lines[i])) {
          i += 1;
          break;
        }
        i += 1;
      }
      const idx = mathBlocks.length;
      mathBlocks.push({ raw: blockLines.join("\n"), basePrefix: openMath[1] });
      outLines.push(`${PUA_OPEN}MATHBLK_${idx}${PUA_CLOSE}`);
      continue;
    }

    outLines.push(line);
    i += 1;
  }

  text = outLines.join("\n");

  // 0.3 行内代码（CommonMark 精确等长反引号匹配，不跨空行）
  let resCode = "";
  let pos = 0;
  while (pos < text.length) {
    if (text[pos] === "`") {
      let tickEnd = pos;
      while (tickEnd < text.length && text[tickEnd] === "`") tickEnd += 1;
      const tickLen = tickEnd - pos;
      // 寻找下一个等长且不相邻更多反引号的闭合串（不跨 \n\n）
      let scan = tickEnd;
      let foundClose = -1;
      while (scan < text.length) {
        if (text[scan] === "\n" && text[scan + 1] === "\n") break;
        if (text[scan] === "`") {
          let cEnd = scan;
          while (cEnd < text.length && text[cEnd] === "`") cEnd += 1;
          if (cEnd - scan === tickLen) {
            foundClose = cEnd;
            break;
          }
          scan = cEnd;
          continue;
        }
        scan += 1;
      }
      if (foundClose > 0) {
        const idx = inlineCodes.length;
        inlineCodes.push(text.slice(pos, foundClose));
        resCode += `${PUA_OPEN}CODE_${idx}${PUA_CLOSE}`;
        pos = foundClose;
        continue;
      }
      resCode += text.slice(pos, tickEnd);
      pos = tickEnd;
      continue;
    }
    resCode += text[pos];
    pos += 1;
  }
  text = resCode;

  // 0.4 行内数学 $...$（不误伤金额如 $5 或空内容，不跨换行；若两个 $ 之间夹杂 HTML 协议标签如 <code>/<td> 则绝不吞掉标签！）
  text = text.replace(/(?<!\\|\$)\$(?!\s|\$)([^\n$]+?)(?<!\s|\\)\$(?!\$|\d)/g, (match, inner) => {
    if (
      /<\/?(?:code|b|strong|i|em|s|del|u|span|a|td|th|tr|table|p|br|li|ul|ol|callout|toggle|mention|page|database)\b[^>]*>/i.test(
        inner
      )
    ) {
      return match;
    }
    const idx = inlineMaths.length;
    inlineMaths.push(match);
    return `${PUA_OPEN}MATH_${idx}${PUA_CLOSE}`;
  });

  return {
    frontmatterPrefix,
    text,
    store: { fences, mathBlocks, inlineCodes, inlineMaths }
  };
}

export function restoreRegions(text, { frontmatterPrefix = "", store }) {
  let out = String(text ?? "");

  // 先还原行内哨兵（可能嵌套在块级上下文内）
  out = out.replace(new RegExp(`${PUA_OPEN}CODE_(\\d+)${PUA_CLOSE}`, "g"), (_, idx) => {
    return store.inlineCodes[Number(idx)] ?? "";
  });
  out = out.replace(new RegExp(`${PUA_OPEN}MATH_(\\d+)${PUA_CLOSE}`, "g"), (_, idx) => {
    return store.inlineMaths[Number(idx)] ?? "";
  });

  // 再按行还原围栏代码块与块级数学：若位于 Callout/Quote 内，自动为每行补齐对应 "> " 前缀
  const lines = out.split("\n");
  const finalLines = [];
  const blockRe = new RegExp(`^((?:>\\s*)*)(\\s*)${PUA_OPEN}(FENCE|MATHBLK)_(\\d+)${PUA_CLOSE}\\s*$`);
  const inlineBlockRe = new RegExp(`${PUA_OPEN}(FENCE|MATHBLK)_(\\d+)${PUA_CLOSE}`, "g");

  for (const line of lines) {
    const m = blockRe.exec(line);
    if (m) {
      const quotePrefix = m[1] || "";
      const indentPrefix = m[2] || "";
      const kind = m[3];
      const idx = Number(m[4]);
      const entry = kind === "FENCE" ? store.fences[idx] : store.mathBlocks[idx];
      if (!entry) continue;
      if (quotePrefix) {
        const rawLines = entry.raw.split("\n");
        for (const rl of rawLines) {
          finalLines.push(`${quotePrefix}${rl}`);
        }
      } else if (indentPrefix) {
        const rawLines = entry.raw.split("\n");
        for (const rl of rawLines) {
          finalLines.push(`${indentPrefix}${rl}`);
        }
      } else {
        finalLines.push(entry.raw);
      }
      continue;
    }

    if (inlineBlockRe.test(line)) {
      inlineBlockRe.lastIndex = 0;
      const quoteLead = /^((?:>\s*)+)/.exec(line)?.[1] || "";
      const replaced = line.replace(inlineBlockRe, (_, kind, idxStr) => {
        const entry = kind === "FENCE" ? store.fences[Number(idxStr)] : store.mathBlocks[Number(idxStr)];
        if (!entry) return "";
        if (!quoteLead) return `\n${entry.raw}\n`;
        return `\n${entry.raw.split("\n").map((l) => `${quoteLead}${l}`).join("\n")}\n`;
      });
      finalLines.push(replaced);
      continue;
    }

    finalLines.push(line);
  }

  return `${frontmatterPrefix}${finalLines.join("\n")}`;
}

// ============================================================================
// Stage 1: 白名单状态机词法器（Lexer）
// ============================================================================

function parseAttributes(attrText) {
  const attrs = {};
  let i = 0;
  const len = attrText.length;

  while (i < len) {
    while (i < len && /\s/.test(attrText[i])) i += 1;
    if (i >= len || attrText[i] === "/") break;

    const nameStart = i;
    while (i < len && /[a-zA-Z0-9_:-]/.test(attrText[i])) i += 1;
    const name = attrText.slice(nameStart, i).toLowerCase();
    if (!name) {
      i += 1;
      continue;
    }

    while (i < len && /\s/.test(attrText[i])) i += 1;
    if (i < len && attrText[i] === "=") {
      i += 1;
      while (i < len && /\s/.test(attrText[i])) i += 1;
      let val = "";
      if (i < len && (attrText[i] === '"' || attrText[i] === "'")) {
        const quote = attrText[i];
        i += 1;
        const valStart = i;
        while (i < len && attrText[i] !== quote) i += 1;
        val = attrText.slice(valStart, i);
        if (i < len && attrText[i] === quote) i += 1;
      } else {
        const valStart = i;
        while (i < len && !/[\s/>]/.test(attrText[i])) i += 1;
        val = attrText.slice(valStart, i);
      }
      attrs[name] = val;
    } else {
      attrs[name] = "true";
    }
  }
  return attrs;
}

export function tokenizeNotionMarkup(input) {
  const tokens = [];
  const len = input.length;
  let pos = 0;
  let textStart = 0;

  const flushText = (endIdx) => {
    if (endIdx > textStart) {
      tokens.push({ type: "TEXT", value: input.slice(textStart, endIdx) });
      textStart = endIdx;
    }
  };

  while (pos < len) {
    const lt = input.indexOf("<", pos);
    if (lt === -1) {
      flushText(len);
      break;
    }

    // HTML 注释 <!-- ... --> 保持原样作为 TEXT（不误吞已有占位注释）
    if (input.startsWith("<!--", lt)) {
      const endComment = input.indexOf("-->", lt + 4);
      if (endComment !== -1) {
        pos = endComment + 3;
        continue;
      }
      pos = lt + 4;
      continue;
    }

    let scan = lt + 1;
    let isClose = false;
    if (scan < len && input[scan] === "/") {
      isClose = true;
      scan += 1;
    }

    const nameStart = scan;
    if (scan < len && /[a-zA-Z]/.test(input[scan])) {
      scan += 1;
      while (scan < len && /[a-zA-Z0-9_-]/.test(input[scan])) scan += 1;
    }
    const rawName = input.slice(nameStart, scan);
    const tagName = rawName.toLowerCase();

    // 严格白名单 + 词边界校验（避免 <tab> 误匹配 <table>）
    if (!tagName || !NOTION_PROTOCOL_TAGS.has(tagName)) {
      pos = lt + 1;
      continue;
    }
    if (scan < len && !/[\s/>]/.test(input[scan])) {
      pos = lt + 1;
      continue;
    }

    // 扫描到闭合的 '>'（严格尊重双引号/单引号边界，防止属性值内含 '>' 截断）
    let attrStart = scan;
    let inQuote = null;
    let gt = -1;
    while (scan < len) {
      const ch = input[scan];
      if (inQuote) {
        if (ch === inQuote) inQuote = null;
      } else {
        if (ch === '"' || ch === "'") {
          inQuote = ch;
        } else if (ch === ">") {
          gt = scan;
          break;
        } else if (ch === "<") {
          // 遇到未闭合的新 '<'，放弃将此处作为合法标签
          break;
        }
      }
      scan += 1;
    }

    if (gt === -1) {
      pos = lt + 1;
      continue;
    }

    let rawAttrSlice = input.slice(attrStart, gt);
    const trimmedAttr = rawAttrSlice.trimEnd();
    const isSelfClosing = !isClose && (trimmedAttr.endsWith("/") || VOID_TAGS.has(tagName));
    if (trimmedAttr.endsWith("/")) {
      rawAttrSlice = trimmedAttr.slice(0, -1);
    }

    flushText(lt);

    if (isClose) {
      tokens.push({ type: "CLOSE", tag: tagName, raw: input.slice(lt, gt + 1) });
    } else if (isSelfClosing) {
      tokens.push({
        type: "SELF",
        tag: tagName,
        attrs: parseAttributes(rawAttrSlice),
        raw: input.slice(lt, gt + 1)
      });
    } else {
      tokens.push({
        type: "OPEN",
        tag: tagName,
        attrs: parseAttributes(rawAttrSlice),
        raw: input.slice(lt, gt + 1)
      });
    }

    pos = gt + 1;
    textStart = pos;
  }

  flushText(len);
  return tokens;
}

// ============================================================================
// Stage 2: 标签栈 DOM 树构建（Stack Builder）
// ============================================================================

export function buildAstFromTokens(tokens) {
  const root = { type: "ROOT", tag: "root", attrs: {}, children: [] };
  const stack = [root];

  for (const tok of tokens) {
    const top = stack[stack.length - 1];
    if (tok.type === "TEXT") {
      top.children.push({ type: "TEXT", value: tok.value });
    } else if (tok.type === "SELF") {
      top.children.push({
        type: "ELEMENT",
        tag: tok.tag,
        attrs: tok.attrs || {},
        selfClosing: true,
        raw: tok.raw,
        children: []
      });
    } else if (tok.type === "OPEN") {
      // <p> 在同级未闭合 <p> 内自动闭合前一个 <p>，<li> 在同级未闭合 <li> 内同理
      if ((tok.tag === "p" || tok.tag === "li" || tok.tag === "tr" || tok.tag === "td" || tok.tag === "th") && top.tag === tok.tag) {
        stack.pop();
      }
      const node = {
        type: "ELEMENT",
        tag: tok.tag,
        attrs: tok.attrs || {},
        selfClosing: false,
        raw: tok.raw,
        children: []
      };
      stack[stack.length - 1].children.push(node);
      stack.push(node);
    } else if (tok.type === "CLOSE") {
      // 向上查找最近的同名开标签，自动容错未闭合的子标签；找不到则静默丢弃孤立闭标签
      let matchIdx = -1;
      for (let k = stack.length - 1; k >= 1; k -= 1) {
        if (stack[k].tag === tok.tag) {
          matchIdx = k;
          break;
        }
      }
      if (matchIdx >= 1) {
        stack.length = matchIdx;
      }
    }
  }

  return root;
}

// ============================================================================
// Stage 3: 递归节点渲染器 + 模板提示/空壳清理 + 残余内链重写 + 安全去转义
// ============================================================================

function decodeSafeHtmlEntities(text) {
  let out = String(text ?? "");
  out = out
    .replace(/&amp;/g, "&")
    .replace(/&quot;/g, '"')
    .replace(/&#39;|&apos;/g, "'")
    .replace(/&nbsp;/g, " ");
  // 还原 &lt; / &gt; 时确保不会拼出黑名单里的 Notion 协议标签
  out = out.replace(/&lt;(\/?)([a-zA-Z][a-zA-Z0-9_-]*)([^&]*?)&gt;/g, (full, slash, name, rest) => {
    if (NOTION_PROTOCOL_TAGS.has(name.toLowerCase())) {
      return `\`<${slash}${name}${rest}>\``;
    }
    return `<${slash}${name}${rest}>`;
  });
  out = out.replace(/&lt;/g, "<").replace(/&gt;/g, ">");
  return out;
}

export function unescapeOverEscapedMarkdown(text, { inTableCell = false } = {}) {
  const lines = String(text ?? "").split("\n");
  const out = lines.map((line) => {
    const isTableLine = inTableCell || /^\s*\|/.test(line);
    let s = line;
    // 清除 Notion v2 /markdown 产生的常见过度反斜杠转义（仅在非代码块/非行内代码文本中运行）
    s = s.replace(/\\(\[|\]|\*|_|\.|~|-|\+|#|\(|\)|\{|\}|!|=|&|'|"|\/|:)/g, "$1");
    if (!isTableLine) {
      s = s.replace(/\\\|/g, "|");
    }
    return s;
  });
  return out.join("\n");
}

function wrapInlineCode(content) {
  const str = String(content ?? "");
  let maxTicks = 0;
  for (const m of str.matchAll(/`+/g)) {
    if (m[0].length > maxTicks) maxTicks = m[0].length;
  }
  const fence = "`".repeat(maxTicks + 1);
  const needsSpace = str.startsWith("`") || str.endsWith("`");
  return needsSpace ? `${fence} ${str} ${fence}` : `${fence}${str}${fence}`;
}

function wrapEmphasis(inner, marker) {
  const str = String(inner ?? "");
  if (!str.trim()) return str;
  const lead = /^\s*/.exec(str)[0];
  const trail = /\s*$/.exec(str)[0];
  const core = str.trim();
  return `${lead}${marker}${core}${marker}${trail}`;
}

function prefixBlockquoteLines(text, prefix = "> ") {
  const trimmed = String(text ?? "").replace(/^\n+|\n+$/g, "");
  if (!trimmed) return "";
  return trimmed
    .split("\n")
    .map((l) => (l === "" ? prefix.trimEnd() : `${prefix}${l}`))
    .join("\n");
}

function isSocialLinkBarLine(line) {
  const t = line.trim();
  if (!t) return true;
  // 检测 `[关于我](url) ｜ [B 站](url)｜[Youtube](url)...` 这类纯导航链接栏
  const links = t.match(/\[[^\]]+\]\([^)]+\)/g) || [];
  if (links.length < 3) return false;
  const stripped = t
    .replace(/\[[^\]]+\]\([^)]+\)/g, "")
    .replace(/[|｜·•\/／\-—–\s]/g, "");
  return stripped.length === 0;
}

function isTemplateShareBoilerplateLine(line) {
  const t = line.trim();
  if (!t || /^[-*_]{3,}$/.test(t)) return true;
  if (isSocialLinkBarLine(t)) return true;
  // FLO.W 模板分享提示条及同类 Notion 模板操作提示行
  if (/本页是我个人真实的笔记案例/.test(t) && /FLO\.W|模板|Notion/i.test(t)) return true;
  if (/分享页基于.*FLO\.W.*模板/i.test(t)) return true;
  if (/用于向各位展示\s*Notion\s*的各种用法与可能性/i.test(t)) return true;
  // 纯 Notion 数据库/模板操作提示行（无用户手写内容）
  if (/^(?:💡|📌|👉|⚠️)?\s*(?:操作提示|模板提示|使用提示|模板说明)[:：]?.*(?:Notion|数据库|模板)/i.test(t) && t.length <= 120) {
    return true;
  }
  return false;
}

function isPureTemplateShareCallout(renderedInner) {
  const raw = String(renderedInner ?? "");
  // 必须命中明确模板分享/提示锚点，绝不误删普通用户 Callout
  const hasBannerAnchor =
    /本页是我个人真实的笔记案例/.test(raw) ||
    /分享页基于.*FLO\.W.*模板/i.test(raw) ||
    (/FLO\.W\s*一站式全能模板/.test(raw) && /展示\s*Notion\s*的各种用法/.test(raw));
  if (!hasBannerAnchor) return { matched: false, pure: false };

  const lines = raw.split("\n").map((l) => l.trim()).filter(Boolean);
  const handwrittenLines = lines.filter((l) => !isTemplateShareBoilerplateLine(l));
  return { matched: true, pure: handwrittenLines.length === 0 };
}

function isPureEmptyDbShellCallout(renderedInner) {
  if (!renderedInner.includes(DB_SHELL_SENTINEL)) return { hasShell: false, pure: false };
  const stripped = renderedInner
    .replaceAll(DB_SHELL_SENTINEL, "")
    .split("\n")
    .map((l) => l.trim())
    .filter((l) => l && !/^[-*_]{3,}$/.test(l));

  if (stripped.length === 0) return { hasShell: true, pure: true };
  if (stripped.length === 1) {
    const only = stripped[0];
    if (/^#{1,6}\s+/.test(only) || /^\*\*[^*]{1,30}\*\*$/.test(only)) {
      return { hasShell: true, pure: true };
    }
  }
  return { hasShell: true, pure: false };
}

function hasTableSpan(tableNode) {
  const walk = (n) => {
    if (!n || n.type !== "ELEMENT") return false;
    if (n.tag === "td" || n.tag === "th") {
      const cs = Number(n.attrs?.colspan || 1);
      const rs = Number(n.attrs?.rowspan || 1);
      if ((Number.isFinite(cs) && cs > 1) || (Number.isFinite(rs) && rs > 1)) return true;
    }
    for (const c of n.children || []) {
      if (walk(c)) return true;
    }
    return false;
  };
  return walk(tableNode);
}

function collectTableRows(tableNode) {
  const rows = [];
  const walk = (n) => {
    for (const c of n.children || []) {
      if (c.type !== "ELEMENT") continue;
      if (c.tag === "tr") {
        const cells = (c.children || []).filter((x) => x.type === "ELEMENT" && (x.tag === "td" || x.tag === "th"));
        if (cells.length > 0) rows.push(cells);
      } else if (c.tag === "thead" || c.tag === "tbody" || c.tag === "tfoot") {
        walk(c);
      }
    }
  };
  walk(tableNode);
  return rows;
}

function formatCellText(rawRendered) {
  const cleaned = String(rawRendered ?? "")
    .replace(/\n{2,}/g, "\n")
    .trim();
  if (!cleaned) return "";
  return cleaned
    .split("\n")
    .map((l) => l.trim())
    .filter((l, idx, arr) => l !== "" || (idx > 0 && idx < arr.length - 1))
    .join("<br>")
    .replace(/(?<!\\)\|/g, "\\|");
}

const FLOW_NAV_GROUP_WORDS = ["行动", "思考", "全局"];
const FLOW_NAV_MODULE_WORDS = [
  "项目管理",
  "任务执行",
  "笔记管理",
  "信息港口",
  "复盘中心",
  "领域专精",
  "生活记录",
  "模板手册",
  "数据核心",
  "核心数据",
  "一级领域",
  "二级领域",
  "我的项目",
  "我的任务",
  "我的笔记",
  "返回主页",
  "收件箱",
  "瞭望塔",
  "主页",
  "首页",
  "剪藏",
  "数据库",
  "指南",
  "报告"
];
const FLOW_NAV_VOCAB_RE =
  /(?:项目管理|任务执行|笔记管理|信息港口|复盘中心|领域专精|生活记录|模板手册|数据核心|核心数据|一级领域|二级领域|我的项目|我的任务|我的笔记|返回主页|收件箱|瞭望塔|FLO\.W|主页|首页|任务|项目|笔记|剪藏|领域|生活|数据库|指南|报告|导航|总览|行动|思考|全局)/gi;

function expandInlineCodeSentinels(text, protectedStore) {
  let out = String(text ?? "");
  if (!protectedStore?.inlineCodes?.length) return out;
  return out.replace(new RegExp(`${PUA_OPEN}CODE_(\\d+)${PUA_CLOSE}`, "g"), (_, idx) => {
    return protectedStore.inlineCodes[Number(idx)] ?? "";
  });
}

/**
 * 精准判定一个区块（同步块 / 折叠块 / 引用块）是否为纯 FLO.W Notion 导航栏：
 * - 必须命中明确的 FLO.W 导航结构特征（多条 app.notion.com/p/ 或相对死链，或「行动/思考/全局」分组＋核心模块壳链接）；
 * - 剥离全部导航链接、分组词、模块词与分隔符后剩余正文必须几乎为空（≤ 4 字符），
 *   确保包含用户任意一句手写内容的引用块 100% 保留、零误删！
 */
function isFlowNavBarBlock(rawText, protectedStore = null) {
  const expanded = expandInlineCodeSentinels(rawText, protectedStore);
  const unquoted = expanded
    .split("\n")
    .map((line) => line.replace(/^\s*(?:>\s*)+/, ""))
    .join("\n")
    .trim();
  if (!unquoted) return false;

  const appNotionHits = (unquoted.match(/https?:\/\/app\.notion\.com\/p\//gi) || []).length;
  const relNotionHits = (unquoted.match(/(?<![A-Za-z0-9_.:/])\/[0-9a-f]{32}(?:[?#][^\s)>\]"']*)?/gi) || []).length;
  const navLinkHits = (
    unquoted.match(
      /\[[^\]]*\]\((?:https?:\/\/(?:www\.|app\.)?notion\.(?:so|com)\/[^)]*|\/[0-9a-f]{32}[^)]*|https?:\/\/21notion\.com\/docs[^)]*)\)/gi
    ) || []
  ).length;
  const groupHits = FLOW_NAV_GROUP_WORDS.filter((w) => unquoted.includes(w)).length;
  const moduleHits = FLOW_NAV_MODULE_WORDS.filter((w) => unquoted.includes(w)).length;

  const hasStrongAnchor =
    appNotionHits >= 2 ||
    (groupHits >= 2 && moduleHits >= 4) ||
    (navLinkHits >= 4 && moduleHits >= 4) ||
    (relNotionHits >= 4 && moduleHits >= 4);
  if (!hasStrongAnchor) return false;

  const stripped = unquoted
    .replace(/\[!(?:abstract|note|info|tip)\][+-]?/gi, " ")
    .replace(/\[[^\]]*\]\(https?:\/\/(?:www\.|app\.)?notion\.(?:so|com)\/[^)]*\)/gi, " ")
    .replace(/\[[^\]]*\]\(https?:\/\/21notion\.com\/docs[^)]*\)/gi, " ")
    .replace(/\[[^\]]*\]\(\/[0-9a-f]{32}[^)]*\)/gi, " ")
    .replace(/https?:\/\/(?:www\.|app\.)?notion\.(?:so|com)\/[^\s)>\]"']+/gi, " ")
    .replace(/https?:\/\/21notion\.com\/docs[^\s)>\]"']*/gi, " ")
    .replace(/(?<![A-Za-z0-9_.:/])\/[0-9a-f]{32}(?:[?#][^\s)>\]"']*)?/gi, " ")
    .replace(FLOW_NAV_VOCAB_RE, " ")
    .replace(/[|｜·•/\\\-—–*_>#`[\]()\s\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]+/gu, "")
    .trim();

  return stripped.length <= 4;
}

function stripFlowSyncedNavBlockquotes(text, stats, protectedStore = null) {
  const lines = String(text ?? "").split("\n");
  const out = [];
  let i = 0;

  while (i < lines.length) {
    if (/^\s*>/.test(lines[i])) {
      const start = i;
      while (i < lines.length && /^\s*>/.test(lines[i])) {
        i += 1;
      }
      const chunk = lines.slice(start, i).join("\n");
      if (isFlowNavBarBlock(chunk, protectedStore)) {
        stats.navBarsRemoved = (stats.navBarsRemoved || 0) + 1;
        continue;
      }
      out.push(...lines.slice(start, i));
      continue;
    }
    out.push(lines[i]);
    i += 1;
  }

  return out.join("\n");
}

function recordSpecialBlock(stats, blockType) {
  if (!stats || !blockType) return;
  if (!stats.specialBlocks || typeof stats.specialBlocks !== "object") {
    stats.specialBlocks = {};
  }
  const key = String(blockType)
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_")
    .slice(0, 40) || "unsupported";
  stats.specialBlocks[key] = (stats.specialBlocks[key] || 0) + 1;
}

function renderAst(root, renderCtx) {
  const { notionIdMap, knownDatabaseIds, mediaSlots, stats, protectedStore } = renderCtx;

  const allocMediaSlot = ({ tag, url, caption, rawMatch }) => {
    const slotIdx = mediaSlots.length;
    mediaSlots.push({ slotIdx, mediaIndex: slotIdx, tag, url, caption, rawMatch });
    return `${PUA_OPEN}MEDIA_${slotIdx}${PUA_CLOSE}`;
  };

  const renderChildren = (children, state) => {
    const parts = [];
    for (const child of children || []) {
      parts.push(renderNode(child, state));
    }
    return parts.join("");
  };

  const renderNode = (node, state) => {
    if (!node) return "";
    if (node.type === "TEXT") {
      let t = decodeSafeHtmlEntities(node.value);
      t = unescapeOverEscapedMarkdown(t, { inTableCell: state.inTableCell });
      return t;
    }

    const tag = node.tag;
    const attrs = node.attrs || {};

    switch (tag) {
      case "empty-block":
      case "table-of-contents":
      case "colgroup":
      case "col":
        return "";

      case "br":
        return state.inTableCell ? "<br>" : BR_SENTINEL;

      case "hr":
        return state.inTableCell ? " --- " : "\n\n---\n\n";

      case "p": {
        const inner = renderChildren(node.children, state).trim();
        if (!inner) return state.inTableCell ? "" : "\n\n";
        return state.inTableCell ? `${inner}\n` : `\n\n${inner}\n\n`;
      }

      case "h1":
      case "h2":
      case "h3":
      case "h4":
      case "h5":
      case "h6": {
        const level = Number(tag[1]);
        const inner = renderChildren(node.children, state).trim();
        if (!inner) return "";
        if (state.inTableCell) return `**${inner}**\n`;
        return `\n\n${"#".repeat(level)} ${inner}\n\n`;
      }

      case "b":
      case "strong": {
        const inner = renderChildren(node.children, state);
        return wrapEmphasis(inner, "**");
      }

      case "i":
      case "em": {
        const inner = renderChildren(node.children, state);
        return wrapEmphasis(inner, "*");
      }

      case "s":
      case "del": {
        const inner = renderChildren(node.children, state);
        return wrapEmphasis(inner, "~~");
      }

      case "code": {
        const inner = renderChildren(node.children, state);
        return wrapInlineCode(inner);
      }

      case "span":
      case "u":
      case "sub":
      case "sup":
      case "mark":
        return renderChildren(node.children, state);

      case "a": {
        const href = attrs.href || attrs.url || "";
        const label = renderChildren(node.children, state).trim();
        if (!href) return label;
        return `[${label || href}](${href})`;
      }

      case "columns":
      case "column":
      case "tabs": {
        if (tag === "columns") recordSpecialBlock(stats, "columns");
        const inner = renderChildren(node.children, state).trim();
        return inner ? `\n\n${inner}\n\n` : "";
      }

      case "synced-block":
      case "synced-block-reference": {
        const inner = renderChildren(node.children, state).trim();
        if (!inner) return "";
        // 清理 FLO.W Notion 顶部同步导航栏（支持纯链接行、折叠 toggle、分栏引用块等全部形态，含手写正文零误删）
        if (isFlowNavBarBlock(inner, protectedStore)) {
          stats.navBarsRemoved = (stats.navBarsRemoved || 0) + 1;
          return "";
        }
        recordSpecialBlock(stats, "synced_block");
        return `\n\n${inner}\n\n`;
      }

      case "tab": {
        const label = attrs.label || attrs.title || attrs.name || "";
        const inner = renderChildren(node.children, state).trim();
        if (label) {
          return inner ? `\n\n#### ${label}\n\n${inner}\n\n` : `\n\n#### ${label}\n\n`;
        }
        return inner ? `\n\n${inner}\n\n` : "";
      }

      case "quote":
      case "blockquote": {
        const inner = renderChildren(node.children, state).trim();
        if (!inner) return "";
        return `\n\n${prefixBlockquoteLines(inner, "> ")}\n\n`;
      }

      case "callout": {
        const inner = renderChildren(node.children, state).trim();
        if (!inner) return "";

        // 1) 自动清理纯模板分享/操作提示 Callout（含用户手写内容时完整保留）
        const bannerCheck = isPureTemplateShareCallout(inner);
        if (bannerCheck.matched) {
          if (bannerCheck.pure) {
            stats.templateCalloutsRemoved += 1;
            return "";
          }
          stats.templateCalloutsPreservedMixed += 1;
        }

        // 2) 三段式空壳清理第 2 段：含 <database> 哨兵的纯空壳 Callout 整块删除，混合手写 100% 保留
        const shellCheck = isPureEmptyDbShellCallout(inner);
        if (shellCheck.hasShell) {
          if (shellCheck.pure) {
            stats.emptyShellCalloutsRemoved += 1;
            return "";
          }
          stats.mixedShellCalloutsPreserved += 1;
        }

        const cleanedInner = inner.replaceAll(DB_SHELL_SENTINEL, "").replace(/\n{3,}/g, "\n\n").trim();
        if (!cleanedInner) return "";
        return `\n\n> [!note]\n${prefixBlockquoteLines(cleanedInner, "> ")}\n\n`;
      }

      case "details": {
        let summaryText = "";
        const bodyNodes = [];
        for (const c of node.children || []) {
          if (c.type === "ELEMENT" && c.tag === "summary" && !summaryText) {
            summaryText = renderChildren(c.children, state).replace(/\n+/g, " ").trim();
          } else {
            bodyNodes.push(c);
          }
        }
        const title = summaryText || "折叠内容";
        const rawBody = renderChildren(bodyNodes, state).trim();
        const bodyHadOnlyDbShell = rawBody.includes(DB_SHELL_SENTINEL) && !rawBody.replaceAll(DB_SHELL_SENTINEL, "").trim();
        const body = rawBody.replaceAll(DB_SHELL_SENTINEL, "").trim();
        if (!body && (bodyHadOnlyDbShell || !summaryText)) return "";
        if (!body) return `\n\n> [!abstract]- ${title}\n\n`;
        return `\n\n> [!abstract]- ${title}\n${prefixBlockquoteLines(body, "> ")}\n\n`;
      }

      case "summary":
        return renderChildren(node.children, state).trim();

      case "toggle": {
        const attrTitle = (attrs.title || attrs.summary || "").trim();
        const rawInner = renderChildren(node.children, state).trim();
        const innerHadOnlyDbShell =
          rawInner.includes(DB_SHELL_SENTINEL) && !rawInner.replaceAll(DB_SHELL_SENTINEL, "").trim();
        const inner = rawInner.replaceAll(DB_SHELL_SENTINEL, "").trim();
        if (!attrTitle && !inner) return "";
        if (innerHadOnlyDbShell && !inner) return "";
        if (isFlowNavBarBlock(attrTitle ? `${attrTitle}\n${inner}` : inner, protectedStore)) {
          stats.navBarsRemoved = (stats.navBarsRemoved || 0) + 1;
          return "";
        }

        if (attrTitle) {
          if (!inner) return `\n\n> [!abstract]- ${attrTitle}\n\n`;
          return `\n\n> [!abstract]- ${attrTitle}\n${prefixBlockquoteLines(inner, "> ")}\n\n`;
        }

        // 无 title 属性时抽取首行作为折叠标题，保留折叠结构（不再压平！）
        const lines = inner.split("\n");
        let firstIdx = lines.findIndex((l) => l.trim() !== "");
        if (firstIdx < 0) return "";
        const firstLineRaw = lines[firstIdx].trim();
        const titleClean = firstLineRaw.replace(/^#{1,6}\s+/, "").trim();
        const restBody = lines.slice(firstIdx + 1).join("\n").trim();
        if (!titleClean && !restBody) return "";
        if (!restBody) {
          return `\n\n> [!abstract]- ${titleClean || "折叠内容"}\n\n`;
        }
        return `\n\n> [!abstract]- ${titleClean || "折叠内容"}\n${prefixBlockquoteLines(restBody, "> ")}\n\n`;
      }

      case "ul":
      case "ol": {
        const depth = state.listDepth || 0;
        const nextState = { ...state, listDepth: depth + 1, listType: tag };
        const items = [];
        let num = 1;
        for (const c of node.children || []) {
          if (c.type === "ELEMENT" && c.tag === "li") {
            const bullet = tag === "ol" ? `${num}. ` : "- ";
            num += 1;
            const indent = state.inTableCell ? "" : "  ".repeat(depth);
            const liContent = renderChildren(c.children, nextState).trim();
            if (liContent) {
              const liLines = liContent.split("\n");
              const first = `${indent}${bullet}${liLines[0]}`;
              const rest = liLines.slice(1).map((l) => (l.startsWith("  ") || !l ? l : `${indent}  ${l}`));
              items.push([first, ...rest].join("\n"));
            }
          } else if (c.type === "ELEMENT" && (c.tag === "ul" || c.tag === "ol")) {
            const sub = renderNode(c, nextState).trim();
            if (sub) items.push(sub);
          }
        }
        if (items.length === 0) return "";
        return state.inTableCell ? items.join("\n") : `\n\n${items.join("\n")}\n\n`;
      }

      case "li": {
        const depth = Math.max(0, (state.listDepth || 1) - 1);
        const indent = state.inTableCell ? "" : "  ".repeat(depth);
        const content = renderChildren(node.children, state).trim();
        return content ? `${indent}- ${content}\n` : "";
      }

      case "todo": {
        const checked = String(attrs.checked || "").toLowerCase() === "true";
        const inner = renderChildren(node.children, state).trim();
        const mark = checked ? "[x]" : "[ ]";
        if (!inner) return "";
        const lines = inner.split("\n");
        const first = `- ${mark} ${lines[0]}`;
        const rest = lines.slice(1).map((l) => (l ? `  ${l}` : ""));
        return state.inTableCell ? `${first}` : `\n${[first, ...rest].join("\n")}\n`;
      }

      case "table": {
        if (hasTableSpan(node)) {
          recordSpecialBlock(stats, "merged_table");
          // 含 colspan / rowspan 时保留最小干净 HTML 表格，单元格内节点仍递归渲染
          const rows = collectTableRows(node);
          if (rows.length === 0) return "";
          const htmlRows = rows.map((cells) => {
            const tds = cells.map((cell) => {
              const cs = cell.attrs?.colspan ? ` colspan="${cell.attrs.colspan}"` : "";
              const rs = cell.attrs?.rowspan ? ` rowspan="${cell.attrs.rowspan}"` : "";
              const val = formatCellText(renderChildren(cell.children, { ...state, inTableCell: true }));
              return `<${cell.tag}${cs}${rs}>${val}</${cell.tag}>`;
            });
            return `<tr>${tds.join("")}</tr>`;
          });
          return `\n\n<table>\n${htmlRows.join("\n")}\n</table>\n\n`;
        }

        const rows = collectTableRows(node);
        if (rows.length === 0) return "";
        const renderedRows = rows.map((cells) =>
          cells.map((cell) => formatCellText(renderChildren(cell.children, { ...state, inTableCell: true })))
        );
        const colCount = Math.max(...renderedRows.map((r) => r.length), 1);
        const pad = (r) => {
          const arr = [...r];
          while (arr.length < colCount) arr.push("");
          return `| ${arr.join(" | ")} |`;
        };
        const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
        stats.tablesConverted += 1;
        return `\n\n${[pad(renderedRows[0]), sep, ...renderedRows.slice(1).map(pad)].join("\n")}\n\n`;
      }

      case "thead":
      case "tbody":
      case "tfoot":
      case "tr":
      case "td":
      case "th":
        return renderChildren(node.children, state);

      case "meeting-notes": {
        recordSpecialBlock(stats, "meeting_notes");
        const inner = renderChildren(node.children, state).trim();
        if (!inner) return "";
        const lines = inner.split("\n");
        const firstIdx = lines.findIndex((l) => l.trim() !== "");
        if (firstIdx >= 0 && !/^#{1,6}\s/.test(lines[firstIdx].trim())) {
          lines[firstIdx] = `### ${lines[firstIdx].trim()}`;
        }
        return `\n\n${lines.join("\n")}\n\n`;
      }

      case "meeting-notes-section-summary":
      case "meeting-notes-section-notes":
      case "meeting-notes-section-transcript": {
        const inner = renderChildren(node.children, state).trim();
        if (!inner) return "";
        const headingMap = {
          "meeting-notes-section-summary": "摘要",
          "meeting-notes-section-notes": "笔记",
          "meeting-notes-section-transcript": "转录"
        };
        const title = headingMap[tag];
        if (/^#{1,6}\s/.test(inner)) {
          return `\n\n${inner}\n\n`;
        }
        return `\n\n#### ${title}\n\n${inner}\n\n`;
      }

      case "database": {
        stats.dbShellsRemoved += 1;
        return `\n${DB_SHELL_SENTINEL}\n`;
      }

      case "page":
      case "mention":
      case "folder": {
        const url = attrs.url || attrs.href || "";
        const label = renderChildren(node.children, state).trim();
        const uid = extractNotionIdFromUrl(url);
        if (uid && notionIdMap?.[uid]?.title) {
          stats.notionLinksRewritten += 1;
          return `[[${notionIdMap[uid].title}]]`;
        }
        if (uid && knownDatabaseIds?.has(uid)) {
          stats.dbLinksCleaned += 1;
          return label || "";
        }
        if (url && /[?&]v=[0-9a-f]{32}/i.test(url)) {
          stats.dbLinksCleaned += 1;
          return label || "";
        }
        if (label && url && isNotionHostUrl(url)) {
          stats.externalNotionLinksKept += 1;
          return `[${label}](${url})`;
        }
        if (label) return label;
        if (url) {
          stats.externalNotionLinksKept += 1;
          return `[Notion 链接](${url})`;
        }
        return "";
      }

      case "date": {
        const start = attrs.start || "";
        const end = attrs.end || "";
        if (start && end) return `${start} ~ ${end}`;
        return start || "";
      }

      case "bookmark":
      case "link-preview":
      case "embed":
      case "iframe": {
        const url = attrs.source || attrs.url || attrs.src || "";
        const label = renderChildren(node.children, state).trim();
        if (!url) return label;
        return `[${label || url}](${url})`;
      }

      case "unknown": {
        const alt = (attrs.alt || "").trim().toLowerCase();
        // button 在 Obsidian 中无对应块，直接清零不留脏注释
        if (alt === "button") {
          stats.unknownButtonsDropped += 1;
          return "";
        }
        const label = alt || "unsupported";
        recordSpecialBlock(stats, label);
        return `\n\n> （原 Notion 包含暂不支持的特殊块：${label}，可回原页面查看）\n<!-- Notion 暂不支持的块：${label} -->\n\n`;
      }

      case "image":
      case "file":
      case "pdf":
      case "video":
      case "audio": {
        const url = attrs.source || attrs.src || attrs.url || "";
        const innerCap = renderChildren(node.children, state).replace(/\n+/g, " ").trim();
        const caption = innerCap || attrs.caption || attrs.alt || attrs.name || "";
        if (url && /^https?:\/\//i.test(url)) {
          return allocMediaSlot({ tag, url, caption, rawMatch: node.raw || "" });
        }
        return caption || "";
      }

      default:
        return renderChildren(node.children, state);
    }
  };

  return renderChildren(root.children, { inTableCell: false, listDepth: 0 });
}

// ============================================================================
// Post-AST: 第 3 段空壳标题清理 + 残余 Notion 链接精准分流 + Markdown 媒体槽提取
// ============================================================================

function resolveBrSentinels(text) {
  if (!text.includes(BR_SENTINEL)) return text;
  return text
    .split("\n")
    .map((line) => {
      if (!line.includes(BR_SENTINEL)) return line;
      // GFM 管道表行内保留 <br>，表外还原为换行
      return /^\s*\|/.test(line) ? line.replaceAll(BR_SENTINEL, "<br>") : line.replaceAll(BR_SENTINEL, "\n");
    })
    .join("\n");
}

function cleanEmptyDbShellHeadings(text, stats) {
  if (!text.includes(DB_SHELL_SENTINEL)) return text;
  const lines = text.split("\n");
  const removeIndices = new Set();

  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i];
    const hMatch = /^(#{1,4})\s+(.+)$/.exec(line);
    if (!hMatch) continue;
    const level = hMatch[1].length;

    // 扫描到下一个同级或更高级标题（或文末）
    let j = i + 1;
    let hasShell = false;
    let hasRealContent = false;
    while (j < lines.length) {
      const nextH = /^(#{1,4})\s+/.exec(lines[j]);
      if (nextH && nextH[1].length <= level) break;
      const t = lines[j].trim();
      if (t.includes(DB_SHELL_SENTINEL)) {
        hasShell = true;
        const rest = t.replaceAll(DB_SHELL_SENTINEL, "").trim();
        if (rest && !/^[-*_]{3,}$/.test(rest)) hasRealContent = true;
      } else if (t && !/^[-*_]{3,}$/.test(t)) {
        hasRealContent = true;
      }
      j += 1;
    }

    if (hasShell) {
      if (!hasRealContent) {
        stats.emptyShellHeadingsRemoved += 1;
        for (let k = i; k < j; k += 1) removeIndices.add(k);
      } else {
        stats.mixedShellHeadingsPreserved += 1;
      }
    }
  }

  const kept = [];
  for (let i = 0; i < lines.length; i += 1) {
    if (removeIndices.has(i)) continue;
    const cleanedLine = lines[i].replaceAll(DB_SHELL_SENTINEL, "");
    if (lines[i].includes(DB_SHELL_SENTINEL) && cleanedLine.trim() === "") continue;
    kept.push(cleanedLine);
  }
  return kept.join("\n");
}

function rewriteResidualNotionLinks(text, { notionIdMap, knownDatabaseIds, stats }) {
  let out = String(text ?? "");

  // 1) Markdown 链接 [label](url) 或 [label](<url>)（排除图片 ![...](...)，同时覆盖相对路径 /<32hex>、/<slug>-<32hex> 与 label 含 notion URL 的情况）
  out = out.replace(/(?<!!)\[([^\]]*)\]\((?:<([^>]+)>|([^)\s]+))\)/g, (full, label, angleUrl, plainUrl) => {
    const url = (angleUrl || plainUrl || "").trim();
    const isRelNotionPath =
      /^\/(?:[^\s/?#]*-)?(?:[0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})(?:[?#].*)?$/i.test(
        url
      );
    const isNotionUrl = isNotionHostUrl(url) || isRelNotionPath || isNotionHostUrl(label.trim());
    if (!isNotionUrl) return full;
    const uid = extractNotionIdFromUrl(url) || extractNotionIdFromUrl(label);
    // A 类：已迁页面 → 100% 查表重写为 [[目标标题]]
    if (uid && notionIdMap?.[uid]?.title) {
      stats.notionLinksRewritten += 1;
      return `[[${notionIdMap[uid].title}]]`;
    }
    // B 类：数据库视图空壳 / 相对路径死链（/<32hex>?pvs=25 等）→ 清理
    const isViewParam = /[?&]v=[0-9a-f]{32}/i.test(url);
    const isKnownDb = Boolean(uid && knownDatabaseIds?.has(uid));
    const isAppNotionDb = /^https?:\/\/app\.notion\.com\/p\//i.test(url) && !uid;
    if (isKnownDb || isViewParam || isAppNotionDb || isRelNotionPath) {
      stats.dbLinksCleaned += 1;
      const cleanLabel = label.trim();
      if (
        !cleanLabel ||
        isNotionHostUrl(cleanLabel) ||
        /^\/(?:[^\s/?#]*-)?[0-9a-f]{32}(?:[?#].*)?$/i.test(cleanLabel)
      ) {
        return "";
      }
      return cleanLabel;
    }
    // C 类：未迁页面 / 外部公开站 → 规范保留可读外链
    stats.externalNotionLinksKept += 1;
    return full;
  });

  // 1.5) 裸相对死链 /<32hex>?pvs=\d+（覆盖普通行、列表行、引用块、括号内等所有上下文，绝不误伤完整 https:// URL）
  out = out.replace(
    /(?<![A-Za-z0-9_.:/])\/(?:[^\s/?#()[\]>"'，。；！？、（）]*-)?[0-9a-f]{32}(?:[?#][^\s)>\]"'，。；！？、）]*)?/gi,
    (rel) => {
      const uid = extractNotionIdFromUrl(rel);
      if (uid && notionIdMap?.[uid]?.title) {
        stats.notionLinksRewritten += 1;
        return `[[${notionIdMap[uid].title}]]`;
      }
      stats.dbLinksCleaned += 1;
      return "";
    }
  );

  // 2) 裸 Notion URL（避免误匹配 Markdown 链接里的 (...url...) 与占位注释）
  out = out.replace(
    /(?<![("=\[])https?:\/\/(?:www\.|app\.)?(?:notion\.so|notion\.com|[a-z0-9-]+\.notion\.site)[^\s)>\]"'，。；！？、]*/gi,
    (url) => {
      const uid = extractNotionIdFromUrl(url);
      if (uid && notionIdMap?.[uid]?.title) {
        stats.notionLinksRewritten += 1;
        return `[[${notionIdMap[uid].title}]]`;
      }
      const isViewParam = /[?&]v=[0-9a-f]{32}/i.test(url);
      const isKnownDb = Boolean(uid && knownDatabaseIds?.has(uid));
      const isAppNotionShell = /^https?:\/\/app\.notion\.com\/p\//i.test(url);
      if (isKnownDb || isViewParam || isAppNotionShell) {
        stats.dbLinksCleaned += 1;
        return "";
      }
      stats.externalNotionLinksKept += 1;
      return url;
    }
  );

  // 3) 清理开头残留的纯空折叠提示外壳与无正文导航分隔残留行
  out = out
    .replace(/(?:^|\n)> \[!abstract\]-\s*(?:折叠内容)?\s*(?=\n\n|$)/g, "\n")
    .replace(/^(?:\s*[|·•—–]+\s*){2,}$/gm, "");

  return out;
}

function extractMarkdownMediaSlots(text, mediaSlots) {
  let out = String(text ?? "");

  // 1) 标准 Markdown 图片 ![alt](https://...)
  out = out.replace(/!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g, (full, alt, url) => {
    const slotIdx = mediaSlots.length;
    mediaSlots.push({
      slotIdx,
      mediaIndex: slotIdx,
      tag: "image",
      url,
      caption: String(alt || "").trim(),
      rawMatch: full
    });
    return `${PUA_OPEN}MEDIA_${slotIdx}${PUA_CLOSE}`;
  });

  // 2) 兜底防线：严禁残留任何 prod-files-secure.s3 / X-Amz-Signature 链接
  const strayS3Re =
    /\[([^\]]*)\]\((https?:\/\/[^)\s]*(?:prod-files-secure\.s3|X-Amz-Signature=)[^)\s]*)\)|https?:\/\/[^\s)>\]]*(?:prod-files-secure\.s3|X-Amz-Signature=)[^\s)>\]]*/gi;
  out = out.replace(strayS3Re, (full, label, linkUrl) => {
    const url = linkUrl || full;
    const slotIdx = mediaSlots.length;
    mediaSlots.push({
      slotIdx,
      mediaIndex: slotIdx,
      tag: "file",
      url,
      caption: String(label || "").trim(),
      rawMatch: full,
      isStrayS3: true
    });
    return `${PUA_OPEN}MEDIA_${slotIdx}${PUA_CLOSE}`;
  });

  return out;
}

function applyResolvedMediaSlots(text, resolvedBySlot) {
  const re = new RegExp(`${PUA_OPEN}MEDIA_(\\d+)${PUA_CLOSE}`, "g");
  return String(text ?? "")
    .split("\n")
    .map((line) => {
      if (!re.test(line)) return line;
      re.lastIndex = 0;
      const quoteLead = /^((?:>\s*)+)/.exec(line)?.[1] || "";
      return line.replace(re, (_, idxStr) => {
        const replacement = resolvedBySlot.get(Number(idxStr)) ?? "";
        if (!quoteLead || !replacement.includes("\n")) return replacement;
        const subLines = replacement.split("\n");
        return [subLines[0], ...subLines.slice(1).map((sl) => `${quoteLead}${sl}`)].join("\n");
      });
    })
    .join("\n");
}

// ============================================================================
// 对外主入口：异步支持并发资产定位，同步模式可用于纯 AST 单元测试
// ============================================================================

export function buildKnownDatabaseIdSet(state) {
  const set = new Set();
  const disc = state?.discovery;
  if (!disc) return set;
  const addRec = (r) => {
    if (!r) return;
    if (r.id) set.add(formatUuid32(r.id));
    if (r.databaseId) set.add(formatUuid32(r.databaseId));
  };
  for (const list of Object.values(disc.migratableMap || {})) {
    for (const r of list || []) addRec(r);
  }
  for (const r of disc.skipped || []) addRec(r);
  for (const r of disc.unknown || []) addRec(r);
  return set;
}

export function renderNotionMarkdownSync(rawMd, { notionIdMap = {}, knownDatabaseIds = new Set(), mediaResolver = null } = {}) {
  const stats = {
    tablesConverted: 0,
    navBarsRemoved: 0,
    dbShellsRemoved: 0,
    emptyShellCalloutsRemoved: 0,
    mixedShellCalloutsPreserved: 0,
    emptyShellHeadingsRemoved: 0,
    mixedShellHeadingsPreserved: 0,
    templateCalloutsRemoved: 0,
    templateCalloutsPreservedMixed: 0,
    notionLinksRewritten: 0,
    dbLinksCleaned: 0,
    externalNotionLinksKept: 0,
    unknownButtonsDropped: 0,
    specialBlocks: {}
  };

  if (!rawMd || !String(rawMd).trim()) {
    return { markdown: "", mediaSlots: [], stats };
  }

  // Stage 0: 保护区哨兵隔离
  const protectedData = protectRegions(rawMd);

  // Stage 1: 白名单状态机词法器
  const tokens = tokenizeNotionMarkup(protectedData.text);

  // Stage 2: 标签栈 DOM 树
  const ast = buildAstFromTokens(tokens);

  // Stage 3: 递归渲染
  const mediaSlots = [];
  let rendered = renderAst(ast, {
    notionIdMap,
    knownDatabaseIds,
    mediaSlots,
    stats,
    protectedStore: protectedData.store
  });
  rendered = resolveBrSentinels(rendered);

  // 剥离被 > 引用块包裹的 FLO.W Notion 同步导航栏（含手写内容零误删）
  rendered = stripFlowSyncedNavBlockquotes(rendered, stats, protectedData.store);

  // 第 3 段空壳标题清理
  rendered = cleanEmptyDbShellHeadings(rendered, stats);

  // 残余 Markdown / 裸 Notion 链接精准分流
  rendered = rewriteResidualNotionLinks(rendered, { notionIdMap, knownDatabaseIds, stats });

  // 提取标准 Markdown 图片与残留 S3 链接进入整页级 mediaSlots（单调递增 mediaIndex，彻底杜绝跨代码块碰撞）
  rendered = extractMarkdownMediaSlots(rendered, mediaSlots);

  if (mediaResolver) {
    const resolvedBySlot = new Map();
    for (const slot of mediaSlots) {
      resolvedBySlot.set(slot.slotIdx, mediaResolver(slot));
    }
    rendered = applyResolvedMediaSlots(rendered, resolvedBySlot);
  }

  // Stage 4: 保护区哨兵还原
  const restored = restoreRegions(rendered, protectedData);
  const finalMd = restored.replace(/\n{3,}/g, "\n\n").trim();

  return { markdown: finalMd, mediaSlots, stats };
}

export async function renderNotionMarkdownAsync(
  rawMd,
  { notionIdMap = {}, knownDatabaseIds = new Set(), resolveMediaSlotsFn = null } = {}
) {
  const stats = {
    tablesConverted: 0,
    navBarsRemoved: 0,
    dbShellsRemoved: 0,
    emptyShellCalloutsRemoved: 0,
    mixedShellCalloutsPreserved: 0,
    emptyShellHeadingsRemoved: 0,
    mixedShellHeadingsPreserved: 0,
    templateCalloutsRemoved: 0,
    templateCalloutsPreservedMixed: 0,
    notionLinksRewritten: 0,
    dbLinksCleaned: 0,
    externalNotionLinksKept: 0,
    unknownButtonsDropped: 0,
    specialBlocks: {}
  };

  if (!rawMd || !String(rawMd).trim()) {
    return { markdown: "", mediaSlots: [], stats };
  }

  const protectedData = protectRegions(rawMd);
  const tokens = tokenizeNotionMarkup(protectedData.text);
  const ast = buildAstFromTokens(tokens);

  const mediaSlots = [];
  let rendered = renderAst(ast, {
    notionIdMap,
    knownDatabaseIds,
    mediaSlots,
    stats,
    protectedStore: protectedData.store
  });
  rendered = resolveBrSentinels(rendered);
  rendered = stripFlowSyncedNavBlockquotes(rendered, stats, protectedData.store);
  rendered = cleanEmptyDbShellHeadings(rendered, stats);
  rendered = rewriteResidualNotionLinks(rendered, { notionIdMap, knownDatabaseIds, stats });
  rendered = extractMarkdownMediaSlots(rendered, mediaSlots);

  if (mediaSlots.length > 0 && typeof resolveMediaSlotsFn === "function") {
    const resolvedBySlot = await resolveMediaSlotsFn(mediaSlots);
    rendered = applyResolvedMediaSlots(rendered, resolvedBySlot);
  } else if (mediaSlots.length > 0) {
    const resolvedBySlot = new Map();
    for (const slot of mediaSlots) {
      resolvedBySlot.set(slot.slotIdx, slot.rawMatch || "");
    }
    rendered = applyResolvedMediaSlots(rendered, resolvedBySlot);
  }

  const restored = restoreRegions(rendered, protectedData);
  const finalMd = restored.replace(/\n{3,}/g, "\n\n").trim();
  return { markdown: finalMd, mediaSlots, stats };
}
