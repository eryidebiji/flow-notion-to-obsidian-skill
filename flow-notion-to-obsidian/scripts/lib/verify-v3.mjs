/**
 * scripts/lib/verify-v3.mjs
 * 三态完整性校验引擎（门禁 A/B/C + 机读 Verdict 契约 + 预渲染零英文纯中文汇报块）
 *
 * 三态退出码：
 *   0  PASS_CLEAN          （红=0，黄=0，ALLOW_CLAIM_100_PERCENT=true，ALLOW_AUTO_OPEN_OBSIDIAN=true）
 *   2  PASS_WITH_WARNINGS  （红=0，黄>0，ALLOW_CLAIM_100_PERCENT=false，ALLOW_AUTO_OPEN_OBSIDIAN=true）
 *   1  FAIL                （红>0，ALLOW_CLAIM_100_PERCENT=false，ALLOW_AUTO_OPEN_OBSIDIAN=false）
 */

import fs from "node:fs";
import path from "node:path";
import { buildKnownDatabaseIdSet, extractNotionIdFromUrl, protectRegions } from "./ast-renderer.mjs";
import { getUrlHostname, inspectAssetBuffer } from "./asset-pipeline.mjs";

function renameSyncSafe(src, dest) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES") && attempt < 2) {
        const until = Date.now() + 50 * (attempt + 1);
        while (Date.now() < until) {
          // short sync backoff for Windows AV/Defender file locks
        }
        continue;
      }
      throw err;
    }
  }
}

const BUILTIN_ATTACHMENTS = new Set(["飞书交流群二维码.png"]);

// 仅黑名单 Notion 协议脏标签（绝不误伤用户手写提示词 XML 如 <response>/<instructions>/<probability>/<mcfile>）
const DIRTY_NOTION_TAG_RE =
  /<\/?(?:tr|td|th|colgroup|col|p|toggle|callout|database|columns|column|synced-block|synced-block-reference|meeting-notes(?:-[a-z-]+)?|todo|mention|page|ul|ol|li|h[1-6]|table-of-contents|empty-block|unknown|bookmark|link-preview|embed|iframe|tab|tabs|image|file|pdf|video|audio)(?=[\s/>])[^>]*>/gi;

const TABLE_OPEN_RE = /<table(?:\s[^>]*)?>/gi;
const TABLE_CLOSE_RE = /<\/table>/gi;

const NOTION_URL_RE = /https?:\/\/(?:www\.|app\.)?(?:notion\.so|notion\.com|[a-z0-9-]+\.notion\.site)[^\s)>\]"'，。；！？、]*/gi;

const OVER_ESCAPE_NON_TABLE_RE = /\\(\[|\]|\||\*|_|\.|~)/g;
const OVER_ESCAPE_TABLE_RE = /\\(\[|\]|\*|_|\.|~)/g;

/**
 * 纯静态规则码归类器：将 verify-v3 的红黄灯原文（兼容历史未含 ruleCounts 的旧版 verify-report.json）
 * 严格折叠为纯机器规则码，绝不透传原文中的任何路径、文件名或对象标题。
 */
export function classifyVerifyRuleCode(line, severity = "red") {
  const s = String(line ?? "").trim();
  if (!s) return severity === "yellow" ? "GATE_OTHER_WARNING" : "GATE_OTHER_BLOCKER";

  // 门禁 C
  if (/门禁\s*C\s*失败.*(?:缺少|无法解析)\s*FLOW\s*自动路由规则/i.test(s)) {
    return "GATE_C_AUTOROUTE_MISSING";
  }
  if (/门禁\s*C（自动路由漂移）/.test(s)) {
    return "GATE_C_AUTOROUTE_DRIFT";
  }

  // 门禁 B
  if (/门禁\s*B（附件缺失）/.test(s)) {
    return "GATE_B_ASSET_MISSING";
  }
  if (/门禁\s*B（附件(?:损坏\/假图|魔数错位)）/.test(s)) {
    return "GATE_B_ASSET_CORRUPT";
  }
  if (/门禁\s*B（附件嵌入语法错误）/.test(s)) {
    return "GATE_B_ASSET_EMBED_SYNTAX";
  }
  if (/门禁\s*B（S3\s*链接泄露）/.test(s)) {
    return "GATE_B_S3_LEAK";
  }
  if (/门禁\s*B（正文脏标签）/.test(s)) {
    if (/<\/?(?:table|tr|td|th|colgroup|col)\b/i.test(s)) {
      return "GATE_B_BROKEN_TABLE";
    }
    return "GATE_B_DIRTY_TAG";
  }
  if (/表格格式异常|门禁\s*B（表格/.test(s)) {
    return "GATE_B_BROKEN_TABLE";
  }
  if (/门禁\s*B（过度转义）/.test(s)) {
    return "GATE_B_OVER_ESCAPE";
  }
  if (/门禁\s*B（(?:数据库空壳链残留|已迁残链未重写)）/.test(s)) {
    return "GATE_B_DB_SHELL_LINK";
  }
  if (/未被正文引用的多余文件/.test(s)) {
    return "GATE_B_ORPHAN_ATTACHMENT";
  }
  if (/外站图床图片因原站失效或防盗链限制|无需重试/.test(s)) {
    return "GATE_B_PENDING_ASSET_PERMANENT";
  }
  if (/偶发网络超时暂未下载|可稍后运行补图命令|暂未下载/.test(s)) {
    return "GATE_B_PENDING_ASSET_RETRYABLE";
  }

  // 门禁 A
  if (/门禁\s*A（记录缺失）/.test(s)) {
    return "GATE_A_RECORD_MISSING";
  }
  if (/门禁\s*A（源-目标记录数漏迁）/.test(s)) {
    return "GATE_A_SOURCE_UNACCOUNTED";
  }
  if (/门禁\s*A（OB\s*原生字段遗漏）/.test(s)) {
    return "GATE_A_NATIVE_FIELD_GAP";
  }
  if (/门禁\s*A（正文留存率过低）/.test(s)) {
    return "GATE_A_RETENTION_LOW";
  }
  if (/门禁\s*A（正文留存提醒）/.test(s)) {
    return "GATE_A_RETENTION_REVIEW";
  }
  if (/超长页面触发原平台截断|truncated:\s*true/i.test(s)) {
    return "GATE_A_TRUNCATED_PAGE";
  }
  if (/无权访问或已删除的引用子块|object_not_found|restricted_resource/i.test(s)) {
    return "GATE_A_INACCESSIBLE_BLOCK";
  }
  if (/跨目录同名歧义/.test(s)) {
    return "GATE_A_DUPLICATE_BASENAME";
  }
  if (/违反关联领域直接双写要求/.test(s)) {
    return "GATE_A_AREA_DIRECT_LINK_MISSING";
  }
  if (/在原\s*Notion\s*本身未选归属领域|本身未选归属领域/.test(s)) {
    return "GATE_A_NO_SOURCE_AREA";
  }
  if (/缺少「笔记类型」/.test(s)) {
    return "GATE_A_NOTE_UNCATEGORIZED";
  }
  if (/门禁\s*A（正向关联命中率不达标）/.test(s)) {
    return "GATE_A_FORWARD_REL_MISSED";
  }

  // 门禁 A Schema 契约类
  if (
    /缺少有效\s*YAML\s*frontmatter|YAML\s*双链未用双引号包裹|包含禁止的非标字段|缺少合法的\s*ISO|FLO\.W\s*必须是\s*YAML\s*列表|计划开始.*晚于.*计划结束|Area\s*的\s*Status|Area\s*本体|缺少领域成员视图页|内嵌\s*Base\s*缺少必需|Status\s*必须为单元素列表|专题\s*Project\s*缺少|周期笔记必须位于|周期起始日期.*未对齐|Info\s*严禁写入分字段|封面字段必须为纯相对路径|评分必须为\s*1–5\s*整数|「作者」覆盖率为\s*0%/i.test(
      s
    )
  ) {
    return "GATE_A_SCHEMA_CONTRACT";
  }

  // 门禁 C 基础库结构类（checkVaultStructure 错误/告警）
  if (
    /\.obsidian|目标路径|目标目录|压缩包|\.base|FLO\.W\s*Core|不是有效的|缺少必需|缺少目录|缺少文件|flow-core/i.test(
      s
    )
  ) {
    return "GATE_C_VAULT_STRUCTURE";
  }

  return severity === "yellow" ? "GATE_OTHER_WARNING" : "GATE_OTHER_BLOCKER";
}

/**
 * 聚合红黄灯规则码计数（严格零原文、零路径、零标题）。
 * 对单行汇总型告警（如无源领域上级、未分类笔记、待补图片等）优先采用 metrics 中真实对象计数。
 */
export function aggregateVerifyRuleCounts(redBlockers = [], yellowWarnings = [], metrics = null) {
  const red = {};
  const yellow = {};

  for (const line of Array.isArray(redBlockers) ? redBlockers : []) {
    const code = classifyVerifyRuleCode(line, "red");
    red[code] = (red[code] || 0) + 1;
  }

  if (metrics && Number(metrics.brokenTableDocs) > 0 && !red.GATE_B_BROKEN_TABLE) {
    red.GATE_B_BROKEN_TABLE = Number(metrics.brokenTableDocs);
  }

  const yellowMetricOverrides = {
    GATE_A_NO_SOURCE_AREA: Number(metrics?.i19NoSourceAreaCount) || 0,
    GATE_A_NOTE_UNCATEGORIZED: Number(metrics?.noteUncategorized) || 0,
    GATE_B_PENDING_ASSET_PERMANENT: Number(metrics?.pendingTrippedOrPermanentCount) || 0,
    GATE_B_PENDING_ASSET_RETRYABLE: Number(metrics?.pendingRetryableCount) || 0,
    GATE_A_TRUNCATED_PAGE: Number(metrics?.truncatedPagesCount) || 0,
    GATE_A_INACCESSIBLE_BLOCK: Number(metrics?.inaccessibleBlockPagesCount) || 0,
    GATE_B_ORPHAN_ATTACHMENT: Number(metrics?.orphanAttachmentsCount) || 0
  };

  for (const line of Array.isArray(yellowWarnings) ? yellowWarnings : []) {
    const code = classifyVerifyRuleCode(line, "yellow");
    if (yellowMetricOverrides[code] > 0) {
      yellow[code] = yellowMetricOverrides[code];
    } else {
      yellow[code] = (yellow[code] || 0) + 1;
    }
  }

  return { red, yellow };
}

function extractWikilinkTargets(val) {
  const items = Array.isArray(val) ? val : val ? [val] : [];
  const targets = [];
  for (const item of items) {
    const m = /\[\[([^\]|#]+)/.exec(String(item ?? ""));
    if (m) targets.push(m[1].trim());
  }
  return targets;
}

function stripForPlainTextRetention(rawText, { isSource = false } = {}) {
  let s = String(rawText ?? "");
  if (isSource) {
    // 剔除源文档中合法清理的 <database> 空壳（含空壳 Callout 与纯空壳标题）与模板分享提示块，避免合理清理被误判为内容丢失
    s = s.replace(/<callout[^>]*>\s*(?:#{1,6}[^\n]*\n+)?(?:[\s-]*\n)?<database[^>]*>[\s\S]*?<\/database>(?:\s*<p\s*\/?>)*\s*<\/callout>/gi, " ");
    s = s.replace(/^#{1,4}[^\n]*\n+(?:---\n+)?<database[^>]*>[\s\S]*?<\/database>/gim, " ");
    s = s.replace(/<database[^>]*>[\s\S]*?<\/database>|<database[^>]*\/>/gi, " ");
    s = s.replace(/<synced-block(?:-reference)?[^>]*>[\s\S]*?(?:项目管理|任务执行|数据核心)[\s\S]*?<\/synced-block(?:-reference)?>/gi, " ");
    s = s.replace(/<callout[^>]*>[\s\S]*?本页是我个人真实的笔记案例[\s\S]*?<\/callout>/gi, " ");
    s = s.replace(/<unknown[^>]*alt="button"[^>]*\/>/gi, " ");
    s = s.replace(/<table-of-contents[^>]*\/>/gi, " ");
    s = s.replace(/<empty-block[^>]*\/>/gi, " ");
    s = s.replace(/<colgroup>[\s\S]*?<\/colgroup>/gi, " ");
    s = s.replace(/<[^>]+>/g, " ");
  } else {
    // 剔除落盘中自动生成的内嵌 Base / 注释占位 / 标题结构符号
    s = s.replace(/```base[\s\S]*?```/g, " ");
    s = s.replace(/<!--[\s\S]*?-->/g, " ");
    s = s.replace(/!\[\[[^\]]+\]\]/g, " ");
  }
  // 去掉 URL、Markdown 符号与空白，仅比较核心自然语言字符留存
  s = s.replace(/https?:\/\/[^\s)>\]"']+/g, " ");
  s = s.replace(/!\[[^\]]*\]\([^)]*\)/g, " ");
  s = s.replace(/\[([^\]]+)\]\([^)]*\)/g, "$1");
  s = s.replace(/\[\[([^\]|]+)(?:\|([^\]]+))?\]\]/g, (_, a, b) => b || a);
  s = s.replace(/[`*_~>#|\-\[\](){}.,:;!?"'\\/=+，。；：！？、“”‘’（）【】《》·—…\s]+/g, "");
  return s.toLowerCase();
}

function computePlainTextRetention(sourceMd, targetBody) {
  const srcPlain = stripForPlainTextRetention(sourceMd, { isSource: true });
  if (srcPlain.length < 40) return null; // 极短/纯图片/纯空壳页不计入保留率分母
  const tgtPlain = stripForPlainTextRetention(targetBody, { isSource: false });
  if (tgtPlain.length === 0) return 0;

  // 基于字符 multiset 召回率（稳定、O(N)、免疫重排与格式转换）
  const tgtCounts = new Map();
  for (const ch of tgtPlain) {
    tgtCounts.set(ch, (tgtCounts.get(ch) || 0) + 1);
  }
  let matched = 0;
  for (const ch of srcPlain) {
    const c = tgtCounts.get(ch) || 0;
    if (c > 0) {
      matched += 1;
      tgtCounts.set(ch, c - 1);
    }
  }
  return matched / srcPlain.length;
}

function scanBodyQuality(bodyText, { notionIdMap, knownDatabaseIds }) {
  // 先用与渲染器完全一致的 Stage 0 保护区隔离（代码块、行内代码、数学块内零误报！）
  const protectedData = protectRegions(bodyText || "");
  const cleanText = protectedData.text;

  // 1) 脏标签黑名单检测（允许带 colspan/rowspan 的合法最小 HTML 表，其余一律红灯）
  const dirtyTags = [];
  const hasSpannedTable = /<table[\s\S]*?(?:colspan|rowspan)\s*=\s*["']?[2-9]/i.test(cleanText);
  if (!hasSpannedTable) {
    for (const m of cleanText.matchAll(TABLE_OPEN_RE)) dirtyTags.push(m[0]);
    for (const m of cleanText.matchAll(TABLE_CLOSE_RE)) dirtyTags.push(m[0]);
    for (const m of cleanText.matchAll(DIRTY_NOTION_TAG_RE)) dirtyTags.push(m[0]);
  } else {
    // 若含 colspan/rowspan 表，只剔除该表内的 table/tr/td/th 后再扫其余部分
    const withoutSpanned = cleanText.replace(/<table>[\s\S]*?<\/table>/gi, " ");
    for (const m of withoutSpanned.matchAll(DIRTY_NOTION_TAG_RE)) dirtyTags.push(m[0]);
  }

  // 2) 残余 Notion 链接分类（已迁红灯 / DB 视图空壳红灯 / 未迁页面及公开站外链黄灯）
  const migratedLinks = [];
  const dbShellLinks = [];
  const externalNotionLinks = [];
  for (const m of cleanText.matchAll(NOTION_URL_RE)) {
    const url = m[0];
    const uid = extractNotionIdFromUrl(url);
    const prevChar = m.index > 0 ? cleanText[m.index - 1] : "";
    const isBareAppNotionShell = /^https?:\/\/app\.notion\.com\/p\//i.test(url) && prevChar !== "(";
    if (uid && notionIdMap?.[uid]?.title) {
      migratedLinks.push({ url, target: notionIdMap[uid].title });
    } else if ((uid && knownDatabaseIds?.has(uid)) || /[?&]v=[0-9a-f]{32}/i.test(url) || isBareAppNotionShell) {
      dbShellLinks.push(url);
    } else {
      externalNotionLinks.push(url);
    }
  }

  // 3) 过度反斜杠转义簇检测（排除表格行内的 \|）
  let overEscapeCount = 0;
  for (const line of cleanText.split("\n")) {
    const isTableRow = /^\s*\|/.test(line);
    const re = isTableRow ? OVER_ESCAPE_TABLE_RE : OVER_ESCAPE_NON_TABLE_RE;
    const hits = line.match(re);
    if (hits) overEscapeCount += hits.length;
  }

  return {
    dirtyTags,
    hasBrokenTable:
      !hasSpannedTable &&
      dirtyTags.some((t) => /^<\/?(?:table|tr|td|th|colgroup|col)\b/i.test(t)),
    migratedLinks,
    dbShellLinks,
    externalNotionLinks,
    overEscapeCount
  };
}

function checkAutoRoutingGateC(vaultPath, parsedDocs, redBlockers, { shouldCheckDoc = null } = {}) {
  const rulesPath = path.join(vaultPath, "工具/插件/FLO.W Core/配置/FLOW 自动路由规则.json");
  if (!fs.existsSync(rulesPath)) {
    redBlockers.push("门禁 C 失败：缺少 FLOW 自动路由规则.json，无法执行自动路由干跑校验");
    return { checked: 0, drifts: 0 };
  }

  let rulesObj;
  try {
    rulesObj = JSON.parse(fs.readFileSync(rulesPath, "utf8"));
  } catch (err) {
    redBlockers.push(`门禁 C 失败：无法解析 FLOW 自动路由规则.json（${err.message}）`);
    return { checked: 0, drifts: 0 };
  }

  const enabledGroups = (rulesObj.routingGroups || []).filter((g) => g && g.enabled !== false);
  const groupByFlow = new Map(enabledGroups.map((g) => [g.flowValue, g]));
  let checked = 0;
  let drifts = 0;

  for (const doc of parsedDocs) {
    if (doc.isAreaMemberPage || !doc.parsed.data) continue;
    if (shouldCheckDoc && !shouldCheckDoc(doc)) continue;
    const fm = doc.parsed.data;
    const flowArr = fm["FLO.W"];
    if (!Array.isArray(flowArr) || flowArr.length === 0) continue;
    const flowType = flowArr[0];
    const group = groupByFlow.get(flowType);
    if (!group) continue;

    checked += 1;
    const propName = group.propertyName;
    const propVal = fm[propName];

    // 校验属性格式（list 必须为 YAML 数组，否则插件打开即改写）
    if (group.propertyFormat === "list" && propVal !== undefined && propVal !== "" && !Array.isArray(propVal)) {
      drifts += 1;
      redBlockers.push(`门禁 C（自动路由漂移）${doc.relPath}：字段「${propName}」非列表格式，打开后会触发插件自动改写`);
      continue;
    }

    const activeVal = Array.isArray(propVal) ? propVal[0] : propVal || group.defaultValueOnClear || null;
    const expectedFolder = (activeVal && group.routes?.[activeVal]) || group.defaultFolder;
    if (expectedFolder && doc.folder !== expectedFolder) {
      drifts += 1;
      redBlockers.push(
        `门禁 C（自动路由漂移）${doc.relPath}：当前位于「${doc.folder}」，规则「${group.name}」会将其搬移至「${expectedFolder}」`
      );
    }
  }

  return { checked, drifts };
}

function readCachedEnvelopeSafe(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    const parsed = JSON.parse(fs.readFileSync(filePath, "utf8"));
    if (parsed && typeof parsed === "object" && "data" in parsed) {
      return { data: parsed.data, meta: parsed.meta || null };
    }
    return { data: parsed, meta: null };
  } catch {
    return null;
  }
}

const AUXILIARY_SOURCE_DBS = new Set(["来源索引", "书单分类", "摘录管理"]);

function getPlainRichTextFromProp(prop) {
  if (!prop) return "";
  const arr = prop.rich_text || prop.title || [];
  if (!Array.isArray(arr)) return "";
  return arr.map((s) => s?.plain_text ?? s?.text?.content ?? "").join("").trim();
}

/**
 * 预渲染 100% 纯中文大白话汇报块（强制零英文字母、零技术黑话、禁止越权宣称 100% 通过）
 */
export function renderPureChineseUserMessage(result) {
  const m = result.metrics;
  const red = result.errors.length;
  const lines = [];
  const formatChineseNames = (names = [], cap = 5) => {
    const pureCn = names.filter((n) => n && !/[A-Za-z]/.test(n));
    if (pureCn.length === 0) return "";
    const shown = pureCn.slice(0, cap).map((n) => `《${n}》`).join("、");
    const more = names.length > pureCn.length || pureCn.length > cap ? "等" : "";
    return `（${shown}${more}）`;
  };

  if (result.verdict === "PASS_CLEAN") {
    lines.push(`全部体检已顺利通过，没有发现任何阻断问题或提醒项。`);
    lines.push(`本次共核对 ${m.checkedObjects} 篇搬入内容、${m.basesPresent} 份总览视图、${m.areaCount} 个一级领域，所有目录位置、属性关联、正文排版与附件文件全部整齐完好。`);
    if (m.externalNotionLinksCount > 0) {
      lines.push(`另外，有 ${m.externalNotionLinksCount} 处指向未搬入页面或公开站点的外部链接已保留为可点击外链，不影响日常使用。`);
    }
    lines.push(`打开笔记软件后，先点左侧「主页」或「领域」，就能看到全部搬好的成果。`);
    return lines.join("\n");
  }

  if (result.verdict === "PASS_WITH_WARNINGS") {
    const bulletItems = [];
    if ((m.i19NoSourceAreaCount || 0) > 0) {
      const projNames = formatChineseNames(m.projectsMissingArea || []);
      bulletItems.push(
        `- 有 ${(m.projectsMissingArea || []).length || 1} 个项目${projNames}在原平台里本身没有选择归属领域，对应的 ${m.i19NoSourceAreaCount} 篇任务或笔记已经完整搬入、一篇没丢，打开后顺手给这些项目补选一下归属领域即可；`
      );
    }
    if ((m.pendingTrippedOrPermanentCount || 0) > 0) {
      bulletItems.push(
        `- 有 ${m.pendingTrippedOrPermanentCount} 处来自外部图床的图片因原站失效或防盗链限制已自动跳过，正文原地留有提示链接，无需反复重试；`
      );
    }
    if ((m.pendingRetryableCount || 0) > 0) {
      bulletItems.push(
        `- 有 ${m.pendingRetryableCount} 处图片或附件因偶发网络超时暂未下载，已原地留好提示，稍后可以一键补齐；`
      );
    } else if ((m.pendingTrippedOrPermanentCount || 0) === 0 && m.pendingPlaceholderCount > 0) {
      bulletItems.push(
        `- 有 ${m.pendingPlaceholderCount} 处图片或附件当时受网络影响暂未下载，已原地留好提示，稍后可以一键补齐；`
      );
    }
    if (m.truncatedPagesCount > 0) {
      bulletItems.push(`- 有 ${m.truncatedPagesCount} 篇超长文档触发原平台篇幅截断，已保留提示说明；`);
    }
    if (m.inaccessibleBlockPagesCount > 0) {
      bulletItems.push(`- 有 ${m.inaccessibleBlockPagesCount} 篇文档里有个别引用子块在原平台已无权访问或已删除，已原地保留提示说明；`);
    }
    if (m.orphanAttachmentsCount > 0) {
      bulletItems.push(`- 附件文件夹里有 ${m.orphanAttachmentsCount} 个未被正文引用的多余文件；`);
    }
    if (m.noteUncategorized > 0) {
      const noteNames = formatChineseNames(m.noteUncategorizedNames || []);
      bulletItems.push(
        `- 有 ${m.noteUncategorized} 篇笔记${noteNames}因为原表缺少分类，暂时放在笔记根目录下；打开后点左侧「笔记」根目录，打开这几篇在顶部选好笔记类型就会自动归到对应分类文件夹；`
      );
    }
    if ((m.retentionReviewDocs || 0) > 0) {
      bulletItems.push(
        `- 有 ${m.retentionReviewDocs} 篇正文因原平台表格或视图空壳折算字数略有差异（实际正文内容完整保留），可按需抽看确认；`
      );
    }
    if (m.infoAuthorZeroWarning) {
      bulletItems.push(`- 信息港口条目的作者属性当前为空，如需补全可核对原平台的来源关联列；`);
    }
    if (bulletItems.length === 0) {
      bulletItems.push(`- 有少量次要提醒已记入本次核对明细，不影响日常使用。`);
    }

    lines.push(`核心搬家已经完成，所有目录、总览视图、关联关系和正文格式都没有发现严重问题，可以放心打开笔记软件使用。`);
    lines.push(`不过体检发现还有 ${bulletItems.length} 项需要留意的轻微提醒（因此暂不标为全部满分）：`);
    lines.push(...bulletItems);
    if (m.externalNotionLinksCount > 0) {
      lines.push(`另外，有 ${m.externalNotionLinksCount} 处指向未搬入页面或公开站点的外部链接已保留为可点击外链，属于正常保留。`);
    }
    lines.push(`打开笔记软件后，先点左侧「主页」或「领域」，就能看到全部搬好的成果。`);
    return lines.join("\n");
  }

  // FAIL（零黑话、零恐吓，逐类明确说明具体原因）
  lines.push(`本次搬完后的自动核对发现了 ${red} 项需要处理的问题，为了保护你的笔记库，我先停在这里，暂不自动打开笔记软件。`);
  const issueTags = [];
  if (m.dirtyTagDocs > 0) issueTags.push(`${m.dirtyTagDocs} 篇正文还残留未清洗的旧格式标记`);
  if (m.brokenTableDocs > 0) issueTags.push(`${m.brokenTableDocs} 篇表格格式异常`);
  if (m.migratedLinksRemaining > 0) issueTags.push(`${m.migratedLinksRemaining} 处已搬入页面的内部链接尚未改成双链`);
  if (m.s3LeakCount > 0) issueTags.push(`${m.s3LeakCount} 处临时图片链接未转存本地`);
  if (m.badAssetsCount > 0) issueTags.push(`${m.badAssetsCount} 个附件缺失、为空或文件格式损坏`);
  if (m.autoRouteDrifts > 0) issueTags.push(`${m.autoRouteDrifts} 篇笔记所在目录与自动分类规则不一致`);
  if (m.duplicateBasenameGroups > 0) issueTags.push(`${m.duplicateBasenameGroups} 组跨目录重名可能引起跳转歧义`);
  if (m.nativeFieldGaps > 0) issueTags.push(`${m.nativeFieldGaps} 处标准属性遗漏未写入`);
  if (m.unaccountedSourceCount > 0) issueTags.push(`${m.unaccountedSourceCount} 条已拉回的源记录未落盘或漏记`);
  if ((m.i19ViolationsCount || 0) > 0) issueTags.push(`${m.i19ViolationsCount} 篇任务或笔记还没连上对应的所属领域`);
  if ((m.forwardRelMissed || 0) > 0) issueTags.push(`${m.forwardRelMissed} 处项目或笔记间的关联链接没有对齐`);
  if ((m.retentionLowDocs || 0) > 0) issueTags.push(`${m.retentionLowDocs} 篇正文核对字数偏差较大`);
  if (m.vaultStructureErrorCount > 0) issueTags.push(`目标笔记库缺少必需的基础文件或视图`);
  if (issueTags.length > 0) {
    lines.push(`主要原因包括：${issueTags.join("；")}。`);
  } else {
    lines.push(`有少量目录结构、顶部属性或关联对应关系未通过核对，具体条目已列在上方清单中。`);
  }
  lines.push(`原平台里的全部内容都原封不动，你可以让我根据上面指出的项目先修复再重新检查，或者直接撤回刚才的改动。`);
  return lines.join("\n");
}

/**
 * 铁壁 verify v3 核心执行函数
 */
export function runVerifyV3(
  vaultPath,
  {
    checkVaultStructure,
    walkVaultMarkdownFiles,
    parseSimpleFrontmatter,
    parseYmd,
    isValidPeriodicAlignment,
    readState,
    stateDirPath,
    writeDetailLog,
    forbiddenLegacyFields,
    infoForbiddenRelationFields,
    writeReport = true
  }
) {
  const redBlockers = [];
  const yellowWarnings = [];

  // 0. 1.0.40 基础结构与 23 .base 校验
  const vaultCheck = checkVaultStructure(vaultPath);
  const vaultStructureErrorCount = vaultCheck.errors.length;
  redBlockers.push(...vaultCheck.errors);
  yellowWarnings.push(...vaultCheck.warnings);

  const state = readState(vaultPath);
  const notionIdMap = state?.notionIdMap || {};
  const knownDatabaseIds = buildKnownDatabaseIdSet(state);

  // 非空库保护：用户明确 --allow-non-empty 迁入已有旧库时，只对本次迁移产物执行红灯契约校验，绝不被旧笔记误报红灯
  const migratedRelPathSet = new Set();
  for (const entry of Object.values(notionIdMap)) {
    if (entry?.relPath) migratedRelPathSet.add(entry.relPath);
    for (const ep of entry?.extraPaths || []) migratedRelPathSet.add(ep);
  }
  for (const stepRec of Object.values(state?.steps || {})) {
    for (const wf of stepRec?.writtenFiles || []) migratedRelPathSet.add(wf);
  }
  const scopeToMigratedOnly = Boolean(state?.allowNonEmptyVault);
  const shouldCheckDoc = (doc) => {
    if (!scopeToMigratedOnly) return true;
    return Boolean(doc?.parsed?.data?.notion_id || migratedRelPathSet.has(doc.relPath));
  };

  const mdFiles = walkVaultMarkdownFiles(vaultPath);
  const parsedDocs = [];
  const docByRelPath = new Map();
  const docByNotionId = new Map();
  const projectToAreas = new Map();
  const allProjectBasenames = new Set();
  const areaNames = new Set();
  const basenameGroups = new Map(); // lowerBasename -> relPath[]
  let skippedPreExistingUserNotes = 0;

  for (const f of mdFiles) {
    const content = fs.readFileSync(f.absPath, "utf8");
    const parsed = parseSimpleFrontmatter(content);
    const basename = path.posix.basename(f.relPath, ".md");
    const folder = path.posix.dirname(f.relPath);
    const isAreaMemberPage = /^领域\/[^/]+\/.+ - 关联(笔记|任务|项目|剪藏)\.md$/.test(f.relPath);

    const doc = { ...f, content, parsed, basename, folder, isAreaMemberPage };
    parsedDocs.push(doc);
    docByRelPath.set(f.relPath, doc);

    const fm = parsed.data;
    if (fm?.notion_id) {
      docByNotionId.set(String(fm.notion_id), doc);
    }

    if (!isAreaMemberPage) {
      const bKey = basename.toLowerCase();
      if (!basenameGroups.has(bKey)) basenameGroups.set(bKey, []);
      basenameGroups.get(bKey).push(f.relPath);
    }

    if (fm && Array.isArray(fm["FLO.W"])) {
      const flowType = fm["FLO.W"][0];
      if (flowType === "Area") {
        areaNames.add(basename);
      } else if (flowType === "Project") {
        allProjectBasenames.add(basename);
        const linkedAreas = extractWikilinkTargets(fm["关联领域"]);
        if (linkedAreas.length > 0) {
          projectToAreas.set(basename, new Set(linkedAreas));
        }
      }
    }
  }

  // 全局跨目录同名检测（消灭跨目录短链歧义）
  let duplicateBasenameGroups = 0;
  for (const [, rels] of basenameGroups.entries()) {
    if (rels.length > 1) {
      duplicateBasenameGroups += 1;
      redBlockers.push(`跨目录同名歧义：以下 ${rels.length} 篇共享相同文件名会触发短链歧义 → ${rels.join(" / ")}`);
    }
  }

  let checkedObjects = 0;
  let areaCount = 0;
  let i19Eligible = 0;
  let i19Compliant = 0;
  let i19ViolationsCount = 0;
  let i19NoSourceAreaCount = 0;
  const projectsMissingAreaSet = new Set();
  let noteTotal = 0;
  let noteUncategorized = 0;
  const noteUncategorizedNames = [];
  let infoTotal = 0;
  let infoWithAuthor = 0;
  let pendingPlaceholderCount = 0;
  let retentionLowDocs = 0;
  let retentionReviewDocs = 0;

  let dirtyTagDocs = 0;
  let brokenTableDocs = 0;
  let overEscapeDocs = 0;
  let nonEmptyBodyDocs = 0;
  let cleanAllDocs = 0;
  let cleanNonEmptyDocs = 0;
  let migratedLinksRemaining = 0;
  let dbShellLinksRemaining = 0;
  let externalNotionLinksCount = 0;
  let s3LeakCount = 0;
  let badAssetsCount = 0;
  let truncatedPagesCount = 0;
  let inaccessibleBlockPagesCount = 0;
  let nativeFieldGaps = 0;

  const referencedAttachments = new Set();
  const assetInspectionCache = new Map(); // absPath -> inspection result

  // 预建 工具/附件/ 索引（大小写无关匹配，彻底覆盖 .md 等任意后缀附件，消除假孤儿误报）
  const attDir = path.join(vaultPath, "工具/附件");
  const attFilesByLower = new Map();
  if (fs.existsSync(attDir)) {
    for (const ent of fs.readdirSync(attDir, { withFileTypes: true })) {
      if (!ent.isFile() || ent.name.startsWith(".")) continue;
      attFilesByLower.set(ent.name.toLowerCase(), ent.name);
    }
  }

  const resolveAttachmentNameInDir = (rawTarget) => {
    let cleaned = String(rawTarget || "").trim().replace(/\\/g, "/");
    cleaned = cleaned.split(/[?#]/)[0].trim();
    try {
      cleaned = decodeURIComponent(cleaned);
    } catch {
      // keep raw
    }
    cleaned = cleaned.replace(/^(?:(?:\.\.\/)+|\.\/|\/+)/, "");
    const withoutPrefix = cleaned.replace(/^工具\/附件\//, "");
    const base = path.posix.basename(withoutPrefix);
    return (
      attFilesByLower.get(withoutPrefix.toLowerCase()) ||
      attFilesByLower.get(base.toLowerCase()) ||
      null
    );
  };

  const checkAttachmentOnDisk = (relTarget, sourceRelPath, { embedSyntax }) => {
    let normalized = String(relTarget || "").trim().replace(/\\/g, "/");
    normalized = normalized.split(/[?#]/)[0].trim();
    try {
      normalized = decodeURIComponent(normalized);
    } catch {
      // keep raw
    }
    normalized = normalized.replace(/^(?:(?:\.\.\/)+|\.\/|\/+)/, "");
    const cleanTarget = normalized.replace(/^工具\/附件\//, "");
    const exactInAttDir = resolveAttachmentNameInDir(normalized);
    const attAbs = exactInAttDir ? path.join(attDir, exactInAttDir) : path.join(attDir, cleanTarget);
    const directAbs = path.join(vaultPath, normalized);
    const resolvedAbs = fs.existsSync(attAbs) ? attAbs : fs.existsSync(directAbs) ? directAbs : null;

    if (!resolvedAbs) {
      badAssetsCount += 1;
      redBlockers.push(`门禁 B（附件缺失）${sourceRelPath}：引用附件不存在 → ${relTarget}`);
      return;
    }

    referencedAttachments.add(path.basename(resolvedAbs));

    let insp = assetInspectionCache.get(resolvedAbs);
    if (!insp) {
      const stat = fs.statSync(resolvedAbs);
      if (stat.size === 0) {
        insp = { ok: false, reason: "zero_bytes" };
      } else {
        const buf = fs.readFileSync(resolvedAbs);
        const actualExt = path.extname(resolvedAbs).toLowerCase();
        const check = inspectAssetBuffer(buf, {
          urlStr: `https://local.test/${encodeURIComponent(path.basename(resolvedAbs))}`,
          strictTrailer: false
        });
        if (!check.ok) {
          insp = { ok: false, reason: check.reason };
        } else {
          const normActual = actualExt === ".jpeg" ? ".jpg" : actualExt;
          const normDetected = check.ext === ".jpeg" ? ".jpg" : check.ext;
          const extMismatch = normActual && normDetected && normActual !== normDetected;
          insp = { ok: true, extMismatch, normActual, normDetected, embedStyle: check.embedStyle, mediaKind: check.mediaKind };
        }
      }
      assetInspectionCache.set(resolvedAbs, insp);
    }

    if (!insp.ok) {
      badAssetsCount += 1;
      redBlockers.push(`门禁 B（附件损坏/假图）${sourceRelPath}：${relTarget} 校验失败（${insp.reason}）`);
      return;
    }
    if (insp.extMismatch) {
      badAssetsCount += 1;
      redBlockers.push(
        `门禁 B（附件魔数错位）${sourceRelPath}：${relTarget} 后缀为 ${insp.normActual}，真实文件头为 ${insp.normDetected}`
      );
    }
    if (embedSyntax === "embed" && insp.embedStyle === "link") {
      badAssetsCount += 1;
      redBlockers.push(`门禁 B（附件嵌入语法错误）${sourceRelPath}：非图片/音视频文档 ${relTarget} 不应使用 ![[...]] 嵌入`);
    }
  };

  for (const doc of parsedDocs) {
    const { relPath, content, parsed, basename, folder, isAreaMemberPage } = doc;
    if (!isAreaMemberPage && !shouldCheckDoc(doc)) {
      skippedPreExistingUserNotes += 1;
      continue;
    }

    // S3 签名链接零残留红线
    if (/prod-files-secure\.s3|X-Amz-Signature=/i.test(content)) {
      s3LeakCount += 1;
      redBlockers.push(`门禁 B（S3 链接泄露）${relPath}：检测到残留的 Notion S3 临时签名链接`);
    }

    // 待补下载占位符计数（黄灯）
    const pendingMatches = content.match(/<!--\s*flow-asset-pending:/g);
    if (pendingMatches) {
      pendingPlaceholderCount += pendingMatches.length;
    }

    // 校验正文内嵌 ![[...]] 附件存在性与魔数（无 | 别名时严格校验盘面存在性；带 | 别名或 .md 时若命中工具/附件则纳入引用与魔数校验，不误报用户原文贴入的外部 Obsidian 语法）
    const embedRe = /!\[\[([^\]|#]+)(#[^\]|]*)?(\|[^\]]*)?\]\]/g;
    let em;
    while ((em = embedRe.exec(content)) !== null) {
      const target = em[1].trim();
      const hasAlias = Boolean(em[3]);
      if (/\.base$/i.test(target)) continue;
      if (/\.md$/i.test(target) || hasAlias) {
        const matchedAtt = resolveAttachmentNameInDir(target);
        if (matchedAtt || /^工具\/附件\//.test(target.replace(/\\/g, "/"))) {
          checkAttachmentOnDisk(matchedAtt || target, relPath, { embedSyntax: "embed" });
        }
        continue;
      }
      checkAttachmentOnDisk(target, relPath, { embedSyntax: "embed" });
    }

    // 校验 [[...]] 指向工具/附件的任意后缀文档链接（覆盖 .md/.pdf/.zip/.csv/.yaml 等全部附件类型，支持 |别名、大小写、相对前缀与 URL 编码）
    const linkAttRe = /(?<!!)\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|[^\]]*)?\]\]/g;
    let lm;
    while ((lm = linkAttRe.exec(content)) !== null) {
      const target = lm[1].trim();
      const normTarget = target.replace(/\\/g, "/").replace(/^(?:(?:\.\.\/)+|\.\/|\/+)/, "");
      const hasExt = Boolean(path.posix.extname(normTarget.split(/[?#]/)[0]));
      const explicitAttPrefix = /^工具\/附件\//.test(normTarget);
      if (!hasExt && !explicitAttPrefix) continue;
      const matchedAtt = resolveAttachmentNameInDir(target);
      if (matchedAtt) {
        checkAttachmentOnDisk(matchedAtt, relPath, { embedSyntax: "link" });
      }
    }

    // 校验普通 Markdown 链接 [...](...) 或 ![...](...)（覆盖尖括号含空格路径、URL 编码、../ 或 ./ 相对前缀与工具/附件直链）
    const mdAttRe = /(!?)\[[^\]]*\]\((?:<([^>]+)>|([^)\s]+))\)/g;
    let mm;
    while ((mm = mdAttRe.exec(content)) !== null) {
      let rawTarget = String(mm[2] || mm[3] || "").split(/[?#]/)[0].trim();
      if (!rawTarget || /^https?:\/\//i.test(rawTarget)) continue;
      try {
        rawTarget = decodeURIComponent(rawTarget);
      } catch {
        // keep rawTarget
      }
      const normTarget = rawTarget.replace(/\\/g, "/").replace(/^(?:(?:\.\.\/)+|\.\/|\/+)/, "");
      const explicitAttPrefix = /^工具\/附件\//.test(normTarget);
      const matchedAtt = resolveAttachmentNameInDir(normTarget);
      if (explicitAttPrefix && (matchedAtt || fs.existsSync(path.join(vaultPath, normTarget)))) {
        checkAttachmentOnDisk(matchedAtt || normTarget, relPath, { embedSyntax: mm[1] === "!" ? "embed" : "link" });
      } else if (matchedAtt && path.posix.extname(normTarget)) {
        checkAttachmentOnDisk(matchedAtt, relPath, { embedSyntax: mm[1] === "!" ? "embed" : "link" });
      }
    }

    // 校验 YAML 字段中的工具/附件/纯路径引用（如封面或附件字段）
    if (parsed.data && typeof parsed.data === "object") {
      for (const [k, v] of Object.entries(parsed.data)) {
        if (k === "封面") continue; // Info 封面在下方专门执行更严格的格式校验
        const vals = Array.isArray(v) ? v : v !== undefined && v !== null ? [v] : [];
        for (const item of vals) {
          const s = String(item ?? "").trim().replace(/\\/g, "/").replace(/^\.\//, "");
          if (/^工具\/附件\//.test(s) && !/\[\[|\]\]/.test(s)) {
            const matchedAtt = resolveAttachmentNameInDir(s);
            if (matchedAtt) {
              checkAttachmentOnDisk(matchedAtt, relPath, { embedSyntax: "cover" });
            }
          }
        }
      }
    }

    if (isAreaMemberPage) continue;

    // 门禁 B：正文洁净度扫描（排除自动生成的 Base 代码块与 YAML）
    const bodyForScan = parsed.body || "";
    const hasNonEmptyBody = bodyForScan.replace(/```base[\s\S]*?```/g, "").trim().length > 0;
    if (hasNonEmptyBody) nonEmptyBodyDocs += 1;

    const bq = scanBodyQuality(bodyForScan, { notionIdMap, knownDatabaseIds });
    let docClean = true;
    if (bq.dirtyTags.length > 0) {
      docClean = false;
      dirtyTagDocs += 1;
      redBlockers.push(`门禁 B（正文脏标签）${relPath}：残留 ${bq.dirtyTags.length} 处 Notion 标签（如 ${bq.dirtyTags[0].slice(0, 40)}）`);
    }
    if (bq.hasBrokenTable) {
      brokenTableDocs += 1;
    }
    if (bq.overEscapeCount >= 2) {
      docClean = false;
      overEscapeDocs += 1;
      redBlockers.push(`门禁 B（过度转义）${relPath}：检测到 ${bq.overEscapeCount} 处反斜杠过度转义噪音`);
    }
    if (bq.migratedLinks.length > 0) {
      docClean = false;
      migratedLinksRemaining += bq.migratedLinks.length;
      redBlockers.push(
        `门禁 B（已迁残链未重写）${relPath}：${bq.migratedLinks.length} 处已迁页面链接未转双链（目标如 [[${bq.migratedLinks[0].target}]]）`
      );
    }
    if (bq.dbShellLinks.length > 0) {
      docClean = false;
      dbShellLinksRemaining += bq.dbShellLinks.length;
      redBlockers.push(`门禁 B（数据库空壳链残留）${relPath}：残留 ${bq.dbShellLinks.length} 处 Notion 数据库视图空壳链接`);
    }
    if (bq.externalNotionLinks.length > 0) {
      externalNotionLinksCount += bq.externalNotionLinks.length;
    }

    if (docClean) {
      cleanAllDocs += 1;
      if (hasNonEmptyBody) cleanNonEmptyDocs += 1;
    }

    // YAML 与对象契约校验
    const fm = parsed.data;
    if (!fm) {
      if (!relPath.startsWith("Inbox/")) {
        redBlockers.push(`${relPath}：缺少有效 YAML frontmatter`);
      }
      continue;
    }

    for (const rawLine of parsed.rawLines) {
      if (/^\s+-\s+\[\[/.test(rawLine)) {
        redBlockers.push(`${relPath}：YAML 双链未用双引号包裹（${rawLine.trim()}）`);
      }
    }

    for (const badField of forbiddenLegacyFields) {
      if (Object.prototype.hasOwnProperty.call(fm, badField)) {
        redBlockers.push(`${relPath}：包含禁止的非标字段「${badField}」`);
      }
    }

    if (folder === "Inbox") {
      checkedObjects += 1;
      if (!parseYmd(fm["创建日期"])) {
        redBlockers.push(`${relPath}：缺少合法的 ISO 创建日期`);
      }
      continue;
    }

    const flowArr = fm["FLO.W"];
    if (!Array.isArray(flowArr) || flowArr.length === 0) {
      redBlockers.push(`${relPath}：FLO.W 必须是 YAML 列表（如 ["Task"]）`);
      continue;
    }
    const flowType = flowArr[0];
    checkedObjects += 1;

    if (!parseYmd(fm["创建日期"])) {
      redBlockers.push(`${relPath}：缺少合法的 ISO 格式「创建日期」（YYYY-MM-DD）`);
    }

    if (fm["计划开始"] && fm["计划结束"]) {
      if (String(fm["计划开始"]).slice(0, 10) > String(fm["计划结束"]).slice(0, 10)) {
        redBlockers.push(`${relPath}：计划开始（${fm["计划开始"]}）晚于 计划结束（${fm["计划结束"]}）`);
      }
    }

    const checkI19 = () => {
      const linkedProjects = extractWikilinkTargets(fm["关联项目"]);
      if (linkedProjects.length === 0) return;
      const directAreas = new Set(extractWikilinkTargets(fm["关联领域"]));
      const requiredAreas = new Set();
      for (const pName of linkedProjects) {
        for (const reqArea of projectToAreas.get(pName) || []) {
          requiredAreas.add(reqArea);
        }
      }
      i19Eligible += 1;
      let allMet = true;
      if (requiredAreas.size > 0) {
        for (const reqArea of requiredAreas) {
          if (!directAreas.has(reqArea)) {
            allMet = false;
            i19ViolationsCount += 1;
            redBlockers.push(`${relPath}：违反关联领域直接双写要求，已关联项目但缺少直接关联领域 [[${reqArea}]]`);
          }
        }
      } else if (directAreas.size === 0) {
        // 若所有关联的上级项目本身均已迁入库内且确实无归属领域，属于原 Notion 数据本身未填领域，降为黄灯温和提醒，不阻断自动开库；
        // 若上级项目本身缺失/未迁入导致断链，仍维持红灯拦截！
        const allParentsExistOnDisk = linkedProjects.every((p) => allProjectBasenames.has(p));
        if (allParentsExistOnDisk) {
          allMet = false;
          i19NoSourceAreaCount += 1;
          for (const p of linkedProjects) projectsMissingAreaSet.add(p);
        } else {
          allMet = false;
          i19ViolationsCount += 1;
          redBlockers.push(
            `${relPath}：违反关联领域直接双写要求，已关联项目（${linkedProjects.map((p) => `[[${p}]]`).join("、")}）但「关联领域」为空且上级项目缺失`
          );
        }
      }
      if (allMet) i19Compliant += 1;
    };

    if (flowType === "Area") {
      areaCount += 1;
      if (Array.isArray(fm.Status) || !["Doing", "Archived"].includes(String(fm.Status))) {
        redBlockers.push(`${relPath}：Area 的 Status 必须为标量 Doing 或 Archived`);
      }
      if (relPath !== `领域/${basename}/${basename}.md`) {
        redBlockers.push(`${relPath}：Area 本体路径必须为 领域/<名>/<名>.md`);
      }
      if (/\[!flow-area-template\]/.test(content)) {
        redBlockers.push(`${relPath}：Area 本体不应包含 flow-area-template 说明块`);
      }
      const expectedRef = `file("领域/${basename}/${basename}.md")`;
      for (const suffix of ["关联笔记", "关联任务", "关联项目", "关联剪藏"]) {
        const childRel = `领域/${basename}/${basename} - ${suffix}.md`;
        const childAbs = path.join(vaultPath, childRel);
        if (!fs.existsSync(childAbs)) {
          redBlockers.push(`${relPath}：缺少领域成员视图页 ${childRel}`);
        } else {
          const childContent = fs.readFileSync(childAbs, "utf8");
          if (!childContent.includes(`${expectedRef}.asLink()`) || !childContent.includes(`${expectedRef}.links.contains(file.asLink())`)) {
            redBlockers.push(`${childRel}：内嵌 Base 缺少必需的 ${expectedRef}.asLink() 或 links.contains 双向条件`);
          }
        }
      }
    } else if (flowType === "Project") {
      if (!Array.isArray(fm.Status) || fm.Status.length !== 1 || !["Doing", "Todo", "Done"].includes(fm.Status[0])) {
        redBlockers.push(`${relPath}：Project 的 Status 必须为单元素列表（["Doing"|"Todo"|"Done"]）`);
      }
      if (Array.isArray(fm["项目类型"]) && fm["项目类型"].includes("专题")) {
        if (!content.includes("### 关联项目") || !content.includes('note["FLO.W"] == ["Project"]')) {
          redBlockers.push(`${relPath}：专题 Project 缺少内嵌「### 关联项目」Base`);
        }
      }
      checkI19();
    } else if (flowType === "Task") {
      if (!Array.isArray(fm.Status) || fm.Status.length !== 1 || !["Doing", "Todo", "Done"].includes(fm.Status[0])) {
        redBlockers.push(`${relPath}：Task 的 Status 必须为单元素列表（["Doing"|"Todo"|"Done"]）`);
      }
      checkI19();
    } else if (flowType === "Note") {
      noteTotal += 1;
      const noteTypeArr = fm["笔记类型"];
      if (!Array.isArray(noteTypeArr) || noteTypeArr.length === 0) {
        noteUncategorized += 1;
        noteUncategorizedNames.push(basename);
      }
      if (fm["周期类型"] || fm["周期起始日期"]) {
        if (folder !== "笔记/Log") {
          redBlockers.push(`${relPath}：周期笔记必须位于 笔记/Log/`);
        }
        if (!isValidPeriodicAlignment(fm["周期类型"], fm["周期起始日期"])) {
          redBlockers.push(`${relPath}：周期起始日期（${fm["周期起始日期"]}）未对齐周期类型（${fm["周期类型"]}）起点`);
        }
      }
      checkI19();
    } else if (flowType === "Info") {
      infoTotal += 1;
      if (fm["作者"] && String(fm["作者"]).trim()) {
        infoWithAuthor += 1;
      }
      if (!Array.isArray(fm.Status) || fm.Status.length !== 1 || !["Doing", "Todo", "Done"].includes(fm.Status[0])) {
        redBlockers.push(`${relPath}：Info 的 Status 必须为单元素列表（["Doing"|"Todo"|"Done"]）`);
      }
      for (const badRel of infoForbiddenRelationFields) {
        if (Object.prototype.hasOwnProperty.call(fm, badRel)) {
          redBlockers.push(`${relPath}：Info 严禁写入分字段「${badRel}」，必须统一合并至「关联」`);
        }
      }
      if (fm["封面"] !== undefined && fm["封面"] !== "") {
        const coverVal = String(fm["封面"]);
        if (/\[\[|\]\]|^https?:\/\//i.test(coverVal) || !coverVal.startsWith("工具/附件/")) {
          redBlockers.push(`${relPath}：封面字段必须为纯相对路径 工具/附件/<文件名>，禁止双链或外链（当前：${coverVal}）`);
        } else {
          checkAttachmentOnDisk(coverVal, relPath, { embedSyntax: "cover" });
        }
      }
      if (fm["评分"] !== undefined && fm["评分"] !== "") {
        const r = fm["评分"];
        if (typeof r !== "number" || !Number.isInteger(r) || r < 1 || r > 5) {
          redBlockers.push(`${relPath}：评分必须为 1–5 整数（当前：${r}）`);
        }
      }
    }
  }

  // 门禁 C：动态解析 FLOW 自动路由规则.json 对 100% 迁移 .md 干跑
  const routeCheck = checkAutoRoutingGateC(vaultPath, parsedDocs, redBlockers, { shouldCheckDoc });

  // 门禁 A：源-目标 1:1 独立数学对账（cache/pages_*.json 独立拉回总数 vs state.notionIdMap + failedItems + --scope 跳过 + 全类型正向关系 + 纯文本留存率 + 截断/无权子块区分）
  let sourceRecordCount = 0;
  let targetRecordCount = 0;
  let explicitSkippedCount = 0;
  let failedRecordCount = 0;
  let unaccountedSourceCount = 0;
  let forwardRelTotal = 0;
  let forwardRelHit = 0;
  const forwardRelByType = {
    Project: { total: 0, hit: 0 },
    Task: { total: 0, hit: 0 },
    Note: { total: 0, hit: 0 },
    Info: { total: 0, hit: 0 }
  };
  const truncatedDocPaths = new Set();
  const inaccessibleBlockDocPaths = new Set();

  // 先扫描落盘正文中直接含无权/已删除子块或正文降级提示的文档（避免缺少 md_*.json 时漏报）
  const INACCESSIBLE_BLOCK_RE = /Notion (?:块|页面正文)暂无法读取（[^）]*(?:object_not_found|restricted_resource)）/;
  const OTHER_UNREADABLE_BLOCK_RE = /Notion 块暂无法读取（(?![^）]*(?:object_not_found|restricted_resource))[^）]*）/;
  for (const doc of parsedDocs) {
    if (doc.isAreaMemberPage) continue;
    if (INACCESSIBLE_BLOCK_RE.test(doc.content)) {
      inaccessibleBlockDocPaths.add(doc.relPath);
    }
  }

  if (state) {
    const mappedPageIds = new Set();
    for (const [nid, entry] of Object.entries(notionIdMap)) {
      if (!entry?.relPath) continue;
      mappedPageIds.add(nid);
      if (docByRelPath.has(entry.relPath)) {
        targetRecordCount += 1;
      } else {
        redBlockers.push(`门禁 A（记录缺失）state.notionIdMap 中 ${entry.relPath}（${nid}）在磁盘不存在`);
      }
    }

    const explicitSkippedIds = new Set();
    const failedPageIds = new Set();
    let trialRemainingCount = 0;
    for (const stepRec of Object.values(state.steps || {})) {
      if (!stepRec || typeof stepRec !== "object") continue;
      for (const sid of stepRec.skippedPageIds || []) {
        if (sid) explicitSkippedIds.add(sid);
      }
      for (const fi of stepRec.failedItems || []) {
        if (fi?.pageId) failedPageIds.add(fi.pageId);
      }
      if (Number.isFinite(stepRec.remainingByLimit) && stepRec.remainingByLimit > 0) {
        trialRemainingCount += stepRec.remainingByLimit;
      }
    }
    explicitSkippedCount = explicitSkippedIds.size;
    failedRecordCount = failedPageIds.size;

    const cachedSourcePageIds = new Set();
    const checkedForwardEdges = new Set(); // `${pageId}|${expectedField}|${targetId}`

    // 检查缓存的源页面（仅校验 OB 原生标准字段，不对主动忽略的非原生列报红）
    const cacheDir = path.join(stateDirPath(vaultPath), "cache");
    if (fs.existsSync(cacheDir)) {
      for (const fn of fs.readdirSync(cacheDir)) {
        if (fn.startsWith("pages_") && fn.endsWith(".json")) {
          const env = readCachedEnvelopeSafe(path.join(cacheDir, fn));
          const pages = env?.data;
          const meta = env?.meta || null;
          if (!Array.isArray(pages)) continue;

          const isAuxiliary =
            meta?.auxiliary === true || (meta?.dbKey && AUXILIARY_SOURCE_DBS.has(meta.dbKey));
          const isRolledBackStep =
            meta?.step !== undefined &&
            meta?.step !== null &&
            state.steps &&
            Object.keys(state.steps).length > 0 &&
            !state.steps[String(meta.step)];

          for (const p of pages) {
            if (!p || p.in_trash === true) continue;
            if (!isAuxiliary && !isRolledBackStep && p.id) {
              cachedSourcePageIds.add(p.id);
            }

            const doc = docByNotionId.get(p?.id);
            if (!doc || !doc.parsed.data) continue;
            const fm = doc.parsed.data;
            const flowType = Array.isArray(fm["FLO.W"]) ? fm["FLO.W"][0] : null;
            const mapEntry = notionIdMap[p.id];
            const props = p.properties || {};

            // 校验 1：我的任务 双备注（备注 + 备注 / 下一步做什么）不得遮蔽丢失
            if (flowType === "Task") {
              const r1 = getPlainRichTextFromProp(props["备注"]);
              const r2 = getPlainRichTextFromProp(props["备注 / 下一步做什么"] || props["下一步做什么？"]);
              if ((r1 || r2) && !String(fm["备注"] || "").trim()) {
                nativeFieldGaps += 1;
                redBlockers.push(`门禁 A（OB 原生字段遗漏）${doc.relPath}：源任务含备注内容但目标 备注 为空`);
              }
            }

            // 校验 2：信息港口.总结 必须同步写入 OB 标准字段 内容梗概
            if (flowType === "Info") {
              const sum = getPlainRichTextFromProp(props["总结"]);
              if (sum && !String(fm["内容梗概"] || "").trim()) {
                nativeFieldGaps += 1;
                redBlockers.push(`门禁 A（OB 原生字段遗漏）${doc.relPath}：源信息港口含「总结」但目标 内容梗概 为空`);
              }
            }

            // 校验 3：全类型正向关联命中率（覆盖 Project / Task / Note / Info，兼容任意改名 Relation 列）
            const checkForwardRel = (bucket, expectedField, targetId, targetTitle) => {
              const edgeKey = `${p.id}|${expectedField}|${targetId}`;
              if (checkedForwardEdges.has(edgeKey)) return;
              checkedForwardEdges.add(edgeKey);
              forwardRelTotal += 1;
              forwardRelByType[bucket].total += 1;
              const linked = new Set(extractWikilinkTargets(fm[expectedField]));
              if (linked.has(targetTitle)) {
                forwardRelHit += 1;
                forwardRelByType[bucket].hit += 1;
              }
            };

            for (const propVal of Object.values(props)) {
              const relArr = propVal?.relation;
              if (!Array.isArray(relArr) || relArr.length === 0) continue;
              for (const r of relArr) {
                if (!r?.id || r.id === p.id || !notionIdMap[r.id]) continue;
                const targetEntry = notionIdMap[r.id];
                const tType = targetEntry.type;
                const tTitle = targetEntry.title;
                if (!tTitle) continue;

                if (flowType === "Project") {
                  if (mapEntry?.type === "TopicProject" && tType === "Area") {
                    checkForwardRel("Project", "关联领域", r.id, tTitle);
                  } else if (mapEntry?.type !== "TopicProject" && tType === "TopicProject") {
                    checkForwardRel("Project", "关联项目", r.id, tTitle);
                  }
                } else if (flowType === "Task") {
                  if (["Project", "TopicProject"].includes(tType)) {
                    checkForwardRel("Task", "关联项目", r.id, tTitle);
                  } else if (tType === "Area") {
                    checkForwardRel("Task", "关联领域", r.id, tTitle);
                  } else if (tType === "Note") {
                    checkForwardRel("Task", "关联笔记", r.id, tTitle);
                  }
                } else if (flowType === "Note") {
                  if (["Project", "TopicProject"].includes(tType)) {
                    checkForwardRel("Note", "关联项目", r.id, tTitle);
                  } else if (tType === "Area") {
                    checkForwardRel("Note", "关联领域", r.id, tTitle);
                  } else if (tType === "Task") {
                    checkForwardRel("Note", "关联任务", r.id, tTitle);
                  } else if (tType === "Note") {
                    checkForwardRel("Note", "关联笔记", r.id, tTitle);
                  }
                } else if (flowType === "Info") {
                  if (["Project", "TopicProject", "Task", "Note", "Area"].includes(tType)) {
                    checkForwardRel("Info", "关联", r.id, tTitle);
                  }
                }
              }
            }
          }
        } else if (fn.startsWith("md_") && fn.endsWith(".json")) {
          const env = readCachedEnvelopeSafe(path.join(cacheDir, fn));
          const mdObj = env?.data;
          if (!mdObj || typeof mdObj !== "object") continue;
          const doc = docByNotionId.get(mdObj.id);
          if (!doc) continue;

          const hasInaccessible =
            (Array.isArray(mdObj._inaccessibleBlockIds) && mdObj._inaccessibleBlockIds.length > 0) ||
            INACCESSIBLE_BLOCK_RE.test(doc.content);
          const hasOtherUnreadable = OTHER_UNREADABLE_BLOCK_RE.test(doc.content);
          if (hasInaccessible) {
            inaccessibleBlockDocPaths.add(doc.relPath);
          }

          if (mdObj.truncated === true) {
            if (mdObj._v3Hydrated === true) {
              if (mdObj._unresolvedTruncated === true || hasOtherUnreadable) {
                truncatedDocPaths.add(doc.relPath);
              }
            } else if (hasOtherUnreadable || !hasInaccessible) {
              // 未记录 _v3Hydrated 时：只有非纯 object_not_found 的截断才计入超长截断，避免把个别无权子块误报为超长截断
              truncatedDocPaths.add(doc.relPath);
            }
          }

          if (typeof mdObj.markdown === "string" && mdObj.markdown.trim()) {
            const ret = computePlainTextRetention(mdObj.markdown, doc.parsed.body || "");
            if (ret !== null) {
              if (ret < 0.85) {
                retentionLowDocs += 1;
                redBlockers.push(`门禁 A（正文留存率过低）${doc.relPath}：纯文本保留率仅 ${(ret * 100).toFixed(1)}%（低于 85% 红线）`);
              } else if (ret < 0.95) {
                retentionReviewDocs += 1;
                yellowWarnings.push(`门禁 A（正文留存提醒）${doc.relPath}：纯文本保留率 ${(ret * 100).toFixed(1)}%（85%–95% 复核区间，多为表格/视图空壳换算差异，正文完整）`);
              }
            }
          }
        }
      }
    }

    // 独立源-目标数量交叉核验：从 cache/pages_*.json 独立统计真实拉回有效数（扣除 --scope 主动跳过），核验 state.notionIdMap + failedItems
    const eligibleCachedIds = [...cachedSourcePageIds].filter((id) => !explicitSkippedIds.has(id));
    if (eligibleCachedIds.length > 0) {
      sourceRecordCount = eligibleCachedIds.length;
      const missingFromState = eligibleCachedIds.filter((id) => !mappedPageIds.has(id) && !failedPageIds.has(id));
      unaccountedSourceCount = Math.max(0, missingFromState.length - trialRemainingCount);
      if (unaccountedSourceCount > 0) {
        redBlockers.push(
          `门禁 A（源-目标记录数漏迁）源缓存拉回有效记录 ${eligibleCachedIds.length} 条（已扣除 --scope 主动跳过 ${explicitSkippedIds.size} 条），但 state.notionIdMap（${mappedPageIds.size}）+ failedItems（${failedPageIds.size}）漏记或少迁 ${unaccountedSourceCount} 条（如 ${missingFromState.slice(0, 3).join("、")}）`
        );
      }
    } else {
      sourceRecordCount = mappedPageIds.size;
    }

    if (forwardRelTotal > 0 && forwardRelHit / forwardRelTotal < 0.98) {
      redBlockers.push(
        `门禁 A（正向关联命中率不达标）全类型已迁目标正向关联命中率 ${((forwardRelHit / forwardRelTotal) * 100).toFixed(1)}%（${forwardRelHit}/${forwardRelTotal}，低于 98%）`
      );
    }
  }

  truncatedPagesCount = truncatedDocPaths.size;
  inaccessibleBlockPagesCount = inaccessibleBlockDocPaths.size;

  // 孤儿附件检测（工具/附件/ 下未被任何 .md 引用的非内置文件 → 黄灯）
  let orphanAttachmentsCount = 0;
  if (fs.existsSync(attDir)) {
    for (const ent of fs.readdirSync(attDir, { withFileTypes: true })) {
      if (!ent.isFile() || ent.name.startsWith(".")) continue;
      if (BUILTIN_ATTACHMENTS.has(ent.name)) continue;
      if (!referencedAttachments.has(ent.name)) {
        orphanAttachmentsCount += 1;
      }
    }
  }

  // 拆分待补图片：外站图床失效/熔断 vs 偶发网络超时可重试
  let pendingTrippedOrPermanentCount = 0;
  let pendingRetryableCount = 0;
  const trippedHostsSet = new Set(Object.keys(state?.trippedAssetDomains || {}).map((h) => h.toLowerCase()));
  const pendingStateEntries = Object.values(state?.pendingAssets || {});
  if (pendingStateEntries.length > 0) {
    for (const pa of pendingStateEntries) {
      const h = String(pa.host || getUrlHostname(pa.urlBase || "") || "").toLowerCase();
      if (pa.retryable === false || pa.circuitTripped === true || (h && trippedHostsSet.has(h))) {
        pendingTrippedOrPermanentCount += 1;
      } else {
        pendingRetryableCount += 1;
      }
    }
    const extraPlaceholders = Math.max(0, pendingPlaceholderCount - pendingStateEntries.length);
    pendingRetryableCount += extraPlaceholders;
  } else {
    pendingRetryableCount = pendingPlaceholderCount;
  }

  const projectsMissingArea = [...projectsMissingAreaSet];
  let infoAuthorZeroWarning = false;

  // 汇总黄灯提醒（与 USER_MESSAGE 逐条严格对齐；外部 Notion 链接不再计入黄灯扣分，作为正常安心说明展示）
  if (i19NoSourceAreaCount > 0) {
    yellowWarnings.push(
      `有 ${projectsMissingArea.length} 个项目（${projectsMissingArea.map((n) => `《${n}》`).join("、")}）在原 Notion 本身未选归属领域，对应的 ${i19NoSourceAreaCount} 篇任务/笔记已完整搬入，打开后可顺手补选领域`
    );
  }
  if (noteUncategorized > 0) {
    const shown = noteUncategorizedNames.slice(0, 6).map((n) => `《${n}》`).join("、");
    const more = noteUncategorizedNames.length > 6 ? "等" : "";
    yellowWarnings.push(
      `有 ${noteUncategorized}/${noteTotal} 篇笔记（${shown}${more}）缺少「笔记类型」暂放在 笔记/ 根目录，打开后在顶部选好类型即可自动归档`
    );
  }
  if (pendingTrippedOrPermanentCount > 0) {
    yellowWarnings.push(
      `有 ${pendingTrippedOrPermanentCount} 处外站图床图片因原站失效或防盗链限制已自动跳过并在正文留有链接提示（无需重试）`
    );
  }
  if (pendingRetryableCount > 0) {
    yellowWarnings.push(`有 ${pendingRetryableCount} 处图片或附件因偶发网络超时暂未下载，可稍后运行补图命令按需补齐`);
  }
  if (truncatedPagesCount > 0) {
    yellowWarnings.push(`有 ${truncatedPagesCount} 篇超长页面触发原平台截断（truncated: true），部分超长内容已保留提示说明`);
  }
  if (inaccessibleBlockPagesCount > 0) {
    yellowWarnings.push(`有 ${inaccessibleBlockPagesCount} 篇页面含个别无权访问或已删除的引用子块（object_not_found / restricted_resource），已原地保留提示说明`);
  }
  if (orphanAttachmentsCount > 0) {
    yellowWarnings.push(`工具/附件/ 下存在 ${orphanAttachmentsCount} 个未被正文引用的多余文件`);
  }
  const hasSourceDb = (state?.discovery?.migratableMap?.["来源索引"] || []).length > 0;
  if (infoTotal > 0 && hasSourceDb && infoWithAuthor === 0) {
    infoAuthorZeroWarning = true;
    yellowWarnings.push(`信息港口共 ${infoTotal} 条，但「作者」覆盖率为 0%`);
  }

  // 三态判定
  let verdict = "PASS_CLEAN";
  let exitCode = 0;
  if (redBlockers.length > 0) {
    verdict = "FAIL";
    exitCode = 1;
  } else if (yellowWarnings.length > 0) {
    verdict = "PASS_WITH_WARNINGS";
    exitCode = 2;
  }

  const totalNonMemberDocs = parsedDocs.filter((d) => !d.isAreaMemberPage && shouldCheckDoc(d)).length;
  const cleanAllPct = totalNonMemberDocs > 0 ? Number(((cleanAllDocs / totalNonMemberDocs) * 100).toFixed(2)) : 100;
  const cleanNonEmptyPct = nonEmptyBodyDocs > 0 ? Number(((cleanNonEmptyDocs / nonEmptyBodyDocs) * 100).toFixed(2)) : 100;
  const forwardRelMissed = Math.max(0, forwardRelTotal - forwardRelHit);

  const metrics = {
    basesPresent: vaultCheck.details.basesPresent,
    basesExpected: vaultCheck.details.basesExpected,
    vaultStructureErrorCount,
    checkedObjects,
    skippedPreExistingUserNotes,
    areaCount,
    i19Eligible,
    i19Compliant,
    i19ViolationsCount,
    i19NoSourceAreaCount,
    projectsMissingArea,
    noteTotal,
    noteUncategorized,
    noteUncategorizedNames,
    infoTotal,
    infoWithAuthor,
    infoAuthorZeroWarning,
    pendingPlaceholderCount,
    pendingTrippedOrPermanentCount,
    pendingRetryableCount,
    dirtyTagDocs,
    brokenTableDocs,
    overEscapeDocs,
    totalNonMemberDocs,
    nonEmptyBodyDocs,
    cleanAllDocs,
    cleanNonEmptyDocs,
    cleanAllPct,
    cleanNonEmptyPct,
    migratedLinksRemaining,
    dbShellLinksRemaining,
    externalNotionLinksCount,
    s3LeakCount,
    badAssetsCount,
    orphanAttachmentsCount,
    truncatedPagesCount,
    inaccessibleBlockPagesCount,
    duplicateBasenameGroups,
    nativeFieldGaps,
    retentionLowDocs,
    retentionReviewDocs,
    autoRouteChecked: routeCheck.checked,
    autoRouteDrifts: routeCheck.drifts,
    sourceRecordCount,
    targetRecordCount,
    explicitSkippedCount,
    failedRecordCount,
    unaccountedSourceCount,
    forwardRelTotal,
    forwardRelHit,
    forwardRelMissed,
    forwardRelByType
  };

  const ruleCounts = aggregateVerifyRuleCounts(redBlockers, yellowWarnings, metrics);
  metrics.ruleCounts = ruleCounts;

  const allLog = [...redBlockers.map((e) => `[RED] ${e}`), ...yellowWarnings.map((w) => `[YELLOW] ${w}`)];
  const logFile =
    writeReport && allLog.length > 0 && fs.existsSync(stateDirPath(vaultPath))
      ? writeDetailLog(vaultPath, "verify", allLog)
      : "none";

  const obsidianOpenUri = `obsidian://open?path=${encodeURIComponent(path.resolve(vaultPath).replace(/\\/g, "/"))}`;

  const result = {
    ok: redBlockers.length === 0,
    verdict,
    exitCode,
    allowClaim100Percent: verdict === "PASS_CLEAN",
    allowAutoOpenObsidian: verdict !== "FAIL",
    obsidianOpenUri,
    errors: redBlockers,
    warnings: yellowWarnings,
    ruleCounts,
    logFile,
    reportFile: "none",
    metrics
  };

  result.userMessage = renderPureChineseUserMessage(result);

  // 落盘 .flow-migration/verify-report.json（仅在 writeReport 且 .flow-migration 目录已存在时写入，绝不污染空白库！）
  if (writeReport && fs.existsSync(stateDirPath(vaultPath))) {
    try {
      const reportPath = path.join(stateDirPath(vaultPath), "verify-report.json");
      const tmp = `${reportPath}.tmp.${process.pid}.${Date.now()}`;
      const reportPayload = {
        version: "verify-v3",
        toolVersion: "0.0.5",
        generatedAt: new Date().toISOString(),
        vaultPath: path.resolve(vaultPath),
        verdict: result.verdict,
        exitCode: result.exitCode,
        allowClaim100Percent: result.allowClaim100Percent,
        allowAutoOpenObsidian: result.allowAutoOpenObsidian,
        obsidianOpenUri: result.obsidianOpenUri,
        redCount: redBlockers.length,
        yellowCount: yellowWarnings.length,
        ruleCounts,
        metrics,
        redBlockers,
        yellowWarnings,
        userMessage: result.userMessage
      };
      fs.writeFileSync(tmp, JSON.stringify(reportPayload, null, 2) + "\n", "utf8");
      renameSyncSafe(tmp, reportPath);
      result.reportFile = reportPath;
    } catch {
      // ignore report write failure
    }
  }

  return result;
}

export function printVerifyVerdictBlockV3(res) {
  console.log("\n--- FLOW_VERIFY_VERDICT_V3 ---");
  console.log(`VERDICT: ${res.verdict}`);
  console.log(`EXIT_CODE: ${res.exitCode}`);
  console.log(`ALLOW_CLAIM_100_PERCENT: ${res.allowClaim100Percent ? "true" : "false"}`);
  console.log(`ALLOW_AUTO_OPEN_OBSIDIAN: ${res.allowAutoOpenObsidian ? "true" : "false"}`);
  console.log(`RED_BLOCKERS: ${res.errors.length}`);
  console.log(`YELLOW_WARNINGS: ${res.warnings.length}`);
  console.log(`CLEAN_BODY_RATIO: ${res.metrics.cleanAllPct}%`);
  console.log(`OBSIDIAN_OPEN_URI: ${res.obsidianOpenUri}`);
  console.log(`REPORT_FILE: ${res.reportFile}`);
  console.log("--- END_VERIFY_VERDICT_V3 ---");
  console.log("\n--- USER_MESSAGE_BEGIN ---");
  console.log(res.userMessage);
  console.log("--- USER_MESSAGE_END ---");
}
