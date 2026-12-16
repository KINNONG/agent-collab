# Agent Collab · 多 AI 群聊协同室

> **One group chat for all your AI agents** — 零第三方依赖 · 对话式引导搭建 · 智能分岗点将 · ACP + 国产 API 双轨通吃 · 对称气泡群聊板与 2× 高清长图导出。

无需换掉你平时顺手的 AI 工具（**Antigravity、DeepSeek Harness、WorkBuddy / CodeBuddy、Qoder、Trae、Cursor、Claude Code、Codex、OpenCode**），装上这一个极轻可执行 Skill 包，就能让你手里的多个 AI 像微信群一样同屏协作、双盲比稿、互相找茬，最后由你一锤定音。

![Agent Collab 群聊预览](docs/preview-board.png)

> 👶 **纯新手 / 学员请直接看**：👉 [《Agent Collab 零基础使用手册》](docs/QUICKSTART.md)（3 分钟跑通 + 常用口令 + 报错自查）
> 🧠 **想吃透多 AI 分工心法**：👉 [《AI 团队管理学：为什么这么分工》](docs/METHODOLOGY.md)（80% 单兵防变慢铁律 + 6 大场景 + 员工手册自动生成）

---

## 核心亮点

- **零外部 npm 依赖**：纯 Node.js ≥ 20 原生运行，无需 `npm install`，国内网络秒装秒跑。
- **对话式引导 + 缺件自动补装闭环（小白零门槛）**：安装 Skill 后，AI 会静默体检本机环境与已装桌面软件；若缺 Node.js、或检测到装了 WorkBuddy 却缺 `codebuddy` 命令行，会用大白话征得同意后按官方命令（含国内 npm 镜像兜底）帮你补装并引导登录，全程不用自己手查报错。
- **小白不用懂怎么分岗**：内置 [`registry/profiles.json`](registry/profiles.json) 模型能力画像库，自动给 DeepSeek / Kimi / Qwen / GLM / MiniMax / CodeBuddy / Codex / Claude / Gemini / Grok 分配合适岗位；哪怕只填 **1 个国内聚合 API Key**（如硅基流动 / 火山方舟 / OpenRouter），也能 1 分钟凑齐 **3 个跨厂商异构模型**进群开会。
- **ACP + 纯 API + 原生 CLI 三轨驱动**：
  - **ACP（Agent Client Protocol）**：一套标准 stdio JSON-RPC 2.0 协议通吃 DeepSeek Harness、腾讯 CodeBuddy、Qwen Code、Kimi Code、MiniMax Code、OpenCode、Gemini CLI、Grok Build、Hermes；
  - **OpenAI-compatible API**：零门槛直连 DeepSeek、Kimi、通义千问、智谱 GLM、硅基流动、火山方舟、OpenRouter、Ollama；
  - **原生 CLI**：原生适配 Codex CLI、Claude Code CLI。
- **对称气泡群聊板 + 2× 长图导出**：自带三列对称头像轨气泡 UI（Antigravity 可直接嵌进原生右侧栏，其他所有工具自动弹出本地浏览器），支持用本机 Chrome / Windows Edge 一键导出 2× Retina 高清长图 PNG。
- **本地安全与脱敏防线**：
  - 群聊板仅监听 `127.0.0.1`，采用**按端口严格隔离的 `sessionStorage` + `X-Board-Token` 请求头鉴权**（零 Cookie 防跨端口泄露）+ `Host`/`Origin` 白名单 + `CSP`；
  - 所有房间日志、后台任务状态与导出长图自动打码 API Key；
  - **只读隔离边界透明**：`openai-compat`（无文件权限）、`codex`（`-s read-only`）、`claude`（`--permission-mode plan`）提供强制只读隔离；第三方 ACP 工具依赖协议层 `session/request_permission` 协商，本工具默认拒绝所有写入请求。

---

## 3 分钟快速开始

### 方式 1：对话式智能引导搭建（最推荐小白 / 学员）

1. 把下面这句话直接发给你常用的 AI（Antigravity / DeepSeek Harness / WorkBuddy / CodeBuddy / Qoder / Trae / Cursor / Claude Code / Codex 均可；即使还没装 Node.js 或缺少配套命令行，AI 也会自动发现并征得你同意后一步步帮你装好）：

```text
帮我安装这个 skill：https://github.com/KINNONG/agent-collab
装完之后按里面的对话式引导，先检查我电脑环境和已装 AI（缺啥问我同意后帮我补装），再了解我平时主要干什么，帮我自动分配好角色并打开群聊板。
```

2. 回答 AI 教练的 2–3 个轻量问题，确认班底方案即可立刻开群协作。

### 方式 2：手动克隆 + 命令行体验

```bash
git clone https://github.com/KINNONG/agent-collab.git
cd agent-collab

# 1. 1 秒扫描本机已装的 Agent 工具与 API Key
node bin/agent-collab.mjs scan

# 2. 交互式智能建群与自动分岗（支持 1 个聚合 Key 秒凑 3 个异构国产模型）
node bin/agent-collab.mjs init

# 3. 一键体检（检查 Node、各席位连通性、Chrome/Edge 导出环境）
node bin/agent-collab.mjs doctor

# 4. 打开对称气泡群聊看板
node bin/agent-collab.mjs board
```

### Antigravity 原生侧栏用户

将本仓库克隆或软链接到 `~/.gemini/config/plugins/agent-collab`，在 Antigravity 启用插件并重载窗口后，点击右上角 `+` → **「Agent Collab 群聊板」**即可在原生侧栏同屏观看（检测到当前对话开启 `/swarm` 时自动显示 `/swarm` 融合标签）。

---

## 6 大高频协作场景（可自由增改）

全部内置于 [`registry/scenes/`](registry/scenes/)，也支持在 `~/.agent-collab/scenes/` 下放置自己的 `.md` 场景卡覆盖或扩充：

| 场景卡 | 怎么对主控说 | 核心机制 |
| :--- | :--- | :--- |
| **01 各出一份方案**（`plan`） | 「让 DeepSeek 也独立出一份方案」 | **严格双盲**：严禁透传主控草稿，拿两条完全独立的思考路径 |
| **02 帮我看方案**（`advise`） | 「让 Kimi 帮我看看这份方案有没有漏洞」 | **顾问核实**：强制对照真实文件/事实戳破盲区，防 AI 幻觉 |
| **03 派活**（`delegate`） | 「把这个模块交给 Codex / CodeBuddy 来写」 | **写权限隔离**：仅写权限 CLI/ACP 席位可承接，主控验收 |
| **04 审改动**（`review`） | 「让 DeepSeek / Codex 审一下刚才的改动」 | **2 轮硬熔断**：高/中/低分级，内置跨并发状态计数，防无限返工 |
| **05 随便问**（`ask`） | 「问问另一个模型怎么看」 | **轻量破局**：卡壳时三句话点透方向 |
| **06 审文案与交互**（`copy`） | 「让 Kimi 过一遍这个页面的按钮文案和交互」 | **去黑话砍啰嗦**：从真实小白视角把关文案、空状态与脚本 |

---

## 支持的宿主工具与兼容矩阵

| 宿主工具 | 安装方式 | 群聊看板形态 |
| :--- | :--- | :--- |
| **Antigravity** | 放入 `~/.gemini/config/plugins/agent-collab` | **原生右侧边栏**（自动融合 `/swarm`） |
| **Claude Code / Qoder** | 兼容 `.claude-plugin/plugin.json` 或安装 `skills/agent-collab` | 本地浏览器对称群聊板（`board`） |
| **DeepSeek Harness / CodeBuddy / WorkBuddy** | 安装 `skills/agent-collab/SKILL.md` | 本地浏览器对称群聊板（`board`） |
| **Cursor / Trae / Codex / OpenCode** | 安装 `skills/agent-collab/SKILL.md` | 本地浏览器对称群聊板（`board`） |

---

## 常用命令速查

| 命令 | 说明 |
| :--- | :--- |
| `agent-collab scan` | 1 秒扫描本机 ACP / CLI 工具与环境变量 API Key |
| `agent-collab init` | 智能建群与自动分岗向导（支持 `--non-interactive --provider siliconflow --api-key ...`） |
| `agent-collab roles` | 查看当前团队班底、分岗依据与 6 张场景卡 |
| `agent-collab rules [--append --out AGENTS.md]` | 按当前班底自动生成「AI 团队员工手册」规则段（支持 `AGENTS.md` / `CLAUDE.md` / `cursor`） |
| `agent-collab cast --scene copy --seat kimi` | 一句话换岗（精确席位 ID 优先） |
| `agent-collab doctor` | 一键体检（Node、席位健康、Chrome/Edge 探测、外部扩展） |
| `agent-collab run [席位] --scene plan --blind --prompt-file task.txt` | 派发任务（支持 `--detach` 后台跑再用 `wait <jobId>` 取回，规避宿主超时） |
| `agent-collab post --kind decision --text "拍板走方案 A"` | 将拍板结论或主控汇总同步进群聊板 |
| `agent-collab read` | 查看当前房间最近记录 |
| `agent-collab board` | 启动并打开本地安全群聊网页板 |
| `agent-collab export --preset promo --theme dark` | 导出 2× Retina 高清群聊长图 PNG |

---

## 个性化定制：自定义头像 & 外部扩展

- **自定义头像**：把 `<avatarKey>.webp` / `.png` / `.jpg`（如 `user.webp`、`deepseek.png`）放进 `~/.agent-collab/avatars/`，群聊板与 2× 导出长图会自动优先使用。
- **外部扩展钩子**：在 `~/.agent-collab/extensions/<扩展名>/index.mjs` 中编写自定义驱动或任务完成钩子，完全隔离个人私有逻辑与开源主仓：

```js
export default function register(api) {
  api.registerDriver('my-custom-driver', {
    capabilities: { write: false },
    async health() { return { ok: true, version: 'ready' }; },
    async run(job) { return { status: 'completed', reply: '...' }; },
  });
  api.onJobComplete(({ seat, result }) => {
    // 自定义本地统计或通知钩子
  });
}
```

## License

[MIT](LICENSE)
