# Issue #1 验收记录

基准 `a093b865ebb42e79112a2efd73f251f30e3765fd`，分支 `issue/1-readback`，DSH `0.3.0-rc.1`。真实模型仅经 GMD 官方环回端口使用 `gmd/summarymodel`。验收启动前由 `/v1/models` 确认 `owned_by=ghostmodeldeck`，转发器限定地址、路径和模型，禁用重定向。

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `node --test test/staging.test.js` 首轮 | 1 | 新增回读规格先于实现，缺入口模块 |
| `npm test` | 0 | 4 项通过，覆盖逐字回读、重新加载插件后回读、会话隔离、阅读资格、保存失败以及提交失败后重试 |
| `node test/acceptance.js --native` | 0 | 官方 CLI 离线安装的关闭、开启、保存失败三组均通过。默认快照路径实际写入。下一次完整请求消息为 13,017 → 5,671 字节 |
| `node test/acceptance.js --real` | 0 | 最终安装态真实 PTC 对照 `.acceptance-r2ILgL`，两组安装与 CLI 均退出 0，均发出 4 次模型请求。完整比较请求的原标记消失、单卡片、输入下降和按 ID 逐字回读均通过 |
| `node test/acceptance.js --real --verify test/.acceptance-UHjz6s` | 0 | 只读复验真实 PTC 对照，每组 4 次模型请求。首次展示标记与上游截断提示，替换后下一条完整请求的标记消失、卡片一次，按 ID 调用读取后逐字相同 |
| `npm_config_cache="$PWD/test/.probe/npm-cache" npm pack --dry-run --ignore-scripts` | 0 | 包内含 manifest、patch、运行入口、两种 locale、图标和 README |

最终安装态真实 PTC 样本的比较请求均为第 3 次，消息体从 43,112 降至 34,679 字节，GMD 输入从 11,752 降至 9,221 tokens。四次请求的总输入从 44,096 降至 41,751 tokens，总输出分别为 559、485 tokens。独立 DSH 起停的本轮总耗时分别为 17,137 和 10,314 毫秒，两组各一次，未测重复运行或控制缓存热度。

较早的直接导入 PTC 样本 `.acceptance-UHjz6s` 通过同一套出站断言。比较请求消息体从 43,489 降至 34,992 字节，GMD 输入从 11,820 降至 9,271 tokens。四次请求总输入从 44,294 降至 41,735 tokens，总输出分别为 439、1,163 tokens。比较请求中的结论卡片只占原工具结果的一条消息，提交工具参数和阶段用户指令保留自己的结论文字。

首次从受限 shell 运行 PTC 时，headless 子程序因嵌套 macOS `sandbox-exec: sandbox_apply: Operation not permitted` 退出，各组 DSH 进程正常结束，但工具全部失败，验收退出 1。父会话从获准的独立进程成功复验。安装态的中断样本 `.acceptance-lSdNDB` 随环境切换停止，重新启动前已确认进程退出。每次隔离运行都使用独立的 home、工作区和合成文本。

原生工具真实模型补充对照保留了三个严格失败样本 `.acceptance-98RoxQ`、`.acceptance-X3gO27` 和 `.acceptance-z8TeBH`。第一组启用实例还出现一次错误的 `sourceSeq` 后重试。三组实际都完成了原位替换、输入下降和回读，但模型在 `assistant.reasoning_content` 自行复述合成标记，下一次完整请求仍有一份标记，所以 `--native --real` 退出 1。最后一组由官方 CLI 安装，第三次请求的输入为 8,943 → 7,001 tokens。插件的替换范围是原工具结果，助手消息原位保留。失败样本保留在工作树的忽略目录。

离线响应器不调用模型，它用于固定工具调用序列并检测实际 DSH 传输结构与存储失败。真实请求只保留在隔离工件目录，本文只记录脱敏的指标与观测。

## 官方 Session 定点回读与 Spill 共存

以下轮次在同一版本的隔离 headless DSH 安装态运行。脚本化环回响应器只固定工具调用和采集实际请求，无模型推理。所有文件均为合成内容，运行目录位于工作树。

| 命令 | 退出码 | 工件与验收结果 |
| --- | ---: | --- |
| `npm test` 红轮 | 1 | 新增引用测试发现原实现读取 SQLite 文本，未调用 Session 定点接口 |
| `npm test` 绿轮 | 0 | 6 项通过。验证单事件范围、内容校验失败、必要投影快照、跨会话 ID 拒绝和旧行为 |
| `node test/acceptance.js --native` | 0 | `.acceptance-O58fsL`，关开两组下一请求的消息为 13,017 → 5,671 字节。保存失败组仍含原文 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-jXPOL6`，插件替换、官方裁剪分别重开且按原序号回读。安装、首次进程、重开进程均退出 0 |
| `node test/acceptance.js --native --session-reference --history=10000` | 0 | `.acceptance-893k61`，增加 10,000 条仅写入日志的 `request/context` 事件。两个重开组均命中相同大小的原结果 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-WUMRj8`，六组安装与宿主退出均为 0，成功外置组重开也退出 0 |
| `node test/acceptance.js --real --verify test/.acceptance-r2ILgL` | 0 | 复验首波 GMD 捕获。比较请求 11,752 → 9,221 输入 tokens，标记消失、单卡片和逐字回读断言全部通过 |
| `node test/acceptance.js --real` | 1 | 新候选 `.acceptance-DRVEmV`。两组原生 PTC 子进程遇到 macOS `sandbox-exec: sandbox_apply: Operation not permitted`（退出 71），开启组的本地 GMD 最后一次请求另返回 HTTP 503 `model_not_ready`。未提权、未回退、未把失败样本计入通过 |

**引用适用范围。** `Session.readEvents(seq, seq + 1)` 给出原始不可变事件。`Session.deriveEventMessage(event)` 给出投影。两块合成文本分别含内容和末尾有空白的截断提示，两个块的结构摘要在替换前、替换后和重开后相同。拼接内容的摘要与首次实际出站工具消息一致。官方 `toolResultPruner.pruneSession()` 在关闭组实际替换了原表面，重开的出站请求含裁剪提示且原中段标记消失。仍能按原事件序号读出原先展示的两个块。开启组重开后按卡片 ID 回读，原夹具工具调用在请求历史中仅出现一次。

普通纯文本结果及实测 Spill 预览的原事件与展示投影一致，SQLite 仅保存卡片、会话内序号及内容摘要。读取从当前 Session 取该事件并核验摘要。投影有差异时，单元测试证明 SQLite 保留逐块快照，重开后可在引用接口失效时读取。旧数组格式继续可读。缺失或校验失败的引用会返回明确错误。覆盖的是正常会话日志持久化、位置替换与官方裁剪。完整摘要压缩、会话迁移和宿主换用其他持久化实现未单独验证。

**官方 Spill。** 开关两组使用等长隔离路径，归一化定位符后首次出站逐字相同。独有中段标记只在单独发起的原生 `read` 结果出现。外置预览包含省略字节数和原夹具截断通知。无预算、无后端、外置保存失败的首次出站保持一致，SQLite 保存失败则保留官方预览。验收驱动模拟显式 `read`，核实命中文件属于隔离 Spill 根且含合成内容，随后删除并确认 `ENOENT`。重开的同一会话中，正式引用记录和测试播种的旧 SQLite 预览对照均精确回读。插件只收起首次实际展示的预览，显式原生读取的结果仍是单独的工具记录。

**固定片段读取。** 两个组分别实测 53 和 10,053 条日志事件。每组在独立宿主重开，先计启动至首个实际请求，再采集第一次单事件读取和 2,000 次热读取。热读每次校验范围数组是新对象，事件对象为已恢复的不可变宿主记录。

| 路径 | 事件数 | 重开至首请求 ms | 首次读取 ms | 2,000 次热读 ms | 读取阶段 CPU ms | RSS 增量 KiB | 文件系统读操作增量 |
| --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 官方裁剪 | 53 | 907 | 0.019 | 0.417 | 1.032 | 32 | 0 |
| 官方裁剪 | 10,053 | 945 | 0.028 | 0.659 | 1.341 | 864 | 0 |
| 插件替换 | 53 | 821 | 0.034 | 0.528 | 1.216 | 32 | 0 |
| 插件替换 | 10,053 | 860 | 0.022 | 0.486 | 1.003 | 848 | 0 |

表中首次读取发生在宿主已恢复日志之后。热读耗时包含探针断言，CPU 与 RSS 为探针区间采样，无法隔离 GC，磁盘字节数未测。插件组读取前，重开进程累计 CPU 约为 953 和 1,083 ms，RSS 约为 202 和 222 MiB。该值包含宿主启动、恢复、请求构建等进程开销。两组样本各一次并与其他验收并发，不用于给出性能上限。

已安装实现中，`dsh-session-store/lib/index.js` 的 `Session.readEvents` 委托给 `dsh-session-data/lib/index.js`。对已加载日志，只有读完整范围会返回缓存的全量快照。单事件范围走 `events.slice(fromSeq, toSeqExclusive)` 并冻结新数组，插件没有扫描或重放全量历史。宿主重开时仍需加载其日志。

## Issue #2 连续阶段验收

工作树基准 `5f397e4`，分支 `issue/2-stage-range`，隔离宿主 `DSH 0.3.0-rc.1`。插件通过已安装的公开 Session 接口读选定范围并提交批量位置替换。阶段沿用首波的会话内 SQLite 记录以及不可变原事件的序号和校验值。宿主日志和工具结果属于独立的证据边界。以下捕获使用合成记录。

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `npm test` 红轮 | 1 | 已发布工具中缺少阶段入口。后续补真实 `reasoning` 块用例时，红轮再次重现该组被误跳过 |
| `npm test` 最终绿轮 | 0 | 12 项通过。覆盖提前登记、事后选择、同消息多调用、部分选中、未闭合组、失败组、保留原文、原生位置已变、原结论只出现一次、保存失败、批量拒绝后重试，以及插件重载后的回读和会话隔离 |
| `node test/acceptance.js --native` | 0 | 首波对照 `.acceptance-jpE2DL`，三组离线安装与宿主均退出 0。比较请求 13,031 → 5,685 字节。保存失败组继续包含原输出 |
| `node test/spill-acceptance.js` | 0 | 首波共存对照 `.acceptance-CixqU6`。六组安装及宿主均退出 0，成功 Spill 样本重开也退出 0。核对官方显式 `read`、预览一致性和过期后回读 |
| `node test/acceptance.js --phase` | 1 | `.acceptance-FUVeCt/off`。隔离安装及宿主退出 0，外层沙箱内的 PTC 初始化退出 71，`sandbox-exec: sandbox_apply: Operation not permitted`。驱动发现该故障后结束 |
| `node test/acceptance.js --phase --real` | SIGTERM | `.acceptance-jcsQDt/off`。官方环回模型清单验证后，关闭组收到四次本地 GMD HTTP 200，内层 PTC 同样退出 71。确认受阻后取消比较，未获得启用组端到端结果 |
| `git diff --check`、`node --check index.js`、`node --check test/acceptance.js` | 0 | 工作树改动格式及脚本语法检查通过 |

实际阶段请求验收需要一个允许子进程建立自身 sandbox 的隔离宿主。脚本化响应器用于核对同一助手消息内两条 PTC 调用的配对，真实模型轮只允许通过本机 GMD 环回确认的 `gmd/summarymodel`。请求断言检查首次可见文本、嵌套纯文本和 `read`、只收起外层调用、下一次请求中的单张卡片、变量继续可用、按 ID 回读，以及保存失败保留原记录。受限会话的阶段捕获尚未给出这些外部行为的通过证据。

根会话的隔离验收发现阶段工具 schema 使用了宿主不支持的 `minimum`。使用 `DSH_INSTALL_DIR` 指向安装版后，新增注册测试先以 `npm test` 退出 `1` 复现 `schema.properties.startSeq.minimum`。删除输入与输出共用定义中的 `minimum` 后，实际 Cordis 注册、入参 schema 校验以及阶段卡片的 `adoptSessionEvent` 验证均通过，`npm test` 退出 `0`，13 项通过且无跳过。事件校验接受 `developer/message` 中的插件来源 `context-staging`。输入序号的非负安全整数检查仍在工具执行时运行。

根会话在 `.acceptance-GDjFlI` 继续复验并发现持久化拒绝缺少 `turn` 的阶段卡片。`adoptSessionEvent` 验证消息及表面元数据，V4 持久化编码还要求 `developer/message` 的 `turn` 和 `step` 都为正安全整数。新增测试将实际生成的完整事件依次交给两层校验。红轮 `npm test` 退出 `1`，V4 编码复现 `developer/message turn must be a non-negative safe integer`。卡片沿用替换位置第一条原助手消息的 `turn` 和 `step` 后，`npm test` 退出 `0`，13 项通过且无跳过。纯文本卡片无需工具定义引用字段 `headerSeq`。

根会话的 `.acceptance-xMBwa5` 三组安装及宿主均退出 `0`。启用组第 4 条请求仍有三条原 PTC 结果，第 5 条请求带 `committed` 回执，原工具调用和结果已消失。用户指令包含回读代码的标记字面量，导致全请求字符串匹配误判。验收改为在提交后的工具结果和助手消息中检查标记，并根据各组提交回执确定对照请求。只读复验旧捕获随后在单卡片断言失败，证实这套适配器没有发送阶段结论。

已安装 DSH 的 `Session.deriveMessages()` 会产生 `developer` 消息，但 `projectToolUpdates()` 对 GMD 路由过滤该角色。阶段卡片现通过公开 `user/message` 位置替换提交，来源仍为插件自有的 `context-staging`。这一事件形式沿用宿主原位回送结论的机制，保留原生压缩自己的来源标识。新增回归使用真实 Session、`deriveMessages()`、provider 工具历史投影和 V4 编码。红轮 `npm test` 退出 `1`，实际投影得到零张卡片。绿轮退出 `0`，13 项通过且无跳过，投影含一张卡片且三条已替换调用均未进入投影。旧捕获仍正确报告卡片缺失。

## Issue #3 多区间验收

工作树基准 `b9be9c0`，分支 `issue/3-multi-range`，隔离宿主 `DSH 0.3.0-rc.1`。回归通过现有公开工具提交乱序给出的两段，核对 Session 只按顺序读取所选段。真实宿主投影保留穿插用户指令和 Git 调用、结果及顺序，同时移除两段调查并保留一张结论卡片及其引用。混合失效用例覆盖原生已替换段、两段相邻但各自只覆盖一个调用组的部分内容、越界段与仍可提交的独立段。

| 执行环境与命令 | 退出码 | 观察 |
| --- | ---: | --- |
| 工作树 `npm test` 红轮 | 1 | 旧阶段工具忽略 `ranges`，误纳入穿插位置 |
| 工作树 `npm test` 绿轮 | 0 | 15 项全部通过，含实际宿主注册、V4 编码及消息投影 |
| 工作树 `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-1gyug8`，三组隔离安装和宿主均退出 0。关闭组官方裁剪、开启组替换、同一会话重开后逐字回读及保存失败保留原文均通过 |
| 受限工作树 `node test/acceptance.js --multi-range` | 1 | `.acceptance-dQTEnr/off`，隔离安装与关闭组宿主退出 0，六次脚本化请求，PTC 初始化退出 71 |
| 受限工作树 `node test/acceptance.js --multi-range --multi-range-prune` | 1 | `.acceptance-dYP4dL/off`，同样受内层 macOS 沙箱阻塞 |
| 受限工作树 `node test/acceptance.js --multi-range --real` | 1 | `.acceptance-2Cs1MH/off`，确认本地 GMD 模型路由，各次请求均为本地 HTTP 200，共六次。PTC 退出 71，比较未进入开启组 |

受限工作树的错误为 `sandbox-exec: sandbox_apply: Operation not permitted`。三次脚本均在收到关闭组退出后结束。捕获只含合成夹具，未调用在线模型或嵌入服务。

### 普通 workspace-write 复跑

隔离验收关闭内层 PTC 沙箱以兼容外层 workspace-write。策略仅写入每次运行生成的临时 headless overlay，外层沙箱继续限制文件访问。测试使用独立目录、合成材料、环回服务和单独的 profile。裁剪夹具为注入的用户事件提供 `surfaceOp` 和用户来源，并通过公开服务显式注入官方裁剪器。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node test/acceptance.js --multi-range` | 0 | `.acceptance-OWd9c3`，两组各六次请求。第 5 次请求 48,243 → 37,229 消息字节。穿插的用户消息、Git 调用和结果顺序保持 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-hQMw0R`，两组各六次请求。A 出现官方中段裁剪提示并保留配对，回执跳过 A 并提交 B。第 5 次请求 41,616 → 39,169 消息字节 |
| `node test/acceptance.js --phase` | 0 | `.acceptance-HvFKkx`，同消息双 PTC 调用的配对、后续变量和按 ID 回读以及保存失败时保留原文均通过 |
| `node test/acceptance.js --multi-range --real` | 0 | `.acceptance-lyEwYi`，两组各六次本地 HTTP 200。第 5 次请求 13,482 → 9,967 输入 tokens，50,045 → 37,708 消息字节。两段原调用与结果从该请求移除，结论一次，Git 和用户指令原位保留 |
| `node test/acceptance.js --multi-range --multi-range-prune --real` | 0 | `.acceptance-f9l6oF`，关闭组六次、开启组七次本地 HTTP 200。第 5 次请求 11,177 → 10,532 输入 tokens，42,426 → 39,983 消息字节。只收起 B，官方裁剪后的 A 保持原调用配对，Git 和插入指令保持顺序 |
| `node test/acceptance.js --real` | 0 | `.acceptance-XR67cu`，既有单输出路径。两组各四次本地 HTTP 200，第三次请求 12,128 → 9,601 输入 tokens，逐字回读通过 |

隔离脚本在发出请求前仅验证本地 GMD 清单中由 `ghostmodeldeck` 提供的 `summarymodel`，转发固定环回地址并拒绝重定向。上述数字各来自单次对照，作为本轮请求与功能证据。测试工具注入的用户指令是合成 Session 事件。

## Issue #7 自然结束时复用明确结论

分支 `issue/7-auto-stage`，基准 `6a3804c`。沿用 `context_staging_phase` 增加 `record` 登记动作（明确结论 + 显式允许区间 + 可选保留列表），在公开 `turn/end` 正常结束事件复用既有提交路径；普通助手正文与官方省略提示不推断为结论。执行子代理因上游 `RATE_LIMIT` 中断，由根会话复跑并补齐本记录。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 18 项通过，覆盖正常结束复用、明确空保留列表保护约束/失败操作/证据、无归属/停用/中止/失败不自动读取或替换 |
| `node test/acceptance.js --auto-stage` | 0 | `.acceptance-9MzIqB`，回环双组各 5 次请求，安装、宿主及续跑均退出 0。续跑比较请求 45,701 → 37,149 消息字节，结论卡片一次，未决范围原样保留 |
| `node test/acceptance.js --auto-stage --real` | 1 | 本地 GMD 模型目录预检通过，流式请求报 `UND_ERR_SOCKET`，按约束停止，未回退在线模型 |
| `node test/acceptance.js --phase`、`--multi-range --multi-range-prune` | 0 | 既有阶段与跨区间裁剪共存回归通过 |

隔离验收沿用临时 overlay 关闭内层 PTC 沙箱以兼容外层 `workspace-write`，外层沙箱未放宽，无额外提权。

## Issue #8 按预计净收益批量收起

基准 `6a3804c`，分支 `issue/8-batch-threshold`。隔离 DSH `0.3.0-rc.1` 在普通 `workspace-write` 下运行，沿用独立 headless overlay 和合成夹具。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern 'phase batching accumulates' test/staging.test.js` 红轮 | 1 | 旧实现把门槛以下的阶段立即标为 `committed` |
| `npm test` | 0 | 22 项通过。覆盖门槛默认及可调上下界、略低与恰好达标、完全及部分重叠、独立阶段同批、提交前投影复核、原生替换撤销计量、后续明确保留和新消息中断 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-m1iKgF`。两组安装和宿主均退出 0，各六次请求。有效窗口 65,536 Token，默认门槛 3,277。第一份提交后两份原结果仍在开启组请求，第二份达标后下一请求包含两张不同卡片，可按 ID 分别回读。第 5 次请求从 54,665 降至 38,031 消息字节 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-nuQswc`。两组各六次请求。原生裁剪区间保留配对，独立区间正常收起 |
| `node test/acceptance.js --phase` | 0 | `.acceptance-dG1fUE`。关闭、开启、保存失败三组各六次请求，保存失败组保留原文 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-g2q0sj`。开启和关闭组均重开成功，官方原生裁剪和插件替换后的逐字回读通过 |
| `node test/acceptance.js --batch --real` | 1 | `.acceptance-cZ0Y1z/off`。本地 GMD 清单预检通过。关闭组首个请求转发后宿主报 `UND_ERR_SOCKET` 并退出 1。捕获一次出站、零条完成 usage，开启组未开始，未得到真实推理对照 |
| `node --check index.js`、`node --check test/acceptance.js`、`git diff --check` | 0 | 语法及补丁空白检查通过 |

脚本化环回组用于核对真实宿主的请求投影和后续回读，未调用推理服务。真实组只转发到固定环回 GMD 地址并拒绝重定向。传输失败后结束该轮，未回退在线推理。未调用嵌入服务。

## Issue #9 原生压力与压缩后接续

基准 `641ad08`，分支 `issue/9-native-handoff`，安装版 DSH `0.3.0-rc.1`。验收使用普通 `workspace-write`、隔离 headless profile 与合成工具结果。真实模式仅转发到本地 `gmd/summarymodel`，未调用嵌入服务。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern "pressure checks" test/staging.test.js` 红轮 | 1 | 旧插件在有效原生阈值的 80% 处没有提交已登记阶段。有效阈值由 1,000 窗口、200 生成预留、100 余量和 95% 比例计算为 700，提前检查点为 560 |
| `node --test --test-name-pattern "a marked phase" test/staging.test.js` 红轮 | 1 | 阶段替换前缺少宿主约定的相邻影子价格，原生计量不能按该协议扣减 |
| `npm test` | 0 | 24 项通过，包含默认与自定义提前比例、回落重触发、宿主压缩锁及引用未覆盖时保留候选 |
| `node test/acceptance.js --pressure-check` | 0 | `.acceptance-4ZUaSy`。关开组各六条实际出站请求，安装和宿主均退出 0。启用组低于 8,000 批量门槛的第一阶段跨压力线后出现一张卡片，第二阶段在持续高占用时保持原位 |
| `node test/acceptance.js --native --native-handoff` | 0 | `.acceptance-cTNrp0`。关组六次、开组九次环回请求，安装、宿主及重开均退出 0。捕获官方裁剪与成功的原生摘要事务。摘要后的请求含一条历史查询提示，无卡片正文。启用组按 ID 在压缩及重开后均读到与原始出站一致的 7,340 字节 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-s1kzJl`。官方裁剪的 A 保留调用配对，插件只替换独立的 B。第 5 条请求消息从 41,835 降至 39,404 字节 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-6W08xB`。官方裁剪与插件替换两条路径的原事件、展示投影和重开读取摘要一致。保存失败组保留原文 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-VxNsX6`。默认批量行为回归通过，两组各六次出站。第 5 条请求消息从 54,664 降至 38,030 字节 |
| `node test/acceptance.js --native --native-handoff --real` | 1 | `.acceptance-iYWWSL`。本地 GMD 清单校验通过，关闭组六次 HTTP 200，含一次原生摘要，安装及宿主退出 0。启用组首次宿主运行通过退出检查并取得归档 ID，重开宿主发生 `UND_ERR_SOCKET` 并退出 1。该轮未形成真实推理完整通过证据，无在线回退。失败发生时脚本尚未保存启用组的首次出站捕获，现已修正失败采集顺序 |
| `node --check index.js`、`node --check test/acceptance.js`、`node --check test/fixture.js`、`git diff --check` | 0 | 源文件语法与补丁空白检查通过 |

成功摘要样本的原始出站展示 SHA-256 为 `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8`。SQLite 仅保存会话内序号及内容校验值，实际回读从原始 Session 事件取回文本。既有投影差异用例逐块核实必要展示副本，官方 Spill 过期回读沿用 #1 对照。完整摘要样本未模拟投影差异或会话迁移。

已完成简化核查。两种阶段触发共用原有候选复核、SQLite 写入、Session 批量提交和按 ID 查询。按位置替换各自携带一条宿主计量事件。新增的运行态只跟踪压力跨线和宿主摘要事务。有效阈值使用公开配置及路由元数据，安装版的原生阈值求值函数未公开导出。公共计量会生成当前表面测量，提前检查仅在有待处理阶段时调用。

全部脚本化子进程的退出码均已收集。唯一后台任务已结束。系统级 `ps` 被外层沙箱拒绝，额外进程表核验不可用。

## Issue #5 父卡片与重开追溯

基准 `6a3804c`，分支 `issue/5-merge-cards`，隔离 DSH `0.3.0-rc.1`。使用工作树内的独立 headless profile、既有 PTC overlay 与合成夹具，所有运行均在外层 `workspace-write` 下执行。真实路由只允许预检确认的本地 GMD `summarymodel`，没有调用嵌入服务。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` 初轮 | 1 | 原有 15 项通过，新增公开入口回归因合并工具缺失而失败 |
| `npm test` 最终轮 | 0 | 18 项全通过。真实宿主注册、V4 事件持久化编码和请求投影，覆盖跨任务拒绝、选中与未选项、宿主已覆盖子卡、递归合并、单结果工具配对和回读后再次收束 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-kU5vNp`，离线安装、首进程与重开均退出 0。13 次出站请求，第 8→9 次完整请求消息 41,553→41,104 字节。两个选中子正文消失，父正文一次，保留事实和子 ID 都出现。第 10 次为同一会话重开的首次请求，随后按父→A→A 原始展示定点回读。证据文本比较 SHA-256 为 `343dba326911b2e000ba0be08dcd944fdcecec0106f83cf553a434bf059e677c` |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-G1whBM`，#1 的官方裁剪与插件替换重开、逐字读取及保存失败对照通过 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-dKD8Ll`，#3 的官方裁剪、有效区间提交和穿插工具配对通过 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-v1CeDx`，六组安装与宿主均退出 0，过期 Spill 预览通过当前引用和旧快照两条路径回读。初轮 `.acceptance-WyJ30M` 退出 1，定位到单输出引用字段层级变化，复验前恢复原 `sha256` 位置 |
| `node test/acceptance.js --merge-cards --real` 首轮 | 1 | `.acceptance-YIkSKy`，安装、首进程、重开都退出 0，15 次请求全为 GMD 环回 HTTP 200。初版比较遗漏回读打印添加的一处末尾换行 |
| `node test/acceptance.js --merge-cards --real --verify test/.acceptance-YIkSKy` | 0 | 同一真实捕获，按 PTC 的单个打印分隔符逐字验证。第 10→11 次请求 50,902→50,717 消息字节，13,438→13,566 总输入 tokens。两段子正文消失、父正文一次，第 12 次重开后按父→A→证据逐级回读 |
| `node test/acceptance.js --merge-cards --real` 最终复跑 | 1 | `.acceptance-DZvXDO`，首宿主收到 `UND_ERR_SOCKET` 并以 1 退出，未到达重开。对应实测结束，无在线回退 |
| `git diff --check`、`node --check index.js`、`node --check test/acceptance.js`、`node --check test/staging.test.js` | 0 | 补齐最终格式及脚本语法检查 |

恢复沿用 #1 已验证的 Session 原事件定点读取及展示投影快照。父卡片只返回直接子 ID。验收重开后仅读取指定的 A，并把回读内容与首次出站的 A 精确比对，未展示夹具数据在全部请求中均缺席。较早版本写入的卡片仍支持按 ID 回读。合并需要卡片位置元数据，旧版记录缺少该字段。
## Issue #4 展示原文保留验收

基准 `6a3804c`，分支 `issue/4-retain-lines`，隔离宿主 `DSH 0.3.0-rc.1`。沿用 #3 的隔离 headless overlay 和外层 `workspace-write`。所有测试材料均为合成数据。真实推理仅使用 `127.0.0.1:54841/v1` 的 `gmd/summarymodel`，启动前核对本地模型清单。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` 红轮 | 1 | 15 项通过，新增用例失败。原卡片只有结论，缺少转换后事件的展示坐标、片段和截断提示 |
| `npm test` 最终绿轮 | 0 | 17 项通过，含安装态注册。覆盖转换后的多文本块、重叠选择合并、CRLF、空行、尾部空格、重开后范围读取、块号或行范围无效、来源不明和整组保留 |
| `node test/acceptance.js --retain-lines` | 0 | `.acceptance-7LPVQN`。两组各 7 次请求且隔离安装、宿主均退出 0。第 5 次请求为 55,608 → 39,232 消息字节 |
| `node test/acceptance.js --retain-lines --real` | 0 | `.acceptance-EgyUxW`。两组各 7 次本地 HTTP 200。第 5 次请求为 15,473 → 10,544 输入 tokens，56,803 → 39,684 消息字节 |
| `node test/acceptance.js --retain-lines --real` 复测 | 1 | `.acceptance-l3drlH`。开启组的模型跳过调查 B，夹具无法返回完整阶段区间，验收在缺少提交回执处失败 |
| `node test/acceptance.js --retain-lines --real` 最终复跑 | 0 | `.acceptance-vX4Aq0`。关闭组 7 次、开启组 8 次本地 HTTP 200。第 5 次请求为 15,373 → 10,608 输入 tokens，56,480 → 39,987 消息字节。开启组额外发起一次 Git 查询，整轮输入为 96,837 → 101,032 tokens |
| `node test/acceptance.js --retain-lines --real --verify test/.acceptance-vX4Aq0` | 0 | 对最终捕获复验出站消息、来源指纹、CRLF、尾空格、阶段结论、原位配对及读取结果 |
| `node test/spill-acceptance.js --ranged` | 0 | `.acceptance-912Eji`。六组安装及宿主均退出 0。成功外置组删除隔离 Spill 文件后重开原会话，仍能逐字取回预览或按展示坐标回读 |
| `node test/spill-acceptance.js --ranged --verify test/.acceptance-912Eji` | 0 | 复验过期后范围读取、原 `[...]` 中段省略标记、上游截断提示和官方 Spill 通知 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-EEyi1I`。官方替换过的 A 跳过，其余 B 仍提交，穿插的 Git 调用及插入指令保持顺序 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-IZy6aK`。重开后官方裁剪和插件替换两种场景均从原 Session 事件恢复相同内容，保存失败组继续显示原文 |
| `git diff --check` 及 `node --check` 各改动 JS 文件 | 0 | 格式与语法检查通过 |

真实请求逐字核对调查 B 展示块 1 的第 3–4 行，包括 CRLF 和第 3 行的两个尾空格。这段文本及原截断通知与阶段结论和卡片 ID 一起出现在一条消息中，原调查调用及结果移出请求，穿插的 Git 调用和用户指令位置保持。完整回读先触发 DSH 的 PTC 输出预算，范围回读返回同一事件和展示 SHA-256 下的目标文本，读取未重新执行调查 B。旧 Spill 预览的中段从未展示，回读继续保留原省略标记。

设计简化复核沿用现有 `context_staging_phase`、`context_staging_read`、Session 事件序号、展示副本和事件摘要，压缩与回读共用逐字切片逻辑。现有 SQLite 记录支持按原入口读取。新增入参只表达原入口无法指定的展示块和行范围。验收使用宿主已有的 PTC 输出预算及官方 Spill。

## PR #34 合并复验

合并基线为 `641ad08` 和 `b573b7e`。通过工作树内的独立 DSH headless profile 运行脚本化环回验收，外层权限为普通 `workspace-write`。所有数字均来自合成夹具。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 28 项通过。跨功能回归验证多区间引用和精确片段计量、任务归属及同任务父卡片合并 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-E8dsxO`，两组各 6 次请求。第 5 次请求 57,157 → 40,523 消息字节，两张卡片可分别回读 |
| `node test/acceptance.js --retain-lines` | 0 | `.acceptance-MOKQH5`，两组各 7 次请求。第 5 次请求 57,382 → 41,022 消息字节，展示片段和精确回读断言通过 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-OhGuMZ`，共 13 次请求，第 10 次为重开首请求。父卡片逐级回读及原始展示摘要比对通过 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-SgSpnn`，两组各 6 次请求。第 5 次请求 44,328 → 41,897 消息字节，宿主裁剪组保留调用配对 |

## PR #35 合并复验

隔离 headless DSH 使用脚本化环回应答。外层权限为普通 `workspace-write`，数据来自合成夹具。

| 命令 | 退出码 | 证据 |
| --- | ---: | --- |
| `npm test` | 0 | 30 项通过。提前压力提交的卡片保留 `task` 和 `carry`，可按任务推荐。原生压缩在合并读取期间开始时，提交停止并保留原卡片 |
| `node test/acceptance.js --pressure-check` | 0 | `.acceptance-p0NxIO`，开关组各 6 次出站。首次跨线提交，持续高占用时第二阶段仍在原处 |
| `node test/acceptance.js --native --native-handoff` | 0 | `.acceptance-9pkV97`，关闭组 6 次和开启组 9 次出站。摘要后只有一条查询提示，按 ID 读取与重开回读均一致 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-aooiEb`，第 5 次出站消息 57,156 → 40,522 字节，两张卡片分别回读 |
| `node test/acceptance.js --retain-lines` | 0 | `.acceptance-VrQE4U`，第 5 次出站消息 57,381 → 41,021 字节，逐字片段及原位配对通过 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-vhfs1y`，13 次出站。第 10 次为重开首请求，父卡片、子卡片和子证据定点回读通过 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-EFYFhT`，官方裁剪的调用保持配对，独立区间仍提交 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-StFDfm`，原事件引用、展示校验值与重开回读一致，保存失败时保留原文 |

## PR #36 合并复验

使用独立 headless DSH 配置与合成夹具，外层权限为普通 `workspace-write`。隔离验收使用脚本化环回响应器。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 32 项通过。新增回归覆盖自然结束登记的阶段低于门槛时保留原文，达标后精确片段、任务归属及保留事实进入卡片 |
| `node test/acceptance.js --auto-stage` | 0 | `.acceptance-ZJug76`。两组各 5 次请求，安装、宿主和重开均退出 0。重开的首个请求为 48,325 → 39,785 消息字节，已确认结论恰好出现一次，未决范围仍在 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-HHIdxi`。两组各 6 次请求，第 5 次请求为 57,516 → 40,882 消息字节，两张卡片可分别回读 |
| `node test/acceptance.js --retain-lines` | 0 | `.acceptance-eoS6qu`。两组各 7 次请求，第 5 次请求为 57,741 → 41,381 消息字节，指定片段和逐字回读通过 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-lkgDI6`。共 13 次请求，第 10 次为重开首请求，按父卡、子卡和原始展示逐层回读通过 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-VzVggi`。两组各 6 次请求，第 5 次请求为 44,687 → 42,256 消息字节，官方裁剪后的来源保持调用配对，另一独立区间完成提交 |

## PR #35 与 PR #36 合并复验

在普通 `workspace-write` 下运行隔离 headless DSH，验收使用合成夹具和脚本化环回应答。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 34 项通过，包含自然结束的自动提交在原生压缩进行时让行 |
| `node test/acceptance.js --pressure-check` | 0 | `.acceptance-TJFNo0`，两组各 6 次请求，持续越线期间仅首次提交 |
| `node test/acceptance.js --native --native-handoff` | 0 | `.acceptance-pBseqb`，关闭组 6 次及开启组 9 次请求，单条历史提示及重开回读通过 |
| `node test/acceptance.js --auto-stage` | 0 | `.acceptance-AxxVUi`，两组各 5 次请求。重开的首个请求为 48,329 → 39,789 消息字节，已确认结论只出现一次，未决范围仍在 |

## Issue #11 旧快照复核与明确纠正

基准 `ceb06ef`，分支 `issue/11-snapshot-compare`。在普通 `workspace-write` 下使用隔离 headless DSH、独立 profile、工作区和存储。脚本化环回响应器固定合成输入和工具调用，记录真实宿主请求。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern="explicit reread" test/staging.test.js` | 1 → 0 | 红轮缺复核入口，绿轮同源一致时返回原 ID，并只做单事件读取 |
| `node --test --test-name-pattern="explicit correction" test/staging.test.js` | 1 | 红轮仅报告变化，尚无明确纠正结果 |
| `node --test --test-name-pattern="changing only" test/staging.test.js` | 1 | 红轮把临时定位符轮换误报为展示证据变化 |
| `npm test` | 0 | 37 项通过，覆盖安装态工具注册、未读拒绝、同会话隔离、明确纠正重试、重开后旧证据回读和父卡原样返回 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-bLkLBN`。安装与宿主退出均为 0。13 次实际请求观测到 `unchanged`、`changed`、`corrected`，差异定位到第 1 块第 104 行。确认前回读与初次展示逐字一致，确认后附独立纠正 ID |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-YK1Dp6`。关闭及开启组各 9 次请求并成功重开，保存失败组 4 次请求 |
| `node test/spill-acceptance.js --ranged` | 0 | `.acceptance-s0RFe4`。6 组安装与宿主均退出 0。官方临时文件删除并确认 `ENOENT` 后，重开仍可逐字读取完整预览和指定片段，显式复核返回 `unverified` |
| `node --test test/cost-benchmark.test.js` | 0 | 1 项通过 |

本地 GMD 模型目录返回 HTTP 200，确认 `summarymodel` 由 `ghostmodeldeck` 提供。最小本地推理探测在 15 秒预算内超时，退出 1。本轮停在该探测，隔离宿主的行为证据来自脚本化响应。未回退到在线服务，未调用嵌入服务。

## Issue #19 会话内卡片检索

分支 `issue/19-fts-search`，工作树已合并 `#5` 合并卡片与 `#11` 快照复核。全部验证在普通 `workspace-write` 下使用工作树内隔离 headless profile、独立 home/工作区和合成夹具；未改动日常 Station。实际安装的 DSH 为 `0.3.0-rc.2`，按负责人确认把 `engines.dsh` 更新为 `0.3.0-rc.1 || 0.3.0-rc.2`，未使用 `allow-version` 绕过。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` 首红 | 1 | 注册表缺少 `context_staging_search`，新检索调用入口不存在 |
| `node --test --test-name-pattern='search filters' test/staging.test.js` 红轮 | 1 | 任务筛选尚未生效，返回了两张卡片 |
| `node --test --test-name-pattern='deduplicates inherited' test/staging.test.js` 红轮 | 1 | 归属路径仍只有本卡 ID，未连接到父层路径 |
| `npm test` 最终绿轮 | 0 | 42 项全部通过。检索用例覆盖中文关键词与多词查询、精确 ID、当前会话隔离、类型/来源/任务/时间/事件号/引用/确认纠正筛选、跨层去重与独有证据路径、默认 5 条与分页预算、沿 `nextOffset` 缩预算无遗漏续读、索引表损坏时回退扫描及按 ID 回读/重建 |
| `node test/acceptance.js --native --search` 首次 | 1 | 安装被 rc.2 兼容性检查拒绝：`requirements {"engines.dsh":"0.3.0-rc.1"}`；未绕过安装检查 |
| `node test/acceptance.js --native --search`（更新 engines 后） | 0 | `.acceptance-89TbCZ`。18 次脚本化宿主请求，安装与宿主退出均为 0。中文关键词、精确 ID、纠正筛选、跨层去重、父到子归属路径通过；第二页 `total=2, returned=1`；温度检索回执 `396/1000` Token；检索后按 ID 读回子卡和原始展示文本 |
| `node test/acceptance.js --native` | 0 | `.acceptance-JebMXV`。关闭、开启、保存失败三组各 4 次请求，安装与宿主均退出 0 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-LDuAJQ`。13 次请求观测 `unchanged`、`changed`、`corrected`，确认前后回读与提示通过 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-21lcxx`。13 次请求含重开首请求，父/子/证据逐层回读通过 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-sckc5q`。关闭/开启组各 9 次请求并重开，保存失败组 4 次；原事件与临时文件失效后回读一致 |
| `node test/acceptance.js --phase` | 0 | `.acceptance-6FQTCY`。关闭/开启/保存失败各 6 次请求，比较消息 51,712 → 42,715 字节，原配对与回读一致 |

检索索引使用插件自有 SQLite 中的 `card_index` 与 FTS5 虚拟表，仅收录当前会话已保存卡片的结论、任务和继承事实，不读取原始会话日志、官方临时目录或快照证据正文。提交卡片时先写入快照；索引写入失败不阻断暂存。索引表损坏或缺失时，关键词查询降级为仅扫描当前会话插件元数据的子串匹配，按 ID 回读完全走快照/官方接口；缺失索引在后续打开或检索时从插件卡片重建。跨会话验证覆盖单元夹具中的另一会话查询与精确 ID，均不返回其他会话卡片。

本地 GMD 清单 `GET http://127.0.0.1:54841/v1/models` 返回 HTTP 200，仅列出 `embeddinggemma-2-f16`，没有 `gmd/summarymodel`。因此本轮不运行任何真实模型推理实测（包括 `--real` 对照），未回退在线模型，未调用嵌入服务；以上外部行为证据均来自隔离 DSH 的脚本化环回响应器。

## Issue #20 本地向量与全文混合命中

分支 `issue/20-hybrid-search`，基于已合并 #19/#11 的 `4cc12e1`。全部验证在普通 `workspace-write` 下运行，数据为合成夹具；隔离 headless profile、独立 home、工作区与 SQLite 存储，未改动日常 Station。推理请求使用本地脚本化环回响应器，嵌入请求走本地记录代理并只转发到已先验证的本地 GMD `embeddinggemma-2-f16`（768 维），未回退在线服务。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern='hybrid search|missing configuration|non-local embedding|offline or failing|slow embedding|only new reduced' test/staging.test.js` 红轮 | 1 | 6 项失败：混合查询仍为 `fts`，回执缺少向量标注，旧卡缺少目标混合行为 |
| 同一定向命令绿轮 | 0 | 6 项通过。此后新增阶段卡事务嵌入整理测试，完整套件共 49 项 |
| `npm_config_cache=/tmp/dsh20-npm-cache npm test` | 0 | 49 项全部通过。覆盖 sqlite-vec v0.1.9 实际加载（原始连接加载扩展后 `vec_version()` 与 `card_vectors` 行数）、RRF 融合使双路命中优先、同义改写仅语义命中且会话隔离、配置缺失/扩展加载失败/服务离线/HTTP 503/慢请求超时均回退 `fts`、超时期间暂存不等待、仅新增卡片精简文本被嵌入且旧卡不补齐、阶段卡事务内仅嵌入精简文本、原始输出与引用不进入嵌入请求、非回环地址被拒绝且不发起请求 |
| `node test/acceptance.js --native --hybrid` | 0 | `.acceptance-Wti9Az`。安装与宿主均退出 0，四组各 8 次脚本化宿主请求。本地组先核对 GMD 模型清单及嵌入探针（768 个有限值），关键词查询与同义改写查询均为 `hybrid`，`vector.status=used`、`backend=sqlite-vec`、`model=embeddinggemma-2-f16`、`dimensions=768`，同义改写首位命中温度卡片；记录到恰好 5 个嵌入输入（两张新增卡片精简文本、三个查询），原始夹具输出未出现在嵌入请求中。离线、缺少配置、扩展加载失败三组均返回 `fts` 并保留关键词命中；同义查询无全文命中时返回 0 条；缺少配置与扩展加载失败组未向嵌入代理发送任何请求 |
| `node test/acceptance.js --native --search` | 0 | `.acceptance-QQrnn0`。既有 18 次脚本化宿主请求检索验收回归通过；未配置嵌入时回执标注 `disabled`，原中文关键词、精确 ID、筛选、去重、路径与预算行为不变 |
| `node test/acceptance.js --native` | 0 | `.acceptance-IFEnFw`。关闭/开启/保存失败三组各 4 次请求，安装与宿主均退出 0 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-httHv9`。13 次请求观测 `unchanged`、`changed`、`corrected`，历史回读与纠正提示回归通过 |

混合检索只接受回环嵌入地址，拒绝重定向，不自动启动模型或读取外部记忆库。仅新增卡片的任务、结论和继承事实组成精简文本送本地嵌入；不发送原始工具输出、历史快照或外置引用，也不解析引用加载文件。全文与本地向量按 RRF（常数 60）融合，沿用归属路径深浅进行跨层去重；缺配置标注 `vector.status=disabled`，扩展/服务失败标注 `unavailable` 与原因并保持全文查询。sqlite-vec 声明为可选依赖 0.1.9，扩展不可用时插件仍可安装与运行。验收结束后无残留测试服务进程；本地 GMD 的既有服务未启动、停止或修改。

## Issue #21 本地模型恢复后按需补齐

分支 `issue/21-backfill-vectors`，合并 #20 的 `40bbfa6`。全部验证在普通 `workspace-write` 下运行；隔离 headless profile、独立 home、工作区与 SQLite 存储均为合成夹具，未改动日常 Station。推理请求使用本地脚本化环回响应器（无模型推理，模型名 `summarymodel`），嵌入请求仅经本地记录代理转发到已先核对的本地 GMD `embeddinggemma-2-f16`（768 维），未回退在线服务。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` 新增用例红轮 | 1 | 新增补齐测试先于实现失败：缺少 `context_staging_backfill` 工具、旧卡补齐行为与参数校验未实现，其余既有测试通过 |
| `npm test` 最终绿轮 | 0 | 52 项通过、0 跳过。覆盖离线期间卡片生成和关键词查询不等待、服务恢复后仅由新卡片和语义查询触发限量补齐、批量边界与可调并发（`backfillBatchSize`、`backfillConcurrency`）、无空闲轮询、成功卡片不重复嵌入、原始会话与快照正文不参与补齐、手动补齐全部与跨会话隔离、缺配置/扩展不可用状态、非法参数校验；既有混合检索、慢服务回退与会话内检索回归全通过 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --backfill` | 0 | 最终工件 `.acceptance-K1UjeE/on`。隔离 DSH 安装与宿主均退出 0，18 次脚本化宿主请求。代理离线期间 6 次卡片压缩耗时 31–58 ms，关键词全文查询 29 ms，未等待 5,000 ms 嵌入超时；离线消息收到 18 次本地 503 尝试且未转发上游。恢复后各检查点在线卡片嵌入数为 `[2,4,6,6]`：新卡片/语义查询自然触发每批最多 2 张，随后手动 `context_staging_backfill` 补齐剩余 2 张并返回 `status=completed, requested=2, embedded=2, failed=0, remaining=0`。卡片嵌入并发上限 1（配置 `backfillConcurrency=1`），共 6 次卡片嵌入（每张精简文本恰好一次）与 3 次在线查询嵌入；补齐后与手动补齐后的语义查询均为 `hybrid`、`vector.status=used`、`backend=sqlite-vec`、768 维，同义改写分别命中首批恢复卡与手动补齐卡；额外等待 1,000 ms 无新增请求（空闲轮询增量为 0）。所有嵌入输入均来自卡片精简文本或查询，不含原始夹具输出/隐藏内容 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --hybrid` | 0 | `.acceptance-8ajmOT`。既有 4 组各 8 次脚本化请求回归通过；在线组 5 个嵌入输入（2 张新卡精简文本、3 个查询）未多算旧卡，离线/缺配置/扩展失败组均回退全文且后两组未发嵌入请求 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --search` | 0 | `.acceptance-4rI5ik`。既有 18 次脚本化请求检索回归通过，中文关键词、精确 ID、筛选、去重、路径与预算行为不变 |
| `node --check index.js && node --check test/acceptance.js && node --check test/staging.test.js` | 0 | 语法检查通过 |

**设计简化复核（simplify-design）。** 沿用现有 `apply` 配置、`save`→`indexRecord` 卡片写入、`card_index` 与 `card_embedding_map`、`search` 的 `semanticLookup` 与向量表结构，不新增数据表或迁移；新增内容仅用于规格要求的可调批量/并发队列（`backfillBatchSize` 默认 8、`backfillConcurrency` 默认 2）和手动补齐入口 `context_staging_backfill`。自然事件只从当前会话 `card_index` 用 `NOT EXISTS` 查询缺失卡片并限量入队，不读取原始会话日志、快照正文或临时目录；任务按会话与卡片 ID 去重，成功后写入映射避免重复计算。手动补齐按批使用 `max(backfillBatchSize, backfillConcurrency)` 的波次以充分利用配置并发，失败时停止后续批次并保留已成功向量。未改变既有禁用、扩展缺失、离线全文回退和超时行为；验收结束后无残留测试服务或子进程，本地 GMD 既有服务未启动、停止或修改。

本地 GMD `GET http://127.0.0.1:54841/v1/models` 当时可用并列出 `embeddinggemma-2-f16`（以及 `summarymodel`）；本轮仅探测并实际调用了本地嵌入路由，未调用真实模型推理，未回退在线服务。

## Issue #22 更换不兼容模型后安全重建

分支 `issue/22-rebuild-vectors`，工作树已并入 #21 的 `b9d4e7c`。全部验证在普通 `workspace-write` 下运行，数据为合成夹具；隔离 headless profile、独立 home、工作区与插件 SQLite 均为临时目录，未改动日常 Station。隔离验收中推理由脚本化环回响应器应答（仅使用模型名 `summarymodel`，没有发起真实推理或在线请求）；嵌入只经本地回环代理转发到已先核对的本地 GMD `embeddinggemma-2-f16` 路由（768 维有限值），未回退在线。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern='incompatible same-dimension\|restart, primary model\|dimension change' test/staging.test.js` 红轮 | 1 | 新增用例先于实现失败 3 项：切换同维不兼容模型后旧向量未退出且无法在部分重建时保持每张卡仅一次，同模型维度变化未清理重建 |
| `npm test` 最终绿轮 | 0 | 57 项通过、0 跳过。覆盖同维不兼容模型清理自有向量并逐批重建、仅当前会话卡片参与重建、重建期间全文/卡片/证据/快照保留、其他会话旧向量清除但不重建、重启/仅切主模型/兼容地址变化不重建、同模型维度变化重建、阶段保存事务内清理、手动补齐不重复调度在途已完成卡片；既有混合检索、离线等待、慢请求超时、补齐与会话隔离回归通过 |
| `node --check index.js && node --check test/staging.test.js && node --check test/rebuild-acceptance.js` | 0 | 语法检查通过 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/rebuild-acceptance.js` | 0 | 最终工件 `.acceptance-LhWEUZ`。隔离 DSH 安装与各阶段宿主均退出 0。旧空间两会话共 5 条向量（主会话 4、第二会话 1），模型 `embeddinggemma-2-f16`、768 维。同配置重启与仅更换兼容地址两组均 `hybrid`、`vector.status=used`、原模型与 768 维，嵌入输入仅为查询 `温度`，卡片/快照/向量表哈希不变。切换到同维全新模型别名 `embeddinggemma-2-f16-rotated-test`（本地代理对本地 GMD 嵌入做固定正交分量反转）后，两次重建期间查询均为 `fts`、`vector.status=unavailable`，各返回当前会话全部 4 张卡；按 ID 回读卡片结论与证据原文成功。随后 `context_staging_backfill` 返回 `completed, failed=0, remaining=0`，新空间查询为 `hybrid`、`sqlite-vec`、新模型、768 维。旧模型映射剩余 0、孤立向量 0；主会话新向量 4、第二会话 0；卡片索引与快照哈希不变；4 张当前会话卡片各嵌入恰好一次，3 次查询嵌入，卡片并发上限 1，其他会话文本与原始夹具输出均未进入嵌入请求；宿主会话历史解压前后仅追加、宿主配置与工作区未变 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --hybrid` | 0 | 既有 4 组各 8 次脚本化请求回归通过；在线组 5 个嵌入输入（2 张新卡精简文本、3 个查询），离线/缺配置/扩展失败组回退全文且缺配置与扩展失败组未发嵌入请求 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --backfill` | 0 | 既有 18 次脚本化请求回归通过，6 张卡各嵌入一次、并发上限 1、检查点 `[2,4,6,6]`、手动补齐 `completed, requested=2, embedded=2, remaining=0`、空闲无新增请求 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --search` | 0 | 既有 18 次脚本化请求检索回归通过，中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页与预算不变 |

**设计简化复核（simplify-design）。** 沿用现有 `apply` 配置、`card_embedding_map`、`vector_meta`、`card_vectors` 与 `card_index`/FTS/快照，不新增表、字段或迁移；`vector_meta` 增加 `model` 记录当前空间身份，兼容旧库仅含 `dims` 的元数据（同模型同维时采用而不重建）。不兼容判定只依据嵌入模型与维度，不含服务地址，因此重启、仅切主对话模型和兼容地址变化保留向量。空间清理在 `SAVEPOINT` 内只删除插件自有的向量表、向量映射与空间元数据，保留卡片正文、FTS 与快照，不读取原始会话事件；重建复用现有自然事件限量队列与手动补齐，仅查当前会话 `card_index`。隔离验收暴露手动补齐快照后可能重复调度已由在途任务写入完成的卡片，新增按卡片行 digest 跳过已完成任务并补回归用例。未新增业务接口、在线依赖或空闲轮询；验收脚本已关闭本地代理并等待宿主子进程，无残留测试服务进程，本地 GMD 既有服务未启动、停止或修改。
