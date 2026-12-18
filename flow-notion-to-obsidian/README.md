# flow-notion-to-obsidian（v0.0.5）

> **使用前必读**：受限于不同 AI 模型的推理能力，开搬前请先核对盘点清单再确认执行；任何情况下都**严禁修改 `.obsidian/plugins/flow-core/` 插件本体代码**。优先推荐 **Opus 5.5**、**Astra 6.3**（国内/开源模型建议选用 **DeepSeek-V4.1-Flash** 或 **DeepSeek-V4-Pro**）；如需升级技能，在 WorkBuddy 左侧「专家·技能·连接器」→ 顶部「技能」→ 右上角「已安装」点「更新」即可。

面向 FLO.W Notion 用户的 **FLO.W Notion → FLO.W Obsidian（1.0.40 及以上）** 纯只读迁移工具与 AI 技能包：基于官方 Notion CLI（`ntn`）与只读 HTTP/2 长连接（API `2026-12-01`），零第三方运行时依赖，Node.js 18+ 在 Mac / Windows / Linux 直接运行。

## 安装与更新（首选 WorkBuddy / SkillHub）

- **WorkBuddy 用户（推荐）**：打开左侧「专家·技能·连接器」→ 顶部「技能」→ 下方子页签「SkillHub」，搜索 `FLO.W Notion 迁移助手`（`flow-notion-to-obsidian`）一键安装；后续查看与升级新版本时，在左侧「专家·技能·连接器」→ 顶部「技能」→ 右上角「已安装」中点击「更新」即可。
- **其他支持 Skill 的 AI 客户端**：将本技能目录完整放入客户端对应的技能目录即可加载使用。

---

## 3 分钟搬前准备清单

开始之前，只需准备好以下 4 件事：

1. **一份全新解压的空白 FLO.W Obsidian 备用库**
   - 前往 `https://21obsidian.com/download`（已登录也可进 `https://21obsidian.com/settings/download`）下载最新版 **FLO.W Obsidian 完整库 `.zip` 压缩包（1.0.40 及以上）**；
   - 解压后放到顺手的位置，建议改名为 `FLO.W Notion 迁移备用库`；
   - 下载解压并单独命名后，直接把解压出的文件夹发给 AI 即可，**迁移前先不用在 Obsidian 里打开**（如果之前已经打开过这个备用库，只需先手动关闭这一个窗口再开始迁移，日常在用的其他库窗口无需关闭）。
2. **找到原 Notion 的「核心数据 / 数据核心」根页面链接**
   - 打开放有 FLO.W 模板的 Notion 工作区，在左侧边栏找到包含全部核心数据库的「核心数据」（或「数据核心」）页面，优先点击页面旁的 `··· → 拷贝链接`（避免在分享弹窗里误点公开发布）；也可以进入该页面后点击右上角「分享 → 拷贝链接」（不要只拷贝单独一张子表格的链接）。
3. **本机已装好 Node.js 18+ 与官方 `ntn` 工具**
   - 迁移脚本运行需 **Node.js 18+**（如选择下方 npm 备选安装 `ntn`，需 **Node.js 22+**）；
   - 安装官方 `ntn` 工具：
     - **macOS / Linux（官方推荐）**：`curl -fsSL https://ntn.dev | bash`
     - **Windows（官方推荐）**：`winget install --exact --id Notion.ntn`
     - **npm 备选（需 Node.js 22+）**：`npm install --global ntn`
   - 运行 `ntn login`（Notion 免费版与付费版套餐均支持），在浏览器里选对工作区并勾选 FLO.W 页面授权。
4. **选好任务迁移范围**
   - 默认推荐**只搬未完成任务**（快且清爽，通常 5–15 分钟）；以后随时可以再来一键补搬近 3 个月或全部历史任务，已搬内容不会重复。

---

## 多 AI 客户端快速启动指南

将本技能文件夹安装或放入你的 AI 客户端技能目录后，直接发一句话即可启动（AI 会先逐条向你确认 6 项搬前边界，再自动完成体检、盘点与迁移，无需手敲参数）：

| 客户端 | 推荐启动方式 |
|---|---|
| **WorkBuddy** | 对话框直接发：`用 flow-notion-to-obsidian 技能，帮我把 FLO.W Notion 迁移到 FLO.W Obsidian` |
| **Claude Code** | 在会话中直接发：`用 flow-notion-to-obsidian 把我的 FLO.W Notion 搬到 Obsidian` |
| **Cursor** | 在 Agent 对话中引用本技能或发：`按 flow-notion-to-obsidian 技能帮我迁移 FLO.W Notion` |
| **Trae / Windsurf / 其他支持 Skill 的客户端** | 加载本目录的 `SKILL.md` 后直接说：`帮我用 flow-notion-to-obsidian 迁移 FLO.W Notion` |
| **命令行直接运行** | 使用下方 `node scripts/migrate.mjs ...` 命令直接执行 |

---

## 命令行直接调用参考

```bash
# 查看工具版本与完整中文帮助
node scripts/migrate.mjs --version
node scripts/migrate.mjs --help

# 只读体检（Node / ntn / 代理与身份一致性 / 1.0.40 库与非空库检测，绝不写入目标库）
node scripts/migrate.mjs doctor --vault "/path/to/FLO.W-Vault"

# Step 0：锁定 Notion「核心数据」页只读盘点子树（确认清单）
node scripts/migrate.mjs discover --vault "/path/to/FLO.W-Vault" --root-page "https://www.notion.so/your-core-data-page-id" --dry-run

# 默认推荐：一键单进程全跑（自动完成 Step 0–6 + 三态终检 verify，支持断点续跑与扩大任务范围补搬）
node scripts/migrate.mjs run-all --vault "/path/to/FLO.W-Vault" --root-page "https://www.notion.so/your-core-data-page-id" --scope active

# 查看实时搬运进度 / 跨平台打开目标库 / 清理搬家缓存 / 导出脱敏排障摘要 / 生成双通道脱敏反馈草稿
node scripts/migrate.mjs status --vault "/path/to/FLO.W-Vault"
node scripts/migrate.mjs open-vault --vault "/path/to/FLO.W-Vault"
node scripts/migrate.mjs cleanup --vault "/path/to/FLO.W-Vault"
node scripts/migrate.mjs diagnose --vault "/path/to/FLO.W-Vault"
node scripts/migrate.mjs feedback --vault "/path/to/FLO.W-Vault" --title "简短标题" --summary "现象描述" --kind bug --channel auto --stage verify --client workbuddy

# 可选分步模式（一步一确认 / 试搬 5 篇 / 精准单步或一键全撤回）
node scripts/migrate.mjs discover --vault "/path/to/FLO.W-Vault" --root-page "https://www.notion.so/your-core-data-page-id" --apply
node scripts/migrate.mjs confirm --vault "/path/to/FLO.W-Vault" --step 0
node scripts/migrate.mjs step 5 --vault "/path/to/FLO.W-Vault" --dry-run
node scripts/migrate.mjs step 5 --vault "/path/to/FLO.W-Vault" --apply --limit 5
node scripts/migrate.mjs step 5 --vault "/path/to/FLO.W-Vault" --apply
node scripts/migrate.mjs retry-assets --vault "/path/to/FLO.W-Vault" --step 5
node scripts/migrate.mjs confirm --vault "/path/to/FLO.W-Vault" --step 5
node scripts/migrate.mjs verify --vault "/path/to/FLO.W-Vault"
node scripts/migrate.mjs rollback --vault "/path/to/FLO.W-Vault" --step 5
node scripts/migrate.mjs rollback --vault "/path/to/FLO.W-Vault" --all
```

---

## 核心亮点与安全保障

- **交互体系完整定型（`SKILL.md` + `references/preflight-cards-and-setup.md` + `manifest.json`）**：
  - 搬前 6 张逐条二选一确认卡（支持没看懂换生活化场景重讲、不跳步）；非空库二次确认卡与 4 步新建空白备用库教程；Mac / Windows 环境安装指引与全部 11 类 `NEXT_ACTION` 快速处理方案。
- **3 秒实测探活优先高速 HTTP/2 ＋ 全平台兼容（`scripts/lib/http-client.mjs`、`scripts/lib/asset-pipeline.mjs`、`scripts/migrate.mjs`）**：
  - 凭证按 `NOTION_API_TOKEN` → macOS Keychain（`notion-cli`）→ `auth.json`（兼容 Windows `%APPDATA%\notion` / `%LOCALAPPDATA%\notion` 与 `~/.config/notion`）→ `token` 顺序读取；
  - 默认 `auto` 模式下无论是否存在代理环境变量，均先发一次 3 秒硬超时只读探活（`GET /v1/users/me`）：直连或 TUN 透明代理通畅时核对身份一致后全速启用 4 并发 HTTP/2 长连接，仅在直连受限或超时时自动无感降级为兼容模式（`cli`），并严格区分「网络/代理超时」与「账号身份不一致」；
  - Windows 全链路适配：`ntn.exe` / `ntn.cmd` 安全调用、保留设备名与路径长度保护、`curl --ssl-no-revoke` 与 `fetch` 回退、`renameSync` 退避重试、跨平台 `open-vault`。
- **非空库保护与体面收尾**：
  - 识别 `.zip` 路径、单层子目录探测、单表视图链接与 403/404 无权访问；
  - 仅在检测到已有非内置用户旧笔记时要求二次确认（`--allow-non-empty`），空白备用库首次打开生成的默认 `flow-core/data.json` 不误拦；Step 1 同名领域自动避让 `-Notion`，落盘与回滚均严禁覆写或删除用户原有非迁移笔记；
  - 支持 `cleanup`、`rollback --all`、`diagnose`（零标题零凭证脱敏摘要）、`--version` 与 `.flow-migration/README.txt`。
- **大库提速、并发安全与第一眼观感提纯（`scripts/lib/ast-renderer.mjs`、`scripts/lib/verify-v3.mjs`）**：
  - 4 并发页面执行池页级标题隔离零串台；限流降档后连续 20 次成功自动恢复速率；支持中断复用 24 小时列表缓存与 Step 4 任务范围扩大后自动解锁增量补搬；支持项目直连一级领域（兼容早期基础版模板）；
  - 落盘自动通过 `fs.utimesSync` 恢复原 Notion 编辑时间，时间线视图天然有序；彻底清除同步块与引用块 `>` 内的 Notion 同步导航栏、各上下文 `/32hex?pvs=` 相对死链与空折叠壳（100% 保护含手写内容的引用块）；失败外站图片与不支持块输出阅读模式可见温和提示（零 S3 签名泄露）；
  - `verify` 三态终检准确区分「源项目本身未选领域（黄灯提醒、允许自动开库）」与「有领域却漏双写（红灯阻断）」，全后缀覆盖 `.md`/文档双链、普通 Markdown 链接、尖括号与 URL 编码附件引用，精准消除多余附件误报，进度实时上报 `running`。

## 问题与建议反馈（GitHub Issue ＋ 免登录飞书表单双通道）

迁移过程中遇到异常、搬完结果不符合预期或有改进建议，提供两条脱敏反馈通道（邮箱仅用于订单售后）：

- **通道 1：GitHub Issue（有 GitHub 账号/环境推荐）**：`https://github.com/eryidebiji/flow-core-issues`（标题自动带 `[迁移]` 前缀）
- **通道 2：免登录飞书表单（无 GitHub 账号或不便访问 GitHub 时）**：`https://h9ttbgjzk5.feishu.cn/share/base/shrcn8nGhIy6nWVRHPxQq8dheuf`（免登录可填，匿名提交）
- **AI 4 项归纳清单**：无论走哪条通道，在生成并展示反馈草稿前，AI 助手会先归纳 ① 卡在哪一步与已尝试动作、② 预期结果与实际表现、③ 共性结构或网络特征（特殊块、改名列、限流或代理降级）、④ 隐私红线自检（剔除笔记标题、正文摘录、真实库名、Notion 链接、Token 与本机用户名），确认后再提交。
- **通过命令行生成脱敏草稿与填写模板**（`--vault` 可选，未开始搬家或卡在环境安装阶段也可直接使用；默认仅生成预览草稿，不会自动外发）：

```bash
# 默认 auto：同时生成 GitHub 一键预填链接与免登录飞书表单 8 题可直接复制粘贴的填写模板
node scripts/migrate.mjs feedback --title "安装 ntn 时超时" --summary "简短描述现象与已尝试动作" --kind bug --stage env --client workbuddy

# 已建库时附带高信号脱敏诊断指纹（无 GitHub 账号可加 --channel feishu 聚焦免登录飞书表单）
node scripts/migrate.mjs feedback --vault "/path/to/FLO.W-Vault" --title "搬完后有红黄灯" --summary "现象与共性特征" --stage verify --client workbuddy --channel feishu

# 如本机已登录 gh CLI 且走 GitHub 通道，预览确认无误后可显式加 --submit --confirmed 直发
node scripts/migrate.mjs feedback --vault "/path/to/FLO.W-Vault" --title "搬运时遇到异常" --summary "具体现象与共性特征" --kind bug --submit --confirmed
```
