# DSH Context Staging

给已读的工具输出或已形成结论的 PTC 阶段建立卡片。一个阶段可以选中多个不连续区间。后续请求用卡片替换原位置的已收起内容。按 ID 可回读当时的展示文本、宿主截断提示和阶段的外层调用。

## 使用

在 DSH 0.3.0-rc.1 或 0.3.0-rc.2 的插件管理器中添加这个包目录，或在目标 profile 中离线安装本地目录。

```sh
dsh plugin --profile headless add "link:$PWD" --offline --ignore-scripts
```

1. 正常使用工具。当后续模型步骤已收到这份结果并形成结论时，调用 `context_staging_stage`，传入 `conclusion`。省略 `sourceSeq` 会选当前插件实例观察到的最后一份成功纯文本工具结果。指定 `sourceSeq` 可精确选择某条会话结果事件。
2. 用返回的 `id` 调用 `context_staging_read`。PTC 中直接 `inspect(await tools.context_staging_read({ id }))` 可沿用宿主原有输出渲染和截断规则。

默认开启。SQLite 写在 `DSH_HOME/storages/context-staging/snapshots.sqlite`。压缩用 `enabled` 控制，自动召回用独立的 `autoRecall` 控制；把 `enabled` 设为 `false` 可停止新替换，保留按 ID 回读，`autoRecall` 仍可单独工作。配置覆盖整行 `config` 时，请同时保留 `snapshotPath`。插件从本次启用开始观察新结果，回读按当前会话隔离。已保存内容来自最终工具结果的纯文本块，保留块边界和空白。

在 Web 的「通用设置 → 数据管理 → 压缩、搜索与召回设置」修改全局值，或选择工作区，按项启用覆盖。取消该项覆盖即可恢复继承。嵌入服务与补齐队列是全局配置，只接受回环地址。宿主未提供配置编辑器时设置为只读。仍可通过 profile 配置 `workspaceOverrides`，键为与会话目录精确匹配的规范绝对路径。

```yaml
- id: context-staging
  config:
    snapshotPath: !!js dshHomePath('storages') + '/context-staging/snapshots.sqlite'
    enabled: true
    autoRecall: true
    workspaceOverrides:
      /path/to/workspace:
        enabled: false
        batchMaxTokens: 4000
```

DSH 重载插件行后，插件丢弃内存中的待处理阶段、累计收益和起点标记。停用不提交最后一批，重新开启只观察此后新增的内容。插件配置仅控制本插件的行为。

插件先把卡片和恢复依据写入 SQLite，再通过公开的 `Session.append()` 原位替换单个 `tool/result`。原事件与展示投影逐块一致时，保存该会话的原事件序号和内容校验值。投影与原事件不同时，保存实际被替换的文本块。原有 SQLite 快照仍可直接读取。回读使用当前会话内的记录，定点核对原事件和内容校验值。官方 Spill 预览按展示内容恢复，外置全文仍由宿主管理。

同一会话中新写入的必要展示副本按完整内容复用。各卡片继续持有自己的 ID、来源事件和结论。内容或会话不同会使用不同副本。Spill 定位符作为展示内容的一部分保留，读回权限来自当前会话及卡片 ID。

替换沿用原调用 ID、结果元数据和 DSH 的 `compaction/prune` 计量。保存失败时请求继续包含原结果。回读会作为新的工具输出进入模型上下文。SQLite 记录先于替换提交，若宿主拒绝提交，已写入记录仍可留在数据库中。

### 文件式证据模式

可在插件配置中显式选择文件模式。默认配置继续使用 SQLite。请为文件模式指定插件自用的独立绝对目录。

```yaml
- id: context-staging
  config:
    storageMode: files
    evidenceDir: !!js dshHomePath('storages') + '/context-staging/session-files'
    enabled: true
    autoStage: true
    finalAnswerTools: [read]
    finalAnswerRetain:
      read: []
    finalAnswerBatch: true
```

文件模式要求按工具声明 `finalAnswerRetain`。未声明时保留该工具的原结果。`[]` 表示无需额外保留原文范围，宿主的截断和外置提示仍保留。指定块或展示行号时，对应片段逐字留在上下文。

正常结束的轮次可收起已进入模型请求、仍可在原位置核验的获准文本工具结果。启用 `finalAnswerBatch` 后，同一轮的多个结果共用一张卡片，结果位置保留各自的 `cs-file-…` 卡号、结果序号、来源和观察序号。PTC 的 `run_code` 仅在能够核实外层展示来自一次获准子调用时参与收起，保留范围按该子工具配置。回读取用当时送达的外层正文和宿主提示。通过 `context_staging_read({ id, part })` 恢复当时的展示。重开或关闭压缩后，同一会话仍可使用原引用。可核验的宿主已存展示使用定点引用，需要时保存展示副本。卡片保存失败时继续保留原结果。

`context_staging_read({ source })` 按确切来源定位已提交的观察。获准的原生 `read` 使用历史调用提供的绝对路径。缺少可靠路径时，来源显示为工具名和结果序号，如 `read #1`。`observation` 是原工具结果的事件序号，可单独使用。`version` 是已展示文本块数组的 JSON 序列化 SHA-256，表示当时的展示，局部读取只覆盖送达的内容。提供多个观察条件时同时匹配。

查到多项时，工具返回候选的 `id`、`part`、`source`、`version` 和 `observation`。同一来源同一展示的重复观察各有一项。换版后可以继续按原卡号及结果序号或观察序号回读。旧文件卡片继续支持原有的卡号和 `part: 1`。SQLite 资料仍由原模式管理。

查询特定块或展示行时可用 `context_staging_read({ id, part: 1, selection: { block: 1, startLine: 3, endLine: 5 } })`。块号、行号和列号均从 1 开始。行范围含首尾行，默认保留末行的原换行符。`startColumn` 和 `endColumn` 指定行内 Unicode 码点位置，`endColumn` 排除指定位置。`selection: {}` 从结果首块开始分页。`maxBytes` 限制每页正文的 UTF-8 字节，单页还受宿主余量限制。

逐字恢复时按块拼接 `pieces[].text`，并原样传回 `unread.next`，直至其值为 `null`。`pieces` 的结束坐标是排他位置，均指当时的展示。`sourceCoverage: 'unknown'` 表示原始工具对象或文件的覆盖范围未知，不能用当时未展示的内容填补。`delivery: 'prepared'` 表示插件已准备本页，实际进入模型请求的正文以宿主结果为准。余量或页尺寸不足时工具会明确提示。小结果在省略 `selection` 且宿主余量足够时仍按原格式返回。

分页在验证同一会话的观察和展示摘要后按需使用只读文件。已有同会话同摘要的必要副本可复用。副本失效时使用原定位重新核验，能验证当时的展示才重建。续读使用观察绑定的参数，文件路径无需传给模型。

不知道卡号时，从 `context_staging_browse({})` 打开本会话的历史目录。把返回的 `snapshot` 和分支 `path`（作为 `parent`）传给下一次调用，逐层查看任务、展示版本或最近观察。每页只列直接子项，默认 10 条，最多 20 条。继续翻页时传回整个 `next` 对象。重开后可继续浏览同一份清单，新资料在重新打开目录时可见。任务按捕获时的请求事件分组，记录缺少任务信息时按卡片归组。

观察条目带来源、展示摘要、观察序号和可用的展示块数。`pending` 表示需要按需从宿主取回，或条目列出的副本有缺口。`readable` 表示同会话的展示副本可打开，回读时仍要验证原观察和内容。`unconfirmed` 表示目录尚无已确认的提交记录。旧记录没有展示块数时明确标记未知。按卡号和结果序号回读已选观察，分支名称仅供导航。目录浏览只检查插件元数据和文件可用状态。

历史调查从本轮首次查阅开始记录。准备答复时调用 `context_staging_phase({ action: "record", citations, openItems })`，其中每个引用提供目录或回读返回的 `id`、`part`、`observation`、`version`，以及拟引用的 `selection`。引用范围必须已经进入本轮的模型请求。只有完整展示已送达时才可省略 `selection`。`openItems` 是仍待核对的事项，可省略。普通浏览不需要提交。

继续查阅后应重新登记。会话正常完成并核验通过后，新打开的目录会出现 `conclusions` 分支。条目保留需求事件、查阅入口、轨迹、未决项和最终答复事件引用。按条目中的 `id`、`part` 和 `selection` 可直接回读原观察。

复核确认需要更正先前的结论时，在同一次登记中传入 `correction: { corrects, change }`。`corrects` 使用本会话已发布的原结论 `id`，`change` 结合本轮明确选择的 `citations` 说明变化及依据。把更新后的判断写在本轮最终答复中。正常完成并核验通过后，目录按答复事件倒序显示新旧两张卡。沿新卡的 `correction.corrects` 打开 `conclusions/<id>`，可核对旧判断及其证据。原卡、原答复和原始证据均保持原样，合并目录中的旧链接仍指向原卡。

需要把多个已发布的结论放在一起查阅时，使用 `context_staging_merge({ action: 'submit', childIds, conclusion })`。`childIds` 使用目录条目返回的结论或父卡 `id`。父卡结论须为非空短文，JSON 编码后最多 512 个 UTF-8 字节。新打开的目录会显示 `merges` 分支。传回 `snapshot` 和子项的 `path`，逐层浏览父卡，或打开单份原结论查看其需求、未决事项和引用范围。合并前的目录快照和续页参数可继续使用。

重开后，按来源或观察序号回读可从定点宿主回执核实已提交的替换。按历史条件找不到已提交结果时，工具可在 `pending` 中列出原文仍在、身份已核实的未提交卡号。若中断发生在首次写入观察路由之前，待核对的卡号可从插件证据目录下已保存的卡片文件名取得。

收到明确的重试请求后，使用 `context_staging_retry({ id })`。文件模式启用时，`autoStage: false` 仍允许该操作。工具沿用原卡号及观察位置，核对当前原文、授权和宿主回执。已提交时返回 `committed`。遇到结果不明、权限失效或冲突时返回 `unknown` 并保留现有证据。重开和普通回读均不会自动重试。

### SQLite 模式的中断和重试

新用户消息进入收件箱、Agent 停止、会话停用或插件配置重载时，未提交的替换会取消。替换提交前会复核 Session 原位置和当前展示内容。期间遇到原生裁剪、压缩或无法确认的表面变化时，保留宿主当前结果。已经提交的替换继续有效。 重试时若证据已被释放或会话引用失效，保留当前上下文。自动召回不会使用待确认、未提交或结果未知的卡片。

取消前已保存的卡片可以按 ID 回读。阶段回执在 `savedIds` 中列出这些 ID，单项和父卡片在取消提示中给出 ID。普通消息保留待处理阶段，后续提交重新核对候选及展示内容。重试相同提交沿用已保存的 ID。停用会话或重载配置会丢弃内存中的待处理阶段，持久化卡片依然可查。

### 存储占用

在 Web 的「通用设置 → 数据管理」中查看上下文暂存总占用及各会话的贡献。计量包括自有卡片、引用元数据和展示快照的 UTF-8 内容字节。同会话复用的展示快照只计一次。搜索索引以卡片索引行和分词文本的 UTF-8 内容字节增量计入 `indexBytes`；它只保存结论、任务、继承事实等插件卡片内容和引用元数据，不复制原始工具输出。向量按浮点分量和映射元数据计入 `vectorBytes`。重试复用同一张卡片时不会重复计量索引；删除卡片、清理会话或自动回收卡片时同步扣回。纯展示快照引用只计引用元数据，不计原文。SQLite 文件页、空闲页、官方会话历史与 Spill 文件均不计入。

关闭或归档会话会释放插件的会话内运行状态，保留已保存的资料。「通用设置 → 数据管理」按会话提供三种清理操作。运行中的会话禁止清理，操作前会再次核对宿主状态。

普通关闭也可能触发宿主移除通知，因此不据此删除资料。点击「核对孤立资料」只检查插件已有会话 ID。仅当公开持久化接口能确认会话不存在，且会话未加载、未运行、未归档时，才提供逐会话确认删除。提交删除前会再次核对。无法可靠核实的后端（包括缺少独立存在性检查的 SQLite 后端）保留资料，不自动清理。

- 「释放展示快照」只释放该会话内由插件保存的展示原文。卡片、搜索索引和已校验的宿主原事件引用仍可检索、回读。回读已释放的快照时会提示展示原文缺失。
- 「删除单张卡片」需要从历史卡片或父卡片复制该卡的 ID。删除会释放它独占的快照，移除其搜索索引行并清理指向它的检索引用；父卡片仍保留历史正文和子卡片 ID，回读已删除的 ID 时会提示卡片缺失。
- 「删除插件数据」释放所选会话的卡片、引用、搜索索引和快照。

清理保留宿主会话、当前文件及官方 Spill 资料。展示快照缺失时，回读以缺失提示结束。释放的 SQLite 页可供插件复用。

### 空间额度、跨水位提醒与自动释放

插件资料共用一个可调整的全局软上限，默认 2 GB（2 GiB，2,147,483,648 字节）。计量继续使用自有卡片、展示快照、索引和向量的实际字节数；DSH 会话历史、Spill 文件及其他官方资料不计入、不扫描，也不会被删除或续期。首次写入先保存资料，再按实占检查，因此允许一次临时超额。

默认在占用跨过 80% 和 90% 时分别记录一次提醒，达到 95% 时按顺序自动释放，直到占用不高于 80%。每次越线只生成一条状态通知，重复检查或重启不会再次提示；占用回落到对应水位以下后再次越线才会重新提醒。设置变更（包括调小额度和恢复默认）同样触发检查。可通过插件配置或「通用设置 → 数据管理」调整以下参数：

```js
{
  quotaBytes: 2 * 1024 ** 3, // 全局软上限
  warningLowRatio: 0.8,      // 80% 提醒
  warningHighRatio: 0.9,     // 90% 提醒
  reclaimRatio: 0.95,        // 达到后自动释放
  reclaimTargetRatio: 0.8,   // 回收到不高于该水位
  reclaimStages: [           // 类别开关与顺序可调整
    { kind: 'archived-evidence', enabled: true },
    { kind: 'archived-cards', enabled: true },
    { kind: 'inactive-evidence', enabled: true },
  ],
}
```

配置也可写在 `storagePolicy` 对象中。默认释放顺序：

1. `archived-evidence`：按最早归档顺序释放归档会话的展示原文；卡片与搜索索引保留，仍可检索和回读卡片，回读原文会提示展示快照缺失。
2. `archived-cards`：仍不足目标时，按最早归档顺序删除归档会话剩余的插件资料（卡片、引用、搜索索引条目和残留快照）。
3. `inactive-evidence`：仍不足目标时，按最久未使用顺序释放非归档、非运行会话的展示原文。

每一类都可单独禁用，也可调整三类之间的先后顺序。所有运行中的会话在所有类别中始终受保护；归档会话顺序优先采用公开工作区服务的归档顺序，不可用时使用插件自己观察到的归档通知顺序。非归档会话的最近使用顺序由插件观察到的会话事件时间与自有资料写入维护，不扫描官方历史。释放展示原文后卡片仍可检索和回读，但读取原文会提示展示快照缺失；删除全部插件资料后卡片回读提示卡片缺失，宿主会话保持可用。

首次写入允许单次临时超额并保留已写入的卡片、快照和上下文替换。若自动释放后占用仍超过软上限（例如全部释放类别已关闭，或剩余资料都属于运行中的受保护会话），插件暂停后续新增压缩，并在插件存储提示中记录一次「已暂停新增压缩」。暂停期间 `context_staging_stage`、阶段提交/记录与合并提交会返回明确原因，压力触发的批量提交也保持原位；不会移除未成功写入的源材料。`context_staging_read`、`context_staging_search`、已有卡片查询、设置页读取与 DSH 原生展示、外置和读取继续工作。增大额度或释放插件资料使占用回到软上限以内后自动恢复，无需重启，并记录一次「已恢复新增压缩」；暂停状态保存在插件自己的 SQLite 中，跨重启保持。

「通用设置 → 数据管理」显示当前占用与软上限、最近告警和自动释放结果，可修改额度、提醒水位、自动回收水位与目标、开关或排序释放类别以及恢复默认。设置页的 `/api/context-staging/storage/quota` 路由使用与存储占用相同的认证要求：GET 读取策略、水位、暂停状态（`paused`）、通知与最近回收报告，PUT 更新策略或传 `{ reset: true }` 恢复默认。

### 聊天卡片与折叠

聊天区在原位置显示已保存的卡片。连续范围只显示一张完整卡片；多区间在较早位置保留可跳转到完整卡片的折叠条，完整卡片只在最后一段出现一次，穿插的用户消息和未收起调用保持在原时间顺序。卡片展示标题（`title` 或 `task`）、ID、最多三行短结论、风险与未决项、该卡片自己的预计压缩前后 Token、净收益与压缩率，以及子卡片数；旧记录没有收益数据时显示「未记录净收益」。合并父卡片默认替代子卡片展示，并列出子卡片数量。

「极简」只改变卡片内容。DSH 的原始行、工具状态、省略提示与过程组由宿主自行显示和折叠。当前宿主没有公开的逐行隐藏或滚动接口，插件不使用跨组件 CSS 隐藏原生行。查看已保存的展示内容请用「在侧栏查看」。只有已确认且存在完整卡片节点的父卡才能收起子卡。未提交、状态未知或待确认的卡片保留状态说明，索引失败时仍可使用原生记录。

### 逐级展开父卡片

「展开子项」只显示下一层直接子卡片，穿插消息保留原位。点「展开详情」查看该卡片，或继续展开下一层。返回父卡片时优先定位仍可见的父卡；收起时，仍能从其他展开分支到达的共享子项保留状态。

收益按每张卡片当次替换计算，不累加子卡收益。展开和收起仅改变插件视图。侧栏按需读取当前会话的资料，不调用模型或回读工具。

### 右侧面板搜索与长资料回读

在会话右侧边栏的引导页打开「上下文暂存」，或点击聊天卡片上的「在侧栏查看」，可在当前会话按 ID、标题、关键词、任务或风险与未决项搜索卡片，并按类型与任务筛选。列表只包含当前会话的插件卡片元数据，不包含原文。面板复用官方右侧边栏的 tab 类型与 `sidebar.right.pane.tab` 席位，不添加自定义顶栏或覆盖原生聊天。

选择卡片后，面板显示完整结论、风险与未决、事件范围及子卡片入口；合并父卡片只展示结论与归属，并引导打开子卡片逐层查看。普通卡片和阶段卡片通过 `/api/context-staging/evidence` 按证据来源、文本块及行范围加载历史证据，每次最多 200 行，可逐段翻页、切换证据块、自动换行或直接输入起始行与行数。

「展示快照」来自插件保存的可见内容。「已核验会话记录」按原事件与 SHA-256 核对。正文中符合临时全文提示格式的文字只标为「来源未核实」。面板不解析定位符、不自动打开临时文件，也不从请求范围以外复制提示原文。请在 DSH 原始记录中核实来源和访问条件。

面板浏览只请求插件自己的卡片索引与证据路由，不调用 `context_staging_read`、不向会话追加事件、不修改聊天滚动位置，也不会触发新的模型请求。卡片被回收或删除、展示快照缺失、会话引用已变化/不可读时分别如实提示且不替代来源；卡片索引或证据路由不可用时仅在侧栏显示错误与重试，原生聊天继续可用。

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

### 当前会话输入统计

在会话右侧「上下文暂存」展开「当前会话输入统计」。按需读取，点击「刷新」更新。展示最近一次请求的输入、已登记阶段的待压缩预计收益、总输入与未缓存输入的平均值和峰值、缓存读取与写入、样本覆盖和最近 12 次请求。卡片、管理回执、回读新增与收起、自动召回单独估算。实际输入来自宿主的用量事件，缺失项标为不可用。估算不能当作未安装插件的实测差额，也不等于最终账单。

统计只覆盖本次打开后观察到的活动，含失败尝试。最多跟踪 128 个活动会话，切换时按会话隔离，重开后不扫描历史补数。已经归档、销毁或超过容量的会话释放内存统计。原生回读按工具配对，PTC 只计可以确认的独立、完整、逐字展示。

### 固定工具档位

Profile 插件配置的 `toolSet` 默认为 `full`（全部七项）。`minimal` 只注册 `context_staging_phase`、`context_staging_search` 和 `context_staging_read`。精简档可在明确授权的名单上复用最终答复，也能显式提交阶段、检索和回读；手动单卡保存、合并、纠正和向量补齐需完整档。已有本地嵌入的自然补齐不受影响。档位固定于插件加载时，适用于该实例，不能按工作区或在设置页热切换。修改 profile 时保留 `snapshotPath` 等原有配置。

### 复用已授权查询后的最终答复

如果某个原生只读工具的结果可以在交付答复后归档，在 profile 的插件 `config` 中设置 `finalAnswerTools: [ticket_trace]`。示例名称需换成实际工具名。默认名单为空。仅列出你确认允许整份归档、无需持续展示原文的工具。单次模式针对原生工具，名单中排除 `run_code` 和暂存插件自身。`enabled` 和 `autoStage` 都开启才会生效。

默认单次模式仅当本轮有一个独立调用、对应的成功文本结果和明确正常停止的最终文本答复时，插件才在宿主关闭本轮前复用这份答复。保留原生工具调用和完整答复，每个工具的历史结果原位显示自己的开头片段、必留原文及回读卡号。不会额外请求模型写摘要，也不复制推理块到卡片。按卡号可取回答复或原始展示。多次调用、来源变化、用户插话、输出超限或中断时保留当前材料。插件不判断答复内容是否正确，也不保证模型会按要求使用工具。

### 连续和并行的只读查询

默认 `finalAnswerBatch` 关闭，原来的单次只读归档行为不变。要把同一轮的多个已授权结果关联到同一份答复，可以在插件配置中显式启用。示例只用于来源固定的合成工单查询。

```yaml
finalAnswerTools: [ticket_trace, ticket_schema]
finalAnswerBatch: true
finalAnswerRetain:
  ticket_schema:
    - { block: 1, startLine: 2, endLine: 4 }
```

每次查询的名称和参数留在原位。每份工具结果各自显示第一块的开头（最多 4 行和 240 个 UTF-16 码元），以及属于该结果的必留原文。省略提示带有 `context_staging_read`、共享卡号和结果序号。原文坐标、摘要校验值和模型结论留在卡片里，历史工具结果不再重复说明如何处理新任务。仅把已经送达的最终正文作为模型结论，不把它标为独立验证过的事实。总收益扣掉全部引用及保留原文后必须为正。每次按 ID 读到的多来源证据均带事件号；按行回读用对应的 `selection.sourceSeq`。

可选 `finalAnswerKeepFirst: true` 只跳过宿主第 1 轮的最终答复自动归档，留下一轮完整查询供后续参考。默认关闭。会话重开不会重计轮号；首轮没有查询时也不延至下一轮。显式提交与宿主原生压缩不受此项限制。该策略会增加上下文占用，不能保证模型主动取证。

可选 `finalAnswerKeepLatest: true` 按会话与本轮实际调用的只读工具名称集合保留最新一轮完整结果。调用顺序、参数和重复次数不区分类别。例如连续查询三批时，第 2 批完成才收起第 1 批，第 3 批完成才收起第 2 批。若下一轮未使用同组工具，最新一批仍保留原文。此项默认关闭。与 `finalAnswerKeepFirst` 同开时首轮独立跳过，不参与轮替。

只在后续同组查询完成、宿主仍开放新轮次时替换旧结果。按会话记录原事件号、工具名与摘要，跨进程重开时按事件号复核授权、保留规则、原始展示与答复；失效或不再有净节省的材料保持原状。手动回读、显式阶段提交和官方压缩仍独立运行。最新完整结果尚无卡号，可直接在上下文中使用。

自动批次只接受明确名单中的成功、成组、完整文本查询。对 `run_code`，每次只允许一个已批准的内层工具，外层必须只逐字打印单块结果。额外工具、交错的用户输入、未配对、失败、混合说明或来源变化将保留整个自动批次。对需要跨越用户消息、保留某些调用或手动指定不同阶段的任务，仍使用显式 `context_staging_phase` 的 `ranges`、`retainSeqs`、`carry` 和 `retain`。

`finalAnswerRetain` 按工具名配置既有的展示块和行号，适用于该工具每份结果。坐标按展示文本从 1 开始，省略两个行号则保留整块。坐标越界不执行本批替换。保留片段连同 SHA-256 和原坐标传给父卡，重开后仍可定位。只为结构稳定的工具使用固定坐标。未配置范围时，不会自动猜测所有必须保留的数字。

### 回读临时证据与再次收起

已有卡号直接调用 `context_staging_read({ id })`。工具输出尾部标记的 `2/3` 表示三份结果中的第二份。用 `context_staging_read({ id, part: 2 })` 可单独取回它；只需几行时用 `context_staging_read({ id, part: 2, selection: { block: 1, startLine: 3, endLine: 5 } })`。序号从 1 开始，按保存的工具结果顺序排列。`part` 与 `selection.sourceSeq` 二选一，不能配合 `view: 'card'` 或父卡目录使用。

启用 `autoStage` 后，完整、单份和行范围回读在本轮内保持可用。最终正文明确正常停止时，原生调用按调用 ID 匹配所有并行结果；整组逐项核对本会话已提交卡片、原文可恢复性和实际展示。保留读卡调用与参数，只在各自原位把有净节省的结果换成带原卡号的短提示。若宿主仅报告正常轮末且已有可见答复，沿用整组简短回执。单次 `run_code` 只逐字打印一份独立回读的单块原文时也可收起。每次重复读取独立处理，不再跨轮暂留最近一份。原快照和新增答复继续保留，不另建卡片。

卡片概要与非空完整搜索仅在本轮后续核验过全部命中卡片的证据后才会收起。未选择的命中、空结果、分页、纠正提示、混合业务调用、显式保留、缺失或出错的同组结果、来源发生变化及被中断的交互不自动删除。存在待提交的阶段登记时优先处理阶段。中断后不回扫补处理。

### 压缩调用与回执

建议把提交操作放在独立的 `run_code` 调用中，只打印工具返回的 JSON 或已提交的单张卡片 ID。原生工具也可以直接调用。只要同一段程序还调用了其他工具、打印了额外内容，或者有失败、跳过项、未核实的提交或被中断的交互，插件就保留原记录。推荐和纠正不参与这项精简。搜索和回读按上面的规则处理。

`registered` 只表示阶段已登记。达到批量门槛并确认提交后，先前的登记调用才可以收起。单卡和阶段提交的回执会留给模型查看，等后续助手消息出现后，再把已确认的调用和结果一起替换为简短的 `Staged.` 提示。重复尝试同一步不会提前收起回执。合并成功后，父卡已经包含新的结论，纯合并调用可以在下次请求前替换为 `Merged` 和父卡 ID。

单独的保存调用可以包含推理块。若同一条助手消息还包含对用户的说明或并行调用，则保留整组。默认开启的 `autoStage` 会在本轮正常结束后处理已经有后续助手答复的回执，同一会话下次重开时无需恢复待处理队列。中断或异常退出时不追补。原生单卡提交估算净收益时会扣除短提示的预计占用，实际请求仍受工具参数、推理与后续答复影响。

精简只处理插件启用期间观察到的完整交互。原始会话事件仍保留，不扫描旧会话补处理。卡片位置、来源和逐字保留片段仍可回读。模型可见的父卡只列直接子卡数量和查询方法；用 `context_staging_read({ id, view: "card" })` 按需取得完整子卡 ID。历史版本已保存的完整目录保持可读。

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

推荐只返回当前会话中该任务仍可合并的 ID。提交会逐张复核当前请求中的位置，跳过宿主已经替换的卡片并返回原因。至少两张合格子卡且父卡片能节省上下文时才提交。父正文出现在最后一张选中卡片的位置，较早的选中位置留下父卡片引用，未选消息保留原位置。可以直接确认没有 `task` 的卡片，提交方须先确认它们属于同一任务。已有任务名不同的卡片不能合并。引入位置元数据前保存的卡片仍可按原 ID 回读。 合并会逐层保留明确选中的逐字片段、来源坐标和摘要，并把它们计入新卡成本。无法确认片段完整性的旧父卡不参与再次合并，仍可按 ID 回读。

使用 `context_staging_read({ id, view: "card" })` 查看父卡片及其直接子卡片 ID，按需要逐个查看下层。对有原始证据的卡片使用 `view: "evidence"` 或省略 `view`。回读只读取指定卡片或其证据，恢复后得到的工具结果也可在新阶段收起。

### 复查旧快照

使用原生工具重新读取来源。确认同源并读完结果后，传旧卡 ID 和当前结果的 Session 事件号给 `context_staging_review({ id, currentSeq })`。阶段卡还需传旧结果事件号 `sourceSeq`。合并卡请选取有对应证据的子卡。来源身份不确定、原生读取失败或临时资料过期时，省略 `currentSeq`，复核会明确返回 `unverified`。

`unchanged` 表示已展示的证据一致，可继续使用原卡。`changed` 指出第一处展示差异，旧结论保持原样。复核只比较当时的展示快照和本次已经读到的展示结果。官方预览中的临时定位符可轮换，省略内容和临时全文的状态仍未核实。

复核确认需要纠正旧结论时，用相同的事件号再次调用，加入 `correction: { conclusion, change }`，写下更新后的结论和修改依据。返回的 `correctionId` 可单独回读。旧卡的正文和证据原样返回，并附一条指向最新明确纠正的提示。普通引用和父卡阅读按各自的卡片内容显示。

停用压缩后仍可显式复查和按 ID 回读。确认纠正会写入新卡片，与其他压缩写入一样受用户开关和额度暂停约束，并返回对应的明确原因；手动清理释放展示原文后，复查会返回 `unverified`，不会写入纠正。

### 会话内检索

用 `context_staging_search({ query })` 在当前会话的插件卡片中查找，中文按连续字词匹配，其他语言不区分大小写并支持词前缀。传 `id` 或直接把卡片 ID 作为 `query` 可精确定位。只索引当前会话的插件卡片结论、任务、继承事实和保留片段，不索引原始工具输出、官方历史或历史快照；查原始文件内容继续使用宿主原生工具。

可用条件包括 `type`（`stage`、`phase`、`parent`、`correction`）、`source`（`tool`、`phase`、`merge`、`review`）、`task`、`sourceSeq`、`from`/`to`（ISO 8601 或毫秒时间戳，包含边界）、`updated`（是否已有确认纠正）、`corrects`（纠正目标卡 ID）以及 `reference` 与 `referenceDirection`（`any`、`referencing`、`referenced`）。条件可与 `query` 组合。确认纠正会更新 `updated` 和最新 `correctionId` 关联；删除卡片、清理会话或自动回收会同步删除索引行和指向已删除卡片的引用，已删除正文不再被召回。

每条线索先返回 ID、类型、标题、简要结论、已知创建时间、简短归属路径 `path`（从最高层父卡到本卡）及引用关系；`related` 列出因跨层继承内容重复而合并的卡片 ID，子卡独有结论仍单独命中。检索不会展开卡片证据。升级前保存的旧卡没有记录创建时间，结果省略 `createdAt`，时间条件不会把它们当作升级时间或近期卡片。

默认每页最多 5 条且整个回执估算不超过 1,000 Token；可用 `page`、`pageSize`、`offset` 和 `maxTokens` 调整或请求更少。部分结果能装入预算时返回 `truncatedByTokens: true`、`hasMore: true` 和前进后的 `nextOffset`，沿 `nextOffset` 继续可无遗漏读取。若预算连当前页第一条结果都容纳不下，检索明确报 `Search token budget … is too small to return the first result`，不会返回 `hasMore: true` 却保持同一 `nextOffset`，也不会跳过该条；请增大 `maxTokens` 或减少请求数量后重试。插件配置 `searchPageSize`、`searchTokenBudget` 可改默认值，也可在工作区覆盖中分别设置。

索引与卡片保存在同一插件 SQLite 中，使用 FTS5。写入卡片失败不会阻断暂存；索引写入在保存点内与卡片一同提交，失败时保留已保存卡片并在下次检索时修复。正常索引下，精确 ID 与关键词只读取命中行及其必要的父卡、子卡和纠正关系；同步用集合查询只取出缺失、孤立或 FTS 不一致的行，健康库重开不会拉取所有快照正文或逐卡检查、重写全文索引。只有索引缺失、损坏或旧库回填时才按需读取缺失快照并补齐索引。索引表缺失、损坏或插件停用时，仍可按 ID 回读卡片和证据，关键词检索降级为仅扫描当前会话已有卡片元数据，并在下次打开或检索时重建缺失索引。关闭压缩后检索与浏览仍可用；存储额度暂停新增压缩时，已有卡片仍可检索和回读。

### 本地语义与混合排序

在插件配置中提供 `embeddingBaseUrl` 和 `embeddingModel` 后，可为卡片补充本地向量召回。`embeddingBaseUrl` 是本地 OpenAI 兼容服务的基址，例如 `http://127.0.0.1:54841/v1`，实际请求其 `/embeddings`；`embeddingModel` 例如 `embeddinggemma-2-f16`。可选 `embeddingTimeoutMs` 默认 2000，`sqliteVecPath` 可指定 sqlite-vec 扩展路径，省略时解析已安装的 `sqlite-vec` 包。扩展列在可选依赖中，未安装时不阻断插件安装；本地 `link:` 安装可在工作树执行 `npm install` 获取该可选依赖。

仅接受回环地址（`127.0.0.1`、`localhost`、`::1`），拒绝重定向、非本地地址和在线回退；不会自动启动模型或读取外部记忆库。只有卡片的任务、结论和继承事实组成的精简文本会发送到本地嵌入服务，不发送原始工具输出、历史快照或外置引用，也不解析引用加载文件。核心压缩不等待嵌入请求。

本地服务暂时离线时，卡片仍按全文保存和检索，缺失向量保留待补。新保存卡片或带语义查询的 `context_staging_search`（不含精确 ID 与浏览条件）等自然事件会触发限量补齐：每个事件最多为当前会话排入 `backfillBatchSize` 张缺失卡片，默认 8，范围 1 至 1000；同时进行的卡片嵌入请求受 `backfillConcurrency` 限制，默认 2，范围 1 至 32。后台补齐不阻塞压缩和全文查询，不启动空闲轮询，也不会重复计算已成功的卡片。服务恢复后，下一次自然事件会继续补齐缺失的卡片。

需要一次补齐当前会话全部缺失向量时，调用 `context_staging_backfill({})`。它按 `backfillBatchSize` 分批、以配置的并发处理所有缺失卡片，返回 `status`（`completed`、`partial`、`unavailable` 或 `disabled`）、`model`、`reason`、`requested`、`embedded`、`failed` 和 `remaining`。服务失败时保留已成功的向量并提前停止本轮，剩余卡片等待下一次自然事件或手动补齐。补齐队列按会话与卡片去重，手动与自然触发共享同一待处理任务；只查询当前会话的插件卡片元数据表 `card_index` 和向量映射，不扫描原始会话日志、历史快照正文或临时目录。删除卡片、回收归档卡片或插件卸载会移除对应待处理任务并忽略迟到响应；有效向量写入成功后才执行存储水位检查。

配置可用时，关键词结果与本地向量结果按 RRF（排名常数 60）融合，回执 `searchMode` 为 `hybrid`，`vector` 标明 `backend: "sqlite-vec"`、模型、维度和命中数。缺少配置时 `vector.status` 为 `disabled`；扩展加载失败、嵌入服务离线、超时或返回错误时为 `unavailable` 并给出 `reason`，查询仍按纯全文 `fts`（索引损坏时为 `scan`）返回。查询向量成功且当前会话存在匹配卡片向量时回执 `searchMode` 为 `hybrid`。向量 KNN 查询先用 `rowid IN` 限定当前会话与模型，单次连接查询直接返回卡片行，不再按全库计数选取 k 或逐卡取回；当前会话向量超过 sqlite-vec 的 k 上限时分段检索并合并排序，分页和筛选仍在完整候选排序上进行，不会因其它会话近邻或数量被遮挡。向量和映射计入存储占用的 `vectorBytes`，随卡片删除、手动清理、归档回收和索引重建一并释放；延迟返回的嵌入结果不会复活已删除卡片，取消后重试也不会重复嵌入同一张卡片。有效向量写入提交后会立即执行存储水位检查，因此单靠向量写入跨过提醒、回收或软上限时也会及时记录预警、执行回收或暂停新增压缩。

插件只维护一套有效向量空间，以当前 `embeddingModel` 与响应维度标识，真实服务地址不参与标识。重启、只切换主对话模型或仅更换兼容的本地地址（同模型、同维度）时保留已有向量，不重建。更换为不兼容的嵌入模型（即使维度相同）或同一模型返回维度变化时，先清除插件自有的 `card_vectors`、`card_embedding_map` 及空间元数据，再复用自然事件或 `context_staging_backfill` 按批重建；清理不触碰卡片正文、FTS 全文索引和快照，不读取原始会话事件或重新获取原文，重建仅覆盖当前会话已有的 `card_index` 卡片。重建期间旧向量不再参与查询，关键词或按 ID 回读保持可用，其余会话的旧向量被清除但不会由当前会话事件重建。向量空间清理后，旧空间或旧维度的在途任务或查询迟到返回时，按空间版本及库内模型/维度核对后丢弃，不会写回新空间、污染维度元数据或触发重建，迟到的旧查询只降级为全文结果。健康库通过空间元数据快速识别当前模型，不逐次扫描向量映射；旧版仅含维度的元数据在首次采用前核对一次。重建向量继续通过映射触发器计入 `vectorBytes`，清理或删除会话时同步释放。

### 限时自动召回与折叠提示

插件的 `autoRecall` 默认开启，是独立于压缩的开关。每条有检索意义的新用户消息到达时，插件只在当前会话卡片中查找相关线索；单独的短确认（如“继续”“好的”“ok”）以及工具续步、PTC 步骤和插件注入消息都不触发。同一消息不重复召回。一次注入后，接下来的两轮跳过同卡与相同摘要片段。关键词匹配任务名时提高相应卡片的排序，父子重复传递的相同内容只展示一次。已确认纠正时优先提供新结论，显式旧 ID 回读仍可查到历史证据。明确检索不受两轮窗口限制。

线索只包含卡片 ID、类型、标题和简要结论，不展开证据、不读取或打开官方定位符、不自动调用任何工具。模型需要时再用 `context_staging_read` 按 ID 回读。关键词候选只读查询主线 `card_index`/`card_fts` FTS5 索引，并限定候选数（默认 24 条，随 `recallMaxResults` 调节，范围 24–96），不逐轮扫描全部卡片或读取快照正文；再按用户消息关键词与卡片任务、结论和继承事实的重合度判断，默认至少达到 0.3 且多词消息至少命中两个词。自动召回不调用全量索引同步、修复或重建；索引缺失或查询失败按关键词来源故障冷却。当前会话还没有已保存卡片时直接跳过召回，不发起嵌入请求。默认最多 3 条，整条提示（含提示头）估算合计不超过 200 Token；预算不足时少给线索，连一条也放不下则不注入。

召回默认以折叠行显示线索数量与估算 Token 占用，点击后可查看摘要。开启 `recallSilent` 时，插件不显示该行，但仍向模型提供精简线索。需要完全关闭自动提示时请关闭 `autoRecall`。

关键词查询与可选的本地语义查询并行启动，共用同一单调时钟截止时间，预算为可调的 `recallTimeoutMs`（默认 300 ms）。每个来源在启动前和返回时都检查截止时间：同步 SQL 或评分阻塞事件循环、越过截止时间才返回的结果作废并按超时处理，截止前已经完成的部分结果保留；全部没有结果时跳过，迟到的结果不会在之后注入。300 ms 是来源等待预算，不是端到端进程时长上限，提示组装、健康记录和同步阻塞耗时另计。每个会话按查询来源记录连续失败：连续 2 次失败后该来源冷却 `recallCooldownMs`（默认 30,000 ms），冷却只跳过该来源，嵌入离线或向量空间故障时关键词召回继续工作；冷却状态保存在插件 SQLite 中，重开同一会话仍生效。`recallFailureThreshold` 可调连续失败次数。

语义查询直接复用上文的 `embeddingBaseUrl`、`embeddingModel`、`embeddingTimeoutMs` 与 `sqliteVecPath` 配置及主线向量空间：只接受本机回环地址，只向本地服务的 `/embeddings` 发请求，非回环地址会被忽略，不会回退到在线服务；自动召回只读查询已有 `card_vectors`，使用主线的本会话/模型预筛、空间版本校验和受限的 k 候选上限（默认 16，随 `recallMaxResults` 调节，范围 16–64），按余弦距离不超过 0.4 的结果补充线索。自动召回不调用手动检索在超过 k 上限时的全量分段补齐，不重置向量空间，也不在召回内触发后台补齐或重建；这些修复仍由手动 `context_staging_search` 与 `context_staging_backfill` 保留。未配置、没有本会话模型向量映射时跳过语义查询且不发起嵌入请求；sqlite-vec 不可用、本地服务不可用、向量查询失败或空间/维度不匹配按语义来源故障进入冷却，不阻止关键词线索注入。召回提示不写入快照、索引或向量，不改变存储占用。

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
node test/acceptance.js --native --search
node test/acceptance.js --native --hybrid
node test/acceptance.js --native --backfill
node test/rebuild-acceptance.js
node test/recall-acceptance.js
node test/acceptance.js --safe-cancel
node test/acceptance.js --safe-cancel-stop
node test/acceptance.js --safe-cancel-prune
node test/acceptance.js --safe-cancel --real
node test/acceptance.js --native --workspace-lifecycle
node test/acceptance.js --native --workspace-lifecycle --real
node test/acceptance.js --native --snapshot-review
node test/acceptance.js --native --native-handoff
node test/acceptance.js --native --native-handoff --real
node test/acceptance.js --native --session-reference
node test/acceptance.js --native --dedup-snapshots
node test/acceptance.js --native --manual-cleanup
node test/quota-acceptance.js
node test/quota-acceptance.js --real
node test/quota-pause-acceptance.js
node test/quota-pause-acceptance.js --real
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
node test/acceptance.js --drilldown-cards
node test/acceptance.js --nested-retain
node test/answer-acceptance.js
node test/answer-acceptance.js --multi
node test/answer-acceptance.js --parallel
node test/answer-acceptance.js --parallel --measure
node test/stats-browser.js
node test/answer-acceptance.js --long
node test/answer-acceptance.js --rolling
# 可选：在已启动的本机 GMD 上计量固定答复下的整份请求，逐个仅生成 1 Token
node test/answer-acceptance.js --measure
node test/answer-acceptance.js --long --measure
node test/acceptance.js --retain-lines
node test/acceptance.js --retain-lines --real
node test/spill-acceptance.js --ranged
node test/spill-acceptance.js --crash-recovery
node test/spill-acceptance.js --crash-recovery --real
node test/acceptance.js --real --verify test/.acceptance-<capture>
```

运行验收需设置 `DSH_INSTALL_DIR` 为本机 DSH CLI 包目录，以及 `DSH_NODE_EXECUTABLE` 为本机 DSH 使用的 Node。脚本安装 bundle 到工作树下独立的 headless profile，校验默认数据库路径，并保留合成数据的请求和 usage。非 `--real` 模式用同进程的脚本化环回响应器。`--real` 只转发到 `http://127.0.0.1:54841/v1` 的 GMD `summarymodel`，若路由未验证或不可用即失败。`--verify` 读取已有捕获文件并执行同一套断言。

PTC 验收在临时 headless overlay 中关闭内层文件沙箱，以兼容运行验收的外层 `workspace-write`。`--multi-range-prune` 在提交前调用官方裁剪器，让其中一段失效，再核对其余独立区间的提交和下一次请求。

`--safe-cancel` 在快照前、快照保存后和提交后注入用户消息，检查后续出站请求、卡片 ID 和逐字回读。`--safe-cancel-stop` 在快照保存后发送公开停止操作并继续会话。`--safe-cancel-prune` 在同一位置调用官方结果裁剪，核对裁剪结果留在请求中，同时仍可按原 ID 读取归档。三个用例都核对合成源工具只执行一次。

`--crash-recovery` 在快照事务写入、保存后未替换、替换持久化后未登记三个边界强制结束隔离进程，并模拟一次替换位置无法核实。每组在同一 Session 重开，检查首次请求、在途登记和官方 Spill 文件过期后的预览回读。重开只回收已确认未替换、无需保留且能由持久化事件恢复的孤立引用。主动取消、唯一展示副本、可能的临时全文提示、仍被关联或结果不明的资料均保留。重开后的请求会提示保留的未提交或结果不明证据 ID。使用 `context_staging_read` 的 `view: "card"` 可查看状态，使用 `view: "evidence"` 可回读当时的展示内容。

`--session-reference` 在宿主实际替换及官方工具结果裁剪后重开同一会话，核对原事件、显示投影和请求。`--history=10000` 增加合成的仅日志历史，并分开记录宿主重开和定点读取。Spill 测试覆盖实际预览、无预算、无后端、官方保存失败、插件保存失败以及外置文件消失后的回读。记录见 [验收证据](test/EVIDENCE.md)。

`--manual-cleanup` 使用隔离宿主的环回 HTTP 路由尝试清理运行会话，再从其他会话清理已结束会话的插件资产。重开原会话分别核对快照缺失、卡片缺失及宿主历史。

`--native --search` 在隔离 headless DSH 的脚本化环回组中验证中文关键词与精确 ID、跨层去重与归属路径、纠正关系筛选、分页与 Token 预算，以及检索后按 ID 回读卡片和证据。

`--native --hybrid` 先核对本地 GMD 清单及 `embeddinggemma-2-f16` 实际嵌入路由，再在隔离 headless DSH 中通过本地记录代理调用该本地嵌入服务，验证 sqlite-vec 实际加载、关键词与语义结果融合、同义改写命中且原始输出不进入嵌入请求；同时运行离线服务、缺少配置和 sqlite-vec 扩展加载失败三组，确认仍可按全文检索且不回退在线。

`--native --backfill` 在隔离 headless DSH 中先让本地嵌入代理离线，验证离线期间卡片压缩与全文查询不等待；恢复代理后，通过新卡片和语义查询自然事件触发限量补齐（`backfillBatchSize=2`、`backfillConcurrency=1`），验证批量边界、受控并发、无空闲轮询、原始输出不进入嵌入请求且补齐后语义可查，最后调用 `context_staging_backfill` 补齐剩余卡片并验证其语义命中。嵌入请求只经本地代理转发到已验证的本地 GMD 嵌入路由。

`node test/rebuild-acceptance.js` 在隔离 headless DSH 中复用同一独立 home、工作区与会话，依次验证重启、兼容地址变化不重建，以及切换到不同模型别名（经本地代理对已验证的本地 GMD 768 维嵌入做固定正交分量反转，模拟同维不兼容编码）时旧向量退出、重建期间全文查询与卡片/证据回读可用、逐批重建后新空间混合检索可用；同时验证其他会话旧向量被清除但不重建、仅嵌入当前会话卡片精简文本、宿主会话历史只追加和日常环境不受影响。

`test/recall-acceptance.js` 在隔离 headless DSH 中通过真实插件接口验证自动召回的外部行为：有意义消息才触发、短确认与工具续步跳过、默认双预算（最多 3 条、200 Token）、全局和工作区组合、关闭与静默、共用 300 ms 超时预算、部分结果、全跳过、迟到不注入以及冷却；并验证复用主线 FTS、本地嵌入配置与向量空间后的召回实现。脚本记录的部分/全超时等待是端到端观测值（含宿主进程内调用与提示组装开销），来源预算由单元测试确认。默认使用本地环回脚本化 LLM 和嵌入服务，不访问在线模型。加 `--real` 时只把查询转发到本机 `http://127.0.0.1:54841/v1` 的 `gmd/summarymodel`，并用本地 `embeddinggemma-2-f16` 探测嵌入服务：脚本已存储的 4 维卡片空间遇到真实 768 维查询向量时，自动召回只记录语义来源故障而不重置或重建已有向量空间，关键词线索仍返回。`test/rebuild-acceptance.js` 的向量计数夹具关闭自动召回，避免把召回查询嵌入计入检索与重建的输入计数；召回行为由前述召回用例单独验证。

`--pressure-check` 验证低于批量门槛的已登记阶段在提前跨线时收起，持续高占用时后续阶段保持原位。`--native-handoff` 使用宿主的官方裁剪和压力摘要，核对下一条实际请求的查询提示及摘要后和重开后的逐字回读。

真实主验收检查下一条完整出站，包括历史推理和工具参数，再按原工具调用 ID 核对替换与回读。如果模型自行在推理或其他消息中复述了原文，该文本会随其原消息保留。预计的单卡收益由插件估算，实测输入以 GMD 返回的 usage 为准。
