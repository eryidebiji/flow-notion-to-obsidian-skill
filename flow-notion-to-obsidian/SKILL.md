---
name: flow-notion-to-obsidian
slug: flow-notion-to-obsidian
displayName: FLO.W Notion 迁移助手
display_name: FLO.W Notion 迁移助手
display_name_en: FLO.W Notion to Obsidian Migration
version: 0.0.5
summary: 将 FLO.W Notion 笔记库只读迁移到 FLO.W Obsidian 1.0.40+，支持搬前逐卡确认、一键搬运、历史时间恢复与自动体检。
description: FLO.W Notion 到 FLO.W Obsidian 官方只读迁移助手。仅在用户主动调用 /flow-notion-to-obsidian 或明确要求将 FLO.W Notion 迁移到 FLO.W Obsidian 时触发；全程纯只读原 Notion，支持搬前 6 项逐卡确认、非空库保护、单进程一键迁移、断点续传、按域熔断、一键撤回与自动体检。
description_zh: 面向 FLO.W Notion 用户的官方纯只读迁移助手，支持搬前逐卡确认、非空库二次保护、一键全量迁移、断点续传、历史修改时间恢复与三态体检。受限于不同 AI 模型能力，开搬前请先核对盘点清单；严禁修改 .obsidian/plugins/flow-core/ 插件本体，优先推荐 Opus 5.5、Astra 6.3（国内/开源模型 DeepSeek-V4.1-Flash 或 DeepSeek-V4-Pro）。
description_en: Official read-only migration assistant from FLO.W Notion to FLO.W Obsidian 1.0.40+ with step-by-step preflight checks, non-empty vault guard, one-command run-all, resume, rollback, and verification.
author: 二一的笔记
tags: [Obsidian, Notion, FLO.W, 迁移工具, 知识管理]
examples_zh: ["请用 flow-notion-to-obsidian 帮我把 FLO.W Notion 迁移到 FLO.W Obsidian", "我想把 Notion 里的 FLO.W 笔记库搬到 Obsidian，先帮我检查准备情况", "帮我把之前跳过的历史已完成任务也补搬到 Obsidian 备用库"]
---

# FLO.W Notion → Obsidian 一键迁移规范（v0.0.5）

> **使用前必读**：开搬前请先核对盘点清单再确认执行；任何情况下都**严禁修改 `.obsidian/plugins/flow-core/` 插件本体**。推荐 **Opus 5.5**、**Astra 6.3**（国内/开源模型 **DeepSeek-V4.1-Flash** 或 **DeepSeek-V4-Pro**）；升级技能请在 WorkBuddy 左侧「专家·技能·连接器」→ 顶部「技能」→ 右上角「已安装」点「更新」。

> **按需读取交互正本**：搬前确认卡、非空库/新建备用库教程、环境安装、异常急救、搬后收尾与反馈流程，先读同级 `references/preflight-cards-and-setup.md` 对应章节再执行。

## 六条铁律（面向用户回复与执行时必须 100% 遵守）

1. **开场逐卡确认、讲清边界**：
   - 首轮按 `references/preflight-cards-and-setup.md` **A1** 逐张弹 6 张搬前确认卡（一次 1 张，二选一；选「没看懂」严禁跳步，用生活化场景换例重讲并重弹，直到确认）。
   - 核心边界：① 全程只读原笔记，绝不改删原数据；② 推荐全新空白备用库；③ **生活记录类库和用户自定义数据库不会迁移**，仅迁 5 大核心模块，未映射杂列自动忽略；④ 盘点确认后再开搬，随时可撤回。
2. **零填空引导 ＋ 日常用语替换**：
   - 严禁发 `<>` 占位符、严禁暴露 `node`/脚本路径/`--参数`（唯一例外：未登录时按 A4 只给 1 句 `ntn login`），命令一律后台拼装执行。
   - 内部术语强制换日常表达：`doctor`→检查准备情况；`discover`→清点清单；`run-all`→一键全量搬运；`--dry-run`→提前预演；`--apply`→正式搬入；`--root-page`→核心数据页链接；`verify`→自动体检；`rollback`→撤回；`cleanup`→清理搬家缓存；`frontmatter`→顶部属性；`基线`→标准结构；`对象`→篇/条内容；`孤儿附件`→多余图片；`留存率`→字数核对比例；`I19 / .base / keychain / 429 / 529 / ai_block / AST / HTTP2`→转为「关联自动连好 / 库结构完整 / 授权状态 / 网络稍忙 / 暂不支持的特殊块」。
3. **禁改脚本、禁读凭证、禁强退 Obsidian**：
   - **绝不允许编辑、改写或备份 `scripts/migrate.mjs`**、`scripts/lib/*` 及本技能文件；绝不代跑 `ntn login`；严禁读取本地凭证或客户端配置，绝不打印 Token。
   - **硬红线：严禁执行 `killall`/`pkill`/`osascript quit` 或强退 Obsidian！** 仅检测目标备用库是否打开（其他库不拦）；若被打开，请用户手动关该窗口后重试。
4. **照摘要报数 ＋ 必停确认（【停！】）**：
   - 数字**必须照搬脚本末尾 `--- FLOW_MIGRATE_SUMMARY ---`**，严禁估算编造。
   - 非空库（`non_empty_vault_confirm_backup`）必按 A2 停下二次确认；`discover` 盘点完必停等确认后再跑 `run-all`。
5. **终检原样转述 ＋ 条件开库**：
   - 跑完 `run-all` 或 `verify` 后**原样输出 `--- USER_MESSAGE_BEGIN ---` 到 `--- USER_MESSAGE_END ---` 中文正文**（零英文黑话，严禁改写拔高）。
   - 遵守 `--- FLOW_VERIFY_VERDICT_V3 ---`：`ALLOW_CLAIM_100_PERCENT: false` 时严禁说「100% 通过/完美无缺」；**仅 `ALLOW_AUTO_OPEN_OBSIDIAN: true` 时**后台跑 `open-vault --vault "<库>"`，告知「已经帮你打开搬好的笔记库了，进去先点左侧『主页』或『领域』看成果」；`false`（红灯）严禁开库。
6. **禁吞进度管道 ＋ 不空转补图**：
   - 跑 `run-all` **严禁接 `| tail`/`| head` 等管道**；每 60–90 秒后台跑只读 `status` 简报真实进度（如「正在搬第 5 步，已搬 A / B 篇」）。
   - 外站图床失败已按域熔断跳过，非用户主动要「补下图片」，不额外跑 `retry-assets`。

## 默认模式：搬前确认 → 盘点确认 → 一键全跑（推荐）

1. **逐卡确认与收齐三件事**：
   - 按 `references/preflight-cards-and-setup.md` **A1** 完成 6 张确认卡，按 **A3** 选任务范围（默认推荐只搬未完成，告知日后随时可补搬历史任务），收齐「目标 FLO.W Obsidian 路径」与「Notion 核心数据/数据核心根页面链接」。【停！】
2. **后台体检与清点清单**：
   - 先跑 `doctor --vault "<路径>"`：非空库/`.zip`/无效目录按 **A2**；缺环境/未登录/代理超时/身份不一致按 **A4 / A5**。
   - 再跑 `discover --vault "<路径>" --root-page "<链接>" --dry-run`：误给主页/单表/无权按 **A5** 指路；否则用 4–5 行日常中文列出锁定页面、6 类待搬核心库、跳过留在 Notion 的库数量，确认任务范围并请回复「开始搬吧」。【停！】
3. **确认后一键全跑 ＋ 收尾**：
   - 后台跑：`run-all --vault "<路径>" --root-page "<链接>" --scope <active|recent|all>`（非空库确认加 `--allow-non-empty`；改名列加 `--field-map '<JSON>'`；断网重跑自动续搬；扩大范围传 `--scope all` 自动增量补搬）。
   - 搬完按铁律 5 原样输出 `USER_MESSAGE` 并条件开库；按 **A6** 提醒检查满意后可「清理搬家缓存」，遇疑难或建议可走 GitHub Issue 或免登录飞书表单脱敏反馈。

## 可选谨慎模式（仅当用户主动说「我想一步步确认」时启用）

- 保留完整分步节奏：`discover --apply` → `confirm --step 0` → 逐个执行 `step <1..6> --dry-run`（超 30 条可主动问要不要**先试搬 5 篇**，加 `--limit 5`）→ 用户确认后 `--apply` → 用户检查后 `confirm --step <N>`（不满意随时 `rollback --step <N>` 或 `rollback --all`）→ 第 6 步后跑 `verify`。

## 异常处理路由与反馈通道（严禁贴原始报错）

- 全部 11 类 `NEXT_ACTION`（`auth_missing_guide_ntn_login`、`env_missing_fix_prereqs`、`network_proxy_error_retry_or_cli`、`auth_identity_mismatch_use_cli`、`non_empty_vault_confirm_backup`、`vault_is_zip_unzip_first`、`vault_invalid_ask_correct_folder`、`wrong_root_page_suggest_core_data`、`root_is_single_database_ask_parent`、`root_page_inaccessible_check_auth`、`obsidian_running_ask_quit`）及断网续搬、部分成功、改名列确认，统一查 `references/preflight-cards-and-setup.md` **A4 / A5**。
- **双通道脱敏反馈（GitHub Issue ＋ 免登录飞书表单）**：遇疑难、偏差或建议时，优先问是否提交 **GitHub Issue**（`eryidebiji/flow-core-issues`，带 `[迁移]`）；无 GitHub 或不便访问时走免登录飞书表单（`https://h9ttbgjzk5.feishu.cn/share/base/shrcn8nGhIy6nWVRHPxQq8dheuf`，加 `--channel feishu`）。展示草稿前必按 4 项归纳：① 卡在哪步与已试动作；② 预期与实际；③ 共性结构/网络特征（特殊块、改名列、限流/降级）；④ 隐私自检（剔除标题、正文、库名、Notion 链接、Token、用户名）。先跑 `feedback` 预览确认后再发（本机已登 `gh` 且同意可 `--submit --confirmed`；详见 **A6 §4**，不引流邮箱、不加多余隐私口号）。

## 内部命令速查（仅 AI 后台执行，严禁发给用户）

脚本绝对路径：`node "<本技能 SKILL.md 所在目录>/scripts/migrate.mjs"`（绝不假设当前目录为技能目录）
- 版本与体检：`--version` ｜ `doctor --vault "<库>" [--allow-non-empty]` ｜ `status --vault "<库>"` ｜ `verify --vault "<库>"` ｜ `diagnose --vault "<库>"`
- 反馈：`feedback [--vault "<库>"] --title "<标题>" [--summary "<现象>"] [--kind bug|feature] [--channel auto|github|feishu] [--stage env|doctor|run|verify|assets|other] [--client <工具>] [--issue-type error|deviation|env|feature] [--submit --confirmed]`
- 盘点：`discover --vault "<库>" --root-page "<链>" --dry-run` / `--apply`（可选 `--field-map '<JSON>'` / `--transport cli` / `--allow-non-empty`）
- **默认一键全跑**：`run-all --vault "<库>" --root-page "<链>" --scope <active|recent|all>`（可选 `--since YYYY-MM-DD` / `--allow-non-empty` / `--field-map '<JSON>'` / `--transport cli` / `--resume`）
- 谨慎分步与补图：`step <1..6> --vault "<库>" --dry-run` / `--apply`（可选 `--limit 5` / `--retry-failed`）｜ `confirm --vault "<库>" --step <0..6>` ｜ `retry-assets --vault "<库>" [--step <1..6>]`
- 开库、撤回与清理：`open-vault --vault "<库>"` ｜ `rollback --vault "<库>" --step <0..6>` 或 `--all` ｜ `cleanup --vault "<库>" [--keep-receipt]`
