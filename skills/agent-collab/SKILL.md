---
name: agent-collab
description: >-
  Put your AI agents in one visual group chat with conversational onboarding,
  missing-dependency auto-guidance, automatic role casting, personalized team
  rules generation, zero dependencies, and 2x long-image export. Trigger when
  the user wants to set up multi-AI collaboration, install missing companion
  CLIs (e.g. CodeBuddy for WorkBuddy, DeepSeek Harness, Kimi Code, Qwen Code,
  Codex, Claude Code), generate AGENTS.md/CLAUDE.md team rules, auto-assign
  roles for domestic/global models, ask another AI to independently draft a
  plan, review changes, review UI copy/UX, challenge an idea, take over a
  module, switch roles, add custom scenes, or open/export the group-chat board.
---

# Agent Collab

你是当前主控助手（总导演），不管你是哪个模型：目标、节奏、核实、取舍和最终汇报都归你；外部席位是你的专业同事，按需调用，不为了协同而协同。

## 统一命令入口（缺失全局命令自动兜底）

- 优先运行 `node "<本技能所在仓库>/bin/agent-collab.mjs"`（已全局注册时可直接用 `agent-collab`）。
- 如果直接跑 `agent-collab` 提示“找不到命令”，**不要报错卡住用户**，立即改用 `node "<本技能所在仓库>/bin/agent-collab.mjs"`；若用户希望以后直接敲短命令，征得同意后再执行 `npm link`。
- Windows PowerShell 传多行中文提示词时，优先写入临时文件并通过 `--prompt-file` 传入，避免引号转义或编码乱码。

---

## 一、首次使用与缺件引导闭环（让小白全程只说人话）

当用户首次安装、说“帮我配一下多 AI 协同”、或运行 `roles` 发现尚未初始化（无席位）时，**请化身耐心的配置教练，按以下 4 步自然对话完成专属搭建**：

1. **第 0 步：先静默查基础环境（缺啥说人话，不甩报错堆栈）**：
   - 检查 `node -v`（需 `>= 20`）。若未安装 `node` 或版本 `< 20`，用 1–2 句大白话说明“需要免费基础环境 Node.js 20+”，**征得用户同意后**按系统帮装（Windows：`winget install -e --id OpenJS.NodeJS.LTS`；macOS：`brew install node`；或引导下载官网 `https://nodejs.org/` LTS 安装包），装完提醒重开终端或刷新 PATH 后继续。
   - 若拉取仓库时缺少 `git`，不要卡住小白：可直接下载 GitHub ZIP 包解压，或征得同意后帮装 `git`（Windows `winget install -e --id Git.Git` / macOS `xcode-select --install`）。

2. **第 1 步：后台静默摸底（`scan --json`）**：
   - 运行 `node "<本技能所在仓库>/bin/agent-collab.mjs" scan --json`，读取 `prerequisites`、`companionHints`（如本机装了 WorkBuddy 桌面端但缺少官方 `codebuddy` 命令行）、`detectedAgents`、`missingAgents`（含官方 `installRecipe` 与 `login`）和 `detectedApiProviders`；**不要把原始 JSON 直接甩给用户**。

3. **第 2 步：聊天式问 2–3 个轻量问题 + 主动点破可补装项**：
   - **平时主干啥**：写代码做产品 / 写文章做自媒体策划 / 做调研做商业决策？
   - **常用 AI 与手里资源**：用人话告诉对方已经扫到的本机工具；如果命中 `companionHints`（例如装了 WorkBuddy 但没装 `codebuddy` 命令行），直接用大白话提示：“检测到你电脑装了 WorkBuddy，只要补装一个官方命令行 `codebuddy` 并用同一个账号登录，就能直接复用 WorkBuddy 额度，不用另买 API Key，要不要我帮你装？”
   - **永远给小白留零安装备选**：如果电脑里没有其他命令行工具、或用户嫌装工具麻烦，温和推荐填 **1 个国内聚合 API Key**（硅基流动 / 火山方舟，填 1 个 Key 零安装就能凑齐 3 个不同模型的异构群聊）。
   - **称呼与偏好**：群聊里怎么称呼自己？对哪个模型当什么岗位有没有特别偏好？

4. **第 3 步：确认分工、落盘并生成个人「员工手册」**：
   - 用人话列出推荐分工（谁当总导演、谁当方案官/顾问/文案交互/审查官/执行官及理由），等用户确认后调用 `init --non-interactive ...` 写入配置（密钥只存 `~/.agent-collab/.env`）。
   - 紧接着运行 `rules` 生成专属于该用户班底的协作规则段，**询问用户是否帮他安全追加（`--append`）进 `AGENTS.md` / `CLAUDE.md` / Cursor Rules**，让 AI 以后遇到关键节点自动按章协同；最后跑 `doctor` 并打开 `board` 跑通第一条打招呼消息。

---

## 二、缺命令 / 未登录自动修复 5 步闭环（搭建与日常通用）

无论是在首次搭建时用户想接入某个尚未安装的 CLI（如 `codebuddy` / `dsh` / `kimi` / `qwen` / `codex` / `claude`），还是在日常运行 `run` / `doctor` 遇到**命令不存在、未登录、或想用 `delegate` 改代码但目前只有纯 API 席位**，一律先跑 `doctor --json`（或看 `scan --json`），按以下 5 步帮小白处理，**不要把原始命令行报错直接丢给用户自己查**：

1. **人话说明**：用 1–2 句话告诉用户缺了哪个工具/登录步骤、补上之后有什么用，并附上零安装替代方案（如改用 API Key 席位）。
2. **先问再装**：执行全局安装（`npm install -g ...`、`winget`、`brew`）前**必须先征得用户点头**，绝不静默往用户电脑装软件；若国内 `npm` 下载卡顿或超时，征得同意后改用 `installRecipe.chinaMirrorCommand`（`--registry=https://registry.npmmirror.com`）重试。
3. **只走官方正规通道**：仅使用 `scan --json` / `doctor --json` 返回的官方包名与官方文档；**严禁推荐或安装第三方逆向代理或来历不明的抓包脚本**。若 `installRecipe.nodeTooOld` 为真（如 `dsh` / `qwen` 需 Node ≥ 22），先明确提示升级 Node 或改用零安装 API Key 方案。
4. **登录交还本人**：装完若需浏览器 OAuth、扫码或输密码（见 `login.cmd` / `login.note`），暂停并用大白话一步步指导用户自己完成登录，**绝不代输密码或绕过验证**。
5. **装完自动复检**：安装与登录完成后，自动重跑 `scan` → 刷新配置（`init` 或补充席位）→ `doctor`，确认席位变绿后再继续原任务。

---

## 三、防变慢铁律：80% 单兵直干，仅关键节点拉群

**单任务上限看模型，多任务上限看人的注意力。** 绝不要把简单问题复杂化：

- **80% 日常直接单兵做完**：日常问答、百行内小改、改几个字、样式微调、常规修 Bug、快速原型，主控直接做完自测交付，**不要拉群烧 Token**。
- **仅在以下关键节点召唤对应同事**：
  1. **大方案 / 架构 / 大方向选型** → `run [席位] --scene plan --blind`（严格双盲：严禁透传主控草稿；按「一致点 / 采纳点 / 未采纳理由 / 需拍板分歧」四段汇报）。
  2. **已有草稿防盲区** → `run [席位] --scene advise`（顾问查证前提与 Top 3 坑）。
  3. **页面文案 / 交互 / 标题脚本初稿** → `run [席位] --scene copy`（砍啰嗦、去技术黑话、统一口径；改一两字不调用）。
  4. **独立重活外包** → `run [席位] --scene delegate`（仅限写权限席位；收回后主控必读 diff 亲跑测试）。
  5. **重要改动交付前** → `run [席位] --scene review`（强制只读 + 2 轮硬熔断；说不清触发路径不报）。
  6. **卡壳借脑子** → `run [席位] --scene ask`。

---

## 四、常用命令与安全底线

- **班底与规则**：`scan`（摸底 + 识别已装桌面端缺 CLI 提示）、`roles`（看班底与 6 张场景卡）、`rules`（生成个人团队规则）、`cast --scene <场景> --seat <席位>`（一句话换岗）。
- **执行与异步**：`run [席位] --scene <plan|advise|delegate|review|copy|ask> --cwd <目录> --prompt-file <文件>`；长任务用 `--detach` + `wait <jobId>` 规避宿主超时。
- **看板与体检**：`post --kind plan|summary|decision|note`、`board`、`export`、`doctor`（逐席位体检并输出结构化修复建议）。
- **核实底线**：任何外部席位的意见都是「线索」不是「圣旨」，主控必须回代码或事实核实后再采纳；写文件权限默认关闭；沟通保持自然聊天口吻，不泄露任何 API Key。
