# FLO.W Notion 迁移助手（flow-notion-to-obsidian）

适用于 **WorkBuddy**、**Codex**、**Claude Code**、**Claudian** 与 **Cursor** 的 [FLO.W Obsidian](https://21obsidian.com) 官方 Notion 迁移助手 Skill（当前为 `v0.0.5`）。基于官方 Notion CLI（`ntn`）与只读 HTTP/2 接口，支持 Notion 免费版与付费版全套餐，全程只读读取原数据，绝不修改或删除原 Notion 里的任何内容。

> [!WARNING]
> **使用前必读（模型建议、插件底线与目标库提醒）**
>
> - **回答与执行质量受模型影响**：不同 AI 模型的理解与执行能力存在差异，开搬前请核对盘点清单再确认；推荐优先使用 **Opus 5.5**、**Astra 6.3**，国内或开源模型建议选择 **DeepSeek-V4.1-Flash** 或 **DeepSeek-V4-Pro**
> - **绝对底线（严禁修改插件本体）**：任何情况下都不要让 AI 或手动修改 `.obsidian/plugins/flow-core/` 下的插件本体文件；自行改动插件本体无法获得官方售后支持，出现问题只能重置回原版
> - **目标库提醒**：请先解压一份全新的空白 FLO.W Obsidian（1.0.40 及以上）作为迁移目标库，不要直接往正在使用的日常库里迁移

---

## 一、怎么安装

### 方式 A：WorkBuddy 技能市场一键安装（推荐，国内直连、支持一键更新）

1. 打开 **WorkBuddy**，进入左侧「专家·技能·连接器」→ 顶部「技能」→ 下方子页签「SkillHub」
2. 搜索 **`FLO.W Notion 迁移助手`**（或 `flow-notion-to-obsidian`），点击安装即可生效
3. 后续升级新版本时，在左侧「专家·技能·连接器」→ 顶部「技能」→ 右上角「已安装」中点击「更新」即可一键升级
4. 也可以先在 [SkillHub 公开页](https://www.skillhub.cn/skills/user_331505be/flow-notion-to-obsidian) 查看版本说明与安全扫描报告

### 方式 B：一句话让 AI 从 GitHub 安装（适合 Codex / Claude Code / Claudian / Cursor）

在对应 AI 工具里新开对话，直接发送下面这句话：

```text
请从 https://github.com/eryidebiji/flow-notion-to-obsidian-skill 获取最新内容，把仓库里的 flow-notion-to-obsidian 文件夹完整安装到你当前工具对应的 skills 目录下，安装完成后告诉我安装路径和版本号。
```

### 方式 C：下载压缩包或通过 Git 手动安装

1. 前往 **[Releases 页面](https://github.com/eryidebiji/flow-notion-to-obsidian-skill/releases/latest)**，下载最新版的 **`flow-notion-to-obsidian.zip`**
2. 解压后，将里面的 `flow-notion-to-obsidian` 文件夹放入对应 AI 工具的技能目录
   - **WorkBuddy**：`~/.workbuddy/skills/flow-notion-to-obsidian`（Windows：`%USERPROFILE%\.workbuddy\skills\flow-notion-to-obsidian`）
   - **Claude Code**：`~/.claude/skills/flow-notion-to-obsidian`
   - **Codex / 通用**：`~/.agents/skills/flow-notion-to-obsidian`
3. 也可以通过 Git 克隆仓库后，将仓库内的 `flow-notion-to-obsidian` 文件夹复制到对应 `skills/` 目录：

```bash
git clone https://github.com/eryidebiji/flow-notion-to-obsidian-skill.git
```

---

## 二、开始前准备

1. **安装本地运行环境与官方 `ntn` 工具**
   - 迁移脚本需要 **Node.js 18+**（如选择下方 npm 备选方式安装 `ntn`，需要 **Node.js 22+**）
   - 按当前系统安装 Notion 官方 CLI `ntn`：
     - **macOS / Linux（官方推荐）**：`curl -fsSL https://ntn.dev | bash`
     - **Windows（官方推荐）**：`winget install --exact --id Notion.ntn`
     - **npm 备选（需 Node.js 22+）**：`npm install --global ntn`
   - 安装完成后在终端或 PowerShell 运行 `ntn login`，在浏览器里选对放有 FLO.W 模板的工作区并勾选页面权限（Notion 免费版与付费版全套餐均支持）
2. **准备全新空白目标库**
   - 前往 [FLO.W Obsidian 下载页](https://21obsidian.com/download) 下载最新版 **FLO.W Obsidian 完整库（1.0.40 及以上）** `.zip` 压缩包，解压成一个独立文件夹（迁移前无需提前在 Obsidian 里打开）
3. **拷贝「核心数据」根页面链接**
   - 在 Notion 里打开 FLO.W 模板的「核心数据」（或「数据核心」）页面，点击侧栏页面旁或右上角的 `···`，选择 **「拷贝链接」**（不要只拷贝单张子表格的链接）

---

## 三、怎么使用与安全边界

安装技能并准备好上述条件后，新开一个对话直接发送：

```text
帮我把 Notion FLO.W 迁移到 Obsidian
```

助手会先通过确认卡片与你逐项核对边界与任务范围，随后只读盘点待搬清单，等你回复确认后再一键完成迁移、历史修改时间恢复与完整性核查。

- **只读与安全承诺**：全程只读原 Notion，绝不修改或删除原工作区里的任何记录；严禁改动 `.obsidian/plugins/flow-core/` 插件本体，也绝不强制退出你的 Obsidian 软件；支持断点续跑、非空库二次保护与一键撤回
- **覆盖的核心对象**：一级领域、二级领域（自动转为专题项目）、我的项目、我的任务（默认先迁未完成任务，日后随时可增量补搬历史任务）、我的笔记（含速录、里程碑、选题）、信息港口（含摘录、书单分类、来源/作者），并自动下载上传图片与附件到 `工具/附件/`、完整重建双链关系
- **不迁移的项目**：生活记录类库（打卡、习惯、观影、物品、订阅等）、公式报表库、番茄计时库、用户自定义数据库与页面评论；上述内容全部原封不动留在原 Notion 中

---

## 四、问题反馈（GitHub Issue ＋ 免登录飞书表单）

迁移过程中遇到异常、搬完结果不符合预期或有改进建议，可以直接让助手运行内置脱敏反馈命令生成预填草稿与填写模板（提交前助手会按「卡在哪一步与已试动作 / 预期与实际 / 共性结构或网络特征 / 隐私自检」4 项清单归纳，预览确认后再提交）：

- **GitHub Issue（有 GitHub 账号推荐）**：[eryidebiji/flow-core-issues](https://github.com/eryidebiji/flow-core-issues/issues)（标题自动带 `[迁移]` 前缀）
- **免登录飞书表单（无 GitHub 账号或不便访问时）**：[在线反馈表单](https://h9ttbgjzk5.feishu.cn/share/base/shrcn8nGhIy6nWVRHPxQq8dheuf)（免登录可填，可匿名提交）
