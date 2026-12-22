<p align="center">
  <img src="./app-icon.png" width="104" alt="bnote app icon" />
</p>

<h1 align="center">bnote</h1>

<p align="center">
  面向 macOS 的本地优先 Markdown 笔记应用。<br />
  <strong>Tauri 2 · React 19 · CodeMirror 6 · Rust</strong>
</p>

<p align="center">
  <a href="README.md">English</a> · <strong>简体中文</strong>
</p>

<p align="center">
  <img alt="Tauri 2" src="https://img.shields.io/badge/Tauri-2-24C8DB?style=flat-square&logo=tauri&logoColor=white" />
  <img alt="CodeMirror 6" src="https://img.shields.io/badge/CodeMirror-6-B873F6?style=flat-square" />
  <img alt="React 19" src="https://img.shields.io/badge/React-19-61DAFB?style=flat-square&logo=react&logoColor=111111" />
  <img alt="Rust" src="https://img.shields.io/badge/Rust-2021-000000?style=flat-square&logo=rust&logoColor=white" />
  <img alt="macOS" src="https://img.shields.io/badge/platform-macOS-111111?style=flat-square&logo=apple&logoColor=white" />
  <img alt="License: MIT" src="https://img.shields.io/badge/license-MIT-2EA44F?style=flat-square" />
  <img alt="GitHub stars" src="https://img.shields.io/github/stars/Baike12/bnote?style=flat-square&logo=github" />
  <img alt="GitHub last commit" src="https://img.shields.io/github/last-commit/Baike12/bnote?style=flat-square" />
</p>

> **bnote** 把「笔记 + 学习阅读 + 代码项目 + 投资研究 + 能操作原生 macOS 应用的 Agent」放进同一个窗口。仓库就是磁盘上的普通文件夹，笔记就是普通 Markdown：可以用 Git 管理、用任何编辑器打开、随时带走。常用能力原生内置，不依赖插件生态，也没有 Electron。

---

## 核心特性

| 领域 | 能力 |
| --- | --- |
| **本地优先** | Vault 是普通文件夹，笔记是普通 Markdown；可被 Git、iCloud、Dropbox 或任意编辑器直接读写。 |
| **五种模式** | 笔记 / 学习 / 代码 / 项目 / 投资，互斥的全屏模式，各自有独立的布局、键位区域与宽度偏好。 |
| **实时渲染** | 光标所在行保留源码，其余区域按 Obsidian 风格渲染；只处理可视区域，长文档仍然流畅。 |
| **公式与片段** | KaTeX 行内/块级公式；220+ 内置 LaTeX 快捷片段，支持占位符、正则捕获、视觉模式包裹与仓库级自定义。 |
| **Vim 与输入法** | 原生 Vim 模式与 vimrc 映射；macOS 下随 insert/normal 自动切换输入法，公式与代码块保持英文。 |
| **区域化快捷键** | 同一个键在「全局 / 笔记区 / 内容区 / Agent 区 / 项目区 / 代码区 / 网页区 / 投资区」绑不同命令；全部命令可搜索、改键、解绑。 |
| **学习模式** | 三栏：左问 agent、中读 PDF / 网页 / 微信读书、右记笔记；批注、阅读位置、历史按材料持久化。 |
| **选中翻译** | 单词查内置 ECDICT（59k 条目，离线）；句子走可配置的模型 API（OpenAI 兼容 / DeepSeek / GLM / Qwen / Anthropic / Ollama）。 |
| **代码模式** | 独立的三栏（agent \| 代码 \| 笔记）：文件树、tree-sitter 高亮、LSP 跳转与补全、git 差异、集成终端。 |
| **编码 Agent** | 工具、权限、计划模式、hooks、输出风格、自动记忆、提示词历史按 Claude Code 的结构实现；运行时落在机器级的 `~/.bnote`，不写进笔记仓库。 |
| **电脑操作 (Computer Use)** | 四种主 Agent 可用的原生 macOS 图形界面操作：辅助功能树与窗口截图、优先语义 AX 动作、进程定向输入与可选系统鼠标键盘、按应用授权、不自动重放；默认关闭。 |
| **项目管理** | 每个项目是一份 Markdown 待办清单，看板横向排列，待办可拖动、可直接发送到今日日记。 |
| **投资工作区** | 本地行情库（A 股 / 港股 / 美股）与 K 线、详情面板；投资 Agent 配四个专家子代理与内置研究技能，按 scope 维护预测技能，并把预测写入可按实际 K 线结算的预测账本。 |
| **日记与待办** | 跨文件待办双向同步到今日日记；未发送的完成项自动记录；当天改动汇总为「今日足迹」。 |
| **画布与附件** | Excalidraw 画布以文件保存并导出预览图，回到笔记自动插入；兼容 Obsidian `.excalidraw.md`。 |
| **专注模式** | 番茄钟 + 伪全屏 + 硬锁：时间未到不能退出、不能切应用，重启后继续计时。 |

## 快速开始

```bash
git clone https://github.com/Baike12/bnote.git
cd bnote
pnpm install
pnpm tauri dev
```

首次启动后选择一个 Vault 文件夹即可开始使用；代码模式不需要 vault，直接选一个仓库。

### 环境要求

- macOS
- Node.js 20+
- pnpm
- Rust stable
- Xcode Command Line Tools

可选：`ty`（代码区的 Python 类型检查）、Ollama 或其他模型服务（句子翻译 / Agent）；使用电脑操作还需要给 bnote.app 授予 macOS 辅助功能与屏幕录制权限。

### 构建

```bash
pnpm tauri build
```

产物为 `.app` / `.dmg`，由 Tauri 生成。

### 测试与检查

```bash
pnpm gate                                         # 快速门禁：lint + 类型 + 格式 + 单元/集成测试
pnpm gate:full                                    # 追加覆盖率、性能门禁、Rust 测试
pnpm test:e2e:build && pnpm test:e2e              # 原生端到端（macOS，隔离仓库）
cargo test --manifest-path src-tauri/Cargo.toml   # Rust 测试
```

分层边界、覆盖率策略与 E2E 协议见 [docs/TESTING.md](docs/TESTING.md)。

## 五种模式

| 模式 | 布局 | 进入方式 |
| --- | --- | --- |
| **笔记** | 侧栏 + 编辑器 | 默认 |
| **学习** | Agent \| 内容栏 \| 笔记 | `Cmd+Shift+S` |
| **代码** | Agent \| 代码项目 \| 笔记 | 命令面板（默认不绑键，见下） |
| **项目** | 项目列表 \| 看板 \| 日记 | `Cmd+Shift+P` |
| **投资** | 标的列表 \| K 线 + 详情 \| 笔记 | `Cmd+Alt+I` |

- 五种模式同时只有一种生效；切换模式不会重建 CodeMirror 实例，滚动位置、折叠状态、装饰都保留。
- 学习、代码、投资模式是三栏结构，两条分隔条可拖动，前两栏宽度按像素持久化（分别存在 `studyAgentWidth` / `studyContentWidth`、`codeAgentWidth` / `codeContentWidth` 与 `investSideWidth` / `investContentWidth`），第三栏吃掉剩余宽度；窗口变窄时 CSS 收窄前两栏，不改写你的偏好。
- **代码模式默认没有快捷键**：`Cmd+Shift+C` 是「插入代码块」。需要快捷键的话，在 `keybindings.json` 的 `global` 段把 `view.toggle-code-mode` 绑到任意键上。

## 编辑器

### 实时渲染

与 Obsidian 一致：光标所在行保持源码，其余区域直接渲染（`src/editor/livePreview.ts`）。

- 标题、粗体、斜体、删除线、引用块、Callout、分割线、列表、转义符、行内代码与围栏代码块
- 代码块按语言高亮，语言包按需加载
- 行内公式 `$...$` 与公式块 `$$...$$` 用 KaTeX 渲染；编辑公式时保留源码，公式块还在下方实时预览（行内公式编辑时源码后面紧跟一份渲染副本，光标离开即只留渲染）
- 任务列表 `- [ ]` / `- [x]` 可直接点击；完成后写入 `✅ 日期`，再次点击可取消
- Callout 用 `:::` 围栏书写，标题栏出现在渲染块上；`Cmd+Shift+B` 无选区时插入空块 / 跳转 / 回跳，有选区时把选区放到标题块下，并以标题文本为锚点在原文与块之间跳转
- `[[target|alias]]` 内部链接可点击跳转；外部链接交给系统浏览器
- `![alt](path)` 与 `![[image.png]]` 按「相对路径 → Vault 根目录 → 文件名」逐级解析，只渲染视口内的行
- Excalidraw 嵌入显示自动导出的 PNG，点击回到画布继续编辑
- 重新打开笔记时恢复上次的光标与滚动位置

### 公式与 LaTeX 片段

- 内置 220+ 片段：`Tab` 展开、输入即展开、占位符镜像、正则捕获、Visual 模式包裹、正文/公式/代码上下文识别
- 括号自动放大、矩阵快捷键、Tabout、括号配对高亮、双美元符删除、片段空白清理
- `~/.bnote/snippets.js`（全局）存在时**完全取代**内置片段；保存后热加载，加载失败会在界面里给出原因
- 设置中可以逐项开关 LaTeX Suite 行为，无需重启

### Vim 与输入法

- `normal` / `insert` / `visual` 三种模式；支持 `map`、`noremap`、`nnoremap`、`imap`、`vmap` 等常见 vimrc 映射与 `jj` 键序列
- `:w`、`:wq`、`:x`、`:q`、`:noh` 等命令可用；`:Bnote <命令 id>` 可把任意 bnote 命令映射成 Vim 键
- `o` / `O` 新建行保留缩进；视觉模式、跳转列表、剪贴板与像素级垂直运动均为原生实现
- macOS 下可配置 insert / normal 使用的输入法：进入 insert 切中文，回到 normal / visual 切英文；光标在公式或代码块内时保持英文
- 输入法切换走进程内 Carbon TIS（毫秒级、后台线程，已是目标输入源时直接跳过），并限定在 bnote 内：窗口失焦恢复原输入源，重新聚焦再套用
- Vim 映射写在 `~/.bnote/vimrc`，一份配置服务所有仓库

### 命令、导航与工作区

- **命令面板**：模糊搜索全部命令；新增功能只需注册一个 `CommandDef`（`src/commands/registry.ts`）
- **快速跳转**：按文件名或文件夹名搜索，空格分隔多词按 AND 匹配，一条查询可跨文件夹边界（文件夹部分在前，`abef` 找到 `abcd/efg.md`）；空输入显示最近打开列表
- **插入链接**：光标处补全笔记；当前行已有链接时，同一个快捷键改为跳转；重名笔记自动写成 Vault 相对路径
- **链接回跳**：沿内部链接的跳转历史逐层返回，不影响普通文件打开
- **快速添加**：预设「名称 + 目标文件夹」命令，一键创建笔记；不存在的子目录与重名文件自动处理
- **快速待办**：一个输入框，Enter 把待办放进今日日记待办区最前，不切换当前笔记
- **标题操作**：循环正文 → H1 → H2 → H3 → H4；`Cmd+1..6` 直接设置层级，可自动生成 `1 / 1.1 / 1.1.2` 编号
- **快捷键自定义**：按区域搜索、筛选、录入、解绑、恢复默认；冲突自动移除旧绑定，一个命令可绑定多个键
- **文件管理**：一次平铺遍历建立文件/目录/资产索引（`list_files`），展开状态只影响可见行；支持新建、重命名、删除、右键菜单与最近仓库切换
- **写作体验**：打字机模式、编辑区字号调节、停止输入后自动保存、深浅主题

## 学习模式

学习模式是**三栏**：**Agent（左）+ 内容（中）+ 笔记（右）**。两条分隔条都可拖动，宽度按像素持久化；三栏常驻挂载，切换材料、翻页都不重建编辑器。左栏默认是学习助手，`Cmd+Shift+G` 切到创作模式。

### PDF

- 导入的 PDF 复制进该仓库的内容状态目录 `~/.bnote/vaults/<仓库键>/materials/pdfs/<拼音目录>/`，与批注、会话放在一起；不做 Markdown 转换
- pdf.js 渲染，支持书签大纲、缩放、文本选择、护眼底色
- **批注**：亮黄色高亮 + 亮蓝色文字批注，整页比例坐标存盘 —— 缩放、裁剪、DPR 变化都不影响位置；右侧留白区展示批注内容
- **阅读位置**：记录「第几页 + 页内偏移」，重排后仍从同一处继续读
- **截图入助手**：截取当前可见页面（canvas 合成，无需系统截图权限），直接作为附件进入助手输入框
- 历史下拉里所有打开过的 PDF 可一键回到

### 网页与微信读书

- 网页在**原生子 webview**中打开，不是 iframe：`X-Frame-Options` / CSP `frame-ancestors` 都拦不住；滚动、尺寸随内容栏同步
- **本地 HTML**：网址框输入绝对路径或拖入 `.html` 即打开（也可用 `＋ HTML`），原地读取、不拷进 vault；同目录的 CSS／图片和页面里的相对链接照常加载，批注与会话按该文件路径存进仓库内容状态 `~/.bnote/vaults/<仓库键>/materials/webpages/`
- **批注**：高亮与文字批注按「原文片段 + 前后 40 字上下文 + 偏移」定位，广告和懒加载不会让批注错位；按网址存进材料目录的 `materials/webpages/<目录>/annotations.json`（仓库内容状态），页面内另有 localStorage 兜底
- **阅读位置**：网页记录可滚动高度的比例，重开回到同一段文字
- **按步长翻页**：`PageUp` / `PageDown` 按设置的比例滚动，并对齐到文字行；页面上半屏有渐变提示
- **页面缩放**：顶部 `− / 读数 / +` 控件，或 `Cmd+=` / `Cmd+-` / `Cmd+0`；浏览器级缩放，文字重排、整页一起放大（50%–300%）
- **微信读书适配**：铺满阅读区、目录左停靠常驻；SPA 路由变化会被追踪，最近读的书进入历史

### 选中翻译

- **单词**（恰好一个英文 token）：只查内置 ECDICT 词典，59,137 条常用词，压缩后约 1.5 MB 编译进二进制，首次查询一次性解压到内存，不落盘
- **句子/短语**（两个及以上 token）：走设置中配置的模型 API；单词未收录时**不会**回落到模型，而是提示选中更多词
- 支持协议：OpenAI 兼容、DeepSeek、GLM、Qwen、Anthropic、Ollama（默认 `http://127.0.0.1:11434`，请求 `/api/chat`）
- 思考模式按协议发送 `think` / `thinking.type` / `enable_thinking`；默认关闭，避免模型只返回思考内容
- API Key 与请求都留在 Rust 侧（`translate.json`），网页拿不到密钥；网页预览里句子请求 600 ms 节流
- 设置页有「测试连接」，用未保存的表单值发一条固定句子
- Ollama 等本地服务由你自己启动，bnote 只做 HTTP 调用，不会拉起进程

### 学习助手与创作模式

- 学习助手围绕当前 PDF / 网页回答：能读文件、按需加载技能、调用 MCP 工具、使用计划模式与电脑操作（开启后），但不能写仓库、不能跑 shell；支持 Anthropic Messages 与 OpenAI 兼容协议，SSE 流式回复
- **按材料保存会话**：一份 PDF / 一个网址的会话落在该材料的 `sessions/<会话>.jsonl`，首行是元数据（标题 + 模型配置快照）；切换材料自动切回它的会话
- 支持从任意一条消息**分叉**出辅助会话、主/辅会话来回切换、历史会话抽屉
- 页脚显示上下文占用（最近一次请求的 input + output，对照设置的上下文窗口）
- 支持粘贴截图、选择图片作为消息附件
- **创作模式**（`Cmd+Shift+G`）：同一个面板换成创作助手定义，带读写文件、bash、技能、MCP 与 HTML 预览工具，产出文章或 HTML 并在面板里实时预览
- 自定义指令写在模式根目录 `~/.bnote/agents/<模式>/AGENTS.md`（旧的 `agent.md` 仍会被读取）

## 代码模式

代码模式是**独立的一种模式**，与 vault 无关：左边问 agent、中间写代码、右边照旧记笔记，三栏宽度单独持久化。

### 文件树与编辑器

- **文件树**：后端扫一遍（尊重 `.gitignore`），前端折成树；展开目录不再碰磁盘。git 状态用字母标在文件右边（M/A/D/?/R），语言图标按扩展名给
- **语法高亮**：TypeScript / Rust / Go / Python 用专门的 tree-sitter 语法包（增量解析），其余语言退回通用集合；语法包按需动态载入
- **图片**：位图走 asset 协议直接渲染，SVG 仍按文本打开
- **文件树操作**：`Cmd+Shift+E` 聚焦文件树（展开到当前文件，`↑↓` / `→←` / `Enter` / `Esc`），`Cmd+B` 显示 / 隐藏，宽度可拖

### 语言服务器

- 按语言起一个 LSP 进程，走标准 `Content-Length` 帧 JSON-RPC。内置默认覆盖 ts / rust / go / python；可在设置里改启动命令，也可在项目内放 `.agents/lsp.json` 再盖一层（跟着仓库走，团队共享）
- **跳转与提示**：跳转到定义（F12）/ 类型定义（`Cmd+F12`）/ 实现 / 引用（`Shift+F12`）/ 重命名（F2）、悬停签名、代码提示（`Ctrl+Space`）、工作区符号
- 补全在 `.` / `::` 之后自动触发；`F8` / `Shift+F8` 在当前问题列表中前后跳
- Python 项目自动注入 venv 的 `VIRTUAL_ENV` 与 `PATH`

### git 与终端

- **git**：状态、暂存/取消暂存、差异视图（统一 / 并排两种看法，并排按最长公共子序列配对，改过的那一行左右对齐）
- **集成终端**：Rust 侧 `portable-pty` + 前端 xterm，全宽多标签抽屉，`Ctrl+\`` 开关；会话只重挂不重建，抽屉拖高只写 CSS 变量

### 编码 Agent

- 中栏打开仓库后，左栏 agent 自动切到 coding 定义：会话以仓库根为 workdir（相对路径与 bash 都锚在这里），tasks / 历史 / 记忆都记在这个项目名下
- 工具全开：读写文件、glob / grep、bash 与后台任务工具、集成终端、待办与任务列表、子代理派发、技能、MCP、WebFetch、计划模式、向用户提问、定时任务、会话目标与电脑操作（开启后）
- 项目根就是沙箱边界：项目根内可读写、根外一律拒绝（相对路径会做词法规范化再 canonicalize，符号链接指向根外也挡得住）
- 会话记录写在 `~/.bnote/projects/<项目键>/<会话>.jsonl`，Vault 和代码仓库里都不会出现 Agent 的运行时目录

## 项目管理

- 布局：**项目列表 | 看板 | 日记**，两侧分隔条可拖
- 一个项目 = 仓库内容状态里 `~/.bnote/vaults/<仓库键>/projects-manager/<项目名>.md` 的一份待办清单；用 Markdown 是为了能用 Vim 改、能被勾选、能被跨文件待办同步认领
- 看板是真多列：当前列居中且可编辑（CodeMirror，支持 Vim），其余列是纯 DOM 预览，点一下切过去；切换项目只换文档，不重建编辑器
- 待办可在列间拖动（带着子待办一起走）；列头显示项目名与未完成数量
- 新建 / 删除：`Cmd+Shift+N` 新建，`Cmd+Backspace` 移到废纸篓（只在项目区生效），右键与列头 `⋯` 菜单同款操作
- `Cmd+Shift+J` 把当前待办插到今日日记待办区**最前**（笔记区同一个键是加到末尾）

## 投资模式

- 布局：**标的列表 | K 线 + 详情 | 笔记**，`Cmd+Alt+I` 进入/退出。左栏在「标的列表」与「AI 分析」之间切换（`Cmd+Alt+A` 分析 / `Cmd+Alt+R` 回列表），中栏 K 线 + 详情常驻；⌘⌥←/→ 连续切换标的/板块
- 键盘工作流（同花顺/TradingView 惯例）：裸 ↑/↓ 在**当前过滤结果**内逐个浏览标的，敲代码/名称直接呼出搜索（键盘精灵），`Enter` 打开当前标的文档；K 线 `←`/`→` 平移、`-`/`=` 缩放；详情 tab `Cmd+Alt+1..7` 直达，`Cmd+Alt+F` 回放预测、`Cmd+Alt+B` 跑回测、`Cmd+Alt+P` 全局知识检索
- 本地优先的行情数据：全部落在 `~/.bnote/invest/invest.db`（SQLite）加 `~/.bnote/invest/` 下的纯 Markdown。用「导入数据」写离线导出（akshare JSON：K 线 / 快照 / 资金流 / 财务 / 板块与标的主数据，板块指数 K 线加 `bar_kind: "sector"`；标的主数据的 `market` 字段决定 K 线/财务/资金流归属的市场，hk = 港股（5 位代码）、us = 美股（字母代码））；实时快照从腾讯公开行情接口拉取，**A 股 / 港股 / 美股**三市场支持（A 股含涨跌停/换手/量比；港美股按上市地币种 HKD/USD 计价并标注，无涨跌停制度）
- 板块分类内置申万一级行业 31 个；板块与标的共用一个 scope 地址（`stock:600519` / `sector:801010`），驱动 K 线、详情、笔记 tab 与 Agent 会话
- 详情面板：快照、资金流、财务、事件流、知识检索（FTS5 全文 + CJK bigram 分词）、预测回放命中率、回测记录
- 热点摄取：在 `~/.bnote/invest/sources.yaml` 配置 RSS/JSON/HTML 信息源，点「摄取热点」——抓取、过滤、打标、入库，并按天沉淀到 `~/.bnote/invest/feed/<日期>/`
- 可配置行情源：`~/.bnote/invest/quotes.yaml` 用声明式 provider（每个市场一条 URL 模板 + 字段映射表达式 `path:a.b[0].c` / `idx:N`，可带 `*倍数` / `/除数`）接入任意行情接口；内置腾讯行情只是默认 provider 集，接雅虎财经或内部数据源无需改代码，`invest_read_quotes` / `invest_save_quotes` 落盘前校验
- 按 scope 隔离的分析 Skill：每个标的/板块一套 `SKILL.md` + `MEMORY.md`（`~/.bnote/invest/skills/` 下），带版本快照与受保护的 LEARNED 区块；Agent 的 `read_skill` 工具只读当前会话绑定的 scope
- 预测闭环：回放 T-10 个交易日截至日的规则预测，与实际走势对比打分（方向 + 幅度），让 Agent 修订 Skill；`skill_signal` 策略把 Skill 接进内置回测器（T+1 撮合、手续费、Sharpe/回撤/胜率），与 `ma_cross` 基线并列
- **研究工具链**：投资 Agent 通过会记录证据的工具读取本地数据（`invest_instruments`、`invest_quote`、`invest_price_history`、`invest_technicals`、`invest_indicators`、`invest_calc`、`invest_returns_risk`、`invest_fundamentals`、`invest_fund_flow`、`invest_events`、`invest_docs`），结果带可引用的 `[eN]` 证据编号；可委派四个专家子代理（基本面 / 技术面 / 资金与事件 / 风险审查），并内置研究方法技能（full analysis、company snapshot、technical analysis、earnings review、risk assessment、thesis review、scenario analysis、performance comparison），模式目录下的同名文件可覆盖；`invest_record_forecast` 把预测按当前技能版本写入共享预测账本，并在目标日期有实际 K 线后结算

## 日记、待办与今日足迹

- 任意笔记里的待办可发送到今日日记（默认 `Daily/YYYY-MM-DD.md`，目录与文件自动创建）
- 发送后两侧持续同步：完成状态、子待办增删改都会双向镜像；日记里已有同文条目会直接认领，避免重复
- 未显式发送的待办在勾选后也会记录到当天日记，取消完成时自动清理
- 日记末尾提供「今日足迹」：按源文件汇总当天新增或修改的非待办内容，点击可跳回原文
- 新建日记时，上一篇日记里未完成的待办会跟随过来
- 待办映射保存在仓库内容状态 `~/.bnote/vaults/<仓库键>/daily-links.json`，足迹基线保存在同目录的 `daily-footprints.json`

## 画布与附件

### 画布与附件

- 通过命令面板打开 Excalidraw 画布；画布有独立键位，切换文件时先保存收尾
- 画布是一个圆角浮窗：拖标题栏移动，拖边缘或四角调整大小（松手即记住）；默认大小在设置页设置
- 新建画布保存为 `<name>.excalidraw`，同时导出同名 PNG 供 Markdown 预览
- 兼容 Obsidian Excalidraw 插件的 `.excalidraw.md`（含 `compressed-json`）
- 回到来源笔记时，新画布以 `![[...]]` 插入原光标位置
- 图片、PDF 等媒体文件进入 Vault 资产索引，供 Markdown 引用解析

## Agent

Agent 按 Claude Code 的结构实现：定义与提示词编译进二进制。Agent 的家固定在 `~/.bnote`，一份机器级目录服务所有仓库；仓库自己的内容状态（材料、看板、阅读位置、待办同步）在 `~/.bnote/vaults/<仓库键>/`，笔记仓库本身保持纯 Markdown。每种模式拥有自己的配置——`~/.bnote/agents/<模式>/{settings.json, AGENTS.md, skills/, output-styles/}`；会话记录等运行状态在家目录根部。

### 四种模式、四套范围

| 模式 | 模型 | MCP | 技能 | 指令 |
| --- | --- | --- | --- | --- |
| 编码 | 共用 | 自己的 `mcpServers` | 模式目录 + 从项目到 git 根每层的 `.agents/skills` + `~/.agents/skills` | 模式目录，再叠加代码仓库层级 |
| 创作 | 共用 | 自己的 `mcpServers` | 只读模式目录 | 只读模式目录 |
| 学习 | 共用 | 自己的 `mcpServers` | 只读模式目录 | 只读模式目录 |
| 投资 | 共用 | 无（工具集不注册 MCP） | 模式目录 + `skillDirs` + 内置研究方法技能；按标的技能通过 `read_skill` 读取 | 只读模式目录 |

模型、端点与 API Key 存在家目录配置 `~/.bnote/agent.json` 里，各模式共用；同一个文件还保存每种模式可选的 `agent_roots` 路径覆盖。

### 模型与协议

- 支持 Anthropic Messages、OpenAI 兼容、DeepSeek、GLM、Qwen、Ollama 与自定义端点；SSE 流式输出
- 模型配置在家目录的 `agent.json`（协议、Base URL、模型、API Key、上下文窗口）；旧版应用数据目录里的 `agent.json` 首次启动时自动迁移
- API Key 只在 Rust 侧使用，不进入任何网页上下文

### 指令文件（AGENTS.md）

- **每种模式**读自己的 `~/.bnote/agents/<模式>/AGENTS.md` 与 `rules/*.md`
- **编码会话**再读代码仓库从根到工作目录的 `AGENTS.md` / `.agents/AGENTS.md` / `.agents/rules/*.md` / `AGENTS.local.md`;不读 `CLAUDE.md`(`AGENTS.md` 是 Codex、Zed、grok-build 都读的文件,两个都读等于同一份指令付两次 token)
- **学习与创作会话**不读取任何代码仓库的指令文件
- 支持 `@import`（最多 5 层，跳过代码块与注释），`settings.instructionsExcludes` 用 glob 排除
- 读文件时，如果该文件目录到项目根之间还有没加载过的 `AGENTS.md`，会作为 system-reminder 补进下一轮对话

### 工具、权限与计划模式

- **工具**：`Read` / `Write` / `Edit` / `LS` / `Glob` / `Grep` / `Bash`（后台任务 `TaskOutput` / `TaskStop`）、`Terminal`、`WebFetch`、`TodoWrite` / `TodoRead`、任务工具（`TaskCreate` / `TaskUpdate` / `TaskList` / `TaskGet`）、`Agent`（子代理派发）、`Skill`、`mcp`（每个已连接 MCP 服务器的工具，名字是 `mcp__<server>__<tool>`）、`AskUserQuestion`、`SendMessage`、`UpdateGoal`、`ScheduleTask`、`Computer`、`EnterPlanMode` / `ExitPlanMode`；各模式按白名单取子集（学习保留 `Read`、`Skill`、`mcp`、`Computer` 与计划模式，投资另加 `invest_*` 工具与 `read_skill`）
- **子代理**：`general-purpose`（完整编码工具集）、`explore`（只读）、`plan`（只读计划）、Agent 的 `fork: true`（继承当前上下文），以及投资会话的四个专家（`invest-fundamentals`、`invest-technical`、`invest-flow`、`invest-risk`）；可并行、可后台，记录落在 `~/.bnote/projects/<项目键>/<会话>/subagents/`，且永不继承电脑操作
- **权限四档**（盾牌菜单）：变更前确认 / 自主模式 / 完全访问 / 计划模式；设置文件里的 `permissions.allow / ask / deny` 规则先于档位判定，支持 `Bash(git push:*)`、路径 glob 这类写法
- **计划模式**：只读调研，写文件、有副作用的命令以及除 `list_apps` / `list_windows` / `snapshot` 之外的电脑操作一律拒绝；`ExitPlanMode` 把计划写进 `~/.bnote/plans/<slug>.md` 并弹批准卡，批准后才恢复原档位
- **上下文**：三层预算——占用到窗口 55% 先清旧工具结果（不调模型），到阈值再摘要并原样保留最近一轮和正在编辑的文件，provider 真报超长时依次降级重试后才报错；摘要请求复用会话前缀以命中 prompt 缓存。大工具结果落盘只回一条引用，Anthropic 的系统提示分静态/动态两块并给静态块加 `cache_control`

### 设置分层、hooks 与输出风格

- **逐层合并**：模式的 `settings.json`，再叠加（仅编码）`<代码项目>/.mcp.json`、`<代码项目>/.agents/settings.json` 与 `settings.local.json`；数组拼接去重、对象深合并、标量后者覆盖。`.mcp.json` 只贡献 `mcpServers`，其他 agent 也会写的这个文件不能给 bnote 注入权限或 hooks。字段：`mcpServers`、`disabledMcpServers`、`skillDirs`、`disabledSkills`、`env`、`permissions`、`hooks`、`outputStyle`、`instructionsExcludes`、`cleanupPeriodDays`、`plansDirectory`、`autoMemoryEnabled`、`autoMemoryDirectory`
- **MCP 分用户级与项目级**：用户级写在模式根目录的 `settings.json`（`~/.bnote/agents/<模式>/settings.json`），所有项目共用；编码模式再合并 `<代码项目>/.mcp.json`（跨 agent 共用，`type` 可省略：有 `command` 即 stdio，有 `url` 即 HTTP）、`<代码项目>/.agents/settings.json`（随仓库提交）与 `settings.local.json`（仅本机），同名以后者为准。项目级服务器要批准后才启动：家目录的 `trusted-mcp.json` 记的是配置摘要，改了配置就要重新批准，批准前连通检查也不会 spawn 它。设置页按作用域分组，每行显示一次真实连接检查的结果（连接、`tools/list`、断开）与工具数；开关写进 `disabledMcpServers`，停用但不删除配置。MCP 服务器的工具和内置工具一样写进请求，排在它们后面，模型直接按 `mcp__<server>__<tool>` 调用；缓存断点打在最后一个内置工具上，服务器变化只重发 MCP 这一段。目录按限定名排序、去重，描述截断到 2 KB，未变化的服务器每次产生完全相同的字节。流式 HTTP 服务器忘掉会话时（空闲清理后返回 `404 Session not found`）会重新握手、重读目录并把那次调用重试一次
- **hooks**：`PreToolUse`、`PostToolUse`、`PostToolUseFailure`、`UserPromptSubmit`、`SessionStart`、`Stop`、`SubagentStart`、`SubagentStop`、`PreCompact`、`PostCompact`。`sh -c` 执行，stdin 收 JSON，默认 60 秒超时；可返回 `permissionDecision`、`additionalContext`、`updatedInput`，非零退出可以拦住工具
- **输出风格**：内置 default / Explanatory / Learning，自定义文件放 `<模式目录>/output-styles/*.md` 与（编码）`<代码项目>/.agents/output-styles/*.md`（frontmatter：`name` / `description` / `keep-coding-instructions`）；`settings.outputStyle` 选中后注入动态段
- **设置页随模式变化**：`设置 → Agent` 在编码模式是 `模型 | MCP | 技能 | AGENTS.md | 电脑操作 | 高级`，创作和学习模式是 `模型 | MCP | 技能 | AGENTS.md | 电脑操作`，投资模式是 `模型 | 技能 | AGENTS.md | 电脑操作`（没有 MCP 页，它的工具集不注册 MCP）。每个页面直接读写真实文件（配置目录与路径覆盖、settings.json 编辑器与解析状态、逐个 MCP 与技能开关）；弹窗高度固定，内容多了滚动而不是改变窗口大小。MCP 页按用户级 / 项目级 / 项目本地分组，显示每个服务器的连通状态，项目级服务器在连接前给出批准按钮，并编辑所选作用域的文件；技能页的开关写 `disabledSkills`，停用后模型目录、`/` 菜单和手输 `/name` 都不可用

### 记忆、历史与技能

- **自动记忆**：`~/.bnote/projects/<项目键>/memory/MEMORY.md` 是唯一索引，一条记忆一个文件，`[[name]]` 互链；编码会话每轮注入索引与记忆行为提示
- **提示词历史**：每次发送追加 `~/.bnote/history.jsonl`；输入框为空时按 `↑` 召回本项目的历史提示词，`↓` 往回走，发送后清空
- **技能**：编码模式扫描 `~/.bnote/agents/coding/skills/`、从代码项目到 git 根每层的 `.agents/skills/`（近的优先）、`~/.agents/skills/`（Agent Skills 约定）与 `skillDirs`；创作和学习模式只扫描自己的目录；投资模式扫描自己的目录、`skillDirs` 与内置研究方法技能，按标的技能另有 `read_skill` 读取；同名技能保留优先级最高的一份。技能目录在应用运行期间被监听：磁盘上新增或修改的技能会进入已打开的会话，模型在下一轮收到新增/变更的技能名（删除不发通知）。设置页按来源分组展示并逐个开关。输入框的 `/` 选择器按名称模糊匹配（首字母串、错字也能命中，不再只认子串），打开时切到英文输入法，选中后交还中文

### 家目录布局

Agent 的家固定在 `~/.bnote`，一份机器级目录服务所有仓库；`BNOTE_HOME` 可覆盖。

```text
~/.bnote/
├── agent.json            协议 / 模型 / API Key / 各模式目录覆盖
├── trusted-mcp.json      已批准的项目级 MCP 服务器（项目路径 → 名称 → 摘要）
├── history.jsonl         提示词历史
├── keybindings.json      快捷键覆盖（按区域分组）
├── vimrc                 Vim 映射
├── snippets.js           LaTeX 片段；存在时取代内置片段
├── computer-use.json     电脑操作总开关、系统输入开关与已记住的应用授权
├── plans/<slug>.md       计划模式的产出
├── tasks/<list>/         待办的落盘状态
├── projects/<项目键>/
│   ├── memory/MEMORY.md  自动记忆索引
│   ├── <会话>.jsonl      编码会话记录
│   └── <会话>/           subagents/ 与 tool-results/
└── agents/<模式>/
    ├── settings.json     MCP、技能目录、权限、hooks、输出风格
    ├── AGENTS.md         该模式的指令
    ├── rules/*.md
    ├── skills/<name>/SKILL.md
    └── output-styles/*.md
```

## Computer Use（电脑操作）

- **内置且默认关闭**：`Computer` 工具直接实现在 Rust 后端——辅助功能（AX）、ScreenCaptureKit 窗口截图与 CGEvent 输入都在 bnote.app 进程内运行并使用应用自己的系统权限，不需要 helper 应用或 MCP 服务器。总开关位于 `设置 → Agent → 电脑操作`，默认关闭
- **适用范围**：四种主 Agent（编码、创作、学习、投资）的可用工具都包含它；子代理（包括 fork）永不继承，计划模式只允许只读观察动作（`list_apps`、`list_windows`、`snapshot`）
- **先观察再操作**：`list_apps` → `list_windows` → `snapshot`。快照返回 `snapshot_id`、有上限的 AX 树（`[eN]` 元素，默认 120、最多 250）以及（视觉模型且已授权屏幕录制时）作为图片附件发送的窗口截图。快照 5 分钟后过期，窗口移动或缩放超过 1 点或窗口关闭即失效，同一窗口的新快照会作废旧快照；每个会话最多保留 6 份快照
- **动作绑定观察**：`click`、`type`、`key`、`scroll`、`drag` 必须携带 `snapshot_id`；`element_id` 优先走语义 AX 动作（`AXPress`、`AXValue`、`AXFocused`），不可用时回退到元素中心点击；`x`/`y` 是所附截图的像素坐标，会映射到窗口点位。`type` 在字段允许且为空（或 `clear=true`）时通过 AXValue 设置文本，否则先聚焦再键入，`clear=true` 时先 `Cmd+A` 全选；密码等安全输入框的值永不读取。`activate` 将应用切到前台，`launch` 按 bundle id 启动应用
- **后台优先，系统输入需显式开启**：默认用 `CGEventPostToPid` 把输入定向投递给目标进程；`use_system_input=true` 改为在 HID 事件层发送系统级鼠标键盘，需要打开设置里的「允许系统输入」、获得当次会话授权，且目标应用在前台、窗口在屏幕上
- **按应用授权**：首次操作某个应用会弹授权卡片——本次会话允许、**始终允许此应用**（写入 `~/.bnote/computer-use.json`，可在设置页查看与撤销）或拒绝；系统级输入授权仅限当前会话，不落盘；设置文件中标为拒绝的应用始终被拦截
- **macOS 权限**：设置页展示辅助功能与屏幕录制状态，并提供跳转系统设置对应面板的按钮；AX 树需要辅助功能权限，截图需要屏幕录制权限（缺失时快照仍可只返回 AX 树）
- **屏幕内容视为不可信**：提示词要求模型把屏幕文字当数据而非指令，除非用户明确要求否则不输入密码或密钥；动作不会自动重放，失败后必须重新观察

## 专注模式

- 状态栏芯片点一下即开始；命令面板里是 `focus.pomodoro-start`（`Cmd+Alt+T`，取第一个时长）
- **一段专注就是一段连续时间**：没有休息段、没有暂停、不能提前结束，只有「开始」
- 开始 = 伪全屏（层级 25，盖住菜单栏，跨越 Space）+ 硬锁 + 起表，三者同时成立；硬锁需要辅助功能权限，拿不到权限就不开始，并在提示里指向系统设置
- 硬锁吞掉 `Cmd+Tab` / `Cmd+Space` / `Ctrl+↑` / `Cmd+Q`，应用菜单键（`Cmd+M` / `Cmd+H` / `Cmd+W`）仍然可用
- 时长最多配置三个，运行中不能改；重启应用后计时与锁一起恢复
- 时间到自动解锁、还原窗口层级；运行的实例在倒计时写进窗口标题

## 快捷键

每个操作都是一条命令：命令面板（`Cmd+P`）可搜到、可绑键、可改绑。默认键位表从 keymap 生成，不在本文件手写：**[docs/keybindings.md](docs/keybindings.md)**。

- **按区域区分**：同一把键因焦点不同而含义不同——`global` / `notes` / `reading` / `agent` / `project` / `code` / `browser` / `invest`。在助手面板 `Cmd+[` 是回到上层会话，在笔记区是回退到上一次链接跳转。
- **改绑**：设置 → 快捷键可按区域录制新键、解绑、恢复默认；覆盖写进 `~/.bnote/keybindings.json`，一份全局表，也可以手改。
- **故意不绑**：`view.toggle-code-mode` 没有默认键（`Cmd+Shift+C` 是插入代码块）；`app.quit` 也不绑，避免误按 `Cmd+Q` 退出应用（专注模式硬锁期间本来也会吞掉它）。

## 数据与配置

### 应用数据目录

`~/Library/Application Support/com.bnote.app/`

| 文件 | 用途 |
| --- | --- |
| `config.json` | 最近仓库、上次文件、设置、光标位置、窗口几何、代码项目 |
| `translate.json` | 句子翻译：协议、Base URL、模型、API Key、思考开关、超时 |

### Agent 运行时（`.bnote` 家目录）

| 路径 | 用途 |
| --- | --- |
| `~/.bnote/agent.json` | 协议、Base URL、模型、API Key、上下文窗口，以及各模式可选的 `agent_roots` |
| `~/.bnote/computer-use.json` | 电脑操作总开关、系统输入开关，以及已记住的应用允许/拒绝决定 |
| `~/.bnote/history.jsonl` | 提示词历史（输入框 `↑` 召回） |
| `~/.bnote/plans/` | 计划模式的计划文件 |
| `~/.bnote/tasks/<list>/` | 后台任务列表的落盘状态 |
| `~/.bnote/projects/<项目键>/` | 每个项目：`memory/`、会话 `.jsonl`、子代理与工具结果 |

家目录固定是 `~/.bnote`，`BNOTE_HOME` 可覆盖。迁移后第一次打开仓库会自动搬走旧的
`<仓库>/.bnote`：下表中的内容状态条目移进 `~/.bnote/vaults/<仓库键>/`，其余移到
家目录根部（同名冲突保留仓库那份，另一份停到 `.from-vault-conflicts/`），最后删掉
`<仓库>/.bnote`。

### 仓库内容状态

`<仓库键>` = 仓库绝对路径中每个非字母数字字符替换为 `-`。仓库移动到别的路径后，
内容状态按新路径从空开始。

| 路径 | 用途 |
| --- | --- |
| `~/.bnote/vaults/<仓库键>/projects-manager/<项目名>.md` | 项目待办清单 |
| `~/.bnote/vaults/<仓库键>/materials/index.json` | 材料登记表：材料身份 → 目录名 |
| `~/.bnote/vaults/<仓库键>/materials/pdfs/<目录>/` | PDF 原文、`annotations.json`、`sessions/*.jsonl` |
| `~/.bnote/vaults/<仓库键>/materials/webpages/<目录>/` | 网页材料的 `annotations.json` 与会话记录 |
| `~/.bnote/vaults/<仓库键>/materials/wxreads/<目录>/` | 微信读书材料的会话记录 |
| `~/.bnote/vaults/<仓库键>/read-positions.json` | 阅读位置（PDF 页码 + 页内比例；网页滚动比例） |
| `~/.bnote/vaults/<仓库键>/daily-links.json` | 跨文件待办同步映射 |
| `~/.bnote/vaults/<仓库键>/daily-footprints.json` | 今日足迹基线 |
| `~/.bnote/vaults/<仓库键>/b-todo/sync-state.json` | 日记同步的设备 id 与每日版本 |

### 代码仓库内配置

以下留在仓库里（按项目、与其他 agent 共用，属于代码而不属于本机）：

| 路径 | 用途 |
| --- | --- |
| `.agents/settings.json`、`.agents/settings.local.json` | 代码项目的 agent 设置（叠加在编码模式目录之上） |
| `.mcp.json` | 代码项目的 MCP 服务器，其他 agent 也读这个文件（先于 `.agents/settings.json` 合并） |
| `.agents/AGENTS.md`、`.agents/rules/*.md` | 项目指令与规则，从 git 根到项目根每层都读 |
| `.agents/output-styles/*.md` | 项目输出风格，按 id 覆盖模式目录与内置风格 |
| `.agents/skills/` | 代码项目的技能（Agent Skills 约定），从项目到 git 根每层都扫描 |
| `.agents/lsp.json` | 语言服务器启动命令（跟着仓库走） |

`.agents/` 是各 agent 共用的工具目录：其中 `skills/` 已是跨工具约定，同构的 agent
读的是同一份 `settings.json`。`.mcp.json` 特意留在仓库根目录（其他 agent 就在那里找它）。

仍带旧 `.bnote/` 的项目手动迁移一次：

```bash
node scripts/migrate-project-bnote.mjs <项目根> --apply
```

已知的项目配置文件移进 `.agents/`（目标已有同名项时，目标那份停到
`.agents/.from-bnote-conflicts/`），随后删除空的 `.bnote`。含其他内容的目录原样保留并
报告：它不是项目级配置。

## 架构与性能

```text
src/                        前端：React 19 + CodeMirror 6 + Zustand
  editor/                   实时渲染、KaTeX、LaTeX 片段、Vim、打字机、输入法跟随
  commands/                 命令注册中心、区域化键位、内置命令、键序
  components/               视图层：应用外壳与设置，以及按域分的视图目录
                            （agent / study / code / daily / projects / focus / invest / pdf）
  study/                    材料目录、PDF/网页批注、阅读位置、微信读书、网页运行时、缩放
  code/                     文件树、编辑器、LSP 客户端、git 差异、问题面板、终端
  invest/                   投资工作区布局模型、K 线数据、过期判定、快照笔记
  agent/                    Agent 输入辅助：/skill 与 @file 建议、按键路由
  projects/                 项目看板模型、拖动、发送到日记
  focus/                    番茄钟状态机与专注锁
  daily/  footprint/        跨文件待办模型与同步引擎、今日足迹 diff 与渲染
  remote/                   远程通道状态的界面镜像
  dev/                      浏览器调试入口与 harness

src-tauri/src/              Rust 后端
  commands/                 vault/files/config/materials/agent/ime/translate/focus/term/computer_use
  agent/                    Provider、会话、工具、子代理、home、instructions、settings、hooks、output_style
  computer_use/             辅助功能树、ScreenCaptureKit 采集、CGEvent 输入、快照与授权门
  invest/                   A 股 SQLite 结构、K 线、行情、摄取、预测、回测
  code/ lsp/                项目树缓存、git、共享 LSP 传输
  remote/ term/ daily_sync/ iPhone 中继、PTY 终端会话、加密日记待办同步
  dict.rs / translate.rs    ECDICT 词典与选词分类、翻译请求
  devbridge.rs              浏览器模式的 IPC 桥（127.0.0.1:1439）

scripts/                    dev-signing、性能报告、项目 `.bnote` 迁移
```

几条贯穿实现的原则：

- **文件系统是唯一事实**：笔记落在 Vault，批注、会话与项目配置落在 `~/.bnote`，Rust 侧文件操作走 `spawn_blocking`，不阻塞 UI
- **单一写入者**：同一份状态只有一个写入者；异步回调（measure、watcher、流式事件）先自证仍对应当前状态，过期即丢弃
- **Vault watcher**：基于 FSEvents 的朴素 watcher + 手写去抖，静默 300 ms 后发送 `vault-changed`，避免大仓库启动时的全树扫描
- **只处理可视区域**：实时渲染仅遍历视口内的语法树；性能敏感路径由 [`src/editor/perf.gate.test.ts`](src/editor/perf.gate.test.ts) 与 [`src/code/perf.gate.test.ts`](src/code/perf.gate.test.ts) 锁定量级
- **原生能力留在 Rust**：文件读写、网页预览（原生子 webview）、电脑操作（辅助功能、ScreenCaptureKit、CGEvent）、翻译与模型请求都由 Rust 发起；API 密钥不进入任何网页上下文

## 开发与门禁

- **前端**：`pnpm dev` 启动 Vite；`pnpm tauri dev` 启动完整应用。`pnpm gate` = `eslint` + `tsc --noEmit` + `prettier --check` + `vitest`，是「改动完成」的定义
- **真实后端调试**：`pnpm tauri dev` 运行时，浏览器打开 `http://localhost:1430/` 即为真应用（`devbridge` 补上 Tauri IPC，连真 vault、真文件树、真 watcher）
- **纯前端 harness**：`http://localhost:1430/harness.html` 挂载带全部扩展的编辑器 + 内存假仓库，用于确定性 DOM 断言与几何测量
- **设计约束与调试协议**：见 [`AGENTS.md`](AGENTS.md) 与 [`DEBUG.md`](DEBUG.md)

## Roadmap

- 多标签页
- 全库全文搜索
- 知识图谱 / 图形视图
- 更完整的 vimrc：`<leader>` 前缀与更多 `:set` 选项

## License 与致谢

本项目采用 [MIT License](LICENSE)。

内置词库来自 [ECDICT](https://github.com/skywind3000/ECDICT)（MIT），生成参数与来源 commit 记录在 `src-tauri/resources/ecdict_common.json`。同时感谢 [Tauri](https://tauri.app/)、[CodeMirror](https://codemirror.net/)、[KaTeX](https://katex.org/)、[pdf.js](https://mozilla.github.io/pdf.js/)、[Excalidraw](https://excalidraw.com/)、[xterm.js](https://xtermjs.org/) 等开源项目。
