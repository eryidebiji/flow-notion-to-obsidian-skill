#!/usr/bin/env node
/**
 * flow-notion-to-obsidian — FLO.W Notion -> FLO.W Obsidian 1.0.40+ 渐进式纯只读迁移工具
 *
 * 设计铁律：
 * 1. 零第三方运行时依赖（仅使用 Node.js 内置模块与 scripts/lib/* 零依赖 ES 模块，代理下载调用系统 curl 参数数组）。
 * 2. 100% 纯只读调用 Notion（HTTP/2 Keep-Alive 长连接或 --transport cli 降级模式），强制只读白名单拦截。
 * 3. 代码中严禁任何写入、修改、移除 Notion 对象的调用。
 * 4. 严禁打印或落盘任何 Token 明文；内存安全复用本机 ntn 登录态或 NOTION_API_TOKEN / <vault>/.flow-migration/.env。
 * 5. 默认锁定 Notion-Version: 2026-12-01，显式传 filter_properties、archive_status: "all"、万行分窗与 Relation > 25 补拉。
 * 6. 四阶段确定性 AST 正文转换管线 + 魔数/MIME 双门禁 12 并发异步附件管线 + 四维融合改名库识别 + 三态完整性校验。
 */

import { spawnSync } from "node:child_process";
import crypto from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import {
  buildKnownDatabaseIdSet,
  extractNotionIdFromUrl,
  protectRegions,
  renderNotionMarkdownAsync,
  restoreRegions
} from "./lib/ast-renderer.mjs";
import {
  AssetDownloadManager,
  getUrlHostname,
  isExternalVideoPageUrl,
  isS3OrRefreshableUrl,
  makePendingAssetComment as makePendingAssetCommentV3,
  makePendingAssetId as makePendingAssetIdV3,
  mediaKindFromTag,
  stripUrlQuery as stripAssetUrlQuery
} from "./lib/asset-pipeline.mjs";
import {
  NotionHttp2Transport,
  assertReadOnlyApiCall as assertReadOnlyApiCallV3,
  compareNotionIdentities,
  extractNotionIdentity,
  hasProxyEnv as hasProxyEnvHttp,
  resolveLocalNtnTokenInMemory
} from "./lib/http-client.mjs";
import {
  allocateTargetPathGlobal,
  auditDatabaseColumnsV3,
  buildGlobalBasenameIndex,
  classifyDatabasesFourDim,
  detectPeriodicNoteV3,
  extractMergedRichText,
  findPropertyInSchema as findPropertyInSchemaV3,
  findPropertyMatchInSchema
} from "./lib/schema-engine.mjs";
import { aggregateVerifyRuleCounts, printVerifyVerdictBlockV3, runVerifyV3 } from "./lib/verify-v3.mjs";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const BASELINE_PATH = path.resolve(__dirname, "../references/notion-schema-baseline.json");

const TOOL_VERSION = "0.0.5";
const FEEDBACK_GITHUB_REPO = "eryidebiji/flow-core-issues";
const FEEDBACK_GITHUB_URL = "https://github.com/eryidebiji/flow-core-issues";
const FEEDBACK_FEISHU_FORM_URL = "https://h9ttbgjzk5.feishu.cn/share/base/shrcn8nGhIy6nWVRHPxQq8dheuf";
const FEEDBACK_TITLE_PREFIX = "[迁移]";
const FEEDBACK_MAX_PREFILL_URL_LENGTH = 6000;
const FEEDBACK_KIND_META = {
  bug: { label: "bug", zh: "问题反馈" },
  feature: { label: "feature", zh: "功能建议" }
};
const FEEDBACK_CHANNELS = new Set(["auto", "github", "feishu"]);
const FEEDBACK_STAGE_LABELS = {
  env: "装环境与 ntn 登录",
  doctor: "体检与盘点清单",
  run: "搬运中（含限流或断网）",
  verify: "终检红黄灯或开库",
  assets: "补图或撤回",
  other: "其他或功能建议"
};
const FEEDBACK_ISSUE_TYPE_LABELS = {
  error: "迁移报错或卡住",
  deviation: "搬完偏差或红黄灯",
  env: "环境安装与登录问题",
  feature: "功能或体验建议"
};
const FEEDBACK_CLIENTS = new Set(["workbuddy", "codex", "claudian", "claude-code", "cursor", "cli", "other"]);
const PUBLIC_ASSET_DOMAIN_WHITELIST = new Set([
  "mmbiz.qpic.cn",
  "cdn.sspai.com",
  "picx.zhimg.com",
  "pic1.zhimg.com",
  "pic2.zhimg.com",
  "pic3.zhimg.com",
  "pic4.zhimg.com",
  "pbs.twimg.com",
  "raw.githubusercontent.com",
  "user-images.githubusercontent.com",
  "i0.hdslb.com",
  "i1.hdslb.com",
  "i2.hdslb.com"
]);
const STANDARD_CORE_DB_KEYS = new Set([
  "一级领域",
  "二级领域",
  "我的项目",
  "我的任务",
  "我的笔记",
  "笔记速录",
  "里程碑",
  "重要事件",
  "选题管理",
  "信息港口",
  "摘录管理",
  "来源索引",
  "书单分类"
]);
const NOTION_API_VERSION = process.env.NOTION_API_VERSION || "2026-12-01";
const MIN_NODE_MAJOR = 18;
const STATE_DIR_NAME = ".flow-migration";
const STATE_FILE_NAME = "state.json";
const ENV_FILE_NAME = ".env";
const CACHE_DIR_NAME = "cache";
const LOGS_DIR_NAME = "logs";
const S3_CACHE_TTL_MS = 45 * 60 * 1000; // 45 分钟，避免 1h S3 签名链接在缓存中过期
const RUN_ALL_LIST_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // run-all 中断续跑复用 24h 内列表缓存
const DRY_RUN_TEMP_CACHE_TTL_MS = 30 * 60 * 1000; // Step 0 / dry-run 预演缓存直复用 TTL 30 分钟
const CHECKPOINT_PAGE_INTERVAL = 20; // 每 20 页节流落盘 state.json
const CHECKPOINT_TIME_INTERVAL_MS = 5_000; // 或每 5 秒节流落盘 state.json
const MAX_STDOUT_LIST_ITEMS = 10;
const AUXILIARY_SOURCE_DBS = new Set(["来源索引", "书单分类", "摘录管理"]);
let _tmpWriteSeq = 0;

const EXPECTED_23_BASES = [
  "主页/任务总览.base",
  "主页/信息总览.base",
  "主页/数据库集.base",
  "主页/白板总览.base",
  "主页/笔记总览.base",
  "主页/项目总览.base",
  "主页/领域总览.base",
  "任务/全部 Doing.base",
  "任务/已完成/全部 Done.base",
  "任务/待处理/全部 Todo.base",
  "信息/全部 Doing.base",
  "信息/已完成/全部 Done.base",
  "信息/待处理/全部 Todo.base",
  "笔记/Ask/全部 Ask.base",
  "笔记/Exp/全部 Exp.base",
  "笔记/How/全部 How.base",
  "笔记/Idea/全部 Idea.base",
  "笔记/Log/全部 Log.base",
  "笔记/Ref/全部 Ref.base",
  "笔记/全部笔记.base",
  "项目/全部 Doing.base",
  "项目/已完成/全部 Done.base",
  "项目/待处理/全部 Todo.base"
];

const STEP_META = [
  { step: 0, key: "discover", name: "工作区与目标库只读盘点" },
  { step: 1, key: "areas", name: "一级领域（Area 工作区 + 4 关联视图页）" },
  { step: 2, key: "topic-projects", name: "二级领域（转为专题 Project）" },
  { step: 3, key: "projects", name: "我的项目（Project）" },
  { step: 4, key: "tasks", name: "我的任务（Task）" },
  { step: 5, key: "notes", name: "我的笔记 / 笔记速录 / 里程碑 / 选题管理" },
  { step: 6, key: "info", name: "信息港口（合并摘录 / 压平来源与书单 / 封面去重下载）" }
];

const STEP_KEY_TO_NUM = new Map(STEP_META.map((s) => [s.key, s.step]));

// 严格只读白名单：只允许 GET 读取与 Notion 官方只读查询 POST
const ALLOWED_READONLY_GET = [
  /^\/v1\/users\/me$/,
  /^\/v1\/databases\/[a-zA-Z0-9-]+$/,
  /^\/v1\/data_sources\/[a-zA-Z0-9-]+$/,
  /^\/v1\/pages\/[a-zA-Z0-9-]+$/,
  /^\/v1\/pages\/[a-zA-Z0-9-]+\/markdown$/,
  /^\/v1\/pages\/[a-zA-Z0-9-]+\/properties\/[^/?#]+$/,
  /^\/v1\/blocks\/[a-zA-Z0-9-]+$/,
  /^\/v1\/blocks\/[a-zA-Z0-9-]+\/children$/
];

const ALLOWED_READONLY_POST = [
  /^\/v1\/data_sources\/[a-zA-Z0-9-]+\/query$/,
  /^\/v1\/databases\/[a-zA-Z0-9-]+\/query$/
];

const BUILTIN_VAULT_FILES = new Set([
  "入门教程.md",
  "交流答疑.md",
  "信息/README.md",
  "笔记/Ask/什么是 Ask.md",
  "笔记/Exp/什么是 Exp.md",
  "笔记/How/什么是 How.md",
  "笔记/Idea/什么是 Idea.md",
  "笔记/Log/什么是 Log.md",
  "笔记/Ref/什么是 Ref.md"
]);

const FORBIDDEN_LEGACY_FIELDS = ["主项目", "子项目", "父任务", "子任务"];
const INFO_FORBIDDEN_RELATION_FIELDS = ["关联项目", "关联领域", "关联任务", "关联笔记"];

// 核心库关键列体检规则（Step 0 发现改名列时主动提示）
const KEY_COLUMN_CHECKS = {
  一级领域: [
    { field: "一级领域", type: "title", purpose: "领域名称" },
    { field: "领域目标", type: "rich_text", purpose: "领域目标" }
  ],
  二级领域: [
    { field: "二级领域", type: "title", purpose: "二级领域名称" },
    { field: "FLO.W - 一级领域", type: "relation", purpose: "关联一级领域" }
  ],
  我的项目: [
    { field: "Name", type: "title", purpose: "项目名称" },
    { field: "状态", type: "status", purpose: "项目状态" },
    { field: "FLO.W - 二级领域 DB", type: "relation", purpose: "所属二级领域" }
  ],
  我的任务: [
    { field: "任务", type: "title", purpose: "任务名称" },
    { field: "状态", type: "status", purpose: "任务状态（进行中/待办/已完成）" },
    { field: "关联项目", type: "relation", purpose: "关联项目" },
    { field: "排期", type: "date", purpose: "任务排期" },
    { field: "下一步做什么？", type: "rich_text", purpose: "备注" }
  ],
  我的笔记: [
    { field: "Name", type: "title", purpose: "笔记标题" },
    { field: "类型", type: "select", purpose: "笔记分类（Ask/Exp/How/Idea/Log/Ref）" },
    { field: "关联项目", type: "relation", purpose: "关联项目" }
  ],
  信息港口: [
    { field: "Name", type: "title", purpose: "信息标题" },
    { field: "阅读状态", type: "status", purpose: "阅读状态" },
    { field: "内容形式", type: "select", purpose: "内容载体（文章/书籍/视频等）" },
    { field: "出自", type: "relation", purpose: "作者/来源" }
  ],
  摘录管理: [
    { field: "名称", type: "title", purpose: "摘录内容" },
    { field: "关联来源", type: "relation", purpose: "关联书籍/信息条目" }
  ]
};

// ============================================================================
// CLI 帮助、参数解析与结构化摘要输出
// ============================================================================

function printHelp() {
  console.log(`FLO.W Notion → Obsidian 1.0.40 纯只读迁移工具（v${TOOL_VERSION} / API ${NOTION_API_VERSION}）

用法：
  node scripts/migrate.mjs <命令> [选项]

核心命令：
  --help, -h                                查看本中文帮助说明
  --version, -V                             查看当前工具版本号
  doctor   --vault <库路径> [--allow-non-empty]
                                            只读环境体检（Node / ntn / 鉴权与身份一致性 / 1.0.40 库与非空库检测，绝不写入目标库）
  status   --vault <库路径>                 查看当前迁移进度（含运行中实时进度，只读）
  discover --vault <库路径> --root-page <Notion根页面链接或ID> [--dry-run|--apply] [--resume] [--field-map <JSON>]
                                            第 0 步：锁定根页面并只读扫描其子树数据库，输出中文盘点与列体检报告
  run-all  --vault <库路径> [--root-page <Notion根页面链接或ID>] [--scope active|recent|all] [--allow-non-empty] [选项]
                                            一键单进程全跑（自动完成 Step 1–6 + 铁壁终检 verify，支持断点续跑、范围扩大补搬与按域熔断）
  step <1..6|别名> --vault <库路径> --dry-run|--apply [选项]
  run --step <1..6|别名> --vault <库路径> --dry-run|--apply [选项]
                                            分步模式：执行第 1–6 步迁移（强制先 --dry-run 预演，再 --apply 落盘）
  retry-assets --vault <库路径> [--step <1..6>]
                                            一键补下载之前因偶发超时而留位的封面/正文图片并原地替换（默认跳过已熔断外站域名）
  confirm  --vault <库路径> --step <0..6>   人工确认第 N 步无误，解锁第 N+1 步门禁
  rollback --vault <库路径> (--step <0..6>|--all)
                                            按第 N 步落盘清单精准撤回笔记与附件（--all 按 6→0 自动全撤回，绝不删用户原文件）
  verify   --vault <库路径>                 独立全量体检（校验 23 个 .base、关联领域直接双写覆盖率、源-目标独立对账、正向关联全覆盖与零 S3 残留）
  open-vault --vault <库路径> [--dry-run]   跨平台打开目标 Obsidian 笔记库（支持 macOS / Windows / Linux）
  cleanup  --vault <库路径> [--keep-receipt]
                                            搬完满意后一键清理隐藏的 .flow-migration 临时缓存与本机预演临时目录
  diagnose --vault <库路径>                 只读生成完全脱敏的排障摘要（无笔记标题、无私密路径、无 Token）
  feedback [--vault <库路径>] --title <简短标题> [--summary <问题描述>] [--kind bug|feature] [--channel auto|github|feishu] [--stage env|doctor|run|verify|assets|other] [--client workbuddy|codex|claudian|claude-code|cursor|cli|other] [--issue-type error|deviation|env|feature] [--submit --confirmed]
                                            生成脱敏反馈草稿（支持 GitHub Issue 预填链接与免登录飞书表单 8 题模板；默认仅预览，加 --submit --confirmed 且本机已登录 gh 才直发）

步骤编号与别名：
  0  discover        工作区只读盘点
  1  areas           一级领域（Area 本体 + 4 个关联视图页）
  2  topic-projects  二级领域 → 专题 Project（嵌入关联项目 Base）
  3  projects        我的项目（直接双写关联项目 + 关联领域）
  4  tasks           我的任务（默认 --scope active，可选 recent / all）
  5  notes           我的笔记（含周期笔记识别、Sub-items 展平）+ 笔记速录 + 里程碑 + 选题
  6  info            信息港口（合并摘录、压平来源与书单、统一关联字段、封面下载纯路径、1–5 评分）

常用选项：
  --vault <路径>                目标 FLO.W Obsidian 1.0.40 知识库路径
  --root-page <URL或32位ID>     discover 必填：锁定要迁移的 Notion FLO.W 根页面（或「核心数据」页），严格只扫描该子树
  --step <0..6|别名>            指定迁移/确认/回滚/补图的步骤
  --dry-run                     仅预演并输出中文报告（绝不拉正文与图片、绝不写入笔记）
  --apply                       实际落盘写入（需先完成同一步 --dry-run；默认检查 Obsidian 进程是否已关闭）
  --limit <N>                   小样本试迁：本轮最多处理 N 篇待迁页面，后续不带 --limit 自动从断点续搬
  --retry-failed                仅重试本步上次失败的页面（failedItems）
  --scope <active|recent|all>   第 4 步任务筛选范围（默认 active：仅 Doing + Todo）
  --since <YYYY-MM-DD>          配合 --scope recent 指定完成日期起点（默认近 90 天）
  --no-include-milestones       第 5 步跳过里程碑/重要事件库
  --no-include-topics           第 5 步跳过选题管理库
  --field-map <JSON>            自定义改名列映射覆盖，如 '{"我的任务":{"状态":"当前进度"}}'（支持 {"merge":["列A","列B"]}）
  --transport <auto|http2|cli>  传输模式：auto（默认，内存复用只读凭证走 HTTP/2 Keep-Alive）/ http2 / cli（降级纯 ntn 子进程）
  --include-permanent           retry-assets 时强制重试已标记不可恢复的永久 4xx 资源
  --skip-obsidian-check         跳过本机 Obsidian 运行进程检测（仅用于自动化测试）
  --allow-non-empty             明确允许迁入已有旧笔记的非空库（仅用于二次确认后）
  --all                         配合 rollback 使用：按 6→0 自动倒序全撤回
  --keep-receipt                配合 cleanup 使用：清理临时缓存后保留精简体检回执 verify-report.json
  --resume                      复用 <库>/.flow-migration/cache/ 中的未过期只读查询缓存
  --cli-hints                   在输出中附带 CLI 命令提示（默认关闭，避免在日常对话中暴露命令）
  --title <简短标题>            配合 feedback 使用：反馈标题（自动补充 [迁移] 前缀）
  --summary <问题描述>          配合 feedback 使用：简短现象描述或改进建议
  --kind <bug|feature>          配合 feedback 使用：反馈类型，默认 bug（对应 GitHub 标签 bug / feature）
  --channel <auto|github|feishu> 配合 feedback 使用：反馈通道，默认 auto（同时输出 GitHub 预填与飞书表单模板；feishu 仅走免登录飞书表单）
  --stage <env|doctor|run|verify|assets|other>
                                配合 feedback 使用：映射到飞书表单第 2 题「卡在哪个阶段」
  --client <workbuddy|codex|claudian|claude-code|cursor|cli|other>
                                标识当前 AI 工具，自动映射系统与工具组合
  --issue-type <error|deviation|env|feature>
                                配合 feedback 使用：映射到飞书表单第 1 题「反馈类型」
  --submit                      配合 feedback 使用：尝试经本机已登录 gh CLI 提交（必须同时传 --confirmed）
  --confirmed                   配合 feedback --submit 使用：确认用户已预览脱敏草稿并明确同意提交

退出码约定：
  0  全部成功（verify 时为 PASS_CLEAN：红=0 黄=0）
  2  门禁拦截（或 verify 时为 PASS_WITH_WARNINGS：红=0 黄>0）
  3  部分成功（已落盘并保存断点进度，存在失败页面或待补图片，可一键 --retry-failed / retry-assets）
  1  致命错误（verify 时为 FAIL：红>0，阻断收工与自动开库）
`);
}

function parseArgs(argv) {
  const result = {
    command: null,
    positional: [],
    vault: null,
    rootPage: null,
    step: null,
    dryRun: false,
    apply: false,
    limit: null,
    retryFailed: false,
    scope: "active",
    since: null,
    includeMilestones: true,
    includeTopics: true,
    resume: false,
    skipObsidianCheck: false,
    allowNonEmpty: false,
    all: false,
    keepReceipt: false,
    cliHints: false,
    transport: "auto",
    includePermanent: false,
    fieldMap: null,
    title: null,
    summary: null,
    kind: "bug",
    channel: "auto",
    stage: null,
    client: null,
    issueType: null,
    submit: false,
    confirmed: false,
    version: false,
    help: false
  };

  let i = 0;
  while (i < argv.length) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      result.help = true;
      i += 1;
    } else if (arg === "--version" || arg === "-V") {
      result.version = true;
      i += 1;
    } else if (arg === "--vault" || arg === "-v") {
      result.vault = argv[i + 1] ?? null;
      i += 2;
    } else if (arg.startsWith("--vault=")) {
      result.vault = arg.slice("--vault=".length);
      i += 1;
    } else if (arg === "--root-page") {
      result.rootPage = argv[i + 1] ?? null;
      i += 2;
    } else if (arg.startsWith("--root-page=")) {
      result.rootPage = arg.slice("--root-page=".length);
      i += 1;
    } else if (arg === "--step" || arg === "-s") {
      result.step = argv[i + 1] ?? null;
      i += 2;
    } else if (arg.startsWith("--step=")) {
      result.step = arg.slice("--step=".length);
      i += 1;
    } else if (arg === "--dry-run") {
      result.dryRun = true;
      i += 1;
    } else if (arg === "--apply") {
      result.apply = true;
      i += 1;
    } else if (arg === "--limit") {
      const n = Number(argv[i + 1]);
      if (!Number.isInteger(n) || n <= 0) throw new Error("--limit 必须为正整数");
      result.limit = n;
      i += 2;
    } else if (arg.startsWith("--limit=")) {
      const n = Number(arg.slice("--limit=".length));
      if (!Number.isInteger(n) || n <= 0) throw new Error("--limit 必须为正整数");
      result.limit = n;
      i += 1;
    } else if (arg === "--retry-failed") {
      result.retryFailed = true;
      i += 1;
    } else if (arg === "--scope") {
      result.scope = argv[i + 1] ?? "active";
      i += 2;
    } else if (arg.startsWith("--scope=")) {
      result.scope = arg.slice("--scope=".length);
      i += 1;
    } else if (arg === "--since") {
      result.since = argv[i + 1] ?? null;
      i += 2;
    } else if (arg.startsWith("--since=")) {
      result.since = arg.slice("--since=".length);
      i += 1;
    } else if (arg === "--no-include-milestones") {
      result.includeMilestones = false;
      i += 1;
    } else if (arg === "--no-include-topics") {
      result.includeTopics = false;
      i += 1;
    } else if (arg === "--resume") {
      result.resume = true;
      i += 1;
    } else if (arg === "--skip-obsidian-check") {
      result.skipObsidianCheck = true;
      i += 1;
    } else if (arg === "--allow-non-empty") {
      result.allowNonEmpty = true;
      i += 1;
    } else if (arg === "--all") {
      result.all = true;
      i += 1;
    } else if (arg === "--keep-receipt") {
      result.keepReceipt = true;
      i += 1;
    } else if (arg === "--cli-hints") {
      result.cliHints = true;
      i += 1;
    } else if (arg === "--include-permanent") {
      result.includePermanent = true;
      i += 1;
    } else if (arg === "--transport") {
      const val = String(argv[i + 1] ?? "auto").toLowerCase();
      if (!["auto", "http2", "cli"].includes(val)) throw new Error("--transport 仅支持 auto / http2 / cli");
      result.transport = val;
      i += 2;
    } else if (arg.startsWith("--transport=")) {
      const val = arg.slice("--transport=".length).toLowerCase();
      if (!["auto", "http2", "cli"].includes(val)) throw new Error("--transport 仅支持 auto / http2 / cli");
      result.transport = val;
      i += 1;
    } else if (arg === "--field-map") {
      try {
        result.fieldMap = JSON.parse(argv[i + 1] ?? "{}");
      } catch {
        throw new Error("--field-map 必须为合法 JSON 对象");
      }
      i += 2;
    } else if (arg.startsWith("--field-map=")) {
      try {
        result.fieldMap = JSON.parse(arg.slice("--field-map=".length));
      } catch {
        throw new Error("--field-map 必须为合法 JSON 对象");
      }
      i += 1;
    } else if (arg === "--title") {
      result.title = argv[i + 1] ?? null;
      i += 2;
    } else if (arg.startsWith("--title=")) {
      result.title = arg.slice("--title=".length);
      i += 1;
    } else if (arg === "--summary") {
      result.summary = argv[i + 1] ?? null;
      i += 2;
    } else if (arg.startsWith("--summary=")) {
      result.summary = arg.slice("--summary=".length);
      i += 1;
    } else if (arg === "--kind") {
      const val = String(argv[i + 1] ?? "bug").toLowerCase();
      if (!["bug", "feature"].includes(val)) throw new Error("--kind 仅支持 bug / feature");
      result.kind = val;
      i += 2;
    } else if (arg.startsWith("--kind=")) {
      const val = arg.slice("--kind=".length).toLowerCase();
      if (!["bug", "feature"].includes(val)) throw new Error("--kind 仅支持 bug / feature");
      result.kind = val;
      i += 1;
    } else if (arg === "--channel") {
      const val = String(argv[i + 1] ?? "auto").toLowerCase();
      if (!FEEDBACK_CHANNELS.has(val)) throw new Error("--channel 仅支持 auto / github / feishu");
      result.channel = val;
      i += 2;
    } else if (arg.startsWith("--channel=")) {
      const val = arg.slice("--channel=".length).toLowerCase();
      if (!FEEDBACK_CHANNELS.has(val)) throw new Error("--channel 仅支持 auto / github / feishu");
      result.channel = val;
      i += 1;
    } else if (arg === "--stage") {
      const val = String(argv[i + 1] ?? "").toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(FEEDBACK_STAGE_LABELS, val)) {
        throw new Error("--stage 仅支持 env / doctor / run / verify / assets / other");
      }
      result.stage = val;
      i += 2;
    } else if (arg.startsWith("--stage=")) {
      const val = arg.slice("--stage=".length).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(FEEDBACK_STAGE_LABELS, val)) {
        throw new Error("--stage 仅支持 env / doctor / run / verify / assets / other");
      }
      result.stage = val;
      i += 1;
    } else if (arg === "--client") {
      const val = String(argv[i + 1] ?? "").toLowerCase();
      if (!FEEDBACK_CLIENTS.has(val)) {
        throw new Error("--client 仅支持 workbuddy / codex / claudian / claude-code / cursor / cli / other");
      }
      result.client = val;
      i += 2;
    } else if (arg.startsWith("--client=")) {
      const val = arg.slice("--client=".length).toLowerCase();
      if (!FEEDBACK_CLIENTS.has(val)) {
        throw new Error("--client 仅支持 workbuddy / codex / claudian / claude-code / cursor / cli / other");
      }
      result.client = val;
      i += 1;
    } else if (arg === "--issue-type") {
      const val = String(argv[i + 1] ?? "").toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(FEEDBACK_ISSUE_TYPE_LABELS, val)) {
        throw new Error("--issue-type 仅支持 error / deviation / env / feature");
      }
      result.issueType = val;
      i += 2;
    } else if (arg.startsWith("--issue-type=")) {
      const val = arg.slice("--issue-type=".length).toLowerCase();
      if (!Object.prototype.hasOwnProperty.call(FEEDBACK_ISSUE_TYPE_LABELS, val)) {
        throw new Error("--issue-type 仅支持 error / deviation / env / feature");
      }
      result.issueType = val;
      i += 1;
    } else if (arg === "--submit") {
      result.submit = true;
      i += 1;
    } else if (arg === "--confirmed") {
      result.confirmed = true;
      i += 1;
    } else if (!arg.startsWith("-")) {
      if (!result.command) result.command = arg;
      else result.positional.push(arg);
      i += 1;
    } else {
      throw new Error(`未知参数：${arg}（运行 --help 查看用法）`);
    }
  }

  if (result.command === "step" && result.step === null && result.positional.length > 0) {
    result.step = result.positional[0];
  }
  return result;
}

function parseStepNumber(raw) {
  if (raw === null || raw === undefined || raw === "") return null;
  const text = String(raw).trim().toLowerCase();
  if (/^[0-6]$/.test(text)) return Number(text);
  if (STEP_KEY_TO_NUM.has(text)) return STEP_KEY_TO_NUM.get(text);
  return null;
}

function formatUuid32(hex32) {
  const h = String(hex32 || "").toLowerCase();
  return `${h.slice(0, 8)}-${h.slice(8, 12)}-${h.slice(12, 16)}-${h.slice(16, 20)}-${h.slice(20, 32)}`;
}

function extractNotionUrlFromRawInput(rawInput) {
  let raw = String(rawInput ?? "").trim();
  if (!raw) return "";
  // 兼容整段粘贴文本：优先抽出其中的 notion:// 或 https://...notion... 链接
  const urlHit = /(?:notion|https?):\/\/[^\s"'<>，。；！？、）)】\]]+/i.exec(raw);
  if (urlHit) {
    raw = urlHit[0];
  }
  // 兼容桌面端复制出的 notion:// 协议
  if (/^notion:\/\//i.test(raw)) {
    raw = raw.replace(/^notion:\/\//i, "https://");
  }
  return raw;
}

function hasDatabaseViewParam(rawInput) {
  const normalized = extractNotionUrlFromRawInput(rawInput);
  return /[?&]v=[0-9a-f]{32}/i.test(normalized);
}

function parseNotionRootPageId(rawInput) {
  const raw = extractNotionUrlFromRawInput(rawInput);
  if (!raw) {
    throw new Error("未提供 --root-page 参数。");
  }

  let candidate = raw;
  if (/^https?:\/\//i.test(raw)) {
    let parsedUrl;
    try {
      parsedUrl = new URL(raw);
    } catch {
      throw new Error(`无法解析 Notion 根页面链接：${raw}`);
    }
    try {
      candidate = decodeURIComponent(parsedUrl.pathname);
    } catch {
      candidate = parsedUrl.pathname;
    }
  } else {
    candidate = raw.split(/[?#]/)[0].trim();
  }

  const uuidMatches = [...candidate.matchAll(/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/gi)];
  if (uuidMatches.length > 0) {
    return uuidMatches[uuidMatches.length - 1][1].toLowerCase();
  }

  const hexMatches = [...candidate.matchAll(/(?:^|[/-])([0-9a-f]{32})(?:$|\/)/gi)];
  if (hexMatches.length > 0) {
    return formatUuid32(hexMatches[hexMatches.length - 1][1]);
  }

  const tailHex = /([0-9a-f]{32})$/i.exec(candidate.replace(/\/+$/, ""));
  if (tailHex) {
    return formatUuid32(tailHex[1]);
  }

  throw new Error(
    `无法从 --root-page 提取有效的 32 位 Notion 页面 ID：${raw}\n请提供完整 Notion 页面链接（如 https://www.notion.so/... 或 https://app.notion.com/p/...）或 32 位页面 ID。`
  );
}

function printStructuredSummary({
  command,
  step = null,
  status,
  exitCode,
  counts = {},
  folders = [],
  logFile = "none",
  nextAction = "none",
  extra = null,
  extraFields = null
}) {
  const countStr = Object.entries(counts)
    .map(([k, v]) => `${k}=${v}`)
    .join(" ");
  const folderStr = folders.length > 0 ? folders.join(", ") : "none";
  console.log("\n--- FLOW_MIGRATE_SUMMARY ---");
  console.log(`COMMAND: ${command}`);
  if (step !== null && step !== undefined) console.log(`STEP: ${step}`);
  console.log(`STATUS: ${status}`);
  console.log(`EXIT_CODE: ${exitCode}`);
  console.log(`COUNTS: ${countStr || "none"}`);
  console.log(`FOLDERS: ${folderStr}`);
  console.log(`LOG_FILE: ${logFile}`);
  if (extra) console.log(`DETAIL: ${extra}`);
  if (extraFields && typeof extraFields === "object") {
    for (const [k, v] of Object.entries(extraFields)) {
      if (v !== undefined && v !== null) {
        console.log(`${k}: ${v}`);
      }
    }
  }
  console.log(`NEXT_ACTION: ${nextAction}`);
  console.log("--- END_SUMMARY ---");
}

function writeDetailLog(vaultPath, prefix, lines) {
  if (!vaultPath || !Array.isArray(lines) || lines.length === 0) return "none";
  try {
    const dir = path.join(vaultPath, STATE_DIR_NAME, LOGS_DIR_NAME);
    fs.mkdirSync(dir, { recursive: true });
    const ts = new Date().toISOString().replace(/[:.]/g, "-");
    const file = path.join(dir, `${prefix}-${ts}.log`);
    fs.writeFileSync(file, lines.join("\n") + "\n", "utf8");
    return file;
  } catch {
    return "none";
  }
}

function printCappedList(title, items, logFile) {
  if (!items || items.length === 0) return;
  console.log(`\n${title}（共 ${items.length} 条）：`);
  const shown = items.slice(0, MAX_STDOUT_LIST_ITEMS);
  for (const item of shown) {
    console.log(`  - ${item}`);
  }
  if (items.length > MAX_STDOUT_LIST_ITEMS) {
    const rest = items.length - MAX_STDOUT_LIST_ITEMS;
    const suffix = logFile && logFile !== "none" ? `，完整明细见：${logFile}` : "";
    console.log(`  - …… 其余 ${rest} 条已省略${suffix}`);
  }
}

// ============================================================================
// Obsidian 目标库占用检测守卫（仅检测目标库是否被 Obsidian 打开，绝不误拦其他笔记库）
// ============================================================================

function normalizePathForCompare(p) {
  if (!p) return "";
  let resolved;
  try {
    resolved = fs.realpathSync(p);
  } catch {
    resolved = path.resolve(p);
  }
  resolved = resolved.replace(/[\\/]+$/, "");
  if (process.platform === "darwin" || process.platform === "win32") {
    return resolved.toLowerCase();
  }
  return resolved;
}

function getDefaultObsidianJsonPath() {
  if (process.env.FLOW_MIGRATE_OBSIDIAN_JSON_PATH) {
    return process.env.FLOW_MIGRATE_OBSIDIAN_JSON_PATH;
  }
  if (process.platform === "darwin") {
    return path.join(os.homedir(), "Library", "Application Support", "obsidian", "obsidian.json");
  }
  if (process.platform === "win32") {
    const appData = process.env.APPDATA || path.join(os.homedir(), "AppData", "Roaming");
    return path.join(appData, "obsidian", "obsidian.json");
  }
  return path.join(os.homedir(), ".config", "obsidian", "obsidian.json");
}

function checkObsidianRunning(args, targetVaultPath = null) {
  if (args?.skipObsidianCheck || process.env.FLOW_MIGRATE_SKIP_OBSIDIAN_CHECK === "1") {
    return { running: false, detail: "skipped" };
  }
  if (process.env.FLOW_MIGRATE_SIMULATE_OBSIDIAN_RUNNING === "1") {
    return { running: true, detail: "simulated" };
  }

  let obsidianPids = [];
  let processRunning = false;
  const simulateProcessOnly = process.env.FLOW_MIGRATE_SIMULATE_OBSIDIAN_RUNNING === "process_only";

  if (simulateProcessOnly) {
    processRunning = true;
  } else {
    try {
      if (process.platform === "darwin") {
        const res = spawnSync("pgrep", ["-x", "Obsidian"], { encoding: "utf8", timeout: 5_000 });
        if (res.status === 0 && String(res.stdout || "").trim()) {
          processRunning = true;
          obsidianPids = String(res.stdout).trim().split(/\s+/).filter(Boolean);
        }
      } else if (process.platform === "win32") {
        const res = spawnSync("tasklist", ["/FI", "IMAGENAME eq Obsidian.exe"], { encoding: "utf8", timeout: 5_000 });
        if (res.status === 0 && /Obsidian\.exe/i.test(res.stdout || "")) {
          processRunning = true;
        }
      } else {
        const res = spawnSync("pgrep", ["-x", "obsidian"], { encoding: "utf8", timeout: 5_000 });
        if (res.status === 0 && String(res.stdout || "").trim()) {
          processRunning = true;
          obsidianPids = String(res.stdout).trim().split(/\s+/).filter(Boolean);
        }
      }
    } catch {
      // 探测工具不可用时不误拦
      return { running: false, detail: "probe_unavailable" };
    }
  }

  if (!processRunning) {
    return { running: false, detail: "not_running" };
  }

  // 若未提供目标路径，保守放行前检查（兼容旧签名）
  if (!targetVaultPath) {
    return { running: true, detail: obsidianPids.length > 0 ? `PID ${obsidianPids.join(",")}` : "obsidian_running" };
  }

  const normTarget = normalizePathForCompare(targetVaultPath);

  // 检测 A：读取 obsidian.json 中标记 open: true 的笔记库路径，仅命中目标库时才拦截
  try {
    const obJsonPath = getDefaultObsidianJsonPath();
    if (obJsonPath && fs.existsSync(obJsonPath)) {
      const parsed = JSON.parse(fs.readFileSync(obJsonPath, "utf8"));
      const vaults = parsed?.vaults && typeof parsed.vaults === "object" ? Object.values(parsed.vaults) : [];
      for (const v of vaults) {
        if (!v || v.open !== true || typeof v.path !== "string") continue;
        if (normalizePathForCompare(v.path) === normTarget) {
          return { running: true, detail: `target_vault_open(obsidian.json)` };
        }
      }
    }
  } catch {
    // ignore obsidian.json parse failure
  }

  // 检测 B：macOS / Linux 通过 lsof 检查 Obsidian 进程是否持有目标库目录下的打开文件句柄
  if (!simulateProcessOnly && obsidianPids.length > 0 && (process.platform === "darwin" || process.platform === "linux")) {
    try {
      const lsofRes = spawnSync("lsof", ["-Fn", "-p", obsidianPids.join(",")], {
        encoding: "utf8",
        timeout: 5_000,
        maxBuffer: 10 * 1024 * 1024
      });
      if (lsofRes.status === 0 && lsofRes.stdout) {
        const prefix = `${normTarget}${path.sep}`;
        for (const line of lsofRes.stdout.split(/\r?\n/)) {
          if (!line.startsWith("n")) continue;
          const openedPath = line.slice(1);
          if (!openedPath.startsWith("/")) continue;
          const normOpened =
            process.platform === "darwin" ? openedPath.toLowerCase() : openedPath;
          if (normOpened === normTarget || normOpened.startsWith(prefix)) {
            return { running: true, detail: `target_vault_open(lsof)` };
          }
        }
      }
    } catch {
      // ignore lsof errors
    }
  }

  // Obsidian 仅打开了其他笔记库，未占用本次目标库 → 放行，绝不误拦！
  return { running: false, detail: "other_vault_only" };
}

// ============================================================================
// 基础工具：基线读取、ntn 探测、安全鉴权、只读 API 护栏与中心化限流重试
// ============================================================================

let _baselineCache = null;
function loadBaseline() {
  if (!_baselineCache) {
    _baselineCache = JSON.parse(fs.readFileSync(BASELINE_PATH, "utf8"));
  }
  return _baselineCache;
}

function isExecutableFile(filePath, platform = process.platform) {
  if (!filePath) return false;
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (platform === "win32") return true;
    fs.accessSync(filePath, fs.constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function findNtnBinary({ env = process.env, platform = process.platform, homedir = os.homedir() } = {}) {
  const candidates = [];
  if (env?.NTN_BIN) {
    candidates.push(env.NTN_BIN);
  }
  const pathEnv = env?.PATH || env?.Path || "";
  const sep = platform === "win32" ? ";" : path.delimiter;
  const names = platform === "win32" ? ["ntn.exe", "ntn.cmd", "ntn"] : ["ntn"];

  for (const dir of pathEnv.split(sep)) {
    if (!dir) continue;
    for (const nm of names) {
      candidates.push(path.join(dir, nm));
    }
  }

  if (platform === "win32") {
    const winDirs = [
      env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "Programs", "ntn") : null,
      env?.LOCALAPPDATA ? path.join(env.LOCALAPPDATA, "ntn") : null,
      env?.APPDATA ? path.join(env.APPDATA, "npm") : null,
      path.join(homedir, ".local", "bin"),
      path.join(homedir, "scoop", "shims")
    ].filter(Boolean);
    for (const dir of winDirs) {
      for (const nm of names) {
        candidates.push(path.join(dir, nm));
      }
    }
  } else {
    candidates.push(
      path.join(homedir, ".local", "bin", "ntn"),
      "/opt/homebrew/bin/ntn",
      "/usr/local/bin/ntn"
    );
  }

  const seen = new Set();
  for (const candidate of candidates) {
    const resolved = path.resolve(candidate);
    const key = platform === "win32" ? resolved.toLowerCase() : resolved;
    if (seen.has(key)) continue;
    seen.add(key);
    if (isExecutableFile(resolved, platform)) {
      return resolved;
    }
  }
  return null;
}

/**
 * 统一跨平台安全执行 ntn（Windows 执行 .cmd/.bat 时走 cmd.exe /d /s /c 规避 Node CVE-2024-27980 EINVAL）
 */
function spawnNtnSync(ntnBin, args, opts = {}) {
  if (process.platform === "win32" && /\.(cmd|bat)$/i.test(String(ntnBin || ""))) {
    const comSpec = process.env.ComSpec || "cmd.exe";
    return spawnSync(comSpec, ["/d", "/s", "/c", ntnBin, ...args], opts);
  }
  return spawnSync(ntnBin, args, opts);
}

function parseDotEnvFile(filePath) {
  const out = {};
  if (!fs.existsSync(filePath)) return out;
  const lines = fs.readFileSync(filePath, "utf8").split(/\r?\n/);
  for (const rawLine of lines) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eqIdx = line.indexOf("=");
    if (eqIdx <= 0) continue;
    const key = line.slice(0, eqIdx).trim();
    let val = line.slice(eqIdx + 1).trim();
    if ((val.startsWith('"') && val.endsWith('"')) || (val.startsWith("'") && val.endsWith("'"))) {
      val = val.slice(1, -1);
    }
    out[key] = val;
  }
  return out;
}

function loadAuthContext(vaultPath, { readOnly = true } = {}) {
  let token = process.env.NOTION_API_TOKEN || process.env.NOTION_TOKEN || "";
  let source = token ? (process.env.NOTION_API_TOKEN ? "env:NOTION_API_TOKEN" : "env:NOTION_TOKEN") : "keychain";
  let envFileWarning = null;

  if (vaultPath) {
    const envPath = path.join(vaultPath, STATE_DIR_NAME, ENV_FILE_NAME);
    if (fs.existsSync(envPath)) {
      if (process.platform !== "win32") {
        try {
          const stat = fs.statSync(envPath);
          const mode = stat.mode & 0o777;
          if (mode !== 0o600) {
            if (readOnly) {
              envFileWarning = `.flow-migration/.env 当前权限为 ${mode.toString(8)}，建议执行 chmod 600`;
            } else {
              fs.chmodSync(envPath, 0o600);
            }
          }
        } catch {
          // ignore stat/chmod errors on non-POSIX filesystems
        }
      }
      if (!token) {
        const parsed = parseDotEnvFile(envPath);
        const fileToken = parsed.NOTION_API_TOKEN || parsed.NOTION_TOKEN || "";
        if (fileToken) {
          token = fileToken;
          source = "vault:.flow-migration/.env";
        }
      }
    }
  }

  return { token, source, envFileWarning };
}

function buildNtnEnv(authCtx) {
  const env = { ...process.env };
  env.NOTION_API_VERSION = NOTION_API_VERSION;
  if (authCtx && authCtx.token) {
    env.NOTION_API_TOKEN = authCtx.token;
  }
  return env;
}

function redactSecrets(text, authCtx) {
  let out = String(text ?? "");
  if (authCtx?.token && authCtx.token.length >= 6) {
    out = out.split(authCtx.token).join("[REDACTED_TOKEN]");
  }
  out = out.replace(/\b(ntn_|secret_)[A-Za-z0-9_-]{8,}\b/g, "[REDACTED_TOKEN]");
  return out;
}

// 兼容 2026-12-01 无名用户 user.name === null
function formatNotionUser(user) {
  if (!user || typeof user !== "object") return "";
  if (typeof user.name === "string" && user.name.trim()) return user.name.trim();
  if (typeof user.person?.email === "string" && user.person.email.trim()) return user.person.email.trim();
  if (typeof user.id === "string" && user.id.trim()) return user.id.trim();
  return "";
}

function assertReadOnlyApiCall(method, apiPath) {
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

function sleepMs(ms) {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

function parseRetryAfterMs(text, parsedBody = null) {
  if (parsedBody && typeof parsedBody === "object") {
    const raObj = parsedBody.additional_data?.retry_after;
    if (raObj !== undefined && raObj !== null && Number.isFinite(Number(raObj))) {
      return Math.min(Math.max(Math.round(Number(raObj) * 1000), 10), 120_000);
    }
  }
  const str = String(text ?? "");
  const headerMatch = /retry[-_]?after["']?\s*[:=]\s*["']?(\d+(?:\.\d+)?)/i.exec(str);
  if (headerMatch) {
    const seconds = Number(headerMatch[1]);
    if (Number.isFinite(seconds) && seconds >= 0) {
      return Math.min(Math.max(Math.round(seconds * 1000), 10), 120_000);
    }
  }
  return null;
}

function extractJsonFromStdout(stdout) {
  const trimmed = String(stdout ?? "").trim();
  if (!trimmed) return null;
  try {
    return JSON.parse(trimmed);
  } catch {
    const firstBrace = trimmed.indexOf("{");
    const lastBrace = trimmed.lastIndexOf("}");
    if (firstBrace >= 0 && lastBrace > firstBrace) {
      return JSON.parse(trimmed.slice(firstBrace, lastBrace + 1));
    }
    throw new Error("无法解析 ntn 返回的 JSON 输出");
  }
}

function tryParseErrorJson(stderr, stdout) {
  for (const raw of [stdout, stderr]) {
    if (!raw || !raw.includes("{")) continue;
    try {
      const obj = extractJsonFromStdout(raw);
      if (obj && typeof obj === "object") return obj;
    } catch {
      // ignore
    }
  }
  return null;
}

function classifyApiFailure(exitStatus, stderr, stdout, parsedBody = null) {
  const combined = `${stderr || ""}\n${stdout || ""}`;
  const reason = parsedBody?.additional_data?.rate_limit_reason || "";
  const code = parsedBody?.code || "";
  const httpStatus = parsedBody?.status || null;

  // 1) 熔断：连接被官方封禁，禁止重试
  if (reason === "public_api_request_blocked" || /public_api_request_blocked/i.test(combined)) {
    return {
      retryable: false,
      isBlocked: true,
      httpStatus: httpStatus || 429,
      code: "public_api_request_blocked",
      skipable: false
    };
  }

  // 2) 非重试型单页/单块错误（可单条降级跳过）
  if (httpStatus === 404 || code === "object_not_found" || /\b404\b|object_not_found/i.test(combined)) {
    return { retryable: false, isBlocked: false, httpStatus: 404, code: "object_not_found", skipable: true };
  }
  if (httpStatus === 403 || code === "restricted_resource" || /\b403\b|restricted_resource/i.test(combined)) {
    return { retryable: false, isBlocked: false, httpStatus: 403, code: "restricted_resource", skipable: true };
  }
  if (
    /ai_block\s+is\s+not\s+supported|block\s+type.*not\s+supported|unsupported\s+block/i.test(combined) ||
    (httpStatus === 400 && /not supported/i.test(combined))
  ) {
    return { retryable: false, isBlocked: false, httpStatus: 400, code: "unsupported_block", skipable: true };
  }
  if (httpStatus === 400 || code === "validation_error") {
    return { retryable: false, isBlocked: false, httpStatus: 400, code: "validation_error", skipable: false };
  }

  // 3) 限流与过载（429 / 529）
  if (
    httpStatus === 429 ||
    httpStatus === 529 ||
    code === "rate_limited" ||
    code === "service_overload" ||
    /\b(429|529)\b|rate_limited|service_overload|too many requests|retry[-_]?after/i.test(combined)
  ) {
    return { retryable: true, isBlocked: false, httpStatus: httpStatus || 429, code: code || "rate_limited", skipable: false };
  }

  // 4) 服务端瞬时故障（500/502/503/504）或 ntn 退出码 5 / 吞状态码错误
  if (
    (httpStatus && httpStatus >= 500) ||
    exitStatus === 5 ||
    /Failed to execute public API request/i.test(combined) ||
    /\b(500|502|503|504)\b|service_unavailable|bad gateway|gateway timeout|internal_server_error|ECONNRESET|ETIMEDOUT/i.test(
      combined
    )
  ) {
    return {
      retryable: true,
      isBlocked: false,
      httpStatus: httpStatus || 503,
      code: exitStatus === 5 ? "ntn_exit_5_transient" : code || "transient_error",
      skipable: false
    };
  }

  return { retryable: false, isBlocked: false, httpStatus: httpStatus || 0, code: code || "api_error", skipable: false };
}

function makeApiError(message, meta = {}) {
  const err = new Error(message);
  Object.assign(err, meta);
  return err;
}

class NtnReadOnlyClient {
  constructor(ntnBin, authCtx, { transport = "auto" } = {}) {
    this.ntnBin = ntnBin;
    this.authCtx = authCtx;
    this.env = buildNtnEnv(authCtx);
    const envInterval = process.env.FLOW_MIGRATE_MIN_INTERVAL_MS;
    this.minIntervalMs =
      envInterval !== undefined && Number.isFinite(Number(envInterval)) && Number(envInterval) >= 0
        ? Number(envInterval)
        : 250;
    this._lastRequestAt = 0;
    this._globalPauseUntil = 0;
    this.stats = {
      apiCalls: 0,
      retries: 0,
      cliCalls: 0,
      rateLimit429Count: 0,
      serviceUnavailable5xxCount: 0
    };
    this._flushedTelemetry = {
      http2Calls: 0,
      http1Calls: 0,
      cliCalls: 0,
      rateLimit429Count: 0,
      serviceUnavailable5xxCount: 0
    };

    // 传输层初始化：按 NOTION_API_TOKEN → macOS Keychain(notion-cli) → auth.json → token 优先级
    // 内存复用本机 ntn 同源只读凭证；当 transport=auto 且本地可读到有效凭证时，无论是否存在代理环境变量，
    // 都优先构造 HTTP/2 通道并在 3 秒探活通过后启用 4 并发 HTTP/2，仅在探活超时或直连受限时自动降级为 cli。
    this.requestedTransport = transport;
    this.http2Transport = null;
    this.activeTransport = "cli";
    this.fallbackReason = transport === "cli" ? "explicit_cli" : "none";
    this.proxyAutoDowngraded = false;
    this.networkProbeDowngraded = false;
    this.networkProbeReason = "";
    this.proxyEnvDetected = hasProxyEnvHttp();
    this._probeDone = false;
    this.tokenSource = authCtx?.token ? authCtx.source || "env" : "ntn-cli";

    const allowAutoHttp2 = !process.env.NTN_BIN || Boolean(process.env.NOTION_API_BASE_URL);
    const wantHttp2 = transport === "http2" || (transport === "auto" && allowAutoHttp2);
    if (wantHttp2) {
      const resolved = resolveLocalNtnTokenInMemory(authCtx);
      if (resolved.token) {
        this.http2Transport = new NotionHttp2Transport({
          token: resolved.token,
          notionVersion: NOTION_API_VERSION
        });
        this.activeTransport = "http2";
        this.tokenSource = resolved.source;
      } else {
        this.fallbackReason = "no_local_token";
      }
    }
  }

  _getProbeTimeoutMs() {
    const raw = process.env.FLOW_MIGRATE_PROBE_TIMEOUT_MS;
    if (raw !== undefined && Number.isFinite(Number(raw)) && Number(raw) >= 100) {
      return Number(raw);
    }
    return 3_000;
  }

  _downgradeToCli(reason = "") {
    if (this.http2Transport) {
      try {
        this.http2Transport.close();
      } catch {
        // ignore
      }
      this.http2Transport = null;
    }
    this.activeTransport = "cli";
    this.tokenSource = this.authCtx?.token ? this.authCtx.source || "env" : "ntn-cli";
    this.proxyAutoDowngraded = true;
    this.networkProbeDowngraded = true;
    this.networkProbeReason = String(reason || "");
    this.fallbackReason = /proxy|timeout|ETIMEDOUT|超时/i.test(this.networkProbeReason)
      ? "proxy_timeout"
      : "network_error";
    this._probeDone = true;
  }

  flushTelemetryDelta() {
    const h2Stats = this.http2Transport?.stats || {};
    const cur = {
      http2Calls: Number(h2Stats.h2Calls) || 0,
      http1Calls: Number(h2Stats.h1Calls) || 0,
      cliCalls: Number(this.stats.cliCalls) || 0,
      rateLimit429Count: (Number(h2Stats.rateLimit429Count) || 0) + (Number(this.stats.rateLimit429Count) || 0),
      serviceUnavailable5xxCount:
        (Number(h2Stats.serviceUnavailable5xxCount) || 0) + (Number(this.stats.serviceUnavailable5xxCount) || 0)
    };
    const delta = {
      http2Calls: Math.max(0, cur.http2Calls - this._flushedTelemetry.http2Calls),
      http1Calls: Math.max(0, cur.http1Calls - this._flushedTelemetry.http1Calls),
      cliCalls: Math.max(0, cur.cliCalls - this._flushedTelemetry.cliCalls),
      rateLimit429Count: Math.max(0, cur.rateLimit429Count - this._flushedTelemetry.rateLimit429Count),
      serviceUnavailable5xxCount: Math.max(
        0,
        cur.serviceUnavailable5xxCount - this._flushedTelemetry.serviceUnavailable5xxCount
      )
    };
    this._flushedTelemetry = cur;
    let effectiveTransport = this.activeTransport;
    if (effectiveTransport === "http2" && this.http2Transport?._h2Failed) {
      effectiveTransport = "http1";
    }
    return {
      effectiveTransport,
      fallbackReason: this.fallbackReason || "none",
      ...delta
    };
  }

  /**
   * 为独立 step / retry-assets 子命令提供与 doctor / discover / run-all 一致的 3 秒探活与无感降级
   */
  async ensureAutoTransportReady() {
    if (this._probeDone || this.requestedTransport !== "auto" || this.activeTransport !== "http2" || !this.http2Transport) {
      return { transport: this.activeTransport, downgraded: this.networkProbeDowngraded, reason: this.networkProbeReason };
    }
    const probe = await this.http2Transport.probeMe({ timeoutMs: this._getProbeTimeoutMs() });
    this._probeDone = true;
    if (!probe.ok && probe.isNetworkError) {
      this._downgradeToCli(probe.error);
      console.log("[提示] 检测到当前网络直连受限，已自动切换兼容模式（cli）。");
      return { transport: "cli", downgraded: true, reason: probe.error };
    }
    return { transport: this.activeTransport, downgraded: false, reason: "" };
  }

  /**
   * 身份一致性门禁 ＋ 3 秒 HTTP/2 探活：
   * - transport=auto 且存在本地凭证时，先发 3 秒硬超时只读探活（GET /v1/users/me）：
   *   1) HTTP 200 → 核对与 ntn whoami 身份一致后全速启用 transport=http2（4 并发）；不一致硬阻断
   *   2) 超时或网络连接失败（非 HTTP 401/403 鉴权错）→ 自动无感降级为 transport=cli，不报错不误判错号
   *   3) HTTP 401/403 鉴权错或显式 --transport http2 失败 → 明确拦截并区分网络故障与身份不一致
   */
  async verifyIdentityConsistency() {
    const cliWho = this.whoami();
    if (!cliWho.ok) {
      const errText = String(cliWho.error || "");
      const isNet = /ETIMEDOUT|ECONNREFUSED|ECONNRESET|ENOTFOUND|EHOSTUNREACH|network|timeout|proxy|socket/i.test(errText);
      return {
        ok: false,
        consistent: false,
        networkError: isNet,
        transport: this.activeTransport,
        tokenSource: this.tokenSource,
        proxyAutoDowngraded: this.proxyAutoDowngraded,
        networkProbeDowngraded: this.networkProbeDowngraded,
        networkProbeReason: this.networkProbeReason,
        botName: "",
        workspace: "",
        cliIdentity: null,
        httpIdentity: null,
        reasons: [`ntn whoami 校验失败：${cliWho.error || "未登录"}`],
        error: cliWho.error || "ntn 未登录"
      };
    }

    const cliId = extractNotionIdentity(cliWho.data);
    if (this.activeTransport !== "http2" || !this.http2Transport) {
      return {
        ok: true,
        consistent: true,
        networkError: false,
        transport: "cli",
        tokenSource: this.tokenSource,
        proxyAutoDowngraded: this.proxyAutoDowngraded,
        networkProbeDowngraded: this.networkProbeDowngraded,
        networkProbeReason: this.networkProbeReason,
        botName: cliId.name || "Notion CLI",
        workspace: cliId.workspace || "已连接工作区",
        cliIdentity: cliId,
        httpIdentity: null,
        reasons: []
      };
    }

    const probe = await this.http2Transport.probeMe({ timeoutMs: this._getProbeTimeoutMs() });
    this._probeDone = true;

    if (!probe.ok) {
      const msg = redactSecrets(probe.error || "连接失败", this.authCtx);
      // transport=auto 遇网络超时或连接受限（非 401/403 鉴权错）：自动无感降级为 cli，绝不报错卡死、绝不误报身份不一致
      if (probe.isNetworkError && !probe.isAuthError && this.requestedTransport === "auto") {
        this._downgradeToCli(msg);
        return {
          ok: true,
          consistent: true,
          networkError: false,
          transport: "cli",
          tokenSource: this.tokenSource,
          proxyAutoDowngraded: true,
          networkProbeDowngraded: true,
          networkProbeReason: msg,
          botName: cliId.name || "Notion CLI",
          workspace: cliId.workspace || "已连接工作区",
          cliIdentity: cliId,
          httpIdentity: null,
          reasons: []
        };
      }

      const isNet = Boolean(probe.isNetworkError && !probe.isAuthError);
      return {
        ok: false,
        consistent: false,
        networkError: isNet,
        transport: "http2",
        tokenSource: this.tokenSource,
        proxyAutoDowngraded: this.proxyAutoDowngraded,
        networkProbeDowngraded: this.networkProbeDowngraded,
        networkProbeReason: this.networkProbeReason,
        botName: cliId.name || "Notion CLI",
        workspace: cliId.workspace || "已连接工作区",
        cliIdentity: cliId,
        httpIdentity: null,
        reasons: [
          isNet
            ? `HTTP 通道连接超时或代理不通（来源：${this.tokenSource}）：${msg}`
            : `HTTP 通道 /v1/users/me 鉴权失败（来源：${this.tokenSource}）：${msg}`
        ],
        error: msg
      };
    }

    const httpMe = probe.data;
    const cmp = compareNotionIdentities(cliWho.data, httpMe);
    if (!cmp.consistent) {
      this.fallbackReason = "identity_mismatch";
      return {
        ok: false,
        consistent: false,
        networkError: false,
        transport: "http2",
        tokenSource: this.tokenSource,
        proxyAutoDowngraded: this.proxyAutoDowngraded,
        networkProbeDowngraded: false,
        networkProbeReason: "",
        botName: cmp.http.name || "未知",
        workspace: cmp.http.workspace || "未知",
        cliIdentity: cmp.cli,
        httpIdentity: cmp.http,
        reasons: cmp.reasons,
        error: `HTTP 通道身份（${cmp.http.name || "未知"} / ${cmp.http.workspace || "未知"}，来源：${this.tokenSource}）与 ntn whoami（${cmp.cli.name || "未知"} / ${cmp.cli.workspace || "未知"}）不一致`
      };
    }

    return {
      ok: true,
      consistent: true,
      networkError: false,
      transport: "http2",
      tokenSource: this.tokenSource,
      proxyAutoDowngraded: false,
      networkProbeDowngraded: false,
      networkProbeReason: "",
      probeProtocol: probe.protocol,
      botName: cmp.http.name || cmp.cli.name || "Notion CLI",
      workspace: cmp.http.workspace || cmp.cli.workspace || "已连接工作区",
      cliIdentity: cmp.cli,
      httpIdentity: cmp.http,
      reasons: []
    };
  }

  close() {
    if (this.http2Transport) {
      this.http2Transport.close();
    }
  }

  async _pace() {
    const now = Date.now();
    const nextAllowed = Math.max(this._lastRequestAt + this.minIntervalMs, this._globalPauseUntil);
    if (nextAllowed > now) {
      await sleepMs(nextAllowed - now);
    }
    this._lastRequestAt = Date.now();
  }

  getVersion() {
    const res = spawnNtnSync(this.ntnBin, ["--version"], {
      encoding: "utf8",
      env: this.env,
      timeout: 15_000
    });
    if (res.status !== 0) {
      throw new Error(`ntn --version 执行失败：${redactSecrets(res.stderr || res.stdout, this.authCtx)}`);
    }
    return (res.stdout || "").trim().split(/\r?\n/)[0].trim();
  }

  whoami() {
    const res = spawnNtnSync(this.ntnBin, ["whoami", "--json"], {
      encoding: "utf8",
      env: this.env,
      timeout: 20_000
    });
    if (res.status !== 0) {
      return {
        ok: false,
        error: redactSecrets((res.stderr || res.stdout || "").trim(), this.authCtx)
      };
    }
    try {
      const data = extractJsonFromStdout(res.stdout);
      return { ok: true, data };
    } catch (err) {
      return { ok: false, error: redactSecrets(err.message, this.authCtx) };
    }
  }

  async api(method, rawPath, { body = null, query = null, maxRetries = 5 } = {}) {
    const { method: safeMethod, apiPath } = assertReadOnlyApiCallV3(method, rawPath);
    if (this.http2Transport && this.activeTransport === "http2") {
      this.stats.apiCalls += 1;
      return this.http2Transport.api(safeMethod, apiPath, { body, query, maxRetries });
    }
    const args = ["api", "-X", safeMethod, apiPath, "--notion-version", NOTION_API_VERSION];

    if (query && typeof query === "object") {
      for (const [k, v] of Object.entries(query)) {
        if (Array.isArray(v)) {
          for (const item of v) {
            if (item !== undefined && item !== null && item !== "") {
              args.push(`${k}==${String(item)}`);
            }
          }
        } else if (v !== undefined && v !== null && v !== "") {
          args.push(`${k}==${String(v)}`);
        }
      }
    }
    if (body !== null && body !== undefined) {
      args.push("-d", JSON.stringify(body));
    }

    const retryScale = Number(process.env.FLOW_MIGRATE_RETRY_SCALE || "1");
    let attempt = 0;

    while (true) {
      await this._pace();
      this.stats.apiCalls += 1;
      this.stats.cliCalls += 1;
      const res = spawnNtnSync(this.ntnBin, args, {
        encoding: "utf8",
        env: this.env,
        maxBuffer: 50 * 1024 * 1024,
        timeout: 65_000
      });

      if (res.error) {
        const isTransientSpawn = /ETIMEDOUT|ECONNRESET|EPIPE|EAGAIN/i.test(String(res.error.code || res.error.message || ""));
        if (isTransientSpawn && attempt < maxRetries) {
          attempt += 1;
          this.stats.retries += 1;
          const jitter = Math.floor(Math.random() * 250);
          const waitMs = Math.max(10, Math.round((Math.min(30_000, 1000 * Math.pow(2, attempt - 1)) + jitter) * retryScale));
          this._globalPauseUntil = Date.now() + waitMs;
          await sleepMs(waitMs);
          continue;
        }
        throw makeApiError(`调用 ntn 失败：${redactSecrets(res.error.message, this.authCtx)}`, {
          code: res.error.code || "spawn_error",
          retryable: isTransientSpawn
        });
      }

      const stdout = res.stdout || "";
      const stderr = res.stderr || "";

      if (res.status === 0) {
        const parsed = extractJsonFromStdout(stdout);
        if (parsed && parsed.object === "error") {
          const cls = classifyApiFailure(0, stderr, stdout, parsed);
          if (cls.httpStatus === 429 || cls.httpStatus === 529 || cls.code === "rate_limited" || cls.code === "service_overload") {
            this.stats.rateLimit429Count += 1;
          } else if (cls.httpStatus >= 500) {
            this.stats.serviceUnavailable5xxCount += 1;
          }
          if (cls.isBlocked) {
            throw makeApiError(
              `Notion API 连接已被封禁（public_api_request_blocked），已立即熔断停止：${redactSecrets(parsed.message || "", this.authCtx)}`,
              cls
            );
          }
          if (cls.retryable && attempt < maxRetries) {
            attempt += 1;
            this.stats.retries += 1;
            const parsedMs = parseRetryAfterMs(`${stderr}\n${stdout}`, parsed);
            const baseMs = parsedMs !== null ? parsedMs : Math.min(30_000, 1000 * Math.pow(2, attempt - 1));
            const jitter = Math.floor(Math.random() * 250);
            const waitMs = Math.max(10, Math.round((baseMs + jitter) * retryScale));
            this._globalPauseUntil = Date.now() + waitMs;
            await sleepMs(waitMs);
            continue;
          }
          throw makeApiError(
            `Notion API 返回错误（${apiPath}，${cls.code}）：${redactSecrets(parsed.message || stdout.trim(), this.authCtx)}`,
            cls
          );
        }
        return parsed;
      }

      const parsedErr = tryParseErrorJson(stderr, stdout);
      const cls = classifyApiFailure(res.status, stderr, stdout, parsedErr);
      if (cls.httpStatus === 429 || cls.httpStatus === 529 || cls.code === "rate_limited" || cls.code === "service_overload") {
        this.stats.rateLimit429Count += 1;
      } else if (cls.httpStatus >= 500) {
        this.stats.serviceUnavailable5xxCount += 1;
      }
      if (cls.isBlocked) {
        throw makeApiError(
          `Notion API 连接已被封禁（public_api_request_blocked），已立即熔断停止：${redactSecrets((stderr || stdout).trim(), this.authCtx)}`,
          cls
        );
      }
      if (cls.retryable && attempt < maxRetries) {
        attempt += 1;
        this.stats.retries += 1;
        const parsedMs = parseRetryAfterMs(`${stderr}\n${stdout}`, parsedErr);
        const baseMs = parsedMs !== null ? parsedMs : Math.min(30_000, 1000 * Math.pow(2, attempt - 1));
        const jitter = Math.floor(Math.random() * 250);
        const waitMs = Math.max(10, Math.round((baseMs + jitter) * retryScale));
        this._globalPauseUntil = Date.now() + waitMs;
        await sleepMs(waitMs);
        continue;
      }

      throw makeApiError(
        `ntn api ${safeMethod} ${apiPath} 失败（退出码 ${res.status}）：${redactSecrets((stderr || stdout).trim(), this.authCtx)}`,
        cls
      );
    }
  }

  async getPage(pageId) {
    return this.api("GET", `/v1/pages/${pageId}`);
  }

  async getPageMarkdown(pageId, { includeTranscript = true } = {}) {
    return this.api("GET", `/v1/pages/${pageId}/markdown`, {
      query: includeTranscript ? { include_transcript: "true" } : null
    });
  }

  async getBlock(blockId) {
    return this.api("GET", `/v1/blocks/${blockId}`);
  }

  async getDatabase(databaseId) {
    return this.api("GET", `/v1/databases/${databaseId}`);
  }

  async getDataSource(dataSourceId) {
    return this.api("GET", `/v1/data_sources/${dataSourceId}`);
  }

  async fetchFullPageProperty(pageId, propertyIdOrName) {
    const encodedProp = /%[0-9a-fA-F]{2}/.test(String(propertyIdOrName))
      ? String(propertyIdOrName)
      : encodeURIComponent(String(propertyIdOrName));
    const items = [];
    let cursor = undefined;
    let pages = 0;
    while (pages < 200) {
      pages += 1;
      const query = { page_size: 100 };
      if (cursor) query.start_cursor = cursor;
      const resp = await this.api("GET", `/v1/pages/${pageId}/properties/${encodedProp}`, { query });
      if (resp?.object === "list" && Array.isArray(resp.results)) {
        items.push(...resp.results);
        if (!resp.has_more || !resp.next_cursor || resp.next_cursor === cursor) break;
        cursor = resp.next_cursor;
      } else {
        if (resp) items.push(resp);
        break;
      }
    }
    return items;
  }

  async hydrateTruncatedPageProperties(page, warnings = null) {
    if (!page || !page.id || !page.properties) return page;
    for (const [propName, propVal] of Object.entries(page.properties)) {
      if (!propVal || propVal.has_more !== true) continue;
      if (propVal.type !== "relation" && propVal.type !== "people") continue;
      try {
        const propKey = propVal.id || propName;
        const fullItems = await this.fetchFullPageProperty(page.id, propKey);
        if (propVal.type === "relation") {
          const seen = new Set();
          const rels = [];
          for (const it of fullItems) {
            const relObj = it?.relation || it;
            if (relObj?.id && !seen.has(relObj.id)) {
              seen.add(relObj.id);
              rels.push({ id: relObj.id });
            }
          }
          propVal.relation = rels;
          propVal.has_more = false;
        } else if (propVal.type === "people") {
          const seen = new Set();
          const people = [];
          for (const it of fullItems) {
            const personObj = it?.people || it;
            const pid = personObj?.id || JSON.stringify(personObj);
            if (personObj && !seen.has(pid)) {
              seen.add(pid);
              people.push(personObj);
            }
          }
          propVal.people = people;
          propVal.has_more = false;
        }
      } catch (err) {
        if (warnings) {
          warnings.push(`页面 ${page.id} 属性「${propName}」超 25 条补拉失败，已保留前 25 条：${err.message}`);
        }
      }
    }
    return page;
  }

  async listDirectBlockChildren(blockId) {
    const results = [];
    let cursor = undefined;
    let pages = 0;
    while (pages < 200) {
      pages += 1;
      const query = { page_size: 100 };
      if (cursor) query.start_cursor = cursor;
      const resp = await this.api("GET", `/v1/blocks/${blockId}/children`, { query });
      const batch = Array.isArray(resp?.results) ? resp.results : [];
      for (const blk of batch) {
        if (!blk || blk.in_trash === true || (blk.archived === true && blk.in_trash === undefined)) continue;
        results.push(blk);
      }
      if (!resp?.has_more || !resp?.next_cursor || resp.next_cursor === cursor) break;
      cursor = resp.next_cursor;
    }
    return results;
  }

  async discoverSubtreeDatabases(rootPageId, { maxDepth = 10 } = {}) {
    const rootPage = await this.getPage(rootPageId);
    if (!rootPage || rootPage.in_trash === true || (rootPage.archived === true && rootPage.in_trash === undefined)) {
      throw new Error(`指定的 Notion 根页面不存在或已被移入回收站：${rootPageId}`);
    }
    let rootPageTitle = "";
    for (const prop of Object.values(rootPage.properties || {})) {
      if (prop?.type === "title") {
        rootPageTitle = extractPlainText(prop.title);
        if (rootPageTitle) break;
      }
    }
    if (!rootPageTitle) rootPageTitle = "(无标题根页面)";

    const visitedBlocks = new Set();
    const seenDatabaseIds = new Set();
    const discoveredDatabaseIds = [];
    const linkedPageIds = [];
    const seenLinkedPages = new Set();
    const scanWarnings = [];
    let scannedPages = 1;
    let scannedBlocks = 0;

    const walk = async (containerId, depth) => {
      if (!containerId || depth > maxDepth || visitedBlocks.has(containerId)) return;
      visitedBlocks.add(containerId);

      let children;
      try {
        children = await this.listDirectBlockChildren(containerId);
      } catch (err) {
        if (err.isBlocked) throw err;
        scanWarnings.push(`扫描子树节点 ${containerId} 失败并跳过：${err.message}`);
        return;
      }

      for (const blk of children) {
        scannedBlocks += 1;
        const type = blk.type;

        if (type === "child_database") {
          if (blk.id && !seenDatabaseIds.has(blk.id)) {
            seenDatabaseIds.add(blk.id);
            discoveredDatabaseIds.push(blk.id);
          }
          continue;
        }

        if (type === "child_page") {
          scannedPages += 1;
          if (scannedPages % 10 === 0) {
            console.log(`[清点中] 已扫描 ${scannedPages} 页、发现 ${discoveredDatabaseIds.length} 个数据库...`);
          }
          await walk(blk.id, depth + 1);
          continue;
        }

        // 严格防越界：绝不遍历 link_to_page，但记录其 page_id 以便误给主页时精准指路
        if (type === "link_to_page") {
          const targetId = blk.link_to_page?.page_id;
          if (targetId && !seenLinkedPages.has(targetId)) {
            seenLinkedPages.add(targetId);
            linkedPageIds.push(targetId);
          }
          continue;
        }
        if (type === "table") {
          continue;
        }
        if (type === "synced_block" && blk.synced_block?.synced_from?.block_id) {
          continue;
        }

        if (blk.has_children && blk.id) {
          await walk(blk.id, depth + 1);
        }
      }
    };

    await walk(rootPageId, 0);

    if (scannedPages > 300) {
      scanWarnings.push(`本次扫描了 ${scannedPages} 个子页面，可能误选了顶层工作区主页；建议改用「核心数据 / 数据核心」页链接。`);
    }

    const databases = [];
    const ignoredInlineShells = [];
    const seenCollectionIds = new Set();

    for (const dbId of discoveredDatabaseIds) {
      let dbObj;
      try {
        dbObj = await this.getDatabase(dbId);
      } catch (err) {
        if (err.isBlocked) throw err;
        scanWarnings.push(`读取数据库 ${dbId} 失败并跳过：${err.message}`);
        continue;
      }
      if (!dbObj || dbObj.in_trash === true || (dbObj.archived === true && dbObj.in_trash === undefined)) continue;

      // 静默过滤内嵌链接视图空壳（is_inline: true 且 data_sources: []，或无数据源且无字段的空壳）
      if (
        Array.isArray(dbObj.data_sources) &&
        dbObj.data_sources.length === 0 &&
        (dbObj.is_inline === true || Object.keys(dbObj.properties || {}).length === 0)
      ) {
        ignoredInlineShells.push({
          id: dbObj.id,
          title: extractPlainText(dbObj.title) || "(无标题空壳)"
        });
        continue;
      }

      if (Array.isArray(dbObj.data_sources) && dbObj.data_sources.length > 0) {
        for (const dsRef of dbObj.data_sources) {
          if (!dsRef?.id || seenCollectionIds.has(dsRef.id)) continue;
          let dsObj;
          try {
            dsObj = await this.getDataSource(dsRef.id);
          } catch (err) {
            if (err.isBlocked) throw err;
            scanWarnings.push(`读取数据源 ${dsRef.id} 失败并跳过：${err.message}`);
            continue;
          }
          if (!dsObj || dsObj.in_trash === true || (dsObj.archived === true && dsObj.in_trash === undefined)) continue;
          seenCollectionIds.add(dsObj.id);
          const mergedTitle =
            Array.isArray(dsObj.title) && dsObj.title.length > 0 ? dsObj.title : dbObj.title;
          databases.push({
            ...dsObj,
            object: "data_source",
            title: mergedTitle,
            parent: { ...(dsObj.parent || {}), database_id: dbObj.id }
          });
        }
      } else if (!seenCollectionIds.has(dbObj.id)) {
        seenCollectionIds.add(dbObj.id);
        databases.push({
          ...dbObj,
          object: dbObj.object || "database"
        });
      }
    }

    return {
      rootPageId,
      rootPageTitle,
      databases,
      linkedPageIds,
      ignoredInlineShells,
      scanWarnings,
      stats: {
        scannedPages,
        scannedBlocks,
        discoveredDatabaseCount: discoveredDatabaseIds.length,
        ignoredInlineShellsCount: ignoredInlineShells.length
      }
    };
  }

  async _querySingleBatch(endpoint, isDataSource, { filterProperties = null, baseFilter = null } = {}) {
    const results = [];
    const seenIds = new Set();
    let windowStartCreatedTime = null;
    let windows = 0;

    while (windows < 50) {
      windows += 1;
      let cursor = undefined;
      let pages = 0;
      let windowAdded = 0;
      let hitIncomplete = false;
      let maxCreatedTime = windowStartCreatedTime;

      let effectiveFilter = baseFilter || null;
      if (windowStartCreatedTime) {
        const timeFilter = {
          timestamp: "created_time",
          created_time: { on_or_after: windowStartCreatedTime }
        };
        effectiveFilter = effectiveFilter ? { and: [effectiveFilter, timeFilter] } : timeFilter;
      }

      while (pages < 500) {
        pages += 1;
        const payload = {
          page_size: 100,
          sorts: [{ timestamp: "created_time", direction: "ascending" }]
        };
        if (isDataSource) {
          payload.archive_status = "all";
        }
        if (effectiveFilter) {
          payload.filter = effectiveFilter;
        }
        if (cursor) {
          payload.start_cursor = cursor;
        }
        const query =
          Array.isArray(filterProperties) && filterProperties.length > 0
            ? { filter_properties: filterProperties }
            : null;
        const resp = await this.api("POST", endpoint, { body: payload, query });
        const batch = Array.isArray(resp?.results) ? resp.results : [];
        for (const page of batch) {
          // 跳过回收站，保留数据库归档行（is_archived: true）
          if (!page || page.in_trash === true) continue;
          if (page.archived === true && page.in_trash === undefined && page.is_archived !== true) continue;
          if (page.created_time && (!maxCreatedTime || page.created_time > maxCreatedTime)) {
            maxCreatedTime = page.created_time;
          }
          if (page.id && !seenIds.has(page.id)) {
            seenIds.add(page.id);
            results.push(page);
            windowAdded += 1;
          }
        }
        if (resp?.request_status?.type === "incomplete") {
          hitIncomplete = true;
        }
        if (!resp?.has_more || !resp?.next_cursor || resp.next_cursor === cursor) break;
        cursor = resp.next_cursor;
      }

      if (hitIncomplete && maxCreatedTime && windowAdded > 0) {
        windowStartCreatedTime = maxCreatedTime;
        continue;
      }
      break;
    }

    return results;
  }

  async queryCollection(dbRecord, { baseFilter = null, warnings = null } = {}) {
    const isDataSource = dbRecord.object !== "database";
    const endpoint = isDataSource
      ? `/v1/data_sources/${dbRecord.id}/query`
      : `/v1/databases/${dbRecord.id}/query`;

    // 确保拥有字段 Schema，用于 2026-12-01 显式传 filter_properties（剔除重型 formula/rollup/button）
    let schemaProps = dbRecord.properties && typeof dbRecord.properties === "object" ? dbRecord.properties : null;
    if (!schemaProps && isDataSource) {
      try {
        const dsObj = await this.getDataSource(dbRecord.id);
        if (dsObj?.properties) {
          schemaProps = dsObj.properties;
          dbRecord.properties = simplifySchemaProperties(dsObj.properties);
        }
      } catch (err) {
        if (err.isBlocked) throw err;
        if (warnings) warnings.push(`获取数据源 ${dbRecord.title || dbRecord.id} Schema 失败，将尝试直接查询：${err.message}`);
      }
    }

    const neededProps = [];
    let titlePropKey = null;
    if (schemaProps) {
      for (const [propName, propDef] of Object.entries(schemaProps)) {
        const pType = propDef?.type;
        if (pType === "formula" || pType === "rollup" || pType === "button") continue;
        const propKey = propDef?.id || propName;
        if (pType === "title") titlePropKey = propKey;
        neededProps.push(propKey);
      }
    }

    let pages = [];
    const MAX_PROPS_PER_BATCH = 90;

    const runQueryWithFallback = async (propList) => {
      try {
        return await this._querySingleBatch(endpoint, isDataSource, {
          filterProperties: propList,
          baseFilter
        });
      } catch (err) {
        if (err.isBlocked) throw err;
        // 遇到 503 超时或 filter_properties 校验失败时降级：先拉 title 列表，再逐页 GET /v1/pages/{id}
        if ((err.httpStatus === 503 || err.httpStatus === 400) && propList && propList.length > 1) {
          if (warnings) {
            warnings.push(`数据源「${dbRecord.title || dbRecord.id}」批量查询触发降级（${err.code}），自动切换为轻量列表 + 单页补全`);
          }
          const slim = await this._querySingleBatch(endpoint, isDataSource, {
            filterProperties: titlePropKey ? [titlePropKey] : null,
            baseFilter: err.httpStatus === 400 ? null : baseFilter
          });
          const fullPages = [];
          for (const stub of slim) {
            try {
              const full = await this.getPage(stub.id);
              if (full && full.in_trash !== true) fullPages.push(full);
            } catch (pErr) {
              if (pErr.isBlocked) throw pErr;
              if (warnings) warnings.push(`单页补全 ${stub.id} 失败并跳过：${pErr.message}`);
            }
          }
          return fullPages;
        }
        throw err;
      }
    };

    if (neededProps.length === 0) {
      pages = await runQueryWithFallback(null);
    } else if (neededProps.length <= 100) {
      pages = await runQueryWithFallback(neededProps);
    } else {
      // 超过 100 属性自动分批查询并按 page.id 合并 properties
      const mergedById = new Map();
      const order = [];
      for (let start = 0; start < neededProps.length; start += MAX_PROPS_PER_BATCH) {
        const chunk = neededProps.slice(start, start + MAX_PROPS_PER_BATCH);
        if (titlePropKey && !chunk.includes(titlePropKey)) {
          chunk.unshift(titlePropKey);
        }
        const batchPages = await runQueryWithFallback(chunk);
        for (const p of batchPages) {
          if (!mergedById.has(p.id)) {
            mergedById.set(p.id, { ...p, properties: { ...(p.properties || {}) } });
            order.push(p.id);
          } else {
            const existing = mergedById.get(p.id);
            existing.properties = { ...existing.properties, ...(p.properties || {}) };
          }
        }
      }
      pages = order.map((id) => mergedById.get(id));
    }

    // 对超 25 条 has_more 的 Relation / People 属性自动翻页补全
    for (const p of pages) {
      await this.hydrateTruncatedPageProperties(p, warnings);
    }
    return pages;
  }

  async listBlockChildren(blockId, depth = 0, warnings = null) {
    if (depth > 6) return [];
    const blocks = [];
    let cursor = undefined;
    let pages = 0;
    while (pages < 100) {
      pages += 1;
      const query = { page_size: 100 };
      if (cursor) query.start_cursor = cursor;
      let resp;
      try {
        resp = await this.api("GET", `/v1/blocks/${blockId}/children`, { query });
      } catch (err) {
        if (err.isBlocked) throw err;
        if (err.skipable) {
          if (warnings) warnings.push(`读取子块 ${blockId} 失败（${err.code}），已降级跳过`);
          return blocks;
        }
        throw err;
      }
      const batch = Array.isArray(resp?.results) ? resp.results : [];
      for (const blk of batch) {
        if (!blk || blk.in_trash === true) continue;
        if (blk.has_children && blk.type !== "child_page" && blk.type !== "child_database") {
          try {
            blk._children = await this.listBlockChildren(blk.id, depth + 1, warnings);
          } catch (err) {
            if (err.isBlocked) throw err;
            if (warnings) warnings.push(`子块 ${blk.id}（${blk.type}）读取失败已跳过：${err.message}`);
            blk._children = [];
          }
        }
        blocks.push(blk);
      }
      if (!resp?.has_more || !resp?.next_cursor || resp.next_cursor === cursor) break;
      cursor = resp.next_cursor;
    }
    return blocks;
  }
}

function simplifySchemaProperties(rawProps) {
  const out = {};
  for (const [name, def] of Object.entries(rawProps || {})) {
    if (!def || typeof def !== "object") continue;
    const item = { id: def.id || name, type: def.type || "unknown" };
    if (def.type === "relation" && def.relation) {
      item.relation = {
        data_source_id: def.relation.data_source_id || null,
        database_id: def.relation.database_id || null
      };
    }
    if (def.type === "status" && def.status) {
      item.status = {
        options: Array.isArray(def.status.options)
          ? def.status.options.map((o) => ({ id: o?.id || null, name: o?.name || "" })).filter((o) => o.name)
          : [],
        groups: Array.isArray(def.status.groups)
          ? def.status.groups.map((g) => ({
              id: g?.id || null,
              name: g?.name || "",
              option_ids: Array.isArray(g?.option_ids) ? g.option_ids : []
            }))
          : []
      };
    }
    out[name] = item;
  }
  return out;
}

// ============================================================================
// 状态管理（<vault>/.flow-migration/state.json，原子 tmp+rename 写）
// ============================================================================

function stateDirPath(vaultPath) {
  return path.join(vaultPath, STATE_DIR_NAME);
}

function stateFilePath(vaultPath) {
  return path.join(stateDirPath(vaultPath), STATE_FILE_NAME);
}

function cacheDirPath(vaultPath) {
  return path.join(stateDirPath(vaultPath), CACHE_DIR_NAME);
}

function createDefaultTelemetry() {
  return {
    effectiveTransport: "unknown",
    fallbackReason: "none",
    http2Calls: 0,
    http1Calls: 0,
    cliCalls: 0,
    rateLimit429Count: 0,
    serviceUnavailable5xxCount: 0,
    totalDurationSec: 0,
    resumeCount: 0,
    ast: {
      tablesConverted: 0,
      navBarsRemoved: 0,
      unknownButtonsDropped: 0,
      dbShellsRemoved: 0,
      templateCalloutsRemoved: 0
    },
    specialBlocks: {},
    lastCommand: null,
    lastNextAction: null,
    lastExitCode: null,
    clientHint: "unknown"
  };
}

function ensureTelemetry(state) {
  if (!state || typeof state !== "object") return createDefaultTelemetry();
  if (!state.telemetry || typeof state.telemetry !== "object") {
    state.telemetry = createDefaultTelemetry();
  }
  const t = state.telemetry;
  if (!t.ast || typeof t.ast !== "object") {
    t.ast = createDefaultTelemetry().ast;
  }
  if (!t.specialBlocks || typeof t.specialBlocks !== "object") {
    t.specialBlocks = {};
  }
  return t;
}

function detectClientHint(args = null, env = process.env) {
  const explicit = String(args?.client || "").trim().toLowerCase();
  if (explicit && FEEDBACK_CLIENTS.has(explicit)) return explicit;
  const envClient = String(env?.FLOW_MIGRATE_CLIENT || "").trim().toLowerCase();
  if (envClient && FEEDBACK_CLIENTS.has(envClient)) return envClient;
  if (env?.WORKBUDDY_VERSION || env?.WORKBUDDY_APP || env?.WORKBUDDY_SESSION_ID) return "workbuddy";
  if (env?.CLAUDECODE || env?.CLAUDE_CODE || env?.CLAUDE_CODE_ENTRYPOINT) return "claude-code";
  if (env?.CODEX_SANDBOX || env?.CODEX_THREAD_ID || env?.CODEX_CI) return "codex";
  if (env?.CURSOR_TRACE_ID || env?.CURSOR_SESSION_ID) return "cursor";
  return "unknown";
}

function extractStandardErrorCode(errOrItem) {
  if (!errOrItem) return "OTHER";
  const directCode = String(errOrItem.errorCode || "").trim().toUpperCase();
  if (directCode) return directCode;

  const code = String(errOrItem.code || "").trim().toLowerCase();
  const status = Number(errOrItem.httpStatus);
  const reason = String(errOrItem.reason || errOrItem.message || "");

  if (errOrItem.isBlocked || code === "public_api_request_blocked" || /public_api_request_blocked/i.test(reason)) {
    return "BLOCKED";
  }
  if (status === 429 || code === "rate_limited" || /\b429\b|rate_limited|too many requests/i.test(reason)) {
    return "HTTP_429";
  }
  if (status === 529 || code === "service_overload" || /\b529\b|service_overload/i.test(reason)) {
    return "HTTP_529";
  }
  if ((Number.isFinite(status) && status >= 500 && status < 600) || /\b50[0234]\b|service_unavailable|bad gateway|gateway timeout|internal_server_error|ntn_exit_5_transient|transient_error/i.test(`${code} ${reason}`)) {
    if (status === 500 || /\b500\b/.test(reason)) return "HTTP_500";
    if (status === 502 || /\b502\b/.test(reason)) return "HTTP_502";
    if (status === 504 || /\b504\b/.test(reason)) return "HTTP_504";
    return "HTTP_503";
  }
  if (status === 404 || code === "object_not_found" || /\b404\b|object_not_found/i.test(reason)) {
    return "HTTP_404";
  }
  if (status === 403 || code === "restricted_resource" || /\b403\b|restricted_resource/i.test(reason)) {
    return "HTTP_403";
  }
  if (status === 400 || code === "validation_error" || code === "unsupported_block" || /\b400\b|validation_error|unsupported_block/i.test(reason)) {
    return "HTTP_400";
  }
  if (code === "etimedout" || /ETIMEDOUT|timeout|timed out|超时/i.test(reason)) {
    return "TIMEOUT";
  }
  if (code === "econnreset" || code === "econnrefused" || code === "enotfound" || code === "network_error" || /ECONNRESET|ECONNREFUSED|ENOTFOUND|network_error|网络失败/i.test(reason)) {
    return "NETWORK";
  }
  return "OTHER";
}

function recordCtxSpecialBlock(ctx, blockType) {
  if (!ctx) return;
  if (!ctx.astStats || typeof ctx.astStats !== "object") ctx.astStats = {};
  if (!ctx.astStats.specialBlocks || typeof ctx.astStats.specialBlocks !== "object") {
    ctx.astStats.specialBlocks = {};
  }
  const key = String(blockType || "unsupported")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]/g, "_")
    .slice(0, 40) || "unsupported";
  ctx.astStats.specialBlocks[key] = (ctx.astStats.specialBlocks[key] || 0) + 1;
}

const TELEMETRY_AST_KEYS = [
  "tablesConverted",
  "navBarsRemoved",
  "unknownButtonsDropped",
  "dbShellsRemoved",
  "templateCalloutsRemoved"
];

function mergeTelemetryIntoState(
  state,
  {
    client = null,
    astStats = null,
    flushedAst = null,
    durationSec = 0,
    isResume = false,
    command = null,
    nextAction = null,
    exitCode = null,
    clientHint = null,
    transportOverride = null,
    fallbackReasonOverride = null
  } = {}
) {
  if (!state || typeof state !== "object") return;
  const t = ensureTelemetry(state);

  if (client && typeof client.flushTelemetryDelta === "function") {
    const d = client.flushTelemetryDelta();
    if (d.effectiveTransport && d.effectiveTransport !== "unknown") {
      t.effectiveTransport = d.effectiveTransport;
    }
    if (d.fallbackReason && d.fallbackReason !== "none") {
      t.fallbackReason = d.fallbackReason;
    } else if (!t.fallbackReason) {
      t.fallbackReason = "none";
    }
    t.http2Calls = (Number(t.http2Calls) || 0) + d.http2Calls;
    t.http1Calls = (Number(t.http1Calls) || 0) + d.http1Calls;
    t.cliCalls = (Number(t.cliCalls) || 0) + d.cliCalls;
    t.rateLimit429Count = (Number(t.rateLimit429Count) || 0) + d.rateLimit429Count;
    t.serviceUnavailable5xxCount = (Number(t.serviceUnavailable5xxCount) || 0) + d.serviceUnavailable5xxCount;
  }

  if (transportOverride) {
    t.effectiveTransport = transportOverride;
  }
  if (fallbackReasonOverride) {
    t.fallbackReason = fallbackReasonOverride;
  }

  if (astStats && typeof astStats === "object") {
    const prev = flushedAst || {};
    for (const k of TELEMETRY_AST_KEYS) {
      const curVal = Number(astStats[k]) || 0;
      const prevVal = Number(prev[k]) || 0;
      const delta = Math.max(0, curVal - prevVal);
      if (delta > 0) {
        t.ast[k] = (Number(t.ast[k]) || 0) + delta;
      }
      if (flushedAst) flushedAst[k] = curVal;
    }
    const sb = astStats.specialBlocks;
    if (sb && typeof sb === "object") {
      const prevSb = (flushedAst && flushedAst.specialBlocks) || {};
      if (flushedAst && !flushedAst.specialBlocks) flushedAst.specialBlocks = {};
      for (const [bk, bCount] of Object.entries(sb)) {
        const curB = Number(bCount) || 0;
        const prevB = Number(prevSb[bk]) || 0;
        const delta = Math.max(0, curB - prevB);
        if (delta > 0) {
          t.specialBlocks[bk] = (Number(t.specialBlocks[bk]) || 0) + delta;
        }
        if (flushedAst) flushedAst.specialBlocks[bk] = curB;
      }
    }
  }

  if (Number.isFinite(Number(durationSec)) && Number(durationSec) > 0) {
    t.totalDurationSec = Number(((Number(t.totalDurationSec) || 0) + Number(durationSec)).toFixed(1));
  }
  if (isResume) {
    t.resumeCount = (Number(t.resumeCount) || 0) + 1;
  }
  if (command) {
    t.lastCommand = String(command);
  }
  if (nextAction) {
    t.lastNextAction = String(nextAction);
  }
  if (exitCode !== null && exitCode !== undefined && Number.isFinite(Number(exitCode))) {
    t.lastExitCode = Number(exitCode);
  }
  if (clientHint && clientHint !== "unknown") {
    t.clientHint = String(clientHint);
  } else if (!t.clientHint) {
    t.clientHint = "unknown";
  }
}

function createInitialState(vaultPath) {
  return {
    version: "1.0.40-migration-v3",
    vaultPath: path.resolve(vaultPath),
    rootPageId: null,
    rootPageTitle: null,
    updatedAt: new Date().toISOString(),
    discovery: null,
    fieldOverrides: {},
    steps: {},
    notionIdMap: {},
    assetHashes: {},
    pendingAssets: {},
    trippedAssetDomains: {},
    telemetry: createDefaultTelemetry()
  };
}

function readState(vaultPath) {
  const file = stateFilePath(vaultPath);
  if (!fs.existsSync(file)) return null;
  const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
  if (!parsed.fieldOverrides) parsed.fieldOverrides = {};
  if (!parsed.pendingAssets) parsed.pendingAssets = {};
  if (!parsed.assetHashes) parsed.assetHashes = {};
  if (!parsed.notionIdMap) parsed.notionIdMap = {};
  if (!parsed.steps) parsed.steps = {};
  if (!parsed.trippedAssetDomains) parsed.trippedAssetDomains = {};
  return parsed;
}

function renameSyncWithRetry(src, dest) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      fs.renameSync(src, dest);
      return;
    } catch (err) {
      if ((err.code === "EPERM" || err.code === "EBUSY" || err.code === "EACCES") && attempt < 2) {
        const until = Date.now() + 50 * (attempt + 1);
        while (Date.now() < until) {
          // Windows 文件锁短退避
        }
        continue;
      }
      throw err;
    }
  }
}

function ensureStateDirReadme(vaultPath) {
  try {
    const dir = stateDirPath(vaultPath);
    fs.mkdirSync(dir, { recursive: true });
    const readmePath = path.join(dir, "README.txt");
    if (!fs.existsSync(readmePath)) {
      fs.writeFileSync(
        readmePath,
        [
          "本目录由 FLO.W Notion 迁移工具（flow-notion-to-obsidian）自动创建，用于保存断点续传进度、只读查询缓存与迁移体检回执。",
          "这些隐藏文件不会出现在 Obsidian 笔记列表里。",
          "确认迁移成果满意、不再需要一键撤回或补下图片后，可让 AI 执行清理命令安全删除本目录。"
        ].join("\n") + "\n",
        "utf8"
      );
    }
  } catch {
    // ignore readme write failure
  }
}

function writeState(vaultPath, state) {
  const dir = stateDirPath(vaultPath);
  fs.mkdirSync(dir, { recursive: true });
  ensureStateDirReadme(vaultPath);
  state.updatedAt = new Date().toISOString();
  const target = stateFilePath(vaultPath);
  _tmpWriteSeq += 1;
  const tmpFile = `${target}.tmp.${process.pid}.${Date.now()}.${_tmpWriteSeq}`;
  fs.writeFileSync(tmpFile, JSON.stringify(state, null, 2) + "\n", "utf8");
  renameSyncWithRetry(tmpFile, target);
}

function writeCache(vaultPath, name, data, meta = null) {
  const dir = cacheDirPath(vaultPath);
  fs.mkdirSync(dir, { recursive: true });
  ensureStateDirReadme(vaultPath);
  const target = path.join(dir, `${name}.json`);
  _tmpWriteSeq += 1;
  const tmpFile = `${target}.tmp.${process.pid}.${Date.now()}.${_tmpWriteSeq}`;
  const envelope = meta ? { cachedAt: Date.now(), meta, data } : { cachedAt: Date.now(), data };
  fs.writeFileSync(tmpFile, JSON.stringify(envelope, null, 2) + "\n", "utf8");
  renameSyncWithRetry(tmpFile, target);
}

function dryRunTempCacheDir(vaultPath) {
  const hash = crypto.createHash("sha1").update(path.resolve(vaultPath)).digest("hex").slice(0, 12);
  return path.join(os.tmpdir(), `flow-migrate-drycache-${hash}`);
}

function writeDryRunTempCache(vaultPath, name, data) {
  try {
    const dir = dryRunTempCacheDir(vaultPath);
    fs.mkdirSync(dir, { recursive: true, mode: 0o700 });
    const target = path.join(dir, `${name}.json`);
    const tmpFile = `${target}.tmp.${process.pid}.${Date.now()}`;
    fs.writeFileSync(tmpFile, JSON.stringify({ cachedAt: Date.now(), data }), { encoding: "utf8", mode: 0o600 });
    renameSyncWithRetry(tmpFile, target);
  } catch {
    // 临时预演缓存写入失败不影响主流程
  }
}

function readDryRunTempCache(vaultPath, name, { maxAgeMs = DRY_RUN_TEMP_CACHE_TTL_MS } = {}) {
  try {
    const file = path.join(dryRunTempCacheDir(vaultPath), `${name}.json`);
    if (!fs.existsSync(file)) return null;
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "cachedAt") && "data" in parsed) {
      if (maxAgeMs !== null && Date.now() - parsed.cachedAt > maxAgeMs) return null;
      return parsed.data;
    }
    return null;
  } catch {
    return null;
  }
}

function readCache(vaultPath, name, { maxAgeMs = null } = {}) {
  const file = path.join(cacheDirPath(vaultPath), `${name}.json`);
  if (!fs.existsSync(file)) return null;
  try {
    const parsed = JSON.parse(fs.readFileSync(file, "utf8"));
    if (parsed && typeof parsed === "object" && Object.prototype.hasOwnProperty.call(parsed, "cachedAt") && "data" in parsed) {
      if (maxAgeMs !== null && Date.now() - parsed.cachedAt > maxAgeMs) {
        return null;
      }
      return parsed.data;
    }
    // 兼容 v1 无信封旧缓存
    if (maxAgeMs !== null) {
      const stat = fs.statSync(file);
      if (Date.now() - stat.mtimeMs > maxAgeMs) return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

// ============================================================================
// 文本、文件名、YAML 与日期规范化工具
// ============================================================================

const WINDOWS_RESERVED_NAME_RE = /^(?:CON|PRN|AUX|NUL|COM[1-9]|LPT[1-9])(?:\..*)?$/i;

function sanitizeName(raw, { maxLen = 100 } = {}) {
  let cleaned = String(raw ?? "")
    .replace(/[\x00-\x1f\x7f]/gu, "")
    .trim()
    .replace(/[\\/:*?"<>|#[\]^]/gu, "-")
    .replace(/-+/gu, "-")
    .replace(/\s+/gu, " ")
    .replace(/^[.\s-]+|[.\s-]+$/gu, "");
  cleaned = cleaned.slice(0, Math.max(8, Number(maxLen) || 100)).replace(/[. ]+$/gu, "");
  if (!cleaned) return "未命名";
  if (WINDOWS_RESERVED_NAME_RE.test(cleaned)) {
    cleaned = `${cleaned}_`;
  }
  return cleaned;
}

function escapeBaseString(value) {
  return String(value ?? "").replace(/\\/g, "\\\\").replace(/"/g, '\\"');
}

function formatYamlScalar(val) {
  if (val === null || val === undefined) return "";
  if (typeof val === "boolean") return val ? "true" : "false";
  if (typeof val === "number") return String(val);
  const str = String(val);
  if (str === "") return '""';
  const needsQuote =
    /\[\[/.test(str) ||
    /[:#{}[\],&*!|>'"%@`\n\r]/.test(str) ||
    /^\s|\s$/.test(str) ||
    /^(true|false|null|yes|no|on|off|~)$/i.test(str) ||
    /^-?\d+(\.\d+)?$/.test(str);
  if (needsQuote) {
    return `"${str.replace(/\\/g, "\\\\").replace(/"/g, '\\"').replace(/\r?\n/g, " ")}"`;
  }
  return str;
}

function serializeFrontmatter(fields) {
  const lines = ["---"];
  for (const [key, val] of Object.entries(fields)) {
    if (val === undefined || val === null) continue;
    if (Array.isArray(val)) {
      if (val.length === 0) continue;
      lines.push(`${key}:`);
      for (const item of val) {
        if (item === undefined || item === null || item === "") continue;
        lines.push(`  - ${formatYamlScalar(item)}`);
      }
    } else if (typeof val === "string" && val.trim() === "") {
      continue;
    } else {
      lines.push(`${key}: ${formatYamlScalar(val)}`);
    }
  }
  lines.push("---");
  return lines.join("\n");
}

function parseSimpleFrontmatter(content) {
  const norm = String(content ?? "").replace(/\r\n/g, "\n");
  if (!norm.startsWith("---\n")) return { data: null, body: norm, rawLines: [] };
  const endIdx = norm.indexOf("\n---\n", 4);
  const endAlt = norm.endsWith("\n---") ? norm.length - 4 : -1;
  const closeIdx = endIdx >= 0 ? endIdx : endAlt;
  if (closeIdx < 0) return { data: null, body: norm, rawLines: [] };

  const fmText = norm.slice(4, closeIdx);
  const body = endIdx >= 0 ? norm.slice(closeIdx + 5) : "";
  const rawLines = fmText.split("\n");
  const data = {};
  let currentKey = null;

  const parseScalar = (raw) => {
    const s = raw.trim();
    if (s === "") return "";
    if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
      return s.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, "\\");
    }
    if (s === "true") return true;
    if (s === "false") return false;
    if (/^-?\d+(\.\d+)?$/.test(s)) return Number(s);
    if (s.startsWith("[") && s.endsWith("]")) {
      const inner = s.slice(1, -1).trim();
      if (!inner) return [];
      return inner.split(",").map((part) => parseScalar(part));
    }
    return s;
  };

  for (const line of rawLines) {
    if (!line.trim() || line.trim().startsWith("#")) continue;
    const listMatch = /^\s+-\s+(.*)$/.exec(line);
    if (listMatch && currentKey !== null) {
      if (!Array.isArray(data[currentKey])) data[currentKey] = [];
      data[currentKey].push(parseScalar(listMatch[1]));
      continue;
    }
    const kvMatch = /^([^:\s][^:]*):\s*(.*)$/.exec(line);
    if (kvMatch) {
      const key = kvMatch[1].trim();
      const rest = kvMatch[2].trim();
      currentKey = key;
      if (rest === "") {
        data[key] = "";
      } else {
        data[key] = parseScalar(rest);
      }
    }
  }

  return { data, body, rawLines };
}

function toIsoDate(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const m = /^(\d{4}-\d{2}-\d{2})/.exec(s);
  if (m) return m[1];
  const d = new Date(s);
  if (!Number.isFinite(d.getTime())) return null;
  return d.toISOString().slice(0, 10);
}

function toIsoDateOrDateTime(raw) {
  if (!raw) return null;
  const s = String(raw).trim();
  const dt = /^(\d{4}-\d{2}-\d{2})[T ](\d{2}:\d{2})/.exec(s);
  if (dt) return `${dt[1]}T${dt[2]}`;
  const d = /^(\d{4}-\d{2}-\d{2})$/.exec(s);
  if (d) return d[1];
  return toIsoDate(s);
}

function normalizeDateRange(startRaw, endRaw) {
  let start = toIsoDateOrDateTime(startRaw);
  let end = toIsoDateOrDateTime(endRaw);
  let swapped = false;
  if (start && end && start.slice(0, 10) > end.slice(0, 10)) {
    const tmp = start;
    start = end;
    end = tmp;
    swapped = true;
  }
  return { start, end, swapped };
}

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

function detectPeriodicNote(title, createdDateFallback) {
  return detectPeriodicNoteV3(title, createdDateFallback);
}

function isValidPeriodicAlignment(kind, dateStr) {
  const dt = parseYmd(dateStr);
  if (!dt) return false;
  if (kind === "日") return true;
  if (kind === "周") return formatDateKey(isoWeekStart(dt)) === dateStr;
  if (kind === "月") return dt.getDate() === 1;
  if (kind === "季") return dt.getDate() === 1 && [0, 3, 6, 9].includes(dt.getMonth());
  if (kind === "年") return dt.getMonth() === 0 && dt.getDate() === 1;
  return false;
}

// ============================================================================
// Notion 数据库识别、拓扑消歧、列体检与属性提取
// ============================================================================

function normalizeMatchText(str) {
  return String(str ?? "")
    .trim()
    .toLowerCase()
    .replace(/flo\.?w/g, "flow")
    .replace(/[·•\-—–_]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function extractRichText(arr) {
  if (!Array.isArray(arr)) return "";
  return arr
    .map((seg) => {
      const content = seg?.plain_text ?? seg?.text?.content ?? "";
      const ann = seg?.annotations || {};
      const href = seg?.href || seg?.text?.link?.url || null;
      let out = content;
      if (!out) return "";
      if (ann.code) out = `\`${out}\``;
      if (ann.bold) out = `**${out}**`;
      if (ann.italic) out = `*${out}*`;
      if (ann.strikethrough) out = `~~${out}~~`;
      if (href) out = `[${out}](${href})`;
      return out;
    })
    .join("");
}

function extractPlainText(arr) {
  if (!Array.isArray(arr)) return "";
  return arr.map((seg) => seg?.plain_text ?? seg?.text?.content ?? "").join("").trim();
}

function classifyNotionDatabase(rawDb, baseline) {
  const title = extractPlainText(rawDb?.title) || rawDb?.name || "(未命名数据库)";
  const normTitle = normalizeMatchText(title);
  const propNames = Object.keys(rawDb?.properties || {}).map((p) => p.trim());
  const normProps = new Set(propNames.map((p) => normalizeMatchText(p)));

  const stripFlowPrefix = (s) => s.replace(/^flow\s+/i, "").trim();
  const normTitleStripped = stripFlowPrefix(normTitle);

  // 1) 优先按基线标题精确匹配（兼容是否带 FLO.W / FLOW 前缀）
  for (const [dbKey, def] of Object.entries(baseline.databases)) {
    for (const candidateTitle of def.titles || []) {
      const normCand = normalizeMatchText(candidateTitle);
      if (normCand === normTitle || (normTitleStripped && stripFlowPrefix(normCand) === normTitleStripped)) {
        return { matched: true, dbKey, def, title, matchBy: "title" };
      }
    }
  }

  // 2) 其次按特征字段（signatureProps + 字段别名，匹配前统一 trim）
  let best = null;
  for (const [dbKey, def] of Object.entries(baseline.databases)) {
    const sigs = def.signatureProps || [];
    if (sigs.length === 0) continue;
    let hits = 0;
    for (const sig of sigs) {
      const fieldDef = def.fields?.[sig];
      const aliases = fieldDef?.aliases || [sig];
      if (aliases.some((a) => normProps.has(normalizeMatchText(a)))) {
        hits += 1;
      }
    }
    const ratio = hits / sigs.length;
    if (hits >= 2 && ratio >= 0.5) {
      if (!best || ratio > best.ratio || (ratio === best.ratio && hits > best.hits)) {
        best = { matched: true, dbKey, def, title, matchBy: `signatureProps(${hits}/${sigs.length})`, hits, ratio };
      }
    }
  }

  if (best) return best;
  return { matched: false, dbKey: null, def: null, title, matchBy: null };
}

// Pass 2：Relation 拓扑消歧（防「内容来源 DB」被生活库「主创管理」误判）
function disambiguateByRelationTopology(classifiedList, baseline) {
  const infoHubIds = new Set();
  const infoHubAuthorTargets = new Set();

  for (const item of classifiedList) {
    if (item.cls.dbKey !== "信息港口") continue;
    if (item.rawDb.id) infoHubIds.add(item.rawDb.id);
    if (item.rawDb.parent?.database_id) infoHubIds.add(item.rawDb.parent.database_id);

    // 读取信息港口的「出自 / 作者」relation 目标
    const authorProp = findPropertyInSchema(item.rawDb.properties, "信息港口", "出自", baseline);
    if (authorProp?.type === "relation" && authorProp.relation) {
      if (authorProp.relation.data_source_id) infoHubAuthorTargets.add(authorProp.relation.data_source_id);
      if (authorProp.relation.database_id) infoHubAuthorTargets.add(authorProp.relation.database_id);
    }
  }

  if (infoHubIds.size === 0) return;
  const sourceDef = baseline.databases["来源索引"];
  if (!sourceDef) return;

  for (const item of classifiedList) {
    if (item.cls.dbKey === "信息港口" || item.cls.dbKey === "摘录管理" || item.cls.dbKey === "书单分类") {
      continue;
    }
    const myId = item.rawDb.id;
    const myDbId = item.rawDb.parent?.database_id;
    const targetedByInfoAuthor =
      (myId && infoHubAuthorTargets.has(myId)) || (myDbId && infoHubAuthorTargets.has(myDbId));

    let pointsBackToInfoHub = false;
    for (const propDef of Object.values(item.rawDb.properties || {})) {
      if (propDef?.type !== "relation" || !propDef.relation) continue;
      if (
        (propDef.relation.data_source_id && infoHubIds.has(propDef.relation.data_source_id)) ||
        (propDef.relation.database_id && infoHubIds.has(propDef.relation.database_id))
      ) {
        pointsBackToInfoHub = true;
        break;
      }
    }

    if (targetedByInfoAuthor && pointsBackToInfoHub && item.cls.dbKey !== "来源索引") {
      item.cls = {
        matched: true,
        dbKey: "来源索引",
        def: sourceDef,
        title: item.cls.title,
        matchBy: "relationTopology(信息港口↔来源索引)"
      };
    }
  }
}

function findPropertyInSchema(schemaProps, dbKey, canonicalField, baseline, fieldOverrides = null, opts = {}) {
  return findPropertyInSchemaV3(schemaProps, dbKey, canonicalField, baseline, fieldOverrides, opts);
}

function findProperty(page, dbKey, canonicalField, baseline, fieldOverrides = null, discovery = null) {
  return findPropertyInSchema(page?.properties, dbKey, canonicalField, baseline, fieldOverrides, { discovery });
}

function auditDatabaseColumns(rawDb, dbKey, baseline, fieldOverrides = null) {
  const checks = KEY_COLUMN_CHECKS[dbKey];
  if (!checks || !rawDb?.properties) return [];
  const warnings = [];
  const props = rawDb.properties;
  const dbTitle = extractPlainText(rawDb.title) || dbKey;

  for (const chk of checks) {
    const found = findPropertyInSchema(props, dbKey, chk.field, baseline, fieldOverrides);
    if (!found) {
      const candidates = Object.entries(props)
        .filter(([, def]) => def?.type === chk.type || (chk.type === "status" && def?.type === "select"))
        .map(([name]) => `「${name.trim()}」`)
        .slice(0, 5);
      const candText = candidates.length > 0 ? `；库内同类型候选列：${candidates.join("、")}` : "";
      warnings.push(`《${dbTitle}》未匹配到关键列「${chk.field}」（用途：${chk.purpose}）${candText}`);
    }
  }
  return warnings;
}

function getPageTitle(page, dbKey, titleFieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, titleFieldKey, baseline, fieldOverrides, discovery);
  if (prop?.type === "title") {
    const t = extractPlainText(prop.title);
    if (t) return t;
  }
  for (const p of Object.values(page?.properties || {})) {
    if (p?.type === "title") {
      const t = extractPlainText(p.title);
      if (t) return t;
    }
  }
  return `未命名-${String(page?.id || "").slice(0, 8)}`;
}

function getPropRichText(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop) return "";
  if (prop.type === "rich_text") return extractPlainText(prop.rich_text);
  if (prop.type === "title") return extractPlainText(prop.title);
  return "";
}

function getPropSelect(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop) return null;
  if (prop.type === "select") return prop.select?.name ?? null;
  if (prop.type === "status") return prop.status?.name ?? null;
  if (prop.type === "multi_select") return prop.multi_select?.[0]?.name ?? null;
  return null;
}

function getPropMultiSelect(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop) return [];
  if (prop.type === "multi_select" && Array.isArray(prop.multi_select)) {
    return prop.multi_select.map((o) => o?.name).filter(Boolean);
  }
  if (prop.type === "select" && prop.select?.name) {
    return [prop.select.name];
  }
  return [];
}

function getPropPeopleNames(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop || prop.type !== "people" || !Array.isArray(prop.people)) return [];
  return prop.people.map((u) => formatNotionUser(u)).filter(Boolean);
}

function getPropStatusRaw(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop) return { name: null, group: null };
  if (prop.type === "status") {
    return { name: prop.status?.name ?? null, group: prop.status?.group ?? null };
  }
  if (prop.type === "select") {
    return { name: prop.select?.name ?? null, group: null };
  }
  return { name: null, group: null };
}

function getPropDate(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop) return null;
  if (prop.type === "date") return prop.date || null;
  if (prop.type === "created_time") return { start: prop.created_time, end: null };
  return null;
}

function getPropCreatedDate(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (prop?.type === "created_time" && prop.created_time) {
    return toIsoDate(prop.created_time);
  }
  if (prop?.type === "date" && prop.date?.start) {
    return toIsoDate(prop.date.start);
  }
  return toIsoDate(page?.created_time) || toIsoDate(new Date().toISOString());
}

function getPropRelationIds(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop || prop.type !== "relation" || !Array.isArray(prop.relation)) return [];
  return prop.relation.map((r) => r?.id).filter(Boolean);
}

function getPropCheckbox(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop || prop.type !== "checkbox") return false;
  return Boolean(prop.checkbox);
}

function getPropNumber(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop || prop.type !== "number") return null;
  return typeof prop.number === "number" && Number.isFinite(prop.number) ? prop.number : null;
}

function getPropUrl(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop) return null;
  if (prop.type === "url") return prop.url || null;
  if (prop.type === "rich_text") return extractPlainText(prop.rich_text) || null;
  return null;
}

function getPropFiles(page, dbKey, fieldKey, baseline, fieldOverrides = null, discovery = null) {
  const prop = findProperty(page, dbKey, fieldKey, baseline, fieldOverrides, discovery);
  if (!prop || prop.type !== "files" || !Array.isArray(prop.files)) return [];
  return prop.files
    .map((f) => ({
      name: f?.name || "attachment",
      url: f?.type === "file" ? f?.file?.url : f?.type === "external" ? f?.external?.url : null
    }))
    .filter((f) => Boolean(f.url));
}

function mapStatusToFlow(statusObj, dbKey, fieldKey, baseline) {
  const rawName = statusObj?.name;
  const rawGroup = statusObj?.group;
  const opts = baseline.databases?.[dbKey]?.fields?.[fieldKey]?.options || {};

  if (rawName) {
    const norm = normalizeMatchText(rawName);
    for (const [optKey, optDef] of Object.entries(opts)) {
      const aliases = [optKey, ...(optDef.aliases || [])];
      if (aliases.some((a) => normalizeMatchText(a) === norm)) {
        if (optDef.group === "in_progress") return "Doing";
        if (optDef.group === "complete") return "Done";
        if (optDef.group === "to_do") return "Todo";
      }
    }
    if (/doing|in progress|执行|執行|进行中|進行中/i.test(rawName)) return "Doing";
    if (/done|complete|finished|完成|已完成|归档|歸檔|放弃|放棄|已放弃|已放棄|archived|abandoned/i.test(rawName)) return "Done";
    if (/todo|to-do|inbox|not started|未开始|待办|待辦|收集|搁置|擱置|on hold/i.test(rawName)) return "Todo";
  }

  if (rawGroup === "in_progress") return "Doing";
  if (rawGroup === "complete") return "Done";
  if (rawGroup === "to_do") return "Todo";
  return "Todo";
}

function mapNoteType(rawType) {
  if (!rawType) return null;
  const s = String(rawType).trim();
  for (const code of ["Ask", "Exp", "How", "Idea", "Log", "Ref"]) {
    if (new RegExp(`^${code}(?:\\b|\\s|[-–—:])`, "i").test(s)) return code;
  }
  if (/经验|总结|复盘|經驗|總結/i.test(s)) return "Exp";
  if (/日志|过程|经历|日誌|過程/i.test(s)) return "Log";
  if (/困惑|疑问|难题|谜团|疑問|難題/i.test(s)) return "Ask";
  if (/方法|流程|指南/i.test(s)) return "How";
  if (/思考|灵感|观点|靈感|觀點/i.test(s)) return "Idea";
  if (/资源|摘录|工具|資源|摘錄/i.test(s)) return "Ref";
  return null;
}

function mapTaskType(rawType) {
  if (!rawType) return null;
  if (/日程|schedule/i.test(rawType)) return "日程";
  if (/待办|待辦|to-?do/i.test(rawType)) return "待办";
  return rawType.trim();
}

function mapContentCarrier(rawType) {
  if (!rawType) return null;
  const s = String(rawType).trim();
  if (/文章|article/i.test(s)) return "文章";
  if (/视频|影片|video/i.test(s)) return "视频";
  if (/帖子|貼文|post/i.test(s)) return "帖子";
  if (/播客|podcast/i.test(s)) return "播客";
  if (/书籍|書籍|book/i.test(s)) return "书籍";
  if (/课程|課程|course/i.test(s)) return "课程";
  return s;
}

function mapProjectType(rawType) {
  if (!rawType) return null;
  const map = {
    学习: "学习", 學習: "学习", Study: "学习",
    工作: "工作", Work: "工作",
    生活: "生活", Life: "生活",
    创作: "创作", 創作: "创作", Creation: "创作",
    旅游: "旅游", 旅遊: "旅游", Travel: "旅游",
    游戏: "游戏", 遊戲: "游戏", Gaming: "游戏",
    专题: "专题", 專題: "专题"
  };
  return map[rawType.trim()] || rawType.trim();
}

// ============================================================================
// 代理感知 S3 图片/封面下载 + 403/400 自动重刷 + SHA-256 去重 + 防吞图占位
// ============================================================================

function guessExtension(urlStr, contentType) {
  const ct = String(contentType || "").toLowerCase();
  if (ct.includes("image/png")) return ".png";
  if (ct.includes("image/jpeg") || ct.includes("image/jpg")) return ".jpg";
  if (ct.includes("image/webp")) return ".webp";
  if (ct.includes("image/gif")) return ".gif";
  if (ct.includes("image/svg")) return ".svg";
  if (ct.includes("application/pdf")) return ".pdf";

  try {
    const pathname = new URL(urlStr).pathname;
    const ext = path.extname(pathname).toLowerCase();
    if (/^\.(png|jpe?g|webp|gif|svg|pdf|mp4|mp3|m4a)$/.test(ext)) {
      return ext === ".jpeg" ? ".jpg" : ext;
    }
  } catch {
    // ignore URL parse error
  }
  return ".png";
}

function isDownloadableAssetUrl(urlStr) {
  if (!urlStr || typeof urlStr !== "string") return false;
  return /^https?:\/\//i.test(urlStr);
}

function hasProxyEnv() {
  return Boolean(
    process.env.HTTPS_PROXY ||
      process.env.HTTP_PROXY ||
      process.env.ALL_PROXY ||
      process.env.https_proxy ||
      process.env.http_proxy ||
      process.env.all_proxy
  );
}

function stripUrlQuery(urlStr) {
  try {
    const u = new URL(urlStr);
    return `${u.origin}${u.pathname}`;
  } catch {
    return String(urlStr || "").split("?")[0];
  }
}

function fetchViaCurl(urlStr, timeoutSec = 45) {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), "flow-asset-"));
  const hdrPath = path.join(tmpDir, "headers.txt");
  const bodyPath = path.join(tmpDir, "body.bin");
  try {
    const res = spawnSync(
      "curl",
      [
        "-sSL",
        "--connect-timeout",
        "15",
        "--max-time",
        String(timeoutSec),
        "-D",
        hdrPath,
        "-o",
        bodyPath,
        "-w",
        "%{http_code}",
        urlStr
      ],
      { encoding: "utf8", timeout: (timeoutSec + 5) * 1000 }
    );
    if (res.error) {
      return { ok: false, status: 0, error: res.error.message };
    }
    const statusCode = Number(String(res.stdout || "").trim()) || 0;
    let contentType = "";
    let retryAfter = null;
    if (fs.existsSync(hdrPath)) {
      const hdrText = fs.readFileSync(hdrPath, "utf8");
      const ctMatch = /^content-type:\s*(.+)$/gim;
      let m;
      while ((m = ctMatch.exec(hdrText)) !== null) contentType = m[1].trim();
      const raMatch = /^retry-after:\s*(.+)$/gim;
      while ((m = raMatch.exec(hdrText)) !== null) retryAfter = m[1].trim();
    }
    if (res.status === 0 && statusCode >= 200 && statusCode < 300 && fs.existsSync(bodyPath)) {
      return {
        ok: true,
        status: statusCode,
        buffer: fs.readFileSync(bodyPath),
        contentType
      };
    }
    return {
      ok: false,
      status: statusCode,
      retryAfter,
      error: statusCode ? `HTTP ${statusCode}` : (res.stderr || "curl 下载失败").trim()
    };
  } finally {
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    } catch {
      // ignore cleanup error
    }
  }
}

async function fetchBufferOnce(urlStr, useCurl) {
  if (useCurl) {
    return fetchViaCurl(urlStr);
  }
  try {
    const resp = await fetch(urlStr, { signal: AbortSignal.timeout(30_000) });
    if (resp.ok) {
      const arrayBuf = await resp.arrayBuffer();
      return {
        ok: true,
        status: resp.status,
        buffer: Buffer.from(arrayBuf),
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

async function fetchBufferWithRetry(urlStr, { maxRetries = 3, refreshUrlFn = null } = {}) {
  const retryScale = Number(process.env.FLOW_MIGRATE_RETRY_SCALE || "1");
  let currentUrl = urlStr;
  let refreshed = false;
  let useCurl = hasProxyEnv();
  let attempt = 0;

  while (true) {
    const res = await fetchBufferOnce(currentUrl, useCurl);
    if (res.ok) {
      return { buffer: res.buffer, contentType: res.contentType };
    }

    // S3 1 小时预签名链接过期（403 / 400 / 401）→ 自动重查 Notion 刷新新鲜链接再试一次
    if ((res.status === 403 || res.status === 400 || res.status === 401) && refreshUrlFn && !refreshed) {
      refreshed = true;
      try {
        const freshUrl = await refreshUrlFn();
        if (freshUrl && isDownloadableAssetUrl(freshUrl)) {
          currentUrl = freshUrl;
          continue;
        }
      } catch {
        // 刷新失败则继续报错走占位逻辑
      }
    }

    // Node fetch 网络错误时尝试切换 curl（兼容系统代理）并重试
    if (res.networkError && !useCurl && attempt < maxRetries) {
      useCurl = true;
      attempt += 1;
      await sleepMs(Math.max(10, Math.round(500 * attempt * retryScale)));
      continue;
    }

    if ((res.status === 429 || res.status >= 500 || res.status === 0) && attempt < maxRetries) {
      attempt += 1;
      const raMs = res.retryAfter && Number.isFinite(Number(res.retryAfter)) ? Number(res.retryAfter) * 1000 : 1000 * attempt;
      await sleepMs(Math.max(10, Math.round(raMs * retryScale)));
      continue;
    }

    throw new Error(`下载资源失败（${res.error || `HTTP ${res.status}`}）`);
  }
}

function makePendingAssetId(pageId, kind, hintName, fileIndex = 0) {
  return makePendingAssetIdV3(pageId, kind, hintName, fileIndex);
}

function makePendingAssetComment(assetId, hintName, mediaKind = "image", opts = {}) {
  return makePendingAssetCommentV3(assetId, hintName, mediaKind, opts);
}

function recordPendingAsset(
  ctx,
  {
    assetId,
    pageId,
    relPath,
    kind,
    mediaKind = "image",
    hintName,
    blockId = null,
    propField = null,
    fileIndex = 0,
    urlStr = "",
    errorMsg = "",
    retryable = true,
    circuitTripped = false
  }
) {
  if (!ctx?.state) return;
  if (!ctx.state.pendingAssets) ctx.state.pendingAssets = {};
  const host = getUrlHostname(urlStr);
  const hostTripped = Boolean(circuitTripped || (host && ctx.assetManager?.isDomainTripped?.(host)));
  ctx.state.pendingAssets[assetId] = {
    assetId,
    step: ctx.stepNum ?? null,
    pageId: pageId || null,
    relPath: relPath || null,
    kind: kind || "body-image",
    mediaKind: mediaKind || "image",
    hintName: sanitizeName(hintName || "asset").slice(0, 40),
    blockId,
    propField,
    fileIndex,
    host: host || null,
    urlBase: stripAssetUrlQuery(urlStr),
    retryable: retryable !== false && !hostTripped,
    circuitTripped: hostTripped,
    lastError: redactSecrets(errorMsg, ctx.authCtx),
    createdAt: new Date().toISOString()
  };
  if (ctx.assetManager?.exportTrippedDomains) {
    ctx.state.trippedAssetDomains = {
      ...(ctx.state.trippedAssetDomains || {}),
      ...ctx.assetManager.exportTrippedDomains()
    };
  }
  if (ctx.stepPendingAssetIds) {
    ctx.stepPendingAssetIds.add(assetId);
  }
}

async function downloadAndDedupeAsset(urlStr, hintName, ctx, { refreshUrlFn = null } = {}) {
  if (!isDownloadableAssetUrl(urlStr)) return null;

  if (ctx.dryRun) {
    const shortHint = sanitizeName(hintName || "asset").slice(0, 24) || "asset";
    const fakeHash = crypto.createHash("sha256").update(urlStr).digest("hex").slice(0, 8);
    const ext = guessExtension(urlStr, "");
    const filename = `${shortHint}-${fakeHash}${ext}`;
    ctx.dryRunDownloads.add(urlStr);
    return {
      filename,
      relPath: `工具/附件/${filename}`,
      sha256: null,
      newlyWritten: false,
      embedStyle: "embed",
      mediaKind: "image"
    };
  }

  if (ctx.urlDownloadCache.has(urlStr)) {
    return ctx.urlDownloadCache.get(urlStr);
  }
  if (!ctx.urlDownloadInFlight) {
    ctx.urlDownloadInFlight = new Map();
  }
  if (ctx.urlDownloadInFlight.has(urlStr)) {
    return ctx.urlDownloadInFlight.get(urlStr);
  }

  const runDownload = async () => {
    if (!ctx.assetManager) {
      ctx.assetManager = new AssetDownloadManager({
        initialTrippedDomains: ctx.state?.trippedAssetDomains || null
      });
    }
    let buffer;
    let inspection;
    try {
      const fetched = await ctx.assetManager.fetchAssetBuffer(urlStr, { refreshUrlFn });
      buffer = fetched.buffer;
      inspection = fetched.inspection;
    } catch (err) {
      if (ctx.state && ctx.assetManager?.exportTrippedDomains) {
        ctx.state.trippedAssetDomains = {
          ...(ctx.state.trippedAssetDomains || {}),
          ...ctx.assetManager.exportTrippedDomains()
        };
      }
      throw err;
    }

    const fullHash = crypto.createHash("sha256").update(buffer).digest("hex");
    const shortHash = fullHash.slice(0, 8);

    const existingFilename = ctx.state.assetHashes[fullHash];
    if (existingFilename) {
      const existingAbs = path.join(ctx.vaultPath, "工具/附件", existingFilename);
      if (fs.existsSync(existingAbs)) {
        const reused = {
          filename: existingFilename,
          relPath: `工具/附件/${existingFilename}`,
          sha256: fullHash,
          newlyWritten: false,
          embedStyle: inspection.embedStyle,
          mediaKind: inspection.mediaKind
        };
        ctx.urlDownloadCache.set(urlStr, reused);
        return reused;
      }
    }

    const shortHint = sanitizeName(hintName || "asset").slice(0, 24) || "asset";
    const ext = inspection.ext || ".bin";
    const filename = `${shortHint}-${shortHash}${ext}`;
    const relPath = `工具/附件/${filename}`;
    const absPath = path.join(ctx.vaultPath, relPath);

    fs.mkdirSync(path.dirname(absPath), { recursive: true });
    let newlyWritten = false;
    if (!fs.existsSync(absPath)) {
      fs.writeFileSync(absPath, buffer);
      newlyWritten = true;
      ctx.stepWrittenAttachments.add(relPath);
    }
    ctx.state.assetHashes[fullHash] = filename;

    const result = {
      filename,
      relPath,
      sha256: fullHash,
      newlyWritten,
      embedStyle: inspection.embedStyle,
      mediaKind: inspection.mediaKind
    };
    ctx.urlDownloadCache.set(urlStr, result);
    return result;
  };

  const p = runDownload();
  ctx.urlDownloadInFlight.set(urlStr, p);
  try {
    return await p;
  } finally {
    ctx.urlDownloadInFlight.delete(urlStr);
  }
}

// ============================================================================
// Notion v2 Markdown 引擎 + Obsidian 清洗器 + Block 回退渲染器
// ============================================================================

function splitByFencedCodeBlocks(mdText) {
  const lines = String(mdText ?? "").replace(/\r\n/g, "\n").split("\n");
  const segments = [];
  let buf = [];
  let inFence = false;
  let fenceChar = "";
  let fenceLen = 0;

  const flush = (isCode) => {
    if (buf.length > 0) {
      segments.push({ isCode, text: buf.join("\n") });
      buf = [];
    }
  };

  for (const line of lines) {
    if (!inFence) {
      const m = /^\s*(`{3,}|~{3,})/.exec(line);
      if (m) {
        flush(false);
        inFence = true;
        fenceChar = m[1][0];
        fenceLen = m[1].length;
        buf.push(line);
        continue;
      }
      buf.push(line);
    } else {
      buf.push(line);
      const closeRe = new RegExp(`^\\s*${fenceChar === "`" ? "`" : "~"}{${fenceLen},}\\s*$`);
      if (closeRe.test(line)) {
        flush(true);
        inFence = false;
        fenceChar = "";
        fenceLen = 0;
      }
    }
  }
  flush(inFence);
  return segments;
}

function htmlTableToGfm(tableHtml) {
  if (/colspan|rowspan/i.test(tableHtml)) return tableHtml;
  const rows = [];
  const trRe = /<tr[^>]*>([\s\S]*?)<\/tr>/gi;
  let trMatch;
  while ((trMatch = trRe.exec(tableHtml)) !== null) {
    const cells = [];
    const tdRe = /<(?:td|th)[^>]*>([\s\S]*?)<\/(?:td|th)>/gi;
    let tdMatch;
    while ((tdMatch = tdRe.exec(trMatch[1])) !== null) {
      const cell = tdMatch[1]
        .replace(/<br\s*\/?>/gi, "<br>")
        .replace(/\r?\n/g, " ")
        .replace(/\|/g, "\\|")
        .trim();
      cells.push(cell);
    }
    if (cells.length > 0) rows.push(cells);
  }
  if (rows.length === 0) return "";
  const colCount = Math.max(...rows.map((r) => r.length));
  const padRow = (r) => {
    const out = [...r];
    while (out.length < colCount) out.push("");
    return `| ${out.join(" | ")} |`;
  };
  const sep = `| ${Array(colCount).fill("---").join(" | ")} |`;
  return [padRow(rows[0]), sep, ...rows.slice(1).map(padRow)].join("\n");
}

function extractAttr(attrsStr, attrNames) {
  for (const name of attrNames) {
    const re = new RegExp(`${name}="([^"]*)"`, "i");
    const m = re.exec(attrsStr || "");
    if (m) return m[1];
  }
  return "";
}

function convertInlineHtmlToMarkdown(text) {
  let out = text;

  // 先处理结构化容器标签
  out = out.replace(/<empty-block\s*\/>/gi, "");
  out = out.replace(/<\/?(?:columns|column|tabs|synced-block(?:-reference)?)(?:\s+[^>]*)?>/gi, "\n\n");
  out = out.replace(/<tab([^>]*)>/gi, (_, attrs) => {
    const label = extractAttr(attrs, ["label", "title", "name"]);
    return label ? `\n\n#### ${label}\n\n` : "\n\n";
  });
  out = out.replace(/<\/tab>/gi, "\n\n");

  // <callout> -> Obsidian Callout
  out = out.replace(/<callout([^>]*)>([\s\S]*?)<\/callout>/gi, (_, _attrs, inner) => {
    const bodyLines = inner
      .trim()
      .split("\n")
      .map((l) => `> ${l}`);
    return `\n\n> [!note]\n${bodyLines.join("\n")}\n\n`;
  });

  // <details><summary>...</summary>...</details> 或 <toggle>...</toggle>
  out = out.replace(/<details[^>]*>\s*<summary>([\s\S]*?)<\/summary>([\s\S]*?)<\/details>/gi, (_, sum, body) => {
    const title = sum.replace(/<[^>]+>/g, "").trim() || "折叠内容";
    const bodyLines = body
      .trim()
      .split("\n")
      .map((l) => `> ${l}`);
    return `\n\n> [!abstract]- ${title}\n${bodyLines.join("\n")}\n\n`;
  });
  out = out.replace(/<toggle([^>]*)>([\s\S]*?)<\/toggle>/gi, (_, attrs, inner) => {
    const title = extractAttr(attrs, ["title", "summary"]);
    const trimmed = inner.trim();
    if (title) {
      const bodyLines = trimmed.split("\n").map((l) => `> ${l}`);
      return `\n\n> [!abstract]- ${title}\n${bodyLines.join("\n")}\n\n`;
    }
    return `\n\n${trimmed}\n\n`;
  });

  // <quote> -> blockquote
  out = out.replace(/<quote[^>]*>([\s\S]*?)<\/quote>/gi, (_, inner) => {
    const bodyLines = inner
      .trim()
      .split("\n")
      .map((l) => `> ${l}`);
    return `\n\n${bodyLines.join("\n")}\n\n`;
  });

  // <bookmark> / <link-preview> / <embed>
  out = out.replace(/<bookmark([^>]*)>([\s\S]*?)<\/bookmark>/gi, (_, attrs, inner) => {
    const url = extractAttr(attrs, ["source", "url"]);
    const label = inner.trim() || url;
    return url ? `[${label}](${url})` : label;
  });
  out = out.replace(/<bookmark([^>]*)\/>/gi, (_, attrs) => {
    const url = extractAttr(attrs, ["source", "url"]);
    return url ? `[${url}](${url})` : "";
  });
  out = out.replace(/<(?:link-preview|embed)([^>]*)\/?>/gi, (_, attrs) => {
    const url = extractAttr(attrs, ["url", "source"]);
    return url ? `[${url}](${url})` : "";
  });

  // <date start="..." end="..." />
  out = out.replace(/<date([^>]*)\/>/gi, (_, attrs) => {
    const start = extractAttr(attrs, ["start"]);
    const end = extractAttr(attrs, ["end"]);
    if (start && end) return `${start} ~ ${end}`;
    return start || "";
  });

  // <unknown ... />
  out = out.replace(/<unknown([^>]*)\/>/gi, (_, attrs) => {
    const alt = extractAttr(attrs, ["alt"]) || "unsupported";
    return `<!-- Notion 暂不支持的块：${alt} -->`;
  });

  // HTML <table> -> GFM 管道表（保留已有的 GFM 管道表）
  out = out.replace(/<table[^>]*>[\s\S]*?<\/table>/gi, (m) => htmlTableToGfm(m));

  // 行内 HTML 标签 -> 标准 Markdown（注意循环以支持嵌套 <b><i>...</i></b>）
  for (let pass = 0; pass < 3; pass += 1) {
    out = out.replace(/<code>([\s\S]*?)<\/code>/gi, (_, inner) => `\`${inner}\``);
    out = out.replace(/<(?:b|strong)>([\s\S]*?)<\/(?:b|strong)>/gi, (_, inner) => `**${inner}**`);
    out = out.replace(/<(?:i|em)>([\s\S]*?)<\/(?:i|em)>/gi, (_, inner) => `*${inner}*`);
    out = out.replace(/<(?:s|del)>([\s\S]*?)<\/(?:s|del)>/gi, (_, inner) => `~~${inner}~~`);
    out = out.replace(/<span[^>]*>([\s\S]*?)<\/span>/gi, "$1");
    out = out.replace(/<u[^>]*>([\s\S]*?)<\/u>/gi, "$1");
  }

  // <br> 在表格行内保留，表格行外转为换行
  out = out
    .split("\n")
    .map((line) => (/^\s*\|/.test(line) ? line : line.replace(/<br\s*\/?>/gi, "\n")))
    .join("\n");

  return out;
}

function rewriteNotionEntityTags(text, state) {
  return text.replace(
    /<(?:page|database|mention|folder)([^>]*)>([\s\S]*?)<\/(?:page|database|mention|folder)>/gi,
    (_, attrs, inner) => {
      const url = extractAttr(attrs, ["url"]);
      const label = inner.trim();
      if (url && state?.notionIdMap) {
        const m = /([0-9a-f]{32}|[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/i.exec(url);
        if (m) {
          const idNorm = m[1].includes("-") ? m[1].toLowerCase() : formatUuid32(m[1]);
          const mapped = state.notionIdMap[idNorm];
          if (mapped?.title) return `[[${mapped.title}]]`;
        }
      }
      return label || url || "";
    }
  );
}

function extractMediaUrlsFromMarkdown(mdText) {
  const urls = [];
  const xmlRe = /<(?:image|file|pdf|video|audio)([^>]*?)(?:\/>|>([\s\S]*?)<\/(?:image|file|pdf|video|audio)>)/gi;
  let m;
  while ((m = xmlRe.exec(mdText)) !== null) {
    const url = extractAttr(m[1], ["source", "src", "url"]);
    if (url && isDownloadableAssetUrl(url)) urls.push(url);
  }
  const mdImgRe = /!\[[^\]]*\]\((https?:\/\/[^)\s]+)\)/g;
  while ((m = mdImgRe.exec(mdText)) !== null) {
    urls.push(m[1]);
  }
  return urls;
}

async function localizeMediaInSegment(text, ctx, { pageId, relPath }) {
  let mediaIndex = 0;
  let refreshedUrlsCache = null;

  const buildRefreshFn = (originalUrl, idx) => async () => {
    if (!pageId || !ctx.client) return null;
    if (!refreshedUrlsCache) {
      const resp = await ctx.client.getPageMarkdown(pageId, { includeTranscript: true });
      refreshedUrlsCache = extractMediaUrlsFromMarkdown(resp?.markdown || "");
    }
    const origBase = stripUrlQuery(originalUrl);
    const byPath = refreshedUrlsCache.find((u) => stripUrlQuery(u) === origBase);
    return byPath || refreshedUrlsCache[idx] || null;
  };

  // 1) 处理 Notion v2 XML 媒体标签：<image source="..." /> / <file source="...">caption</file> / <pdf ...>
  const xmlRe = /<(image|file|pdf|video|audio)([^>]*?)(?:\/>|>([\s\S]*?)<\/\1>)/gi;
  const xmlMatches = [...text.matchAll(xmlRe)];
  let out = text;
  if (xmlMatches.length > 0) {
    const pieces = [];
    let lastPos = 0;
    for (const m of xmlMatches) {
      pieces.push(out.slice(lastPos, m.index));
      const tag = m[1].toLowerCase();
      const attrs = m[2] || "";
      const innerCaption = (m[3] || "").replace(/<[^>]+>/g, "").trim();
      const url = extractAttr(attrs, ["source", "src", "url"]);
      const caption = innerCaption || extractAttr(attrs, ["caption", "alt", "name"]);
      const idx = mediaIndex;
      mediaIndex += 1;

      if (url && isDownloadableAssetUrl(url)) {
        const hint = caption || ctx.currentTitle || tag;
        try {
          const dl = await downloadAndDedupeAsset(url, hint, ctx, {
            refreshUrlFn: buildRefreshFn(url, idx)
          });
          if (dl) {
            pieces.push(caption ? `![[${dl.filename}]]\n*${caption}*` : `![[${dl.filename}]]`);
          } else {
            pieces.push(m[0]);
          }
        } catch (err) {
          const assetId = makePendingAssetId(pageId, `body-${tag}`, hint, idx);
          recordPendingAsset(ctx, {
            assetId,
            pageId,
            relPath,
            kind: tag === "image" ? "body-image" : "body-file",
            hintName: hint,
            fileIndex: idx,
            urlStr: url,
            errorMsg: err.message
          });
          ctx.warnings.push(`媒体下载失败已留位（${ctx.currentTitle || pageId}）：${err.message}`);
          pieces.push(makePendingAssetComment(assetId, hint));
        }
      } else {
        pieces.push(caption || "");
      }
      lastPos = m.index + m[0].length;
    }
    pieces.push(out.slice(lastPos));
    out = pieces.join("");
  }

  // 2) 处理标准 Markdown 图片 ![alt](https://...)
  const imgRe = /!\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
  const imgMatches = [...out.matchAll(imgRe)];
  if (imgMatches.length > 0) {
    const pieces = [];
    let lastPos = 0;
    for (const m of imgMatches) {
      pieces.push(out.slice(lastPos, m.index));
      const alt = (m[1] || "").trim();
      const url = m[2];
      const idx = mediaIndex;
      mediaIndex += 1;
      const hint = alt || ctx.currentTitle || "image";

      try {
        const dl = await downloadAndDedupeAsset(url, hint, ctx, {
          refreshUrlFn: buildRefreshFn(url, idx)
        });
        if (dl) {
          pieces.push(alt ? `![[${dl.filename}]]\n*${alt}*` : `![[${dl.filename}]]`);
        } else {
          pieces.push(m[0]);
        }
      } catch (err) {
        const assetId = makePendingAssetId(pageId, "body-image", hint, idx);
        recordPendingAsset(ctx, {
          assetId,
          pageId,
          relPath,
          kind: "body-image",
          hintName: hint,
          fileIndex: idx,
          urlStr: url,
          errorMsg: err.message
        });
        ctx.warnings.push(`图片下载失败已留位（${ctx.currentTitle || pageId}）：${err.message}`);
        pieces.push(makePendingAssetComment(assetId, hint));
      }
      lastPos = m.index + m[0].length;
    }
    pieces.push(out.slice(lastPos));
    out = pieces.join("");
  }

  // 3) 兜底防线：严禁残留任何 prod-files-secure.s3 / X-Amz-Signature 链接
  const strayS3Re = /\[([^\]]*)\]\((https?:\/\/[^)\s]*(?:prod-files-secure\.s3|X-Amz-Signature=)[^)\s]*)\)|https?:\/\/[^\s)>\]]*(?:prod-files-secure\.s3|X-Amz-Signature=)[^\s)>\]]*/gi;
  const strayMatches = [...out.matchAll(strayS3Re)];
  if (strayMatches.length > 0) {
    const pieces = [];
    let lastPos = 0;
    for (const m of strayMatches) {
      pieces.push(out.slice(lastPos, m.index));
      const hint = (m[1] || ctx.currentTitle || "attachment").trim();
      const url = m[2] || m[0];
      const idx = mediaIndex;
      mediaIndex += 1;
      try {
        const dl = await downloadAndDedupeAsset(url, hint, ctx, {
          refreshUrlFn: buildRefreshFn(url, idx)
        });
        pieces.push(dl ? `![[${dl.filename}]]` : makePendingAssetComment(makePendingAssetId(pageId, "body-file", hint, idx), hint));
      } catch (err) {
        const assetId = makePendingAssetId(pageId, "body-file", hint, idx);
        recordPendingAsset(ctx, {
          assetId,
          pageId,
          relPath,
          kind: "body-file",
          hintName: hint,
          fileIndex: idx,
          urlStr: url,
          errorMsg: err.message
        });
        ctx.warnings.push(`S3 附件链接下载失败已留位（${ctx.currentTitle || pageId}）：${err.message}`);
        pieces.push(makePendingAssetComment(assetId, hint));
      }
      lastPos = m.index + m[0].length;
    }
    pieces.push(out.slice(lastPos));
    out = pieces.join("");
  }

  return out;
}

function formatAssetMarkdownRef(dl, caption = "", { preferCaptionLine = true } = {}) {
  const ref = dl.embedStyle === "link" ? `[[${dl.filename}]]` : `![[${dl.filename}]]`;
  if (preferCaptionLine && caption && dl.mediaKind === "image") {
    return `${ref}\n*${caption}*`;
  }
  if (caption && dl.embedStyle === "link") {
    return `${ref}（${caption}）`;
  }
  return ref;
}

async function cleanNotionV2Markdown(rawMd, ctx, { pageId, relPath, title = null } = {}) {
  if (!rawMd || !String(rawMd).trim()) return "";

  const pageTitle = title || pageId;
  if (!ctx.assetManager) {
    ctx.assetManager = new AssetDownloadManager({
      initialTrippedDomains: ctx.state?.trippedAssetDomains || null
    });
  }
  const knownDatabaseIds = ctx.knownDatabaseIds || buildKnownDatabaseIdSet(ctx.state);
  let refreshedUrlsPromise = null;

  const buildRefreshFn = (originalUrl, idx) => async () => {
    if (!pageId || !ctx.client || !isS3OrRefreshableUrl(originalUrl)) return null;
    if (!refreshedUrlsPromise) {
      refreshedUrlsPromise = ctx.client
        .getPageMarkdown(pageId, { includeTranscript: true })
        .then((resp) => extractMediaUrlsFromMarkdown(resp?.markdown || ""))
        .catch(() => []);
    }
    const urls = await refreshedUrlsPromise;
    const origBase = stripAssetUrlQuery(originalUrl);
    const byPath = urls.find((u) => stripAssetUrlQuery(u) === origBase);
    return byPath || urls[idx] || null;
  };

  const resolveMediaSlotsFn = async (mediaSlots) => {
    const resolvedBySlot = new Map();
    await ctx.assetManager.mapConcurrent(mediaSlots, async (slot) => {
      const { slotIdx, mediaIndex, tag, url, caption, rawMatch } = slot;

      // 1) 外链视频网页（YouTube/B站/Vimeo/Loom 等）直接降级为规范可点击 Markdown 链接，绝不抓 HTML 当 .png！
      if (isExternalVideoPageUrl(url)) {
        const label = caption || (tag === "video" ? "视频链接" : url);
        resolvedBySlot.set(slotIdx, `[${label}](${url})`);
        return;
      }

      if (!isDownloadableAssetUrl(url)) {
        resolvedBySlot.set(slotIdx, caption || rawMatch || "");
        return;
      }

      const hint = caption || pageTitle || tag || "asset";
      const guessedKind = mediaKindFromTag(tag, url);

      try {
        const dl = await downloadAndDedupeAsset(url, hint, ctx, {
          refreshUrlFn: buildRefreshFn(url, mediaIndex)
        });
        if (dl) {
          resolvedBySlot.set(slotIdx, formatAssetMarkdownRef(dl, caption));
        } else {
          resolvedBySlot.set(slotIdx, rawMatch || "");
        }
      } catch (err) {
        // 若被魔数门禁判定为 HTML 网页（非 S3 私有链接），且不是敏感 S3 签名链接，则直接降级可读外链
        if (err.reason === "html_or_error_page" && !isS3OrRefreshableUrl(url)) {
          resolvedBySlot.set(slotIdx, `[${caption || url}](${url})`);
          return;
        }
        const assetId = makePendingAssetId(pageId, `body-${tag}`, hint, mediaIndex);
        recordPendingAsset(ctx, {
          assetId,
          pageId,
          relPath,
          kind: guessedKind === "image" ? "body-image" : "body-file",
          mediaKind: guessedKind,
          hintName: hint,
          fileIndex: mediaIndex,
          urlStr: url,
          errorMsg: err.message,
          retryable: err.retryable !== false,
          circuitTripped: Boolean(err.circuitTripped)
        });
        ctx.warnings.push(`媒体下载失败已留位（${pageTitle}）：${err.message}`);
        resolvedBySlot.set(
          slotIdx,
          makePendingAssetComment(assetId, hint, guessedKind, {
            externalUrl: url,
            circuitTripped: Boolean(err.circuitTripped)
          })
        );
      }
    });
    return resolvedBySlot;
  };

  const astResult = await renderNotionMarkdownAsync(rawMd, {
    notionIdMap: ctx.state?.notionIdMap || {},
    knownDatabaseIds,
    resolveMediaSlotsFn
  });

  if (ctx.astStats) {
    for (const [k, v] of Object.entries(astResult.stats || {})) {
      if (k === "specialBlocks" && v && typeof v === "object") {
        if (!ctx.astStats.specialBlocks) ctx.astStats.specialBlocks = {};
        for (const [bk, bv] of Object.entries(v)) {
          ctx.astStats.specialBlocks[bk] = (ctx.astStats.specialBlocks[bk] || 0) + (Number(bv) || 0);
        }
      } else if (typeof v === "number") {
        ctx.astStats[k] = (ctx.astStats[k] || 0) + v;
      }
    }
  }

  return astResult.markdown;
}

async function renderBlocksToMarkdown(blocks, ctx, { pageId = null, relPath = null, indent = "", title = null } = {}) {
  if (!Array.isArray(blocks) || blocks.length === 0) return "";
  const pageTitle = title || pageId;
  const lines = [];

  for (let idx = 0; idx < blocks.length; idx += 1) {
    const blk = blocks[idx];
    const type = blk?.type;
    const data = blk?.[type] || {};
    let line = null;
    let childrenHandled = false;

    switch (type) {
      case "paragraph": {
        const text = extractRichText(data.rich_text);
        line = text ? `${indent}${text}` : "";
        break;
      }
      case "heading_1":
        line = `${indent}# ${extractRichText(data.rich_text)}`;
        break;
      case "heading_2":
        line = `${indent}## ${extractRichText(data.rich_text)}`;
        break;
      case "heading_3":
        line = `${indent}### ${extractRichText(data.rich_text)}`;
        break;
      case "heading_4":
        line = `${indent}#### ${extractRichText(data.rich_text)}`;
        break;
      case "bulleted_list_item":
        line = `${indent}- ${extractRichText(data.rich_text)}`;
        break;
      case "numbered_list_item":
        line = `${indent}1. ${extractRichText(data.rich_text)}`;
        break;
      case "to_do":
        line = `${indent}- [${data.checked ? "x" : " "}] ${extractRichText(data.rich_text)}`;
        break;
      case "quote":
        line = `${indent}> ${extractRichText(data.rich_text)}`;
        break;
      case "callout": {
        const text = extractRichText(data.rich_text);
        line = `${indent}> [!note]\n${indent}> ${text}`;
        break;
      }
      case "code": {
        const lang = data.language || "";
        const text = extractPlainText(data.rich_text);
        line = `${indent}\`\`\`${lang}\n${text}\n${indent}\`\`\``;
        break;
      }
      case "divider":
        line = `${indent}---`;
        break;
      case "bookmark":
        if (data.url) line = `${indent}- [${extractPlainText(data.caption) || data.url}](${data.url})`;
        break;
      case "link_preview":
      case "embed":
        if (data.url) line = `${indent}[${data.url}](${data.url})`;
        break;
      case "table": {
        const rows = (blk._children || []).filter((c) => c?.type === "table_row");
        if (rows.length > 0) {
          const parsedRows = rows.map((r) =>
            (r.table_row?.cells || []).map((cell) => extractRichText(cell).replace(/\|/g, "\\|").replace(/\r?\n/g, "<br>"))
          );
          const colCount = Math.max(...parsedRows.map((r) => r.length), 1);
          const pad = (r) => {
            const arr = [...r];
            while (arr.length < colCount) arr.push("");
            return `${indent}| ${arr.join(" | ")} |`;
          };
          const sep = `${indent}| ${Array(colCount).fill("---").join(" | ")} |`;
          line = [pad(parsedRows[0]), sep, ...parsedRows.slice(1).map(pad)].join("\n");
        }
        childrenHandled = true;
        break;
      }
      case "column_list":
      case "column":
      case "synced_block": {
        if (Array.isArray(blk._children) && blk._children.length > 0) {
          line = await renderBlocksToMarkdown(blk._children, ctx, { pageId, relPath, indent, title: pageTitle });
        }
        childrenHandled = true;
        break;
      }
      case "image":
      case "file":
      case "pdf":
      case "video":
      case "audio": {
        const url = data.type === "file" ? data.file?.url : data.external?.url;
        const caption = extractPlainText(data.caption) || data.name || "";
        const hint = caption || pageTitle || type;
        if (url) {
          const refreshUrlFn = blk.id
            ? async () => {
                const freshBlk = await ctx.client.getBlock(blk.id);
                const freshData = freshBlk?.[freshBlk?.type] || {};
                return freshData.type === "file" ? freshData.file?.url : freshData.external?.url;
              }
            : null;
          if (isExternalVideoPageUrl(url)) {
            line = `${indent}[${caption || url}](${url})`;
          } else {
            const guessedKind = mediaKindFromTag(type, url);
            try {
              const downloaded = await downloadAndDedupeAsset(url, hint, ctx, { refreshUrlFn });
              if (downloaded) {
                const ref = downloaded.embedStyle === "link" ? `[[${downloaded.filename}]]` : `![[${downloaded.filename}]]`;
                line = `${indent}${ref}`;
                if (downloaded.mediaKind === "image" && caption) line += `\n${indent}*${caption}*`;
              }
            } catch (err) {
              const assetId = makePendingAssetId(pageId, `body-${type}`, hint, idx);
              recordPendingAsset(ctx, {
                assetId,
                pageId,
                relPath,
                kind: guessedKind === "image" ? "body-image" : "body-file",
                mediaKind: guessedKind,
                hintName: hint,
                blockId: blk.id || null,
                fileIndex: idx,
                urlStr: url,
                errorMsg: err.message,
                retryable: err.retryable !== false,
                circuitTripped: Boolean(err.circuitTripped)
              });
              ctx.warnings.push(`媒体下载失败已留位（${pageTitle || "页面"}）：${err.message}`);
              line = `${indent}${makePendingAssetComment(assetId, hint, guessedKind, {
                externalUrl: url,
                circuitTripped: Boolean(err.circuitTripped),
                inline: false
              })}`;
            }
          }
        }
        break;
      }
      case "toggle":
        line = `${indent}- ${extractRichText(data.rich_text)}`;
        break;
      case "equation":
        if (data.expression) line = `${indent}$$\n${data.expression}\n$$`;
        break;
      case "meeting_notes":
      case "transcription": {
        const title = extractRichText(data.title) || "会议纪要";
        line = `${indent}### ${title}`;
        break;
      }
      default:
        break;
    }

    if (line !== null) lines.push(line);

    if (!childrenHandled && Array.isArray(blk?._children) && blk._children.length > 0) {
      const childMd = await renderBlocksToMarkdown(blk._children, ctx, { pageId, relPath, indent: `${indent}  `, title: pageTitle });
      if (childMd) lines.push(childMd);
    }
  }

  return lines.join("\n\n").replace(/\n{3,}/g, "\n\n").trim();
}

async function fetchAndRenderPageBody(pageId, relPath, ctx, { title = null } = {}) {
  // 铁律：--dry-run 绝不拉取任何页面正文与图片
  if (ctx.dryRun) return "";

  const displayTitle = title || ctx.currentTitle || pageId;
  const cacheName = `md_${pageId.replace(/-/g, "")}`;
  let mdResp = null;
  if (ctx.args.resume) {
    mdResp = readCache(ctx.vaultPath, cacheName, { maxAgeMs: S3_CACHE_TTL_MS });
  }

  if (!mdResp) {
    try {
      mdResp = await ctx.client.getPageMarkdown(pageId, { includeTranscript: true });
      if (mdResp && typeof mdResp.markdown === "string") {
        writeCache(ctx.vaultPath, cacheName, mdResp);
      }
    } catch (err) {
      if (err.isBlocked) throw err;
      // 单页 404 / 403 直接降级留注，不拖垮整步
      if (err.code === "object_not_found" || err.code === "restricted_resource") {
        ctx.warnings.push(`页面「${displayTitle}」正文无法读取（${err.code}），已降级跳过正文`);
        return `<!-- Notion 页面正文暂无法读取（${err.code}） -->`;
      }
      // 遇到 ai_block is not supported 或其他不支持块错误，平滑降级到 Block API（带单块容错）
      if (err.code === "unsupported_block") {
        recordCtxSpecialBlock(ctx, /ai_block/i.test(String(err.message || "")) ? "ai_block" : "unsupported_block");
        ctx.warnings.push(`页面「${displayTitle}」含不支持块（${err.code}），已自动降级为逐块容错拉取`);
        const blocks = await ctx.client.listBlockChildren(pageId, 0, ctx.warnings);
        return renderBlocksToMarkdown(blocks, ctx, { pageId, relPath, title: displayTitle });
      }
      throw err;
    }
  }

  let combinedMd = String(mdResp?.markdown || "");

  // BFS 递归补拉 unknown_block_ids（上限 500 + 最大深度 5 + 去重），超过 500 触发 Block API 双轨兜底
  const MAX_UNKNOWN_BLOCKS = 500;
  const MAX_BFS_DEPTH = 5;
  const inaccessibleBlockIds = [];
  const otherFailedBlockIds = [];
  let hitBfsLimit = false;

  if (Array.isArray(mdResp?.unknown_block_ids) && mdResp.unknown_block_ids.length > 0) {
    if (mdResp.unknown_block_ids.length > MAX_UNKNOWN_BLOCKS && ctx.client) {
      recordCtxSpecialBlock(ctx, "unknown_block_ids_truncated");
      ctx.warnings.push(
        `页面「${displayTitle}」截断块数（${mdResp.unknown_block_ids.length}）超 500 上限，自动降级 Block API 双轨补全`
      );
      const blocks = await ctx.client.listBlockChildren(pageId, 0, ctx.warnings);
      return renderBlocksToMarkdown(blocks, ctx, { pageId, relPath, title: displayTitle });
    }

    const visited = new Set([pageId]);
    const queue = mdResp.unknown_block_ids.map((id) => ({ id, depth: 1 }));
    let processedUnknown = 0;

    while (queue.length > 0 && processedUnknown < MAX_UNKNOWN_BLOCKS) {
      const { id: ubId, depth } = queue.shift();
      if (!ubId || visited.has(ubId)) continue;
      if (depth > MAX_BFS_DEPTH) {
        hitBfsLimit = true;
        continue;
      }
      visited.add(ubId);
      processedUnknown += 1;

      const ubNoDash = ubId.replace(/-/g, "");
      const tagPattern = new RegExp(`<unknown[^>]*(?:${ubId}|${ubNoDash})[^>]*\\/>`, "gi");
      try {
        const subResp = await ctx.client.getPageMarkdown(ubId, { includeTranscript: true });
        const subText = String(subResp?.markdown || "").trim();
        if (subText) {
          if (tagPattern.test(combinedMd)) {
            tagPattern.lastIndex = 0;
            combinedMd = combinedMd.replace(tagPattern, subText);
          } else {
            combinedMd = `${combinedMd}\n\n${subText}`;
          }
        }
        if (depth < MAX_BFS_DEPTH && Array.isArray(subResp?.unknown_block_ids)) {
          for (const childUb of subResp.unknown_block_ids) {
            if (childUb && !visited.has(childUb)) {
              queue.push({ id: childUb, depth: depth + 1 });
            }
          }
        } else if (Array.isArray(subResp?.unknown_block_ids) && subResp.unknown_block_ids.length > 0) {
          hitBfsLimit = true;
        }
      } catch (subErr) {
        if (subErr.isBlocked) throw subErr;
        // 遇到 unsupported_block / ai_block / tweet 时尝试单块 Block API 兜底提取
        if (subErr.code === "unsupported_block" && ctx.client) {
          recordCtxSpecialBlock(ctx, /ai_block/i.test(String(subErr.message || "")) ? "ai_block" : "unsupported_block");
          try {
            const subBlocks = await ctx.client.listBlockChildren(ubId, 0, ctx.warnings);
            const fallbackRendered = await renderBlocksToMarkdown(subBlocks, ctx, { pageId, relPath, title: displayTitle });
            if (fallbackRendered) {
              if (tagPattern.test(combinedMd)) {
                tagPattern.lastIndex = 0;
                combinedMd = combinedMd.replace(tagPattern, fallbackRendered);
              } else {
                combinedMd = `${combinedMd}\n\n${fallbackRendered}`;
              }
              continue;
            }
          } catch {
            // fall through to comment
          }
        }
        if (subErr.code === "object_not_found" || subErr.code === "restricted_resource") {
          inaccessibleBlockIds.push(ubId);
        } else {
          otherFailedBlockIds.push(ubId);
        }
        ctx.warnings.push(`页面「${displayTitle}」子块 ${ubId} 补拉失败已降级：${subErr.code || subErr.message}`);
        const fallbackNote = `<!-- Notion 块暂无法读取（${ubId}：${subErr.code || "skip"}） -->`;
        if (tagPattern.test(combinedMd)) {
          tagPattern.lastIndex = 0;
          combinedMd = combinedMd.replace(tagPattern, fallbackNote);
        }
      }
    }
    if (queue.length > 0) hitBfsLimit = true;
    if (hitBfsLimit) {
      recordCtxSpecialBlock(ctx, "unknown_block_ids_truncated");
    }
  }

  // 持久化补拉结果元信息至 md_*.json，供 verify-v3 精准区分「真超长截断」与「个别引用子块无权访问」
  if (mdResp && typeof mdResp === "object" && typeof mdResp.markdown === "string") {
    const hadUnknownIds = Array.isArray(mdResp.unknown_block_ids) && mdResp.unknown_block_ids.length > 0;
    const unresolvedTruncated = Boolean(
      mdResp.truncated === true && (hitBfsLimit || otherFailedBlockIds.length > 0 || !hadUnknownIds)
    );
    if (mdResp.truncated === true || inaccessibleBlockIds.length > 0 || otherFailedBlockIds.length > 0) {
      writeCache(ctx.vaultPath, cacheName, {
        ...mdResp,
        _v3Hydrated: true,
        _inaccessibleBlockIds: inaccessibleBlockIds,
        _unresolvedTruncated: unresolvedTruncated
      });
    }
  }

  return cleanNotionV2Markdown(combinedMd, ctx, { pageId, relPath, title: displayTitle });
}

// ============================================================================
// FLO.W Obsidian 1.0.40+ 模板生成器（对齐领域工作区与关联项目 Base 规范）
// ============================================================================

function areaRelationFilterLines(relationProps, areaLink, areaFile) {
  const props = Array.isArray(relationProps) ? relationProps : [relationProps];
  return [
    ...props.flatMap((property) => [
      `            - note["${property}"].contains(${areaLink})`,
      `            - note["${property}"] == ${areaLink}`
    ]),
    `            - file.links.contains(${areaLink})`,
    `            - ${areaFile}.links.contains(file.asLink())`
  ].join("\n");
}

function buildAreaWorkspaceFiles(areaName, frontmatterObj, callouts, extraBody) {
  const folderPath = `领域/${areaName}`;
  const areaPath = `${folderPath}/${areaName}.md`;
  const areaFile = `file("${escapeBaseString(areaPath)}")`;
  const areaLink = `${areaFile}.asLink()`;

  const renderCalloutSection = (type, title, desc, content) => {
    const body = content && content.trim() ? content.trim() : "1.\n2.\n3.";
    return `> [!${type}]- ${title}\n> ${desc}\n\n${body}`;
  };

  const areaBodyParts = [
    renderCalloutSection(
      "info",
      "领域目标",
      "你在这个方向上最想达成的事，相当于给自己定一个长期目标，告诉自己「我要往哪走」。",
      callouts.goal
    ),
    renderCalloutSection(
      "abstract",
      "领域描述",
      "写你做这件事的想法和理念。为什么要做？想创造什么价值？做着做着容易迷失时，翻回来看看这段话，能帮你重新找回当初的想法。",
      callouts.desc
    ),
    renderCalloutSection(
      "todo",
      "核心方向",
      "把大目标拆开，变成几条可以执行的路径，把「目标」变成「怎么干」。",
      callouts.direction
    ),
    renderCalloutSection(
      "question",
      "领域缺口",
      "自我诊断：现在缺什么？是资源不够、时间不够，还是认知有盲区？写出来提醒自己该补哪些短板。",
      callouts.gap
    ),
    renderCalloutSection(
      "tip",
      "领域校准",
      "定期回顾的时间点。比如每季度看一次：目标还对不对？方向要不要调整？防止埋头干活却走偏了。",
      callouts.calibration
    )
  ];
  const cleanedExtraBody = extraBody
    ? extraBody
        .replace(/^(?:\s*[-*_]{3,}\s*\n?)+/g, "")
        .replace(/(?:\n?\s*[-*_]{3,}\s*)+$/g, "")
        .trim()
    : "";
  if (cleanedExtraBody) {
    areaBodyParts.push(`## 领域正文\n\n${cleanedExtraBody}`);
  }

  const areaContent = `${serializeFrontmatter(frontmatterObj)}\n\n${areaBodyParts.join("\n\n")}\n`;

  const noteContent = `
> [!note]- 关联笔记
> 把一篇笔记的「关联领域」属性选中这个领域，或在笔记正文里链接领域本体，它就会自动出现在下面的表格里。

\`\`\`base
views:
  - type: table
    name: 关联笔记
    filters:
      and:
        - file.inFolder("笔记")
        - note["FLO.W"] == ["Note"]
        - or:
${areaRelationFilterLines("关联领域", areaLink, areaFile)}
    order:
      - file.name
      - 笔记类型
    columnSize:
      file.name: 350
\`\`\`
`;

  const taskContent = `
> [!note]- 关联任务
> 把一条任务的「关联领域」属性选中这个领域，或在任务正文里链接领域本体，它就会自动出现在下面的表格里。

\`\`\`base
views:
  - type: table
    name: 关联任务
    filters:
      and:
        - file.inFolder("任务")
        - note["FLO.W"] == ["Task"]
        - or:
${areaRelationFilterLines("关联领域", areaLink, areaFile)}
    order:
      - file.name
      - Status
      - 任务产出
    columnSize:
      file.name: 350
\`\`\`
`;

  const projectContent = `
> [!note]- 关联项目
> 把一个项目的「关联领域」属性选中这个领域，或在项目正文里链接领域本体，它就会自动出现在下面的表格里。

\`\`\`base
views:
  - type: table
    name: 关联项目
    filters:
      and:
        - file.inFolder("项目")
        - note["FLO.W"] == ["Project"]
        - or:
${areaRelationFilterLines("关联领域", areaLink, areaFile)}
    order:
      - file.name
      - Status
    columnSize:
      file.name: 350
\`\`\`
`;

  const clipContent = `
> [!note]- 关联剪藏
> 把一条剪藏的「关联」属性选中这个领域，或在剪藏正文里链接领域本体，它就会自动出现在下面的表格里。

\`\`\`base
views:
  - type: table
    name: 关联剪藏
    filters:
      and:
        - file.inFolder("信息")
        - or:
${areaRelationFilterLines(["关联", "关联去向"], areaLink, areaFile)}
    order:
      - file.name
      - 内容载体
      - Status
      - 捕获意图
      - 关联
    columnSize:
      file.name: 350
      note.捕获意图: 280
      note.关联: 180
\`\`\`
`;

  return {
    folderPath,
    areaPath,
    files: [
      { relPath: areaPath, content: areaContent },
      { relPath: `${folderPath}/${areaName} - 关联笔记.md`, content: noteContent.trimStart() },
      { relPath: `${folderPath}/${areaName} - 关联任务.md`, content: taskContent.trimStart() },
      { relPath: `${folderPath}/${areaName} - 关联项目.md`, content: projectContent.trimStart() },
      { relPath: `${folderPath}/${areaName} - 关联剪藏.md`, content: clipContent.trimStart() }
    ]
  };
}

function buildProjectDefaultBases(includeRelatedProjectsBase = false) {
  const parts = [
    `### 关联笔记

\`\`\`base
views:
  - type: table
    name: 关联笔记
    filters:
      and:
        - this.file.asLink() != null
        - file.inFolder("笔记")
        - note["FLO.W"] == ["Note"]
        - or:
            - note["关联项目"].contains(this.file.asLink())
            - note["关联项目"] == this.file.asLink()
            - file.links.contains(this.file.asLink())
            - this["关联笔记"].contains(file.asLink())
            - this["关联笔记"] == file.asLink()
            - this.file.links.contains(file.asLink())
    order:
      - file.name
      - 笔记类型
    columnSize:
      file.name: 350
\`\`\``,
    `### 关联任务

\`\`\`base
views:
  - type: table
    name: 关联任务
    filters:
      and:
        - this.file.asLink() != null
        - file.inFolder("任务")
        - note["FLO.W"] == ["Task"]
        - or:
            - note["关联项目"].contains(this.file.asLink())
            - note["关联项目"] == this.file.asLink()
            - file.links.contains(this.file.asLink())
            - this["关联任务"].contains(file.asLink())
            - this["关联任务"] == file.asLink()
            - this.file.links.contains(file.asLink())
    groupBy:
      property: Status
      direction: DESC
    order:
      - file.name
      - Status
    sort: []
    columnSize:
      file.name: 308
\`\`\``
  ];

  if (includeRelatedProjectsBase) {
    parts.push(`### 关联项目

\`\`\`base
views:
  - type: table
    name: 关联项目
    filters:
      and:
        - this.file.asLink() != null
        - file.path != this.file.path
        - file.inFolder("项目")
        - note["FLO.W"] == ["Project"]
        - or:
            - note["关联项目"].contains(this.file.asLink())
            - note["关联项目"] == this.file.asLink()
            - file.links.contains(this.file.asLink())
            - this["关联项目"].contains(file.asLink())
            - this["关联项目"] == file.asLink()
            - this.file.links.contains(file.asLink())
    order:
      - file.name
      - Status
    sort: []
    columnSize:
      file.name: 320
    quickAddFolder: "项目"
\`\`\``);
  }

  return parts.join("\n\n");
}

// ============================================================================
// 目标路径分配与 notion_id 幂等解析
// ============================================================================

function allocateTargetPath({ notionId, folder, desiredTitle, state, plannedPaths, plannedBasenames = null, vaultPath }) {
  return allocateTargetPathGlobal({
    notionId,
    folder,
    desiredTitle,
    state,
    plannedPaths,
    plannedBasenames,
    vaultPath,
    parseSimpleFrontmatter
  });
}

function dedupeWikilinks(titles) {
  const seen = new Set();
  const out = [];
  for (const t of titles) {
    if (!t) continue;
    const link = t.startsWith("[[") ? t : `[[${t}]]`;
    if (!seen.has(link)) {
      seen.add(link);
      out.push(link);
    }
  }
  return out;
}

function resolveTitlesFromIds(ids, state, allowedTypes = null) {
  const out = [];
  for (const id of ids || []) {
    const entry = state.notionIdMap[id];
    if (!entry) continue;
    if (allowedTypes && !allowedTypes.includes(entry.type)) continue;
    if (entry.title) out.push(entry.title);
  }
  return out;
}

function traceAreaTitlesFromIds(ids, state) {
  const areaTitles = [];
  const visited = new Set();

  const visit = (id) => {
    if (!id || visited.has(id)) return;
    visited.add(id);
    const entry = state.notionIdMap[id];
    if (!entry) return;
    if (entry.type === "Area") {
      areaTitles.push(entry.title);
      return;
    }
    for (const aid of entry.areaIds || []) {
      visit(aid);
    }
    for (const tid of entry.topicIds || []) {
      visit(tid);
    }
    for (const pid of entry.projectIds || []) {
      visit(pid);
    }
  };

  for (const id of ids || []) {
    visit(id);
  }
  return areaTitles;
}

// ============================================================================
// 目标库 1.0.40 完整性校验（doctor 与 verify 共用，严格只读）
// ============================================================================

function checkVaultStructure(vaultPath) {
  const errors = [];
  const warnings = [];
  const details = {
    exists: false,
    isZipFile: false,
    suggestedVaultPath: null,
    flowCoreVersion: null,
    basesPresent: 0,
    basesExpected: EXPECTED_23_BASES.length,
    missingBases: [],
    invalidBases: [],
    nonBuiltinMdCount: 0,
    existingUserNotesCount: 0,
    hasFlowCoreDataJson: false,
    nonEmptyVault: false
  };

  if (!vaultPath) {
    errors.push("未指定目标笔记库路径");
    return { ok: false, errors, warnings, details };
  }

  if (/\.zip$/i.test(String(vaultPath).trim())) {
    details.isZipFile = true;
    errors.push(`当前路径指向的是压缩包文件（.zip），请先双击解压成文件夹再使用：${vaultPath}`);
    return { ok: false, errors, warnings, details };
  }

  if (!fs.existsSync(vaultPath) || !fs.statSync(vaultPath).isDirectory()) {
    errors.push(`目标库目录不存在：${vaultPath}`);
    return { ok: false, errors, warnings, details };
  }
  details.exists = true;

  // 若根目录缺少 .obsidian/app.json，自动向下探测 1 层子目录寻找唯一合法的 1.0.40 笔记库
  if (!fs.existsSync(path.join(vaultPath, ".obsidian/app.json"))) {
    try {
      const candidates = [];
      for (const ent of fs.readdirSync(vaultPath, { withFileTypes: true })) {
        if (!ent.isDirectory() || ent.name.startsWith(".")) continue;
        const sub = path.join(vaultPath, ent.name);
        if (
          fs.existsSync(path.join(sub, ".obsidian/app.json")) &&
          fs.existsSync(path.join(sub, ".obsidian/plugins/flow-core/manifest.json"))
        ) {
          candidates.push(sub);
        }
      }
      if (candidates.length === 1) {
        details.suggestedVaultPath = candidates[0];
      }
    } catch {
      // ignore subdir probe failure
    }
  }

  const requiredFiles = [
    ".obsidian/app.json",
    ".obsidian/types.json",
    ".obsidian/plugins/flow-core/manifest.json",
    "工具/插件/FLO.W Core/配置/FLOW 自动路由规则.json",
    "工具/插件/FLO.W Core/模板/领域/领域本体.md"
  ];

  for (const rel of requiredFiles) {
    if (!fs.existsSync(path.join(vaultPath, rel))) {
      errors.push(`缺少 1.0.40 核心基线文件：${rel}`);
    }
  }

  const manifestPath = path.join(vaultPath, ".obsidian/plugins/flow-core/manifest.json");
  if (fs.existsSync(manifestPath)) {
    try {
      const m = JSON.parse(fs.readFileSync(manifestPath, "utf8"));
      details.flowCoreVersion = m.version || null;
      if (m.version && m.version !== "1.0.40") {
        warnings.push(`当前 FLO.W Core 版本为 ${m.version}（推荐基线为 1.0.40）`);
      }
    } catch {
      errors.push("无法解析 .obsidian/plugins/flow-core/manifest.json");
    }
  }

  for (const baseRel of EXPECTED_23_BASES) {
    const abs = path.join(vaultPath, baseRel);
    if (!fs.existsSync(abs)) {
      details.missingBases.push(baseRel);
      continue;
    }
    const content = fs.readFileSync(abs, "utf8");
    if (!/\bviews\s*:/m.test(content) || !/\bfilters\s*:/m.test(content)) {
      details.invalidBases.push(baseRel);
    } else {
      details.basesPresent += 1;
    }
  }

  if (details.missingBases.length > 0) {
    errors.push(`缺失 ${details.missingBases.length} 个 .base 文件：${details.missingBases.join("、")}`);
  }
  if (details.invalidBases.length > 0) {
    errors.push(`存在 ${details.invalidBases.length} 个结构异常的 .base 文件：${details.invalidBases.join("、")}`);
  }

  // 非空库检测（严格只读）：仅当库内存在非内置用户笔记（无 notion_id 的 .md）时才判为非空库；
  // 首次打开空白备用库生成的 .obsidian/plugins/flow-core/data.json 不触发非空库拦截。
  details.hasFlowCoreDataJson = fs.existsSync(path.join(vaultPath, ".obsidian/plugins/flow-core/data.json"));
  const nonBuiltinFiles = walkVaultMarkdownFiles(vaultPath);
  details.nonBuiltinMdCount = nonBuiltinFiles.length;
  let userNotesWithoutNotionId = 0;
  for (const f of nonBuiltinFiles) {
    if (/^领域\/[^/]+\/.+ - 关联(笔记|任务|项目|剪藏)\.md$/.test(f.relPath)) continue;
    try {
      const head = fs.readFileSync(f.absPath, "utf8").slice(0, 1200);
      if (!/^notion_id\s*:/m.test(head)) {
        userNotesWithoutNotionId += 1;
      }
    } catch {
      userNotesWithoutNotionId += 1;
    }
  }
  details.existingUserNotesCount = userNotesWithoutNotionId;
  details.nonEmptyVault = details.existingUserNotesCount > 0;

  return { ok: errors.length === 0, errors, warnings, details };
}

// ============================================================================
// 命令实现：doctor / status / discover
// ============================================================================

async function cmdDoctor(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const vaultPath = path.resolve(args.vault);
  const checks = [];
  let hasError = false;
  let authFailed = false;
  let identityMismatch = false;
  let networkProxyError = false;
  let vaultFailed = false;

  // 1. Node 版本
  const nodeMajor = Number(process.versions.node.split(".")[0]);
  if (nodeMajor >= MIN_NODE_MAJOR) {
    checks.push({ ok: true, label: "Node.js 版本", detail: `v${process.versions.node}（满足 >= ${MIN_NODE_MAJOR}）` });
  } else {
    hasError = true;
    checks.push({ ok: false, label: "Node.js 版本", detail: `v${process.versions.node}（需要 >= ${MIN_NODE_MAJOR}）` });
  }

  // 2. ntn CLI 探测与版本
  const ntnBin = findNtnBinary();
  const authCtx = loadAuthContext(vaultPath, { readOnly: true });
  let ntnClient = null;
  let idCheck = null;
  try {
    if (ntnBin) {
      ntnClient = new NtnReadOnlyClient(ntnBin, authCtx, { transport: args.transport });
      try {
        const ver = ntnClient.getVersion();
        checks.push({ ok: true, label: "Notion CLI (ntn)", detail: `${ntnBin}（${ver}，API ${NOTION_API_VERSION}）` });
      } catch (err) {
        hasError = true;
        checks.push({ ok: false, label: "Notion CLI (ntn)", detail: `${ntnBin}（版本探测失败：${err.message}）` });
      }
    } else {
      hasError = true;
      checks.push({
        ok: false,
        label: "Notion CLI (ntn)",
        detail: "未找到 ntn 可执行文件（已检查 NTN_BIN / PATH / 常见安装目录）"
      });
    }

    // 3. 鉴权状态 + 通道/凭证来源/身份一致性门禁（只读检测，绝不泄露 Token）
    if (ntnClient) {
      idCheck = await ntnClient.verifyIdentityConsistency();
      const extraWarn = authCtx.envFileWarning ? `；注意：${authCtx.envFileWarning}` : "";
      if (idCheck.ok && idCheck.consistent) {
        const verifyNote =
          idCheck.transport === "http2"
            ? "，HTTP /v1/users/me 与 ntn whoami 身份 100% 一致"
            : idCheck.networkProbeDowngraded || idCheck.proxyAutoDowngraded
              ? "（检测到当前网络直连受限，已自动切换兼容模式）"
              : "";
        checks.push({
          ok: true,
          label: "Notion 只读鉴权与身份一致性",
          detail: `已就绪（transport=${idCheck.transport}，tokenSource=${idCheck.tokenSource}，身份：${idCheck.botName}，工作区：${idCheck.workspace}${verifyNote}）${extraWarn}`
        });
      } else if (idCheck.networkError) {
        hasError = true;
        networkProxyError = true;
        checks.push({
          ok: false,
          label: "Notion 只读鉴权与身份一致性",
          detail: `网络或代理连接异常（transport=${idCheck.transport}，tokenSource=${idCheck.tokenSource}）：${idCheck.error || idCheck.reasons.join("；")}。请检查网络/代理或改用 --transport cli 重试`
        });
      } else if (idCheck.cliIdentity && !idCheck.consistent) {
        hasError = true;
        identityMismatch = true;
        checks.push({
          ok: false,
          label: "Notion 只读鉴权与身份一致性",
          detail: `身份一致性门禁拦截（transport=${idCheck.transport}，tokenSource=${idCheck.tokenSource}）：${idCheck.error || idCheck.reasons.join("；")}。已阻断防错号少拉，请加 --transport cli 降级或清理过期凭据文件`
        });
      } else {
        hasError = true;
        authFailed = true;
        checks.push({
          ok: false,
          label: "Notion 只读鉴权与身份一致性",
          detail: `未就绪（transport=${idCheck.transport}，tokenSource=${idCheck.tokenSource}）。请先在本机完成 ntn login，或配置 NOTION_API_TOKEN`
        });
      }
    }
  } finally {
    if (ntnClient) ntnClient.close();
  }

  // 4. 目标库 1.0.40、非空库检测与 23 个 .base 完整性（严格只读）
  const vaultCheck = checkVaultStructure(vaultPath);
  if (vaultCheck.ok) {
    checks.push({
      ok: true,
      label: "目标库 1.0.40 完整性",
      detail: `通过（FLO.W Core ${vaultCheck.details.flowCoreVersion || "未知"}，23/23 个 .base 完整）`
    });
  } else {
    hasError = true;
    vaultFailed = true;
    const suggestNote = vaultCheck.details.suggestedVaultPath
      ? `（在子目录中找到合法的 1.0.40 笔记库：${vaultCheck.details.suggestedVaultPath}）`
      : "";
    checks.push({
      ok: false,
      label: "目标库 1.0.40 完整性",
      detail: `${vaultCheck.errors.join("；")}${suggestNote}`
    });
  }

  const nonEmptyBlocked = Boolean(!hasError && vaultCheck.details.nonEmptyVault && !args.allowNonEmpty);
  const existingState = readState(vaultPath);
  const stateDesc = existingState
    ? `已存在 .flow-migration/state.json（最近更新：${existingState.updatedAt}）`
    : "尚未创建迁移状态（库内无 .flow-migration 目录，保持纯净）";

  console.log(`=== FLO.W Notion → Obsidian 迁移环境体检（只读 / v${TOOL_VERSION}）===`);
  console.log(`目标库：${vaultPath}`);
  if (idCheck) {
    console.log(
      `有效通道：transport=${idCheck.transport}｜tokenSource=${idCheck.tokenSource}｜bot/user=${idCheck.botName || "未知"}｜workspace=${idCheck.workspace || "未知"}`
    );
    if (idCheck.networkProbeDowngraded || idCheck.proxyAutoDowngraded) {
      console.log("[提示] 检测到当前网络直连受限，已自动切换兼容模式（cli）。");
    }
  }
  for (const c of checks) {
    console.log(`${c.ok ? "[通过]" : "[失败]"} ${c.label}：${c.detail}`);
  }
  for (const w of vaultCheck.warnings) {
    console.log(`[提示] ${w}`);
  }
  if (vaultCheck.details.suggestedVaultPath) {
    console.log(`[建议路径] ${vaultCheck.details.suggestedVaultPath}`);
  }
  if (vaultCheck.details.nonEmptyVault) {
    console.log(
      `[非空库提醒] nonEmptyVault=true（非内置笔记 ${vaultCheck.details.nonBuiltinMdCount} 篇，其中无 notion_id 旧笔记 ${vaultCheck.details.existingUserNotesCount} 篇，data.json=${vaultCheck.details.hasFlowCoreDataJson ? "存在" : "无"}）。建议使用全新解压的空白备用库；如确认要搬入当前库，请加 --allow-non-empty 显式放行。`
    );
  } else if (vaultCheck.details.hasFlowCoreDataJson) {
    console.log(`[空白库核验] nonEmptyVault=false（检测到空白库配置 flow-core/data.json，无用户笔记，可直接开始迁移）`);
  } else {
    console.log(`[空白库核验] nonEmptyVault=false（纯净空白库，可直接开始迁移）`);
  }
  console.log(`[状态] ${stateDesc}`);
  console.log(
    hasError
      ? "\n结论：体检未通过，请先修复上述失败项。"
      : nonEmptyBlocked
        ? "\n结论：环境均已就绪，但检测到目标库已有旧笔记或历史数据，等待确认是否改用全新空白备用库。"
        : "\n结论：环境体检全部通过（严格只读，未向目标库写入任何文件）。"
  );

  const passCount = checks.filter((c) => c.ok).length;
  const nextAction = vaultCheck.details.isZipFile
    ? "vault_is_zip_unzip_first"
    : !hasError && nonEmptyBlocked
      ? "non_empty_vault_confirm_backup"
      : !hasError
        ? "doctor_ok_ask_root_page"
        : networkProxyError
          ? "network_proxy_error_retry_or_cli"
          : identityMismatch
            ? "auth_identity_mismatch_use_cli"
            : authFailed
              ? "auth_missing_guide_ntn_login"
              : vaultFailed
                ? "vault_invalid_ask_correct_folder"
                : "env_missing_fix_prereqs";

  const exitCode = hasError ? 1 : nonEmptyBlocked ? 2 : 0;
  // 若目标库已有 .flow-migration/state.json，仅增量更新轻量 telemetry；绝不向空白库创建 .flow-migration 目录
  if (existingState) {
    try {
      mergeTelemetryIntoState(existingState, {
        client: ntnClient,
        transportOverride: idCheck?.transport || null,
        fallbackReasonOverride: identityMismatch
          ? "identity_mismatch"
          : networkProxyError
            ? "proxy_timeout"
            : null,
        command: "doctor",
        nextAction,
        exitCode,
        clientHint: detectClientHint(args)
      });
      writeState(vaultPath, existingState);
    } catch {
      // ignore telemetry write error
    }
  }
  printStructuredSummary({
    command: "doctor",
    status: hasError ? "error" : nonEmptyBlocked ? "warn" : "ok",
    exitCode,
    counts: {
      passed: passCount,
      total: checks.length,
      existing_user_notes: vaultCheck.details.existingUserNotesCount,
      non_builtin_notes: vaultCheck.details.nonBuiltinMdCount
    },
    extra:
      [
        `version=${TOOL_VERSION}`,
        `nonEmptyVault=${vaultCheck.details.nonEmptyVault ? "true" : "false"}`,
        idCheck ? `transport=${idCheck.transport} tokenSource=${idCheck.tokenSource}` : null,
        vaultCheck.details.suggestedVaultPath ? `suggestedVaultPath=${vaultCheck.details.suggestedVaultPath}` : null
      ]
        .filter(Boolean)
        .join(" ") || null,
    nextAction
  });
  return exitCode;
}

function cmdStatus(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const vaultPath = path.resolve(args.vault);
  const state = readState(vaultPath);

  console.log("=== FLO.W Notion → Obsidian 迁移进度 ===");
  console.log(`目标库：${vaultPath}`);

  if (!state) {
    console.log("当前状态：尚未开始迁移。");
    if (args.cliHints) {
      console.log(`下一步命令：node scripts/migrate.mjs discover --vault "${vaultPath}" --root-page "<Notion根页面链接>" --dry-run`);
    }
    printStructuredSummary({
      command: "status",
      status: "ok",
      exitCode: 0,
      counts: { completed_steps: 0, total_steps: 7 },
      nextAction: "not_started_ask_root_page"
    });
    return 0;
  }

  if (state.rootPageId) {
    console.log(`已锁定 Notion 根页面：《${state.rootPageTitle || "未知"}》（${state.rootPageId}）`);
  }

  let nextStep = null;
  let completedSteps = 0;
  for (const meta of STEP_META) {
    const rec = state.steps[String(meta.step)];
    let statusText = "未开始";
    if (rec?.confirmed) {
      statusText = `已确认放行（${rec.confirmedAt}）`;
      completedSteps += 1;
    } else if (rec?.status === "running") {
      const done = rec.progress?.completed ?? rec.completedPageIds?.length ?? 0;
      const total = rec.progress?.total ?? rec.totalPlanned ?? done;
      statusText = `正在搬运第 ${meta.step} 步（已搬 ${done} / ${total} 篇）`;
    } else if (rec?.status === "partial") {
      const done = rec.completedPageIds?.length ?? 0;
      const total = rec.totalPlanned ?? done;
      const fail = rec.failedItems?.length ?? 0;
      statusText = `部分完成（已搬 ${done}/${total}，失败 ${fail}）`;
    } else if (rec?.status === "applied") {
      statusText = `已落盘待确认（写入 ${rec.writtenFiles?.length ?? 0} 个文件）`;
    } else if (rec?.dryRunAt) {
      statusText = `已预演待落盘（${rec.dryRunAt}）`;
    }
    console.log(`  Step ${meta.step} (${meta.key}) ${meta.name}：${statusText}`);

    if (nextStep === null && !rec?.confirmed) {
      nextStep = { meta, rec };
    }
  }

  const pendingAssetCount = Object.keys(state.pendingAssets || {}).length;
  if (pendingAssetCount > 0) {
    console.log(`待补下载图片/封面：${pendingAssetCount} 个`);
  }

  let nextAction = "all_steps_confirmed_run_verify";
  if (nextStep) {
    const n = nextStep.meta.step;
    if (nextStep.rec?.status === "running") {
      nextAction = `step_${n}_running_in_progress`;
    } else if (nextStep.rec?.status === "partial") {
      nextAction = `step_${n}_partial_continue_or_retry`;
    } else if (nextStep.rec?.status === "applied") {
      nextAction = `step_${n}_applied_ask_confirm`;
    } else if (nextStep.rec?.dryRunAt) {
      nextAction = `step_${n}_previewed_ask_apply`;
    } else {
      nextAction = n === 0 ? "discover_ask_apply" : `step_${n}_ready_for_dry_run`;
    }
  }

  printStructuredSummary({
    command: "status",
    step: nextStep ? nextStep.meta.step : 6,
    status: "ok",
    exitCode: 0,
    counts: { completed_steps: completedSteps, total_steps: 7, pending_assets: pendingAssetCount },
    nextAction
  });
  return 0;
}

async function cmdDiscover(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  if (args.dryRun && args.apply) {
    console.error("错误：--dry-run 与 --apply 不能同时指定。");
    return 1;
  }

  const vaultPath = path.resolve(args.vault);
  const existingState = readState(vaultPath);
  const rawRootInput = args.rootPage || existingState?.rootPageId || null;
  if (!rawRootInput) {
    console.error("安全门禁拦截：执行 discover 必须通过 --root-page <Notion 页面 URL 或 32 位 ID> 锁定要迁移的 FLO.W 根页面（或「核心数据」页），严禁全工作区混扫！");
    printStructuredSummary({
      command: "discover",
      step: 0,
      status: "blocked",
      exitCode: 2,
      nextAction: "missing_root_page_ask_user"
    });
    return 2;
  }

  let rootPageId;
  try {
    rootPageId = parseNotionRootPageId(rawRootInput);
  } catch (err) {
    console.error(`参数错误：${err.message}`);
    return 1;
  }

  const isDryRun = args.dryRun;
  const baseline = loadBaseline();
  const vaultCheck = checkVaultStructure(vaultPath);
  if (!vaultCheck.ok) {
    console.error(`目标库体检未通过：\n- ${vaultCheck.errors.join("\n- ")}`);
    return 1;
  }

  const mergedOverrides = { ...(existingState?.fieldOverrides || {}), ...(args.fieldMap || {}) };
  let client = null;
  let idCheck = null;
  let subtreeScan = null;
  try {
    if (args.resume) {
      const cached = readCache(vaultPath, "discovery_raw");
      if (cached && cached.rootPageId === rootPageId && Array.isArray(cached.databases)) {
        subtreeScan = cached;
      }
    }
    if (!subtreeScan && !isDryRun) {
      const tempCached = readDryRunTempCache(vaultPath, `discovery_${rootPageId.replace(/-/g, "")}`);
      if (tempCached && tempCached.rootPageId === rootPageId && Array.isArray(tempCached.databases)) {
        subtreeScan = tempCached;
      }
    }
    if (!subtreeScan) {
      const ntnBin = findNtnBinary();
      if (!ntnBin) {
        console.error("错误：未找到 ntn 可执行文件，请先运行 doctor 排查。");
        return 1;
      }
      const authCtx = loadAuthContext(vaultPath, { readOnly: isDryRun });
      client = new NtnReadOnlyClient(ntnBin, authCtx, { transport: args.transport });
      idCheck = await client.verifyIdentityConsistency();
      if (!idCheck.consistent) {
        const isNet = Boolean(idCheck.networkError);
        console.error(
          isNet
            ? `网络或代理连接失败（transport=${idCheck.transport}，tokenSource=${idCheck.tokenSource}）：${idCheck.error || idCheck.reasons.join("；")}\n请检查网络/代理连接或加 --transport cli 重试。`
            : `身份一致性门禁拦截（transport=${idCheck.transport}，tokenSource=${idCheck.tokenSource}）：${idCheck.error || idCheck.reasons.join("；")}\n已阻断盘点防止错号少拉，请加 --transport cli 降级或清理过期凭据文件后重试。`
        );
        printStructuredSummary({
          command: "discover",
          step: 0,
          status: "blocked",
          exitCode: 1,
          extra: `transport=${idCheck.transport} tokenSource=${idCheck.tokenSource}`,
          nextAction: isNet ? "network_proxy_error_retry_or_cli" : "auth_identity_mismatch_use_cli"
        });
        return 1;
      }
      if (idCheck.networkProbeDowngraded) {
        console.log("[提示] 检测到当前网络直连受限，已自动切换兼容模式（cli）。");
      }
      try {
        subtreeScan = await client.discoverSubtreeDatabases(rootPageId);
      } catch (scanErr) {
        if (scanErr.isBlocked) throw scanErr;
        const isViewLink = hasDatabaseViewParam(rawRootInput);
        if (scanErr.code === "object_not_found" || scanErr.code === "restricted_resource" || scanErr.httpStatus === 404 || scanErr.httpStatus === 403) {
          let isDatabaseId = false;
          try {
            const dbProbe = await client.getDatabase(rootPageId);
            if (dbProbe && dbProbe.object === "database") isDatabaseId = true;
          } catch {
            // not an accessible database either
          }
          if (isDatabaseId || isViewLink) {
            console.error(
              `链接类型提示：你提供的是单个数据库视图链接（${rootPageId}），而非包含全部核心库的「核心数据 / 数据核心」父页面链接。请返回它的上一级「核心数据」页面再点击「··· → 拷贝链接」重试。`
            );
            printStructuredSummary({
              command: "discover",
              step: 0,
              status: "blocked",
              exitCode: 2,
              nextAction: "root_is_single_database_ask_parent"
            });
            return 2;
          }
          console.error(
            `访问权限提示：当前授权账号无法读取页面（${rootPageId}，原因：${scanErr.code || scanErr.httpStatus}）。请确认已登录包含 FLO.W 模板的工作区，或在运行 ntn login 时勾选了该页面权限。`
          );
          printStructuredSummary({
            command: "discover",
            step: 0,
            status: "blocked",
            exitCode: 2,
            nextAction: "root_page_inaccessible_check_auth"
          });
          return 2;
        }
        throw scanErr;
      }
      if (isDryRun) {
        writeDryRunTempCache(vaultPath, `discovery_${rootPageId.replace(/-/g, "")}`, subtreeScan);
      }
    }

  const rootPageTitle = subtreeScan.rootPageTitle;
  const rawDbs = subtreeScan.databases || [];
  const ignoredShellsCount = subtreeScan.stats?.ignoredInlineShellsCount || subtreeScan.ignoredInlineShells?.length || 0;

  // 四维融合识别引擎（信号 A 模糊标题 + 信号 B 类型签名 + 信号 C 全图 Relation 拓扑子图推断）
  const classifiedList = classifyDatabasesFourDim(rawDbs, baseline);

  const migratableByStep = { 1: [], 2: [], 3: [], 4: [], 5: [], 6: [] };
  const migratableMap = {};
  const skipped = [];
  const unknown = [];
  const columnWarnings = [];
  const columnConflictHints = [];
  const suggestedOverrides = {};
  const duplicateWarnings = [];

  for (const { rawDb, cls } of classifiedList) {
    const info = {
      id: rawDb.id,
      databaseId: rawDb.parent?.database_id || rawDb.id,
      object: rawDb.object || "data_source",
      title: cls.title,
      dbKey: cls.dbKey,
      step: cls.def?.step ?? null,
      stepKey: cls.def?.stepKey ?? null,
      category: cls.def?.category ?? "unknown",
      skipReason: cls.def?.skipReason ?? null,
      matchBy: cls.matchBy,
      confidence: cls.confidence ?? 1,
      propertyCount: Object.keys(rawDb.properties || {}).length,
      properties: simplifySchemaProperties(rawDb.properties)
    };

    if (cls.matched && cls.def.migratable) {
      migratableByStep[cls.def.step].push(info);
      if (!migratableMap[cls.dbKey]) migratableMap[cls.dbKey] = [];
      migratableMap[cls.dbKey].push(info);
    } else if (cls.matched && !cls.def.migratable) {
      skipped.push(info);
    } else {
      unknown.push(info);
    }
  }

  // 待全部核心库锚定后执行列体检与同槽多列冲突检测（支持 Relation 拓扑自动绑定改名列）
  const discoverySnapshot = { migratableMap };
  for (const { rawDb, cls } of classifiedList) {
    if (cls.matched && cls.def.migratable) {
      const audit = auditDatabaseColumnsV3(rawDb, cls.dbKey, baseline, KEY_COLUMN_CHECKS, mergedOverrides, {
        discovery: discoverySnapshot
      });
      columnWarnings.push(...audit.warnings);
      columnConflictHints.push(...audit.conflictHints);
      for (const [k, v] of Object.entries(audit.suggestedOverrides)) {
        suggestedOverrides[k] = { ...(suggestedOverrides[k] || {}), ...v };
      }
    }
  }

  // 检查重复核心库预警
  for (const [dbKey, list] of Object.entries(migratableMap)) {
    if (list.length >= 2) {
      const desc = list.map((d) => `「${d.title}」(${d.propertyCount}列)`).join("、");
      duplicateWarnings.push(`核心库「${dbKey}」在子树内命中 ${list.length} 个重复数据源：${desc}，请确认是否含备份副本`);
    }
  }

  let migratableCount = 0;
  for (let s = 1; s <= 6; s += 1) migratableCount += migratableByStep[s].length;

  // 误给主页/仪表盘时，检测 link_to_page 精准指路「核心数据 / 数据核心」页
  let dashboardHint = null;
  if (migratableCount < 3 && Array.isArray(subtreeScan.linkedPageIds) && subtreeScan.linkedPageIds.length > 0) {
    if (!client) {
      const ntnBin = findNtnBinary();
      if (ntnBin) {
        client = new NtnReadOnlyClient(ntnBin, loadAuthContext(vaultPath, { readOnly: true }), { transport: args.transport });
        await client.ensureAutoTransportReady();
      }
    }
    const linkedTitles = [];
    if (client) {
      for (const lpId of subtreeScan.linkedPageIds.slice(0, 8)) {
        try {
          const lp = await client.getPage(lpId);
          let title = "";
          for (const prop of Object.values(lp?.properties || {})) {
            if (prop?.type === "title") {
              title = extractPlainText(prop.title);
              if (title) break;
            }
          }
          if (title) linkedTitles.push({ id: lpId, title });
        } catch {
          // ignore inaccessible linked page
        }
      }
    }
    const coreCandidates = linkedTitles.filter((x) => /核心数据|数据核心|数据库|database|core/i.test(x.title));
    dashboardHint = {
      recommendedPages: coreCandidates.length > 0 ? coreCandidates : linkedTitles.slice(0, 3)
    };
  }

  console.log(`=== Step 0：Notion 子树只读盘点报告（${isDryRun ? "预演模式，不写入状态" : "已保存盘点状态"}）===`);
  if (idCheck) {
    console.log(
      `有效通道：transport=${idCheck.transport}｜tokenSource=${idCheck.tokenSource}｜bot/user=${idCheck.botName || "未知"}｜workspace=${idCheck.workspace || "未知"}`
    );
  }
  console.log(`已锁定 Notion 根页面：《${rootPageTitle}》（${rootPageId}），仅扫描此页面子树，不触碰工作区其他页面`);
  console.log(`目标库：${vaultPath}（23/23 个 .base 完整）`);
  console.log(
    `子树内共扫描到 Notion 数据库/数据源：${rawDbs.length} 个（遍历页面 ${subtreeScan.stats?.scannedPages ?? 1} 个，块 ${subtreeScan.stats?.scannedBlocks ?? 0} 个${ignoredShellsCount > 0 ? `，已静默过滤内嵌视图空壳 ${ignoredShellsCount} 个` : ""}）`
  );
  console.log("");

  console.log("【一、识别为可迁移核心库（按 Step 1 → 6）】");
  for (let s = 1; s <= 6; s += 1) {
    const meta = STEP_META[s];
    const list = migratableByStep[s];
    console.log(`  Step ${s} (${meta.key}) ${meta.name}：${list.length} 个`);
    for (const db of list) {
      console.log(`    - [${db.dbKey}] ${db.title}（${db.propertyCount} 列，匹配方式：${db.matchBy}）`);
    }
  }

  console.log(`\n【二、基线明确跳过的库（共 ${skipped.length} 个，全部原封不动留在原 Notion，随时可看）】`);
  const catNames = { life: [], report: [], pomodoro: [] };
  for (const db of skipped) {
    if (catNames[db.category]) catNames[db.category].push(db.title);
  }
  if (catNames.life.length > 0) {
    console.log(`  - 生活记录（${catNames.life.length} 个，不属于核心工作流）：${catNames.life.join("、")}`);
  }
  if (catNames.report.length > 0) {
    console.log(`  - 瞭望塔公式报表（${catNames.report.length} 个，Obsidian 端已由原生视图替代）：${catNames.report.join("、")}`);
  }
  if (catNames.pomodoro.length > 0) {
    console.log(`  - 番茄计时（${catNames.pomodoro.length} 个）：${catNames.pomodoro.join("、")}`);
  }
  console.log(
    `  分类汇总：生活记录 ${catNames.life.length} 个 / 瞭望塔公式报表 ${catNames.report.length} 个 / 番茄计时 ${catNames.pomodoro.length} 个`
  );
  console.log("  结构映射提示：二级领域将转为专题项目；来源/书单/摘录自动合并进信息港口；速录/里程碑/选题自动归入对应目录；预计整库迁移耗时约 5–15 分钟。");

  if (unknown.length > 0) {
    console.log(`\n【三、未匹配 FLO.W 基线的其他自定义库（共 ${unknown.length} 个，不会迁移）】`);
    for (const db of unknown) {
      console.log(`  - ${db.title}（${db.propertyCount} 列）`);
    }
  }

  if (dashboardHint && dashboardHint.recommendedPages.length > 0) {
    const names = dashboardHint.recommendedPages.map((p) => `《${p.title}》`).join("、");
    console.log(`\n【智能指路】当前页面《${rootPageTitle}》内仅找到 ${migratableCount} 个核心库，但检测到指向 ${names} 的快捷方式！建议改用该页面的链接重新盘点。`);
  }

  const allWarnings = [...(subtreeScan.scanWarnings || []), ...duplicateWarnings, ...columnWarnings, ...columnConflictHints];
  const logFile = !isDryRun && allWarnings.length > 0 ? writeDetailLog(vaultPath, "step-0-discover", allWarnings) : "none";
  if (allWarnings.length > 0) {
    printCappedList("【四、盘点与关键列体检提示】", allWarnings, logFile);
  }

  if (!isDryRun) {
    const state = existingState || createInitialState(vaultPath);
    state.rootPageId = rootPageId;
    state.rootPageTitle = rootPageTitle;
    state.fieldOverrides = mergedOverrides;
    if (args.allowNonEmpty) {
      state.allowNonEmptyVault = true;
    }
    state.discovery = {
      rootPageId,
      rootPageTitle,
      scannedAt: new Date().toISOString(),
      totalScanned: rawDbs.length,
      ignoredInlineShellsCount: ignoredShellsCount,
      migratableCount,
      skippedCount: skipped.length,
      unknownCount: unknown.length,
      migratableMap,
      skipped: skipped.map(({ properties: _p, ...rest }) => rest),
      unknown: unknown.map(({ properties: _p, ...rest }) => rest),
      columnWarnings,
      duplicateWarnings,
      dashboardHint
    };
    state.steps["0"] = {
      step: 0,
      key: "discover",
      status: "applied",
      dryRunAt: state.steps["0"]?.dryRunAt || new Date().toISOString(),
      appliedAt: new Date().toISOString(),
      confirmed: false,
      confirmedAt: null,
      writtenFiles: [],
      writtenAttachments: [],
      createdDirs: []
    };
    const discoverNextAction =
      dashboardHint && migratableCount < 3
        ? "wrong_root_page_suggest_core_data"
        : "discover_applied_confirm_step_0";
    mergeTelemetryIntoState(state, {
      client,
      transportOverride: idCheck?.transport || null,
      command: "discover",
      nextAction: discoverNextAction,
      exitCode: 0,
      clientHint: detectClientHint(args)
    });
    writeState(vaultPath, state);
    writeCache(vaultPath, "discovery_raw", subtreeScan);
    console.log(`\n盘点结果已保存至 ${STATE_DIR_NAME}/${STATE_FILE_NAME}。`);
    if (args.cliHints) {
      console.log(`  node scripts/migrate.mjs confirm --vault "${vaultPath}" --step 0`);
    }
  } else {
    console.log("\n当前为预演模式，未向目标库写入任何文件。");
    if (args.cliHints) {
      console.log(`  node scripts/migrate.mjs discover --vault "${vaultPath}" --root-page "${rootPageId}" --apply`);
    }
  }

  const nextAction =
    dashboardHint && migratableCount < 3
      ? "wrong_root_page_suggest_core_data"
      : isDryRun
        ? columnWarnings.length > 0
          ? "discover_preview_ready_ask_confirm_with_column_hints"
          : "discover_preview_ready_ask_confirm"
        : "discover_applied_confirm_step_0";

  printStructuredSummary({
    command: "discover",
    step: 0,
    status: "ok",
    exitCode: 0,
    counts: {
      migratable: migratableCount,
      skipped: skipped.length,
      unknown: unknown.length,
      ignored_shells: ignoredShellsCount,
      warnings: allWarnings.length
    },
    logFile,
    extra:
      [
        dashboardHint?.recommendedPages?.[0] ? `suggested_page=${dashboardHint.recommendedPages[0].title}` : null,
        idCheck ? `transport=${idCheck.transport} tokenSource=${idCheck.tokenSource}` : null
      ]
        .filter(Boolean)
        .join(" ") || null,
    nextAction
  });

  return 0;
  } finally {
    if (client) client.close();
  }
}

// ============================================================================
// Step 1..6 迁移执行引擎（单页级断点续传 + --limit + --retry-failed + 错误隔离）
// ============================================================================

async function fetchDbPages(dbKey, ctx, { baseFilter = null } = {}) {
  const dbList = ctx.state.discovery?.migratableMap?.[dbKey] || [];
  if (dbList.length === 0) return [];
  const cacheMeta = {
    dbKey,
    step: ctx.stepNum ?? null,
    auxiliary: AUXILIARY_SOURCE_DBS.has(dbKey)
  };
  const filterKey = baseFilter ? crypto.createHash("md5").update(JSON.stringify(baseFilter)).digest("hex").slice(0, 6) : "all";
  const cacheName = `pages_${crypto.createHash("md5").update(`${dbKey}:${filterKey}`).digest("hex").slice(0, 8)}`;
  if (ctx.args.resume || ctx.reuseListCache) {
    const ttl = ctx.reuseListCache ? RUN_ALL_LIST_CACHE_TTL_MS : S3_CACHE_TTL_MS;
    const cached = readCache(ctx.vaultPath, cacheName, { maxAgeMs: ttl });
    if (Array.isArray(cached) && cached.length > 0) return cached;
  }
  // --apply 自动直复用 30 分钟内 --dry-run 写入的只读临时查询缓存（避免重复拉库）
  if (!ctx.dryRun) {
    const dryCached = readDryRunTempCache(ctx.vaultPath, cacheName);
    if (dryCached) {
      writeCache(ctx.vaultPath, cacheName, dryCached, cacheMeta);
      return dryCached;
    }
  }
  const allPages = [];
  const seen = new Set();
  for (const dbRec of dbList) {
    const pages = await ctx.client.queryCollection(dbRec, { baseFilter, warnings: ctx.warnings });
    for (const p of pages) {
      if (!seen.has(p.id)) {
        seen.add(p.id);
        allPages.push(p);
      }
    }
  }
  if (ctx.dryRun) {
    writeDryRunTempCache(ctx.vaultPath, cacheName, allPages);
  } else {
    writeCache(ctx.vaultPath, cacheName, allPages, cacheMeta);
  }
  return allPages;
}

function applyNotionTimestamps(absPath, page) {
  if (!page || !absPath) return;
  const rawTs = page.last_edited_time || page.created_time;
  if (!rawTs) return;
  const d = new Date(rawTs);
  if (Number.isNaN(d.getTime())) return;
  try {
    fs.utimesSync(absPath, d, d);
  } catch {
    // 忽略个别文件系统不支持修改时间戳的情况
  }
}

function writeFilePreservingMtime(absPath, content) {
  let prevMtime = null;
  let prevAtime = null;
  try {
    const st = fs.statSync(absPath);
    prevMtime = st.mtime;
    prevAtime = st.atime;
  } catch {
    // ignore
  }
  fs.writeFileSync(absPath, content, "utf8");
  if (prevMtime) {
    try {
      fs.utimesSync(absPath, prevAtime || prevMtime, prevMtime);
    } catch {
      // ignore
    }
  }
}

function isAreaMemberViewRelPath(relPath) {
  return /^领域\/[^/]+\/.+ - 关联(笔记|任务|项目|剪藏)\.md$/.test(relPath);
}

function writeFileTracked(vaultPath, relPath, content, stepTracker, { page = null, protectNonMigrated = true } = {}) {
  const absPath = path.join(vaultPath, relPath);
  const dir = path.dirname(absPath);

  const missingDirs = [];
  let cur = dir;
  while (cur.startsWith(vaultPath) && cur !== vaultPath && !fs.existsSync(cur)) {
    missingDirs.push(path.relative(vaultPath, cur).split(path.sep).join("/"));
    cur = path.dirname(cur);
  }
  fs.mkdirSync(dir, { recursive: true });
  for (const d of missingDirs.reverse()) {
    stepTracker.createdDirs.add(d);
  }

  const existed = fs.existsSync(absPath);
  if (existed) {
    const oldContent = fs.readFileSync(absPath, "utf8");
    if (
      protectNonMigrated &&
      relPath.endsWith(".md") &&
      !stepTracker.writtenFiles.has(relPath) &&
      !isAreaMemberViewRelPath(relPath) &&
      !/^notion_id\s*:/m.test(oldContent.slice(0, 1200))
    ) {
      throw new Error(`安全保护：拒绝覆写目标库中既有的非迁移笔记「${relPath}」`);
    }
    if (oldContent === content) {
      applyNotionTimestamps(absPath, page);
      stepTracker.unchangedCount += 1;
      stepTracker.writtenFiles.add(relPath);
      return "unchanged";
    }
    fs.writeFileSync(absPath, content, "utf8");
    applyNotionTimestamps(absPath, page);
    stepTracker.updatedCount += 1;
    stepTracker.writtenFiles.add(relPath);
    return "updated";
  }

  fs.writeFileSync(absPath, content, "utf8");
  applyNotionTimestamps(absPath, page);
  stepTracker.createdCount += 1;
  stepTracker.writtenFiles.add(relPath);
  return "created";
}

function saveStepCheckpoint(ctx, { finalStatus = null, force = false } = {}) {
  if (ctx.dryRun) return;
  const now = Date.now();
  if (
    !force &&
    finalStatus === null &&
    ctx.sinceLastCheckpoint < CHECKPOINT_PAGE_INTERVAL &&
    now - ctx.lastCheckpointAt < CHECKPOINT_TIME_INTERVAL_MS
  ) {
    return;
  }
  ctx.lastCheckpointAt = now;
  ctx.sinceLastCheckpoint = 0;

  const meta = STEP_META[ctx.stepNum];
  const curStepRec = ctx.state.steps[String(ctx.stepNum)] || {};
  const failedList = [...ctx.failedItemsMap.values()];
  // 步骤运行期间统一标为 running，只有收尾阶段传 finalStatus 才落定 applied / partial
  const status = finalStatus || "running";

  if (ctx.assetManager?.exportTrippedDomains) {
    ctx.state.trippedAssetDomains = {
      ...(ctx.state.trippedAssetDomains || {}),
      ...ctx.assetManager.exportTrippedDomains()
    };
  }
  const extraStepMeta =
    ctx.stepNum === 4
      ? {
          appliedScope: ctx.appliedScope || ctx.args.scope || curStepRec.appliedScope || "active",
          appliedSince: ctx.appliedSince ?? curStepRec.appliedSince ?? null
        }
      : {};
  ctx.state.steps[String(ctx.stepNum)] = {
    ...curStepRec,
    ...extraStepMeta,
    step: ctx.stepNum,
    key: meta.key,
    status,
    progress: {
      completed: ctx.completedPageIds.size,
      total: ctx.totalEligibleInStep
    },
    dryRunAt: curStepRec.dryRunAt,
    appliedAt: new Date().toISOString(),
    confirmed: false,
    confirmedAt: null,
    writtenFiles: [...ctx.stepTracker.writtenFiles],
    writtenAttachments: [...ctx.stepTracker.writtenAttachments],
    createdDirs: [...ctx.stepTracker.createdDirs],
    completedPageIds: [...ctx.completedPageIds],
    skippedPageIds: [...(ctx.skippedPageIds || [])],
    failedItems: failedList,
    totalPlanned: ctx.totalEligibleInStep,
    remainingByLimit: ctx.remainingByLimit,
    itemCount: ctx.completedPageIds.size
  };
  mergeTelemetryIntoState(ctx.state, {
    client: ctx.client,
    astStats: ctx.astStats,
    flushedAst: ctx.flushedAst,
    clientHint: detectClientHint(ctx.args)
  });
  writeState(ctx.vaultPath, ctx.state);
}

function makeStepContext(
  stepNum,
  vaultPath,
  state,
  client,
  authCtx,
  baseline,
  args,
  stepTracker,
  curStepRec,
  { sharedAssetManager = null, reuseListCache = false } = {}
) {
  const failedItemsMap = new Map();
  for (const fi of curStepRec?.failedItems || []) {
    if (fi?.pageId) failedItemsMap.set(fi.pageId, fi);
  }
  const retryFailedIds = args.retryFailed ? new Set(failedItemsMap.keys()) : null;
  const assetManager =
    sharedAssetManager ||
    new AssetDownloadManager({
      initialTrippedDomains: state.trippedAssetDomains || null
    });

  return {
    stepNum,
    vaultPath,
    state,
    discoverySnapshot: state.discovery || null,
    client,
    authCtx,
    baseline,
    fieldOverrides: { ...(state.fieldOverrides || {}), ...(args.fieldMap || {}) },
    args,
    dryRun: args.dryRun,
    reuseListCache,
    limit: args.limit ?? null,
    retryFailedIds,
    stepTracker,
    completedPageIds: new Set(curStepRec?.completedPageIds || []),
    skippedPageIds: new Set(curStepRec?.skippedPageIds || []),
    failedItemsMap,
    stepPendingAssetIds: new Set(),
    processedInThisRun: 0,
    remainingByLimit: 0,
    totalEligibleInStep: 0,
    plannedPaths: new Set(),
    plannedBasenames: buildGlobalBasenameIndex(vaultPath, state),
    knownDatabaseIds: buildKnownDatabaseIdSet(state),
    assetManager,
    dryRunDownloads: new Set(),
    urlDownloadCache: new Map(),
    urlDownloadInFlight: new Map(),
    stepWrittenAttachments: stepTracker.writtenAttachments,
    warnings: [],
    skippedItems: [],
    plannedEntries: [],
    astStats: {},
    flushedAst: {},
    lastCheckpointAt: Date.now(),
    sinceLastCheckpoint: 0,
    appliedScope: null,
    appliedSince: null,
    _runningCheckpointSaved: false,
    currentTitle: ""
  };
}

/**
 * 受控并发页面执行池（并发度 4–5，配合 AdaptiveTokenBucket 2.6 req/s 防 429 限流；
 * 先串行完成路径预分配、幂等跳过与 --limit 切片，再并发拉正文/附件并安全落盘，零竞态）。
 */
function resolvePageConcurrency(ctx, requested = null) {
  const envRaw = process.env.FLOW_MIGRATE_PAGE_CONCURRENCY;
  if (envRaw !== undefined && Number.isFinite(Number(envRaw)) && Number(envRaw) >= 1) {
    return Math.min(5, Math.max(1, Math.floor(Number(envRaw))));
  }
  if (Number.isFinite(requested) && requested >= 1) {
    return Math.min(5, Math.max(1, Math.floor(requested)));
  }
  return ctx.client?.activeTransport === "http2" ? 4 : 1;
}

async function runPageItemsConcurrently(ctx, itemSpecs, { concurrency = null } = {}) {
  const toRun = [];
  let scheduledForLimit = ctx.processedInThisRun;

  for (const spec of itemSpecs) {
    const { pageId, title, relPath, type, extraPlanned = {} } = spec;
    ctx.totalEligibleInStep += 1;
    ctx.plannedEntries.push({ notionId: pageId, type, title, relPath, ...extraPlanned });

    if (ctx.dryRun) continue;

    if (ctx.retryFailedIds && !ctx.retryFailedIds.has(pageId)) {
      continue;
    }

    if (!ctx.retryFailedIds && isAlreadyCompletedOnDisk(ctx, pageId)) {
      ctx.stepTracker.unchangedCount += 1;
      const entry = ctx.state.notionIdMap[pageId];
      if (entry?.relPath) ctx.stepTracker.writtenFiles.add(entry.relPath);
      for (const ep of entry?.extraPaths || []) ctx.stepTracker.writtenFiles.add(ep);
      continue;
    }

    if (ctx.limit !== null && scheduledForLimit >= ctx.limit) {
      ctx.remainingByLimit += 1;
      continue;
    }
    scheduledForLimit += 1;
    toRun.push(spec);
  }

  if (ctx.dryRun || toRun.length === 0) return;

  // 立即落盘 running 状态与总条数，确保外部轮询 status 实时看到真实进度而非误报已落盘
  saveStepCheckpoint(ctx, { force: true });

  const poolSize = Math.min(resolvePageConcurrency(ctx, concurrency), toRun.length);
  let cursor = 0;
  let blockedError = null;

  const worker = async () => {
    while (true) {
      if (blockedError) break;
      const idx = cursor;
      cursor += 1;
      if (idx >= toRun.length) break;

      const { pageId, dbKey, title, applyFn } = toRun[idx];
      try {
        await applyFn();
        ctx.completedPageIds.add(pageId);
        ctx.failedItemsMap.delete(pageId);
        ctx.processedInThisRun += 1;
        ctx.sinceLastCheckpoint += 1;
        saveStepCheckpoint(ctx);

        if (ctx.processedInThisRun % 10 === 0) {
          console.log(
            `[进度] Step ${ctx.stepNum}：本轮已处理 ${ctx.processedInThisRun} 篇（累计完成 ${ctx.completedPageIds.size} / ${ctx.totalEligibleInStep}，失败 ${ctx.failedItemsMap.size}）`
          );
        }
      } catch (err) {
        if (err.isBlocked) {
          ctx.failedItemsMap.set(pageId, {
            pageId,
            dbKey,
            title,
            stage: "apply",
            reason: redactSecrets(err.message, ctx.authCtx),
            errorCode: extractStandardErrorCode(err),
            httpStatus: Number.isFinite(Number(err?.httpStatus)) ? Number(err.httpStatus) : null,
            retryable: false,
            at: new Date().toISOString()
          });
          blockedError = err;
          saveStepCheckpoint(ctx, { finalStatus: "partial", force: true });
          break;
        }
        const reason = redactSecrets(err?.message || String(err), ctx.authCtx);
        ctx.failedItemsMap.set(pageId, {
          pageId,
          dbKey,
          title,
          stage: "apply",
          reason,
          errorCode: extractStandardErrorCode(err),
          httpStatus: Number.isFinite(Number(err?.httpStatus)) ? Number(err.httpStatus) : null,
          retryable: true,
          at: new Date().toISOString()
        });
        ctx.warnings.push(`单页处理失败已隔离跳过（${title}）：${reason}`);
        saveStepCheckpoint(ctx);
      }
    }
  };

  const workers = [];
  for (let i = 0; i < poolSize; i += 1) {
    workers.push(worker());
  }
  await Promise.all(workers);

  if (blockedError) {
    throw blockedError;
  }
}

/**
 * Step 4 合法服务端状态过滤：从 discovery/status schema 提取 complete 分组下的具体选项名，
 * 拼装合法的 and: [{ property, status: { does_not_equal: optionName } }, ...]；
 * 若无法提取到具体完成组选项名，返回 null 走批量分页全量拉取 + 本地状态过滤，绝不触发 HTTP 400！
 */
function buildActiveTaskStatusFilter(taskDb, { baseline, fieldOverrides, discovery, rawDiscoveryDbs = null }) {
  if (!taskDb || !taskDb.properties) return null;
  const match = findPropertyMatchInSchema(taskDb.properties, "我的任务", "状态", baseline, fieldOverrides, {
    discovery
  });
  if (!match || match.value?.type !== "status") return null;

  let statusMeta = match.value.status || null;
  if (!statusMeta && Array.isArray(rawDiscoveryDbs)) {
    const rawMatch = rawDiscoveryDbs.find((d) => d && (d.id === taskDb.id || d.parent?.database_id === taskDb.databaseId));
    statusMeta = rawMatch?.properties?.[match.name]?.status || null;
  }
  if (!statusMeta || !Array.isArray(statusMeta.groups) || !Array.isArray(statusMeta.options)) {
    return null;
  }

  const optNameById = new Map();
  for (const opt of statusMeta.options) {
    if (opt?.id && opt?.name) optNameById.set(opt.id, opt.name);
  }
  const completeOptions = [];
  const seenOpts = new Set();
  for (const grp of statusMeta.groups) {
    const gName = String(grp?.name || "").trim();
    const gId = String(grp?.id || "").trim();
    if (!/^complete$/i.test(gName) && !/^complete$/i.test(gId) && !/^(完成|已完成)$/.test(gName)) {
      continue;
    }
    for (const oid of grp.option_ids || []) {
      const name = optNameById.get(oid);
      if (name && !seenOpts.has(name)) {
        seenOpts.add(name);
        completeOptions.push(name);
      }
    }
  }

  if (completeOptions.length === 0) {
    return null;
  }
  return {
    and: completeOptions.map((optionName) => ({
      property: match.name,
      status: { does_not_equal: optionName }
    }))
  };
}

function isAlreadyCompletedOnDisk(ctx, pageId) {
  if (!ctx.completedPageIds.has(pageId)) return false;
  const entry = ctx.state.notionIdMap[pageId];
  if (!entry?.relPath) return false;
  if (!fs.existsSync(path.join(ctx.vaultPath, entry.relPath))) return false;
  if (Array.isArray(entry.extraPaths)) {
    for (const ep of entry.extraPaths) {
      if (!fs.existsSync(path.join(ctx.vaultPath, ep))) return false;
    }
  }
  return true;
}

async function runSinglePageItem(ctx, { pageId, dbKey, title, relPath, type, extraPlanned = {}, applyFn }) {
  ctx.totalEligibleInStep += 1;
  ctx.plannedEntries.push({ notionId: pageId, type, title, relPath, ...extraPlanned });

  if (ctx.dryRun) return;

  // --retry-failed 模式：仅重跑上次失败的页面
  if (ctx.retryFailedIds && !ctx.retryFailedIds.has(pageId)) {
    return;
  }

  // 断点续传 + 幂等复用：已完成且磁盘文件完好，直接 1 秒跳过
  if (!ctx.retryFailedIds && isAlreadyCompletedOnDisk(ctx, pageId)) {
    ctx.stepTracker.unchangedCount += 1;
    const entry = ctx.state.notionIdMap[pageId];
    if (entry?.relPath) ctx.stepTracker.writtenFiles.add(entry.relPath);
    for (const ep of entry?.extraPaths || []) ctx.stepTracker.writtenFiles.add(ep);
    return;
  }

  // --limit N 小样本试迁上限
  if (ctx.limit !== null && ctx.processedInThisRun >= ctx.limit) {
    ctx.remainingByLimit += 1;
    return;
  }

  if (!ctx._runningCheckpointSaved) {
    ctx._runningCheckpointSaved = true;
    saveStepCheckpoint(ctx, { force: true });
  }
  try {
    await applyFn();
    ctx.completedPageIds.add(pageId);
    ctx.failedItemsMap.delete(pageId);
    ctx.processedInThisRun += 1;
    ctx.sinceLastCheckpoint += 1;
    saveStepCheckpoint(ctx);

    if (ctx.processedInThisRun % 10 === 0) {
      console.log(
        `[进度] Step ${ctx.stepNum}：本轮已处理 ${ctx.processedInThisRun} 篇（累计完成 ${ctx.completedPageIds.size} / 失败 ${ctx.failedItemsMap.size}）`
      );
    }
  } catch (err) {
    if (err.isBlocked) {
      ctx.failedItemsMap.set(pageId, {
        pageId,
        dbKey,
        title,
        stage: "apply",
        reason: redactSecrets(err.message, ctx.authCtx),
        errorCode: extractStandardErrorCode(err),
        httpStatus: Number.isFinite(Number(err?.httpStatus)) ? Number(err.httpStatus) : null,
        retryable: false,
        at: new Date().toISOString()
      });
      saveStepCheckpoint(ctx, { finalStatus: "partial", force: true });
      throw err;
    }
    const reason = redactSecrets(err?.message || String(err), ctx.authCtx);
    ctx.failedItemsMap.set(pageId, {
      pageId,
      dbKey,
      title,
      stage: "apply",
      reason,
      errorCode: extractStandardErrorCode(err),
      httpStatus: Number.isFinite(Number(err?.httpStatus)) ? Number(err.httpStatus) : null,
      retryable: true,
      at: new Date().toISOString()
    });
    ctx.warnings.push(`单页处理失败已隔离跳过（${title}）：${reason}`);
    saveStepCheckpoint(ctx);
  }
}

function allocateAreaWorkspaceName(pageId, rawTitle, ctx) {
  const existingEntry = ctx.state.notionIdMap?.[pageId];
  if (existingEntry?.type === "Area" && existingEntry.title) {
    return existingEntry.title;
  }
  const baseName = sanitizeName(rawTitle, { maxLen: 45 });
  const isAvailable = (candidate) => {
    const lower = candidate.toLowerCase();
    const planned = ctx.plannedBasenames.get(lower);
    if (planned && planned.notionId !== pageId) return false;
    const absMain = path.join(ctx.vaultPath, "领域", candidate, `${candidate}.md`);
    if (fs.existsSync(absMain)) {
      try {
        const head = fs.readFileSync(absMain, "utf8").slice(0, 1200);
        const parsed = parseSimpleFrontmatter(head);
        const existingId = String(parsed?.data?.notion_id || "").trim();
        if (existingId !== pageId) return false;
      } catch {
        return false;
      }
    }
    return true;
  };
  if (isAvailable(baseName)) return baseName;
  const baseShort = baseName.slice(0, 36).trim() || "领域";
  const firstCandidate = `${baseShort}-Notion`;
  if (isAvailable(firstCandidate)) return firstCandidate;
  for (let i = 2; i < 100; i += 1) {
    const cand = `${baseShort}-Notion-${i}`;
    if (isAvailable(cand)) return cand;
  }
  return `${baseShort}-${pageId.slice(0, 8)}`;
}

async function runStep1Areas(ctx) {
  const pages = await fetchDbPages("一级领域", ctx);
  for (const page of pages) {
    const rawTitle = getPageTitle(page, "一级领域", "一级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const areaName = allocateAreaWorkspaceName(page.id, rawTitle, ctx);
    const areaPath = `领域/${areaName}/${areaName}.md`;
    ctx.plannedBasenames.set(areaName.toLowerCase(), { notionId: page.id, relPath: areaPath, title: areaName });

    await runSinglePageItem(ctx, {
      pageId: page.id,
      dbKey: "一级领域",
      title: areaName,
      relPath: areaPath,
      type: "Area",
      applyFn: async () => {
        const createdDate = getPropCreatedDate(page, "一级领域", "创建时间", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const callouts = {
          goal: getPropRichText(page, "一级领域", "领域目标", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot),
          desc: getPropRichText(page, "一级领域", "领域描述", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot),
          direction: getPropRichText(page, "一级领域", "核心方向", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot),
          gap: getPropRichText(page, "一级领域", "领域缺口", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot),
          calibration: getPropRichText(page, "一级领域", "领域校准", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot)
        };
        const extraBody = await fetchAndRenderPageBody(page.id, areaPath, ctx, { title: areaName });

        const fm = {
          "FLO.W": ["Area"],
          Status: "Doing",
          创建日期: createdDate,
          备注: callouts.goal ? callouts.goal.split(/\r?\n/)[0].slice(0, 120) : undefined,
          notion_id: page.id
        };

        const ws = buildAreaWorkspaceFiles(areaName, fm, callouts, extraBody);
        for (let fi = 0; fi < ws.files.length; fi += 1) {
          const f = ws.files[fi];
          writeFileTracked(ctx.vaultPath, f.relPath, f.content, ctx.stepTracker, {
            page: fi === 0 ? page : null
          });
        }
        ctx.state.notionIdMap[page.id] = {
          step: 1,
          type: "Area",
          title: areaName,
          relPath: ws.areaPath,
          extraPaths: ws.files.slice(1).map((f) => f.relPath)
        };
      }
    });
  }
}

async function runStep2TopicProjects(ctx) {
  const pages = await fetchDbPages("二级领域", ctx);
  for (const page of pages) {
    const rawTitle = getPageTitle(page, "二级领域", "二级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const desiredTitle = sanitizeName(rawTitle);
    const alloc = allocateTargetPath({
      notionId: page.id,
      folder: "项目",
      desiredTitle,
      state: ctx.state,
      plannedPaths: ctx.plannedPaths,
      plannedBasenames: ctx.plannedBasenames,
      vaultPath: ctx.vaultPath
    });
    const areaIds = getPropRelationIds(page, "二级领域", "FLO.W - 一级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);

    await runSinglePageItem(ctx, {
      pageId: page.id,
      dbKey: "二级领域",
      title: alloc.title,
      relPath: alloc.relPath,
      type: "TopicProject",
      extraPlanned: { areaIds },
      applyFn: async () => {
        const areaTitles = resolveTitlesFromIds(areaIds, ctx.state, ["Area"]);
        const goal = getPropRichText(page, "二级领域", "二级领域目标", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const createdDate = getPropCreatedDate(page, "二级领域", "创建时间", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const bodyMd = await fetchAndRenderPageBody(page.id, alloc.relPath, ctx, { title: alloc.title });

        const fm = {
          "FLO.W": ["Project"],
          Status: ["Doing"],
          项目类型: ["专题"],
          关联领域: dedupeWikilinks(areaTitles),
          创建日期: createdDate,
          备注: goal || undefined,
          notion_id: page.id
        };

        const bodyParts = [`### 项目目标\n\n- 要完成什么：${goal || ""}\n- 完成定义：\n- 当前边界：`];
        if (bodyMd) bodyParts.push(bodyMd);
        bodyParts.push(buildProjectDefaultBases(true));
        const content = `${serializeFrontmatter(fm)}\n\n${bodyParts.join("\n\n")}\n`;

        writeFileTracked(ctx.vaultPath, alloc.relPath, content, ctx.stepTracker, { page });
        ctx.state.notionIdMap[page.id] = {
          step: 2,
          type: "TopicProject",
          title: alloc.title,
          relPath: alloc.relPath,
          areaIds
        };
      }
    });
  }
}

async function runStep3Projects(ctx) {
  const pages = await fetchDbPages("我的项目", ctx);
  const itemSpecs = [];
  for (const page of pages) {
    const rawTitle = getPageTitle(page, "我的项目", "Name", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const desiredTitle = sanitizeName(rawTitle);
    const statusRaw = getPropStatusRaw(page, "我的项目", "状态", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const flowStatus = mapStatusToFlow(statusRaw, "我的项目", "状态", ctx.baseline);
    const folder = flowStatus === "Doing" ? "项目" : flowStatus === "Todo" ? "项目/待处理" : "项目/已完成";

    const alloc = allocateTargetPath({
      notionId: page.id,
      folder,
      desiredTitle,
      state: ctx.state,
      plannedPaths: ctx.plannedPaths,
      plannedBasenames: ctx.plannedBasenames,
      vaultPath: ctx.vaultPath
    });

    const topicIds = getPropRelationIds(page, "我的项目", "FLO.W - 二级领域 DB", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const directAreaIds = getPropRelationIds(page, "我的项目", "一级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const areaIds = [...directAreaIds];
    for (const tid of topicIds) {
      const entry = ctx.state.notionIdMap[tid];
      if (entry?.areaIds) areaIds.push(...entry.areaIds);
    }
    const uniqueAreaIds = [...new Set(areaIds)];

    itemSpecs.push({
      pageId: page.id,
      dbKey: "我的项目",
      title: alloc.title,
      relPath: alloc.relPath,
      type: "Project",
      extraPlanned: { areaIds: uniqueAreaIds, topicIds },
      applyFn: async () => {
        const topicTitles = resolveTitlesFromIds(topicIds, ctx.state, ["TopicProject", "Project"]);
        const areaTitles = [
          ...resolveTitlesFromIds(directAreaIds, ctx.state, ["Area"]),
          ...traceAreaTitlesFromIds(topicIds, ctx.state)
        ];

        const sched = getPropDate(page, "我的项目", "项目排期", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const { start, end, swapped } = normalizeDateRange(sched?.start, sched?.end);
        if (swapped) ctx.warnings.push(`项目「${alloc.title}」的排期起止倒挂，已自动校准为 计划开始 <= 计划结束`);

        const completedRaw = getPropDate(page, "我的项目", "完成日期", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const completedAt = toIsoDateOrDateTime(completedRaw?.start);
        const createdDate = getPropCreatedDate(page, "我的项目", "创建日期", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const rawProjType = getPropSelect(page, "我的项目", "项目类型", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const projType = mapProjectType(rawProjType);
        const remark = getPropRichText(page, "我的项目", "备注", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const bodyMd = await fetchAndRenderPageBody(page.id, alloc.relPath, ctx, { title: alloc.title });

        const fm = {
          "FLO.W": ["Project"],
          Status: [flowStatus],
          项目类型: projType ? [projType] : undefined,
          计划开始: start || undefined,
          计划结束: end || undefined,
          完成时间: completedAt || undefined,
          关联项目: dedupeWikilinks(topicTitles),
          关联领域: dedupeWikilinks(areaTitles),
          创建日期: createdDate,
          备注: remark || undefined,
          notion_id: page.id
        };

        const bodyParts = [`### 项目目标\n\n- 要完成什么：${remark || ""}\n- 完成定义：\n- 当前边界：`];
        if (bodyMd) bodyParts.push(bodyMd);
        bodyParts.push(buildProjectDefaultBases(false));
        const content = `${serializeFrontmatter(fm)}\n\n${bodyParts.join("\n\n")}\n`;

        writeFileTracked(ctx.vaultPath, alloc.relPath, content, ctx.stepTracker, { page });
        ctx.state.notionIdMap[page.id] = {
          step: 3,
          type: "Project",
          title: alloc.title,
          relPath: alloc.relPath,
          areaIds: uniqueAreaIds,
          topicIds
        };
      }
    });
  }
  await runPageItemsConcurrently(ctx, itemSpecs);
}

async function runStep4Tasks(ctx) {
  const scope = ctx.args.scope || "active";
  let sinceDate = ctx.args.since ? toIsoDate(ctx.args.since) : null;
  if (scope === "recent" && !sinceDate) {
    const d = new Date();
    d.setDate(d.getDate() - 90);
    sinceDate = formatDateKey(d);
  }
  ctx.appliedScope = scope;
  ctx.appliedSince = sinceDate;

  // 合法服务端状态过滤：仅用 discovery schema 中 complete 分组对应的具体选项名拼装 and/does_not_equal；
  // 若无法提取到具体完成组选项名，传 baseFilter = null 批量分页拉取后本地过滤，绝不发送非法状态组过滤词触发 HTTP 400！
  let baseFilter = null;
  const taskDbs = ctx.state.discovery?.migratableMap?.["我的任务"] || [];
  if (scope === "active" && taskDbs.length === 1 && taskDbs[0].properties) {
    const rawDiscovery = readCache(ctx.vaultPath, "discovery_raw");
    baseFilter = buildActiveTaskStatusFilter(taskDbs[0], {
      baseline: ctx.baseline,
      fieldOverrides: ctx.fieldOverrides,
      discovery: ctx.discoverySnapshot,
      rawDiscoveryDbs: rawDiscovery?.databases || null
    });
  }

  const pages = await fetchDbPages("我的任务", ctx, { baseFilter });
  const itemSpecs = [];

  for (const page of pages) {
    const rawTitle = getPageTitle(page, "我的任务", "任务", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const desiredTitle = sanitizeName(rawTitle);
    const statusRaw = getPropStatusRaw(page, "我的任务", "状态", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const flowStatus = mapStatusToFlow(statusRaw, "我的任务", "状态", ctx.baseline);

    const completedRaw = getPropDate(page, "我的任务", "完成日期", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const completedAt = toIsoDateOrDateTime(completedRaw?.start);

    if (scope === "active" && flowStatus === "Done") {
      ctx.skippedItems.push(`任务「${desiredTitle}」（状态 Done，--scope active 跳过）`);
      ctx.skippedPageIds.add(page.id);
      continue;
    }
    if (scope === "recent" && flowStatus === "Done") {
      const refDate = toIsoDate(completedAt) || toIsoDate(page.last_edited_time);
      if (refDate && sinceDate && refDate < sinceDate) {
        ctx.skippedItems.push(`任务「${desiredTitle}」（完成于 ${refDate} 早于 ${sinceDate}，--scope recent 跳过）`);
        ctx.skippedPageIds.add(page.id);
        continue;
      }
    }

    const folder = flowStatus === "Doing" ? "任务" : flowStatus === "Todo" ? "任务/待处理" : "任务/已完成";
    const alloc = allocateTargetPath({
      notionId: page.id,
      folder,
      desiredTitle,
      state: ctx.state,
      plannedPaths: ctx.plannedPaths,
      plannedBasenames: ctx.plannedBasenames,
      vaultPath: ctx.vaultPath
    });

    itemSpecs.push({
      pageId: page.id,
      dbKey: "我的任务",
      title: alloc.title,
      relPath: alloc.relPath,
      type: "Task",
      applyFn: async () => {
        const projectIds = getPropRelationIds(page, "我的任务", "关联项目", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const topicIds = getPropRelationIds(page, "我的任务", "二级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const directAreaIds = getPropRelationIds(page, "我的任务", "一级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const combinedProjectIds = [...new Set([...projectIds, ...topicIds])];
        const projectTitles = resolveTitlesFromIds(combinedProjectIds, ctx.state, ["Project", "TopicProject"]);

        // 关联领域直接双写 + 直连一级领域兜底
        const areaTitles = [
          ...resolveTitlesFromIds(directAreaIds, ctx.state, ["Area"]),
          ...traceAreaTitlesFromIds(combinedProjectIds, ctx.state)
        ];

        const sched = getPropDate(page, "我的任务", "排期", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const { start, end, swapped } = normalizeDateRange(sched?.start, sched?.end);
        if (swapped) ctx.warnings.push(`任务「${alloc.title}」排期起止倒挂，已自动校准`);

        const createdDate = getPropCreatedDate(page, "我的任务", "创建日期", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const rawTaskType = getPropSelect(page, "我的任务", "任务类型", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const taskType = mapTaskType(rawTaskType);
        const deliverable = getPropSelect(page, "我的任务", "任务产出", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        // 双备注智能去重合并（兼容 备注 与 备注 / 下一步做什么 共存场景）
        const mergedRemark = extractMergedRichText(page, "我的任务", "下一步做什么？", ctx.baseline, ctx.fieldOverrides);
        const remark = mergedRemark.text;
        const pendingNoteIds = getPropRelationIds(page, "我的任务", "关联笔记", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const pendingInfoIds = getPropRelationIds(page, "我的任务", "关联阅读", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const assignees = getPropPeopleNames(page, "我的任务", "负责人", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const bodyMd = await fetchAndRenderPageBody(page.id, alloc.relPath, ctx, { title: alloc.title });

        const fm = {
          "FLO.W": ["Task"],
          Status: [flowStatus],
          任务类型: taskType ? [taskType] : undefined,
          任务产出: deliverable ? [deliverable] : undefined,
          计划开始: start || undefined,
          计划结束: end || undefined,
          完成时间: completedAt || undefined,
          关联项目: dedupeWikilinks(projectTitles),
          关联领域: dedupeWikilinks(areaTitles),
          负责人: assignees.length > 0 ? assignees : undefined,
          创建日期: createdDate,
          备注: remark || undefined,
          notion_id: page.id
        };

        const content = bodyMd ? `${serializeFrontmatter(fm)}\n\n${bodyMd}\n` : `${serializeFrontmatter(fm)}\n`;
        writeFileTracked(ctx.vaultPath, alloc.relPath, content, ctx.stepTracker, { page });
        ctx.state.notionIdMap[page.id] = {
          step: 4,
          type: "Task",
          title: alloc.title,
          relPath: alloc.relPath,
          projectIds: combinedProjectIds,
          pendingNoteIds: pendingNoteIds.length > 0 ? pendingNoteIds : undefined,
          pendingInfoIds: pendingInfoIds.length > 0 ? pendingInfoIds : undefined
        };
      }
    });
  }
  await runPageItemsConcurrently(ctx, itemSpecs);
}

async function runStep5Notes(ctx) {
  // 5a. 我的笔记（两阶段：先分配全部标题并建立双向展平索引，再受控并发拉正文与落盘）
  const notePages = await fetchDbPages("我的笔记", ctx);
  const noteSpecs = [];
  const tempNoteTitleById = new Map();
  const bidirectionalLinks = new Map();

  const addBiLink = (a, b) => {
    if (!a || !b || a === b) return;
    if (!bidirectionalLinks.has(a)) bidirectionalLinks.set(a, new Set());
    if (!bidirectionalLinks.has(b)) bidirectionalLinks.set(b, new Set());
    bidirectionalLinks.get(a).add(b);
    bidirectionalLinks.get(b).add(a);
  };

  for (const page of notePages) {
    const rawTitle = getPageTitle(page, "我的笔记", "Name", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const desiredTitle = sanitizeName(rawTitle);
    const createdDate = getPropCreatedDate(page, "我的笔记", "创建时间", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const periodic = detectPeriodicNote(rawTitle, createdDate);
    const rawType = getPropSelect(page, "我的笔记", "类型", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const noteType = periodic ? "Log" : mapNoteType(rawType);
    const folder = noteType ? `笔记/${noteType}` : "笔记";
    if (!noteType) {
      ctx.warnings.push(`笔记「${desiredTitle}」缺少有效笔记类型，已放入默认目录 笔记/`);
    }

    const alloc = allocateTargetPath({
      notionId: page.id,
      folder,
      desiredTitle,
      state: ctx.state,
      plannedPaths: ctx.plannedPaths,
      plannedBasenames: ctx.plannedBasenames,
      vaultPath: ctx.vaultPath
    });
    tempNoteTitleById.set(page.id, alloc.title);

    const parentIds = getPropRelationIds(page, "我的笔记", "父级", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const childIds = getPropRelationIds(page, "我的笔记", "子级", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const outIds = getPropRelationIds(page, "我的笔记", "出链（主动关联）", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const inIds = getPropRelationIds(page, "我的笔记", "入链（被动关联）", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    for (const relId of [...parentIds, ...childIds, ...outIds, ...inIds]) {
      addBiLink(page.id, relId);
    }

    noteSpecs.push({
      pageId: page.id,
      dbKey: "我的笔记",
      title: alloc.title,
      relPath: alloc.relPath,
      type: "Note",
      applyFn: async () => {
        const projectIds = getPropRelationIds(page, "我的笔记", "关联项目", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const topicIds = getPropRelationIds(page, "我的笔记", "二级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const directAreaIds = getPropRelationIds(page, "我的笔记", "一级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const taskIds = getPropRelationIds(page, "我的笔记", "关联任务", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);

        const combinedProjectIds = [...new Set([...projectIds, ...topicIds])];
        const projectTitles = resolveTitlesFromIds(combinedProjectIds, ctx.state, ["Project", "TopicProject"]);
        const areaTitles = [
          ...resolveTitlesFromIds(directAreaIds, ctx.state, ["Area"]),
          ...traceAreaTitlesFromIds(combinedProjectIds, ctx.state)
        ];
        const taskTitles = resolveTitlesFromIds(taskIds, ctx.state, ["Task"]);

        const relatedNoteTitles = [];
        for (const otherId of bidirectionalLinks.get(page.id) || []) {
          const t = tempNoteTitleById.get(otherId) || ctx.state.notionIdMap[otherId]?.title;
          if (t) relatedNoteTitles.push(t);
        }

        const remark = getPropRichText(page, "我的笔记", "备注 / 想法 / 结论", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const progress = getPropSelect(page, "我的笔记", "完成度", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const isFav = getPropCheckbox(page, "我的笔记", "常用笔记", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const pendingInfoIds = getPropRelationIds(page, "我的笔记", "关联内容", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        let bodyMd = await fetchAndRenderPageBody(page.id, alloc.relPath, ctx, { title: alloc.title });

        const mediaFiles = getPropFiles(page, "我的笔记", "文件和媒体", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        if (mediaFiles.length > 0) {
          const attLines = [];
          for (let fIdx = 0; fIdx < mediaFiles.length; fIdx += 1) {
            const mf = mediaFiles[fIdx];
            const refreshUrlFn = async () => {
              const freshPage = await ctx.client.getPage(page.id);
              const freshFiles = getPropFiles(freshPage, "我的笔记", "文件和媒体", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
              return freshFiles[fIdx]?.url || freshFiles.find((x) => x.name === mf.name)?.url || null;
            };
            const guessedKind = mediaKindFromTag("file", mf.url);
            try {
              const dl = await downloadAndDedupeAsset(mf.url, mf.name || alloc.title, ctx, { refreshUrlFn });
              if (dl) attLines.push(`- ${formatAssetMarkdownRef(dl, "", { preferCaptionLine: false })}`);
            } catch (err) {
              const assetId = makePendingAssetId(page.id, "prop-file", mf.name || alloc.title, fIdx);
              recordPendingAsset(ctx, {
                assetId,
                pageId: page.id,
                relPath: alloc.relPath,
                kind: "prop-file",
                mediaKind: guessedKind,
                hintName: mf.name || alloc.title,
                propField: "文件和媒体",
                fileIndex: fIdx,
                urlStr: mf.url,
                errorMsg: err.message,
                retryable: err.retryable !== false,
                circuitTripped: Boolean(err.circuitTripped)
              });
              ctx.warnings.push(`笔记「${alloc.title}」附件下载失败已留位：${err.message}`);
              attLines.push(
                `- ${makePendingAssetComment(assetId, mf.name || alloc.title, guessedKind, {
                  externalUrl: mf.url,
                  circuitTripped: Boolean(err.circuitTripped),
                  inline: true
                })}`
              );
            }
          }
          if (attLines.length > 0) {
            bodyMd = `${bodyMd ? `${bodyMd}\n\n` : ""}## 附件\n\n${attLines.join("\n")}`;
          }
        }

        const fm = {
          "FLO.W": ["Note"],
          笔记类型: noteType ? [noteType] : undefined,
          周期类型: periodic ? periodic.kind : undefined,
          周期起始日期: periodic ? periodic.startDate : undefined,
          进度: progress || undefined,
          常用: isFav ? true : undefined,
          关联领域: dedupeWikilinks(areaTitles),
          关联项目: dedupeWikilinks(projectTitles),
          关联任务: dedupeWikilinks(taskTitles),
          关联笔记: dedupeWikilinks(relatedNoteTitles),
          创建日期: createdDate,
          备注: remark || undefined,
          notion_id: page.id
        };

        const content = bodyMd ? `${serializeFrontmatter(fm)}\n\n${bodyMd}\n` : `${serializeFrontmatter(fm)}\n`;
        writeFileTracked(ctx.vaultPath, alloc.relPath, content, ctx.stepTracker, { page });
        ctx.state.notionIdMap[page.id] = {
          step: 5,
          type: "Note",
          title: alloc.title,
          relPath: alloc.relPath,
          projectIds: combinedProjectIds,
          linkedTaskIds: taskIds.length > 0 ? taskIds : undefined,
          pendingInfoIds: pendingInfoIds.length > 0 ? pendingInfoIds : undefined
        };
      }
    });
  }

  // 5b. 笔记速录 → Inbox/
  const quickPages = await fetchDbPages("笔记速录", ctx);
  for (const page of quickPages) {
    const rawTitle = getPageTitle(page, "笔记速录", "日期标题", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const quickBody = getPropRichText(page, "笔记速录", "速记内容", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const createdDate = getPropCreatedDate(page, "笔记速录", "创建时间", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const desiredTitle = sanitizeName(rawTitle || (quickBody ? quickBody.slice(0, 24) : `速录-${createdDate}`));

    const alloc = allocateTargetPath({
      notionId: page.id,
      folder: "Inbox",
      desiredTitle,
      state: ctx.state,
      plannedPaths: ctx.plannedPaths,
      plannedBasenames: ctx.plannedBasenames,
      vaultPath: ctx.vaultPath
    });

    noteSpecs.push({
      pageId: page.id,
      dbKey: "笔记速录",
      title: alloc.title,
      relPath: alloc.relPath,
      type: "QuickNote",
      applyFn: async () => {
        const areaIds = getPropRelationIds(page, "笔记速录", "一级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const areaTitles = resolveTitlesFromIds(areaIds, ctx.state, ["Area"]);
        const method = getPropSelect(page, "笔记速录", "记录方式", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const organized = getPropCheckbox(page, "笔记速录", "是否整理", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const blockMd = await fetchAndRenderPageBody(page.id, alloc.relPath, ctx, { title: alloc.title });

        const fm = {
          创建日期: createdDate,
          关联领域: dedupeWikilinks(areaTitles),
          记录方式: method || undefined,
          是否整理: organized,
          Notion来源: "笔记速录",
          notion_id: page.id
        };

        const bodyParts = [];
        if (quickBody) bodyParts.push(quickBody);
        if (blockMd) bodyParts.push(blockMd);
        const bodyText = bodyParts.join("\n\n");
        const content = bodyText ? `${serializeFrontmatter(fm)}\n\n${bodyText}\n` : `${serializeFrontmatter(fm)}\n`;

        writeFileTracked(ctx.vaultPath, alloc.relPath, content, ctx.stepTracker, { page });
        ctx.state.notionIdMap[page.id] = {
          step: 5,
          type: "QuickNote",
          title: alloc.title,
          relPath: alloc.relPath
        };
      }
    });
  }

  // 5c. 里程碑 / 重要事件 → 笔记/Exp/
  if (ctx.args.includeMilestones) {
    const milestonePages = await fetchDbPages("重要事件", ctx);
    for (const page of milestonePages) {
      const rawTitle = getPageTitle(page, "重要事件", "里程碑", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
      const desiredTitle = sanitizeName(rawTitle);
      const alloc = allocateTargetPath({
        notionId: page.id,
        folder: "笔记/Exp",
        desiredTitle,
        state: ctx.state,
        plannedPaths: ctx.plannedPaths,
        plannedBasenames: ctx.plannedBasenames,
        vaultPath: ctx.vaultPath
      });

      noteSpecs.push({
        pageId: page.id,
        dbKey: "重要事件",
        title: alloc.title,
        relPath: alloc.relPath,
        type: "Note",
        applyFn: async () => {
          const projectIds = getPropRelationIds(page, "重要事件", "关联项目", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const topicIds = getPropRelationIds(page, "重要事件", "关联二级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const combinedProjectIds = [...new Set([...projectIds, ...topicIds])];
          const projectTitles = resolveTitlesFromIds(combinedProjectIds, ctx.state, ["Project", "TopicProject"]);
          const areaTitles = traceAreaTitlesFromIds(combinedProjectIds, ctx.state);

          const createdDate = getPropCreatedDate(page, "重要事件", "创建时间", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const completedRaw = getPropDate(page, "重要事件", "完成时间", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const completedAt = toIsoDateOrDateTime(completedRaw?.start);
          const importance = getPropSelect(page, "重要事件", "重要性", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const desc = getPropRichText(page, "重要事件", "描述/背景/影响", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const blockMd = await fetchAndRenderPageBody(page.id, alloc.relPath, ctx, { title: alloc.title });

          const fm = {
            "FLO.W": ["Note"],
            笔记类型: ["Exp"],
            Notion来源: "里程碑",
            重要性: importance || undefined,
            完成时间: completedAt || undefined,
            关联项目: dedupeWikilinks(projectTitles),
            关联领域: dedupeWikilinks(areaTitles),
            创建日期: createdDate,
            备注: desc || undefined,
            notion_id: page.id
          };

          const bodyParts = [];
          if (desc) bodyParts.push(`## 描述 / 背景 / 影响\n\n${desc}`);
          if (blockMd) bodyParts.push(blockMd);
          const bodyText = bodyParts.join("\n\n");
          const content = bodyText ? `${serializeFrontmatter(fm)}\n\n${bodyText}\n` : `${serializeFrontmatter(fm)}\n`;

          writeFileTracked(ctx.vaultPath, alloc.relPath, content, ctx.stepTracker, { page });
          ctx.state.notionIdMap[page.id] = {
            step: 5,
            type: "Note",
            title: alloc.title,
            relPath: alloc.relPath,
            projectIds: combinedProjectIds
          };
        }
      });
    }
  }

  // 5d. 选题管理 / 我的选题 → 笔记/Idea/
  if (ctx.args.includeTopics) {
    const topicPages = await fetchDbPages("选题管理", ctx);
    for (const page of topicPages) {
      const rawTitle = getPageTitle(page, "选题管理", "名称", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
      const desiredTitle = sanitizeName(rawTitle);
      const alloc = allocateTargetPath({
        notionId: page.id,
        folder: "笔记/Idea",
        desiredTitle,
        state: ctx.state,
        plannedPaths: ctx.plannedPaths,
        plannedBasenames: ctx.plannedBasenames,
        vaultPath: ctx.vaultPath
      });

      noteSpecs.push({
        pageId: page.id,
        dbKey: "选题管理",
        title: alloc.title,
        relPath: alloc.relPath,
        type: "Note",
        applyFn: async () => {
          const projectIds = getPropRelationIds(page, "选题管理", "FLO.W - 我的项目 DB · Max", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const projectTitles = resolveTitlesFromIds(projectIds, ctx.state, ["Project", "TopicProject"]);
          const areaTitles = traceAreaTitlesFromIds(projectIds, ctx.state);

          const createdDate = getPropCreatedDate(page, "选题管理", "创建时间", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const converted = getPropCheckbox(page, "选题管理", "已转为项目？", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const remark = getPropRichText(page, "选题管理", "备注", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          const blockMd = await fetchAndRenderPageBody(page.id, alloc.relPath, ctx, { title: alloc.title });

          const fm = {
            "FLO.W": ["Note"],
            笔记类型: ["Idea"],
            Notion来源: "选题管理",
            已转为项目: converted,
            关联项目: dedupeWikilinks(projectTitles),
            关联领域: dedupeWikilinks(areaTitles),
            创建日期: createdDate,
            备注: remark || undefined,
            notion_id: page.id
          };

          const content = blockMd ? `${serializeFrontmatter(fm)}\n\n${blockMd}\n` : `${serializeFrontmatter(fm)}\n`;
          writeFileTracked(ctx.vaultPath, alloc.relPath, content, ctx.stepTracker, { page });
          ctx.state.notionIdMap[page.id] = {
            step: 5,
            type: "Note",
            title: alloc.title,
            relPath: alloc.relPath,
            projectIds
          };
        }
      });
    }
  }

  await runPageItemsConcurrently(ctx, noteSpecs);

  // Step 5 后：跨步原生反向关联回填（为已迁 Task 补齐 OB 原生字段「关联笔记」）+ 前向残链重写
  if (!ctx.dryRun) {
    backfillTaskNoteRelations(ctx);
    sweepResidualNotionLinksInVault(ctx.vaultPath, ctx.state);
  }
}

function backfillTaskNoteRelations(ctx) {
  const taskToNotes = new Map();
  const addEdge = (taskId, noteTitle) => {
    if (!taskId || !noteTitle) return;
    if (!taskToNotes.has(taskId)) taskToNotes.set(taskId, new Set());
    taskToNotes.get(taskId).add(noteTitle);
  };

  for (const [nid, entry] of Object.entries(ctx.state.notionIdMap || {})) {
    if (entry.type === "Task" && Array.isArray(entry.pendingNoteIds)) {
      for (const noteId of entry.pendingNoteIds) {
        const noteEntry = ctx.state.notionIdMap[noteId];
        if (noteEntry?.type === "Note" && noteEntry.title) {
          addEdge(nid, noteEntry.title);
        }
      }
    } else if (entry.type === "Note" && Array.isArray(entry.linkedTaskIds)) {
      for (const taskId of entry.linkedTaskIds) {
        if (ctx.state.notionIdMap[taskId]?.type === "Task") {
          addEdge(taskId, entry.title);
        }
      }
    }
  }

  let backfilledTasks = 0;
  for (const [taskId, noteTitleSet] of taskToNotes.entries()) {
    const taskEntry = ctx.state.notionIdMap[taskId];
    if (!taskEntry?.relPath) continue;
    const absPath = path.join(ctx.vaultPath, taskEntry.relPath);
    if (!fs.existsSync(absPath)) continue;
    const raw = fs.readFileSync(absPath, "utf8");
    const parsed = parseSimpleFrontmatter(raw);
    if (!parsed.data) continue;

    const existing = Array.isArray(parsed.data["关联笔记"])
      ? parsed.data["关联笔记"]
      : parsed.data["关联笔记"]
        ? [parsed.data["关联笔记"]]
        : [];
    const merged = dedupeWikilinks([...existing, ...noteTitleSet]);
    const oldSet = new Set(existing.map(String));
    if (merged.length === oldSet.size && merged.every((x) => oldSet.has(x))) continue;

    parsed.data["关联笔记"] = merged;
    const bodyText = parsed.body.replace(/^\n+/, "");
    const nextContent = bodyText ? `${serializeFrontmatter(parsed.data)}\n\n${bodyText}` : `${serializeFrontmatter(parsed.data)}\n`;
    writeFilePreservingMtime(absPath, nextContent);
    backfilledTasks += 1;
  }
  return backfilledTasks;
}

function sweepResidualNotionLinksInVault(vaultPath, state) {
  const notionIdMap = state?.notionIdMap || {};
  const knownDatabaseIds = buildKnownDatabaseIdSet(state);
  let rewrittenLinks = 0;

  for (const entry of Object.values(notionIdMap)) {
    if (!entry?.relPath) continue;
    const absPath = path.join(vaultPath, entry.relPath);
    if (!fs.existsSync(absPath)) continue;
    const raw = fs.readFileSync(absPath, "utf8");
    if (!/notion\.(?:so|com|site)/i.test(raw)) continue;

    const prot = protectRegions(raw, { skipFrontmatter: true });
    let text = prot.text;
    let changed = false;

    text = text.replace(/(?<!!)\[([^\]]*)\]\(([^)\s]+)\)/g, (full, label, url) => {
      const isRelNotionPath = /^\/[0-9a-f]{32}(?:[?#].*)?$/i.test(url);
      if (!/notion\.(?:so|com|site)/i.test(url) && !isRelNotionPath && !/notion\.(?:so|com|site)/i.test(label)) return full;
      const uid = extractNotionIdFromUrl(url) || extractNotionIdFromUrl(label);
      if (uid && notionIdMap[uid]?.title) {
        changed = true;
        rewrittenLinks += 1;
        return `[[${notionIdMap[uid].title}]]`;
      }
      if ((uid && knownDatabaseIds.has(uid)) || /[?&]v=[0-9a-f]{32}/i.test(url)) {
        changed = true;
        const cleanLabel = label.trim();
        return cleanLabel && !/notion\.(?:so|com|site)/i.test(cleanLabel) ? cleanLabel : "";
      }
      return full;
    });

    text = text.replace(
      /(?<![("=\[])https?:\/\/(?:www\.|app\.)?(?:notion\.so|notion\.com|[a-z0-9-]+\.notion\.site)[^\s)>\]"'，。；！？、]*/gi,
      (url) => {
        const uid = extractNotionIdFromUrl(url);
        if (uid && notionIdMap[uid]?.title) {
          changed = true;
          rewrittenLinks += 1;
          return `[[${notionIdMap[uid].title}]]`;
        }
        return url;
      }
    );

    if (changed) {
      const restored = restoreRegions(text, prot);
      writeFilePreservingMtime(absPath, restored);
    }
  }
  return rewrittenLinks;
}

function extractPageCoverUrl(page, baseline, fieldOverrides, discovery = null) {
  const coverFiles = getPropFiles(page, "信息港口", "封面", baseline, fieldOverrides, discovery);
  if (coverFiles[0]?.url) return coverFiles[0].url;
  if (page?.cover) {
    return page.cover.type === "file" ? page.cover.file?.url : page.cover.external?.url;
  }
  return null;
}

async function runStep6Info(ctx) {
  // 预加载 3 个辅助库：来源索引（含「内容来源 DB」）、书单分类、摘录管理
  const sourcePages = await fetchDbPages("来源索引", ctx);
  const sourceTitleById = new Map();
  for (const sp of sourcePages) {
    sourceTitleById.set(sp.id, getPageTitle(sp, "来源索引", "名称", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot));
  }

  const bookCatPages = await fetchDbPages("书单分类", ctx);
  const bookCatTitleById = new Map();
  for (const bp of bookCatPages) {
    bookCatTitleById.set(bp.id, getPageTitle(bp, "书单分类", "二级分类", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot));
  }

  const excerptPages = await fetchDbPages("摘录管理", ctx);
  const excerptById = new Map();
  const excerptsByInfoId = new Map();
  for (const ep of excerptPages) {
    const text = getPageTitle(ep, "摘录管理", "名称", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const createdDate = getPropCreatedDate(ep, "摘录管理", "创建时间", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const targetInfoIds = getPropRelationIds(ep, "摘录管理", "关联来源", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const item = { id: ep.id, text, createdDate };
    excerptById.set(ep.id, item);
    for (const infoId of targetInfoIds) {
      if (!excerptsByInfoId.has(infoId)) excerptsByInfoId.set(infoId, []);
      excerptsByInfoId.get(infoId).push(item);
    }
  }

  // 汇总来自 Step 4（任务.关联阅读）与 Step 5（笔记.关联内容）的反向引用至 Info.关联
  const reverseInfoLinks = new Map();
  for (const entry of Object.values(ctx.state.notionIdMap || {})) {
    if (!entry?.title || !Array.isArray(entry.pendingInfoIds)) continue;
    for (const infoId of entry.pendingInfoIds) {
      if (!reverseInfoLinks.has(infoId)) reverseInfoLinks.set(infoId, []);
      reverseInfoLinks.get(infoId).push(entry.title);
    }
  }

  const infoPages = await fetchDbPages("信息港口", ctx);
  const infoSpecs = [];
  for (const page of infoPages) {
    const rawTitle = getPageTitle(page, "信息港口", "Name", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const desiredTitle = sanitizeName(rawTitle);
    const statusRaw = getPropStatusRaw(page, "信息港口", "阅读状态", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    const flowStatus = mapStatusToFlow(statusRaw, "信息港口", "阅读状态", ctx.baseline);
    const folder = flowStatus === "Doing" ? "信息" : flowStatus === "Todo" ? "信息/待处理" : "信息/已完成";

    const alloc = allocateTargetPath({
      notionId: page.id,
      folder,
      desiredTitle,
      state: ctx.state,
      plannedPaths: ctx.plannedPaths,
      plannedBasenames: ctx.plannedBasenames,
      vaultPath: ctx.vaultPath
    });

    const coverUrlPreview = extractPageCoverUrl(page, ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
    if (ctx.dryRun && coverUrlPreview) {
      ctx.dryRunDownloads.add(coverUrlPreview);
    }

    infoSpecs.push({
      pageId: page.id,
      dbKey: "信息港口",
      title: alloc.title,
      relPath: alloc.relPath,
      type: "Info",
      applyFn: async () => {
        const projIds = getPropRelationIds(page, "信息港口", "关联项目", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const topicIds = getPropRelationIds(page, "信息港口", "次级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const taskIds = getPropRelationIds(page, "信息港口", "关联任务", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const noteIds = getPropRelationIds(page, "信息港口", "关联笔记", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const areaIds = getPropRelationIds(page, "信息港口", "一级领域", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);

        const unifiedTitles = [
          ...resolveTitlesFromIds([...projIds, ...topicIds], ctx.state, ["Project", "TopicProject"]),
          ...resolveTitlesFromIds(taskIds, ctx.state, ["Task"]),
          ...resolveTitlesFromIds(noteIds, ctx.state, ["Note"]),
          ...resolveTitlesFromIds(areaIds, ctx.state, ["Area"]),
          ...traceAreaTitlesFromIds([...projIds, ...topicIds], ctx.state),
          ...(reverseInfoLinks.get(page.id) || [])
        ];

        // 压平来源索引 → 作者（兼容改名列「作者」）
        const sourceIds = getPropRelationIds(page, "信息港口", "出自", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const authors = sourceIds.map((id) => sourceTitleById.get(id)).filter(Boolean);

        // 压平书单分类 → 书单分类
        const catIds = getPropRelationIds(page, "信息港口", "书单分类", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const bookCategories = catIds.map((id) => bookCatTitleById.get(id)).filter(Boolean);

        // 封面即时下载并写纯相对路径 工具/附件/<filename>（带 403/400 重刷 + 失败入补图队列 + 按域熔断）
        let coverRelPath = undefined;
        const coverUrl = extractPageCoverUrl(page, ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        if (coverUrl) {
          const refreshUrlFn = async () => {
            const freshPage = await ctx.client.getPage(page.id);
            return extractPageCoverUrl(freshPage, ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
          };
          try {
            const dl = await downloadAndDedupeAsset(coverUrl, `${alloc.title}-cover`, ctx, { refreshUrlFn });
            if (dl) coverRelPath = dl.relPath;
          } catch (err) {
            const assetId = makePendingAssetId(page.id, "cover", `${alloc.title}-cover`, 0);
            recordPendingAsset(ctx, {
              assetId,
              pageId: page.id,
              relPath: alloc.relPath,
              kind: "cover",
              hintName: `${alloc.title}-cover`,
              urlStr: coverUrl,
              errorMsg: err.message,
              retryable: err.retryable !== false,
              circuitTripped: Boolean(err.circuitTripped)
            });
            ctx.warnings.push(`信息「${alloc.title}」封面下载失败已记入补图队列：${err.message}`);
          }
        }

        // 评分严格 1–5 整数；豆瓣评分独立保留；读完评价 multi_select 独立保留
        const rawMyRating = getPropNumber(page, "信息港口", "评分", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        let validRating = undefined;
        if (rawMyRating !== null) {
          if (Number.isInteger(rawMyRating) && rawMyRating >= 1 && rawMyRating <= 5) {
            validRating = rawMyRating;
          } else {
            ctx.warnings.push(`信息「${alloc.title}」的评分 ${rawMyRating} 超出 1–5 整数契约，已跳过写入 评分`);
          }
        }
        const doubanRating = getPropNumber(page, "信息港口", "豆瓣评分", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const readingReviewTags = getPropMultiSelect(page, "信息港口", "读完评价", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);

        const rawCarrier = getPropSelect(page, "信息港口", "内容形式", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const carrier = mapContentCarrier(rawCarrier);

        // 合并「为什么读」与「为什么收藏」
        const whyRead = getPropRichText(page, "信息港口", "为什么读", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const whySave = getPropRichText(page, "信息港口", "为什么收藏", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const intentParts = [...new Set([whyRead, whySave].filter(Boolean))];
        const intent = intentParts.join("；");

        // 保留「读后感」与「总结」
        const review = getPropRichText(page, "信息港口", "读后感", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const summaryText = getPropRichText(page, "信息港口", "总结", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);

        const url = getPropUrl(page, "信息港口", "URL", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const wordCount = getPropNumber(page, "信息港口", "字数", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const pagesRead = getPropNumber(page, "信息港口", "已读页数", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const totalPages = getPropNumber(page, "信息港口", "总页数", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const completedRaw = getPropDate(page, "信息港口", "完成日期", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);
        const completedAt = toIsoDateOrDateTime(completedRaw?.start);
        const createdDate = getPropCreatedDate(page, "信息港口", "创建日期", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot);

        const bodyMd = await fetchAndRenderPageBody(page.id, alloc.relPath, ctx, { title: alloc.title });

        // 合并摘录（支持双向引用去重）
        const mergedExcerpts = [];
        const seenExcerptIds = new Set();
        for (const ex of excerptsByInfoId.get(page.id) || []) {
          if (!seenExcerptIds.has(ex.id)) {
            seenExcerptIds.add(ex.id);
            mergedExcerpts.push(ex);
          }
        }
        for (const exId of getPropRelationIds(page, "信息港口", "关联摘录", ctx.baseline, ctx.fieldOverrides, ctx.discoverySnapshot)) {
          const ex = excerptById.get(exId);
          if (ex && !seenExcerptIds.has(ex.id)) {
            seenExcerptIds.add(ex.id);
            mergedExcerpts.push(ex);
          }
        }

        const fm = {
          "FLO.W": ["Info"],
          Status: [flowStatus],
          内容载体: carrier ? [carrier] : undefined,
          内容梗概: summaryText || undefined,
          捕获意图: intent || undefined,
          来源: url || undefined,
          作者: authors.length > 0 ? authors.join(", ") : undefined,
          关联: dedupeWikilinks(unifiedTitles),
          封面: coverRelPath,
          评分: validRating,
          豆瓣评分: doubanRating !== null ? doubanRating : undefined,
          读完评价: readingReviewTags.length > 0 ? readingReviewTags : undefined,
          书单分类: bookCategories.length > 0 ? bookCategories : undefined,
          字数: wordCount !== null ? wordCount : undefined,
          已读页数: pagesRead !== null ? pagesRead : undefined,
          总页数: totalPages !== null ? totalPages : undefined,
          完成时间: completedAt || undefined,
          创建日期: createdDate,
          notion_id: page.id
        };

        const bodyParts = [];
        if (bodyMd) bodyParts.push(bodyMd);
        if (review) bodyParts.push(`## 读后感\n\n${review}`);
        if (summaryText && summaryText !== review) bodyParts.push(`## 总结\n\n${summaryText}`);
        if (mergedExcerpts.length > 0) {
          const exLines = mergedExcerpts.map((ex) => {
            const suffix = ex.createdDate ? `（${ex.createdDate}）` : "";
            return `> ${ex.text}${suffix}`;
          });
          bodyParts.push(`## 摘录\n\n${exLines.join("\n\n")}`);
        }

        const bodyText = bodyParts.join("\n\n");
        const content = bodyText ? `${serializeFrontmatter(fm)}\n\n${bodyText}\n` : `${serializeFrontmatter(fm)}\n`;

        writeFileTracked(ctx.vaultPath, alloc.relPath, content, ctx.stepTracker, { page });
        ctx.state.notionIdMap[page.id] = {
          step: 6,
          type: "Info",
          title: alloc.title,
          relPath: alloc.relPath
        };
      }
    });
  }

  await runPageItemsConcurrently(ctx, infoSpecs);

  if (!ctx.dryRun) {
    sweepResidualNotionLinksInVault(ctx.vaultPath, ctx.state);
  }
}

async function cmdRunStep(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const stepNum = parseStepNumber(args.step);
  if (stepNum === null || stepNum < 1 || stepNum > 6) {
    console.error("错误：请通过 --step <1..6|别名> 指定有效步骤（1=areas, 2=topic-projects, 3=projects, 4=tasks, 5=notes, 6=info）。");
    return 1;
  }
  if (args.dryRun && args.apply) {
    console.error("错误：--dry-run 与 --apply 不能同时指定。");
    return 1;
  }
  if (!args.dryRun && !args.apply) {
    console.error(`错误：必须明确指定 --dry-run（预演）或 --apply（落盘）。请先执行预演第 ${stepNum} 步。`);
    return 1;
  }

  const vaultPath = path.resolve(args.vault);
  const state = readState(vaultPath);
  if (!state || !state.discovery) {
    console.error("硬门禁拦截：尚未完成 Step 0 盘点，请先完成盘点并确认第 0 步。");
    printStructuredSummary({
      command: "step",
      step: stepNum,
      status: "blocked",
      exitCode: 2,
      nextAction: "step_0_not_ready"
    });
    return 2;
  }

  const prevStep = stepNum - 1;
  if (!state.steps[String(prevStep)]?.confirmed) {
    console.error(`硬门禁拦截：第 ${prevStep} 步尚未确认放行，严禁跳步执行第 ${stepNum} 步！`);
    printStructuredSummary({
      command: "step",
      step: stepNum,
      status: "blocked",
      exitCode: 2,
      nextAction: `prev_step_${prevStep}_unconfirmed`
    });
    return 2;
  }

  const curStepRec = state.steps[String(stepNum)];
  if (args.apply && !curStepRec?.dryRunAt) {
    console.error(`安全门禁拦截：第 ${stepNum} 步尚未执行 --dry-run 预演！请先预演再落盘。`);
    printStructuredSummary({
      command: "step",
      step: stepNum,
      status: "blocked",
      exitCode: 2,
      nextAction: `step_${stepNum}_needs_dry_run_first`
    });
    return 2;
  }

  // 真实目标库 Obsidian 占用守卫（仅 --apply 时触发，仅检测目标库路径，不误拦其他笔记库）
  if (args.apply) {
    const obCheck = checkObsidianRunning(args, vaultPath);
    if (obCheck.running) {
      console.error(
        `安全守卫拦截：检测到目标笔记库「${path.basename(vaultPath)}」正被 Obsidian 打开！请手动关闭这个笔记库的窗口后再重试（其他笔记库窗口无需关闭，严禁强退 Obsidian 进程）。`
      );
      printStructuredSummary({
        command: "step",
        step: stepNum,
        status: "blocked",
        exitCode: 2,
        extra: `obsidian=${obCheck.detail}`,
        nextAction: "obsidian_running_ask_quit"
      });
      return 2;
    }
    console.log("⚠️  落盘前提醒：已确认目标笔记库未处于打开占用状态，开始安全落盘。");
  }

  const ntnBin = findNtnBinary();
  if (!ntnBin) {
    console.error("错误：未找到 ntn 可执行文件，请先运行 doctor 排查。");
    return 1;
  }
  const authCtx = loadAuthContext(vaultPath, { readOnly: args.dryRun });
  const client = new NtnReadOnlyClient(ntnBin, authCtx, { transport: args.transport });
  await client.ensureAutoTransportReady();
  const baseline = loadBaseline();

  const stepTracker = {
    writtenFiles: new Set(curStepRec?.writtenFiles || []),
    writtenAttachments: new Set(curStepRec?.writtenAttachments || []),
    createdDirs: new Set(curStepRec?.createdDirs || []),
    createdCount: 0,
    updatedCount: 0,
    unchangedCount: 0
  };

  const ctx = makeStepContext(stepNum, vaultPath, state, client, authCtx, baseline, args, stepTracker, curStepRec);
  const meta = STEP_META[stepNum];

  const runners = {
    1: runStep1Areas,
    2: runStep2TopicProjects,
    3: runStep3Projects,
    4: runStep4Tasks,
    5: runStep5Notes,
    6: runStep6Info
  };
  await runners[stepNum](ctx);

  const byFolder = new Map();
  for (const e of ctx.plannedEntries) {
    const dir = path.posix.dirname(e.relPath);
    byFolder.set(dir, (byFolder.get(dir) || 0) + 1);
  }
  const folderPairs = [...byFolder.entries()].sort().map(([d, c]) => `${d}(${c})`);

  console.log(`\n=== Step ${stepNum} (${meta.key}) ${meta.name} — ${args.dryRun ? "预演报告（--dry-run）" : "落盘报告（--apply）"} ===`);
  console.log(`目标库：${vaultPath}`);
  console.log(`本步符合条件对象总数：${ctx.plannedEntries.length} 条`);
  for (const [dir, cnt] of [...byFolder.entries()].sort()) {
    console.log(`  - ${dir}/：${cnt} 条`);
  }
  if (ctx.skippedItems.length > 0) {
    console.log(`本步按范围跳过：${ctx.skippedItems.length} 条`);
  }
  if (args.dryRun && ctx.dryRunDownloads.size > 0) {
    console.log(`预计下载并去重封面：${ctx.dryRunDownloads.size} 个（正文图片将在正式落盘时即时下载）`);
  }
  if (args.apply) {
    console.log(
      `文件落盘明细：新建 ${stepTracker.createdCount} 个 / 更新 ${stepTracker.updatedCount} 个 / 幂等未变 ${stepTracker.unchangedCount} 个 / 新增附件 ${stepTracker.writtenAttachments.size} 个`
    );
    if (ctx.remainingByLimit > 0) {
      console.log(
        `小样本试迁进度：本轮处理 ${ctx.processedInThisRun} 篇，累计已完成 ${ctx.completedPageIds.size}/${ctx.totalEligibleInStep} 篇，剩余 ${ctx.remainingByLimit} 篇待续搬。`
      );
    }
  }

  const logLines = [...ctx.warnings];
  for (const fi of ctx.failedItemsMap.values()) {
    logLines.push(`[FAILED] ${fi.title} (${fi.pageId}): ${fi.reason}`);
  }
  const logFile = logLines.length > 0 ? writeDetailLog(vaultPath, `step-${stepNum}`, logLines) : "none";
  if (ctx.warnings.length > 0) {
    printCappedList("告警", ctx.warnings, logFile);
  }

  if (args.dryRun) {
    state.steps[String(stepNum)] = {
      ...(curStepRec || {}),
      step: stepNum,
      key: meta.key,
      status: curStepRec?.status || "dry-run",
      dryRunAt: new Date().toISOString(),
      confirmed: curStepRec?.confirmed || false,
      confirmedAt: curStepRec?.confirmedAt || null,
      plannedCount: ctx.plannedEntries.length,
      totalPlanned: ctx.plannedEntries.length
    };
    writeState(vaultPath, state);
    console.log("\n当前为预演模式，未写入任何笔记或附件，也未拉取页面正文。");
    if (args.cliHints) {
      console.log(`  node scripts/migrate.mjs step ${stepNum} --vault "${vaultPath}" --apply`);
    }
    const nextAction =
      ctx.plannedEntries.length > 30 ? "preview_ready_offer_limit_5_or_full" : "preview_ready_ask_close_obsidian";
    printStructuredSummary({
      command: "step",
      step: stepNum,
      status: "ok",
      exitCode: 0,
      counts: {
        total: ctx.plannedEntries.length,
        skipped: ctx.skippedItems.length,
        warnings: ctx.warnings.length
      },
      folders: folderPairs,
      logFile,
      nextAction
    });
    return 0;
  }

  // --apply 最终保存检查点（强制刷盘）
  const failedCount = ctx.failedItemsMap.size;
  const pendingStepAssets = Object.values(state.pendingAssets || {}).filter((a) => a.step === stepNum).length;
  const isPartialLimit = ctx.remainingByLimit > 0;
  const finalStatus = isPartialLimit || failedCount > 0 ? "partial" : "applied";
  saveStepCheckpoint(ctx, { finalStatus, force: true });
  client.close();

  console.log("\n正在自动运行契约校验（verify）...");
  const verifyResult = runVerifyInternal(vaultPath);
  printVerifyOutput(verifyResult, { quietHeader: true, vaultPath, logFile: verifyResult.logFile });

  let exitCode = 0;
  let summaryStatus = "ok";
  let nextAction = "applied_ask_open_obsidian_verify";

  if (failedCount > 0 || pendingStepAssets > 0) {
    exitCode = 3;
    summaryStatus = "partial";
    nextAction =
      failedCount > 0 && pendingStepAssets > 0
        ? "partial_success_offer_retry_failed_and_assets"
        : failedCount > 0
          ? "partial_success_offer_retry_failed"
          : "partial_success_offer_retry_assets";
  } else if (isPartialLimit) {
    exitCode = 0;
    summaryStatus = "partial";
    nextAction = "trial_applied_ask_verify_then_continue";
  } else if (!verifyResult.ok) {
    exitCode = 1;
    summaryStatus = "error";
    nextAction = "verify_failed_inspect_log";
  }

  console.log(
    isPartialLimit
      ? `\n第 ${stepNum} 步小样本试迁完成（累计 ${ctx.completedPageIds.size}/${ctx.totalEligibleInStep}）！请先打开 Obsidian 检查效果，满意后可继续搬完剩余条目。`
      : `\n第 ${stepNum} 步已落盘完成！请现在打开 Obsidian 检查这一层的目录、属性与视图。`
  );
  if (args.cliHints && exitCode === 0 && !isPartialLimit) {
    console.log(`  node scripts/migrate.mjs confirm --vault "${vaultPath}" --step ${stepNum}`);
  }

  const isResumeStep = Boolean(
    args.resume || args.retryFailed || (curStepRec?.completedPageIds && curStepRec.completedPageIds.length > 0)
  );
  mergeTelemetryIntoState(state, {
    client,
    astStats: ctx.astStats,
    flushedAst: ctx.flushedAst,
    isResume: isResumeStep,
    command: `step:${stepNum}`,
    nextAction,
    exitCode,
    clientHint: detectClientHint(args)
  });
  writeState(vaultPath, state);

  printStructuredSummary({
    command: "step",
    step: stepNum,
    status: summaryStatus,
    exitCode,
    counts: {
      total: ctx.totalEligibleInStep,
      done: ctx.completedPageIds.size,
      remaining: ctx.remainingByLimit,
      created: stepTracker.createdCount,
      updated: stepTracker.updatedCount,
      unchanged: stepTracker.unchangedCount,
      attachments: stepTracker.writtenAttachments.size,
      failed: failedCount,
      pending_assets: pendingStepAssets,
      verify_errors: verifyResult.errors.length
    },
    folders: folderPairs,
    logFile: logFile !== "none" ? logFile : verifyResult.logFile,
    nextAction
  });

  return exitCode;
}

// ============================================================================
// 命令实现：run-all（一键单进程全跑 Step 1–6 + 铁壁终检 verify，支持断点续跑）
// ============================================================================

function isStep4ScopeExpanded(step4Rec, nextScope, nextSince) {
  const rank = { active: 1, recent: 2, all: 3 };
  const prevScope = step4Rec?.appliedScope || "active";
  const prevRank = rank[prevScope] || 1;
  const nextRank = rank[nextScope || "active"] || 1;
  if (nextRank > prevRank) return true;
  if (nextScope === "recent" && prevScope === "recent" && nextSince && step4Rec?.appliedSince) {
    return nextSince < step4Rec.appliedSince;
  }
  return false;
}

async function cmdRunAll(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const vaultPath = path.resolve(args.vault);
  const vaultCheck = checkVaultStructure(vaultPath);
  if (!vaultCheck.ok) {
    console.error(`目标库体检未通过：\n- ${vaultCheck.errors.join("\n- ")}`);
    return 1;
  }

  // 非空库门禁：若目标库存在旧笔记或已完成历史搬运且未显式 --allow-non-empty，则安全拦停等待二次确认
  const preState = readState(vaultPath);
  const nextScope = args.scope || "active";
  let nextSince = args.since ? toIsoDate(args.since) : null;
  if (nextScope === "recent" && !nextSince) {
    const d = new Date();
    d.setDate(d.getDate() - 90);
    nextSince = formatDateKey(d);
  }
  const isMidRunResume = Boolean(
    preState &&
      [1, 2, 3, 4, 5, 6].some((n) => {
        const st = preState.steps?.[String(n)]?.status;
        return st && st !== "confirmed";
      })
  );
  const isPureScopeExpansion = Boolean(
    preState?.steps?.["4"]?.confirmed &&
      vaultCheck.details.existingUserNotesCount === 0 &&
      isStep4ScopeExpanded(preState.steps["4"], nextScope, nextSince)
  );
  let parsedArgRootId = null;
  if (args.rootPage) {
    try {
      parsedArgRootId = parseNotionRootPageId(args.rootPage);
    } catch {
      parsedArgRootId = null;
    }
  }
  const isSameMigrationRerun = Boolean(
    preState &&
      vaultCheck.details.existingUserNotesCount === 0 &&
      (!parsedArgRootId || !preState.rootPageId || parsedArgRootId === preState.rootPageId)
  );
  if (
    vaultCheck.details.nonEmptyVault &&
    !args.allowNonEmpty &&
    !preState?.allowNonEmptyVault &&
    !isMidRunResume &&
    !isPureScopeExpansion &&
    !isSameMigrationRerun
  ) {
    console.error(
      `安全提醒：检测到目标库「${path.basename(vaultPath)}」内已有 ${vaultCheck.details.nonBuiltinMdCount} 篇非内置笔记（其中无 notion_id 旧笔记 ${vaultCheck.details.existingUserNotesCount} 篇）。建议改用全新解压的空白备用库；如已确认要搬入当前库，请加 --allow-non-empty 继续。`
    );
    printStructuredSummary({
      command: "run-all",
      status: "blocked",
      exitCode: 2,
      counts: {
        existing_user_notes: vaultCheck.details.existingUserNotesCount,
        non_builtin_notes: vaultCheck.details.nonBuiltinMdCount
      },
      extra: `nonEmptyVault=true`,
      nextAction: "non_empty_vault_confirm_backup"
    });
    return 2;
  }

  // 1. 仅检测目标库是否被 Obsidian 打开（不误拦其他笔记库）
  const obCheck = checkObsidianRunning(args, vaultPath);
  if (obCheck.running) {
    console.error(
      `安全守卫拦截：检测到目标笔记库「${path.basename(vaultPath)}」正被 Obsidian 打开！请手动关闭这个笔记库的窗口后再重试（其他笔记库窗口无需关闭，严禁强退 Obsidian 进程）。`
    );
    printStructuredSummary({
      command: "run-all",
      status: "blocked",
      exitCode: 2,
      extra: `obsidian=${obCheck.detail}`,
      nextAction: "obsidian_running_ask_quit"
    });
    return 2;
  }

  const ntnBin = findNtnBinary();
  if (!ntnBin) {
    console.error("错误：未找到 ntn 可执行文件，请先运行 doctor 排查。");
    return 1;
  }

  const authCtx = loadAuthContext(vaultPath, { readOnly: false });
  const client = new NtnReadOnlyClient(ntnBin, authCtx, { transport: args.transport });
  const startedAt = Date.now();

  try {
    // 2. 启动前强制身份一致性门禁（区分网络/代理超时与账号不一致，绝不允许静默错号继续迁移）
    const idCheck = await client.verifyIdentityConsistency();
    if (!idCheck.consistent) {
      const isNet = Boolean(idCheck.networkError);
      console.error(
        isNet
          ? `网络或代理连接失败（transport=${idCheck.transport}，tokenSource=${idCheck.tokenSource}）：${idCheck.error || idCheck.reasons.join("；")}\n请检查网络/代理或加 --transport cli 重试。`
          : `身份一致性门禁拦截（transport=${idCheck.transport}，tokenSource=${idCheck.tokenSource}）：${idCheck.error || idCheck.reasons.join("；")}\n已阻断全量迁移防止错号少拉，请加 --transport cli 降级或清理过期凭据文件后重试。`
      );
      printStructuredSummary({
        command: "run-all",
        status: "blocked",
        exitCode: 1,
        extra: `transport=${idCheck.transport} tokenSource=${idCheck.tokenSource}`,
        nextAction: isNet ? "network_proxy_error_retry_or_cli" : "auth_identity_mismatch_use_cli"
      });
      return 1;
    }

    console.log(`=== FLO.W Notion → Obsidian 一键全量迁移（run-all v${TOOL_VERSION}）===`);
    console.log(`目标库：${vaultPath}`);
    console.log(
      `有效通道：transport=${idCheck.transport}｜tokenSource=${idCheck.tokenSource}｜bot/user=${idCheck.botName || "未知"}｜workspace=${idCheck.workspace || "未知"}`
    );
    if (idCheck.networkProbeDowngraded) {
      console.log("[提示] 检测到当前网络直连受限，已自动切换兼容模式（cli）。");
    }
    console.log(`任务范围：--scope ${nextScope}${nextSince ? `（起点 ${nextSince}）` : ""}`);

    // 3. 确保 Step 0（discover）已落盘并确认
    let state = readState(vaultPath);
    let clientClosed = false;
    if (!state || !state.discovery) {
      if (!args.rootPage) {
        console.error("门禁拦截：尚未完成 Step 0 盘点且未传 --root-page，请先运行 discover 或提供 --root-page。");
        printStructuredSummary({
          command: "run-all",
          status: "blocked",
          exitCode: 2,
          nextAction: "missing_root_page_ask_user"
        });
        return 2;
      }
      client.close();
      clientClosed = true;
      const discCode = await cmdDiscover({ ...args, transport: idCheck.transport, dryRun: false, apply: true });
      if (discCode !== 0) {
        return discCode;
      }
      state = readState(vaultPath);
      if (!state || !state.discovery) {
        console.error("错误：自动盘点未生成有效状态，已停止。");
        return 1;
      }
    }

    // 合并本轮自定义列映射与非空库放行标记
    if (args.fieldMap && Object.keys(args.fieldMap).length > 0) {
      state.fieldOverrides = { ...(state.fieldOverrides || {}), ...args.fieldMap };
    }
    if (args.allowNonEmpty) {
      state.allowNonEmptyVault = true;
    }
    if (state.steps["0"] && !state.steps["0"].confirmed) {
      state.steps["0"].status = "confirmed";
      state.steps["0"].confirmed = true;
      state.steps["0"].confirmedAt = new Date().toISOString();
    }
    writeState(vaultPath, state);

    // 若上面为自动 discover 关闭过旧 client，这里复用同一已探活验证的传输模式重新打开连接
    const activeClient = clientClosed
      ? new NtnReadOnlyClient(ntnBin, authCtx, { transport: idCheck.transport })
      : client;

    try {
      const baseline = loadBaseline();
      const sharedAssetManager = new AssetDownloadManager({
        initialTrippedDomains: state.trippedAssetDomains || null
      });
      const runners = {
        1: runStep1Areas,
        2: runStep2TopicProjects,
        3: runStep3Projects,
        4: runStep4Tasks,
        5: runStep5Notes,
        6: runStep6Info
      };

      let stepsCompleted = 0;
      let totalFailedItems = 0;
      let totalCreated = 0;
      let totalUpdated = 0;
      let totalUnchanged = 0;
      let totalAttachments = 0;

      // 4. 单进程顺序跑完 Step 1–6（共享 HTTP/2 会话与按域熔断器，自动跳过已确认步骤并支持 Step 4 范围扩大补搬）
      for (let stepNum = 1; stepNum <= 6; stepNum += 1) {
        const meta = STEP_META[stepNum];
        const curStepRec = state.steps[String(stepNum)] || {};
        let scopeExpandedForStep4 = false;
        if (stepNum === 4 && curStepRec.confirmed && isStep4ScopeExpanded(curStepRec, nextScope, nextSince)) {
          scopeExpandedForStep4 = true;
          console.log(
            `[范围扩大] 检测到 Step 4 任务范围从 ${curStepRec.appliedScope || "active"} 扩大为 ${nextScope}，自动解锁补搬新增范围的已完成任务（已迁活跃任务幂等跳过）。`
          );
          curStepRec.confirmed = false;
          curStepRec.confirmedAt = null;
          curStepRec.status = "partial";
          curStepRec.skippedPageIds = [];
          writeState(vaultPath, state);
        }

        if (curStepRec.confirmed && curStepRec.status === "confirmed" && !args.retryFailed) {
          console.log(`[跳过] Step ${stepNum}/6 (${meta.key}) 已确认完成（${curStepRec.itemCount ?? curStepRec.completedPageIds?.length ?? 0} 篇）`);
          stepsCompleted += 1;
          continue;
        }

        const stepStart = Date.now();
        console.log(`\n[开始] Step ${stepNum}/6 (${meta.key}) ${meta.name}...`);
        if (!curStepRec.dryRunAt) {
          curStepRec.dryRunAt = new Date().toISOString();
          state.steps[String(stepNum)] = {
            ...curStepRec,
            step: stepNum,
            key: meta.key,
            status: curStepRec.status || "dry-run"
          };
        }

        const isResumePartial =
          !scopeExpandedForStep4 && (curStepRec.status === "running" || curStepRec.status === "partial");
        const stepArgs = { ...args, step: String(stepNum), dryRun: false, apply: true, limit: null };
        const stepTracker = {
          writtenFiles: new Set(curStepRec.writtenFiles || []),
          writtenAttachments: new Set(curStepRec.writtenAttachments || []),
          createdDirs: new Set(curStepRec.createdDirs || []),
          createdCount: 0,
          updatedCount: 0,
          unchangedCount: 0
        };
        const ctx = makeStepContext(stepNum, vaultPath, state, activeClient, authCtx, baseline, stepArgs, stepTracker, curStepRec, {
          sharedAssetManager,
          reuseListCache: isResumePartial
        });

        await runners[stepNum](ctx);

        const failedCount = ctx.failedItemsMap.size;
        totalFailedItems += failedCount;
        totalCreated += stepTracker.createdCount;
        totalUpdated += stepTracker.updatedCount;
        totalUnchanged += stepTracker.unchangedCount;
        totalAttachments += stepTracker.writtenAttachments.size;

        const finalStatus = failedCount > 0 ? "partial" : "applied";
        saveStepCheckpoint(ctx, { finalStatus, force: true });

        if (failedCount === 0) {
          state.steps[String(stepNum)].status = "confirmed";
          state.steps[String(stepNum)].confirmed = true;
          state.steps[String(stepNum)].confirmedAt = new Date().toISOString();
          writeState(vaultPath, state);
          stepsCompleted += 1;
        }

        const stepSec = ((Date.now() - stepStart) / 1000).toFixed(1);
        console.log(
          `[完成] Step ${stepNum}/6 (${meta.key})：完成 ${ctx.completedPageIds.size}/${ctx.totalEligibleInStep} 篇（新建 ${stepTracker.createdCount} / 更新 ${stepTracker.updatedCount} / 复用 ${stepTracker.unchangedCount} / 失败 ${failedCount}），耗时 ${stepSec}s`
        );
      }

      const trippedCount = Object.keys(state.trippedAssetDomains || {}).length;
      const pendingAssetsCount = Object.keys(state.pendingAssets || {}).length;
      const totalSec = ((Date.now() - startedAt) / 1000).toFixed(1);

      console.log(`\n=== 6 步搬运全部执行完毕（总耗时 ${totalSec}s），正在执行最终铁壁三态体检（verify v3）... ===`);
      const verifyResult = runVerifyInternal(vaultPath);
      printVerifyOutput(verifyResult, { quietHeader: false, vaultPath, logFile: verifyResult.logFile });
      printVerifyVerdictBlockV3(verifyResult);

      let exitCode = verifyResult.exitCode;
      let summaryStatus =
        verifyResult.verdict === "PASS_CLEAN" ? "ok" : verifyResult.verdict === "PASS_WITH_WARNINGS" ? "warn" : "error";
      let nextAction =
        verifyResult.verdict === "PASS_CLEAN"
          ? "run_all_passed_open_obsidian"
          : verifyResult.verdict === "PASS_WITH_WARNINGS"
            ? "run_all_passed_with_warnings_open_obsidian"
            : "verify_failed_inspect_log";

      if (totalFailedItems > 0 && exitCode !== 1) {
        exitCode = 3;
        summaryStatus = "partial";
        nextAction = "run_all_partial_offer_retry_failed";
      }

      mergeTelemetryIntoState(state, {
        client: activeClient,
        durationSec: (Date.now() - startedAt) / 1000,
        isResume: Boolean(isMidRunResume || args.resume),
        command: "run-all",
        nextAction,
        exitCode,
        clientHint: detectClientHint(args)
      });
      writeState(vaultPath, state);

      printStructuredSummary({
        command: "run-all",
        status: summaryStatus,
        exitCode,
        counts: {
          steps_done: stepsCompleted,
          objects: verifyResult.metrics.checkedObjects,
          created: totalCreated,
          updated: totalUpdated,
          unchanged: totalUnchanged,
          attachments: totalAttachments,
          failed: totalFailedItems,
          pending_assets: pendingAssetsCount,
          tripped_domains: trippedCount,
          verify_errors: verifyResult.errors.length,
          verify_warnings: verifyResult.warnings.length,
          elapsed_sec: Math.round((Date.now() - startedAt) / 1000)
        },
        logFile: verifyResult.logFile,
        extra: `version=${TOOL_VERSION} transport=${idCheck.transport} tokenSource=${idCheck.tokenSource}`,
        nextAction
      });
      return exitCode;
    } finally {
      if (activeClient !== client) activeClient.close();
    }
  } finally {
    client.close();
  }
}

// ============================================================================
// 命令实现：retry-assets / confirm / rollback / verify
// ============================================================================

async function cmdRetryAssets(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const vaultPath = path.resolve(args.vault);
  const state = readState(vaultPath);
  if (!state) {
    console.error("错误：未找到迁移状态文件，无需补下载图片。");
    return 1;
  }

  const obCheck = checkObsidianRunning(args, vaultPath);
  if (obCheck.running) {
    console.error(
      `安全守卫拦截：检测到目标笔记库「${path.basename(vaultPath)}」正被 Obsidian 打开！请手动关闭这个笔记库的窗口后再执行补图（其他笔记库窗口无需关闭，严禁强退 Obsidian 进程）。`
    );
    printStructuredSummary({
      command: "retry-assets",
      status: "blocked",
      exitCode: 2,
      extra: `obsidian=${obCheck.detail}`,
      nextAction: "obsidian_running_ask_quit"
    });
    return 2;
  }

  const trippedDomainsMap = state.trippedAssetDomains || {};
  const trippedHosts = new Set(Object.keys(trippedDomainsMap).map((h) => h.toLowerCase()));
  const isItemFromTrippedHost = (a) => {
    const h = String(a.host || getUrlHostname(a.urlBase || "") || "").toLowerCase();
    return Boolean(a.circuitTripped || (h && trippedHosts.has(h)));
  };

  const filterStep = args.step !== null && args.step !== undefined ? parseStepNumber(args.step) : null;
  const allStepPending = Object.values(state.pendingAssets || {}).filter((a) =>
    filterStep !== null ? a.step === filterStep : true
  );
  const skippedTripped = args.includePermanent ? [] : allStepPending.filter((a) => isItemFromTrippedHost(a));
  const skippedPermanent = args.includePermanent
    ? []
    : allStepPending.filter((a) => !isItemFromTrippedHost(a) && a.retryable === false);
  const pendingList = args.includePermanent
    ? allStepPending
    : allStepPending.filter((a) => !isItemFromTrippedHost(a) && a.retryable !== false);

  if (pendingList.length === 0) {
    const skippedTotal = skippedTripped.length + skippedPermanent.length;
    console.log(
      skippedTotal > 0
        ? `当前没有可重试的图片或封面（已自动跳过 ${skippedTripped.length} 个已熔断外站域名资源、${skippedPermanent.length} 个永久不可达 4xx 资源，避免无效重试）。`
        : "当前没有待补下载的图片或封面。"
    );
    printStructuredSummary({
      command: "retry-assets",
      step: filterStep,
      status: "ok",
      exitCode: 0,
      counts: {
        total: 0,
        resolved: 0,
        failed: 0,
        skipped_tripped: skippedTripped.length,
        skipped_permanent: skippedPermanent.length
      },
      nextAction: "assets_all_ok"
    });
    return 0;
  }

  const ntnBin = findNtnBinary();
  if (!ntnBin) {
    console.error("错误：未找到 ntn 可执行文件，请先运行 doctor 排查。");
    return 1;
  }
  const authCtx = loadAuthContext(vaultPath, { readOnly: false });
  const client = new NtnReadOnlyClient(ntnBin, authCtx, { transport: args.transport });
  await client.ensureAutoTransportReady();
  const baseline = loadBaseline();
  const stepTracker = { writtenAttachments: new Set() };
  const ctx = {
    vaultPath,
    state,
    discoverySnapshot: state.discovery || null,
    client,
    authCtx,
    baseline,
    dryRun: false,
    assetManager: new AssetDownloadManager({
      initialTrippedDomains: args.includePermanent ? null : trippedDomainsMap
    }),
    urlDownloadCache: new Map(),
    urlDownloadInFlight: new Map(),
    stepWrittenAttachments: stepTracker.writtenAttachments,
    warnings: []
  };

  let resolvedCount = 0;
  let failedCount = 0;

  try {
    for (const item of pendingList) {
      // 同批次内动态熔断检测：如果前置 URL 已触发该域熔断，直接 0ms 跳过
      const itemHost = String(item.host || getUrlHostname(item.urlBase || "") || "").toLowerCase();
      if (!args.includePermanent && itemHost && ctx.assetManager.isDomainTripped(itemHost)) {
        item.circuitTripped = true;
        item.retryable = false;
        item.lastError = `域名 ${itemHost} 已熔断自动跳过`;
        writeState(vaultPath, state);
        continue;
      }
      try {
        let freshUrl = null;
        if (item.kind === "cover" && item.pageId) {
          const freshPage = await client.getPage(item.pageId);
          freshUrl = extractPageCoverUrl(freshPage, baseline, state.fieldOverrides, state.discovery);
        } else if (item.kind === "prop-file" && item.pageId) {
          const freshPage = await client.getPage(item.pageId);
          const files = getPropFiles(
            freshPage,
            "我的笔记",
            item.propField || "文件和媒体",
            baseline,
            state.fieldOverrides,
            state.discovery
          );
          freshUrl = files[item.fileIndex]?.url || files[0]?.url || null;
        } else if (item.blockId) {
          const freshBlk = await client.getBlock(item.blockId);
          const freshData = freshBlk?.[freshBlk?.type] || {};
          freshUrl = freshData.type === "file" ? freshData.file?.url : freshData.external?.url;
        } else if (item.pageId) {
          const mdResp = await client.getPageMarkdown(item.pageId, { includeTranscript: true });
          const urls = extractMediaUrlsFromMarkdown(mdResp?.markdown || "");
          freshUrl = urls.find((u) => stripUrlQuery(u) === item.urlBase) || urls[item.fileIndex] || urls[0] || null;
        }

        if (!freshUrl) {
          throw new Error("未能从 Notion 刷新到有效下载链接");
        }

        const dl = await downloadAndDedupeAsset(freshUrl, item.hintName || "asset", ctx);
        if (!dl) throw new Error("下载结果为空");

        // 原地更新目标 Markdown 文件
        if (item.relPath) {
          const absMd = path.join(vaultPath, item.relPath);
          if (fs.existsSync(absMd)) {
            let content = fs.readFileSync(absMd, "utf8");
            if (item.kind === "cover") {
              if (/^封面:/m.test(content)) {
                content = content.replace(/^封面:.*$/m, `封面: ${formatYamlScalar(dl.relPath)}`);
              } else {
                content = content.replace(/\n---\n/, `\n封面: ${formatYamlScalar(dl.relPath)}\n---\n`);
              }
            } else {
              const phRe = new RegExp(
                `(?:> （[^）\\n]*暂未下载[^）\\n]*）\\s*|（[^）\\n]*暂未下载[^）\\n]*）\\s*|\\[[^\\]\\n]*暂未下载[^\\]\\n]*\\]\\([^)\\n]+\\)\\s*)?<!--\\s*flow-asset-pending:${item.assetId}[^>]*-->`,
                "g"
              );
              const replacement = dl.embedStyle === "link" ? `[[${dl.filename}]]` : `![[${dl.filename}]]`;
              content = content.replace(phRe, replacement);
            }
            writeFilePreservingMtime(absMd, content);
          }
        }

        // 将新增附件挂到对应步骤以便 rollback 追踪
        if (item.step !== null && item.step !== undefined && state.steps[String(item.step)]) {
          const set = new Set(state.steps[String(item.step)].writtenAttachments || []);
          set.add(dl.relPath);
          state.steps[String(item.step)].writtenAttachments = [...set];
        }

        delete state.pendingAssets[item.assetId];
        writeState(vaultPath, state);
        resolvedCount += 1;
      } catch (err) {
        failedCount += 1;
        item.lastError = redactSecrets(err?.message || String(err), authCtx);
        if (err?.circuitTripped) item.circuitTripped = true;
        if (err?.retryable === false || err?.permanent) item.retryable = false;
        ctx.warnings.push(`补下载失败（${item.hintName}）：${item.lastError}`);
        writeState(vaultPath, state);
      }
    }
  } finally {
    client.close();
  }

  console.log(`=== 补下载图片/封面完成 ===`);
  console.log(
    `待处理：${pendingList.length} 个｜成功补齐：${resolvedCount} 个｜仍失败：${failedCount} 个${skippedTripped.length > 0 ? `｜已跳过熔断域：${skippedTripped.length} 个` : ""}`
  );
  const logFile = ctx.warnings.length > 0 ? writeDetailLog(vaultPath, "retry-assets", ctx.warnings) : "none";
  if (ctx.warnings.length > 0) {
    printCappedList("补图告警", ctx.warnings, logFile);
  }

  const exitCode = failedCount > 0 ? 3 : 0;
  printStructuredSummary({
    command: "retry-assets",
    step: filterStep,
    status: failedCount > 0 ? "partial" : "ok",
    exitCode,
    counts: {
      total: pendingList.length,
      resolved: resolvedCount,
      failed: failedCount,
      skipped_tripped: skippedTripped.length,
      skipped_permanent: skippedPermanent.length
    },
    logFile,
    nextAction: failedCount > 0 ? "assets_retried_partial" : "assets_retried_all_ok"
  });
  return exitCode;
}

function cmdConfirm(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const stepNum = parseStepNumber(args.step);
  if (stepNum === null) {
    console.error("错误：请通过 --step <0..6> 指定要确认的步骤号。");
    return 1;
  }

  const vaultPath = path.resolve(args.vault);
  const state = readState(vaultPath);
  if (!state || !state.steps[String(stepNum)]) {
    console.error(`错误：第 ${stepNum} 步尚未执行落盘，无法确认。`);
    return 2;
  }

  const rec = state.steps[String(stepNum)];
  if (rec.remainingByLimit > 0) {
    console.error(`门禁拦截：第 ${stepNum} 步目前处于小样本试迁状态，还有 ${rec.remainingByLimit} 篇尚未搬完，请先继续搬完剩余条目后再确认放行。`);
    printStructuredSummary({
      command: "confirm",
      step: stepNum,
      status: "blocked",
      exitCode: 2,
      counts: { remaining: rec.remainingByLimit },
      nextAction: `step_${stepNum}_finish_remaining_before_confirm`
    });
    return 2;
  }
  if (rec.status !== "applied" && rec.status !== "confirmed" && rec.status !== "partial") {
    console.error(`错误：第 ${stepNum} 步当前状态为「${rec.status}」（尚未 --apply 落盘），不能确认放行。`);
    return 2;
  }

  rec.status = "confirmed";
  rec.confirmed = true;
  rec.confirmedAt = new Date().toISOString();
  writeState(vaultPath, state);

  const meta = STEP_META[stepNum];
  console.log(`已确认放行 Step ${stepNum} (${meta.key}) ${meta.name}！`);
  if (stepNum < 6) {
    const next = STEP_META[stepNum + 1];
    console.log(`已解锁 Step ${next.step} (${next.key})。`);
    if (args.cliHints) {
      console.log(`  node scripts/migrate.mjs step ${next.step} --vault "${vaultPath}" --dry-run`);
    }
  } else {
    console.log("全部 0→6 步骤均已确认完成！建议运行一次最终全量体检。");
    if (args.cliHints) {
      console.log(`  node scripts/migrate.mjs verify --vault "${vaultPath}"`);
    }
  }

  printStructuredSummary({
    command: "confirm",
    step: stepNum,
    status: "ok",
    exitCode: 0,
    nextAction: stepNum < 6 ? `unlocked_step_${stepNum + 1}_run_dry_run` : "all_confirmed_run_final_verify"
  });
  return 0;
}

function isSafeToUnlinkMigratedFile(absPath, relPath) {
  if (!relPath.endsWith(".md")) return true;
  if (isAreaMemberViewRelPath(relPath)) return true;
  try {
    const head = fs.readFileSync(absPath, "utf8").slice(0, 1200);
    return /^notion_id\s*:/m.test(head);
  } catch {
    return false;
  }
}

function rollbackSingleStepInState(vaultPath, state, stepNum) {
  const rec = state.steps[String(stepNum)];
  if (!rec) return { removedFiles: 0, removedAttachments: 0, removedCacheFiles: 0 };

  let removedFiles = 0;
  let removedAttachments = 0;
  let removedCacheFiles = 0;

  for (const relPath of rec.writtenFiles || []) {
    const abs = path.join(vaultPath, relPath);
    if (fs.existsSync(abs) && isSafeToUnlinkMigratedFile(abs, relPath)) {
      fs.unlinkSync(abs);
      removedFiles += 1;
    }
  }

  const otherStepAttachments = new Set();
  for (const [k, otherRec] of Object.entries(state.steps)) {
    if (Number(k) === stepNum) continue;
    for (const att of otherRec?.writtenAttachments || []) {
      otherStepAttachments.add(att);
    }
  }
  const removedAttachmentNames = new Set();
  for (const attRel of rec.writtenAttachments || []) {
    if (otherStepAttachments.has(attRel)) continue;
    const abs = path.join(vaultPath, attRel);
    if (fs.existsSync(abs)) {
      fs.unlinkSync(abs);
      removedAttachments += 1;
      removedAttachmentNames.add(path.posix.basename(attRel));
    }
  }
  for (const [hash, fname] of Object.entries(state.assetHashes || {})) {
    if (removedAttachmentNames.has(fname)) {
      delete state.assetHashes[hash];
    }
  }

  const dirsSorted = [...(rec.createdDirs || [])].sort((a, b) => b.length - a.length);
  for (const relDir of dirsSorted) {
    const absDir = path.join(vaultPath, relDir);
    if (fs.existsSync(absDir) && fs.statSync(absDir).isDirectory()) {
      const entries = fs.readdirSync(absDir);
      if (entries.length === 0) {
        fs.rmdirSync(absDir);
      }
    }
  }

  const removedPageIds = new Set(rec.completedPageIds || []);
  for (const [nid, entry] of Object.entries(state.notionIdMap || {})) {
    if (entry.step === stepNum) {
      removedPageIds.add(nid);
      delete state.notionIdMap[nid];
    }
  }
  for (const [aid, entry] of Object.entries(state.pendingAssets || {})) {
    if (entry.step === stepNum) {
      delete state.pendingAssets[aid];
    }
  }

  if (stepNum === 0) {
    state.discovery = null;
    state.rootPageId = null;
    state.rootPageTitle = null;
  }

  const cacheDir = cacheDirPath(vaultPath);
  if (fs.existsSync(cacheDir)) {
    for (const pid of removedPageIds) {
      const mdCacheFile = path.join(cacheDir, `md_${String(pid).replace(/-/g, "")}.json`);
      if (fs.existsSync(mdCacheFile)) {
        try {
          fs.unlinkSync(mdCacheFile);
          removedCacheFiles += 1;
        } catch {
          // ignore
        }
      }
    }
    for (const fn of fs.readdirSync(cacheDir)) {
      if (!fn.startsWith("pages_") || !fn.endsWith(".json")) continue;
      const full = path.join(cacheDir, fn);
      try {
        const env = JSON.parse(fs.readFileSync(full, "utf8"));
        if (env?.meta?.step === stepNum) {
          fs.unlinkSync(full);
          removedCacheFiles += 1;
        }
      } catch {
        // ignore
      }
    }
  }
  delete state.steps[String(stepNum)];
  return { removedFiles, removedAttachments, removedCacheFiles };
}

function cmdRollback(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }

  const vaultPath = path.resolve(args.vault);
  const state = readState(vaultPath);
  if (!state) {
    console.error("错误：未找到迁移状态文件，无需回滚。");
    return 1;
  }

  if (args.all) {
    let totalFiles = 0;
    let totalAttachments = 0;
    let totalCacheFiles = 0;
    const rolledSteps = [];
    for (let s = 6; s >= 0; s -= 1) {
      if (!state.steps[String(s)]) continue;
      const r = rollbackSingleStepInState(vaultPath, state, s);
      totalFiles += r.removedFiles;
      totalAttachments += r.removedAttachments;
      totalCacheFiles += r.removedCacheFiles;
      rolledSteps.push(s);
    }
    const cacheDir = cacheDirPath(vaultPath);
    if (fs.existsSync(cacheDir)) {
      for (const fn of fs.readdirSync(cacheDir)) {
        if ((fn.startsWith("md_") || fn.startsWith("pages_") || fn === "discovery_raw.json") && fn.endsWith(".json")) {
          try {
            fs.unlinkSync(path.join(cacheDir, fn));
            totalCacheFiles += 1;
          } catch {
            // ignore
          }
        }
      }
    }
    writeState(vaultPath, state);
    console.log(`=== 一键全量回滚完成（Step 6 → 0）===`);
    console.log(
      `已按倒序撤回步骤：${rolledSteps.length > 0 ? rolledSteps.join(" → ") : "无"}；精准移除迁移笔记 ${totalFiles} 个、附件 ${totalAttachments} 个、临时缓存 ${totalCacheFiles} 个（目标库原有笔记完整保留）。`
    );
    printStructuredSummary({
      command: "rollback",
      status: "ok",
      exitCode: 0,
      counts: {
        steps_rolled_back: rolledSteps.length,
        removed_files: totalFiles,
        removed_attachments: totalAttachments,
        removed_cache_files: totalCacheFiles
      },
      nextAction: "rollback_all_done"
    });
    return 0;
  }

  const stepNum = parseStepNumber(args.step);
  if (stepNum === null) {
    console.error("错误：请通过 --step <0..6> 或 --all 指定要回滚的范围。");
    return 1;
  }

  if (!state.steps[String(stepNum)]) {
    console.error(`错误：未找到第 ${stepNum} 步的落盘记录，无需回滚。`);
    return 1;
  }

  for (let later = stepNum + 1; later <= 6; later += 1) {
    const laterRec = state.steps[String(later)];
    if (laterRec && (laterRec.status === "applied" || laterRec.status === "confirmed" || laterRec.status === "partial")) {
      console.error(`回滚拦截：第 ${later} 步尚未回滚，请按倒序先撤回第 ${later} 步。`);
      printStructuredSummary({
        command: "rollback",
        step: stepNum,
        status: "blocked",
        exitCode: 2,
        nextAction: `rollback_step_${later}_first`
      });
      return 2;
    }
  }

  const { removedFiles, removedAttachments, removedCacheFiles } = rollbackSingleStepInState(vaultPath, state, stepNum);
  writeState(vaultPath, state);

  console.log(`=== Step ${stepNum} 回滚完成 ===`);
  console.log(`已精准撤回：笔记文件 ${removedFiles} 个，本步新增附件 ${removedAttachments} 个，缓存 ${removedCacheFiles} 个，并已回退状态。`);
  printStructuredSummary({
    command: "rollback",
    step: stepNum,
    status: "ok",
    exitCode: 0,
    counts: {
      removed_files: removedFiles,
      removed_attachments: removedAttachments,
      removed_cache_files: removedCacheFiles
    },
    nextAction: "rollback_done_ready_for_retry"
  });
  return 0;
}

function cmdOpenVault(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const vaultPath = path.resolve(args.vault);
  if (!fs.existsSync(vaultPath) || !fs.statSync(vaultPath).isDirectory()) {
    console.error(`错误：目标笔记库目录不存在：${vaultPath}`);
    return 1;
  }
  const normalizedPath = vaultPath.replace(/\\/g, "/");
  const uri = `obsidian://open?path=${encodeURIComponent(normalizedPath)}`;
  const platform = process.platform;
  const launcher = platform === "darwin" ? "open" : platform === "win32" ? "cmd.exe" : "xdg-open";

  console.log(`=== 打开目标 Obsidian 笔记库 ===`);
  console.log(`目标库：${vaultPath}`);
  console.log(`URI：${uri}`);

  if (args.dryRun) {
    console.log(`预演模式：将通过 ${launcher} 打开上述链接（未实际启动应用）。`);
    printStructuredSummary({
      command: "open-vault",
      status: "ok",
      exitCode: 0,
      extra: `platform=${platform} launcher=${launcher}`,
      nextAction: "open_vault_dry_run_ok"
    });
    return 0;
  }

  let res;
  if (platform === "darwin") {
    res = spawnSync("open", [uri], { encoding: "utf8", timeout: 10000 });
  } else if (platform === "win32") {
    const comSpec = process.env.ComSpec || "cmd.exe";
    res = spawnSync(comSpec, ["/d", "/s", "/c", "start", "", uri], { encoding: "utf8", timeout: 10000 });
  } else {
    res = spawnSync("xdg-open", [uri], { encoding: "utf8", timeout: 10000 });
  }

  if (res.error || res.status !== 0) {
    const errMsg = res.error?.message || (res.stderr || "").trim() || `exit=${res.status}`;
    console.error(`未能自动调起 Obsidian（${errMsg}）。请手动打开 Obsidian，选择「打开本地文件夹作为仓库」并选中：${vaultPath}`);
    printStructuredSummary({
      command: "open-vault",
      status: "warn",
      exitCode: 1,
      extra: `platform=${platform}`,
      nextAction: "open_vault_manual_fallback"
    });
    return 1;
  }

  console.log("已向系统发出打开指令，请在 Obsidian 中点击左侧「主页」或「领域」查看搬运成果。");
  printStructuredSummary({
    command: "open-vault",
    status: "ok",
    exitCode: 0,
    extra: `platform=${platform} launcher=${launcher}`,
    nextAction: "vault_opened"
  });
  return 0;
}

function cmdCleanup(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const vaultPath = path.resolve(args.vault);
  const stDir = stateDirPath(vaultPath);
  const tmpDir = dryRunTempCacheDir(vaultPath);

  let removedTemp = false;
  let removedStateDir = false;
  let keptReceipt = false;
  const removedEntries = [];

  if (fs.existsSync(tmpDir)) {
    fs.rmSync(tmpDir, { recursive: true, force: true });
    removedTemp = true;
  }

  if (fs.existsSync(stDir)) {
    if (args.keepReceipt) {
      for (const name of fs.readdirSync(stDir)) {
        if (name === "verify-report.json") {
          keptReceipt = true;
          continue;
        }
        fs.rmSync(path.join(stDir, name), { recursive: true, force: true });
        removedEntries.push(name);
      }
      if (!keptReceipt && fs.readdirSync(stDir).length === 0) {
        fs.rmSync(stDir, { recursive: true, force: true });
        removedStateDir = true;
      }
    } else {
      fs.rmSync(stDir, { recursive: true, force: true });
      removedStateDir = true;
    }
  }

  console.log(`=== 清理搬家临时缓存完成 ===`);
  console.log(`目标库：${vaultPath}`);
  if (removedStateDir) {
    console.log("已完整移除 .flow-migration/ 临时目录与系统临时预演缓存。");
  } else if (keptReceipt) {
    console.log(`已清理搬家缓存与状态文件（${removedEntries.join("、") || "无多余文件"}），仅保留精简体检回执 verify-report.json。`);
  } else {
    console.log("目标库中原本就没有 .flow-migration/ 临时目录，已顺带确认系统临时缓存洁净。");
  }
  console.log("提示：清理后笔记库内全部笔记与图片不受任何影响；如需再次撤回或补图，请在下次搬运时重新执行。");

  printStructuredSummary({
    command: "cleanup",
    status: "ok",
    exitCode: 0,
    counts: {
      removed_state_dir: removedStateDir ? 1 : 0,
      removed_temp_cache: removedTemp ? 1 : 0,
      kept_receipt: keptReceipt ? 1 : 0
    },
    nextAction: "cleanup_done"
  });
  return 0;
}

function maskHomePath(p) {
  if (!p) return "";
  const home = os.homedir();
  const normP = String(p).replace(/\\/g, "/");
  const normHome = String(home).replace(/\\/g, "/");
  if (normHome && normP.startsWith(normHome)) {
    return `~${normP.slice(normHome.length)}`;
  }
  return normP;
}

function formatCountMap(obj) {
  if (!obj || typeof obj !== "object") return "none";
  const entries = Object.entries(obj)
    .filter(([, v]) => Number(v) > 0)
    .sort((a, b) => Number(b[1]) - Number(a[1]) || a[0].localeCompare(b[0]));
  if (entries.length === 0) return "none";
  return entries.map(([k, v]) => `${k}: ${v}`).join(", ");
}

function classifyPendingAssetReason(pa) {
  if (!pa || typeof pa !== "object") return "other";
  const err = String(pa.lastError || "");
  if (/熔断|circuit/i.test(err)) return "circuit_broken";
  if (/s3.*expir|X-Amz|Request has expired/i.test(err)) return "s3_expired";
  if (/html_or_error_page|html/i.test(err)) return "html_or_error_page";
  if (/HTTP\s*403|\b403\b/i.test(err)) return "403";
  if (/HTTP\s*404|\b404\b/i.test(err)) return "404";
  if (/HTTP\s*400|\b400\b/i.test(err)) return "400";
  if (/timeout|ETIMEDOUT|timed out|超时|curl\(28\)/i.test(err)) return "timeout";
  if (/TLS|SSL|curl\(35\)|curl\(60\)/i.test(err)) return "tls_error";
  if (/truncated|zero_bytes|magic/i.test(err)) return "truncated_asset";
  if (pa.circuitTripped === true) return "circuit_broken";
  return "other";
}

function collectDiagnoseData(args) {
  const vaultPath = args.vault ? path.resolve(args.vault) : null;
  const vaultExists = Boolean(vaultPath && fs.existsSync(vaultPath));
  const ntnBin = findNtnBinary();
  let ntnVersion = "未安装";
  if (ntnBin) {
    try {
      const r = spawnNtnSync(ntnBin, ["--version"], { encoding: "utf8", timeout: 5000 });
      if (r.status === 0 && (r.stdout || "").trim()) {
        ntnVersion = (r.stdout || "").trim().split(/\r?\n/)[0];
      }
    } catch {
      ntnVersion = "探测失败";
    }
  }

  const authCtx = loadAuthContext(vaultExists ? vaultPath : process.cwd(), { readOnly: true });
  const localTokenInfo = resolveLocalNtnTokenInMemory(authCtx);
  const proxyDetected = hasProxyEnvHttp();

  const vaultCheck = vaultPath ? checkVaultStructure(vaultPath) : null;
  const state = vaultExists ? readState(vaultPath) : null;
  const telemetry = state?.telemetry && typeof state.telemetry === "object" ? state.telemetry : null;

  const effectiveTransport =
    args.transport === "cli"
      ? "cli"
      : telemetry?.effectiveTransport && telemetry.effectiveTransport !== "unknown"
        ? telemetry.effectiveTransport
        : localTokenInfo.token
          ? "http2"
          : "cli";
  const fallbackReason =
    telemetry?.fallbackReason ||
    (args.transport === "cli" ? "explicit_cli" : !localTokenInfo.token ? "no_local_token" : "none");
  const clientHint =
    (args.client && FEEDBACK_CLIENTS.has(args.client) ? args.client : null) ||
    (telemetry?.clientHint && telemetry.clientHint !== "unknown" ? telemetry.clientHint : null) ||
    detectClientHint(args);

  const verifyReportPath = vaultExists ? path.join(stateDirPath(vaultPath), "verify-report.json") : null;
  let verifyReport = null;
  if (verifyReportPath && fs.existsSync(verifyReportPath)) {
    try {
      verifyReport = JSON.parse(fs.readFileSync(verifyReportPath, "utf8"));
    } catch {
      verifyReport = null;
    }
  }

  // 修复红黄灯计数 Bug：优先读取 redCount / redBlockers.length 与 yellowCount / yellowWarnings.length，向后兼容旧版 errors / warnings
  const redCount = verifyReport
    ? typeof verifyReport.redCount === "number"
      ? verifyReport.redCount
      : Array.isArray(verifyReport.redBlockers)
        ? verifyReport.redBlockers.length
        : Array.isArray(verifyReport.errors)
          ? verifyReport.errors.length
          : 0
    : 0;
  const yellowCount = verifyReport
    ? typeof verifyReport.yellowCount === "number"
      ? verifyReport.yellowCount
      : Array.isArray(verifyReport.yellowWarnings)
        ? verifyReport.yellowWarnings.length
        : Array.isArray(verifyReport.warnings)
          ? verifyReport.warnings.length
          : 0
    : 0;

  // 规则码聚合（兼容无 ruleCounts 的历史 verify-report.json，绝不透传原文中的路径或标题）
  const ruleCounts = verifyReport
    ? verifyReport.ruleCounts ||
      verifyReport.metrics?.ruleCounts ||
      aggregateVerifyRuleCounts(
        verifyReport.redBlockers || verifyReport.errors || [],
        verifyReport.yellowWarnings || verifyReport.warnings || [],
        verifyReport.metrics || null
      )
    : { red: {}, yellow: {} };

  // 发现与映射摘要（严格仅输出标准核心库 key，绝不输出未知自定义库名或根页面标题）
  const disc = state?.discovery || null;
  const matchedStandardCoreKeys = disc?.migratableMap
    ? Object.entries(disc.migratableMap)
        .filter(([k, arr]) => STANDARD_CORE_DB_KEYS.has(k) && Array.isArray(arr) && arr.length > 0)
        .map(([k]) => k)
        .sort()
    : [];
  const discoverySummary = disc
    ? {
        totalScanned: Number(disc.totalScanned) || 0,
        migratableCount: Number(disc.migratableCount) || matchedStandardCoreKeys.length,
        skippedCount: Number(disc.skippedCount ?? (Array.isArray(disc.skipped) ? disc.skipped.length : 0)) || 0,
        unknownCount: Number(disc.unknownCount ?? (Array.isArray(disc.unknown) ? disc.unknown.length : 0)) || 0,
        inlineShellsCount: Number(disc.ignoredInlineShellsCount) || 0,
        matchedStandardCoreKeys,
        columnWarningsCount: Array.isArray(disc.columnWarnings) ? disc.columnWarnings.length : 0,
        duplicateWarningsCount: Array.isArray(disc.duplicateWarnings) ? disc.duplicateWarnings.length : 0,
        fieldOverridesCount: state?.fieldOverrides && typeof state.fieldOverrides === "object"
          ? Object.values(state.fieldOverrides).reduce(
              (acc, v) => acc + (v && typeof v === "object" ? Object.keys(v).length : 1),
              0
            )
          : 0
      }
    : null;

  // 步骤状态与失败错误码聚合
  const stepSummary = [];
  const failedErrorCodeCounts = {};
  let totalFailedItems = 0;
  if (state?.steps) {
    for (let s = 0; s <= 6; s += 1) {
      const rec = state.steps[String(s)];
      if (!rec) continue;
      const done = rec.completedPageIds?.length ?? rec.itemCount ?? 0;
      const skipped = rec.skippedPageIds?.length ?? 0;
      const failed = rec.failedItems?.length ?? 0;
      const planned = rec.totalPlanned ?? rec.plannedCount ?? done + skipped + failed;
      totalFailedItems += failed;
      for (const fi of rec.failedItems || []) {
        const ec = extractStandardErrorCode(fi);
        failedErrorCodeCounts[ec] = (failedErrorCodeCounts[ec] || 0) + 1;
      }
      const scopePart = s === 4 && rec.appliedScope ? `,scope=${rec.appliedScope}` : "";
      stepSummary.push(
        `Step${s}:${rec.status || "unknown"}(plan=${planned},done=${done},skip=${skipped},fail=${failed}${scopePart})`
      );
    }
  }

  // 待补图片与熔断外站域名（私域/非白名单域名统一折算为 [非公开域名] × N）
  const trippedMap = state?.trippedAssetDomains || {};
  const trippedHosts = Object.keys(trippedMap);
  const trippedHostsLowerSet = new Set(trippedHosts.map((h) => h.toLowerCase()));
  const publicTrippedDomains = [];
  let privateTrippedDomainsCount = 0;
  for (const h of trippedHosts) {
    const lower = h.toLowerCase();
    if (PUBLIC_ASSET_DOMAIN_WHITELIST.has(lower)) {
      publicTrippedDomains.push(lower);
    } else {
      privateTrippedDomainsCount += 1;
    }
  }
  publicTrippedDomains.sort();

  const pendingEntries = Object.values(state?.pendingAssets || {});
  const pendingAssetsCount = pendingEntries.length;
  let pendingRetryableCount = 0;
  let pendingPermanentCount = 0;
  const assetFailureReasonCounts = {};
  for (const pa of pendingEntries) {
    const h = String(pa.host || getUrlHostname(pa.urlBase || "") || "").toLowerCase();
    const isPerm = pa.retryable === false || pa.circuitTripped === true || (h && trippedHostsLowerSet.has(h));
    if (isPerm) pendingPermanentCount += 1;
    else pendingRetryableCount += 1;
    const reasonKey = classifyPendingAssetReason(pa);
    assetFailureReasonCounts[reasonKey] = (assetFailureReasonCounts[reasonKey] || 0) + 1;
  }

  return {
    vaultPath,
    vaultExists,
    ntnVersion,
    localTokenInfo,
    proxyDetected,
    effectiveTransport,
    fallbackReason,
    clientHint,
    telemetry,
    vaultCheck,
    state,
    discoverySummary,
    verifyReport,
    redCount,
    yellowCount,
    ruleCounts,
    stepSummary,
    totalFailedItems,
    failedErrorCodeCounts,
    pendingAssetsCount,
    pendingRetryableCount,
    pendingPermanentCount,
    assetFailureReasonCounts,
    trippedDomainsCount: trippedHosts.length,
    publicTrippedDomains,
    privateTrippedDomainsCount
  };
}

function formatDiagnoseFingerprintLines(diag, { bulletPrefix = "", includeVault = true } = {}) {
  const p = bulletPrefix;
  const t = diag.telemetry || {};
  const lines = [];

  const cleanNtnVer = String(diag.ntnVersion || "未安装").replace(/^ntn\s+/i, "");
  lines.push(`${p}工具版本：v${TOOL_VERSION}`);
  lines.push(
    `${p}运行环境：${process.platform}/${process.arch}｜Node v${process.versions.node}｜ntn ${cleanNtnVer}${
      diag.clientHint && diag.clientHint !== "unknown" ? `｜client=${diag.clientHint}` : ""
    }`
  );

  if (includeVault && diag.vaultExists) {
    lines.push(
      `${p}网络通道：transport=${diag.effectiveTransport}｜fallback=${diag.fallbackReason}｜tokenSource=${diag.localTokenInfo.source}｜proxyEnv=${diag.proxyDetected ? "yes" : "no"}｜calls(h2/h1/cli)=${Number(t.http2Calls) || 0}/${Number(t.http1Calls) || 0}/${Number(t.cliCalls) || 0}｜429=${Number(t.rateLimit429Count) || 0}｜5xx=${Number(t.serviceUnavailable5xxCount) || 0}｜耗时=${Number(t.totalDurationSec) || 0}s｜续传=${Number(t.resumeCount) || 0}｜lastAction=${t.lastNextAction || "none"}`
    );

    if (diag.vaultCheck) {
      lines.push(
        `${p}目标库结构：FLO.W Core=${diag.vaultCheck.details.flowCoreVersion || "未知"}｜bases=${diag.vaultCheck.details.basesPresent}/${diag.vaultCheck.details.basesExpected}｜nonEmptyVault=${diag.vaultCheck.details.nonEmptyVault}`
      );
    }

    if (diag.discoverySummary) {
      const d = diag.discoverySummary;
      lines.push(
        `${p}发现与映射：scanned=${d.totalScanned}｜migratable=${d.migratableCount}｜skipped=${d.skippedCount}｜unknown=${d.unknownCount}｜inlineShells=${d.inlineShellsCount}｜colWarn=${d.columnWarningsCount}｜dupWarn=${d.duplicateWarningsCount}｜overrides=${d.fieldOverridesCount}｜coreKeys=[${d.matchedStandardCoreKeys.join(",")}]`
      );
    }

    lines.push(`${p}步骤状态：${diag.stepSummary.length > 0 ? diag.stepSummary.join(" | ") : "无迁移状态记录"}`);
    if (diag.totalFailedItems > 0) {
      lines.push(`${p}失败错误码聚合：${formatCountMap(diag.failedErrorCodeCounts)}`);
    }

    if (diag.verifyReport) {
      const m = diag.verifyReport.metrics || {};
      const fwd = m.forwardRelByType || {};
      const fwdDetail = ["Project", "Task", "Note", "Info"]
        .map((k) => `${k}:${fwd[k]?.hit ?? 0}/${fwd[k]?.total ?? 0}`)
        .join(",");
      lines.push(
        `${p}源-目标对账：source=${m.sourceRecordCount ?? 0}｜target=${m.targetRecordCount ?? 0}｜skipped=${m.explicitSkippedCount ?? 0}｜failed=${m.failedRecordCount ?? 0}｜unaccounted=${m.unaccountedSourceCount ?? 0}｜对象(area=${m.areaCount ?? 0},note=${m.noteTotal ?? 0},info=${m.infoTotal ?? 0},未分类笔记=${m.noteUncategorized ?? 0},有作者信息=${m.infoWithAuthor ?? 0})｜正向关联=${m.forwardRelHit ?? 0}/${m.forwardRelTotal ?? 0}(${fwdDetail})`
      );
      lines.push(
        `${p}最近体检：verdict=${diag.verifyReport.verdict}｜红灯=${diag.redCount}｜黄灯=${diag.yellowCount}｜对象=${m.checkedObjects ?? 0}｜无源领域上级=${m.i19NoSourceAreaCount ?? 0}｜路由漂移=${m.autoRouteDrifts ?? 0}`
      );
      lines.push(
        `${p}三道门禁明细：领域双写违例=${m.i19ViolationsCount ?? 0}｜留存低/复核=${m.retentionLowDocs ?? 0}/${m.retentionReviewDocs ?? 0}｜截断/无权块页=${m.truncatedPagesCount ?? 0}/${m.inaccessibleBlockPagesCount ?? 0}｜脏标签=${m.dirtyTagDocs ?? 0}｜破表=${m.brokenTableDocs ?? 0}｜过度转义=${m.overEscapeDocs ?? 0}｜S3泄露=${m.s3LeakCount ?? 0}｜坏附件=${m.badAssetsCount ?? 0}｜孤儿附件=${m.orphanAttachmentsCount ?? 0}｜红灯规则码={${formatCountMap(diag.ruleCounts?.red)}}｜黄灯规则码={${formatCountMap(diag.ruleCounts?.yellow)}}`
      );
    }

    const ast = t.ast || {};
    const hasAstStats =
      TELEMETRY_AST_KEYS.some((k) => Number(ast[k]) > 0) ||
      Object.values(t.specialBlocks || {}).some((v) => Number(v) > 0);
    if (hasAstStats) {
      lines.push(
        `${p}AST与特殊块：表格=${Number(ast.tablesConverted) || 0}｜清导航=${Number(ast.navBarsRemoved) || 0}｜清按钮=${Number(ast.unknownButtonsDropped) || 0}｜清空壳=${Number(ast.dbShellsRemoved) || 0}｜清模板=${Number(ast.templateCalloutsRemoved) || 0}｜特殊块={${formatCountMap(t.specialBlocks)}}`
      );
    }

    const domainParts = [...diag.publicTrippedDomains];
    if (diag.privateTrippedDomainsCount > 0) {
      domainParts.push(`[非公开域名] × ${diag.privateTrippedDomainsCount}`);
    }
    const domainSummary = domainParts.length > 0 ? domainParts.join(", ") : "none";
    lines.push(
      `${p}附件统计：待补图片=${diag.pendingAssetsCount}(可重试=${diag.pendingRetryableCount}/永久或熔断=${diag.pendingPermanentCount})｜失败原因={${formatCountMap(diag.assetFailureReasonCounts)}}｜已熔断外站域名=${diag.trippedDomainsCount}(${domainSummary})`
    );
  } else if (!diag.vaultExists) {
    lines.push(
      `${p}网络通道：transport=${diag.effectiveTransport}｜fallback=${diag.fallbackReason}｜tokenSource=${diag.localTokenInfo.source}｜proxyEnv=${diag.proxyDetected ? "yes" : "no"}`
    );
  }

  return lines.map((line) => sanitizeFeedbackText(line));
}

function cmdDiagnose(args) {
  const diag = collectDiagnoseData(args);
  const fingerprintLines = formatDiagnoseFingerprintLines(diag, {
    bulletPrefix: "",
    includeVault: diag.vaultExists
  });

  console.log("=== FLO.W 迁移脱敏排障摘要（严格只读，零笔记标题，零凭证）===");
  for (const line of fingerprintLines) {
    console.log(line);
  }

  printStructuredSummary({
    command: "diagnose",
    status: "ok",
    exitCode: 0,
    counts: {
      pending_assets: diag.pendingAssetsCount,
      tripped_domains: diag.trippedDomainsCount,
      verify_errors: diag.redCount,
      verify_warnings: diag.yellowCount
    },
    extra: `version=${TOOL_VERSION} platform=${process.platform} transport=${diag.effectiveTransport} tokenSource=${diag.localTokenInfo.source}`,
    nextAction: "diagnose_ready_to_share"
  });
  return 0;
}

function sanitizeFeedbackText(raw) {
  let s = String(raw ?? "");
  // 1) 屏蔽本机用户目录路径（macOS / Linux / Windows 反斜杠与正斜杠）
  s = s.replace(/\/Users\/[^/\s`"'<>]+/g, "/Users/<user>");
  s = s.replace(/\/home\/[^/\s`"'<>]+/g, "/home/<user>");
  s = s.replace(/[A-Za-z]:\\Users\\[^\\\s`"'<>]+/g, "C:\\Users\\<user>");
  s = s.replace(/[A-Za-z]:\/Users\/[^/\s`"'<>]+/g, "C:/Users/<user>");
  // 2) 屏蔽邮箱地址
  s = s.replace(/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "[已脱敏邮箱]");
  // 3) 屏蔽 Notion S3 临时签名链接、Notion 私有/页面链接与敏感查询参数
  s = s.replace(/https?:\/\/prod-files-secure\.s3\.[^\s`"'<>)\]]+/gi, "[已脱敏附件链接]");
  s = s.replace(/https?:\/\/(?:www\.|app\.)?notion\.(?:so|site)\/[^\s`"'<>)\]]+/gi, "[已脱敏Notion链接]");
  s = s.replace(/https?:\/\/[a-zA-Z0-9-]+\.notion\.site[^\s`"'<>)\]]*/gi, "[已脱敏Notion链接]");
  s = s.replace(
    /([?&](?:X-Amz-Signature|X-Amz-Credential|X-Amz-Security-Token|token|sig|signature|auth|key)=)[^&\s`"'<>)\]]+/gi,
    "$1[已脱敏参数]"
  );
  // 4) 屏蔽 36 位 UUID 与独立 32 位十六进制 ID（不误伤 64 位 SHA-256 摘要）
  s = s.replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "[已脱敏ID]");
  s = s.replace(/(?<![A-Za-z0-9_])[0-9a-f]{32}(?![A-Za-z0-9_])/gi, "[已脱敏ID]");
  // 5) 屏蔽私有与组网内网 IP（RFC1918 + CGNAT/Tailscale 100.64.0.0/10）
  s = s.replace(
    /\b(?:192\.168\.\d{1,3}\.\d{1,3}|10\.\d{1,3}\.\d{1,3}\.\d{1,3}|172\.(?:1[6-9]|2\d|3[01])\.\d{1,3}\.\d{1,3}|100\.(?:6[4-9]|[7-9]\d|1[01]\d|12[0-7])\.\d{1,3}\.\d{1,3})(?::\d+)?\b/g,
    "[已脱敏内网地址]"
  );
  // 6) 屏蔽常见密钥 / Token / Bearer / JWT / 键值对凭证
  s = s.replace(
    /(?<![A-Za-z0-9_])(?:ntn|secret|skh|ghp|gho|ghu|ghs|ghr|github_pat|sk|rk|pk)_[A-Za-z0-9_-]{8,}/g,
    "[已脱敏密钥]"
  );
  s = s.replace(/(Bearer\s+)[A-Za-z0-9._-]{12,}/gi, "$1[已脱敏令牌]");
  s = s.replace(/\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{6,}\b/g, "[已脱敏令牌]");
  s = s.replace(
    /\b((?:license|activation|device|access|refresh|api|auth|client)?[_-]?(?:key|token|secret|password)\s*[:=]\s*)['"]?[A-Za-z0-9._+/=-]{8,}['"]?/gi,
    "$1[已脱敏凭证]"
  );
  return s.trim();
}

function resolveFeedbackStage(args, diag, kind) {
  if (args.stage && Object.prototype.hasOwnProperty.call(FEEDBACK_STAGE_LABELS, args.stage)) {
    return args.stage;
  }
  if (kind === "feature") return "other";
  if (!diag.vaultExists) return "env";
  if (diag.verifyReport) return "verify";
  if (diag.pendingAssetsCount > 0 && diag.totalFailedItems === 0) return "assets";
  if (diag.stepSummary.length > 0) return "run";
  return "doctor";
}

function resolveFeedbackIssueType(args, diag, kind, stage) {
  if (args.issueType && Object.prototype.hasOwnProperty.call(FEEDBACK_ISSUE_TYPE_LABELS, args.issueType)) {
    return args.issueType;
  }
  if (kind === "feature") return "feature";
  if (stage === "env" || stage === "doctor") return "env";
  if (stage === "verify" || (diag.verifyReport && (diag.redCount > 0 || diag.yellowCount > 0) && diag.totalFailedItems === 0)) {
    return "deviation";
  }
  return "error";
}

function resolveFeishuPlatformToolOption(clientHint, platform = process.platform) {
  const isMac = platform === "darwin";
  const isWin = platform === "win32";
  if (clientHint === "workbuddy") {
    if (isMac) return "macOS · WorkBuddy";
    if (isWin) return "Windows · WorkBuddy";
    return "其他组合";
  }
  if (clientHint === "codex" || clientHint === "claudian" || clientHint === "claude-code") {
    if (isMac) return "macOS · Codex / Claudian / Claude Code";
    if (isWin) return "Windows · Codex / Claudian / Claude Code";
    return "其他组合";
  }
  return "其他组合";
}

function buildFeishuFormDraftLines({
  issueTypeLabel,
  stageLabel,
  platformToolLabel,
  cleanTitleNoPrefix,
  cleanSummary,
  fingerprintText
}) {
  return [
    `表单地址（免登录可填）：${FEEDBACK_FEISHU_FORM_URL}`,
    `1. 反馈类型：${issueTypeLabel}`,
    `2. 卡在哪个阶段：${stageLabel}`,
    `3. 系统与 AI 工具：${platformToolLabel}`,
    `4. 简短标题：${cleanTitleNoPrefix}`,
    `5. 现象简述与共性特征：${cleanSummary}`,
    "6. 脱敏诊断摘要：",
    fingerprintText,
    "7. 截图或附件：选填（如有截图请先遮盖笔记标题、账号与链接）",
    "8. 联系邮箱（选填）：留空即匿名"
  ];
}

function normalizeFeedbackTitle(rawTitle) {
  const cleaned = sanitizeFeedbackText(rawTitle).replace(/\s+/g, " ").trim();
  if (!cleaned) return "";
  const stripped = cleaned.replace(/^\[迁移\]\s*/, "").trim();
  return `${FEEDBACK_TITLE_PREFIX} ${stripped || cleaned}`;
}

function buildFeedbackPrefillUrl(title, body, label) {
  const baseUrl = `${FEEDBACK_GITHUB_URL}/issues/new`;
  const makeUrl = (bodyText) => {
    const params = new URLSearchParams({
      title,
      body: bodyText,
      labels: label
    });
    return `${baseUrl}?${params.toString()}`;
  };

  const fullUrl = makeUrl(body);
  if (fullUrl.length <= FEEDBACK_MAX_PREFILL_URL_LENGTH) {
    return { url: fullUrl, truncated: false };
  }

  const notice = "\n\n（正文较长，链接中已精简尾部，可直接粘贴上方完整草稿）";
  let low = 0;
  let high = body.length;
  let best = makeUrl(notice.trim());
  while (low <= high) {
    const mid = Math.floor((low + high) / 2);
    const candidate = makeUrl(body.slice(0, mid).trimEnd() + notice);
    if (candidate.length <= FEEDBACK_MAX_PREFILL_URL_LENGTH) {
      best = candidate;
      low = mid + 1;
    } else {
      high = mid - 1;
    }
  }
  return { url: best, truncated: true };
}

function resolveGhBinary() {
  const override = (process.env.GH_BIN || "").trim();
  return override || "gh";
}

function checkGhAuthReady() {
  if (process.env.FLOW_DISABLE_GH_CHECK === "1") return false;
  const ghBin = resolveGhBinary();
  try {
    const res = spawnSync(ghBin, ["auth", "status"], {
      encoding: "utf8",
      timeout: 3000
    });
    return !res.error && res.status === 0;
  } catch {
    return false;
  }
}

function submitFeedbackViaGh({ title, body, label }) {
  const ghBin = resolveGhBinary();
  const baseArgs = [
    "issue",
    "create",
    "-R",
    FEEDBACK_GITHUB_REPO,
    "--title",
    title,
    "--body",
    body
  ];
  try {
    let res = spawnSync(ghBin, [...baseArgs, "--label", label], {
      encoding: "utf8",
      timeout: 15000
    });
    if ((res.error || res.status !== 0) && /label/i.test(`${res.stderr || ""}\n${res.stdout || ""}`)) {
      res = spawnSync(ghBin, baseArgs, {
        encoding: "utf8",
        timeout: 15000
      });
    }
    if (!res.error && res.status === 0) {
      const lines = String(res.stdout || "")
        .trim()
        .split(/\r?\n/)
        .map((l) => l.trim())
        .filter(Boolean);
      const urlLine = [...lines].reverse().find((l) => /^https?:\/\//i.test(l)) || lines[lines.length - 1] || "";
      return { ok: true, url: urlLine };
    }
    const errMsg = sanitizeFeedbackText(res.stderr || res.stdout || res.error?.message || "gh issue create 失败");
    return { ok: false, error: errMsg.slice(0, 300) };
  } catch (err) {
    return { ok: false, error: sanitizeFeedbackText(err?.message || String(err)).slice(0, 300) };
  }
}

function cmdFeedback(args) {
  const rawTitle = String(args.title ?? "").trim();
  const channel = FEEDBACK_CHANNELS.has(args.channel) ? args.channel : "auto";
  if (!rawTitle) {
    console.error("错误：请通过 --title \"<简短标题>\" 填写反馈标题。");
    printStructuredSummary({
      command: "feedback",
      status: "error",
      exitCode: 1,
      extraFields: {
        FEEDBACK_CHANNEL: channel,
        ISSUE_NEW_URL: "none",
        FEISHU_FORM_URL: FEEDBACK_FEISHU_FORM_URL,
        GH_READY: "false",
        SUBMITTED_URL: "none"
      },
      nextAction: "feedback_missing_title"
    });
    return 1;
  }

  const kind = FEEDBACK_KIND_META[args.kind] ? args.kind : "bug";
  const kindMeta = FEEDBACK_KIND_META[kind];
  const finalTitle = sanitizeFeedbackText(normalizeFeedbackTitle(rawTitle));
  const cleanTitleNoPrefix = finalTitle.replace(/^\[迁移\]\s*/, "").trim() || finalTitle;
  const cleanSummary = sanitizeFeedbackText(args.summary || "") || "（未补充额外现象描述）";

  const diag = collectDiagnoseData(args);
  const stageKey = resolveFeedbackStage(args, diag, kind);
  const issueTypeKey = resolveFeedbackIssueType(args, diag, kind, stageKey);
  const stageLabel = FEEDBACK_STAGE_LABELS[stageKey];
  const issueTypeLabel = FEEDBACK_ISSUE_TYPE_LABELS[issueTypeKey];
  const platformToolLabel = resolveFeishuPlatformToolOption(diag.clientHint);

  const fingerprintBulletLines = formatDiagnoseFingerprintLines(diag, {
    bulletPrefix: "- ",
    includeVault: diag.vaultExists
  });
  const fingerprintPlainText = formatDiagnoseFingerprintLines(diag, {
    bulletPrefix: "",
    includeVault: diag.vaultExists
  }).join("\n");

  const feishuDraftLines = buildFeishuFormDraftLines({
    issueTypeLabel,
    stageLabel,
    platformToolLabel,
    cleanTitleNoPrefix,
    cleanSummary,
    fingerprintText: fingerprintPlainText
  });

  // 仅走免登录飞书表单通道：不探测也不调用 gh
  if (channel === "feishu") {
    console.log("=== FLO.W 迁移工具免登录飞书表单脱敏反馈草稿 ===");
    console.log(`免登录表单地址：${FEEDBACK_FEISHU_FORM_URL}`);
    console.log("\n--- FEISHU_FORM_DRAFT_BEGIN ---");
    for (const line of feishuDraftLines) {
      console.log(line);
    }
    console.log("--- FEISHU_FORM_DRAFT_END ---");
    printStructuredSummary({
      command: "feedback",
      status: "ok",
      exitCode: 0,
      extra: `version=${TOOL_VERSION} channel=feishu kind=${kind} stage=${stageKey} issueType=${issueTypeKey} vaultIncluded=${diag.vaultExists}`,
      extraFields: {
        FEEDBACK_CHANNEL: "feishu",
        ISSUE_NEW_URL: "none",
        FEISHU_FORM_URL: FEEDBACK_FEISHU_FORM_URL,
        GH_READY: "false",
        SUBMITTED_URL: "none"
      },
      nextAction: "feedback_feishu_form_ready"
    });
    return 0;
  }

  const envLines = [
    `- 反馈类型：${kindMeta.zh}（\`${kindMeta.label}\`）｜${issueTypeLabel}`,
    `- 阶段与工具：${stageLabel}｜${platformToolLabel}`,
    ...fingerprintBulletLines
  ];

  const rawBody = [
    "### 问题描述 / 建议内容",
    cleanSummary,
    "",
    "### 脱敏环境与诊断摘要",
    ...envLines,
    "",
    "---",
    `_由 flow-notion-to-obsidian v${TOOL_VERSION} 生成_`
  ].join("\n");

  const finalBody = sanitizeFeedbackText(rawBody);
  const { url: prefillUrl, truncated: urlTruncated } = buildFeedbackPrefillUrl(finalTitle, finalBody, kindMeta.label);
  const ghReady = checkGhAuthReady();

  console.log("=== FLO.W 迁移工具 GitHub Issue 脱敏反馈草稿 ===");
  console.log(`目标仓库：${FEEDBACK_GITHUB_URL}`);
  console.log(`标题：${finalTitle}`);
  console.log(`标签：${kindMeta.label}`);
  console.log(`本机 gh CLI 状态：${ghReady ? "已登录就绪" : "未安装或未登录"}`);
  console.log("\n--- FEEDBACK_DRAFT_BEGIN ---");
  console.log(finalBody);
  console.log("--- FEEDBACK_DRAFT_END ---");
  console.log(`\n一键预填链接：${prefillUrl}`);
  if (urlTruncated) {
    console.log("提示：正文较长，预填链接已精简尾部，打开页面后可直接粘贴上方完整草稿。");
  }

  if (channel === "auto") {
    console.log("\n=== 备选通道：免登录飞书表单（无 GitHub 账号或不便访问时可直接复制粘贴）===");
    console.log("\n--- FEISHU_FORM_DRAFT_BEGIN ---");
    for (const line of feishuDraftLines) {
      console.log(line);
    }
    console.log("--- FEISHU_FORM_DRAFT_END ---");
  }

  // 安全硬门禁：只传 --submit 未传 --confirmed 时坚决拒绝外发
  if (args.submit && !args.confirmed) {
    console.error("\n已拦截提交：调用 --submit 必须先向用户展示上方脱敏草稿并获得明确同意，再同时传入 --submit --confirmed。");
    printStructuredSummary({
      command: "feedback",
      status: "blocked",
      exitCode: 2,
      extra: `version=${TOOL_VERSION} repo=${FEEDBACK_GITHUB_REPO} channel=${channel} kind=${kind} vaultIncluded=${diag.vaultExists}`,
      extraFields: {
        FEEDBACK_CHANNEL: channel,
        ISSUE_NEW_URL: prefillUrl,
        FEISHU_FORM_URL: FEEDBACK_FEISHU_FORM_URL,
        GH_READY: String(ghReady),
        SUBMITTED_URL: "none"
      },
      nextAction: "feedback_confirm_before_submit"
    });
    return 2;
  }

  if (args.submit && args.confirmed) {
    if (!ghReady) {
      console.log("\n本机未安装或未登录 gh CLI，未执行自动提交；请直接打开上方一键预填链接或使用免登录飞书表单提交。");
      printStructuredSummary({
        command: "feedback",
        status: "ok",
        exitCode: 0,
        extra: `version=${TOOL_VERSION} repo=${FEEDBACK_GITHUB_REPO} channel=${channel} kind=${kind} vaultIncluded=${diag.vaultExists}`,
        extraFields: {
          FEEDBACK_CHANNEL: channel,
          ISSUE_NEW_URL: prefillUrl,
          FEISHU_FORM_URL: FEEDBACK_FEISHU_FORM_URL,
          GH_READY: "false",
          SUBMITTED_URL: "none"
        },
        nextAction: "feedback_open_prefill_url"
      });
      return 0;
    }

    const sub = submitFeedbackViaGh({ title: finalTitle, body: finalBody, label: kindMeta.label });
    if (sub.ok && sub.url) {
      console.log(`\n已通过本机 gh CLI 提交 GitHub Issue：${sub.url}`);
      printStructuredSummary({
        command: "feedback",
        status: "ok",
        exitCode: 0,
        extra: `version=${TOOL_VERSION} repo=${FEEDBACK_GITHUB_REPO} channel=${channel} kind=${kind} vaultIncluded=${diag.vaultExists}`,
        extraFields: {
          FEEDBACK_CHANNEL: channel,
          ISSUE_NEW_URL: prefillUrl,
          FEISHU_FORM_URL: FEEDBACK_FEISHU_FORM_URL,
          GH_READY: "true",
          SUBMITTED_URL: sub.url
        },
        nextAction: "feedback_submitted_via_gh"
      });
      return 0;
    }

    console.error(`\ngh 自动提交未成功（${sub.error || "未知原因"}），请改用上方一键预填链接或免登录飞书表单提交。`);
    printStructuredSummary({
      command: "feedback",
      status: "warn",
      exitCode: 0,
      extra: `version=${TOOL_VERSION} repo=${FEEDBACK_GITHUB_REPO} channel=${channel} kind=${kind} vaultIncluded=${diag.vaultExists}`,
      extraFields: {
        FEEDBACK_CHANNEL: channel,
        ISSUE_NEW_URL: prefillUrl,
        FEISHU_FORM_URL: FEEDBACK_FEISHU_FORM_URL,
        GH_READY: "true",
        SUBMITTED_URL: "none"
      },
      nextAction: "feedback_gh_failed_use_prefill_url"
    });
    return 0;
  }

  printStructuredSummary({
    command: "feedback",
    status: "ok",
    exitCode: 0,
    extra: `version=${TOOL_VERSION} repo=${FEEDBACK_GITHUB_REPO} channel=${channel} kind=${kind} vaultIncluded=${diag.vaultExists}`,
    extraFields: {
      FEEDBACK_CHANNEL: channel,
      ISSUE_NEW_URL: prefillUrl,
      FEISHU_FORM_URL: FEEDBACK_FEISHU_FORM_URL,
      GH_READY: String(ghReady),
      SUBMITTED_URL: "none"
    },
    nextAction: "feedback_preview_ready_confirm_or_open_url"
  });
  return 0;
}

function walkVaultMarkdownFiles(vaultPath) {
  const results = [];
  const roots = ["领域", "项目", "任务", "笔记", "信息", "Inbox"];
  const walk = (absDir) => {
    if (!fs.existsSync(absDir)) return;
    for (const ent of fs.readdirSync(absDir, { withFileTypes: true })) {
      if (ent.name.startsWith(".")) continue;
      const full = path.join(absDir, ent.name);
      if (ent.isDirectory()) walk(full);
      else if (ent.isFile() && ent.name.endsWith(".md")) {
        const rel = path.relative(vaultPath, full).split(path.sep).join("/");
        if (!BUILTIN_VAULT_FILES.has(rel)) {
          results.push({ relPath: rel, absPath: full });
        }
      }
    }
  };
  for (const r of roots) walk(path.join(vaultPath, r));
  return results.sort((a, b) => a.relPath.localeCompare(b.relPath));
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

function runVerifyInternal(vaultPath) {
  return runVerifyV3(vaultPath, {
    checkVaultStructure,
    walkVaultMarkdownFiles,
    parseSimpleFrontmatter,
    parseYmd,
    isValidPeriodicAlignment,
    readState,
    stateDirPath,
    writeDetailLog,
    forbiddenLegacyFields: FORBIDDEN_LEGACY_FIELDS,
    infoForbiddenRelationFields: INFO_FORBIDDEN_RELATION_FIELDS
  });
}

function printVerifyOutput(res, { quietHeader = false, vaultPath = "", logFile = "none" } = {}) {
  const m = res.metrics;
  if (!quietHeader) {
    console.log("=== FLO.W Obsidian 1.0.40 迁移铁壁全量校验（verify v3）===");
    console.log(`目标库：${vaultPath}`);
  }
  console.log(`23 个 .base 基线：${m.basesPresent}/${m.basesExpected} 完整`);
  console.log(`已校验迁移对象：${m.checkedObjects} 个（含一级领域工作区 ${m.areaCount} 个）`);
  const i19Pct = m.i19Eligible > 0 ? `${Math.round((m.i19Compliant / m.i19Eligible) * 100)}%（${m.i19Compliant}/${m.i19Eligible}）` : "100%（0/0）";
  console.log(`关联领域直接双写覆盖率：${i19Pct}`);
  console.log(
    `正文洁净率：全库 ${m.cleanAllPct}%（${m.cleanAllDocs}/${m.totalNonMemberDocs}）｜非空正文 ${m.cleanNonEmptyPct}%（${m.cleanNonEmptyDocs}/${m.nonEmptyBodyDocs}）`
  );
  console.log(`自动路由动态干跑（门禁 C）：已验 ${m.autoRouteChecked} 篇，漂移 ${m.autoRouteDrifts} 篇`);
  if (m.noteTotal > 0) {
    console.log(`笔记分类归桶：${m.noteTotal - m.noteUncategorized}/${m.noteTotal} 已归类（根目录未分类 ${m.noteUncategorized} 篇）`);
  }
  if (m.infoTotal > 0) {
    const authorPct = Math.round((m.infoWithAuthor / m.infoTotal) * 100);
    console.log(`信息港口作者覆盖率：${authorPct}%（${m.infoWithAuthor}/${m.infoTotal}）`);
  }

  if (res.warnings.length > 0) {
    printCappedList("黄灯提醒", res.warnings, logFile);
  }
  if (res.errors.length > 0) {
    printCappedList("红灯阻断项", res.errors, logFile);
    console.log("结论：铁壁校验未通过（FAIL），已阻断收工与自动开库。");
  } else if (res.warnings.length > 0) {
    console.log("结论：核心校验通过但存在黄灯提醒（PASS_WITH_WARNINGS，不可宣称 100% 完美通过）。");
  } else {
    console.log("结论：铁壁三态校验绿灯通过（PASS_CLEAN），红灯 0、黄灯 0！");
  }
}

function cmdVerify(args) {
  if (!args.vault) {
    console.error("错误：请通过 --vault <目标库路径> 指定 Obsidian 知识库路径。");
    return 1;
  }
  const vaultPath = path.resolve(args.vault);
  const res = runVerifyInternal(vaultPath);
  printVerifyOutput(res, { quietHeader: Boolean(args.quietHeader), vaultPath, logFile: res.logFile });

  const exitCode = res.exitCode;
  const verifyNextAction =
    res.verdict === "PASS_CLEAN"
      ? "verify_all_passed"
      : res.verdict === "PASS_WITH_WARNINGS"
        ? res.metrics.pendingPlaceholderCount > 0
          ? "verify_ok_with_pending_assets"
          : "verify_ok_with_warnings"
        : "verify_failed_inspect_log";

  try {
    const existingState = readState(vaultPath);
    if (existingState) {
      mergeTelemetryIntoState(existingState, {
        command: "verify",
        nextAction: verifyNextAction,
        exitCode,
        clientHint: detectClientHint(args)
      });
      writeState(vaultPath, existingState);
    }
  } catch {
    // ignore telemetry write error
  }

  if (!args.quietHeader) {
    printVerifyVerdictBlockV3(res);
    printStructuredSummary({
      command: "verify",
      status: res.verdict === "PASS_CLEAN" ? "ok" : res.verdict === "PASS_WITH_WARNINGS" ? "warn" : "error",
      exitCode,
      counts: {
        objects: res.metrics.checkedObjects,
        bases: res.metrics.basesPresent,
        i19_ok: res.metrics.i19Compliant,
        i19_total: res.metrics.i19Eligible,
        note_uncat: res.metrics.noteUncategorized,
        info_author: res.metrics.infoWithAuthor,
        info_total: res.metrics.infoTotal,
        pending_assets: res.metrics.pendingPlaceholderCount,
        dirty_tags: res.metrics.dirtyTagDocs,
        broken_tables: res.metrics.brokenTableDocs,
        auto_route_drifts: res.metrics.autoRouteDrifts,
        errors: res.errors.length,
        warnings: res.warnings.length
      },
      logFile: res.logFile,
      nextAction: verifyNextAction
    });
  }
  return exitCode;
}

// ============================================================================
// 主入口
// ============================================================================

async function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`参数错误：${err.message}`);
    process.exit(1);
  }

  if (args.version) {
    console.log(`flow-notion-to-obsidian v${TOOL_VERSION}`);
    process.exit(0);
  }

  if (args.help || !args.command || args.command === "help") {
    printHelp();
    process.exit(0);
  }

  try {
    let code = 0;
    switch (args.command) {
      case "doctor":
        code = await cmdDoctor(args);
        break;
      case "status":
        code = cmdStatus(args);
        break;
      case "discover":
        code = await cmdDiscover(args);
        break;
      case "run-all":
        code = await cmdRunAll(args);
        break;
      case "step":
      case "run":
        code = await cmdRunStep(args);
        break;
      case "retry-assets":
        code = await cmdRetryAssets(args);
        break;
      case "confirm":
        code = cmdConfirm(args);
        break;
      case "rollback":
        code = cmdRollback(args);
        break;
      case "verify":
        code = cmdVerify(args);
        break;
      case "open-vault":
        code = cmdOpenVault(args);
        break;
      case "cleanup":
        code = cmdCleanup(args);
        break;
      case "diagnose":
        code = cmdDiagnose(args);
        break;
      case "feedback":
        code = cmdFeedback(args);
        break;
      default:
        console.error(`未知命令：${args.command}（运行 --help 查看所有可用命令）`);
        code = 1;
    }
    process.exit(code);
  } catch (err) {
    console.error(`执行失败：${err?.message || err}`);
    process.exit(1);
  }
}

main();
