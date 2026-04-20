# report-kb-agent

面向 **Excel 财务报表** 的可追溯（带 provenance）智能问数 Agent：把一堆散落的 `.xls/.xlsx` 先“编译”为可导航的 **Knowledge Base**，再用 **状态机 + 确定性工具链** 回答“精确数值问题”，每次回答都必须给出来源（文件/Sheet/单元格或区域）。

- **KB Compiler（离线）**：扫描报表目录，抽结构、算模板指纹、生成索引与摘要  
- **QA Runtime（在线）**：严格流水线执行：规范化 → 路由 → 歧义检查 → 结构定位 → 证据读取 → 确定性计算 → 校验 → 终答

如果你只想快速理解原理，建议先通读本文档中“knowledgebase（KB）如何生成”和“问数的状态机”两节。

> 开源提醒：本仓库默认 **不提交** 本地 `kb/` 数据（通常包含私有 Excel）。你可以用 `kb:bootstrap/kb:build` 在本地或服务器自行生成。

## 你能得到什么

- **确定性问数 CLI**：可离线演示、可回归测试、结果可复现
- **Agent 模式（pi-agent + DeepSeek）**：LLM 负责编排工具调用，取数与计算仍由确定性工具完成
- **Web Demo**：可视化展示 KB 状态、确定性问答与 Agent 工具轨迹

## 目录结构

- `src/kb/`：知识库编译（抽结构、索引、模板注册、wiki curator）
- `src/runtime/`：问数运行时（路由、结构定位、读表、计算、守卫、状态机、compaction）
- `src/entrypoint.ts`：确定性单轮管道入口（无 LLM）
- `src/cli.ts`：确定性问答 CLI（`npm run ask`）
- `src/kb-cli.ts`：KB 构建 CLI（`npm run kb:*`）
- `src/agent-host.ts` / `src/agent-tools.ts`：Agent 入口与工具封装
- `src/web-server.ts`：Web 服务（状态面板、问答 API、Agent 流式事件、artifact 文件预览）
- `web/react-src/`：当前主前端源码（React）
- `web/react-dist/`：前端打包产物（`npm run build:frontend` 生成）
- `kb/`：本地知识库目录（**本仓库不追踪**；由你本地生成/挂载）

## 快速开始

### 0) 准备报表文件（放在 `example/` 也可以）

你可以把报表文件夹直接放在仓库根目录的 `example/` 下，例如：

- `example/202401财务报表/*.xls`
- `example/2024年年报/*.xlsx`

> 重要：本项目默认用 **文件名中的期间码** 做索引。`src/kb/indexer.ts` 目前只识别以下前缀：
>
> - 月报：`YYYYMM...`（如 `202407(普光合并).xls`）
> - 年报：`YYYY13...`（如 `202413(LB1240).xls`）
>
> 如果你的文件名不含期间码（例如 `利润表.xlsx`），KB 编译阶段会把它标记为 `read_error` 并跳过。

### 1) 安装依赖

```bash
npm install
```

### 2) 构建产物（必须）

```bash
npm run build
```

> 说明：很多命令虽然会自动触发 build，但为了让“从零开始”更稳定，这里推荐先显式编译一次。

### 3) 初始化一个本地 KB 目录（可选但推荐）

```bash
npm run kb:bootstrap
```

这一步会创建/修复 KB 目录的基础结构（例如索引文件占位）。如果你已经有 `kb/`，可以跳过。

### 4) 编译 knowledgebase（核心）

根据你的报表放置位置，有两种等价方式。

#### 方式 A：把报表放在 `kb/`（默认脚本）

```bash
npm run kb:build
```

默认会把 `./kb` 作为 **source** 目录递归扫描所有 `.xls/.xlsx`，并把编译产物写回 `./kb`。

#### 方式 B：把报表放在 `example/`（从空白仓库最推荐）

先确保你已经执行过 `npm run build`，然后运行：

```bash
node dist/kb-cli.js build --kb ./kb --source ./example
```

这会把 `example/` 当作报表源目录扫描，但仍把 KB 产物写到 `./kb`（方便后续 `ask/web/agent` 统一读取）。

编译后会更新/生成：

- `kb/workbook_map.json`：工作簿结构索引（路由/定位的事实来源）
- `kb/template_registry.json`：模板族/版本注册表（用于检测模板漂移）
- `kb/index.md`：面向 LLM/人类的导航页（Markdown）
- `kb/summaries/by_file/*.md`：按文件摘要
- `kb/summaries/by_period/*.md`：按期间摘要

> 兼容说明：如果你走探索式流程（见下一小节），会生成 `workbook_map.v2.json` / `template_registry.v2.json`。运行时会自动优先加载可用的索引文件（无需手改代码）。

#### 方式 C：探索式构建（适合复杂/不规则报表）

当你的表结构非常不规则、希望先“探索再合并索引”时，可以走这一套：

```bash
# 1) 探索源目录，输出每个 workbook 的 exploration JSON
npm run kb:explore -- --kb ./kb --source ./example

# 2) 把 exploration 合并为 v2 索引
npm run kb:merge -- --kb ./kb

# 3) 产出 lint 报告，定位索引质量问题
npm run kb:lint -- --kb ./kb
```

这条链路会产出：

- `kb/explorations/*.json`：逐文件探索结果
- `kb/workbook_map.v2.json` / `kb/template_registry.v2.json`：合并后的 v2 索引
- `kb/reports/*`：lint 报告（JSON + Markdown）

### 5) 查看 KB 状态（用于排错/验收）

```bash
npm run kb:status
```

### 6) 发起一次确定性问答

```bash
npm run ask -- "在“9-分支机构利润表.xlsx”里，营业收入是多少？"
```

如需原始 JSON（便于测试/集成）：

```bash
npm run ask -- "在“9-分支机构利润表.xlsx”里，营业收入是多少？" --json
```

### 7) Agent 模式（pi-agent）

默认推荐 DeepSeek。API key 优先级：

1. `DEEPSEEK_API_KEY`
2. `DEEPSEEK_API_KEY_FILE`

示例：

```bash
export DEEPSEEK_API_KEY=your_key
npm run agent:ask -- "在“9-分支机构利润表.xlsx”里，营业收入是多少？"
```

多轮聊天：

```bash
npm run agent:chat
```

### 8) 启动 Web Demo

先确认两件事：

1. 已生成 KB（至少执行过一次 `npm run kb:build` 或 `npm run kb:merge`）  
2. 已安装依赖（`npm install`）

启动命令（会自动编译 TS + 前端）：

```bash
npm run web -- --port 3000
```

打开 `http://127.0.0.1:3000`。

Web Demo 提供两种模式：

- **确定性问答**：固定顺序调用 pipeline，展示结构化结果与 provenance
- **Agent 模式**：展示回答文本、工具执行轨迹与可展开输出

如果 KB 不在默认目录，可指定：

```bash
npm run web -- --port 3000 --kb ./kb
```

如果要启用 Agent 问答（DeepSeek）：

```bash
export DEEPSEEK_API_KEY=your_key
npm run web -- --port 3000
```

### 9) 前端联调（开发时更高效）

```bash
# 终端 1：只启动后端服务（依赖 dist）
npm run build
node dist/web-server.js --port 3000 --kb ./kb
```

```bash
# 终端 2：改了前端后单独重打包
npm run build:frontend
```

> 当前仓库没有单独的 Vite dev server 脚本；前端改动通过 `build:frontend` 写入 `web/react-dist/` 后即可被 Web 服务读取。

## 从“完全空白”跑通的最短路径（报表在 `example/`）

如果你刚 clone 仓库，且报表文件夹都已经放进了 `example/`，照抄下面这组命令即可：

```bash
npm install
npm run build
npm run kb:bootstrap
node dist/kb-cli.js build --kb ./kb --source ./example
npm run kb:status
npm run web -- --port 3000
```

然后在浏览器打开 `http://127.0.0.1:3000`，或直接用 CLI 开始问：

```bash
npm run ask -- "（你的主体）2024年7月（你的指标）是多少"
```

## knowledgebase（KB）如何生成

### 设计目标：把“遍历所有 Excel”变成“查索引再精确读证据”

KB 编译的本质是把 Excel 的**结构事实**抽出来（不依赖 LLM），让在线问答阶段可以：

- **快速路由**到候选工作簿/Sheet（不用每次扫全库）
- **稳定定位**行列锚点（表头/左轴/合并区）
- **发现模板漂移**（同一模板族结构变化 → 新版本）

源码入口与关键文件：

- `src/kb/extractor.ts`：`extractWorkbook(filePath)`  
  - 读取工作簿，按 Sheet 抽取：`header`（表头范围 + sample）、`leftAxis`（左轴语义 + 合并纵向范围）、`layoutType`（布局分类）、`keywords`（路由关键词）、合并单元格概览等
- `src/kb/indexer.ts`：`indexWorkbooks(workbookDir, kbDir)`  
  - 递归扫描 `.xls/.xlsx` → 抽结构 → 计算 `templateFingerprint` → 按模板族分配版本 → 生成 `workbook_map.json` 与 `template_registry.json` 并输出告警
- `src/kb/wiki-curator.ts`：`curateWiki()`（可选）  
  - 由 `workbook_map.json`/`template_registry.json` 构建 `fact-pack.json`，再让 LLM 写 `kb/wiki/*.md`。如果 LLM 不可用会自动降级为确定性渲染（wiki 仍会生成）。

### 编译产物是什么（以及运行时用它做什么）

- `kb/workbook_map.json`
  - **运行时用途**：路由候选、定位 sheet 结构锚点、构造 provenance（file/sheet/cell/range）
  - **包含信息**（高层）：文件列表（期间/主体语义/模板族+版本/Sheet 元数据/目录页条目等）
- `kb/template_registry.json`
  - **运行时用途**：识别“同一族报表结构是否变了”，在必要时触发回退重路由/重新定位
  - 指纹算法：`computeTemplateFingerprint()`（见 `src/kb/indexer.ts`）将 sheet 名/布局类型/表头 sample hash/合并数/左轴语义拼接后做 SHA-256，取前 12 位
- `kb/index.md` 与 `kb/summaries/*`
  - **用途**：给人读/给 LLM 导航（不是事实数据库）；数值答案仍必须走“读单元格证据”

### 生成 KB 的推荐流程（本地/服务器通用）

```bash
# 1) 把你的 Excel 放到 kb/ 下（可按任意子目录组织）
# 2) 编译（可重复执行，设计为幂等）
npm run kb:build

# 3) 查看告警/覆盖情况
npm run kb:status
```

### 复杂报表推荐流程（探索 → 合并 → 校验）

```bash
npm run kb:explore -- --kb ./kb --source ./example
npm run kb:merge -- --kb ./kb
npm run kb:lint -- --kb ./kb
npm run kb:status
```

适用场景：

- 跨 sheet 的层级表头很多、单元格合并复杂
- 需要先看 exploration 中间结果，再决定索引合并策略
- 需要 lint 报告辅助排查“为什么路由/定位不稳定”

### 可选：用 Agent 生成“KB Wiki”（面向人阅读的知识库说明/导航）

这里很多人会误解成“让 LLM 生成 knowledge base”。更准确的说法是：

- **KB 的事实索引**（`workbook_map.json` / `template_registry.json`）必须由 `kb:build` 的确定性编译生成，保证可复现与 provenance
- **Agent 参与的是 KB 的文档层**：基于上述事实索引提炼 `fact-pack.json`，再让 LLM 生成 `kb/wiki/*.md`（解释与导航），用于更好地理解“有哪些主体/期间/模板/Sheet/关键词可以问”

实现见 `src/kb/wiki-curator.ts`（`curateWiki()`）：LLM 调用失败会自动降级为确定性模板渲染，保证 `kb/wiki/` 始终可用。

```bash
npm run kb:curate
```

如果只想生成“确定性兜底 wiki”，不调用 LLM：

```bash
npm run kb:curate:dry
```

输出：

- `kb/wiki/fact-pack.json`：给 LLM/Agent 的结构化事实包（限制幻觉）
- `kb/wiki/README.md` / `entities.md` / `templates.md` / `metrics.md` / `demo-playbook.md`

这些产物在哪里使用？

- **你自己阅读/团队协作**：把 `kb/wiki/` 当作“这套报表库怎么问”的说明书
- **Agent 问答编排（可选增强）**：在你自定义 Agent prompt / Web Demo 文案时引用 wiki，帮助提出更稳定的问题与口径

> 注意：wiki 负责“解释与导航”，不承担数值事实来源；**数值必须由 runtime 读取单元格并输出 provenance**。

## 问数的状态机（为什么要做成状态机）

项目把“问数”实现为一个 **严格状态机**，核心目的不是“让它能回答”，而是“让它不乱答”：

- **禁止跳步**：不能跳过歧义检查直接读数，也不能跳过校验直接终答
- **允许回退**：定位失败 → 回退路由；证据不足 → 回退定位；校验发现错表 → 回退路由
- **允许阻塞澄清**：在关键阶段发现高风险歧义时，必须先问用户再继续

实现位置：`src/runtime/state-machine.ts`（`ReportStateMachine` + `ALLOWED_TRANSITIONS`）

### 主状态（AgentMainState）

按主路径依次为：

- `WAIT_USER`
- `NORMALIZE_QUERY`
- `ROUTE_CANDIDATES`
- `CHECK_AMBIGUITY`
- `WAIT_CLARIFICATION`（可能出现 0..n 次）
- `LOCATE_STRUCTURE`
- `READ_EVIDENCE`
- `COMPUTE_RESULT`
- `VERIFY_RESULT`
- `FINAL_ANSWER`
- `FAILED`（任意状态可进入；超过自动重试上限）

### 允许转移（核心约束）

状态机把合法转移写死在 `ALLOWED_TRANSITIONS`，并用 `transition(condition)` 统一推进。几个关键的“回退/阻塞”分支：

- `CHECK_AMBIGUITY → WAIT_CLARIFICATION`：存在阻塞歧义（期间/主体/口径不明确）
- `LOCATE_STRUCTURE → ROUTE_CANDIDATES`：sheet 不匹配（回退重路由，`retryCount++`）
- `READ_EVIDENCE → LOCATE_STRUCTURE`：证据不足（回退继续定位，`retryCount++`）
- `VERIFY_RESULT → ROUTE_CANDIDATES/LOCATE_STRUCTURE/WAIT_CLARIFICATION`：按错误类型决定回退方向

自动重试上限：`maxAutoRetry = 3`（见 `TurnState.runtimeMeta`）。

### “守卫”做了什么（避免错读/错算/错答）

守卫与终答校验实现于 `src/runtime/guards.ts`：

- **读数前守卫** `guardBeforeRead()`  
  - 例如：用户只说“2024年”但没说明年报还是月报（年-only period）→ 阻塞澄清
  - 例如：主体文本过短/纯数字（可能对应多个口径）→ 阻塞澄清
- **计算前守卫** `guardBeforeCompute()`  
  - 在读数前守卫基础上，额外拦截同比 slot 混比（`12` 月报 vs `13` 年报）
- **终答校验** `verifyFinalAnswer()`  
  - provenance 完整性（必须有 file + sheet + cell/range）
  - 同比 slot 一致性（禁止 12/13 混比）
  - 主体 scope 已确认
  - 无未解决阻塞歧义残留

### 可观测性：如何看到每一步在干什么

`ReportStateMachine` 构造时支持 `onStateChange(old, next, condition, turn)` 回调；你可以在 CLI/Web/Agent Host 层把它接到日志/事件流里，用于：

- UI 展示当前阶段（“正在定位/正在读取证据/正在校验…”）
- 记录回退次数与原因（用于调规则/做回归）

## 部署到服务器（Node / Docker）

两种方式都建议把 `kb/` 作为独立数据目录管理（挂载卷），与代码发布解耦。

### 方案 A：Node 直跑

```bash
node -v
# 建议 >= 20
```

```bash
cd /srv/report-kb-agent/app
npm ci
npm run build
```

```bash
export HOST=0.0.0.0
export PORT=3000
export KB_DIR=/srv/report-kb-agent/kb
export DEEPSEEK_API_KEY=your_deepseek_key
node dist/web-server.js
```

### 方案 B：Docker 容器化

仓库根目录提供 `Dockerfile`。镜像默认不打包 `kb/`，运行时请挂载：

```bash
docker build -t report-kb-agent:latest .
docker run -d \
  --name report-kb-agent \
  -p 3000:3000 \
  -e HOST=0.0.0.0 \
  -e PORT=3000 \
  -e KB_DIR=/data/kb \
  -e DEEPSEEK_API_KEY=your_deepseek_key \
  -v /srv/report-kb-agent/kb:/data/kb \
  report-kb-agent:latest
```

## 安全与开源发布建议

- 不要提交任何私有报表：`kb/` 已加入 `.gitignore`
- 不要把 API key 写进仓库：用环境变量（`DEEPSEEK_API_KEY` / `DEEPSEEK_API_KEY_FILE`）
- 如果你要放一个公开可跑的 demo，建议提供：
  - `kb.sample/`：脱敏的小样本（可选）
  - `scripts/`：一键下载/生成 sample KB 的脚本（可选）

## 测试

```bash
npm run check
```
