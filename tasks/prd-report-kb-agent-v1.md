# PRD: Excel 报表知识库问答 Agent V1

## 1. 介绍 / 概述

本项目旨在基于当前工作目录中的 `pi-mono` 与 `OpenKB` 两个参考项目，建设一个**仅面向 Excel 财务报表问答**的后端型智能体系统。该系统的设计基线已在 `/Users/jiaqiuxuan/000-workFiles/归档/1工作相关文件/2信息技术研究所/002-CL-材料工作/2026年材料/2026年4月15日 智能问数尝试/xlsx_agent/docs/报表知识库与渐进式Agent设计.md` 中定义。

V1 的核心方向不是先做 UI，而是先做一个**接近生产思路的、可验证的 backend/runtime MVP**，跑通以下闭环：

1. 将 Excel 报表目录编译为可导航的知识库索引；
2. 使用 `pi-agent` 作为运行时内核；
3. 参考 `pi-coding-agent` 的状态机、会话、工具定义、compaction 组织方式；
4. 参考 `OpenKB` 的编译式知识库思路，采用 `index.md + workbook_map.json + summaries + template_registry` 的渐进式加载方案；
5. 对单点取数、聚合、同比问题给出**精确数值 + 单元格级来源**；
6. 在期间、主体、指标或口径不明确时，必须先澄清，不得直接猜测给值。

该系统解决的问题是：当前财务 Excel 报表问答容易发生**误路由、误取数、误同比、不可追溯**，缺少一个可验证、可回归、能沉淀知识结构的 Agent runtime。

---

## 2. 目标

- 构建一个仅面向 Excel 报表问答的 V1 backend/runtime，不包含 Web UI。
- 支持离线索引编译，产出 `index.md`、`workbook_map.json`、`summaries/`、`template_registry.json` 等核心产物。
- 支持 4 个核心工具：`route_report_query`、`inspect_sheet_structure`、`read_sheet_cells`、`compute_report_metric`。
- 支持强状态机执行链路：`路由 -> 歧义检查 -> 结构定位 -> 证据读取 -> 程序计算 -> 校验 -> 终答`。
- 对单点取数、聚合、同比问题返回**精确值**，不允许数值近似。
- 对最终回答默认返回**单元格级 provenance**，至少包含 `file/sheet/cell(or range)`。
- 对必须澄清的问题，系统必须在终答前主动提出澄清。
- 建立首版 10 题本地回归机制，覆盖单点取数、聚合/同比、澄清三类问题。

---

## 3. User Stories

### US-001: 编译 Excel 报表目录为知识库索引
**描述：** 作为系统维护者，我想把指定的 Excel 报表目录编译成知识库索引，以便运行时先导航再取数，而不是每次直接暴力读表。

**Acceptance Criteria：**
- [ ] 对指定的 Excel 报表根目录执行一次索引编译后，会在目标知识库目录生成 `index.md`、`workbook_map.json`、`summaries/` 和 `template_registry.json`。
- [ ] `workbook_map.json` 中至少包含每个工作簿的文件标识、路径、期间语义、主体语义、sheet 列表、模板族与模板版本信息。
- [ ] 对同一模板族的不同期次文件，编译结果中能看到 `templateFingerprint` 和 `templateVersion`，而不是只保留文件名。
- [ ] 对 `xlsx` 与 `xls` 文件，编译过程都能输出结构层信息；对于确实无法提取的字段，结果中要显式标记 `unknown` 或 warning，而不是静默缺失。
- [ ] 编译结束后会输出一份 lint / warnings 结果，能看出缺 sheet、空 sheet、模板漂移或路径异常等问题。
- [ ] 本地运行编译脚本时进程正常退出，无未处理异常。
- [ ] Typecheck 通过。

### US-002: 将自然语言问题路由到候选工作簿与 Sheet
**描述：** 作为财务/业务分析人员，我希望系统先正确找到目标工作簿和 Sheet，以便后续取数不会走错表。

**Acceptance Criteria：**
- [ ] 给定一个包含主体、期间、指标的自然语言问题，系统会先调用 `route_report_query`，并返回最多 3 个 workbook/sheet 候选。
- [ ] 路由结果中能看到 `workbookId`、`sheetId`、`sheetName`、`templateVersion`、`score` 和 `reason`。
- [ ] 当 `periodText` 与 `periodSlot` 冲突时，结果中会返回明确 warning，而不是静默选择其中一个。
- [ ] 当问题本身存在期间、主体、指标或口径歧义时，路由结果会带 `ambiguity` 维度，而不是伪装成高置信度唯一路由。
- [ ] 在本地开发环境中，路由能力可被 runtime 真实调用，并返回结构化结果，不是 mock 文本。
- [ ] Typecheck 通过。

### US-003: 对高风险歧义先澄清后执行
**描述：** 作为财务/业务分析人员，我希望系统在期间、主体、指标或口径不明确时先问清楚，以便避免拿错数。

**Acceptance Criteria：**
- [ ] 当用户只说“2024年”而未明确年报/月报时，系统不会进入取数，而是先提出澄清问题。
- [ ] 当用户只说“5160”或“普光”且主体层级/口径会影响结果时，系统不会自动汇总或自动选择单体，而是先提出澄清问题。
- [ ] 当用户请求同比，但比较对象不满足同 slot 要求时，系统不会计算结果，而是先提示冲突或要求澄清。
- [ ] 澄清问题只聚焦当前最关键的一个阻塞点，不一次性抛出多个开放性问题。
- [ ] 用户补充澄清答案后，系统会继续当前轮次，而不是丢失之前已经确认的上下文。
- [ ] 对 10 题回归中的澄清类样例，系统在输出最终值之前都会先给出澄清动作。
- [ ] Typecheck 通过。

### US-004: 在目标 Sheet 中定位期间列、指标行与目标交叉点
**描述：** 作为系统维护者，我希望系统先定位结构坐标，再读单元格值，以便减少误取数。

**Acceptance Criteria：**
- [ ] 给定已选中的 workbook/sheet 和查询槽位后，系统会调用 `inspect_sheet_structure` 返回 `periodAnchor`、`metricAnchor`、`entityAnchor` 和 `intersectionCandidates`。
- [ ] 结果中包含 `confidence`，而不是只返回一个未经解释的目标 cell。
- [ ] 结果中包含最少量结构证据，如表头行、左轴行或合并区摘要，便于排查定位逻辑。
- [ ] 当最高置信度候选低于预设阈值时，runtime 不会直接继续读值，而会回退重试或转澄清。
- [ ] 在本地开发环境中，该定位工具可以被 runtime 实际调用并返回结构化结果。
- [ ] Typecheck 通过。

### US-005: 读取单元格级证据并返回 provenance
**描述：** 作为财务/业务分析人员，我希望系统读取数值时同时返回来源单元格和相关元数据，以便我能核对结果。

**Acceptance Criteria：**
- [ ] 系统调用 `read_sheet_cells` 读取单格或小范围时，返回结果中包含 `filePath`、`sheetName`、`cell` 或 `range`。
- [ ] 每条 evidence 至少包含 `rawValue`、`displayValue`，并在可用时包含 `formula`。
- [ ] 当读取结果涉及合并单元格时，返回结果中会包含 `mergedContext` 或等价信息，便于解释逻辑左上角来源。
- [ ] 如果返回的是 `range`，结果中可以追溯到范围内每个实际单元格坐标，而不是只返回裸二维值数组。
- [ ] 缺失 `file/sheet/cell|range` 的读取结果会被 runtime 判定为无效 evidence，不会进入最终回答。
- [ ] 在本地开发环境中，运行时可以真实读取本地 Excel 文件并返回结构化 evidence，不是 mock 结果。
- [ ] Typecheck 通过。

### US-006: 对 evidence 执行确定性单点/聚合/同比计算
**描述：** 作为财务/业务分析人员，我希望系统对取到的证据做确定性计算，以便单点、求和、差值、同比结果都可复核。

**Acceptance Criteria：**
- [ ] 系统使用 `compute_report_metric` 处理 `single_point`、`sum`、`diff`、`yoy`、`ratio` 五类操作。
- [ ] `single_point` 也会统一转换为 `computedResult`，而不是绕过计算层直接终答。
- [ ] 计算结果同时包含 `rawValue`、`displayValue`、`formulaText`、`inputEvidenceIds`。
- [ ] 当开启 `sameSlotGuard` 时，如果同比输入不是同 slot，计算不会返回成功结果。
- [ ] 结果中会明确记录 `roundingApplied`，便于区分展示格式化与真实比对值。
- [ ] 对本地开发环境中的真实 evidence 输入，计算输出可被回归脚本直接消费。
- [ ] Typecheck 通过。

### US-007: 在终答前执行强校验并拒绝无来源结果
**描述：** 作为财务/业务分析人员，我希望系统在回答前做强校验，以便没有来源、口径冲突或计算链不完整时不会直接给值。

**Acceptance Criteria：**
- [ ] 当结果缺少 provenance 时，系统不会输出最终值，而是回退定位、回退路由，或明确提示证据不足。
- [ ] 当同比输入不是同 slot 时，系统不会输出同比数值。
- [ ] 当主体口径或指标口径不一致时，系统不会输出最终值。
- [ ] 校验结果中能区分 `missing_provenance`、`slot_mismatch`、`scope_mismatch`、`metric_mismatch` 等错误类型。
- [ ] 最终成功回答中至少包含一条来源摘要，指向 `file/sheet/cell|range`。
- [ ] Typecheck 通过。

### US-008: 通过结构化 compaction 保持长会话稳定性
**描述：** 作为系统维护者，我希望长会话压缩后仍保留关键结构化状态，以便系统继续问答时不丢失已确认口径和关键证据。

**Acceptance Criteria：**
- [ ] 当会话触发 compaction 时，系统会生成 `TurnCompactionSnapshot`，而不是只保留自然语言摘要。
- [ ] snapshot 中至少保留当前状态、标准化查询、确认状态、blocking ambiguities、选中的 route、选中的 structure、evidence 摘要、computedResult 摘要和 verification 状态。
- [ ] compaction 之后，runtime 仍能根据结构化 snapshot 继续后续状态推进，而不是重新从用户原始问题做全量推断。
- [ ] `transformContext` 可以把 snapshot 转换为模型可读的短文本，但 runtime 自身优先消费结构化对象。
- [ ] 本地运行长会话压缩流程时不会因为缺失关键字段导致后续 guard 误判。
- [ ] Typecheck 通过。

### US-009: 建立 10 题精确回归与失败归因机制
**描述：** 作为产品/研发团队成员，我希望用一组固定题库持续回归系统，以便知道修改是否影响正确率和可追溯性。

**Acceptance Criteria：**
- [ ] 本地存在一组 10 题回归集，覆盖至少：单点取数、聚合/同比、澄清三类问题。
- [ ] 每次回归会输出每题的 `pass/fail`、失败原因分类和实际/期望差异。
- [ ] 对数值类题目，判分标准使用精确相等，而不是允许误差范围。
- [ ] 对结果类题目，回归脚本会校验 `file/sheet/cell|range` 是否完整。
- [ ] 对澄清类题目，回归脚本会校验系统是否先澄清后终答。
- [ ] 在本地开发环境中，执行一次完整回归后会生成结构化报告，便于对比上次运行结果。
- [ ] Typecheck 通过。

### US-010: 跑通无 UI 的端到端最小闭环
**描述：** 作为财务/业务分析人员，我希望即使没有 Web UI，系统也能通过 CLI 或脚本方式完成一次真实问答闭环，以便团队先验证核心能力。

**Acceptance Criteria：**
- [ ] 通过一个本地命令或脚本输入自然语言问题后，系统能够真实执行：路由、澄清判定、结构定位、证据读取、确定性计算、校验与最终回答。
- [ ] 对单点取数问题，输出中包含结论值和至少一条 cell 级来源。
- [ ] 对同比问题，输出中包含结果值、对比链路和同 slot 校验结果。
- [ ] 对必须澄清的问题，系统在未收到澄清答案前不会输出最终值。
- [ ] 在同一运行流程中，前述请求链路都可真实到达本地工具逻辑，不是静态 mock。
- [ ] 运行结束后无未处理异常，且输出可被日志或回归脚本记录。
- [ ] Typecheck 通过。

---

## 4. Functional Requirements

- FR-1: 系统必须支持对指定 Excel 报表目录执行离线索引编译。
- FR-2: 系统必须产出 `index.md`、`workbook_map.json`、`summaries/`、`template_registry.json` 等知识库产物。
- FR-3: 系统必须将 `YYYY01..YYYY12` 识别为月报，将 `YYYY13` 识别为年报。
- FR-4: 当用户明确表达“YYYY年全年”时，系统必须按 `YYYY13` 处理。
- FR-5: 当用户只表达“YYYY年”且未说明年报/月报口径时，系统必须先澄清。
- FR-6: 系统必须支持 `route_report_query`，返回最多 3 个工作簿/Sheet 候选。
- FR-7: 系统必须支持 `inspect_sheet_structure`，返回 anchors 和交叉点候选。
- FR-8: 系统必须支持 `read_sheet_cells`，返回 `rawValue/displayValue/formula/provenance`。
- FR-9: 系统必须支持 `compute_report_metric`，处理 `single_point/sum/diff/yoy/ratio`。
- FR-10: 系统必须在同比计算时执行同 slot 校验，禁止 `12 ↔ 13` 混比。
- FR-11: 系统必须在主体层级不明确且会影响结果时先澄清，禁止默认自动汇总。
- FR-12: 系统必须在最终回答中提供至少 `file/sheet/cell(or range)` 级来源。
- FR-13: 若结果缺少 provenance，系统必须拒绝直接终答。
- FR-14: 系统必须采用状态机推进执行，至少包含路由、歧义检查、结构定位、证据读取、计算、校验、终答等状态。
- FR-15: 系统必须支持 `TurnState` 与 `SessionState`，并将跨轮确认信息与本轮临时状态分离。
- FR-16: 系统必须在长会话中输出 `TurnCompactionSnapshot`，保留关键结构化状态。
- FR-17: 系统必须建立首版 10 题回归机制，验证数值精确性、来源完整性和澄清行为。
- FR-18: 系统必须先聚焦 Excel 报表问答，不要求兼容通用 PDF/Word 问答。

---

## 5. Non-Goals（超出范围）

- 不包含 Web UI、管理后台或面向终端用户的前端页面。
- 不包含通用文档问答平台能力，不覆盖 PDF、Word、Markdown 的统一问答入口。
- 不包含向量数据库方案；V1 采用编译式知识库和结构化导航思路。
- 不包含自动父子主体汇总逻辑，除非业务口径已明确确认。
- 不包含模糊数值匹配、近似计算或容错分值比对。
- 不包含生产部署、权限体系、审计平台或多租户管理。
- 不包含超出 10 题回归范围的大规模评测体系扩展。

---

## 6. Design Considerations

- V1 为 backend-only，因此设计重点放在**返回结构稳定、可追溯、可回归**，而不是交互界面美观。
- 为未来 UI 预留双层回答结构：
  - 简版：结论值 + 简版来源；
  - 详版：完整 provenance、输入链、公式、warnings。
- 如果后续增加 CLI 或 Web UI，建议直接复用同一套 `TurnState`、工具结果 `details` 和 runtime events。
- 回答默认应面向普通业务人员可读，但详细来源应便于研发/产品/财务共同核对。

---

## 7. Technical Considerations

- 运行时核心建议基于 `pi-mono/packages/agent` 中的 `Agent` 能力，重点使用：
  - `transformContext`
  - `convertToLlm`
  - `beforeToolCall`
  - `afterToolCall`
  - `tool_execution_update`
- 工程组织建议大量参考 `pi-mono/packages/coding-agent`，尤其是：
  - `ToolDefinition` 的定义方式
  - session / tree / compaction 的组织方式
  - 工具结果短 `content` + 长 `details` 的模式
- 知识库编译侧建议参考 `OpenKB` 的编译式 wiki 思路，但本项目不直接照搬文档问答逻辑，而是聚焦 Excel：
  - `index.md` 负责库级导航
  - `workbook_map.json` 负责机器可读索引
  - `summaries/` 负责 Sheet / 文件摘要
  - `template_registry.json` 负责模板漂移治理
- 技术实现需要同时兼容 `xlsx` 和 `xls` 报表读取。
- 结构定位必须优先利用表头、多行 header、左轴、合并区和模板版本，而不是只靠 sheet 名猜测。
- 评测脚本应直接消费结构化结果，而不是只比对自然语言回答。
- 建议将 runtime 设计为“状态机 + 4 工具 + 结构化快照”的最小闭环，避免首版过度引入额外工具。

---

## 8. Success Metrics

- 10 题首版回归集中，数值类题目达到 100% 精确相等通过。
- 10 题首版回归集中，终答类题目的 provenance 完整率达到 100%。
- 10 题首版回归集中，澄清类题目达到 100% “先澄清后终答”。
- 单点取数、聚合、同比三类问题都至少有 1 个端到端成功闭环样例。
- 任一成功终答都能追溯到 `file/sheet/cell(or range)`，不得出现“只给值不给来源”的通过样例。
- 长会话压缩后，系统仍能继续后续执行，不因丢失关键状态而重跑偏。

---

## 9. Open Questions

- V1 的无 UI 入口最终采用 CLI 命令、Node 脚本，还是 HTTP API 形式？
- `xls` 报表的读取管道最终采用何种库或预转换策略最稳？
- 指标标准名（如“利润”“净利润”“利润总额”）的 alias 治理边界是否在 V1 就要收口？
- `templateVersion` 的生成规则是否需要人工 review 流程介入，还是先自动生成后再人工复核？
- 10 题回归集具体取哪 10 题，是否要强制覆盖 2 个澄清题、4 个单点题、4 个聚合/同比题？
- V1 是否需要输出单独的 machine-readable answer envelope，供未来 UI/服务层直接消费？

