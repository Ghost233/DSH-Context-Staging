# DSH Context Staging

经明确授权的工具结果在进入模型上下文后可以收起，原位置保留可回读引用。会话历史按观察、任务和版本浏览，并保留结论、更正及其证据。

## 使用

在 DSH 插件管理器中添加这个包目录，或在目标 profile 中离线安装本地目录。插件不限制 DSH 版本（已在 0.3.0-rc.1～0.3.0-rc.3 实测；后续版本如遇不兼容再单独处理）。

```sh
dsh plugin --profile headless add "link:$PWD" --offline --ignore-scripts
```

1. 正常使用工具。默认 `episode` 模式下，插件在阅读片段满足触发条件时轮内原位收起已消费的获准结果，并在配置了 `finalAnswerTools` 且本轮包含工具调用时，于下一轮第 1 步将重型已完成轮次的过程折叠为紧凑过程清单卡（显式设 `stageTiming: 'turn-end'` 可恢复旧版轮末原位替换）；默认仅注册 `context_staging_read` 与 `context_staging_browse`（若在 profile 中设置全局 `advancedTools: true`，则额外注册 `context_staging_phase`、`context_staging_merge` 与 `context_staging_retry`，用于显式登记引用、合并父卡和手动重试）。
2. 用返回的 `id` 调用 `context_staging_read`。PTC 中直接 `inspect(await tools.context_staging_read({ id }))` 可沿用宿主原有输出渲染和截断规则。

默认开启。卡片、来源和必要副本以标准文件保存在 `DSH_HOME/storages/context-staging/evidence`。把 `enabled` 设为 `false` 可停止新替换，保留按 ID 回读。插件从本次启用开始观察新结果，回读按当前会话隔离。已保存内容来自最终工具结果的纯文本块，保留块边界和空白。旧版 SQLite 数据库不读取、不迁移、不覆盖、不清理，也不计入用量；需要旧数据时用原版本插件打开。

在 Web 的「通用设置 → 数据管理 → 压缩设置」修改全局值，或选择工作区按项覆盖。取消覆盖即可恢复继承。宿主未提供配置编辑器时设置为只读。通过 profile 配置 `workspaceOverrides` 时，键须与会话目录的规范绝对路径精确匹配。

```yaml
- id: context-staging
  config:
    evidenceDir: !!js dshHomePath('storages') + '/context-staging/evidence'
    enabled: true
    workspaceOverrides:
      /path/to/workspace:
        enabled: false
```

配置重载会释放本轮尚未提交的观察。停止压缩保留已有文件证据，重新开启后继续处理新结果。

插件先把卡片和恢复依据写入插件自有目录，再通过公开的 `Session.append()` 原位替换单个 `tool/result`。原事件与展示投影逐块一致时，保存该会话的原事件序号和内容校验值。投影与原事件不同时，保存实际被替换的文本块。回读使用当前会话内的记录，定点核对原事件和内容校验值。官方 Spill 预览按展示内容恢复，外置全文仍由宿主管理。

同一会话中新写入的必要展示副本按完整内容复用。各卡片继续持有自己的 ID、来源事件和结论。内容或会话不同会使用不同副本。Spill 定位符作为展示内容的一部分保留，读回权限来自当前会话及卡片 ID。

替换沿用原调用 ID、结果元数据和 DSH 的 `compaction/prune` 计量。保存失败时请求继续包含原结果。回读会作为新的工具输出进入模型上下文。证据文件先于替换提交；若宿主拒绝提交，已写入的记录仍留在插件目录中，开启 `advancedTools: true` 后可核对并重试。

### 证据目录

插件只有文件式存储。未配置 `evidenceDir` 时使用 `DSH_HOME/storages/context-staging/evidence`；配置时须为插件自用的独立绝对目录。`storageMode`、`snapshotPath` 及旧版嵌入、向量、工具档位和批量阈值字段仍可出现在旧配置中，但会被忽略，不会触发任何数据库读写、迁移或清理。

```yaml
- id: context-staging
  config:
    evidenceDir: !!js dshHomePath('storages') + '/context-staging/evidence'
    enabled: true
    finalAnswerTools: [read]
    finalAnswerRetain:
      read: []
    finalAnswerBatch: true
```

`finalAnswerTools` 的默认名单为空（此时自动收起与 L1 轮末过程折叠均不生效）。只配置明确获准在答复完成后归档的工具。自动压缩要求按工具声明 `finalAnswerRetain`。未声明时保留该工具的原结果。`[]` 表示无需额外保留原文范围，宿主的截断、外置提示以及 `bash` 工具输出末尾连续块中的独立状态标记行（如 `[exit code: N]`、`[output truncated; full output: ...]`、`[timed out after Nms]` 等，整行锚定且仅作用于 `bash`）仍保留。指定块或展示行号时，对应片段逐字留在上下文，且对应工具结果同时免于 L1 轮末过程折叠。

正常结束的轮次可收起已进入模型请求、仍可在原位置核验的获准文本工具结果；仅当替换同时降低估算 token 且展示正文净节省至少 512 UTF-8 字节时才自动收起，净节省不足 512 字节的结果（包括本身较短或因 `finalAnswerRetain` 保留片段较多）直接保留原文（显式 `context_staging_retry`、历史回读退休与目录页 `retirePrevious` 仍仅要求替换后估算 token 严格变小）。对 `read` 结果，若原文以宿主 `<path>…</path>` / `<type>file</type>` / `<content>` 3 行包装开头、路径与尾部 `[Source "…", observation N]` 一致且未通过 `finalAnswerRetain` 显式保留第 1 块前 3 行起的内容，占位符预览会剥离该重复包装并保留首行有界预览（最多 120 UTF-16 码元，不截断代理对），同时保留完整原件供回读及尾部宿主省略/外置提示。启用 `finalAnswerBatch` 后，同一轮的多个结果共用一张卡片，结果位置保留各自的 `cs-file-…` 卡号、结果序号、来源和观察序号。PTC 的 `run_code` 仅在能够核实外层展示来自一次获准子调用时参与收起，保留范围按该子工具配置。回读取用当时送达的外层正文和宿主提示。通过 `context_staging_read({ id, part })` 恢复当时的展示。重开或关闭压缩后，同一会话仍可使用原引用。可核验的宿主已存展示使用定点引用，需要时保存展示副本。卡片保存失败时继续保留原结果。

`context_staging_read({ source })` 按确切来源定位已提交的观察。获准的原生 `read` 优先使用宿主工具结果元数据 `meta.path` 记录的绝对路径，缺失或无效时回退到历史调用参数中的绝对 `file_path`；非原生 `read`（含 PTC 转发的 `read`）或缺少可靠路径时，来源显示为工具名和结果序号，如 `read #1`。`observation` 是原工具结果的事件序号，可单独使用。`version` 是已展示文本块数组的 JSON 序列化 SHA-256，表示当时的展示，局部读取只覆盖送达的内容。提供多个观察条件时同时匹配。

查到多项时，工具返回候选的 `id`、`part`、`source`、`version` 和 `observation`。同一来源同一展示的重复观察各有一项。换版后可以继续按原卡号及结果序号或观察序号回读。旧文件卡片继续支持原有的卡号和 `part: 1`。

查询特定块或展示行时可用 `context_staging_read({ id, part: 1, selection: { block: 1, startLine: 3, endLine: 5 } })`。仅当选中的历史结果实际只有一个文本块时，行范围可省略 `block`。块号、行号和列号均从 1 开始。行范围含首尾行，默认保留末行的原换行符。`startColumn` 和 `endColumn` 指定行内 Unicode 码点位置，`endColumn` 排除指定位置。`selection: {}` 从结果首块开始分页。`maxBytes` 限制每页正文的 UTF-8 字节，普通分页（未传 `pageBytes` 且该页正文超过 512 UTF-8 字节时）会在末尾最多回退 256 UTF-8 字节对齐到换行符或偶数反斜杠前缀的 JSON 转义 `\n`/`\r\n`（不拆断 UTF-16 代理对），减少把日志行腰斩；普通分页在 JSON 包装后的总输出还会同时封顶为 `8192` 个 Unicode 码点（对齐宿主默认 `tool-result-pruner` 阈值），并受宿主余量限制。`pageBytes` 仅用于复现已退休的 `reopen` 分页，须同时提供 `id`、`part` 与 `selection`，且不超过 `selection.maxBytes`（默认上限 `8192`）；普通读取请改用 `selection.maxBytes`。

逐字恢复时按块拼接 `pieces[].text`，并原样传回 `unread.next`，直至其值为 `null`。同一会话的同一轮中，若模型请求已逐字收到该 `unread.next`，可仅传其中的 `cursor`，也可在 `cursor` 中传其原样 JSON 序列化。给出的 `id`、`part` 或 `retain` 必须一致。跨轮或重开后继续传完整参数。`pieces` 的结束坐标是排他位置，均指当时的展示。`sourceCoverage: 'unknown'` 表示原始工具对象或文件的覆盖范围未知，不能用当时未展示的内容填补。`delivery: 'prepared'` 表示插件已准备本页，实际进入模型请求的正文以宿主结果为准。余量或页尺寸不足时工具会明确提示。小结果在省略 `selection` 且宿主余量足够时仍按原格式返回。

分页在验证同一会话的观察和展示摘要后按需使用只读文件。已有同会话同摘要的必要副本可复用。副本失效时使用原定位重新核验，能验证当时的展示才重建。续读使用观察绑定的参数，文件路径无需传给模型。

不知道卡号时，从 `context_staging_browse({})` 打开本会话的历史目录。把返回的 `snapshot` 和分支 `path`（作为 `parent`）传给下一次调用，逐层查看任务、展示版本或最近观察。每页只列直接子项，默认 10 条，最多 20 条。继续翻页时传回整个 `next` 对象。重开后可继续浏览同一份清单，新资料在重新打开目录时可见。任务按捕获时的请求事件分组，记录缺少任务信息时按卡片归组。

观察条目带来源、展示摘要、观察序号和可用的展示块数。`pending` 表示需要按需从宿主取回，或条目列出的副本有缺口。`readable` 表示同会话的展示副本可打开，回读时仍要验证原观察和内容。`unconfirmed` 表示目录尚无已确认的提交记录。旧记录没有展示块数时明确标记未知。按卡号和结果序号回读已选观察，分支名称仅供导航。目录浏览只检查插件元数据和文件可用状态。

重开后，按来源或观察序号回读可从定点宿主回执核实已提交的替换。按历史条件找不到已提交结果时，工具可在 `pending` 中列出原文仍在、身份已核实的未提交卡号。若中断发生在首次写入观察路由之前，待核对的卡号可从插件证据目录下已保存的卡片文件名取得。

### 片段级实时暂存与轮末过程折叠（`stageTiming`，默认 `episode`）

> `stageTiming`（`'turn-end' | 'episode'`，默认 `'episode'`）与可选的 `episode` 仅全局生效（不接受 `null`），不增加任何工具定义或参数，也不暴露在 Web 设置页中。在 `workspaceOverrides` 中配置会启动报错，设置 API `PUT` 传入会返回 `400`。显式设为 `'turn-end'` 可恢复旧版轮末调度与整轮隔离行为（上述 `bash` 尾部标记保留、普通分页换行对齐、原生压缩 UUID 守护与已归档会话跳过保护在两种模式下共享）。多步 `episode` 轮次需同时开启 `finalAnswerBatch: true`。

在单轮内连续阅读多份大文件或日志时，`episode` 模式在 `agent/pre-step`（`prepend: true`，早于宿主 `compaction-basic`）按「阅读片段」原位收起**已确认消费**的旧结果（须已通过 `llm/stream` 送达且后续同轮 `assistant/message` 具有 `finish.type === 'finish'`、`finish.reason.kind ∈ {'stop', 'tool-calls'}` 且无错误、未中断），并继续复用现有卡片/路由崩溃恢复与 `compaction/prune` 计量；轮末仍由 `agent/turn-stopping` 兜底收起剩余未收起结果。

- **分组与保护**：新产生的工具结果与轮内 `context_staging_read` 回读共享同一开放工作集（显式回读仅作为只读占位参与工作集占用与聚类切换，促使旧的新输出先收起，**永不参与**轮内收起、B1 `latestEditedSeqs` 或并行批折叠）；按目标聚类（`read` 路径、卡片部分、`grep`/`glob` 目录并自动跟随其后同目录文件读取、`bash` 与对应 MCP 服务器的 `ssh_read` 最近成功 `ssh_send` 命令推断路径，同步并列按 `seq` 降序决胜）；`context_staging_browse`、`*_mcp_resource*` 及 `ssh_send`/`ssh_send_keys`/`ssh_wait_for`/`ssh_list_sessions` 等包装调用不占用阅读步数或聚类窗口；同一并行调用批次仅在全部未选开放兄弟均满足资格且不受 B1 保护时原子收起（`superseded` 单独触发不拖累同批活跃兄弟）；最近 `pinSteps`（默认 `3`）个非包装阅读步内被重读的目标或已封存卡片（含仅传 `id`、游标或 `source`/`observation` 的回读）会钉住其底层目标（`read` 原路径），仅硬压力下解除。
- **触发条件**：
  - `B1`：成功的 `edit`/`write`/`apply_patch`（含 `apply_patch` 多文件头与并行写入，保留各被改文件的最新一次读取多 1 步），或命中显式配置的 `verifyCommandPatterns` 且末尾连续状态块不含 `bash` 失败标记的 `bash` 命令。
  - `B2`：目标聚类切换，保留最新 `keepRecentClusters`（默认 `2`）个聚类，旧聚类校准 token 合计达到 `minSealTokens`（默认 `3000`）时收起。
  - `B3`：被动完成信号——`plugin:timeline/tree`（按 `tree.id` 隔离，支持轮间初始化）新转为 `done`、`todo/write` 新转为 `completed`，或带工具调用的 `assistant/message` 含 `>= minSummaryTextChars`（默认 `200`）字可见阶段总结（`200..299` 字且以 `:`/`：` 结尾的引导语除外）。
  - `B6`：开放工作集校准硬上限 `min(maxOpenTokens, floor(estThreshold * openWindowRatio))`（滞回至 `60%`）与紧窗口启发式压力 `measuredTotal >= estThreshold - safetyReserveTokens` 各自按同口径扣减，未显式覆盖 `thresholdRatio`/`headroomTokens` 时自动同步宿主 `compaction.config`（含 `modelPolicies`），并结合运行期校准密度比 `[1.0, 3.0]` 控制单次收起量。
- **确定性 C2 摘要（零 LLM）**：收起时生成最多 `maxDigestBytes`（默认 `1200`）UTF-8 字节的结构化摘要（日志时间跨度/级别计数/逐字错误锚点、代码大纲或首尾预览，对 `ssh_read` 完整或截断分页的 JSON 转义正文做线性只读解包而不改动已存原件与 SHA-256），保留 `client.js` 兼容的末尾两行引用及未与摘要整行重复的 `finalAnswerRetain`/宿主提示，并明确提示该输出已在本轮早些时候完整查阅并归档、仅在需要被省略的精确行时再重读；若 C2 摘要无法满足 `minStageSavedBytes`（512 B）则自动回退到紧凑 C1 占位符。被后续更宽范围 `read` 覆盖的旧读、`B3` 纯文本总结与轮末兜底仍使用 C1。
- **轮末过程清单卡（L1，零 LLM，默认开启 `turnFold: true`）**：仅在配置了 `finalAnswerTools` 且已完成轮次包含工具调用时生效；进入后续轮第 1 步（早于 `retireReadbacks` 与原生压缩计量），若中间连续 `[assistant..tool]` 配对平衡区间不含 `system/message`、`user/message`、`developer/message`、中断消息/结果、非文本块、显式 `finalAnswerRetain` / `retain: true` 回读或大于 `512` UTF-8 字节的未归档工具输出（`context_staging_read`/`context_staging_browse` 除外），且扣除待退休回读/目录页后仍净省 `>= minTurnFoldSavedTokens`（默认 `1500`；延迟补折时还须满足 KV 缓存回本门禁），则经 `compaction/prune`（`shadowedRange` 覆盖 `[minSeq, maxSeq]`）+ `user/message`（`source.kind === 'context-staging'`、`entry: 'turn-fold'`）原子折叠为 `<= maxTurnFoldBytes`（默认 `1800`）UTF-8 字节的确定性过程清单卡，保留 `user` 与 `assistant_final` 正文，并优先在预算内保留最多已确认的完整 `cs-file-<uuid>` 卡号索引（先排裸卡号再补详情；`Tools` 行有界截断，避免长工具名或日志内嵌伪造卡号挤占真实卡号）。未触发 L1 的小轮次仍由 `retireReadbacks` 退休为裸 `{ retired: true, reopen }` 定位符（放宽为任意 `pending.turn < turn`，避免中间跳过 `step 1` 滞留）。
- **目录页与回读退休**：仅在 `episode` 模式下，已消费、无 `missingRecords` 且无未确认观察的 `context_staging_browse` 在离开浏览或进入下一轮第 1 步且快照可重开时自动退休；并行 `context_staging_browse` 与 `context_staging_read` 共享保守的固定容量预留，避免误报 `insufficient_capacity`。模型显式调用的 `context_staging_read` 回读在当前轮内**永不退休**（避免打断跨页逐字引用或触发「读—退—重读」抖动），待轮次正常结束后由下一轮第 1 步的 L1 清单卡或 `retireReadbacks` 统一收起（`completed-readbacks.json` 仅保留 4 个最小重放字段）。
- **原生压缩 UUID 守护**：宿主触发 `purpose === 'compaction'` 摘要流时，若摘要正文遗漏了本会话活跃的已确认 `cs-file-<uuid>` 卡号且输入足够大，则在 `finish` 前确定性补锚完整卡号索引（最多 24 张卡、`<= 1200` UTF-8 字节，绝不截断 UUID），避免原生压缩丢失卡号。
- **单条失败隔离与原生压缩**：`episode` 模式下单条失败或 `callId`/`turn`/`step` 失配的 `tool/result` 仅隔离该条（跨步遗留未匹配 `call` 在下一步 `assistant/message` 时清理）；`compaction/start`、`agent/request-error` 与 `assistant/attempt` 不再整轮丢弃仍在 `surface` 上的记录或关闭本轮回读的跨轮退休。
- **当前边界**：轮内 L2 小模型合成高压卡、多子调用 PTC 聚合收起、`context_staging_read` 的 `match` 搜索与跨轮 `reasoning_content` 剥离不在本阶段范围内。

### 高级手工工具（`advancedTools`，默认关闭）

> 以下 `context_staging_phase`、`context_staging_merge` 与 `context_staging_retry` 三个工具默认不注册（`advancedTools: false`），不暴露在 Web 设置页中。传入非布尔值或在 `workspaceOverrides` 中配置会直接报错，设置 API `PUT` 传入 `advancedTools` 返回 `400`。如需使用，请在 profile 的 `context-staging` 全局配置中设置 `advancedTools: true` 并重载（`toolSet` 仍为已退役字段，会被忽略）。

历史调查从本轮首次查阅开始记录。准备答复时调用 `context_staging_phase({ action: "record", citations, openItems })`，其中每个引用提供目录或回读返回的 `id`、`part`、`observation`、`version`，以及拟引用的 `selection`。引用范围必须已经进入本轮的模型请求。只有完整展示已送达时才可省略 `selection`。`openItems` 是仍待核对的事项，可省略。普通浏览不需要提交。

继续查阅后应重新登记。会话正常完成并核验通过后，新打开的目录会出现 `conclusions` 分支。条目保留需求事件、查阅入口、轨迹、未决项和最终答复事件引用。按条目中的 `id`、`part` 和 `selection` 可直接回读原观察。

复核确认需要更正先前的结论时，在同一次登记中传入 `correction: { corrects, change }`。`corrects` 使用本会话已发布的原结论 `id`，`change` 结合本轮明确选择的 `citations` 说明变化及依据。把更新后的判断写在本轮最终答复中。正常完成并核验通过后，目录按答复事件倒序显示新旧两张卡。沿新卡的 `correction.corrects` 打开 `conclusions/<id>`，可核对旧判断及其证据。原卡、原答复和原始证据均保持原样，合并目录中的旧链接仍指向原卡。

需要把多个已发布的结论放在一起查阅时，使用 `context_staging_merge({ action: 'submit', childIds, conclusion })`。`childIds` 使用目录条目返回的结论或父卡 `id`。父卡结论须为非空短文，JSON 编码后最多 512 个 UTF-8 字节。新打开的目录会显示 `merges` 分支。传回 `snapshot` 和子项的 `path`，逐层浏览父卡，或打开单份原结论查看其需求、未决事项和引用范围。合并前的目录快照和续页参数可继续使用。

收到明确的重试请求后，使用 `context_staging_retry({ id })`。`autoStage: false` 仍允许该操作。工具沿用原卡号及观察位置，核对当前原文、授权和宿主回执。已提交时返回 `committed`。遇到结果不明、权限失效或冲突时返回 `unknown` 并保留现有证据。重开和普通回读均不会自动重试。

### 存储占用和清理

点击会话输入框下方的「会话存储」查看全部、未归档、已归档和本会话用量。本会话另列结论与摘要、必要快照、只读临时副本和元数据。按实际文件的逻辑字节统计，归档只改变分类，无法分类时显示不完整。宿主资产和旧库排除在用量之外。

日检只核对插件有资料的会话标识，每个存储范围每个本地自然日最多执行一次。插件在宿主提供可复核永久删除回执或两次相隔至少 24 小时的独立可靠缺失证明时，才会在重新核查归属与使用状态后释放插件资料。当前支持的 DSH 版本未提供完整的证明及清理期间的在用保护，真实宿主只执行只读核查。关闭、归档和重启保留资料。没有容量水位或按量淘汰。

### Web 浏览和输入统计

从会话右侧「上下文暂存」打开卡片，按来源、文本块和展示行按需查看原文，合并卡可以逐层展开子项。Web 浏览不追加会话消息，不触发模型请求。正文中类似临时全文提示的文字标为「来源未核实」，原件不可用时说明缺口。遇到「已核验会话记录」不可用时，可先在 Web 打开对应会话，再从侧栏读取该卡。直接请求一个尚未打开的会话时，插件只利用已验证的自有展示副本，不会后台打开或迁移宿主日志。旧 `cs-` 卡片保留在原生会话记录中，读取旧证据需使用旧包。

输入统计覆盖本次打开会话后的模型请求、输入和缓存样本、最近 12 次请求，以及已确认的压缩与回读变化。关停、归档或重开后重新观察。用量缺失时显示不可用，压缩收益按宿主 token 计量估算。

### 辅助阅读（可选）

> 当前阶段专注核心卡片暂存，Web 设置页中的「辅助模型阅读」（含 JEV 筛选与内部审查）配置入口已暂时注释隐藏，待后续再讨论（#156）。后端保持默认关闭且继续兼容已有 profile 配置；在 Web 保存核心压缩开关（`enabled` / `autoStage`）不会覆盖既有 `delegateRead` 配置。

可选工具 `context_staging_delegate_read` 把指定文件或已保存的历史材料交给辅助模型，按具体问题提取结论和逐字原文证据，适用于大型材料的定向阅读。该能力默认关闭（`delegateRead.enabled: false`），仅全局生效：在 `workspaceOverrides` 中配置 `delegateRead` 会直接报错。当前仅可通过 profile 配置，保存并重载配置后对新请求生效。

```yaml
- id: context-staging
  config:
    delegateRead:
      enabled: true
      provider: opencode-go
      model: subq-savant-1.4-free
      maxInputBytes: 131072
      maxOutputTokens: 2048
      timeoutMs: 900000
      reasoningEffort: low
      jev:
        enabled: false
        endpoint: http://127.0.0.1:3425/v1/systemone
        model: group/jev
        apiKeyEnv: MAGPIE_GATEWAY_KEY
        timeoutMs: 30000
        minInputBytes: 16384
        chunkBytes: 4096
        maxCandidates: 32
      review:
        enabled: false
        mode: jev
        provider: opencode-go
        model: subq-savant-1.4-free
        maxOutputTokens: 2048
        timeoutMs: 300000
        reasoningEffort: low
        maxObjectionBytes: 32768
```

- `enabled`：默认 `false`。
- `provider`、`model`：必须成对填写非空字符串，启用时必填；配置不完整会在启动时报错，调用时缺少路由则返回 `no_model`，不会静默回退到主模型或其他提供方。
- `maxInputBytes`：默认 `131072`，正整数，限制全部材料与 `task` 的合计 UTF-8 字节数。
- `maxOutputTokens`：默认 `2048`，正整数，限制辅助模型的最大输出 Token。
- `timeoutMs`：默认 `900000`，正整数且不超过 `2147483647`（`2^31 - 1`）。
- `reasoningEffort`：默认 `'low'`；仅当模型元数据声明支持该档位时才随请求下发，否则保留路由默认档位。
- `jev`：可选嵌套对象，默认关闭；字段、校验与筛选规则见下文「JEV 智能材料筛选」。未知字段、非法地址或非正整数会直接报错。
- `review`：可选嵌套对象，默认关闭；字段、三种审查模式与有界纠正规则见下文「内部审查」。`provider`/`model` 与 `delegateRead` 的路由相互独立，`llm`/`dual` 模式启用时必须单独提供。

关闭态下插件不注册该工具、不注册任何 guidance、不注入用户或系统消息、不发起辅助模型调用，也不启动额外的后台扫描或轮询。开启但未调用时，主模型请求相比关闭态仅多 1 个工具定义，系统提示与消息列表不变；重载为关闭或卸载插件时会注销该工具。离线对照由 `test/delegate-read-surface.test.js` 核对（随 `env -u NODE_PATH npm test` 运行，不访问外部网络）。

#### 材料与权限边界

`sources` 接受 1～8 项，元素可为：

- 工作区相对路径或工作区内绝对路径字符串；
- `cs-file-…` 卡号字符串（单部分卡片）；
- `{ id, part }`：`part` 为从 1 开始的正整数，多部分卡片须指定；
- `{ source, version, observation, part? }`：按确切来源、64 位十六进制展示摘要 `version` 和非负整数观察事件序号 `observation` 定位。

工作区文件仅通过宿主 `ctx.workingDirectory` 与 `ctx.fs`（已在 `inject` 中声明）读取，依次执行 `resolve`、`contains` 工作区包含检查、`stat` 和 `readText`，限制在当前会话工作区内。目录或其他非普通文件、二进制或非 UTF-8 内容（含 NUL 字节）、越界路径及被沙箱拒绝的路径均会被拒绝；宿主缺少受限文件系统公共接口时返回 `material_unavailable`，不绕过沙箱直接读取 `node:fs`。

历史材料复用当前会话内的 `load`、`findRoutes` 和 `restoreDisplay`，核验卡片归属、提交状态与展示摘要，不读取其他会话的证据。材料头中的 `version` 保留已核验的展示版本摘要；`textDigest` 为拼接后纯文本的 SHA-256，仅作插件内部元数据，模型只能看到 `version`，证据核验也只接受 `version`。展示行号复用 `session-files.js` 的 `displayLines` 规则（从 1 开始，末尾换行保留一个空行）。任何一项导致材料与 `task` 合计超过 `maxInputBytes` 时返回 `window_exceeded`，不截断、不拆分，并停止读取后续材料。

#### JEV 智能材料筛选（可选）

`delegateRead.jev` 默认关闭（`enabled: false`）。关闭或未配置时，委托阅读不发起任何 JEV 请求，工具返回结构与不带该功能时完全一致，也不附带 `jev` 字段。辅助阅读本身关闭（`delegateRead.enabled: false`）时，即使 `jev.enabled: true` 也只是保存配置：不注册工具、不发起 JEV 请求。

- `endpoint`：默认 `http://127.0.0.1:3425/v1/systemone`，仅接受无内嵌用户名/密码、无 query/hash 的回环 HTTP(S) 地址（`127.0.0.1`、`localhost`、`[::1]`）。
- `model`：默认 `group/jev`，作为 SystemOne 请求的 `model`。
- `apiKeyEnv`：默认 `MAGPIE_GATEWAY_KEY`；从该环境变量读取 Bearer 密钥，未设置时使用网关默认值 `magpie`。
- `timeoutMs`：默认 `30000`，单次筛选请求的超时，正整数且不超过 `2147483647`。
- `minInputBytes`：默认 `16384`；材料总字节不超过该值时不筛选。
- `chunkBytes`：默认 `4096`，最小 `512`；按累计 UTF-8 字节切连续展示行块，单行超长时独立成块，绝不拆断单行。
- `maxCandidates`：默认 `32`，最大 `64`；待判断的非锚点块超过该值时直接回退全量，不拆成多轮请求。

每次委托最多发起一次 SystemOne `POST`（`redirect: 'error'`、`content-type: application/json`），请求体为 `{ model, state: { task, alreadyKeptAnchors, candidates }, questions }`，`alreadyKeptAnchors` 是已由程序保留、无需 JEV 再选的锚点块数；每个候选块对应一个 `choice` 问题，instructions 说明锚点已保留，并要求对无法影响答案的重复心跳/常规调试/模板行选 `exclude`、含具体事实或必要上下文选 `include`、拿不准选 `uncertain`。响应必须是 JSON 对象（拒绝 SSE），且每个候选块都有合法的 `answers[id].choice ∈ { include, exclude, uncertain }`。

锚点块始终保留、不交给 JEV：含 `WARN/WARNING/NOTICE/ERROR/FATAL/CRITICAL`、`hidden` 或 `E123` 形式错误码的块，以及 `task` 中引号包裹的字面量或技术标识符（含 `_`、`.`、`/` 或数字的 token，常见 schema 词除外）。JEV 只判断非锚点块：`include` 与 `uncertain` 保留，只有明确的 `exclude` 才省略。超时、取消、网络/HTTP/协议错误，或最终没有任何内容（连锚点都没有）可送辅助模型时回退全量材料并记录 `fallbackReason`；已有锚点保留时，即使非锚点候选全部被排除，也按筛选后的材料发送。

筛选后没有任何块被省略时按 `skipped`（`reason: 'no_omissions'`）处理，材料保持完整；`jev` 指标仍如实记录本次调用。

实际省略行时，材料头标注 `FILTERED: true`，被省略区间以 `[... omitted lines X-Y: excluded by JEV screening; not read ...]` 占位，保留行仍使用原始 1 基行号；`coverage` 中对应材料输出真实 `includedBytes`、`filtered: true` 与 `omittedRanges`；`gaps` 为每份存在省略的材料合并输出一条区间提示（多区间以 `, ` 连接）。未筛选（关闭、跳过或回退）时 `coverage` 保持原来的 `{ source, totalBytes, includedBytes: totalBytes, complete }` 形状。证据核验始终对照完整原始材料，因此行号不会因筛选漂移。

工具结果在 `jev.enabled: true` 时附带 `jev` 指标：是否调用、请求/响应模型、候选/锚点/保留/不确定/排除计数、筛选前后字节数、归一化后的 `usage`（仅保留 6 个宿主 `TokenUsage` 有限数值字段，丢弃 `cost`/`is_byok`/`cost_details` 等计费明细）、耗时与回退原因。主模型、辅助模型与 JEV 三路开销分别记账：`usage` 是辅助模型用量，`jev.usage` 是 JEV 用量，主模型请求只多这一个工具定义和上述结果字段。

#### 内部审查（可选）

`delegateRead.review` 默认关闭（`enabled: false`）。开关与模式只影响 `context_staging_delegate_read` 内部的阶段：工具名、描述、参数和 `isConcurrencySafe` 在任何配置下都与未启用审查时逐字节一致，主模型始终只传 `{ sources, task }`。初读草稿、复审意见（含 `issue.detail`）、被否决的中间稿、双读分歧原文和模型推理过程不进入主模型上下文，只返回最终 `{ status, summary, evidence, coverage, gaps }` 和紧凑的 `review` 元数据；未解决异议写入 `gaps` 时仅由程序生成简短说明及已核验来源/行号定位。审查不创建 DSH 会话、不创建持久子代理、不后台轮询。

- `mode`：`jev`（默认）、`llm` 或 `dual`。
- `provider`、`model`：审查模型路由，必须成对；不继承 `delegateRead.provider/model`。`llm`/`dual` 模式启用时必须显式配置，否则启动报错。
- `maxOutputTokens`：默认 `2048`，审查请求的最大输出 Token。
- `timeoutMs`：默认 `300000`，审查请求超时，正整数且不超过 `2147483647`。
- `reasoningEffort`：默认 `'low'`，仅在审查模型声明支持该档位时下发。
- `maxObjectionBytes`：默认 `32768`，异议/分歧条目及争议摘录的字节上限，也是 JEV 审查 omitted 输入的预算。复审、纠正、裁决与 JEV 筛选/审查均统一按 `maxInputBytes` 核验最终序列化请求字节：优先保留 task、有效异议与反证、争议切片，其次才是先前结果与完整材料视图；当存在有效异议时，预算必须至少容纳异议标题与一条可理解的有效异议（≥32 字节），否则拒绝发送无实质异议的纠正/裁决请求并保守降级，在 `gaps` 说明。

三种模式共用前置阶段：解析材料 →（仅 `jev.enabled: true` 时）JEV 筛选 → 小模型初读 → 程序逐字校验。初读失败直接返回，不进入审查。

- `jev`：复用 `delegateRead.jev` 的 `endpoint`/`model`/`apiKeyEnv`/`timeoutMs`（不要求 `jev.enabled: true`）。一次 SystemOne 请求对初读结论和每条已核验证据做 `supported`/`unsupported`/`uncertain` 判断，并对被筛选省略的区间分块判断 `covered`/`missed_fact`/`uncertain`。全部 supported 且无 missed_fact 时 `verdict: 'pass'`；出现 unsupported 或 missed_fact 时执行唯一一次定向纠正，再由程序复验。uncertain 不会推翻已有逐字证据支持的结论。
- `llm`：用 `review.provider/model` 发起一次全新上下文的独立复审（不带主会话历史和初读推理过程），输入为 task、同一材料视图、初读结果和被省略的原文区间（受预算约束）。复审必须返回严格 JSON：

  ```json
  {"verdict":"pass"|"issues_found","issues":[{"kind":"unsupported_claim"|"wrong_citation"|"omitted_fact"|"status_overstated","detail":"…","counterEvidence":[{"source":"…","version":"…","line":1,"endLine":1,"quote":"…"}]}]}
  ```

  程序对每条异议的 `counterEvidence` 逐字核验（单字符、纯标点、纯短数值或孤立短词不算证据；所引整行、键值对、字母+数字标识符或多词短语有效；若复审误将外层展示行号 `N: ` 前缀抄入 `quote`，程序仅在剥离该外层前缀后与所引展示行逐字一致时予以规范化，原文内部 `M: ` 不受影响）；未命中真实原文的异议一律丢弃并计入 `rejectedObjectionCount`，不会触发修改。有效异议 > 0 时执行唯一一次定向纠正并复验，且复验会核对纠正结论是否实质采纳反证事实（裸值结论必须与反证值一致，仅替换引用而保留旧值视为未解决），否则封顶 `partial` 并记录程序生成的 `Unresolved review objection`。完整材料能放入 `maxInputBytes` 时，复审与后续纠正直接看完整材料而不是只有 JEV 筛选后的视图，避免前置筛选与后置审查同时漏掉同一内容；此时输入附带程序生成的 `VIEW NOTE`，明确列出初读实际被筛除的展示行区间，避免复审把初读因筛除而保守标注 `partial` 误判为错误。纯 `<path>`/`<type>`/`<content>`/`(End of file)` 包装或元数据行不构成有效业务反证，直接计入 `rejectedObjectionCount`。
- `dual`：`Promise.allSettled` 并行两路相互隔离的初读（同一材料视图与 task，互不可见），两路都经程序校验；两路初读与分歧裁决均使用 `review.provider/model`。两路一致或经白名单确认兼容（相同结论、相同键值事实、互补的不同行引用或同主题无冲突改写）→ 程序合并 `pass`；纯数字/布尔等裸值分歧、不确定摘要（如 `not sure`）与确定结论分歧、关键事实/行号冲突或无法机械确认兼容的不同结论 → 唯一一次定向裁决并复验，禁止将不确定摘要提升为 `confirmed`；单路失败 → 隔离失败路，以存活路结果继续（`downgraded`）；两路都失败 → `failed`。

定向纠正优先重发与初读一致的完整材料视图（放不下时才回退为已核验证据与被质疑/被省略切片，并记录 truncated gap）。JEV 审查只有明确反证（直接矛盾）才触发纠正：对「全文不存在」「全部匹配」这类全称判断，已核验证据一致时判 `supported`，仅局部摘录不足以排除其他内容时判 `uncertain`（不降级、不纠正）。

有界收敛：每次调用 `correctionRounds` 只能是 `0` 或 `1`；纠正/裁决复验后仍无法确认的事实写入 `gaps`，状态封顶 `partial`，不会进入第二轮。复审/裁决本身不重试；超时、取消、限流或非法 JSON 时 `review.verdict` 为 `failed`，返回初读经程序校验后的结果。

`review.enabled: true` 时结果附带 `review`：`mode`、`verdict`（`pass`/`corrected`/`downgraded`/`failed`）、`correctionRounds`、`objectionCount`、`validObjectionCount`、`rejectedObjectionCount`、`calls`（本次审查阶段发起的模型/SystemOne 请求数）与 `elapsedMs`，可选 `usage`（各次调用按 6 个宿主 `TokenUsage` 有限数值字段归一化为 camelCase 后求和，丢弃 `cost`/`is_byok`/`cost_details` 等非 token 字段；上游 snake_case 字段映射到同名 camelCase，同一对象两种拼写并存时以 camelCase 为准、不重复计数）。审查开销只发生在辅助模型/JEV 侧，主模型请求不变。

#### 执行、返回与错误分类

审查关闭时每次委托只发起一次独立的无工具推理（`llm.prepareCall` 后单次 `stream`），请求顺序为 `system` → 材料（`user`）→ `task`（`user`），材料固定在前以便复用提供方前缀缓存。启用内部审查后，同一次调用内最多再有界地发起审查/纠正请求（见「内部审查」）。调用沿用当前会话 ID，不创建额外 DSH 会话、不复制主会话历史、不开放工具、不递归委托；失败请求不重试也不切换模型。

工具返回 `status`（`confirmed`、`partial`、`unconfirmed` 或 `failed`）、`summary`、`evidence`（每项含 `source`、`version`、`line`、`endLine`、`quote`、`verified`）、`coverage`（每项含 `source`、`totalBytes`、`includedBytes`、`complete`，多部分卡片单独取一部分时 `complete` 为 `false`；JEV 实际筛选的材料另带 `filtered: true` 与 `omittedRanges`，`includedBytes` 为真实保留字节数）和 `gaps`。成功或 `invalid_output` 失败时附带终止原因字符串 `finish`（如 `stop`、`max-tokens`）；只要上游已发出 `usage`（包括之后失败的情形）都会原样附带在结果中；上游错误或中止（`error`/`aborted`）导致的失败不附带 `finish`。证据逐条核对来源、展示版本、行号范围和逐字引用（`\r\n` 归一为 `\n`，容忍引用末尾多出一个换行；若模型误将外层展示行号 `N: ` 前缀抄入 `quote`，仅当剥离该外层前缀后与所引展示行逐字一致时予以规范化，原文内部 `M: ` 不受影响），材料按来源与展示版本联合定位，同名来源的不同版本互不混淆；`confirmed` 结论若没有证据或任一引用未通过核验，会降级为 `partial` 并在 `gaps` 中说明原因。

失败时 `status` 为 `failed`，`error.kind` 取值如下：

| `error.kind` | 含义 |
| --- | --- |
| `rate_limit` | 上游 429 或限流/配额错误；上游提供时附带 `retryAfterMs` |
| `timeout` | 超过 `timeoutMs` 或上游返回超时 |
| `aborted` | 调用方取消请求或上游中止 |
| `invalid_output` | 辅助模型输出非合法 JSON 或缺少必填字段；保留 `finish` 以区分 `max-tokens` 截断与正常停止下的格式错误 |
| `material_unavailable` | 材料读取或核验失败（不存在、目录/非普通文件、二进制/非 UTF-8、越界/权限拒绝、历史卡缺失/未提交/版本不符/多部分未指定等），具体原因保留在 `message` |
| `window_exceeded` | 材料与任务合计超过 `maxInputBytes`，或上游返回上下文窗口超限 |
| `no_model` | 未配置路由、缺少 LLM 服务或适配器、模型未知/不支持、缺少或无效凭据，或调用会话不可用 |
| `upstream_failed` | 连接失败、流式中断（含缺少 `finish` 的提前结束）或 5xx 等传输/服务端故障 |

#### 在原生 PTC 中调用

宿主启用 PTC 根注册表（如 Station 的 `ptc` 模式）时，主模型直接在 `run_code` 中调用 `tools.context_staging_delegate_read`，无需插件增加任何开关或批量工具。工具声明了 `isConcurrencySafe: () => true`：多个相互独立的只读委托可通过 `Promise.all` 或 `Promise.allSettled` 并行执行，并发上限沿用宿主 PTC 配置（默认 `maxParallelSubCalls: 10`）；辅助阅读关闭时，该绑定不会出现在生成的 TypeScript SDK 中。

返回值带有精确的 `output.schema`，字段为 `status`（`confirmed` / `partial` / `unconfirmed` / `failed`）、`summary`、`evidence[]`（`source`、`version`、`line`、`endLine`、`quote`、`verified`）、`coverage[]`（`source`、`totalBytes`、`includedBytes`、`complete`，筛选时含 `filtered` 与 `omittedRanges`）、`gaps[]`，以及可选的 `error`（`kind`、`message`、`retryAfterMs`）、`usage`、`finish`、`jev`（筛选指标，其中 `jev.usage` 按宿主 `TokenUsage` 有限数值字段归一化并丢弃非 token 计费明细）和 `review`（内部审查元数据，仅 `review.enabled: true` 时返回）。程序可直接按字段筛选、合并和去重，只把必要结论与证据 `inspect(...)` 给主模型：

```ts
const tasks = [
  { sources: ['OrderService.java'], task: '梳理订单创建和状态变化' },
  { sources: ['RetryService.java'], task: '分析重试条件及退出机制' },
  { sources: ['error.log'], task: '提取相关错误及原始证据' },
]
const results = await Promise.allSettled(
  tasks.map(task => tools.context_staging_delegate_read(task)),
)
const confirmed = results
  .filter(r => r.status === 'fulfilled' && r.value.status === 'confirmed')
  .map(r => ({ summary: r.value.summary, evidence: r.value.evidence.filter(e => e.verified) }))
inspect(confirmed)
```

PTC 嵌套调用的原始材料、辅助模型完整 JSON 与 `console` 输出只留在程序执行环境及会话的 `tool/ptc-dispatch` 日志中，不会作为工具消息进入后续主模型请求；只有外层 `run_code` 显式 `inspect` 或渲染的内容才返回主模型。注意外层 `run_code` 自身有执行时限（Node 运行时默认 120 秒、上限 600 秒，包含所有并行子调用的排队与推理时间）；多路大材料委托接近该预算时，可在 `run_code` 调用中显式传入更大的 `timeoutMs`。

#### 已知限制与未验证项

- 历史材料使用的 `restoreDisplay` 不接收 `signal`，取消检查在每项历史材料解析前后进行，无法中断单次进行中的本地证据读取。
- 辅助调用的 Token 用量以所选提供方返回的 `usage` 为准，实际计费与缓存命中取决于该提供方。工具结果中的 `usage` 采用宿主 `TokenUsage` 口径：`inputTokens` 为未缓存输入，`cacheReadTokens` 为缓存命中输入，合计输入为两者之和（与网关原始 `prompt_tokens` 口径可能不同）。
- 真实 SubQ 冒烟与 Live Fill B/C 定量对照因 OpenCode Go 429 冷却暂缓，**待 OpenCode Go 配额恢复且用户确认后执行**。当前仅通过离线单元测试与隔离 DSH 回环端到端验收，不宣称真实模型下的压缩收益或成本节省。

## 验收

设置 `DSH_INSTALL_DIR` 为本机 DSH CLI 包目录，`DSH_NODE_EXECUTABLE` 为 DSH 使用的 Node。使用工作树内独立的 profile、脚本化环回响应器和合成资料执行。回退检查需显式指定旧包。可从固定基准离线解包到工作树内的隔离目录，再执行回退脚本。

```sh
previous=$(mktemp -d "$PWD/test/.acceptance-previous.XXXXXX")
git archive c32a9e496f306e3b400bdfcb248548c5dd7af04c | tar -x -C "$previous"
export STAGING_PREVIOUS_CANDIDATE="$previous"
```

```sh
env -u NODE_PATH npm test
env -u NODE_PATH node test/session-files-acceptance.js --default-install
env -u NODE_PATH node test/session-files-acceptance.js --fixed-tools
env -u NODE_PATH node test/session-files-acceptance.js --host-prune-spill
env -u NODE_PATH node test/session-files-acceptance.js --storage-retirement
env -u NODE_PATH node test/session-files-acceptance.js --conclusion-correction
env -u NODE_PATH node test/session-files-acceptance.js --nested-evidence-merge
env -u NODE_PATH node test/session-files-acceptance.js --long-session-31
env -u NODE_PATH node test/session-files-acceptance.js --version-fidelity-five-stages
env -u NODE_PATH node test/session-files-acceptance.js
env -u NODE_PATH node test/release-lifecycle.js
env -u NODE_PATH node test/session-storage-browser.js
env -u NODE_PATH node test/ui-browse-acceptance.js
env -u NODE_PATH node test/stats-browser.js
# 使用上一版留下的合成 recall-acceptance.log
env -u NODE_PATH RECALL_UI_CAPTURE="$archiveLog" node test/ui-silent-acceptance.js
```

SQLite 阶段提交、主动召回及手动清理脚本属于旧版本验收。旧候选保留独立运行入口，历史证据和成本报告保留原记录。新版直接验证默认文件安装、读回、宿主裁剪与外置、纠正、恢复和受控清理。

31 轮连续任务的隔离环境、回放方式和原始请求核对方法见[验收记录](test/LONG-SESSION-31-EVIDENCE.md)。
五阶段换版的复跑与分项判定见[验收记录](test/VERSION-FIDELITY-FIVE-STAGES-EVIDENCE.md)。

### 旧版回归与新入口

| 旧验收覆盖 | 文件格式对应验收 |
| --- | --- |
| 保存、原文保护、宿主抢先替换、取消、并发、重试 | `session-files.test.js` 的替换回执、并发发布和显式重试，隔离 CLI 的默认恢复、断点和磁盘满用例 |
| 多结果、混排、原生/PTC 截断、必要片段、最终答复 | `session-files.test.js` 的显式保留、宿主改写与最终答复用例，`--host-prune-spill` 的真实宿主预览和原文摘要比对 |
| 历史目录、证据分页、父卡、纠正 | `session-files.test.js` 的目录、逐字续读、并行预算、结论合并和更正，`--conclusion-correction` 的隔离请求和回执 |
| 侧栏、当前会话统计、设置与用量 | `web-routes.test.js`、`client.test.js`、`panel.test.js`、`stats.test.js`、`tool-set.test.js` 与隔离 Web 验收 |
| 归档、检查与释放 | `session-files.test.js` 和 `session-daily-check.test.js` 的回执、延迟缺失、恢复、失败重试，Web 底栏和弹窗的总量守恒 |
| SQLite 快照、旧手动删除、旧阶段阈值和滚动保留、自动召回、旧成本驱动 | 随对应能力退役。旧包回退隔离验收保留，旧提示仍可按历史展示规则回放，成本报告处理历史样本 |
