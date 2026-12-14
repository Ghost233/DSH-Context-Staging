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

## Issue #13 新消息或停止时安全取消

分支 `issue/13-safe-cancel`，基准 `ceb06ef`。本轮在 DSH `0.3.0-rc.2`、Node `24.22.3` 及普通 `workspace-write` 下运行，沿用临时 headless overlay 和合成材料。版本声明覆盖已有验收记录的 `0.3.0-rc.1` 与本轮实测的 `0.3.0-rc.2`。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern "queued input cancels" test/staging.test.js` | 先 1 后 0 | 基线在消息进入收件箱时仍替换单项。修复后原文继续可用，后续可重新提交 |
| `node --test --test-name-pattern "after batch snapshots|pressure yields to native" test/staging.test.js` | 红轮 1 | 基线在晚到的新消息和原生替换前先提交批次，遮蔽了应由宿主保留的位置 |
| `npm test` | 0 | 40 项全通过，含实际工具注册和 Session 投影。覆盖收件箱新消息、批次保存后取消并以同 ID 重试、压力让行、自然结束遇停止、配置重载、会话停用、合并前重新核对展示及既有回归 |
| `node test/acceptance.js --safe-cancel` | 0 | `.acceptance-bvrrLU`。6 条隔离宿主出站请求。快照前观察到 0 张归档、0 次替换，保存后 1 张归档、0 次替换，重试提交后 1 张归档、1 次替换。每个检查点源工具累计执行 1 次 |
| `node test/acceptance.js --safe-cancel-stop` | 0 | `.acceptance-4rXjje`。6 条出站请求，宿主记下 `turn/end` 已中断，原因为 `user`。停止后原文继续出站，随后重试只替换一次，源工具只执行一次 |
| `node test/acceptance.js --safe-cancel-prune` | 0 | `.acceptance-ZMpy5N`。5 条出站请求。插件保存后官方结果裁剪实际替换 1 次，后续仍出站官方预览，插件卡片未替换该预览，原归档按 ID 可读取 |
| `node test/acceptance.js --safe-cancel --real` | 0 | `.acceptance-qOw6eQ`。本地 GMD `summarymodel` 六次 HTTP 200，三处中断检查、相同归档 ID、单次源工具执行及逐字回读通过 |
| `node test/acceptance.js --batch`、`--pressure-check`、`--native --native-handoff` | 0 | `.acceptance-jPaUvR`、`.acceptance-IGIrdK`、`.acceptance-Uziq2Q`。跨门槛批量、提前压力检查及原生摘要后的重开回读通过 |
| `node test/acceptance.js --auto-stage`、`--phase`、`--merge-cards` | 0 | `.acceptance-Hkh7n7`、`.acceptance-3QaJAC`、`.acceptance-Tqt81t`。正常完成复用、保存失败保留原文、合并及重开回读通过 |
| `node test/acceptance.js --multi-range`、`--multi-range --multi-range-prune`、`--retain-lines` | 0 | `.acceptance-6fYSrN`、`.acceptance-ubXzav`、`.acceptance-3Dh7pU`。独立区间、原生裁剪共存和逐行保留通过 |
| `node test/acceptance.js --native`、`node test/acceptance.js`、`node test/acceptance.js --native --session-reference`、`--native --session-reference --history=10000` | 0 | `.acceptance-081MbY`、`.acceptance-PxKtLH`、`.acceptance-N7Z1fj`、`.acceptance-pWdICw`。既有单项入口和原始会话引用回读通过 |
| `node test/spill-acceptance.js`、`node test/spill-acceptance.js --ranged` | 0 | `.acceptance-2KBykH`、`.acceptance-UENf66`。官方 Spill、失败隔离、过期后重开及局部回读通过 |
| `node --check` 校验 `index.js`、`test/acceptance.js`、`test/fixture.js`、`test/staging.test.js` | 0 | 四份脚本语法通过 |

三项新增隔离案例实际安装和宿主进程均退出 `0`。回读逐字匹配首次发送给模型的 7,340 字节，合成文本 SHA-256 为 `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8`。三个案例使用脚本化环回应答，验证实际 DSH 工具、Session 事件和出站投影。未调用嵌入服务。

真实推理在请求前核实 `summarymodel` 由本地 GMD 提供，转发固定至 `127.0.0.1:54841/v1`，拒绝重定向。第五次请求中的原工具结果已替换为同 ID 的卡片，第六次请求逐字包含回读原文。输入从第四次的 10,464 Token 降到第五次的 8,396 Token。两次请求间包含正常工具回执和新消息，不作为独立压缩收益基准。真实捕获完成前的最后两处实现收尾仅涉及插件重载清除内存引用及原生替换后清理归档重试记录，三项脚本化隔离案例均用收尾后的源码复跑。

简化核查复用 `Session.readEvents`、`deriveEventMessage`、`surface.nodes`、`contentGeneration` 及原有 `Session.append` 批次。取消后通过原有快照主键复用归档，只在重试位置发生变化时更新位置元数据。无需迁移。合并推荐定点验证实际卡片正文，避免把未提交快照的预计事件位置解释成当前卡片。

## Issue #14 崩溃后按在途记录恢复

隔离 DSH `0.3.0-rc.2`、Node `24.22.3`，普通 `workspace-write`。验收仅在临时安装包副本加入故障点。四组首进程均收到 `SIGKILL`，离线安装和同一会话重开均退出 `0`。脚本化轮使用环回应答。真实轮核验 GMD 模型清单，只转发到 `127.0.0.1:54841/v1` 的 `summarymodel`，拒绝重定向。未调用嵌入服务。

| 命令 | 退出码 | 观察 |
| --- | ---: | --- |
| `node --test --test-name-pattern "reopen distinguishes" test/staging.test.js` | 1 | 红轮缺少「未提交」状态 |
| `npm test` | 0 | 41 项通过。新增测试约束恢复只读预计的单事件范围，并核对结果不明时可直接读出必要的展示快照 |
| `node test/spill-acceptance.js --crash-recovery` | 0 | `.acceptance-gdpMTp`。四组实际请求数为 3、5、5、5，重开时分别保留原预览、保留原预览、保留卡片、保留原预览 |
| `node test/spill-acceptance.js --crash-recovery --real` | 0 | 最终轮 `.acceptance-fQMMPX`。真实 GMD 请求数为 3、4、4、4，15 次全部 HTTP 200 |
| `node test/spill-acceptance.js --ranged` | 0 | `.acceptance-1UksT3`。初次外置、显式读取、过期后回读以及插件存储不可用时保留原生展示均通过 |
| `node test/acceptance.js --safe-cancel --real` | 0 | `.acceptance-hvVj1V`。6 次本地 HTTP 200，回读逐字一致 |
| `node test/acceptance.js --safe-cancel-prune`、`--batch`、`--merge-cards`、`--native --session-reference --history=10000` | 0 | 官方裁剪让行、阶段批次、合并以及 10,000 条额外日志下的既有定点回读回归通过 |
| `node --check index.js`、`node --check test/staging.test.js`、`node --check test/spill-acceptance.js` | 0 | 入口及验收脚本语法通过 |

写入中断的 SQLite 事务回滚，留存零条快照及零条在途登记。保存后未替换的快照登记为未提交。替换已由宿主刷盘的卡片继续出现在重开后的真实请求里，插件补记完成。定点读取不可用的样本登记为结果不明。三个已保存样本都能按原 ID 逐字取回当时展示的 1,934–1,935 字节官方预览。四组的官方外置文件在重开前删除，重开结束均为 `ENOENT`。合成源工具和提交工具各只执行一次。

简化核查沿用既有快照 ID、预计替换序号和公开的 `session/created`、`Session.readEvents`、`sessions.flush`。新增登记仅用于在快照事务完成与宿主刷盘之间可靠定位候选。定点核对针对本次替换；原有快照按 ID 回读。早期真实轮在替换已持久化组因模型省略 `view` 参数导致断言退出 `1`，后续通过明确写出两次回读的 JSON 参数完成验收。

驱动记录四组首进程和重开进程均已退出，后台验收任务均已完成。补充的系统进程枚举在 `workspace-write` 下返回 `EPERM`，退出 `1`。
