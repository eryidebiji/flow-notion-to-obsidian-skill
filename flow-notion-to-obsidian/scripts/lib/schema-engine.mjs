/**
 * scripts/lib/schema-engine.mjs
 * 通用老用户改名库四维融合识别引擎 + 同槽多列冲突检测 + OB 原生标准字段补齐
 *
 * 四维融合评分（DB 识别 + 列映射双层复用）：
 *   信号 A（0.25）：标题/列名归一化（去 Emoji/标点/前缀）+ 简繁英同义词 + N-gram 模糊匹配
 *   信号 B（0.20）：属性类型签名余弦相似度 + 列级类型硬门禁
 *   信号 C（0.35）：全图双向 Relation 拓扑子图推断（抗任意改名核心）
 *   信号 D（0.20）：前 20 条记录轻量样例值分布推断（零正文请求）+ 同槽多列冲突检测
 *
 * 字段写入取舍：
 * - 严格只写入 Obsidian 原生标准字段，未映射自定义列直接安全丢弃。
 * - 补齐全部 OB 原生字段：双备注智能去重合并、信息港口总结→内容梗概、跨步原生反向关联回填、全局 basename 查重消歧、周期笔记关键词前置正则。
 */

import fs from "node:fs";
import path from "node:path";

// ============================================================================
// 归一化与 N-gram 模糊相似度
// ============================================================================

export function normalizeMatchText(str) {
  return String(str ?? "")
    .replace(/[\u{1F300}-\u{1FAFF}\u{2600}-\u{27BF}\u{FE0F}]/gu, " ")
    .trim()
    .toLowerCase()
    .replace(/flo\.?w/g, "flow")
    .replace(/[·•\-—–_/／()（）【】[\]「」『』:：?？!！,，。]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function stripFlowAffixes(norm) {
  return norm
    .replace(/^flow\s+/i, "")
    .replace(/\s+(?:db|max|ft|basic|pro|v\d+)$/gi, "")
    .replace(/\s+(?:db|max|ft|basic|pro)$/gi, "")
    .trim();
}

function bigrams(str) {
  const s = str.replace(/\s+/g, "");
  if (s.length <= 1) return s ? [s] : [];
  const out = [];
  for (let i = 0; i < s.length - 1; i += 1) {
    out.push(s.slice(i, i + 2));
  }
  return out;
}

export function diceSimilarity(a, b) {
  const na = stripFlowAffixes(normalizeMatchText(a));
  const nb = stripFlowAffixes(normalizeMatchText(b));
  if (!na || !nb) return 0;
  if (na === nb) return 1;
  if (na.includes(nb) || nb.includes(na)) {
    const ratio = Math.min(na.length, nb.length) / Math.max(na.length, nb.length);
    return Math.max(0.75, ratio);
  }
  const ba = bigrams(na);
  const bb = bigrams(nb);
  if (ba.length === 0 || bb.length === 0) return 0;
  const counts = new Map();
  for (const g of ba) counts.set(g, (counts.get(g) || 0) + 1);
  let inter = 0;
  for (const g of bb) {
    const c = counts.get(g) || 0;
    if (c > 0) {
      inter += 1;
      counts.set(g, c - 1);
    }
  }
  return (2 * inter) / (ba.length + bb.length);
}

// 常见简繁英语义同义词扩展，提升信号 A 召回
const SEMANTIC_SYNONYMS = {
  状态: ["状态", "狀態", "status", "进度", "階段", "阶段"],
  排期: ["排期", "计划", "日程", "scheduled", "schedule", "due", "日期", "截止", "时间安排"],
  备注: ["备注", "備註", "notes", "note", "下一步", "下一步做什么", "行动", "说明", "想法", "结论"],
  类型: ["类型", "類型", "type", "分类", "分類", "category", "形式", "载体"],
  总结: ["总结", "總結", "梗概", "摘要", "summary", "概要", "核心结论"],
  作者: ["作者", "出自", "来源", "來源", "author", "source", "creator"],
  评分: ["评分", "評分", "打分", "rating", "星级", "评价"],
  封面: ["封面", "cover", "头图", "缩略图", "图片"]
};

function expandAliasesWithSynonyms(canonicalField, aliases = []) {
  const out = new Set([canonicalField, ...aliases]);
  for (const [k, syns] of Object.entries(SEMANTIC_SYNONYMS)) {
    if (canonicalField.includes(k) || aliases.some((a) => String(a).includes(k))) {
      for (const s of syns) out.add(s);
    }
  }
  return [...out];
}

// ============================================================================
// 信号 B：类型硬门禁与类型分布余弦相似度
// ============================================================================

export function isTypeCompatible(expectedType, actualType) {
  if (!expectedType || !actualType) return true;
  if (expectedType === actualType) return true;
  if (expectedType === "status" && (actualType === "select" || actualType === "status")) return true;
  if (expectedType === "select" && (actualType === "status" || actualType === "multi_select")) return true;
  if (expectedType === "multi_select" && actualType === "select") return true;
  if (expectedType === "created_time" && actualType === "date") return true;
  if (expectedType === "date" && actualType === "created_time") return true;
  if (expectedType === "rich_text" && actualType === "title") return true;
  if (expectedType === "url" && actualType === "rich_text") return true;
  return false;
}

const TRACKED_PROP_TYPES = [
  "title",
  "status",
  "select",
  "multi_select",
  "date",
  "created_time",
  "relation",
  "rich_text",
  "checkbox",
  "files",
  "number",
  "url",
  "people"
];

function propTypeVector(properties) {
  const vec = {};
  for (const t of TRACKED_PROP_TYPES) vec[t] = 0;
  for (const def of Object.values(properties || {})) {
    const t = def?.type;
    if (t && Object.prototype.hasOwnProperty.call(vec, t)) {
      vec[t] += 1;
    }
  }
  return vec;
}

function cosineSimilarity(vecA, vecB) {
  let dot = 0;
  let magA = 0;
  let magB = 0;
  for (const k of TRACKED_PROP_TYPES) {
    const a = vecA[k] || 0;
    const b = vecB[k] || 0;
    dot += a * b;
    magA += a * a;
    magB += b * b;
  }
  if (magA === 0 || magB === 0) return 0;
  return dot / (Math.sqrt(magA) * Math.sqrt(magB));
}

// ============================================================================
// 信号 D：前 20 条记录轻量样例值分布打分（零正文请求）
// ============================================================================

function scoreSampleDistribution(canonicalField, propName, samplePages) {
  if (!Array.isArray(samplePages) || samplePages.length === 0) return 0;
  const slice = samplePages.slice(0, 20);
  const values = [];
  for (const p of slice) {
    const pv = p?.properties?.[propName];
    if (!pv) continue;
    if (pv.type === "select" && pv.select?.name) values.push(pv.select.name);
    else if (pv.type === "status" && pv.status?.name) values.push(pv.status.name);
    else if (pv.type === "multi_select" && Array.isArray(pv.multi_select)) {
      for (const o of pv.multi_select) if (o?.name) values.push(o.name);
    } else if (pv.type === "number" && typeof pv.number === "number") values.push(pv.number);
    else if (pv.type === "rich_text" && Array.isArray(pv.rich_text)) {
      const txt = pv.rich_text.map((s) => s?.plain_text || "").join("").trim();
      if (txt) values.push(txt);
    }
  }
  if (values.length === 0) return 0;

  const strVals = values.filter((v) => typeof v === "string");
  const numVals = values.filter((v) => typeof v === "number");

  if (canonicalField === "类型" || canonicalField === "笔记类型") {
    const hits = strVals.filter((v) => /^(Ask|Exp|How|Idea|Log|Ref)\b|经验|复盘|方法|灵感|困惑|资源/i.test(v)).length;
    return strVals.length > 0 ? hits / strVals.length : 0;
  }
  if (canonicalField === "状态" || canonicalField === "阅读状态") {
    const hits = strVals.filter((v) =>
      /doing|todo|done|in progress|执行|待办|完成|进行中|收集|搁置|放弃|归档/i.test(v)
    ).length;
    return strVals.length > 0 ? hits / strVals.length : 0;
  }
  if (canonicalField === "任务类型") {
    const hits = strVals.filter((v) => /日程|待办|schedule|to-?do/i.test(v)).length;
    return strVals.length > 0 ? hits / strVals.length : 0;
  }
  if (canonicalField === "内容形式") {
    const hits = strVals.filter((v) => /文章|书籍|视频|播客|帖子|课程|article|book|video/i.test(v)).length;
    return strVals.length > 0 ? hits / strVals.length : 0;
  }
  if (canonicalField === "评分") {
    const hits = numVals.filter((n) => Number.isInteger(n) && n >= 1 && n <= 5).length;
    return numVals.length > 0 ? hits / numVals.length : 0;
  }
  if (canonicalField === "豆瓣评分") {
    const hits = numVals.filter((n) => n > 5 && n <= 10).length;
    return numVals.length > 0 ? hits / numVals.length : 0;
  }
  return 0.35; // 非空有值基础分
}

// ============================================================================
// 四维融合 DB 识别 + 全图 Relation 拓扑子图推断（信号 A+B+C）
// ============================================================================

function getDbIdentifiers(rawDb) {
  const ids = new Set();
  if (rawDb?.id) ids.add(rawDb.id);
  if (rawDb?.parent?.database_id) ids.add(rawDb.parent.database_id);
  return ids;
}

function getDbRelationTargets(rawDb) {
  const targets = new Set();
  for (const def of Object.values(rawDb?.properties || {})) {
    if (def?.type === "relation" && def.relation) {
      if (def.relation.data_source_id) targets.add(def.relation.data_source_id);
      if (def.relation.database_id) targets.add(def.relation.database_id);
    }
  }
  return targets;
}

function extractPlainTitle(rawDb) {
  if (Array.isArray(rawDb?.title)) {
    const t = rawDb.title.map((s) => s?.plain_text ?? s?.text?.content ?? "").join("").trim();
    if (t) return t;
  }
  return rawDb?.name || "(未命名数据库)";
}

/**
 * 四维融合 DB 识别（Pass 1 标题/类型/特征列评分 + Pass 2 全图 Relation 拓扑子图推断）
 */
export function classifyDatabasesFourDim(rawDbs, baseline) {
  const baselineEntries = Object.entries(baseline.databases || {});
  const baselineTypeVecs = new Map();
  for (const [k, def] of baselineEntries) {
    baselineTypeVecs.set(k, propTypeVector(def.fields || {}));
  }

  // Pass 1: 精确标题 + 信号 A（模糊标题）+ 信号 B（类型余弦 + 特征列命中）
  const items = rawDbs.map((rawDb) => {
    const title = extractPlainTitle(rawDb);
    const normTitle = normalizeMatchText(title);
    const strippedTitle = stripFlowAffixes(normTitle);
    const props = rawDb?.properties || {};
    const propNames = Object.keys(props).map((p) => p.trim());
    const normProps = new Set(propNames.map((p) => normalizeMatchText(p)));
    const dbTypeVec = propTypeVector(props);

    // 1.1 精确标题命中（最高优先，100% 兼容现有基线）
    for (const [dbKey, def] of baselineEntries) {
      for (const cand of def.titles || []) {
        const nc = normalizeMatchText(cand);
        if (nc === normTitle || (strippedTitle && stripFlowAffixes(nc) === strippedTitle)) {
          return {
            rawDb,
            cls: { matched: true, dbKey, def, title, matchBy: "title", confidence: 1.0 }
          };
        }
      }
    }

    // 1.2 特征列 + 信号 A/B 融合评分
    let best = null;
    for (const [dbKey, def] of baselineEntries) {
      // 信号 A：标题最大模糊相似度
      let sigA = 0;
      for (const cand of [dbKey, ...(def.titles || [])]) {
        sigA = Math.max(sigA, diceSimilarity(title, cand));
      }

      // 特征列命中率（含别名）
      const sigs = def.signatureProps || [];
      let sigHits = 0;
      for (const sig of sigs) {
        const fDef = def.fields?.[sig];
        const aliases = fDef?.aliases || [sig];
        if (aliases.some((a) => normProps.has(normalizeMatchText(a)))) {
          sigHits += 1;
        }
      }
      const sigRatio = sigs.length > 0 ? sigHits / sigs.length : 0;

      // 信号 B：类型分布余弦相似度
      const sigB = cosineSimilarity(dbTypeVec, baselineTypeVecs.get(dbKey) || {});

      // 若满足原特征列硬门槛（>=2 且 >=50%），给予高分保底
      let combined = sigA * 0.45 + sigRatio * 0.35 + sigB * 0.2;
      let matchBy = `fourDim(A=${sigA.toFixed(2)},B=${sigB.toFixed(2)},sig=${sigHits}/${sigs.length})`;
      if (sigHits >= 2 && sigRatio >= 0.5) {
        combined = Math.max(combined, 0.72 + sigRatio * 0.2);
        matchBy = `signatureProps(${sigHits}/${sigs.length})`;
      }

      if (!best || combined > best.confidence) {
        best = { dbKey, def, title, matchBy, confidence: combined, sigHits, sigRatio, sigA, sigB };
      }
    }

    if (best && best.confidence >= 0.62) {
      return {
        rawDb,
        cls: {
          matched: true,
          dbKey: best.dbKey,
          def: best.def,
          title,
          matchBy: best.matchBy,
          confidence: Number(best.confidence.toFixed(3))
        }
      };
    }

    return {
      rawDb,
      cls: { matched: false, dbKey: null, def: null, title, matchBy: null, confidence: 0 }
    };
  });

  // Pass 2: 全图双向 Relation 拓扑子图推断（信号 C，权重 0.35，抗任意改名核心！）
  runRelationTopologyInference(items, baseline);

  return items;
}

function runRelationTopologyInference(items, baseline) {
  // 建 ID → item 索引
  const idToItem = new Map();
  for (const it of items) {
    for (const id of getDbIdentifiers(it.rawDb)) {
      idToItem.set(id, it);
    }
  }

  // 构建有向邻接表 item → Set<targetItem>
  const outEdges = new Map();
  const inEdges = new Map();
  for (const it of items) {
    outEdges.set(it, new Set());
    inEdges.set(it, new Set());
  }
  for (const it of items) {
    for (const tid of getDbRelationTargets(it.rawDb)) {
      const target = idToItem.get(tid);
      if (target && target !== it) {
        outEdges.get(it).add(target);
        inEdges.get(target).add(it);
      }
    }
  }

  const getAnchored = (dbKey) => items.filter((it) => it.cls.matched && it.cls.dbKey === dbKey);

  // 2.1 信息港口 ↔ 来源索引 双向互指防误判（确保「内容来源 DB」不被「主创管理」误判）
  const infoHubs = getAnchored("信息港口");
  if (infoHubs.length > 0 && baseline.databases["来源索引"]) {
    const infoIds = new Set();
    const authorTargetIds = new Set();
    for (const hub of infoHubs) {
      for (const id of getDbIdentifiers(hub.rawDb)) infoIds.add(id);
      const authorProp = findPropertyInSchema(hub.rawDb.properties, "信息港口", "出自", baseline);
      if (authorProp?.type === "relation" && authorProp.relation) {
        if (authorProp.relation.data_source_id) authorTargetIds.add(authorProp.relation.data_source_id);
        if (authorProp.relation.database_id) authorTargetIds.add(authorProp.relation.database_id);
      }
    }
    for (const it of items) {
      if (["信息港口", "摘录管理", "书单分类"].includes(it.cls.dbKey)) continue;
      const myIds = getDbIdentifiers(it.rawDb);
      const targetedByAuthor = [...myIds].some((id) => authorTargetIds.has(id));
      const pointsBack = [...getDbRelationTargets(it.rawDb)].some((tid) => infoIds.has(tid));
      if (targetedByAuthor && pointsBack && it.cls.dbKey !== "来源索引") {
        it.cls = {
          matched: true,
          dbKey: "来源索引",
          def: baseline.databases["来源索引"],
          title: it.cls.title,
          matchBy: "relationTopology(信息港口↔来源索引)",
          confidence: 0.96
        };
      }
    }
  }

  // 2.2 信息港口 3 卫星库补认（如果改名导致未匹配，但只和信息港口双向互指）
  if (infoHubs.length > 0) {
    for (const it of items) {
      if (it.cls.matched) continue;
      const linkedToInfo = infoHubs.some((h) => outEdges.get(it).has(h) && outEdges.get(h).has(it));
      if (!linkedToInfo) continue;
      const props = it.rawDb.properties || {};
      const hasUrlOrSelect = Object.values(props).some((p) => p?.type === "url" || p?.type === "select");
      const propCount = Object.keys(props).length;
      if (getAnchored("来源索引").length === 0 && hasUrlOrSelect && baseline.databases["来源索引"]) {
        it.cls = {
          matched: true,
          dbKey: "来源索引",
          def: baseline.databases["来源索引"],
          title: it.cls.title,
          matchBy: "relationTopology(卫星:来源索引)",
          confidence: 0.86
        };
      } else if (getAnchored("书单分类").length === 0 && propCount <= 4 && baseline.databases["书单分类"]) {
        it.cls = {
          matched: true,
          dbKey: "书单分类",
          def: baseline.databases["书单分类"],
          title: it.cls.title,
          matchBy: "relationTopology(卫星:书单分类)",
          confidence: 0.84
        };
      } else if (getAnchored("摘录管理").length === 0 && baseline.databases["摘录管理"]) {
        it.cls = {
          matched: true,
          dbKey: "摘录管理",
          def: baseline.databases["摘录管理"],
          title: it.cls.title,
          matchBy: "relationTopology(卫星:摘录管理)",
          confidence: 0.84
        };
      }
    }
  }

  // 2.3 核心 4 层链拓扑补认（一级领域 ← 二级领域 ← 我的项目 ← 我的任务）
  // 对重度改名导致 Pass 1 未匹配的库，依据其与已锚定核心库的 Relation 关系和属性签名（status/date/people）推断
  const anchoredKeys = new Set(items.filter((x) => x.cls.matched).map((x) => x.cls.dbKey));
  const coreTargets = ["一级领域", "二级领域", "我的项目", "我的任务", "我的笔记"];

  for (let round = 0; round < 2; round += 1) {
    for (const it of items) {
      if (it.cls.matched) continue;
      const props = it.rawDb.properties || {};
      const propTypes = new Set(Object.values(props).map((p) => p?.type));
      const targets = outEdges.get(it);
      const targetKeys = new Set([...targets].filter((t) => t.cls.matched).map((t) => t.cls.dbKey));
      const hasSelfRel = [...getDbRelationTargets(it.rawDb)].some((tid) => getDbIdentifiers(it.rawDb).has(tid));

      let bestCand = null;
      const tryCand = (dbKey, score, reason) => {
        if (anchoredKeys.has(dbKey) || !baseline.databases[dbKey]) return;
        if (!bestCand || score > bestCand.score) {
          bestCand = { dbKey, score, reason };
        }
      };

      // 我的任务：指向 我的项目，含 status + date（且不含 领域目标）
      if (targetKeys.has("我的项目") && (propTypes.has("status") || propTypes.has("select")) && propTypes.has("date")) {
        const s = 0.72 + (propTypes.has("people") ? 0.12 : 0) + (targetKeys.has("一级领域") ? 0.06 : 0);
        tryCand("我的任务", s, "relationTopology(4层链:任务→项目)");
      }
      // 我的项目：指向 二级领域，被 我的任务 指，含 status + date
      if (
        (targetKeys.has("二级领域") || targetKeys.has("我的任务")) &&
        (propTypes.has("status") || propTypes.has("select")) &&
        propTypes.has("date")
      ) {
        const s = 0.7 + (targetKeys.has("二级领域") ? 0.14 : 0) + (targetKeys.has("我的任务") ? 0.08 : 0);
        tryCand("我的项目", s, "relationTopology(4层链:项目↔二级领域/任务)");
      }
      // 二级领域：同时连接 一级领域 与 我的项目，通常无 status 列
      if (targetKeys.has("一级领域") && targetKeys.has("我的项目") && !propTypes.has("status")) {
        tryCand("二级领域", 0.88, "relationTopology(4层链:二级领域↔一级领域+项目)");
      }
      // 一级领域：连接 二级领域 + 我的笔记/我的任务，无 status 列且多 rich_text
      if (targetKeys.has("二级领域") && !propTypes.has("status")) {
        const rtCount = Object.values(props).filter((p) => p?.type === "rich_text").length;
        if (rtCount >= 2) {
          tryCand("一级领域", 0.86, "relationTopology(4层链:一级领域↔二级领域)");
        }
      }
      // 我的笔记：自引用 Relation（父级/子级/出链）+ 指向 我的项目
      if (hasSelfRel && targetKeys.has("我的项目") && propTypes.has("select")) {
        tryCand("我的笔记", 0.87, "relationTopology(自引用+关联项目→我的笔记)");
      }

      if (bestCand && bestCand.score >= 0.78 && coreTargets.includes(bestCand.dbKey)) {
        it.cls = {
          matched: true,
          dbKey: bestCand.dbKey,
          def: baseline.databases[bestCand.dbKey],
          title: it.cls.title,
          matchBy: bestCand.reason,
          confidence: Number(bestCand.score.toFixed(3))
        };
        anchoredKeys.add(bestCand.dbKey);
      }
    }
  }
}

// ============================================================================
// 别名优先级修复 + Relation 拓扑列绑定 + 同槽多列冲突检测 + 四维列评分
// ============================================================================

/**
 * 按别名优先级严格匹配属性（避免短别名遮蔽更具体的全称别名），
 * 并且支持通过 discovery 拓扑直接按 relation.data_source_id 绑定改名 Relation 列！
 */
export function findPropertyMatchInSchema(
  schemaProps,
  dbKey,
  canonicalField,
  baseline,
  fieldOverrides = null,
  { discovery = null, samplePages = null } = {}
) {
  const props = schemaProps || {};
  const overrideSpec = fieldOverrides?.[dbKey]?.[canonicalField];
  const fieldDef = baseline?.databases?.[dbKey]?.fields?.[canonicalField];

  // 支持 override 为 string、string[] 或 { merge: string[] }
  const overrideNames = [];
  if (typeof overrideSpec === "string" && overrideSpec.trim()) {
    overrideNames.push(overrideSpec.trim());
  } else if (Array.isArray(overrideSpec)) {
    for (const s of overrideSpec) if (typeof s === "string" && s.trim()) overrideNames.push(s.trim());
  } else if (overrideSpec && typeof overrideSpec === "object" && Array.isArray(overrideSpec.merge)) {
    for (const s of overrideSpec.merge) if (typeof s === "string" && s.trim()) overrideNames.push(s.trim());
  }

  const propEntries = Object.entries(props);
  const byTrimmed = new Map();
  const byNorm = new Map();
  for (const [k, v] of propEntries) {
    const tr = k.trim();
    if (!byTrimmed.has(tr)) byTrimmed.set(tr, { name: k, value: v });
    const nm = normalizeMatchText(k);
    if (!byNorm.has(nm)) byNorm.set(nm, { name: k, value: v });
  }

  // 1) 显式 fieldOverrides 优先
  for (const name of overrideNames) {
    const hit = byTrimmed.get(name.trim()) || byNorm.get(normalizeMatchText(name));
    if (hit) return { ...hit, confidence: 1.0, matchBy: "override" };
  }

  // 2) 按别名列表严格优先级匹配（精确 trim 优先，再规范化）
  const aliases = fieldDef?.aliases ? [canonicalField, ...fieldDef.aliases] : [canonicalField];
  for (const alias of aliases) {
    const hit = byTrimmed.get(String(alias).trim());
    if (hit && isTypeCompatible(fieldDef?.type, hit.value?.type)) {
      return { ...hit, confidence: 1.0, matchBy: "exact-alias" };
    }
  }
  for (const alias of aliases) {
    const hit = byNorm.get(normalizeMatchText(alias));
    if (hit && isTypeCompatible(fieldDef?.type, hit.value?.type)) {
      return { ...hit, confidence: 0.96, matchBy: "norm-alias" };
    }
  }

  // 3) 信号 C：Relation 列按目标 data_source_id / database_id 拓扑直接绑定（无视列名任意改写！）
  if (fieldDef?.type === "relation" && fieldDef.relationTarget && discovery?.migratableMap) {
    const targetDbs = discovery.migratableMap[fieldDef.relationTarget] || [];
    const targetIds = new Set();
    for (const td of targetDbs) {
      if (td.id) targetIds.add(td.id);
      if (td.databaseId) targetIds.add(td.databaseId);
    }
    if (targetIds.size > 0) {
      // 运行时 page.properties 的 relation 值为数组 [{id}]，需从 discovery.migratableMap[dbKey] 查 schema 目标库 ID
      const sourceSchemaProps = new Map();
      const sourceSchemaById = new Map();
      for (const sd of discovery.migratableMap[dbKey] || []) {
        for (const [sk, sv] of Object.entries(sd?.properties || {})) {
          if (sv?.type === "relation" && sv.relation) {
            sourceSchemaProps.set(sk, sv.relation);
            sourceSchemaProps.set(sk.trim(), sv.relation);
            if (sv.id) sourceSchemaById.set(sv.id, sv.relation);
          }
        }
      }
      const relCandidates = propEntries.filter(([k, v]) => {
        if (v?.type !== "relation" || !v.relation) return false;
        const relMeta = Array.isArray(v.relation)
          ? sourceSchemaProps.get(k) || sourceSchemaProps.get(k.trim()) || (v.id ? sourceSchemaById.get(v.id) : null)
          : v.relation;
        if (!relMeta || typeof relMeta !== "object") return false;
        return (
          (relMeta.data_source_id && targetIds.has(relMeta.data_source_id)) ||
          (relMeta.database_id && targetIds.has(relMeta.database_id))
        );
      });
      if (relCandidates.length === 1) {
        return {
          name: relCandidates[0][0],
          value: relCandidates[0][1],
          confidence: 0.94,
          matchBy: `relation-topology(${fieldDef.relationTarget})`
        };
      }
      if (relCandidates.length > 1) {
        // 多条指向同库的 Relation（如父级/子级/出链），再用名称相似度消歧
        let bestRel = null;
        const expanded = expandAliasesWithSynonyms(canonicalField, aliases);
        for (const [k, v] of relCandidates) {
          let sim = 0;
          for (const a of expanded) sim = Math.max(sim, diceSimilarity(k, a));
          if (!bestRel || sim > bestRel.sim) bestRel = { name: k, value: v, sim };
        }
        if (bestRel && bestRel.sim >= 0.45) {
          return {
            name: bestRel.name,
            value: bestRel.value,
            confidence: Number((0.7 + bestRel.sim * 0.25).toFixed(3)),
            matchBy: `relation-topology+name(${fieldDef.relationTarget})`
          };
        }
      }
    }
  }

  // 4) title 字段兜底
  if (fieldDef?.type === "title") {
    for (const [k, v] of propEntries) {
      if (v?.type === "title") return { name: k, value: v, confidence: 0.98, matchBy: "title-fallback" };
    }
  }

  // 5) 信号 A + B + D 融合高置信/中置信匹配（仅在开启样本或高模糊匹配时自动绑定，避免乱配）
  if (fieldDef?.type) {
    const expanded = expandAliasesWithSynonyms(canonicalField, aliases);
    let best = null;
    let secondBestScore = 0;
    for (const [k, v] of propEntries) {
      if (!isTypeCompatible(fieldDef.type, v?.type)) continue;
      let sigA = 0;
      for (const a of expanded) sigA = Math.max(sigA, diceSimilarity(k, a));
      const sigB = v?.type === fieldDef.type ? 1.0 : 0.7;
      const sigD = samplePages ? scoreSampleDistribution(canonicalField, k, samplePages) : 0;
      const score = samplePages ? sigA * 0.5 + sigB * 0.25 + sigD * 0.25 : sigA * 0.6 + sigB * 0.22;
      if (!best || score > best.score) {
        if (best) secondBestScore = Math.max(secondBestScore, best.score);
        best = { name: k, value: v, score, sigA, sigB, sigD };
      } else {
        secondBestScore = Math.max(secondBestScore, score);
      }
    }
    if (best && best.score >= 0.85 && best.score - secondBestScore >= 0.15) {
      return {
        name: best.name,
        value: best.value,
        confidence: Number(best.score.toFixed(3)),
        matchBy: "fourDim-auto"
      };
    }
    if (best && best.score >= 0.55) {
      return {
        name: best.name,
        value: best.value,
        confidence: Number(best.score.toFixed(3)),
        matchBy: "fourDim-medium",
        needsConfirmation: true
      };
    }
  }

  return null;
}

export function findPropertyInSchema(schemaProps, dbKey, canonicalField, baseline, fieldOverrides = null, opts = {}) {
  const hit = findPropertyMatchInSchema(schemaProps, dbKey, canonicalField, baseline, fieldOverrides, opts);
  return hit ? hit.value : null;
}

/**
 * 找出同一逻辑槽位命中的所有候选列（用于同槽多列冲突检测与双备注智能去重合并！）
 */
export function findAllMatchingProperties(schemaProps, dbKey, canonicalField, baseline, fieldOverrides = null) {
  const props = schemaProps || {};
  const overrideSpec = fieldOverrides?.[dbKey]?.[canonicalField];
  const fieldDef = baseline?.databases?.[dbKey]?.fields?.[canonicalField];

  const matched = [];
  const seenNames = new Set();

  const tryAdd = (propName, propVal) => {
    if (!propVal || seenNames.has(propName)) return;
    seenNames.add(propName);
    matched.push({ name: propName, value: propVal });
  };

  // 如果显式指定了 merge 列表或单列覆盖，严格按用户配置顺序读取
  if (overrideSpec && typeof overrideSpec === "object" && Array.isArray(overrideSpec.merge)) {
    for (const targetName of overrideSpec.merge) {
      for (const [k, v] of Object.entries(props)) {
        if (k.trim() === targetName.trim() || normalizeMatchText(k) === normalizeMatchText(targetName)) {
          tryAdd(k, v);
        }
      }
    }
    if (matched.length > 0) return matched;
  } else if (Array.isArray(overrideSpec)) {
    for (const targetName of overrideSpec) {
      for (const [k, v] of Object.entries(props)) {
        if (k.trim() === String(targetName).trim() || normalizeMatchText(k) === normalizeMatchText(targetName)) {
          tryAdd(k, v);
        }
      }
    }
    if (matched.length > 0) return matched;
  } else if (typeof overrideSpec === "string" && overrideSpec.trim()) {
    for (const [k, v] of Object.entries(props)) {
      if (k.trim() === overrideSpec.trim() || normalizeMatchText(k) === normalizeMatchText(overrideSpec)) {
        tryAdd(k, v);
      }
    }
    if (matched.length > 0) return matched;
  }

  // 按别名顺序收集所有兼容类型的命中列（如 "备注" 与 "备注 / 下一步做什么" 全部收集）
  const aliases = fieldDef?.aliases ? [canonicalField, ...fieldDef.aliases] : [canonicalField];
  for (const alias of aliases) {
    const normA = normalizeMatchText(alias);
    for (const [k, v] of Object.entries(props)) {
      if (!isTypeCompatible(fieldDef?.type, v?.type)) continue;
      if (k.trim() === String(alias).trim() || normalizeMatchText(k) === normA) {
        tryAdd(k, v);
      }
    }
  }
  return matched;
}

/**
 * 智能去重合并多列富文本（彻底解决 我的任务 275 条「备注 / 下一步做什么」被「备注」遮蔽问题）
 */
export function extractMergedRichText(page, dbKey, canonicalField, baseline, fieldOverrides = null) {
  const matches = findAllMatchingProperties(page?.properties, dbKey, canonicalField, baseline, fieldOverrides);
  if (matches.length === 0) return { text: "", mergedColumns: [], hadMultiNonEmpty: false };

  const rawParts = [];
  const usedCols = [];
  for (const { name, value } of matches) {
    let txt = "";
    if (value?.type === "rich_text" && Array.isArray(value.rich_text)) {
      txt = value.rich_text.map((s) => s?.plain_text ?? s?.text?.content ?? "").join("").trim();
    } else if (value?.type === "title" && Array.isArray(value.title)) {
      txt = value.title.map((s) => s?.plain_text ?? s?.text?.content ?? "").join("").trim();
    }
    if (txt) {
      rawParts.push(txt);
      usedCols.push(name.trim());
    }
  }

  if (rawParts.length === 0) return { text: "", mergedColumns: [], hadMultiNonEmpty: false };
  if (rawParts.length === 1) return { text: rawParts[0], mergedColumns: usedCols, hadMultiNonEmpty: false };

  // 智能去重：完全相同或互为子串时保留更完整的一条，不同内容用「；」拼接
  const kept = [];
  for (const part of rawParts) {
    const normPart = part.replace(/\s+/g, " ").trim();
    let replacedOrDup = false;
    for (let i = 0; i < kept.length; i += 1) {
      const normExisting = kept[i].replace(/\s+/g, " ").trim();
      if (normExisting === normPart || normExisting.includes(normPart)) {
        replacedOrDup = true;
        break;
      }
      if (normPart.includes(normExisting)) {
        kept[i] = part;
        replacedOrDup = true;
        break;
      }
    }
    if (!replacedOrDup) kept.push(part);
  }

  return {
    text: kept.join("；"),
    mergedColumns: usedCols,
    hadMultiNonEmpty: rawParts.length >= 2
  };
}

/**
 * Step 0 增强列体检：中置信改名列推荐 + 同槽多列冲突检测 + 一键确认建议（未映射自定义列按规则安全忽略）
 */
export function auditDatabaseColumnsV3(rawDb, dbKey, baseline, keyColumnChecks, fieldOverrides = null, { discovery = null } = {}) {
  const checks = keyColumnChecks[dbKey] || [];
  const props = rawDb?.properties || {};
  const dbTitle = extractPlainTitle(rawDb) || dbKey;
  const warnings = [];
  const conflictHints = [];
  const suggestedOverrides = {};

  for (const chk of checks) {
    const allMatches = findAllMatchingProperties(props, dbKey, chk.field, baseline, fieldOverrides);
    const primary = findPropertyMatchInSchema(props, dbKey, chk.field, baseline, fieldOverrides, { discovery });

    if (!primary || primary.needsConfirmation) {
      const candidates = Object.entries(props)
        .filter(([, def]) => isTypeCompatible(chk.type, def?.type))
        .map(([name]) => ({ name: name.trim(), sim: diceSimilarity(name, chk.field) }))
        .sort((a, b) => b.sim - a.sim)
        .slice(0, 5);
      const candNames = candidates.map((c) => `「${c.name}」`);
      const candText = candNames.length > 0 ? `；库内同类型候选列：${candNames.join("、")}` : "";
      const recHint = primary?.needsConfirmation
        ? `（四维引擎推荐「${primary.name.trim()}」，置信度 ${Math.round(primary.confidence * 100)}%，确认后可用 --field-map 锁定）`
        : "";
      warnings.push(`《${dbTitle}》未匹配到关键列「${chk.field}」（用途：${chk.purpose}）${candText}${recHint}`);
    } else if (primary.confidence < 0.85 && primary.matchBy !== "override") {
      warnings.push(
        `《${dbTitle}》将改名列「${primary.name.trim()}」自动对应到「${chk.purpose}」（置信度 ${Math.round(primary.confidence * 100)}%），如有误请指正`
      );
    }

    // 同槽多列冲突检测（如 我的任务 同时有 备注 与 备注 / 下一步做什么）
    if (chk.type === "rich_text" && allMatches.length >= 2) {
      const colNames = allMatches.map((m) => m.name.trim());
      conflictHints.push(
        `《${dbTitle}》发现同用途多列 ${colNames.map((n) => `「${n}」`).join(" + ")}，已默认自动去重合并写入「${chk.purpose}」（无需担心遮蔽丢数据）`
      );
      if (!suggestedOverrides[dbKey]) suggestedOverrides[dbKey] = {};
      suggestedOverrides[dbKey][chk.field] = { merge: colNames };
    }
  }

  return { warnings, conflictHints, suggestedOverrides };
}

// ============================================================================
// 全局跨核心模块 Basename 查重消歧（消灭 6 组跨目录同名 → 15 条短链歧义）
// ============================================================================

const CORE_VAULT_FOLDERS = ["领域", "项目", "任务", "笔记", "信息", "Inbox"];

/**
 * 扫描当前库中已存在的核心模块 .md 文件 basename → notion_id/relPath 映射
 */
export function buildGlobalBasenameIndex(vaultPath, state) {
  const index = new Map(); // lowerBasename -> { notionId, relPath, title }

  const register = (title, notionId, relPath) => {
    if (!title) return;
    const key = title.toLowerCase();
    if (!index.has(key)) {
      index.set(key, { notionId: notionId || null, relPath: relPath || null, title });
    }
  };

  for (const [nid, entry] of Object.entries(state?.notionIdMap || {})) {
    if (entry?.title && entry?.relPath) {
      register(entry.title, nid, entry.relPath);
    }
  }

  const walk = (absDir) => {
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(absDir, ent.name);
      if (ent.isDirectory()) {
        walk(full);
      } else if (ent.isFile() && ent.name.endsWith(".md")) {
        const rel = path.relative(vaultPath, full).split(path.sep).join("/");
        // 跳过领域 4 个成员视图页与系统内置说明页
        if (/^领域\/[^/]+\/.+ - 关联(笔记|任务|项目|剪藏)\.md$/.test(rel)) continue;
        if (/^笔记\/(Ask|Exp|How|Idea|Log|Ref)\/什么是 /.test(rel) || rel === "信息/README.md") continue;
        const base = path.posix.basename(rel, ".md");
        const key = base.toLowerCase();
        if (!index.has(key)) {
          let nid = null;
          try {
            const head = fs.readFileSync(full, "utf8").slice(0, 1200);
            const m = /^notion_id:\s*["']?([0-9a-f-]+)["']?\s*$/m.exec(head);
            if (m) nid = m[1];
          } catch {
            // ignore
          }
          register(base, nid, rel);
        }
      }
    }
  };

  for (const root of CORE_VAULT_FOLDERS) {
    walk(path.join(vaultPath, root));
  }

  return index;
}

/**
 * 跨核心模块全局 basename 查重分配目标路径
 */
export function allocateTargetPathGlobal({
  notionId,
  folder,
  desiredTitle,
  state,
  plannedPaths,
  plannedBasenames,
  vaultPath,
  parseSimpleFrontmatter
}) {
  const prev = state.notionIdMap?.[notionId];
  if (prev && prev.relPath) {
    const prevFolder = path.posix.dirname(prev.relPath);
    if (prevFolder === folder) {
      plannedPaths.add(prev.relPath);
      if (plannedBasenames) {
        plannedBasenames.set(prev.title.toLowerCase(), { notionId, relPath: prev.relPath, title: prev.title });
      }
      return { title: prev.title, relPath: prev.relPath, existedById: true, disambiguated: false };
    }
  }

  const isConflict = (candidateTitle, rp) => {
    if (plannedPaths.has(rp)) return true;

    // 1) 全局跨目录 basename 查重（核心修复：消灭跨目录同名短链歧义！）
    if (plannedBasenames) {
      const existing = plannedBasenames.get(candidateTitle.toLowerCase());
      if (existing && existing.notionId !== notionId) {
        return true;
      }
    }

    // 2) 同路径磁盘检查
    const abs = path.join(vaultPath, rp);
    if (!fs.existsSync(abs)) return false;
    try {
      const parsed = parseSimpleFrontmatter(fs.readFileSync(abs, "utf8"));
      if (parsed.data?.notion_id === notionId) return false;
    } catch {
      // treat as conflict
    }
    return true;
  };

  let candidateTitle = desiredTitle;
  let relPath = `${folder}/${candidateTitle}.md`;
  let disambiguated = false;

  if (isConflict(candidateTitle, relPath)) {
    disambiguated = true;
    const shortId = String(notionId || "dup").replace(/-/g, "").slice(0, 6);
    candidateTitle = `${desiredTitle}-${shortId}`;
    relPath = `${folder}/${candidateTitle}.md`;
    let seq = 2;
    while (isConflict(candidateTitle, relPath)) {
      candidateTitle = `${desiredTitle}-${shortId}-${seq}`;
      relPath = `${folder}/${candidateTitle}.md`;
      seq += 1;
    }
  }

  plannedPaths.add(relPath);
  if (plannedBasenames) {
    plannedBasenames.set(candidateTitle.toLowerCase(), { notionId, relPath, title: candidateTitle });
  }
  return { title: candidateTitle, relPath, existedById: false, disambiguated };
}

// ============================================================================
// 周期笔记识别增强（补齐关键词前置正则：周复盘 YYYY-M-D 等，自动对齐周一）
// ============================================================================

function formatDateKey(date) {
  const y = String(date.getFullYear()).padStart(4, "0");
  const m = String(date.getMonth() + 1).padStart(2, "0");
  const d = String(date.getDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function parseYmd(str) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(String(str || ""))) return null;
  const [y, m, d] = str.split("-").map(Number);
  const dt = new Date(y, m - 1, d);
  return formatDateKey(dt) === str ? dt : null;
}

function isoWeekStart(date) {
  const dt = new Date(date.getFullYear(), date.getMonth(), date.getDate());
  const day = dt.getDay();
  const diff = day === 0 ? -6 : 1 - day;
  dt.setDate(dt.getDate() + diff);
  return dt;
}

function isoWeekStartFromYearWeek(year, week) {
  const jan4 = new Date(year, 0, 4);
  const w1Monday = isoWeekStart(jan4);
  w1Monday.setDate(w1Monday.getDate() + (week - 1) * 7);
  return w1Monday;
}

export function detectPeriodicNoteV3(title, createdDateFallback) {
  const t = String(title ?? "").trim();

  // --- 日笔记（日期前置 + 关键词前置）---
  const dayA = /^(\d{4})[-./](\d{1,2})[-./](\d{1,2})(?:\s*[-·]\s*(?:日笔记|日记|复盘|Daily))?$/i.exec(t);
  const dayB = /^(?:(\d{4})(\d{2})(\d{2})|(\d{4})[-./](\d{1,2})[-./](\d{1,2})).*?(日笔记|日记|日复盘)/u.exec(t);
  const dayPrefix = /^(?:日笔记|日记|日复盘|Daily)\s*[-·:：\s]*(\d{4})[-./](\d{1,2})[-./](\d{1,2})/iu.exec(t);
  if (dayB) {
    const y = dayB[1] || dayB[4];
    const m = String(dayB[2] || dayB[5]).padStart(2, "0");
    const d = String(dayB[3] || dayB[6]).padStart(2, "0");
    const dt = parseYmd(`${y}-${m}-${d}`);
    if (dt) return { kind: "日", startDate: formatDateKey(dt) };
  }
  if (dayA && /(日笔记|日记|Daily)/i.test(t)) {
    const dt = parseYmd(`${dayA[1]}-${String(dayA[2]).padStart(2, "0")}-${String(dayA[3]).padStart(2, "0")}`);
    if (dt) return { kind: "日", startDate: formatDateKey(dt) };
  }
  if (dayPrefix) {
    const dt = parseYmd(`${dayPrefix[1]}-${String(dayPrefix[2]).padStart(2, "0")}-${String(dayPrefix[3]).padStart(2, "0")}`);
    if (dt) return { kind: "日", startDate: formatDateKey(dt) };
  }

  // --- 周笔记（日期前置 + 关键词前置：周复盘 YYYY-M-D 自动对齐该周周一！）---
  const weekA = /^(\d{4})(?:-\d{2})?-W(\d{1,2})\s*(?:[-·]\s*)?(?:周笔记|周复盘|周报|Weekly)?/i.exec(t);
  const weekB = /^(\d{4})年?第?(\d{1,2})周(?:笔记|复盘|总结|周报)/u.exec(t);
  const weekPrefixDate = /^(?:周复盘|周笔记|周报|周总结|Weekly)\s*[-·:：\s]*(\d{4})[-./](\d{1,2})[-./](\d{1,2})/iu.exec(t);
  const weekPrefixIso = /^(?:周复盘|周笔记|周报|Weekly)\s*[-·:：\s]*(\d{4})(?:-\d{2})?-W(\d{1,2})/iu.exec(t);
  if (weekA && /(周笔记|周复盘|周报|Weekly|-W\d{2})/i.test(t)) {
    const w = Number(weekA[2]);
    if (w >= 1 && w <= 53) {
      return { kind: "周", startDate: formatDateKey(isoWeekStartFromYearWeek(Number(weekA[1]), w)) };
    }
  }
  if (weekB) {
    const w = Number(weekB[2]);
    if (w >= 1 && w <= 53) {
      return { kind: "周", startDate: formatDateKey(isoWeekStartFromYearWeek(Number(weekB[1]), w)) };
    }
  }
  if (weekPrefixDate) {
    const dt = parseYmd(
      `${weekPrefixDate[1]}-${String(weekPrefixDate[2]).padStart(2, "0")}-${String(weekPrefixDate[3]).padStart(2, "0")}`
    );
    if (dt) {
      return { kind: "周", startDate: formatDateKey(isoWeekStart(dt)) };
    }
  }
  if (weekPrefixIso) {
    const w = Number(weekPrefixIso[2]);
    if (w >= 1 && w <= 53) {
      return { kind: "周", startDate: formatDateKey(isoWeekStartFromYearWeek(Number(weekPrefixIso[1]), w)) };
    }
  }

  // --- 月笔记（日期前置 + 关键词前置）---
  const monthA = /^(\d{4})[-.](\d{1,2})\s*(?:[-·]\s*)?(?:月笔记|月复盘|月度复盘|月报)/u.exec(t);
  const monthB = /^(\d{4})年(\d{1,2})月(?:笔记|复盘|总结|月报)/u.exec(t);
  const monthPrefix = /^(?:月笔记|月复盘|月度复盘|月报|Monthly)\s*[-·:：\s]*(\d{4})[-./年](\d{1,2})/iu.exec(t);
  const mMatch = monthA || monthB || monthPrefix;
  if (mMatch) {
    const mo = Number(mMatch[2]);
    if (mo >= 1 && mo <= 12) {
      return { kind: "月", startDate: `${mMatch[1]}-${String(mo).padStart(2, "0")}-01` };
    }
  }

  // --- 季笔记（日期前置 + 关键词前置）---
  const qA = /^(\d{4})[- ]?Q([1-4])\s*(?:[-·]\s*)?(?:季笔记|季复盘|季度复盘|季报)?/i.exec(t);
  const qB = /^(\d{4})年?第?([1-4])季度(?:笔记|复盘|总结)/u.exec(t);
  const qPrefix = /^(?:季笔记|季复盘|季度复盘|季报|Quarterly)\s*[-·:：\s]*(\d{4})[- ]?Q([1-4])/iu.exec(t);
  const qMatch = qA || qB || qPrefix;
  if (qMatch && /(Q[1-4]|季度|季笔记|季复盘|季报)/i.test(t)) {
    const q = Number(qMatch[2]);
    const startMonth = String((q - 1) * 3 + 1).padStart(2, "0");
    return { kind: "季", startDate: `${qMatch[1]}-${startMonth}-01` };
  }

  // --- 年笔记（日期前置 + 关键词前置）---
  const yA = /^(\d{4})\s*(?:[-·]\s*)?(?:年笔记|年复盘|年度复盘|年终总结)/u.exec(t);
  const yB = /^(\d{4})年(?:度)?(?:笔记|复盘|总结)/u.exec(t);
  const yPrefix = /^(?:年笔记|年复盘|年度复盘|年终总结|Yearly)\s*[-·:：\s]*(\d{4})/iu.exec(t);
  const yMatch = yA || yB || yPrefix;
  if (yMatch) {
    return { kind: "年", startDate: `${yMatch[1]}-01-01` };
  }

  void createdDateFallback;
  return null;
}
