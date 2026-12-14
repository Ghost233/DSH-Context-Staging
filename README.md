# DSH Context Staging

给已读的工具输出或已形成结论的 PTC 阶段建立卡片。一个阶段可以选中多个不连续区间。后续请求用卡片替换原位置的已收起内容。按 ID 可回读当时的展示文本、宿主截断提示和阶段的外层调用。

## 使用

在 DSH 0.3.0-rc.1 的插件管理器中添加这个包目录，或在目标 profile 中离线安装本地目录。

```sh
dsh plugin --profile headless add "link:$PWD" --offline --ignore-scripts
```

1. 正常使用工具。当后续模型步骤已收到这份结果并形成结论时，调用 `context_staging_stage`，传入 `conclusion`。省略 `sourceSeq` 会选当前插件实例观察到的最后一份成功纯文本工具结果。指定 `sourceSeq` 可精确选择某条会话结果事件。
2. 用返回的 `id` 调用 `context_staging_read`。PTC 中直接 `inspect(await tools.context_staging_read({ id }))` 可沿用宿主原有输出渲染和截断规则。

默认开启，SQLite 写在 `DSH_HOME/storages/context-staging/snapshots.sqlite`。压缩用 `enabled` 控制，自动召回用独立的 `autoRecall` 控制；把 `enabled` 设为 `false` 可停止新替换，保留按 ID 回读，`autoRecall` 仍可单独工作。配置覆盖整行 `config` 时，请同时保留 `snapshotPath`。插件从本次启用开始观察新结果，回读按当前会话隔离。已保存内容来自最终工具结果的纯文本块，保留块边界和空白。

插件先把卡片和恢复依据写入 SQLite，再通过公开的 `Session.append()` 原位替换单个 `tool/result`。原事件与展示投影逐块一致时，保存该会话的原事件序号和内容校验值。投影与原事件不同时，保存实际被替换的文本块。原有 SQLite 快照仍可直接读取。回读使用当前会话内的记录，定点核对原事件和内容校验值。官方 Spill 预览按展示内容恢复，外置全文仍由宿主管理。

替换沿用原调用 ID、结果元数据和 DSH 的 `compaction/prune` 计量。保存失败时请求继续包含原结果。回读会作为新的工具输出进入模型上下文。SQLite 记录先于替换提交，若宿主拒绝提交，已写入记录仍可留在数据库中。

### PTC 阶段

用 `context_staging_phase({ action: "mark" })` 提前登记起点，或提交时通过 `startSeq` 和可选的 `endSeq` 指定包含端点的 Session 事件区间。默认末尾在最近一次已提交助手消息之前。首次提交未给起点时，从当前插件实例在本会话观察到的第一个事件起算。后续默认接在上一次收起的末尾。登记只在当前插件实例内有效。

结论固定后，通过 `context_staging_phase({ action: "submit", conclusion, retainSeqs })` 提交。结论应包含仍有效的约束、重要操作事实及未决事项。`retainSeqs` 使用模型可见的外层 Session 事件序号，命中某条调用或结果时保留整组。明确无需额外保留时传 `[]`。保留界面或工具日志里的副作用证据时，请同时在结论中注明该操作及对应事件。

若同一阶段穿插了其他任务，用 `ranges` 提交各个已确认区间。每段提供 `startSeq` 和 `endSeq`，包含两端。区间必须互不重叠，并与单段参数 `startSeq`、`endSeq` 互斥。每组调用和结果必须在一个区间内配对，`retainSeqs` 也必须落在所选区间内。宿主替换过的区间整体跳过，其余合格区间照常提交。

```js
context_staging_phase({
  action: "submit",
  ranges: [{ startSeq: 20, endSeq: 24 }, { startSeq: 38, endSeq: 42 }],
  conclusion: "两段调查均已完成。",
  retainSeqs: [],
})
```

阶段工具返回 `registered`、`committed` 或 `skipped`。`registered` 的 `pending` 列出本次登记区间，`estimatedSaved` 是本会话待处理阶段累计的预计净节省量。达到 `threshold` 后复核当前请求中的源区间，再用一次 Session 批量替换提交仍有效的阶段。`committed` 列出整批已替换区间及卡片 ID。每个阶段拥有自己的结论和卡片。一阶段含多个区间时，较早位置显示同一 ID 的引用，完整结论出现一次。

门槛按宿主报告的有效模型窗口计算，默认取 5% 向上取整并限制在 2,000 到 8,000 Token。可在插件 `config` 调整 `batchRatio`、`batchMinTokens`、`batchMaxTokens`。缺少窗口值时先登记，等待后续有容量信息的提交。待处理阶段保存在本次会话的运行内存中。

预计净节省量使用 DSH Token 计量，按可见原件减去卡片、引用与回读说明。要求保留的组继续留在原位。已登记的调用组归属首次登记的阶段，重叠的后续提交只计其余合格组。宿主替换已登记阶段的任一源事件，或后续提交明确要求保留其中的原件时，撤销该阶段的计量。提交前还会复核源事件位置和当前投影。

需要继续使用某段原文时，在提交中加入 `retain`。例如 `retain: [{ sourceSeq: 42, block: 1, startLine: 3, endLine: 5 }]` 选择工具结果事件 42 的第 1 个展示文本块内第 3 至 5 行。块号和行号从 1 开始，行号在每块重新计数，包含端点。省略两个行号可保留整块。片段保留输入中的空白和换行，与结论和卡片 ID 一起进入同一条消息。每段注明 Session 事件号、展示坐标和整份展示内容的 SHA-256。原输出转换后，展示行号只对应转换后的块。

当坐标越界、结果来源无法确认或组内有 `retainSeqs` 指定的整组保留时，相关原交互继续留在请求中。独立的合格区间仍可提交。重复和重叠的选择在同一展示块内合并。可识别的宿主省略和截断提示随片段保留。断开的片段各有自己的坐标。

完整回读如果被宿主的预算再次截断，使用 `context_staging_read({ id, selection: { sourceSeq: 42, block: 1, startLine: 3, endLine: 5 } })` 缩小范围。单份输出卡片可省略 `sourceSeq`，阶段卡片用它定位原工具结果。范围回读会标明本次只请求了部分展示内容。宿主继续负责工具输出预算，回读内容来自原 Session 记录或保存的展示副本。

阶段提交以同一助手消息发起的全部 `run_code` 调用和对应外层结果为一组。配对不完整、结果失败、原文要求保留、宿主已经改变原位置，或调用消息含有普通助手正文时，保留整组。用户消息、有效约束和附加上下文仍由宿主处理。阶段提交只使用 Session 事件引用或必要展示副本及公开的批量 `Session.append()`。回读保留文本块与空白，并用事件序号标注调用及结果。PTC 执行环境、嵌套工具返回值、分发记录和原生压缩流程继续由 DSH 管理。

### 原生压力与历史接续

有已登记阶段时，插件在宿主处理本步的压力后，按有效原生触发点的 `nativePressureRatio` 检查，默认为 `0.8`。有效触发点包括路由专属覆盖、生成 Token 预留和宿主余量。达到这个比例且低于原生触发点时，复核并提交合格阶段。持续高占用只触发一次候选复核，观测到回落或宿主完成摘要后可再次触发。缺少有效路由或预算时，原生流程继续处理。

宿主替换覆盖的候选会退出待处理集合。原生摘要完成后，如果会话有已保存的卡片，下一步追加一条简短查询提示。用历史卡片 ID 调用 `context_staging_read` 可继续回读。

### 自然结束时复用结论

用 `context_staging_phase({ action: "record", ranges, conclusion })` 登记已有明确结论。`ranges` 只能列出已读、归属明确且允许收起的区间。未填写 `retainSeqs` 时，只检查这些区间。显式传 `retainSeqs` 时，也可用 `startSeq` 和 `endSeq` 指定闭区间。`[]` 表示无需额外保留组，用户消息和失败结果依旧保留。仍有效的约束、重要操作事实及必要证据须继续留在原上下文，或逐项记入结论。

登记返回 `registered`。插件在该轮正常结束后确认区间仍在请求中，然后复用阶段提交及其净收益门槛。`retain`、`task` 和 `carry` 按主动提交的规则处理。中断、失败或收到新用户消息会放弃该轮未提交的记录。独立的未决材料仍可继续调查。自动检查不推断助手正文或宿主省略通知的含义，也无需额外模型请求。`autoStage: false` 可单独关闭这个行为，主动提交与回读仍可用。

### 合并卡片

为同一任务提交单份输出卡片或阶段卡片时，可以传 `task`。用 `carry` 逐条写入仍有效的约束、失败事实、适用条件、未完成工作和验证缺口。父卡片逐字继承这些条目，重复条目只保留一次。合并旧结论前，用 `view: "card"` 查阅子卡；若旧结论正文含有尚未登记的保留事实，在合并时一并传入 `carry`。

```js
const { candidates } = await tools.context_staging_merge({ action: "recommend", task: "调查 A" })
// 查阅候选后明确选择；也可以跳过推荐，直接提供同一任务的 ID。
const { id, children, skipped } = await tools.context_staging_merge({
  action: "submit",
  childIds: [selectedA, selectedB],
  conclusion: "已定位并验证修复。",
  carry: ["尚未在生产环境验证。"],
})
```

推荐只返回当前会话中该任务仍可合并的 ID。提交会逐张复核当前请求中的位置，跳过宿主已经替换的卡片并返回原因。至少两张合格子卡且父卡片能节省上下文时才提交。父正文出现在最后一张选中卡片的位置，较早的选中位置留下父卡片引用，未选消息保留原位置。可以直接确认没有 `task` 的卡片，提交方须先确认它们属于同一任务。已有任务名不同的卡片不能合并。引入位置元数据前保存的卡片仍可按原 ID 回读。

使用 `context_staging_read({ id, view: "card" })` 查看父卡片及其直接子卡片 ID，按需要逐个查看下层。对有原始证据的卡片使用 `view: "evidence"` 或省略 `view`。回读只读取指定卡片或其证据，恢复后得到的工具结果也可在新阶段收起。

### 复查旧快照

使用原生工具重新读取来源。确认同源并读完结果后，传旧卡 ID 和当前结果的 Session 事件号给 `context_staging_review({ id, currentSeq })`。阶段卡还需传旧结果事件号 `sourceSeq`。合并卡请选取有对应证据的子卡。来源身份不确定、原生读取失败或临时资料过期时，省略 `currentSeq`，复核会明确返回 `unverified`。

`unchanged` 表示已展示的证据一致，可继续使用原卡。`changed` 指出第一处展示差异，旧结论保持原样。复核只比较当时的展示快照和本次已经读到的展示结果。官方预览中的临时定位符可轮换，省略内容和临时全文的状态仍未核实。

复核确认需要纠正旧结论时，用相同的事件号再次调用，加入 `correction: { conclusion, change }`，写下更新后的结论和修改依据。返回的 `correctionId` 可单独回读。旧卡的正文和证据原样返回，并附一条指向最新明确纠正的提示。普通引用和父卡阅读按各自的卡片内容显示。

### 会话内检索

用 `context_staging_search({ query })` 在当前会话的插件卡片中查找，中文按连续字词匹配，其他语言不区分大小写并支持词前缀。传 `id` 或直接把卡片 ID 作为 `query` 可精确定位。只索引当前会话的卡片结论、任务和继承事实，不索引原始工具输出或历史快照；查原始文件内容继续使用宿主原生工具。

可用条件包括 `type`（`stage`、`phase`、`parent`、`correction`）、`source`（`tool`、`phase`、`merge`、`review`）、`task`、`sourceSeq`、`from`/`to`（ISO 8601 或毫秒时间戳，包含边界）、`updated`（是否已有确认纠正）、`corrects`（纠正目标卡 ID）以及 `reference` 与 `referenceDirection`（`any`、`referencing`、`referenced`）。条件可与 `query` 组合。

每条线索先返回 ID、类型、标题、简要结论、创建时间、简短归属路径 `path`（从最高层父卡到本卡）及引用关系；`related` 列出因跨层继承内容重复而合并的卡片 ID，子卡独有结论仍单独命中。检索不会展开卡片证据。

默认每页最多 5 条且整个回执估算不超过 1,000 Token；可用 `page`、`pageSize`、`offset` 和 `maxTokens` 调整或请求更少。Token 预算不足时返回 `truncatedByTokens`、`hasMore` 和 `nextOffset`，沿 `nextOffset` 继续可无遗漏读取。插件配置 `searchPageSize`、`searchTokenBudget` 可改默认值。

索引与卡片保存在同一插件 SQLite 中，使用 FTS5。写入卡片失败不会阻断暂存；索引表缺失、损坏或插件停用时，仍可按 ID 回读卡片和证据，关键词检索降级为仅扫描当前会话已有卡片元数据，并在下次打开或检索时重建缺失索引。关闭压缩后检索与浏览仍可用。

### 限时自动召回与折叠提示

插件的 `autoRecall` 默认开启，是独立于压缩的开关。每条有检索意义的新用户消息到达时，插件只在当前会话卡片中查找相关线索；单独的短确认（如“继续”“好的”“ok”）以及工具续步、PTC 步骤和插件注入消息都不触发。同一轮内已注入的卡片和同一条消息不会重复召回；新的一轮可以再次召回同一张卡片。

线索只包含卡片 ID、类型、标题和简要结论，不展开证据、不读取或打开官方定位符、不自动调用任何工具。模型需要时再用 `context_staging_read` 按 ID 回读。相关度按用户消息关键词与卡片任务、结论和继承事实的重合度判断，默认至少达到 0.3 且多词消息至少命中两个词。默认最多 3 条，整条提示（含提示头）估算合计不超过 200 Token；预算不足时少给线索，连一条也放不下则不注入。

提示默认折叠语义由消息来源携带：`source` 为 `{ kind: 'context-staging', recall: { collapsed: true, silent, count, usedTokens, clues } }`，正文首行显示线索数量和占用 Token。客户端可据此折叠展示；`recallSilent: true` 时 `silent` 为 `true`，模型仍收到精简线索，与关闭 `autoRecall` 不同。

关键词查询与可选的本地语义查询并行启动，共用可调预算 `recallTimeoutMs`（默认 300 ms）。部分查询超时或失败时使用已完成结果；全部没有结果时跳过，不延长本轮等待，迟到的结果不会在之后注入。每个会话按查询来源记录连续失败：连续 2 次失败后该来源冷却 `recallCooldownMs`（默认 30,000 ms），冷却只跳过该来源，嵌入离线时关键词召回继续工作；冷却状态保存在插件 SQLite 中，重开同一会话仍生效。`recallFailureThreshold` 可调连续失败次数。

提供 `embeddingBaseUrl` 和 `embeddingModel` 时，语义查询只接受本机回环地址，只向本地服务的 `/embeddings` 发请求；非回环地址会被忽略，不会回退到在线服务。存在已建立的本会话向量索引时按余弦距离不超过 0.4 的结果补充线索。未配置或本地服务不可用时只使用关键词结果。

压缩与召回开关都支持全局默认值和 `workspaceOverrides` 按工作区规范绝对路径逐项覆盖；未提供的项继承全局值。可调项包括 `autoRecall`、`recallTimeoutMs`、`recallMaxResults`、`recallTokenBudget`、`recallMinScore`、`recallCooldownMs`、`recallFailureThreshold`、`recallSilent`。

```yaml
- id: context-staging
  config:
    enabled: true
    autoRecall: true
    recallTimeoutMs: 300
    recallMaxResults: 3
    recallTokenBudget: 200
    recallSilent: false
    workspaceOverrides:
      /path/to/workspace:
        autoRecall: false
```

## 验收

```sh
npm test
node test/acceptance.js --native
node test/acceptance.js --native --snapshot-review
node test/acceptance.js --native --search
node test/recall-acceptance.js
node test/acceptance.js --native --native-handoff
node test/acceptance.js --native --native-handoff --real
node test/acceptance.js --native --session-reference
node test/acceptance.js --native --session-reference --history=10000
node test/spill-acceptance.js
node test/acceptance.js
node test/acceptance.js --real
node test/acceptance.js --phase
node test/acceptance.js --phase --real
node test/acceptance.js --auto-stage
node test/acceptance.js --auto-stage --real
node test/acceptance.js --multi-range
node test/acceptance.js --multi-range --multi-range-prune
node test/acceptance.js --multi-range --real
node test/acceptance.js --multi-range --multi-range-prune --real
node test/acceptance.js --batch
node test/acceptance.js --pressure-check
node test/acceptance.js --batch --real
node test/acceptance.js --merge-cards
node test/acceptance.js --merge-cards --real
node test/acceptance.js --retain-lines
node test/acceptance.js --retain-lines --real
node test/spill-acceptance.js --ranged
node test/acceptance.js --real --verify test/.acceptance-<capture>
```

运行验收需设置 `DSH_INSTALL_DIR` 为本机 DSH CLI 包目录，以及 `DSH_NODE_EXECUTABLE` 为本机 DSH 使用的 Node。脚本安装 bundle 到工作树下独立的 headless profile，校验默认数据库路径，并保留合成数据的请求和 usage。非 `--real` 模式用同进程的脚本化环回响应器。`--real` 只转发到 `http://127.0.0.1:54841/v1` 的 GMD `summarymodel`，若路由未验证或不可用即失败。`--verify` 读取已有捕获文件并执行同一套断言。

PTC 验收在临时 headless overlay 中关闭内层文件沙箱，以兼容运行验收的外层 `workspace-write`。`--multi-range-prune` 在提交前调用官方裁剪器，让其中一段失效，再核对其余独立区间的提交和下一次请求。

`--session-reference` 在宿主实际替换及官方工具结果裁剪后重开同一会话，核对原事件、显示投影和请求。`--history=10000` 增加合成的仅日志历史，并分开记录宿主重开和定点读取。Spill 测试覆盖实际预览、无预算、无后端、官方保存失败、插件保存失败以及外置文件消失后的回读。记录见 [验收证据](test/EVIDENCE.md)。

`--native --search` 在隔离 headless DSH 的脚本化环回组中验证中文关键词与精确 ID、跨层去重与归属路径、纠正关系筛选、分页与 Token 预算，以及检索后按 ID 回读卡片和证据。

`test/recall-acceptance.js` 在隔离 headless DSH 中通过真实插件接口验证自动召回的外部行为：有意义消息才触发、短确认与工具续步跳过、默认双预算（最多 3 条、200 Token）、全局和工作区组合、关闭与静默、共用 300 ms 超时预算、部分结果、全跳过、迟到不注入以及冷却。默认使用本地环回脚本化 LLM 和嵌入服务，不访问在线模型。加 `--real` 时只把查询转发到本机 `http://127.0.0.1:54841/v1` 的 `gmd/summarymodel`，并用本地 `embeddinggemma-2-f16` 探测嵌入服务（默认 300 ms 预算下超时仍降级为关键词结果）。

`--pressure-check` 验证低于批量门槛的已登记阶段在提前跨线时收起，持续高占用时后续阶段保持原位。`--native-handoff` 使用宿主的官方裁剪和压力摘要，核对下一条实际请求的查询提示及摘要后和重开后的逐字回读。

真实主验收检查下一条完整出站，包括历史推理和工具参数，再按原工具调用 ID 核对替换与回读。如果模型自行在推理或其他消息中复述了原文，该文本会随其原消息保留。预计的单卡收益由插件估算，实测输入以 GMD 返回的 usage 为准。
