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

# Issue #12 工作区继承与停用回读

基准 `ceb06ef`，分支 `issue/12-workspace-inherit`，DSH `0.3.0-rc.1`，外层文件权限为 `workspace-write`。验收复用隔离 headless profile 和合成工具输出。

| 命令 | 退出码 | 结果 |
| --- | ---: | --- |
| `node --test --test-name-pattern="workspace compression" test/staging.test.js`（实现前） | 1 | 工作区开启仍被全局关闭挡住，工作区停用也未生效。 |
| `node --check index.js`、`node --check test/acceptance.js`、`npm test` | 0 | 38 项通过，覆盖逐项继承、阈值、重载清零、旧范围跳过、提交中途停用和按 ID 回读。 |
| `node test/acceptance.js --native --workspace-lifecycle` | 0 | `.acceptance-U8xkp3`。安装与全部 DSH 进程退出 0。关闭对照 4 请求，工作区开启组共 10 请求，其中停用重开 4 请求、重新开启重开 2 请求。 |
| `node test/acceptance.js --native --native-handoff` | 0 | `.acceptance-o9iuRH`。官方裁剪和摘要后仍可回读，关闭组 6 请求、开启组 9 请求。 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-B7WfMS`。批量阈值现有回归通过。 |
| `node test/acceptance.js --auto-stage` | 0 | `.acceptance-4x6CNJ`。自然结束登记和接续回归通过。 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-nXspf0`。正式 Spill、插件关闭、无预算、无后端、Spill 失败与插件保存失败六组通过。 |
| `node test/acceptance.js --native --workspace-lifecycle --real` | 1 | 启动时固定环回 `/v1/models` 未确认 `gmd/summarymodel`，在推理前退出。未转发任何模型请求。 |

同一会话在工作区压缩开启时生成卡片，随后以工作区压缩及全局召回均关闭的配置读取同一 ID，展示文本逐字相同，SHA-256 为 `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8`。重新启用后，在没有新增结果时，提交工具返回没有可用的已读输出。脚本化响应器只固定工具序列并记录宿主实际请求。真实模型验收仍待可验证的本地路由。所有验收作业均已收集，隔离 DSH 子进程均已报告退出。当前沙箱禁止 `/bin/ps`，因此没有独立的系统进程表复核。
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

## #10 同源独立卡片与会话内原文去重

基准 `ceb06ef`，隔离 DSH `0.3.0-rc.1`，外层 `workspace-write`。脚本化宿主验收使用环回应答和合成数据。批量与压力回归仅在各自的临时测试仓库中初始化 Git。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern="independent cards share" test/staging.test.js` 红轮 | 1 | 第二张卡重复写入相同正文，SQLite 文件增加 155,648 B |
| `node --test --test-name-pattern="independent cards share" test/staging.test.js` 绿轮及 `npm test` | 0 | 35 项通过。155,765 B 的自有展示快照被单卡和阶段卡引用，第二张卡增加 0 B。仅正文变化及不同会话的相同正文均分别增加 155,648 B。重开后验证独立 ID、不同结论、源事件号和逐字回读。原 Session 事件缺失时报错，即使已有相同的自有副本 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-I3qesa`，隔离宿主共 13 次请求。两条 7,340 B 的相同可靠原事件分别替换并保留调用归属，第二卡文件增量 0 B。重开后回读两份正文及两条结论，同工作区的新会话通过两张卡 ID 回读均被拒绝 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-LkIKY5`，官方裁剪、插件替换、重开定点回读和保存失败保留原文通过 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-3fbAJL`，六组成功退出。官方临时文件过期后，原事件和旧 SQLite 预览对照在同一会话重开后均可回读 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-SX6swF`，两组各 6 次请求，两个任务分别回读 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-PfyLMY`，共 13 次请求，父卡和子卡重开后可追溯 |
| `node test/acceptance.js --pressure-check` | 0 | `.acceptance-1VxvMc`，两组各 6 次请求，持续越线期间只在首次越线时提交 |
| `node test/acceptance.js --real --native` | 1 | `.acceptance-XfTIxU/off`，本地 `gmd/summarymodel` 清单预检通过。关闭组第一条请求返回 HTTP 200，第二条发生 `UND_ERR_SOCKET`，隔离宿主退出 1。启用组尚未启动，未获真实推理对照 |

空间增量为 SQLite 文件大小差，受页分配影响。安装态宿主覆盖可靠 Session 引用路径。需要复制的文本投影由单元夹具模拟，使用真实 SQLite 文件和公开工具入口进行读写。本轮推理只访问本地环回 GMD，脚本化响应器不执行模型推理。

## #15 设置存储占用、归档与删除

前置 `a2397f4`，宿主 `0.3.0-rc.2`，隔离 headless 与 Web profile 均位于工作树内。外层权限为普通 `workspace-write`。

| 命令或操作 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern="Settings reports" test/staging.test.js` 红轮 | 1 | 设置路由尚未注册 |
| `node --test --test-name-pattern="independent cards share" test/staging.test.js` 红轮 | 1 | 设置路由拒绝所有删除，尚未区分缺少确认和已确认请求 |
| `node --test --test-name-pattern="backfills|in-flight staging" test/staging.test.js` 红轮 | 1 | 旧内联原文误计入卡片字节；在途关闭和归档测试通过 |
| `npm test` | 0 | 38 项通过。必要快照 155,765 B，同会话第二张卡只增加卡片计量。删除的计量差等于目标贡献，其他会话照常回读。重复删除保持计量；旧内联快照重开和迁移后仍逐字回读 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-FRiy85`，安装、首次进程和重开退出 0。13 次脚本请求，两次回读和两次跨会话拒绝 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-ORTJgG`，六组和 Spill 重开均成功。外置全文过期后，从官方原事件与自有内联快照分别恢复合成展示预览 |
| `node test/acceptance.js --native --real` | 0 | `.acceptance-LroKah`，开关各 4 次请求，均由环回 `gmd/summarymodel` 返回 HTTP 200；比较请求输入 Token 为 10,187 → 7,961。路由清单预检确认 `owned_by=ghostmodeldeck` |
| 隔离 Web 认证路由探针 | 0 | 认证前 HTTP 401，认证后 HTTP 200。公开归档返回成功且计量一致。删除缺少确认返回 HTTP 400，确认后释放 248 B，重复删除释放 0 B |
| 隔离有窗口 Web 设置操作 | 0 | 「通用设置 → 数据管理」显示纯引用 524 B，其中快照 0 B；展示快照样本显示 2,398 B，其中卡片与引用 391 B、快照 2,007 B。两组归档和取消保持计量，确认后均显示 0 B。最终客户端验证确认警告关联、打开时焦点在取消、取消后返回本行、删除后聚焦刷新 |
| `node --check index.js`、`node --check client.js`、`node --check test/staging.test.js`、`npm pack --dry-run --ignore-scripts` | 0 | 语法检查和发布清单通过，包含 Client 入口 |

Web 探针保留在本轮忽略目录 `.acceptance-storage-boot-sbC5pg`，通过隔离启动链接换取一次测试浏览器登录。报告省略启动令牌、会话 ID 及请求原文。首次探针因绝对路径夹具被识别为同一 Client 包而退出 1，改用独立夹具 package 后通过。初次 Web CLI 帮助探测在准备日常 profile 时被 `workspace-write` 拒绝，后续启动均使用隔离 profile。

存储报告使用自有 SQLite 行的 UTF-8 内容负载，释放后的数据库页可复用。当前插件无全文索引和向量资产，两列为 0。宿主没有公开的永久会话删除事件，设置中的确认动作负责删除插件资料。本轮没有调用嵌入服务。

## #24 在原位置折叠并跳转

前置 #15（3c7317d）已合并到当前工作树。隔离 headless 与 Web profile 均在工作树忽略目录内，外层权限为普通 `workspace-write`，DSH `0.3.0-rc.2`。UI 验收只读取脚本化环回验收生成的合成会话与插件 SQLite，没有调用真实模型或嵌入服务，没有连接日常 profile。

| 命令或操作 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern='Chat card metadata|merged cards report' test/staging.test.js` 红轮 | 1 | 两项均因卡片路由尚未注册失败 |
| `npm test` | 0 | 40 项通过。新增两项覆盖单输出与合并卡片的摘要、范围、条目、子项数、各自当次收益、无原始输出泄露、会话隔离与缺少参数 400 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-8jp4y5`，13 次脚本化请求；既有父卡片、重开及逐级回读断言全部通过 |
| `node test/acceptance.js --multi-range` | 0 | `.acceptance-rUCoEV`，开关两组各 6 次请求；既有跨区间保留与排除断言通过 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-OaBP0q`，13 次脚本化请求；既有同源共享快照、重开回读及跨会话拒绝通过 |
| `node --check index.js`、`node --check client.js`、`node --check test/staging.test.js` | 0 | 语法检查通过 |

隔离 Web 验收使用脚本化验收生成的三份合成会话（`.acceptance-OrLR0Q`、`.acceptance-i9d4Co`、`.acceptance-SkwHWY`），在临时 Web profile 中安装本工作树插件，复用测试 Chrome（CDP 39227）查看合成会话。父卡片会显示标题、ID、结论、3 条风险与未决、预计 400 → 128 Token、节省 272（68%）及子项 2；子卡片不再重复展示。多区间阶段只显示一张完整卡片和较早位置的一条折叠条，ID 为 `cs-9ac7c98b-4d75-4cc4-8e0b-734d6fa2075d`；卡片显示预计 2,753 → 69 Token、节省 2,684（97.5%）及子项 0。被收起的仅是对应的两段调用，穿插的用户指令与 Git 调用保持可见和原顺序。点击折叠条后焦点落到完整卡片节点；极简模式切换为单行摘要；原记录加卡片模式下折叠条消失、原生内容与卡片同时显示；恢复折叠或原位展开会分别恢复或移除两条隐藏规则。两张独立工具输出卡片各自只隐藏自己的工具结果，并分别显示 1,843 → 43 与 1,843 → 44 Token 的本卡片收益。

隔离 Web 中拦截 `/api/context-staging/cards` 后重开同一会话，只出现一条非阻塞错误提示，原生行全部保持可见且没有隐藏规则；解除拦截并刷新后卡片与折叠恢复。浏览操作前清空浏览器网络日志，切换极简、原位展开、收起与跳转后无任何网络请求；同一会话 v4 日志压缩文件的 SHA-256 前后一致。测试后已关闭隔离 Web 进程与测试浏览器会话。


## #26 右侧面板搜索并回读长资料

前置 #24（bf41f61）已由根会话合入当前工作树。外层权限为普通 `workspace-write`，DSH `0.3.0-rc.2`。服务端测试使用合成夹具，独立 headless / Web 验收只使用脚本化环回应答和合成数据，没有调用真实模型或嵌入服务，没有连接日常 profile。

| 命令或操作 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern='Sidebar' test/staging.test.js` 红轮 | 1 | 5 项新测试因证据路由未注册或搜索尚未过滤而失败 |
| `npm test` | 0 | 45 项通过（既有 40 项与新增 5 项）。覆盖当前会话关键词/任务/保留事项/精确 ID/类型筛选且不泄露原文；展示快照按块和行范围读取、官方提示标注且不访问会话日志；已核验会话引用与原文变化提示；已回收卡片、缺失快照与父卡片引导及非法参数 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-soTSOH`，13 次脚本化请求；重开选择性回读通过 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-lhPgni`，13 次脚本化请求；同源共享快照、重开两次回读与两次跨会话拒绝通过 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-AdPtxt`，六组和 Spill 重开成功；官方临时文件过期后既有引用/展示快照回读通过 |
| `node --check index.js`、`node --check client.js`、`node --check test/staging.test.js` | 0 | 语法检查通过 |
| `npm_config_cache=<工作树缓存> npm pack --dry-run --ignore-scripts` | 0 | 发布清单 8 个文件，包含 Client 入口与文档 |

隔离 Web 探针使用脚本化验收生成的合成会话（`.acceptance-7HBvVz`）复制到忽略目录中的独立 Web profile，并追加合成展示快照、缺失快照、失效引用与临时回收测试行；未执行真实推理或嵌入。复用本机测试 Chrome（CDP 39227）与 agent-browser，报告省略 token、端口与合成会话 ID。

- 聊天卡片「在侧栏查看」打开官方右侧边栏标签「上下文暂存」并定位到对应父卡片；右侧边栏引导页也直接显示「上下文暂存」入口并打开面板。操作前后聊天卡片保持 1 个、原生行保持 25 条，聊天滚动位置保持 123。
- 搜索 `Investigation A` 显示 2/6（两张阶段卡）；类型筛选「合并卡片」显示 1/6；任务筛选 `fixture-temperature` 显示 3/6；无匹配时显示空结果提示并保留已选卡片详情。
- 阶段卡 A 选择来源 `21 · tool/result` 后标注「已核验会话记录」；请求第 12 行起 7 行返回「第 12–18 行，共 62 行」及 `record 10…` 内容。证据块分页、自动换行开关与父卡片/子卡片互相跳转均可用；面板自身可从上滚到底部。此前各浏览步骤中聊天滚动位置保持 123。
- 合成长日志卡标注「展示快照」，并单独显示「官方临时全文」区域、完整官方取回提示及「复制官方提示」按钮（点击后显示「已复制官方提示」）。首屏加载第 1–80 行（共 141 行）；下一段加载第 81–141 行并在末尾显示官方省略提示；切换到第 2/2 块显示 `second block…`。界面明确说明面板不读取定位符、不绕过权限，也不探测或替代过期的官方临时文件。
- 删除展示快照正文后提示「保存的展示快照已缺失…」；原会话引用失效后提示「原会话记录已变化或不可读…」；删除卡片行并刷新后提示「卡片不存在、已被回收或不属于当前会话…」；均不显示替代正文。拦截卡片索引路由后只出现一条侧栏错误提示和重试按钮，原生聊天卡片仍可见；解除拦截后列表与详情恢复。
- 浏览操作前清空浏览器网络日志，全程只出现 `GET /api/context-staging/cards` 与 `GET /api/context-staging/evidence` 请求；同一会话 v4 日志压缩文件和插件 SQLite 的 SHA-256 在浏览前后一致（`HASHES_UNCHANGED`）。没有出现模型或嵌入请求，也没有调用插件回读工具。测试后已关闭隔离 Web 进程与测试浏览器会话。
## #25 从最高层卡片逐级展开

前置 #24（bf41f61）已合并到当前工作树。隔离 headless 与 Web profile 均在工作树忽略目录内，外层为普通 `workspace-write`，DSH `0.3.0-rc.2`。浏览器验收只读取脚本化环回验收生成的合成嵌套会话与插件 SQLite，没有调用推理或嵌入服务，没有连接日常 profile。

| 命令或操作 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test test/drilldown.test.js` 红轮 | 1 | 4 项客户端行为测试失败：缺少展开子项、子卡片默认收起、个人收益与无障碍标签 |
| `npm test` | 0 | 44 项通过，其中既有 40 项全部通过，新增 4 项覆盖默认只显示最高层父卡片、逐层展开、子卡片默认收起、穿插原位、独立当次收益、只看已有摘要、子卡片原过程与返回父卡片、收起后恢复默认及中英标签 |
| `node test/acceptance.js --drilldown-cards` | 0 | `.acceptance-BQJCfV`，15 次脚本化环回请求；第 10 次请求中 A、B 子卡片被中间父卡片替代，第 14 次请求中中间父卡片与 C 被最高层父卡片替代，仅保留 1 条最高层卡片消息，穿插用户指令仍在，未出现隐藏原文标记 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-iX3t0g`，13 次脚本化请求；既有合并、重开与逐级回读通过，证据摘要 `343dba326911b2e000ba0be08dcd944fdcecec0106f83cf553a434bf059e677c` |
| `node test/acceptance.js --multi-range` | 0 | `.acceptance-IKhdVN`，开关两组各 6 次脚本化请求；既有跨区间保留与排除断言通过 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-C0aUvh`，13 次脚本化请求；既有同源快照共享、重开回读与跨会话拒绝通过 |
| `node --check index.js`、`client.js`、`test/staging.test.js`、`test/drilldown.test.js`、`test/acceptance.js`、`test/fixture.js`；`npm pack --dry-run --ignore-scripts`（工作树内 npm 缓存） | 0 | 语法检查通过，打包清单 8 个文件 |

隔离 Web 验收将 `.acceptance-BQJCfV` 的合成会话复制到临时 Web profile，并在测试 Chrome（CDP 39227）查看。默认仅显示最高层父卡片（合并卡片，预计 325 → 158 Token，节省 167，51.4%，子项 2），两张直接子卡片不渲染。点击最高层「展开子项（2）」后只出现下一层：中间父卡片与独立阶段 C 在各自原位置以收起的子卡片显示，中间父卡片显示自身节省约 272 Token，C 显示自身节省约 178 Token，孙卡片 A、B 仍不渲染。展开中间父卡片后，A、B 才出现且均默认收起，分别显示自身节省约 504、495 Token；可见聊天顺序为 A 卡片、穿插用户指令、B 卡片、穿插用户指令、中间父卡片、C 卡片、最高层父卡片，穿插消息保持原位。子卡片「展开详情」显示 A 自己的完整收益 699 → 195 Token、节省 504（72.1%）与自身风险条目，不混入父卡片或累计收益。「跳到原过程」只移除 A 对应原始行的隐藏规则（隐藏行 3 → 2），按钮切换为「收起原过程」；「返回父卡片」聚焦到父卡片节点。收起中间父卡片后 A、B 消失且原过程隐藏规则恢复；收起并重新展开最高层后，所有子卡片重新默认收起，A、B 不再保留详情展开状态。最高层既有的原位展开/收起原文、原记录+卡片/折叠原记录、极简/完整均通过。

浏览前清空浏览器网络日志，依次执行展开、逐层展开、展开详情、跳到原过程、返回父卡片、收起、重开及最高层模式切换后，网络面板保持 `No requests captured`。同一会话 v4 日志压缩文件的 SHA-256 前后均为 `2b7c6b658a42cb456ef1b62ffa7b6dcb59be719e31aa482531bfd6e0957f602b`。另将浏览后的隔离副本与验收原始副本分别通过本地脚本化环回响应器（`127.0.0.1`，模型名 `summarymodel`，非真实推理）重开，实际出站请求中排除宿主注入的 system-reminder 后 33 条会话消息逐字一致，摘要 `b1e3dbc7287b53e89b7f677826677b8c3941ce8e53fca81e02c1e1c2f1e9d539`；出站只含 1 条最高层父卡片消息，不含 A、C 子卡片正文、中间父卡片正文或隐藏原文标记，穿插用户指令仍在。没有调用真实模型或嵌入服务，也没有在线回退。测试后已关闭隔离 Web 进程、删除临时启动日志并关闭测试浏览器会话。
## Issue #16 手动清理与历史缺失

验收使用普通 `workspace-write`。隔离 headless profile 通过现有 overlay 离线安装 bundle。手动清理轮用环回脚本响应器驱动工具序列，额外加载宿主原生 HTTP 服务。真实推理回归预检模型归属后，仅向本地 `gmd/summarymodel` 发请求。两轮均未调用嵌入服务。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern="Settings protects" test/staging.test.js` 红轮 | 1 | 占用接口缺少运行中状态，新增保护断言失败 |
| `node --test --test-name-pattern="releasing display evidence\|backfills the usage" test/staging.test.js` 红轮 | 1 | 原接口拒绝释放展示原文请求，HTTP 400 |
| `node --test --test-name-pattern="deleting one historical card" test/staging.test.js` 红轮 | 1 | 原接口无法识别按卡片清理请求，HTTP 400 |
| 五个变更的 JavaScript 入口执行 `node --check`，随后 `npm test` | 0 | 41 项全部通过。覆盖三种运行保护、旧内联证据、同哈希重新写入、父卡与共享快照，以及逐段回读 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-WSJoeT/on`。31 次脚本请求。未认证 HTTP 401，运行中删除 HTTP 409。释放 67 B 自有快照，保留 567 B 卡片资料。重开同一宿主会话，原文缺失、卡片缺失和宿主历史保留均已核对 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-nzyOYx/on`。安装和重开退出 0，13 次脚本请求，两次逐字回读与两次跨会话拒绝 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-ph7VrX`，六组隔离宿主和 Spill 重开成功。验证外置全文过期后原事件引用及自有内联快照仍可按原展示恢复 |
| `node test/acceptance.js --native --real` | 0 | `.acceptance-oh7pGB`。开关各四次请求，八次均由 GMD 环回返回 HTTP 200。比较请求输入 Token 为 10,093 → 7,816 |

手动清理回读夹具在隔离插件库中播种旧格式内联快照。现代去重快照的最后引用回收与父卡不变由公开 Settings 路由和回读工具的定向测试覆盖。清理轮和 Spill 共存轮分别运行。设置页已完成源码 UX 审查、焦点修正与语法检查。

使用测试 Chrome 的 `agent-browser` 有窗口会话，在 `.acceptance-dEiieo/on` 的隔离 Web profile 实际点击设置。证据经过脱敏。

| 可见设置页操作 | 实际结果 |
| --- | --- |
| 打开展示快照确认、取消、刷新 | 初始焦点为「取消」，取消后回到「释放展示快照」，刷新完成后焦点回到「刷新」。合成占用保持 177 B |
| 确认释放展示快照 | 快照从 127 B 降至 0 B，保留 84 B 卡片与引用。反馈与刷新焦点均得到验证 |
| 输入不存在的卡片 ID，再改成有效 ID | 显示找不到卡片且保留占用。删除一张后剩余卡片占用由 84 B 降至 42 B |
| 确认删除该会话全部插件数据 | 显示清理成功，报告为 0 B |
| 直接删除旧内联快照卡 | 首轮显示操作失败，定向 `node --test --test-name-pattern="backfills the usage" test/staging.test.js` 退出 1 并复现 HTTP 500。修正数组类型识别，重启隔离 Web 后复验，卡片及其 58 B 快照均释放，焦点回到「刷新」 |

浏览器最终错误检查无输出。测试标签已关闭，隔离 Web 两次进程均以 SIGTERM 停止，端口核查无监听，测试 Chrome 仍在原端口响应。

## Issue #17 跨水位预警与按序自动释放

验收使用普通 `workspace-write`。单元测试使用合成展示投影，让插件保存自有展示快照以验证原文释放与卡片删除的区别。隔离 DSH 验收安装工作树插件到独立 headless profile，使用脚本化环回响应器和合成探针；真实推理轮只转发到本地 GMD 环回端口，预检确认 `summarymodel` 归属 `ghostmodeldeck`，未调用嵌入服务。设置页新增额度、水位、类别开关与排序、恢复默认和回收报告，已通过 `node --check client.js`；本轮未运行有窗口浏览器交互检查。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern="quota defaults\|crossing warnings\|automatic reclaim\|reclaim stages" test/staging.test.js` 红轮 | 1 | 旧插件缺少 Settings 额度路由，新增额度默认与三组回收用例失败 |
| `npm test` | 0 | 46 项通过。新增覆盖默认 2 GiB 与可调比例、跨线与重启后不重复通知、写入先保存再按实占回收、归档原文→归档剩余资料→非归档 LRU 原文顺序、运行中归档与非归档会话保护、禁用/重排类别及恢复默认 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-5zyNyG`。三段隔离 DSH 各启动退出 0，分别 12/12/4 次脚本请求。默认上限 2147483648，80%/90% 通知各一次且重复检查与重开不追加；运行中会话触发回收时 0 字节释放且卡片回读保留。重开后旧归档会话仅释放一份 255 B 卡片资料并达到目标，运行中的新会话资料保留；自定义顺序与开关持久化，恢复默认生效；宿主重开原会话报告卡片缺失。合成官方会话与 Spill 哨兵文件的内容摘要和 mtime 全程不变 |
| `node test/quota-acceptance.js --real` | 0 | `.quota-acceptance-ht1rse`。本地 `gmd/summarymodel` 六次请求均为 HTTP 200。模型实际调用暂存和额度探针工具，记录 default 2 GiB 策略，`warning-low`、`warning-high`、`reclaim` 各一次，运行中会话受保护未释放资料 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-xaxE6g/on`。既有手动清理回归通过：未认证 401、运行中删除 409、释放 67 B 自有快照并保留 567 B 卡片资料、重开提示缺失原文/缺失卡片且宿主历史保留 |
| `node test/acceptance.js --native --real` | 0 | `.acceptance-Zp8abl`。既有真实推理回归开关各 4 次请求均为本地 GMD HTTP 200，比较请求输入 Token 10,328 → 7,861 |
| `node --check index.js`、`node --check client.js`、`node --check test/staging.test.js`、`node --check test/quota-probe.js`、`node --check test/quota-acceptance.js` | 0 | 入口、设置页与测试脚本语法检查通过 |

**范围与简化。** 自动释放与水位检查只读写插件自有 SQLite 中的 `snapshots`、`snapshot_bodies`、`storage_usage`、`storage_policy`、`storage_state`、`storage_notices` 和 `session_meta`。归档顺序优先读取公开 `workspaceRegistry.archivedSessionIds`，不可用时回退到插件观察到的归档通知顺序；最近使用时间来自插件观察到的会话事件和自有资料写入。运行状态通过公开 `agents` 服务只读查询。隔离脚本构造的官方会话/Spill 哨兵文件未被扫描、删除或续期。真实隔离轮中普通工具结果与展示投影一致，因此记录的是引用资料（卡片字节）；自有展示快照的原文释放由单元测试的投影差异夹具覆盖。简化复核移除了回收函数中未使用的策略参数，复用了既有存储清理、触发器和发布路由。所有验收子进程均已等待退出，后台 HTTP 服务器在脚本 finally 中关闭，无新增后台任务或常驻进程。

## Issue #18 无法降至上限时暂停并自动恢复

验收使用普通 `workspace-write`。单元测试使用合成的多会话夹具构造单次写入超额、全部释放类别关闭和运行中会话受保护三种情况，并覆盖扩额与释放两条恢复路径。隔离 DSH 验收安装工作树插件到独立 headless profile，使用脚本化环回响应器和合成探针，并开启官方 Spill 策略与本地外置后端；真实推理轮预检确认本地 `gmd/summarymodel` 归属 `ghostmodeldeck`，只转发到 GMD 环回端口，未调用嵌入服务。设置页新增暂停提示与暂停/恢复存储通知，已通过 `node --check client.js`；本轮未运行有窗口浏览器交互检查。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern="an over-quota write\|protected running data\|storage pause skips" test/staging.test.js` 红轮 | 1 | 旧插件缺少暂停状态与重恢复判定，3 项新增用例失败 |
| `npm test` | 0 | 50 项通过。新增覆盖单次超额写入保留且后续 `context_staging_stage` 拒绝并保存源事件不变；全类别关闭时暂停提示一次、重复检查与重开不重复；运行中受保护资料阻止释放时暂停，结束后经公开删除路由释放资料自动恢复；阶段 `submit`/`record`、合并提交在暂停时跳过且不移除源材料，扩额后重试同批材料提交成功；压力触发的批量提交在暂停期间保持原位；设置页额度状态初始 `paused=false` |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-prRc0X`。隔离 DSH `expand` 轮 17 次脚本请求、`release` 两轮 5+10 次请求均退出 0。先写卡片再关闭全部释放类别并设置 0.6 比例额度，第二次写入后占用量 522 B 超过 435 B 额度并暂停；超额卡片可读回且源材料保持，官方 Spill 预览含定位符；暂停期间 `context_staging_stage` 返回暂停错误且未保存新卡，原生 `read` 用官方定位符取回被省略标记和截断提示；存储状态查询可用；扩额至 2 GiB 后同进程内继续成功保存第 3 张卡片。释放轮中归档旧会话资料占用释放 258 B 后同进程内恢复并成功保存新卡。两轮合成的官方会话与 Spill 哨兵文件摘要和 mtime 全程不变 |
| `node test/quota-pause-acceptance.js --real` | 0 | `.quota-pause-acceptance-nlDlNA`。隔离 DSH 经预检的本地 `gmd/summarymodel` 共 13 次请求，全部 HTTP 200；模型实际调用暂存、额度探针与宿主工具，观察到 `paused=true`，超额后拒绝新压缩并保留官方 Spill 预览，扩容后收到 `resumed` 通知并继续保存卡片，共 3 张卡片；官方会话/Spill 哨兵不变 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-nVYCSo`。既有 #17 三段隔离 DSH 回归通过，通知序列与运行中保护行为保持不变，自定义策略持久化、默认恢复与哨兵检查通过 |
| `node test/quota-acceptance.js --real` | 0 | `.quota-acceptance-5sFvlL`。既有 #17 真实推理回归经本地 `gmd/summarymodel` 6 次请求均为 HTTP 200，通知为 `warning-low`、`warning-high`、`reclaim`，运行中会话资料保留 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-hEoviG`。既有官方 Spill 六组共存回归通过，首次展示、外置、显式原生读取和过期后插件回读行为不变 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-LkN0Jx/on`。既有手动清理回归通过：未认证 401、运行中删除 409、释放 67 B 自有快照并保留 567 B 卡片资料、重开提示缺失原文/缺失卡片且宿主历史保留 |
| `node --check index.js`、`node --check client.js`、`node --check test/staging.test.js`、`node --check test/quota-probe.js`、`node --check test/quota-pause-acceptance.js` | 0 | 入口、设置页与测试脚本语法检查通过 |

**范围与简化。** 复用插件既有 SQLite `storage_state` 键值与 `storage_notices` 表，没有新增表、路由或迁移；`checkStorage` 在既有回收后按最终占用超过 `quotaBytes` 进入暂停，占用回到额度内即恢复，状态变化各记录一次 `paused`/`resumed` 通知并在 `GET /api/context-staging/storage/quota` 返回 `paused`。新增压缩拦截集中在 `context_staging_stage`、`context_staging_phase` 的 `submit`/`record`、`context_staging_merge` 的 `submit` 以及压力批量提交入口，均在保存前检查；保存失败仍走原有错误与跳过路径，不改动上下文替换顺序。`context_staging_read`、设置与存储查询、宿主原生展示、外置和读取没有新限制。测试探针只通过插件公开的认证存储删除路由释放隔离会话数据；README 已补充暂停、恢复、状态字段与新验收命令。所有验收子进程均已等待退出，HTTP 服务器在脚本 finally 中关闭，无新增后台任务或常驻进程。

## PR #38 整合 origin/main 复验（issue #11 与 #10/#15–#18）

在现有 PR #38 工作树内解决 `index.js`、`test/acceptance.js`、`test/staging.test.js` 与 `test/EVIDENCE.md` 的合并冲突：保留纠正表与复核工具，同时保留去重快照正文、占用计量、手动清理、跨水位回收与额度暂停。纠正卡写入受额度暂停约束，并在提交后执行额度检查；删除卡片、删除会话与归档卡片回收同时移除对应的纠正关系，释放展示原文保留旧卡与更新提示。

红轮使用仅解决冲突、未加入暂停与关系清理的插件副本 `test/.probe/reconcile-red` 运行新增兼容测试，退出 1：暂停期间纠正写入未被拒绝；删除卡片与会话后 `corrections` 关系未清理，仍剩余 1 行。绿轮为最终合并版本。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern="confirmed correction\|manual cleanup removes correction" test/.probe/reconcile-red/staging.test.js` 红轮 | 1 | 3 项中 1 项通过、2 项失败：暂停期间纠正未拒绝；会话清理后纠正关系仍为 1 |
| `npm test` | 0 | 56 项通过。新增 3 项覆盖：纠正卡复用同会话相同展示正文，`snapshotBytes` 不变而 `cardBytes` 增加；重复确认幂等；旧卡正文与父卡逐字不变并附纠正提示；暂停拒绝新纠正且不写数据，只读复核仍可用，扩额后新纠正成功；释放展示原文后旧卡保留提示、回读与复核明确 `unverified`；删除共享正文的见证卡仍保留纠正证据，删除纠正卡后关系解除、提示消失并回收正文；删除会话后 `corrections` 为 0 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-EOb0MB/on`。安装与宿主退出 0，13 次脚本请求；观测 `unchanged`、`changed`、`corrected`，确认前回读逐字一致，确认后旧卡附纠正提示，纠正卡可读 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-FWjGDN/on`。重开退出 0，13 次请求；两条 7,340 B 同源原事件分别回读，第二卡文件增量 0 B，两次跨会话拒绝 |
| `node test/spill-acceptance.js --ranged` | 0 | `.acceptance-4Bwaul`。六组安装与宿主均退出 0；官方临时全文过期后，原事件引用与自有内联快照对照重开均可逐字回读，Spill 探针 `rangedAfterExpiry=true` |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-dPcvhQ`。`expand` 17 次、`release` 5+10 次脚本请求均退出 0；超额暂停、只读回读、同进程扩额恢复与释放资料恢复、通知序列保持 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-DjDF7N`。三段隔离 DSH 各退出 0；默认 2 GiB、跨线通知、归档回收 255 B、恢复默认及哨兵检查保持 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-j5yhac/on`。31 次请求；未认证 401、运行中删除 409、释放 67 B 自有快照、保留 567 B 卡片资料；重开提示缺失原文、缺失卡片且宿主历史保留 |
| `node --check index.js`、`node --check test/acceptance.js`、`node --check test/staging.test.js`、`node --check client.js` | 0 | 语法检查通过 |

本轮隔离验收全部使用脚本化环回响应器与合成夹具，未调用真实推理或嵌入服务，未修改日常环境。合并冲突由工作树文件解决，未操作 Git 元数据。

## PR #39 整合 origin/main 复验（issue #12 工作区继承与复查开关）

在现有 PR #39 工作树解决 `README.md`、`index.js`、`test/EVIDENCE.md`、`test/acceptance.js` 与 `test/staging.test.js` 的合并冲突：保留 #10 去重快照、#11 复核纠正、#15 存储占用、#16 手动清理、#17 跨水位回收、#18 额度暂停，以及 #12 全局与工作区独立继承、停用清零未执行候选、重开不追溯和按 ID 回读。`apply` 的 `resolveSettings` 与快照/配额/设置路由共存，停用与归档继续释放会话状态，压力批量提交同时检查插件是否已卸载。

复查纠正卡写入补上用户开关约束：`context_staging_review` 的只读复核与 `context_staging_read` 在关闭压缩后仍可用；带 `correction` 的写入在停用或工作区覆盖停用时明确返回 `Context staging is disabled`，在途执行在插件停用后也不再写入。额度暂停继续返回暂停原因，手动清理释放展示原文后继续返回 `unverified` 且不写数据。

红轮为临时移除上述两处开关判断的版本，绿轮为最终合并版本。

| 命令或操作 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --test --test-name-pattern='disabling workspace compression rejects\|in-flight correction cannot' test/staging.test.js` 红轮 | 1 | 2 项全部失败：工作区停用时纠正未被拒绝（Missing expected rejection）；在途纠正返回 `database is not open` 而非停用原因 |
| 同上绿轮 | 0 | 2 项全部通过。工作区停用后同 ID 原文逐字回读、显式复核可用、纠正写入被拒绝且占用与旧卡不变；重新开启后可纠正；在途停用拒绝写入；暂停返回 `/paused/i`，手动清理缺失原文返回 `unverified` |
| `npm test` | 0 | 62 项全部通过，包含安装态注册、工作区覆盖继承、停用回读、去重、复核纠正、清理与额度暂停回归 |
| `node test/acceptance.js --native --workspace-lifecycle` | 0 | `.acceptance-70GYcd`。关闭对照 4 请求，工作区开启组 10 请求；停用重开 4 请求、重新开启重开 2 请求，安装与宿主均退出 0；同会话同 ID 回读一致，展示摘要 `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8`，重开不追溯历史输出 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-r4Y02b/on`。13 次脚本请求，观测 `unchanged`、`changed`、`corrected`，旧卡回读逐字一致并附纠正提示 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-6CseZ7`。两组各 6 次请求，比较请求消息字节 58,573 → 41,939 |
| `node test/acceptance.js --auto-stage` | 0 | `.acceptance-E421Sf`。两组各 5 次请求并成功重开，比较请求消息字节 49,382 → 40,842 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-AqI2fJ`。`expand` 17 次、`release` 5+10 次脚本请求；超额暂停、暂停期回读、扩额与释放后同进程恢复，通知序列 `paused`/`resumed` 保持 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-vQ41G9`。三段隔离 DSH 分别 12/12/4 次请求；默认 2 GiB、跨线通知、归档回收 255 B、自定义顺序持久化与恢复默认，官方哨兵未变 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-mq2RJ2/on`。31 次请求；未认证 HTTP 401、运行中删除 HTTP 409、释放 67 B 自有快照并保留 567 B 卡片资料，重开核对原文缺失、卡片缺失与宿主历史保留 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-risX60/on`。13 次请求，两条 7,340 B 同源原事件分别回读，第二卡文件增量 0 B，两次跨会话拒绝 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-rT4Qj7`。六组隔离安装与宿主均退出 0，官方 Spill 与插件回读共存路径保持 |
| `node test/acceptance.js --native --native-handoff` | 0 | `.acceptance-26Hknj`。关闭组 6 请求、开启组 9 请求并成功重开，官方裁剪/摘要后回读保持 |
| `node --check index.js`、`node --check client.js`、`node --check test/acceptance.js`、`node --check test/staging.test.js` | 0 | 语法检查通过 |

本轮隔离回归全部使用脚本化环回响应器与合成夹具，未调用真实推理或嵌入服务，未修改日常环境。真实模型对照本轮未重跑；关闭压缩后的纠正写入与显式查询/回读由公开工具入口与隔离 SQLite 夹具核对。合并冲突仅通过工作树文件解决，未操作 Git 元数据、未提交推送。

## PR #40 整合 origin/main 复验（#13 安全取消）

在 issue/13-safe-cancel 工作树解决 README.md、index.js、test/EVIDENCE.md、test/acceptance.js、test/fixture.js 与 test/staging.test.js 的合并冲突，整合 origin/main 的去重快照、旧快照复核与纠正、存储占用、手动清理、跨水位回收、额度暂停和工作区生命周期。保留 #13 的提交前检查、异步保存后让出宿主并复核、已保存证据复用及普通消息/停止/停用/归档取消。重试沿用快照主键，持久化记录只更新替换位置，保留主线的去重正文与释放标记；删除卡片或会话时同步释放会话内暂存状态，避免迟到重试重新创建已清理资料。仅修改工作树文件，未操作 Git 元数据、未提交推送。

| 命令或操作 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 72 项全部通过（含新增 4 项合并回归），安装态注册、工作区继承、去重、清理、额度暂停与安全取消共同通过 |
| 新增回归红轮：临时关闭已保存记录保留及批次让出后的提交前复核 | 1 | 3 项新增回归失败（late retry after evidence cleanup、canceled batch retry、archiving a saved batch），证明测试能检出复活证据、重复写入和归档后误提交 |
| 新增回归绿轮：`node --test --test-name-pattern='late retry after evidence cleanup|canceled batch retry reuses|archiving a saved batch cancels' test/staging.test.js` | 0 | 3 项通过。释放展示原文后的迟到重试保留缺失标记且不重建正文；取消批次重试复用同 ID 与单个去重正文，占用字节不变；归档时已保存批次不提交，额度回收后无残留正文 |
| 卡片清理红轮：临时仅在删除整个会话时释放状态 | 1 | `late retry after deleting a saved card cannot recreate its evidence` 报 `Missing expected rejection`，重试重建了已删除卡片及自有快照正文 |
| 卡片清理绿轮：同一测试 | 0 | 删除卡片后释放会话暂存状态，迟到重试被拒绝，快照与正文计数均为 0，占用为 0 |
| `node test/acceptance.js --safe-cancel` | 0 | `.acceptance-6Uuwrr/on`。6 条出站请求；快照前 0 张归档、0 次替换，保存后 1 张归档、0 次替换，重试提交后 1 张归档、1 次替换；源工具累计执行 1 次，回读 SHA-256 `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8` |
| `node test/acceptance.js --safe-cancel-stop` | 0 | `.acceptance-cBo8kZ/on`。6 条出站请求，停止后原文继续出站，随后重试只替换一次，源工具执行一次，回读摘要相同 |
| `node test/acceptance.js --safe-cancel-prune` | 0 | `.acceptance-1P5Pru/on`。5 条出站请求，插件保存后官方裁剪优先替换 1 次，插件不覆盖官方预览，已保存归档按 ID 可读 |
| `node test/acceptance.js --native --workspace-lifecycle` | 0 | `.acceptance-5CWSDF`。关闭对照 4 请求，工作区开启组 10 请求；停用重开 4 请求、重新开启重开 2 请求，同会话同 ID 回读一致，重开不追溯历史输出 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-KOs4wq/on`。13 条脚本请求，`unchanged`、`changed`、`corrected` 全部保持，旧卡逐字回读并附纠正提示 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-P18rDv`。`expand` 17 次、`release` 5+10 次脚本请求；超额暂停、只读回读、扩额与释放资料后同进程恢复，通知序列保持 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-k8RsNe/on`。31 次请求；未认证 401、运行中删除 409、释放 67 B 自有快照、保留 567 B 卡片资料，重开提示缺失原文与缺失卡片且宿主历史保留 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-mqpVJm/on`。13 次请求，两条 7,340 B 同源结果分别回读，第二卡文件增量 0 B，两次跨会话拒绝 |
| `node --check index.js`、`node --check client.js`、`node --check test/acceptance.js`、`node --check test/staging.test.js` | 0 | 语法检查通过 |

本轮验收全部使用脚本化环回响应器、合成夹具与隔离 headless DSH，未调用真实推理或嵌入服务，未修改日常环境。真实模型 `--real` 对照本轮未重跑；本地推理与嵌入路由可用性未验证。

### 保存后取消的存储水位检查补丁

复核发现单卡、批次和父卡在保存成功并让出宿主后，如因新消息、停止或表面变化取消提前返回，未执行保存后的水位检查，80%/90%/95% 通知与自动回收可能遗漏。已在三处取消分支同步执行 `runStorageCheck()`，并为 `runStorageCheck`/`checkStorage` 增加卸载保护（`!active` 时不访问数据库）；成功路径保持最终复核后直接同步 `append`，再执行检查，不在最终复核与 `append` 之间新增异步空隙。

| 命令或操作 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 新增三处取消水位回归红轮：`canceling a saved single card`、`canceling a saved batch`、`canceling a saved merge parent` | 1 | 3 项全部失败：实际通知均为 `[]`，期望分别为 `warning-low/warning-high`、含 `reclaim`、`warning-low/warning-high`，复现取消后漏掉水位检查 |
| 同一三项回归绿轮 | 0 | 3 项通过。单卡取消跨 80/90 发出两类提醒且无回收，卡片与已保存展示原文仍可读；批次取消跨 95 触发回收尝试并记录 `reclaim`，运行中会话证据受保护、无回收动作、无暂停；父卡取消跨 80/90 发出提醒，父卡可读且子卡证据保留 |
| `npm test` | 0 | 75 项全部通过（新增 3 项水位回归），既有 72 项回归无退化 |
| `node test/acceptance.js --safe-cancel` | 0 | `.acceptance-T09StB/on`。6 条请求；源工具 1 次，保存后取消不替换，重试只替换 1 次，回读 7,340 B 摘要 `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8` |
| `node test/acceptance.js --safe-cancel-stop` | 0 | `.acceptance-e6ej6G/on`。6 条请求；停止后原文继续，重试替换 1 次，源工具 1 次，回读摘要相同 |
| `node test/acceptance.js --safe-cancel-prune` | 0 | `.acceptance-1Y1Hvk/on`。5 条请求；原生裁剪优先 1 次，插件不覆盖官方预览，归档按 ID 可读 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-2IGUYg`。`expand`/`release` 脚本请求均退出 0；超额暂停、回读、扩额与释放恢复、通知序列保持 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-KrpLWb`。三段隔离进程退出 0；默认额度、跨线通知、归档回收 255 B、运行会话保留、自定义顺序与恢复默认、官方哨兵不变 |

补丁后复跑全部使用脚本化环回响应器、合成夹具与隔离 headless DSH，未调用真实推理或嵌入服务，未修改日常环境；未操作 Git 元数据、未暂存、未提交推送。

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


## PR #41 整合 origin/main 复验（issue #14 崩溃恢复）

在现有 PR #41 工作树内解决 `index.js`、`test/staging.test.js`、`test/spill-acceptance.js` 与 `test/EVIDENCE.md` 的合并冲突：保留 #13 的三处保存后取消水位检查、批次/单卡/父卡取消重试复用与卸载保护，保留 #15–#18 的额度计量、暂停与手动清理、#11/#10 的纠正与去重快照、#12 的工作区继承与停用回读，同时接入 #14 的 `submissions` 在途登记、`session/created` 定点重开与一次性恢复提示。修复了主线合并后 `const decision` 无法追加恢复提示的真实错误，并为纠正写入排除在途登记、为卡片/会话删除与归档卡片回收同步清理在途行。仅修改工作树文件，未操作 Git 元数据、未暂存、未提交推送。

隔离 DSH `0.3.0-rc.2`、Node `24.22.3`，普通 `workspace-write`。脚本化轮使用环回响应器与合成夹具；真实轮只使用预检通过的本地 `gmd/summarymodel`（`127.0.0.1:54841/v1`，拒绝重定向），未调用嵌入服务，未更改日常环境。

| 命令或操作 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node test/spill-acceptance.js --crash-recovery`（首次合并后） | 1 | `.acceptance-MfyQVx/snapshot-saved`。重开进程退出 1，提示 `Assignment to constant variable.`；恢复提示写入了 `const decision`，说明真实宿主暴露了单元测试未覆盖的提示分支。 |
| 修复 `let decision` 后再次运行同一命令 | 0 | `.acceptance-XSIDo2`。四组首进程均为 `SIGKILL`，重开进程均退出 0；随后复跑最终轮 `.acceptance-L6Wmnq` |
| 新增回归红轮探针 `test/.probe/red-correction` 与 `red-cleanup`：`node --test --test-name-pattern='correction writes skip' .../test/staging.test.js` | 1 / 1 | 前者在纠正写入后 `submissions` 仍为 1（`1 !== 0`）；后者手动删除卡片后残留 1 条 `unsubmitted` 在途行。两项新增回归能检出纠正误登记与清理遗漏 |
| 同一回归绿轮与 `npm test` | 0 | 78 项全部通过。新增覆盖纠正写入不产生在途行、手动删卡/删会话与归档卡片回收清理在途行、阶段卡与父卡在途登记在重开后按卡内文字定点结算、恢复提示只出现一次、不重放或扫描 |
| `node test/spill-acceptance.js --crash-recovery`（最终轮） | 0 | `.acceptance-L6Wmnq`。四组脚本实际请求数 3、5、5、5；预览字节 1,934、1,934、1,935、1,935，四组外置文件删除后均为 `ENOENT`，三组保存样本可按原 ID 读回展示文本；快照写入组无快照/在途行，保存后未替换组为重开提示，替换持久化组恢复为真实卡片，结果不明组保留未知状态 |
| `node test/spill-acceptance.js --crash-recovery --real` | 0 | `.acceptance-s0YjWs`。四组真实 GMD 请求数为 3、4、4、4，共 15 次全部 HTTP 200；四组首进程均 `SIGKILL`，重开进程均退出 0 |
| `node test/acceptance.js --safe-cancel` | 0 | `.acceptance-wxXRa9/on`。6 次请求；快照前 0 归档/0 替换，保存后 1 归档/0 替换，重试提交后 1 归档/1 替换；源工具执行 1 次，回读 7,340 B 摘要 `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8` |
| `node test/acceptance.js --safe-cancel-prune` | 0 | `.acceptance-5JvcSF/on`。5 次请求；官方裁剪优先替换 1 次，插件不覆盖官方预览，归档按 ID 可读 |
| `node test/acceptance.js --safe-cancel-stop` | 0 | `.acceptance-a981TX/on`。6 次请求；停止后原文继续出站，重试只替换 1 次，源工具执行 1 次，回读摘要一致 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-5WAnnj`。`expand` 17 次、`release` 5+10 次脚本请求；超额暂停、只读回读、扩额与释放资料后同进程恢复，通知序列 `warning-low`,`warning-high`,`reclaim`,`paused`,`resumed` 保持 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-TvseZd`。三段隔离 DSH 分别 12/12/4 次请求；默认 2 GiB、跨线通知、归档回收 255 B、运行中保护、自定义顺序与恢复默认、官方哨兵不变 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-J4GyHT/on`。31 次请求；未认证 401、运行中删除 409、释放 67 B 自有快照并保留 567 B 卡片资料，重开核对原文/卡片缺失与宿主历史保留 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-4yuekf/on`。13 次请求；`unchanged`、`changed`、`corrected` 全部保持，旧卡逐字回读并附纠正提示 |
| `node test/acceptance.js --native --workspace-lifecycle` | 0 | `.acceptance-aSJljC`。关闭对照 4 请求，工作区开启组 10 请求（停用重开 4、重新开启 2）；同一会话回读一致，展示摘要相同，重开不追溯历史输出 |
| `node test/spill-acceptance.js --ranged` | 0 | `.acceptance-H7Kh3N`。六组 Spill 共存与重开通过，官方临时文件过期后原事件引用与自有内联快照均可逐字回读，显式复核返回 `unverified` |
| `node test/acceptance.js --batch`、`node test/acceptance.js --merge-cards` | 0 | `.acceptance-GYZm36`、`.acceptance-idwZc5/on`。批次 6 次请求与合并 13 次请求回归通过，重开与逐字回读保持 |
| `node --check index.js`、`node --check test/staging.test.js`、`node --check test/spill-acceptance.js` | 0 | 入口与验收脚本语法通过 |

**范围与简化。** `submissions` 仅引用既有快照主键并随快照保存事务提交；纠正卡写入复用 `save(..., false)`，不参与上下文替换登记。恢复只读取本次在途记录列出的单事件序号并调用 `Session.readEvents`/`deriveEventMessage` 定点核对，不扫描官方历史、不重建官方文件、不调用 `append`；`sessions.flush` 确认宿主刷盘后才删除登记，未确认或取消保留证据并标记未提交/结果不明。删除卡片、删除会话与归档卡片回收同步移除非在途行，保留 #13 的迟到重试与卸载保护。本轮真实推理仅用于崩溃恢复验收，其他验收为脚本化环回；未重新运行配额暂停、清理或工作区的真实模型轮。

## Issue #19 会话内卡片检索（合并前分支记录）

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

## Issue #23 限时召回与折叠提示（合并前分支记录）

分支 `issue/23-auto-recall`，工作树已合并 `#19` 检索（`issue/19-fts-search` 的 `4cc12e1`，含 `#11`）。全部验证在普通 `workspace-write` 下使用工作树内隔离 headless DSH、独立 home/工作区和合成夹具，未改动日常 Station，未申请额外权限。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` 首红（加入召回用例后、实现前） | 1 | `index.js` 尚无 `resolveSettings` 导出，新增召回用例无法加载 |
| `npm test` 最终绿轮 | 0 | 49 项通过（既有 42 项 + 召回 7 项）。召回覆盖短确认/PTC 注入跳过、高相关门槛、同轮去重与跨轮重召回、默认双预算及极小预算跳过、静默标记、全局/工作区开关与压缩独立、并行共用预算、部分超时用关键词结果、无结果跳过、迟到结果不写入、失败冷却与恢复、外部嵌入地址不访问、abort 不注入 |
| `node test/recall-acceptance.js` | 0 | `.recall-eiKDsZ`。6 个隔离场景：核心触发 1 条线索 45 Token，短确认与无关消息新增召回均为 0；5 张卡片查询返回 3 条 88/200 Token；工作区全局关→工作区开、全局开→工作区关、压缩关且召回开均通过；全局关闭召回 0；静默模式 `silent=true` 且 `collapsed=true`；默认 300 ms 预算下部分超时在 392 ms 返回关键词线索，无结果场景 387 ms 跳过，900 ms 迟到的嵌入响应未再注入，语义冷却期间嵌入请求为 0 且关键词仍命中 |
| `node test/recall-acceptance.js --real` | 0 | `.recall-2PgEEf`。6 个脚本化场景加 2 个真实本地探测：GMD `summarymodel` 网关 HTTP 200，usage prompt 8719 / completion 77 / total 8796，出站带回 1 条线索 45 Token；`embeddinggemma-2-f16` 只向 `http://127.0.0.1:54841/v1/embeddings` 发请求，把 `recallTimeoutMs` 调到 1500 ms 时返回有效向量，`recall_health` 记录 `failures=0, cooldown_until=0`。默认 300 ms 下本机嵌入约 0.32 s 的响应会超时并降级到关键词结果，未回退在线服务 |
| `node test/acceptance.js --native` | 0 | `.acceptance-8Dn3F3`，关闭/开启/保存失败各 4 次请求 |
| `node test/acceptance.js --native --search` | 0 | `.acceptance-zlX06Q`，18 次请求，关键词/精确 ID/筛选/分页/双预算通过 |
| `node test/acceptance.js --phase` | 0 | `.acceptance-faaxYf`，三组各 6 次请求 |
| `node test/acceptance.js --auto-stage` | 0 | `.acceptance-ARmFBv`，两组各 5 次请求，重开通过 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-whXF7Z`，两组各 6 次请求 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-IKtjU7`，13 次请求含重开 |
| `node test/acceptance.js --retain-lines` | 0 | `.acceptance-ZAjDAk`，两组各 7 次请求 |
| `node test/acceptance.js --pressure-check` | 0 | `.acceptance-00f98r`，两组各 6 次请求 |
| `node test/acceptance.js --native --native-handoff` | 0 | `.acceptance-wwTigS`，请求 6/9 与重开回读通过 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-g6ekVk`，unchanged/changed/corrected 通过 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-jUXZJV`，官方裁剪、插件替换与重开回读通过 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-x9mZLe`，两组各 6 次请求 |
| `node test/acceptance.js` | 0 | `.acceptance-fdqURc`，默认 PTC 关闭/开启各 4 次请求 |

自动召回仅在 `agent/pre-step` 中处理新声明的直接用户消息（`source.kind === 'user'`），不处理工具续步、PTC 步骤、插件注入或短确认；线索仅取当前会话 `card_index` 的卡片类型、ID、标题与结论/继承事实摘要，不调用 `readEvents`、不打开官方定位符、不自动调用回读工具。提示正文由整条消息的 `tokenMeter.estimateMessage` 收敛测量，默认 3 条且不超过 200 Token；`source.recall` 携带 `collapsed`、`silent`、`count`、`usedTokens` 与线索摘要供折叠显示。`recallSilent` 只标记静默展示，模型仍收到精简线索；`autoRecall: false` 才关闭召回。

关键词查询与可选的本地嵌入查询共用同一个截止计时器和 abort 控制器；超时后已完成结果照常使用，未完成结果丢弃且迟到回调不写入状态。每个会话按来源持久化连续失败与冷却到插件 SQLite `recall_health` 表，连续 2 次失败冷却 `recallCooldownMs`（默认 30,000 ms），仅跳过故障来源。嵌入地址只接受回环主机；非回环配置直接忽略，不发请求、不回退在线服务。

集成说明：#23 的直接前置 #12（工作区继承）与 #20（本地向量混合）未合入本分支；本分支包含与 #12 兼容的 `autoRecall`/`workspaceOverrides` 开关解析，以及兼容 #20 `card_vectors`/`card_embedding_map` 表结构的查询路径（未安装 `sqlite-vec` 或尚无向量时降级为关键词）。后续合并 #12/#20 时需要协调 `resolveSettings` 与嵌入探测/索引实现。
真实嵌入探测备注：本机 `embeddinggemma-2-f16` 一次请求约 0.32 s；默认 300 ms 预算下本次探针表现为语义来源超时，但关键词线索照常注入且不迟到；将 `recallTimeoutMs` 调至 1500 ms 后本地嵌入成功并清除该来源失败计数。未安装 `sqlite-vec`，本轮没有执行真实向量相似度召回（属于 #20）；也未修改日常 Station 或 profile。
## 整合 origin/main 后的检索复核（当前工作树）

工作树 `DSH-Context-Staging/19-fts-search`，分支 `issue/19-fts-search`。仅在工作树内解析 `README.md`、`index.js`、`test/acceptance.js`、`test/staging.test.js`、`test/EVIDENCE.md` 的合并冲突并补回归；未执行 `git add/commit/push` 或修改 Git 元数据。已自动合并的 `package.json`（保留 `engines.dsh: 0.3.0-rc.1 || 0.3.0-rc.2`）、`cordis.patch.yml`、`client.js`、`test/fixture.js`、清理/额度/Spill 辅助文件与 `origin/main` 一致。隔离 headless profile、夹具和临时 home 均在 `test/` 忽略目录内；未改动日常 Station profile。

检索实现沿用插件自有 SQLite 的 `card_index` 与 FTS5 `card_fts`，只按 `session_id` 查询和修复当前会话插件卡片。新增的增量计量在 `storage_usage.index_bytes` 记录卡片索引行与分词文本的 UTF-8 内容字节；触发器和一次性旧库回填随卡片写入、重试、删除、证据释放、会话清理和额度回收同步；展示原文的纯引用（`snapshotHash`）不复制原文、不计原文。冻结的旧卡没有可信创建时间时 `created_at` 为 NULL，结果省略 `createdAt`，时间筛选跳过；旧的 `#19` 预合并 `card_index` schema 会从 `snapshots` 重建而不继承伪造时间。检索查询与 `card_index` JOIN `snapshots`，清理后不会召回已删除正文；删除卡片会移除索引行、修正其他索引行的 `refs`/`corrects` 并清理纠正关系。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 90 项通过（83 项双方原有回归 + 5 项原 #19 检索用例 + 5 项本次整合新增/迁移用例？实际合计 90）。包含中文/ID/筛选/去重路径/双预算分页/索引损坏回退、纠正与删除后同步、归档卡片回收移除索引、证据释放保留索引与卡片、`indexBytes` 增量计量与纯引用、旧卡未知时间、历史预合并索引迁移、中断重试单条索引与 `createdAt` 保持、额度暂停时检索与回读。 |
| 红轮：`node --test --test-name-pattern='search index synchronizes|automatic reclaim removes archived card index|legacy cards without|search metering counts|existing storage usage migrates' test/.probe/reconcile-red/test/staging.test.js` | 1 | 5 项新增整合用例全部失败（0 pass / 5 fail）。预修复探针移除了删除与回收路径的索引清理、让旧卡回填使用 `Date.now()`、并在占用报表忽略 `index_bytes`。 |
| 绿轮：同一 `--test-name-pattern` 对当前 `test/staging.test.js` | 0 | 5 项全部通过（5 pass / 0 fail）。 |
| `node test/acceptance.js --native --search` | 0 | `.acceptance-USBm5Y/on`。18 次脚本化隔离宿主请求，安装/宿主退出 0；中文关键词、精确 ID、纠正筛选、跨层去重、父到子归属路径、第二页 `total=2 returned=1`、温度回执 `396/1000` Token、检索后按 ID 回读子卡与原始展示通过。 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-jOPXua/on`。13 次请求，安装/宿主退出 0；`unchanged`/`changed`/`corrected`、历史逐字回读与纠正提示通过。 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-DjegwO/on`。31 次请求，安装/重开/宿主退出 0；未认证 401、运行中 409、释放 67 B 展示快照并保留 567 B 卡片资料、重开提示缺失原文/缺失卡片且宿主历史保留。 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-8sPKWv`。`expand` 17 次、`release` 5+10 次脚本请求，所有宿主退出 0；超额暂停后保留卡片、官方 Spill 预览可读、扩容同进程恢复写卡；释放轮归档资料释放 514 B（含索引字节）后同进程恢复。 |
| `node test/spill-acceptance.js --crash-recovery` | 0 | `.acceptance-FTQ2El/snapshot-write` 等四组。每组注入 SIGKILL 隔离 stdout 进程后，同会话 reopened 退出 0；`snapshot-write` 恢复 `recovered=false`，`snapshot-saved`、`replacement-durable`、`outcome-unknown` 均 `recovered=true` 且过期预览可回读。 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-DZJPBY`。三段隔离 DSH 12/12/4 次请求均退出 0；默认 2 GiB 策略、80%/90% 通知去重、运行中会话保护、归档回收（释放 499 B，含索引字节）、自定义顺序持久化与恢复默认、官方哨兵文件不变均通过。 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-tqBiYY/on`。13 次请求，安装/重开退出 0；两条 7,340 B 同源展示各自回读，第二次文件页增量 0 B，两次跨会话回读拒绝。 |
| `node test/acceptance.js --native` | 0 | `.acceptance-egIf6I/off`、`/on`、`/save-failure` 各 4 次请求，三组安装/宿主退出 0。 |
| 语法检查：`node --check index.js`、`client.js`、`test/staging.test.js`、`test/acceptance.js`、`test/fixture.js`、`test/cleanup-acceptance.js`、`test/quota-acceptance.js`、`test/quota-pause-acceptance.js`、`test/spill-acceptance.js` | 0 | 全部语法通过。 |

以上脚本验收与红绿测试均在最终源码（含外部删表后重建索引触发器、重置并重新累计索引字节的收尾）上复跑；`index failure` 用例同时核对外部删去 `card_index` 后重建的 `indexBytes` 与占用总额和删前一致。

本地模型路由只读探测：`GET http://127.0.0.1:54841/v1/models` 返回 HTTP 200，列出 `swift-qwen4-35b-a3b-gsq-rco-iq3-s,summarymodel,embeddinggemma-2-f16`。尝试 `node test/acceptance.js --native --real` 时，隔离安装完成但在代理调用 120 秒等待预算内未返回，无请求/退出产物，进程已随调用终止；本轮不声称真实推理验收通过，未回退任何在线服务，未调用嵌入服务。以上隔离 DSH 外部行为证据均来自本地脚本化环回响应器；基础 `#19` 分支的早期运行记录另见上节。

## 按需索引读取与预算边界复核（续）

对象：`index.js`、`README.md`、`test/staging.test.js`。仍只编辑本工作树，未改 Git 元数据，未重试本地真实推理或调用在线/嵌入服务。

- `syncSearchIndex` 改为集合查询：分别只取孤立索引行、缺失索引行和 FTS 缺失/不一致行；健康重开不拉取全部 `snapshots.content`、不逐卡查询/重写 FTS。缺失或损坏时只读取需要回填/修复的行。
- 检索命中后不再读取整会话 `card_index.*`。命中行直接构造元数据，父路径用 `json_each(card_index.refs)` 按需查父卡，子卡列表只校验已有 ID，纠正关系只查命中卡及沿路径需要的纠正卡；去重家族由命中的向上闭包合并，不再构造全表邻接图。
- 预算循环在首条结果无法装入时抛出明确错误 `Search token budget … is too small to return the first result`，不返回 `hasMore: true` 且 `nextOffset` 不变的游标，不跳过首条；部分结果能装入时仍返回前进的 `nextOffset`。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 93 项全部通过（原 90 项回归 + 3 项新增定向用例）。 |
| 红轮：`node --test --test-name-pattern='healthy reopen exact ID\|index repair fetches only missing\|token budget too small for the first' test/.probe/lazy-red/test/staging.test.js` | 1 | 0 pass / 3 fail。探针沿用修改前旧实现：精确 ID 在 14 卡会话一次读出 14 行；修复一个缺失索引却读取 8 份快照正文；首条预算不足时返回 `{"budget":251,"returned":0,"hasMore":true,"nextOffset":0,"truncatedByTokens":true}`。 |
| 绿轮：同一 `--test-name-pattern` 对当前 `test/staging.test.js` | 0 | 3 pass / 0 fail：14 卡会话精确 ID 与关键词仅读取命中/必要父子纠正关系；补一个缺失索引只读取 1 份快照正文且 FTS 不再逐行检查；首条装不下时两次调用均明确报错，提高预算后逐项返回全部 3 条，无跳过。 |
| `node test/acceptance.js --native --search` | 0 | `.acceptance-6FVDhe/on`。18 次脚本化隔离请求，安装/宿主退出 0；中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页 `[2,1]` 与 Token `[396,1000]` 通过。 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-I7ioip/on`。13 次请求，`unchanged`/`changed`/`corrected` 与历史回读通过。 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-IkPKsr/on`。31 次请求，401/409、释放 67 B 快照并保留 567 B 卡片资料、重开缺失提示通过。 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-naVXws`。三段隔离宿主 12/12/4 请求；归档自动回收 `freedBytes=499`（含索引字节）、恢复默认与哨兵不变通过。 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-SjSqTV`。`expand` 17 次、`release` 5+10 次请求；暂停期间读回与官方 Spill 预览保留，扩容与释放（`releasedBytes=514`，含索引）后同进程恢复。 |
| `node --check index.js` | 0 | 语法通过。 |

以上隔离 DSH 证据均为本地脚本化环回响应器；未重试失败的本地 `--real` 轮。

## 整合 origin/main 后的混合检索复核（#20 工作树）

工作树 `DSH-Context-Staging/20-hybrid-search`，分支 `issue/20-hybrid-search`。仅在现有 PR #47 工作树解析 `.gitignore`、`README.md`、`index.js`、`package.json`、`test/EVIDENCE.md`、`test/acceptance.js`、`test/staging.test.js` 冲突并补回归；未执行 `git add/commit/push` 或修改 Git 元数据。已自动合并的 `client.js`、`cordis.patch.yml`、`test/fixture.js`、清理/额度/Spill 辅助文件保持主线内容；保留双方测试与 `engines.dsh: 0.3.0-rc.1 || 0.3.0-rc.2`。所有运行都在工作树内隔离 headless profile、独立 home/工作区和合成夹具中完成，未改动日常 Station。

实现沿用主线按需检索、旧卡未知时间、首项预算防卡页与 #15–18 增量存储计量/回收，将 #20 本地向量接入：

- 仅新增卡片通过 `save` 的 `indexRecord(..., { embed: true })` 请求本地回环嵌入；旧卡重建/回填不嵌入，只发送 `task + conclusion + carry` 精简文本，不发送原始输出、保留片段、历史快照或外置引用，不解析外置文件。查询向量只发送当前查询文本。
- 仍只接受回环 HTTP(S) 基址，拒绝重定向/凭据/非本地地址；缺少配置为 `disabled`，扩展加载失败、服务离线、超时或返回错误为 `unavailable` 并保留纯全文（索引损坏时降级扫描），不自动启动模型、不读取外部记忆库、不回退在线。
- `sqlite-vec` 实际加载并创建 `card_vectors`；`card_embedding_map` 记录卡片 rowid、会话、模型、维度和精简文本摘要。`storage_usage.vector_bytes` 由 `card_embedding_map` 触发器增量维护，旧库迁移回填；占用报表/总额、额度回收和删除路径都计入 `vectorBytes`。
- 删除卡片/会话、归档卡片回收、索引孤立行修复与重建同步删除 `card_embedding_map` 和 `card_vectors` 对应行，并取消该卡片/会话的待处理嵌入等待。延迟返回的嵌入在写入前（事务外与 `BEGIN IMMEDIATE` 内）核对 `card_index` 行仍存在且精简文本摘要一致，因此不会复活已删除/归档清理的卡片或给重建后不同文本的卡片写旧向量。
- 仅新建路径排队嵌入；中断/取消后的重试命中既有卡片提前返回，不重复调用嵌入也不重复增加 `vector_bytes`。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 104 项全部通过（合并后双方原有 100 项 + 新增 4 项向量整合回归）。含 sqlite-vec v0.1.9 实际加载与原始连接 `vec_version()`/`card_vectors` 校验、同义改写仅语义命中、RRF 融合、会话隔离、缺配置/扩展失败/离线/HTTP 503/超时回退 `fts`、慢嵌入不阻塞暂存、仅新增精简文本嵌入且旧卡不补齐、阶段卡事务嵌入、`vectorBytes` 增量计量与总额、删卡清理、归档仅释放证据保留向量、归档卡片回收释放向量、延迟返回不复活已删卡片、取消重试单次嵌入、旧卡未知时间、首项超预算、额度暂停可读、索引按需读取回归。 |
| 红轮探针：`node --test --test-name-pattern='vector bytes are metered\|archived evidence release keeps vectors\|delayed embedding response\|canceled retry of a saved card' test/.probe/merge-red/test/staging.test.js` | 1 | 在忽略目录探针副本中分别屏蔽向量占用读取、删除向量行清理与延迟写入卡片存在/摘要校验后，新增 4 项整合用例为 3 fail / 1 pass（计量、删除/归档回收、延迟返回三组失败；重试去重用例保持通过并作为回归守卫）。 |
| 同一定向用例在当前源码 | 0 | 4 pass / 0 fail；`npm test` 中同四项通过。 |
| `node test/acceptance.js --native --hybrid` | 0 | 最终源码复跑 `.acceptance-BSwhAs`（早先同参数运行 `.acceptance-lVpHBc` 结果一致）。四组各 8 次脚本化宿主请求，安装/宿主退出均 0。本地 GMD 模型清单与 `embeddinggemma-2-f16` 路由探针返回 768 个有限值；本地记录代理仅转发到该回环路由。`on` 组关键词与同义改写均为 `hybrid`、`vector.status=used`、`backend=sqlite-vec`、`model=embeddinggemma-2-f16`、`dimensions=768`，同义改写首位命中温度卡；嵌入输入恰好 5 条（两张新增卡片精简文本 + 三个查询），原始夹具输出/隐藏标记未出现在嵌入请求。`hybrid-offline` 返回 `fts`/`unavailable`（`embedding service unavailable`）、`hybrid-missing-config` 返回 `fts`/`disabled`（`embedding service is not configured`）、`hybrid-extension-failure` 返回 `fts`/`unavailable`（`sqlite-vec extension unavailable`），三组均保留关键词命中且同义无全文命中时返回 0 条；缺少配置与扩展失败组未向代理发请求。 |
| `node test/acceptance.js --native --search` | 0 | 最终源码复跑 `.acceptance-EvVfzK`（早先同参数运行 `.acceptance-jsNXrG` 结果一致）。18 次脚本化宿主请求，安装/宿主退出 0；中文关键词、精确 ID、纠正筛选、跨层去重、父到子路径、分页 `[2,1]` 通过，温度回执 `415/1000` Token（新增 `vector` 标注在未配置嵌入时为 `disabled`，检索行为不变）。 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-c2nS5f`。31 次请求，401/409、释放 67 B 快照并保留 567 B 卡片资料、重开缺失提示且宿主历史保留通过。 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-8Vtv8Q`。三段隔离宿主 12/12/4 次请求均退出 0；默认 2 GiB、水位通知去重、运行中保护、归档自动回收 `freedBytes=499`、自定义顺序持久化与恢复默认、官方哨兵不变通过。 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-YsWSsO`。`expand` 17 次、`release` 5+10 次脚本请求均退出 0；超额暂停、只读回读、扩额与释放（`releasedBytes=514` 含索引字节）后同进程恢复，通知序列保持。 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-lMBECZ`。13 次请求，`unchanged`/`changed`/`corrected`、历史逐字回读与纠正提示通过。 |
| `node test/acceptance.js --native` | 0 | `.acceptance-5q3iKe`。关闭/开启/保存失败三组各 4 次请求，安装与宿主均退出 0。 |
| 语法检查：`node --check index.js`、`node --check test/staging.test.js`、`node --check test/acceptance.js` | 0 | 全部语法通过。 |

本轮真实推理请求仍只用脚本化本地环回响应器，嵌入只调用本机 `127.0.0.1:54841/v1` 的 `embeddinggemma-2-f16`（经本地记录代理）；未运行 `--real` 真实推理，未调用其他嵌入服务或在线回退，未改动日常环境。以上失败项与通过项均来自实际运行输出；验收结束后无残留测试服务进程。

## 两处整合缺口修正（#20 续）

仍只编辑工作树文件，未操作 Git 元数据。针对复核指出的两处缺口：

- 语义查询：`semanticLookup` 不再对全库 `card_embedding_map` 计数作为 k，也不在 SQL 结果上再逐条 `hitQuery.get` 取卡。新的单条连接查询在 `card_vectors` 的 `embedding MATCH ? AND k = ?` 上直接加 `rowid IN (SELECT card_rowid FROM card_embedding_map WHERE session_id = ? AND model = ?)` 预筛本会话模型，并在同一查询中 JOIN `card_embedding_map`、`card_index`、`snapshots` 返回完整命中行（含 `semantic_distance`），同时在 `card_embedding_map(session_id, model)` 建索引。k 固定用 sqlite-vec 上限 4096 而不是全库数量；命中恰好 4096 且本会话模型映射超过 4096 时，按本会话 rowid 分段（范围条件下推到 rowid IN 子查询内）逐段 KNN 后合并按距离与 ID 排序，避免超过 sqlite-vec k 上限或截断深层页/筛选结果。RRF 融合、分页、标签/来源/任务/类型等筛选仍在完整候选排序上进行，不静默丢弃候选。
- 向量写入水位检查：`storeCardEmbedding` 仅在事务内复核卡片仍存在且摘要一致并 `COMMIT` 成功后返回 `true`；`queueEmbedding` 仅在该有效写入返回后调用 `runStorageCheck()`。因此卡片被删除/归档或插件卸载后的迟到响应返回 `false` 不触发检查也不复活，单靠向量字节跨过提醒/回收/软上限时会在本次提交后立即预警、回收或暂停。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 红轮探针（忽略目录 `.probe/gap-red`，移除 KNN 的 rowid IN 预筛并去掉有效向量写入后的 `runStorageCheck`）：`node --test --test-name-pattern='prefilters session vectors\\|preserves semantic ranking\\|vector-only write crossing' test/.probe/gap-red/test/staging.test.js` | 1 | 4 项中 3 fail / 1 pass：其它会话 4096 个更近向量淹没当前会话卡片（查询无预筛且被全库候选遮挡）失败；警告/暂停与归档回收两组只写向量无检查失败；分页/筛选守卫通过。 |
| 绿轮：同一定向 `--test-name-pattern` 对当前 `test/staging.test.js` | 0 | 4 pass / 0 fail：预筛 + 单条连接查询 SQL 探针（`card_vectors` KNN 查询恰好 1 条、含 rowid IN 本会话模型、无 `card_embedding_map` COUNT(*)、无逐卡 point lookup），4096 其它会话近邻 + 当前会话卡片仍 `hybrid` 且 `vector.matches=1`；7 张卡片同义排序跨 3 页无重复无缺失，任务/类型筛选与筛选后翻页结果正确；纯向量写入跨阈值产生 `warning-low`/`warning-high`/`reclaim`/`paused` 且后续写卡被拒；纯向量写入跨回收水位仅凭该写入使归档卡被 `archived-cards` 回收并释放其向量。 |
| SQL 探针：本会话 4100 条向量超过 sqlite-vec k 上限 | 0 | 4097+4 分段 KNN 后合并得到 4100 条唯一卡片，按距离升序首条 `c0001`、末条 `c4100`（约 10 ms）；同时验证直接外层 `rowid BETWEEN` 与 rowid IN 并用在 sqlite-vec 0.1.9 会返回空，改用子查询内范围条件后结果完整。 |
| `npm test` | 0 | 108 项全部通过（原 104 项 + 新增 4 项定向回归），0 失败。 |
| `node test/acceptance.js --native --hybrid` | 0 | `.acceptance-RpMfhX`。四组各 8 次脚本化宿主请求，安装/宿主退出 0；`on` 组关键词与同义改写均 `hybrid`、`vector.status=used`、`backend=sqlite-vec`、`model=embeddinggemma-2-f16`、`dimensions=768`，同义首位命中温度卡，嵌入输入恰好 5 条且原始夹具输出未进入嵌入请求；离线/缺配置/扩展失败三组分别返回 `fts` + `unavailable`/`disabled`/`unavailable` 并保留关键词命中，缺少配置/扩展失败组未发嵌入请求。 |
| `node test/acceptance.js --native --search` | 0 | `.acceptance-wxelSG`。18 次请求，中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页 `[2,1]`、温度回执 `415/1000` Token 通过。 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-iyiZ48`。31 次请求，401/409、释放 67 B 快照保留 567 B 卡片资料、重开缺失提示与宿主历史保留通过。 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-R2CY4i`。12/12/4 次请求均退出 0；默认策略、水位通知、运行中保护、归档回收 `freedBytes=499`、自定义顺序与恢复默认通过。 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-fUnPeH`。`expand` 17 次、`release` 5+10 次请求，释放 `releasedBytes=514`；超额暂停、读回、扩额/释放后同进程恢复通过。 |
| 语法检查：`node --check index.js`、`node --check test/staging.test.js`、`node --check test/acceptance.js` | 0 | 语法通过。 |

以上隔离 DSH 证据仍只用本地脚本化环回推理与本地 GMD `embeddinggemma-2-f16` 记录代理，未在线回退、未改日常环境；临时红轮探针与 SQL 探针脚本已清理。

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

## Issue #21 整合 origin/main 后的按需补齐复核（当前工作树）

工作树 `DSH-Context-Staging/21-backfill-vectors`，分支 `issue/21-backfill-vectors`。仅在现有工作树解析 `README.md`、`index.js`、`test/acceptance.js`、`test/staging.test.js`、`test/EVIDENCE.md` 合并冲突并补回归；未执行 `git add/commit/push` 或修改 Git 元数据，未改动日常环境。已整合最新主线（含 #20 按会话与模型预筛、4096 以上分段 KNN、`storage_usage` 增量计量与回收、有效向量落库后的水位检查）与 #21 的限量并发补齐、自然触发和 `context_staging_backfill` 手动入口。

实现复核：补齐队列按 `sessionId + cardId` 去重，手动补齐与自然触发的卡片/语义查询共享已有 Promise，不重复发请求；`pumpCardEmbeddings` 受 `backfillConcurrency` 限制并在 `storeCardEmbedding` 返回成功后调用 `runStorageCheck()`；`deleteSearchRows`、孤立索引清理与 `cancelPendingEmbeddings` 移除排队任务并标记在途任务取消，回收归档卡片、删卡/删会话和插件卸载后迟到响应不写向量也不做存储检查；`triggerBackfill` 仅查询当前会话 `card_index` 与 `card_embedding_map` 的缺失项，不读原始会话或快照正文，也没有定时器/空闲轮询。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 红轮探针（忽略目录 `.probe/reconcile-red` 副本：复用已有嵌入任务改为不匹配、删去搜索触发补齐、删去 `deleteSearchRows` 的取消调用、把卸载清理削弱为仅 `active = false`；探针已清理）：`node --test --test-name-pattern='manual and natural backfill\|deleting a card removes its queued\|reclaiming archived cards cancels\|disposing the plugin drops\|index rebuild after card_index' test/.probe/reconcile-red/test/staging.test.js` | 1 | 5 fail / 0 pass：手动与自然共存返回 `partial` 且重复嵌入；删除/回收/卸载三项均观测到排队任务被继续发送（请求数 2 而非 1）；索引重建后限量补齐等待超时。 |
| 绿轮：同一定向 `--test-name-pattern` 对当前 `test/staging.test.js` | 0 | 5 pass / 0 fail：手动与自然共享每卡一次嵌入（`requested=2, embedded=2, failed=0, remaining=0`，请求输入 2 条唯一）；删卡与归档回收取消排队任务且迟到响应不复活向量；卸载丢弃排队任务且迟到响应不写入（`totalBytes` 不变、映射 0）；删去 `card_index` 后重建索引，每次语义查询限量补齐 1 张旧卡，最终去重为 2 条卡片嵌入并恢复 `hybrid`，再次手动补齐 `requested=0`。 |
| `npm test` | 0 | 116 项全部通过、0 失败、0 跳过。覆盖双方原有回归（检索/索引修复/预算、混合检索预筛与 4096+ 分段、向量增量计量、仅释放证据保留向量、归档回收、延迟返回不复活、取消重试不重复嵌入、纯向量写入跨阈值触发预警/回收/暂停、额度暂停与清理）及 #21 补齐/本轮 5 项新增复核用例。 |
| `node test/acceptance.js --native --backfill` | 0 | `.acceptance-bD9Lw0/on`。隔离 DSH 安装与宿主退出 0，18 次脚本化请求。离线 6 张卡压缩耗时 `[53,30,32,27,25,23]` ms、全文查询 20 ms；恢复后检查点 `[2,4,6,6]`、`maxActiveCards=1`、在线卡片嵌入 6 张（每张精简文本恰好一次）、在线查询嵌入 3 次、离线 503 尝试 18 次；手动补齐 `status=completed, requested=2, embedded=2, failed=0, remaining=0`；首次语义与最终语义均 `hybrid`，空闲 1000 ms 新增请求 0，原始夹具输出未进入嵌入输入。 |
| `node test/acceptance.js --native --hybrid` | 0 | `.acceptance-05xtDX`。四组各 8 次脚本化请求、安装/宿主退出 0；在线组 `keywordMode=hybrid, synonymMode=hybrid, synonymTop=true`，嵌入输入 5 条且原始输出未嵌入；离线/缺配置/扩展失败分别返回 `fts` + `unavailable`/`disabled`/`unavailable`。 |
| `node test/acceptance.js --native --search` | 0 | `.acceptance-YsN2RN/on`。18 次脚本化请求、退出 0；中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页 `[2,1]`、温度回执 `415/1000` Token 通过。 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-tx4LKQ/on`。31 次请求、重开退出 0；未认证 401、运行中 409，释放 67 B 快照并保留 567 B 卡片资料，重开提示缺失原文/卡片且宿主历史保留。 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-gtAyR2`。三段隔离宿主 12/12/4 次请求退出 0；默认 2 GiB 策略、水位通知、运行中保护、归档自动回收 `freedBytes=499`、自定义顺序持久化与恢复默认、官方哨兵不变。 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-NAyvxU`。`expand` 17 次、`release` 5+10 次请求退出 0；暂停期间读回与官方 Spill 预览保留，扩容与释放（`releasedBytes=514`）后同进程恢复。 |
| `node test/spill-acceptance.js --crash-recovery` | 0 | `.acceptance-Hfa6Q9`。四组注入 SIGKILL 后重开退出 0；`snapshot-write` 恢复 `recovered=false`，`snapshot-saved`、`replacement-durable`、`outcome-unknown` 均 `recovered=true`。 |
| 语法与差异检查：`node --check index.js`、`test/staging.test.js`、`test/acceptance.js`、`test/fixture.js`、`test/cleanup-acceptance.js`、`test/quota-acceptance.js`、`test/quota-pause-acceptance.js`、`test/spill-acceptance.js`；`git diff --check` | 0 | 全部语法通过，无空白/冲突标记问题。 |

本地 `GET http://127.0.0.1:54841/v1/models` 返回 `swift-qwen4-35b-a3b-gsq-rco-iq3-s`、`summarymodel` 与 `embeddinggemma-2-f16`；本轮真实推理未运行（推理仅用本地脚本化环回响应器），嵌入仅经本地记录代理调用已确认的本地 `embeddinggemma-2-f16`（768 维），未回退在线服务，未改动日常环境。隔离验收产生的临时目录均在 `test/` 忽略项内；未声称真实 `--real` 推理验收通过。

## Issue #22 整合 origin/main（当前工作树）

工作树 `DSH-Context-Staging/22-rebuild-vectors`，分支 `issue/22-rebuild-vectors`。仅在现有 PR 工作树解析 `README.md`、`index.js`、`test/EVIDENCE.md`、`test/staging.test.js` 合并冲突并补回归；未执行 `git add/commit/push` 或修改 Git 元数据，未改动日常环境。已整合 `origin/main`（`366be3a`，含 #20 按会话与模型预筛及 4096 以上分段 KNN、#21 限量并发补齐与手动入口、#15 存储用量、#16 手动清理、#17 额度回收、#18 额度暂停及相关组件/网关接线），同时保留 #22 的模型与维度空间隔离及安全重建。

实现复核：
- 将 #22 的 `readVectorMeta`/`setVectorMeta`、`resetVectorSpace`、`syncEmbeddingSpace`、`ensureVectorTable` 逻辑移植到主线重构后的 `db`/`ensureSearchSchema`/向量队列与 `semanticLookup`，保留主线的单条连接查询、`rowid IN` 预筛、>4096 分段合并及 RRF 融合；保留 #21 的 `backfillBatchSize`/`backfillConcurrency`、手动与自然共享队列及有效写入后水位检查。
- 空间清理只删除插件自有的 `card_vectors`、`card_embedding_map` 与 `vector_meta` 空间键，不触碰 `card_index`、FTS、快照；主线 `card_embedding_map` 增量触发器会随清理释放 `vector_bytes`，重建写入继续增量计量并触发额度水位检查。
- 主线 `card_index.tokens NOT NULL` 约束下，将 #22 既有用例的会话二合成种子行补齐 `tokens`，不改变验证语义（旧向量随空间清除、其他会话不自动补齐、卡片索引与快照哈希不变）。
- 新增内存中空间版本守卫：空间清理后递增版本，旧空间或旧维度在途任务迟到返回且维度与当前空间不一致时直接丢弃，不写回新空间、不重置维度元数据；同空间已写入且摘要一致的卡片由 `scheduleCardEmbedding` 直接复用，避免重复计算。
- 新增两项整合回归：`a late old-dimension embedding task cannot clobber the rebuilt vector space` 覆盖同模型维度变化时旧维度迟到任务丢弃与后续重建；`model switch with queued old tasks keeps the new space clean, meters rebuilt vectors and isolates sessions` 覆盖同维不同模型切换、旧任务在途/排队交叉、迟到响应不写回、向量增量计量与总额、重建后检索、会话隔离及清理释放向量。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 红轮探针（`test/.probe/rebuild-red` 副本：移除迟到任务空间版本守卫及 `syncEmbeddingSpace` 的空间清理调用；探针已清理）：`node --test --test-name-pattern='late old-dimension embedding task\|model switch with queued old tasks' test/.probe/rebuild-red/test/staging.test.js` | 1 | 2 fail / 0 pass：迟到旧维度任务把已重建的 4 维空间改回 3 维（`dims=3` 计数期望 0 实际 1）；模型切换后旧映射未清理，回填返回 `unavailable`（`card changed or removed`）而非 `completed`。 |
| `npm test`（最终绿轮） | 0 | 123 项通过、0 失败、0 跳过。含双方原有 116 项、#22 原有 5 项及新增 2 项整合回归（迟到旧维度任务、模型切换叠加旧任务在途/排队、`vectorBytes` 增量计量与清理、会话隔离）。 |
| `node --check index.js && node --check test/staging.test.js && node --check test/rebuild-acceptance.js && node --check test/acceptance.js` | 0 | 语法检查通过，冲突标记检查为 0。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/rebuild-acceptance.js` | 0 | 工件 `.acceptance-NXCNcl`。隔离 DSH 与本地脚本化环回推理（未调用真实推理）及本地 GMD `embeddinggemma-2-f16` 代理；旧空间两会话共 5 条向量（主会话 4、第二会话 1），768 维。同配置重启与兼容地址变化均 `hybrid`、`vectorModel=embeddinggemma-2-f16`、仅查询 `温度` 嵌入、向量/卡片索引/快照未变。切换到同维模型别名 `embeddinggemma-2-f16-rotated-test` 后两次重建期间均为 `fts`/`unavailable` 且返回主会话全部 4 张卡，卡片与证据回读可用；手动 `context_staging_backfill` 返回 `completed, failed=0, remaining=0`，最终 `hybrid`/`sqlite-vec`/新模型/768 维；旧模型映射 0、孤立向量 0、主会话新向量 4、第二会话 0；卡片索引与快照哈希不变；当前会话卡片各嵌入一次（4 次、无重复），查询嵌入 3 次，卡片并发上限 1，其他会话与原始输出未进入嵌入请求；宿主会话历史仅追加，宿主配置与工作区未变。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --hybrid` | 0 | 工件 `.acceptance-fgOBvP`。四组各 8 次请求均退出 0；在线组 `hybrid`、同义改写首位命中、5 个嵌入输入且原始输出未嵌入；离线/缺配置/扩展失败分别回退 `fts` 并报告 `unavailable`/`disabled`/`unavailable`。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --backfill` | 0 | 工件 `.acceptance-iWmWrK/on`。18 次请求；检查点 `[2,4,6,6]`、`maxActiveCards=1`、在线卡片嵌入 6 次、查询嵌入 3 次、离线尝试 18 次；离线卡片压缩 `[45,29,24,23,30,24]` ms、全文查询 22 ms；手动补齐 `completed, requested=2, embedded=2, remaining=0`，最终 `hybrid`，空闲新增请求 0，原始输出未嵌入。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --search` | 0 | 工件 `.acceptance-3B5iU7/on`。18 次请求；中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页 `[2,1]` 与预算 `[415,1000]` 通过。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --manual-cleanup` | 0 | 工件 `.acceptance-9rvbQQ/on`。31 次请求；未认证 401、运行中删除 409、释放 67 B 快照并保留 567 B 卡片资料、重开缺失提示与宿主历史保留通过。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/quota-acceptance.js` | 0 | 工件 `.quota-acceptance-Z6czGz`。三段宿主 12/12/4 次请求均退出 0；默认 2 GiB、水位通知、运行中保护、归档卡片回收 `freedBytes=499`、自定义顺序持久化与恢复默认、官方哨兵未变。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/quota-pause-acceptance.js` | 0 | 工件 `.quota-pause-acceptance-6D8MbK`。`expand` 17 次、`release` 5+10 次请求；超额暂停、暂停期读回、扩容与释放（`releasedBytes=514`）后同进程恢复，通知序列完整。 |

本地 `GET http://127.0.0.1:54841/v1/models` 可用并列出 `summarymodel` 与 `embeddinggemma-2-f16`；本轮推理由脚本化环回响应器应答（仅使用模型名 `summarymodel`，未发起真实推理），嵌入仅经本地记录代理调用本地 `embeddinggemma-2-f16`（探针 768 维有限值），未在线回退、未修改日常环境。Probe 目录与日志已清理，隔离工件目录为忽略项。

## Issue #22 整合复核补充（门控查询与元数据快路径）

仍只编辑同一工作树，未执行 `git add/commit/push` 或修改 Git 元数据，未改动日常环境。

- 语义查询竞态：`semanticLookup` 在发出查询嵌入请求前记录空间版本与当前 `vector_meta` 模型/维度；响应后先核对空间版本、库内模型与元数据维度。若期间空间已被新卡或重建更新，则旧查询只返回 `unavailable` 降级全文，不调用 `resetVectorSpace`、不排入重建、不改变当前映射与计量。
- 元数据快路径：`syncEmbeddingSpace` 在 `vector_meta.model` 已等于当前 `embeddingModel` 时直接沿用现有空间元数据，不再每次 schedule 对 `card_embedding_map` 做两条 `SELECT DISTINCT`；缺少模型元数据的旧库或新库首次核对一次映射后采用或重置，保留原兼容与不兼容处理。
- 新增门控查询回归：`a query started in the previous space cannot reset the new vector space when it returns late`（3 维旧查询挂起，新卡建立 4 维空间后旧查询返回，核对 4 维映射、向量数、元数据与存储计量不变、无新增嵌入请求、旧查询降级 `fts`）；`healthy embedding space sync uses metadata without scanning the vector map`（追踪 SQL，健康阶段无 `SELECT DISTINCT model/dims FROM card_embedding_map`）；`legacy dims-only vector metadata is adopted once when compatible and reset when incompatible`（兼容旧库不重建，不兼容旧库清理并重建）。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 红轮探针（`test/.probe/query-scan-red` 副本：移除查询前空间记录与响应后版本/元数据核对，并恢复 `syncEmbeddingSpace` 的每次 `SELECT DISTINCT` 扫描；探针与日志已清理）：`node --test --test-name-pattern='query started in the previous space\|healthy embedding space sync\|legacy dims-only vector metadata' test/.probe/query-scan-red/test/staging.test.js` | 1 | 2 fail / 1 pass：迟到的 3 维旧查询返回 `embedding dimensions changed; rebuilding card vectors`（触发重建而非降级全文）；健康库阶段追踪到 8 条 `SELECT DISTINCT model/dims FROM card_embedding_map`（期望 0）；旧库兼容用例保持通过。 |
| `npm test`（补充修复后绿轮） | 0 | 126 项通过、0 失败、0 跳过（原 123 项 + 新增 3 项门控查询/元数据快路径/旧库兼容回归）。 |
| `node --check index.js && node --check test/staging.test.js` | 0 | 语法检查通过。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/rebuild-acceptance.js` | 0 | 复测工件 `.acceptance-h2vagL`。隔离 DSH 与本地脚本化环回推理/本地 GMD `embeddinggemma-2-f16` 代理：旧空间两会话 5 条 768 维向量；重启与兼容地址变化 `hybrid` 且仅查询嵌入、向量/索引/快照不变；切换到同维模型别名 `embeddinggemma-2-f16-rotated-test` 期间两次 `fts`/`unavailable` 均返回 4 张卡、证据/卡片可读；最终 `backfill completed, failed=0, remaining=0`，`hybrid`/`sqlite-vec`/新模型/768 维，旧模型与孤立向量 0、主会话 4、第二会话 0，索引/快照哈希不变，4 张卡各嵌入一次、查询嵌入 3 次、并发上限 1，其他会话与原始输出未嵌入，宿主配置/历史/工作区未变。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --hybrid` | 0 | 复测工件 `.acceptance-HSYom9`。四组各 8 次请求退出 0；在线组 `hybrid`、同义首位命中、5 个嵌入输入且原始输出未嵌入；离线/缺配置/扩展失败分别回退 `fts` + `unavailable`/`disabled`/`unavailable`。 |
| `DSH_INSTALL_DIR=... DSH_NODE_EXECUTABLE=... node test/acceptance.js --native --backfill` | 0 | 复测工件 `.acceptance-ivDQ25/on`。18 次请求；检查点 `[2,4,6,6]`、`maxActiveCards=1`、在线卡片嵌入 6 次、查询嵌入 3 次、离线尝试 18 次；离线卡片压缩 `[44,23,25,23,24,21]` ms、全文查询 23 ms；手动补齐 `completed, requested=2, embedded=2, remaining=0`、最终 `hybrid`、空闲新增请求 0、原始输出未嵌入。 |

本轮推理仍只用本地脚本化环回响应器（仅使用模型名 `summarymodel`，未发起真实推理），嵌入仅经本地代理调用本地 GMD `embeddinggemma-2-f16`，未在线回退、未改日常环境；探针已清理。

## PR #50 整合复核：#23 限时召回接入统一主线（当前工作树）

工作树 `DSH-Context-Staging/23-auto-recall`，分支 `issue/23-auto-recall`。仅在现有 PR #50 工作树解析 `origin/main` 合并冲突并整合功能；未执行 `git add/commit/push` 或修改 Git 元数据，未改动日常 Station/profile。已自动合并的 `cordis.patch.yml`（含 `autoRecall: true`）、`package.json`（含 `sqlite-vec` 可选依赖与 `engines.dsh`）、`client.js`、`test/fixture.js` 与清理/额度/Spill/检索验收脚本保留。`sqlite-vec@0.1.9` 由同级缓存工作树只读复制到本工作树忽略目录 `node_modules/`，仅用于隔离测试。

实现整合：
- 复用主线 `resolveSettings` 与 `validateSettings`：新增召回默认值/校验（`autoRecall`、`recallTimeoutMs` 300、`recallMaxResults` 3、`recallTokenBudget` 200、`recallMinScore` 0.3、`recallCooldownMs` 30000、`recallFailureThreshold` 2、`recallSilent`），支持全局与 `workspaceOverrides` 逐项覆盖；删除 #23 分支独立的 `resolveRecallEmbedding`、重复 `encodeVector` 与向量表/映射探测。
- 复用主线 `resolveEmbeddingConfig`（仅本机回环、可选 `sqliteVecPath`）、`fetchEmbedding`、`semanticLookup`、`card_vectors` 本会话/模型预筛、4096 分段 KNN 与空间版本/元数据保护。`fetchEmbedding` 与 `semanticLookup` 增加可选外部 abort 信号与剩余预算，召回错误标记 `failure` 供冷却计数；健康或未配置/维度重建等非服务故障不累计服务失败。
- 关键词召回复用主线 `card_index`/`card_fts` FTS5 按需同步（`searchIndexSynced`）与索引查询，再按召回词覆盖度评分，不再逐轮扫描全部卡片；当前会话没有已保存快照时直接跳过召回，不发起嵌入请求。
- 召回状态与失败冷却持久化到插件 SQLite `recall_health`；会话清理同步删除该表行。仅在 `agent/pre-step` 处理新的直接用户消息（`source.kind === 'user'`），跳过短确认、重复消息、工具续步、PTC 步骤与插件注入；同轮去重、跨轮可重召、双预算（最多 3 条、整条提示 ≤200 Token）、[`collapsed: true, silent, count, usedTokens, clues`] 折叠来源；只给卡片线索，不读取/打开官方定位符、不调用回读工具。
- 关键词与语义来源并行共用 `recallTimeoutMs` 默认 300 ms 计时器与 abort 控制器：部分超时用已完成结果，全部超时或失败跳过，迟到结果不写入；插件卸载或会话状态释放后中止请求且不注入/不写健康行。提示本身不写快照、索引或向量，不改变存储计量。
- 测试夹具 `preStep` 兼容主线模型选择参数与召回 payload；新增真实 sqlite-vec 语义召回+组合开关回归（全局关不请求嵌入、全局关工作区开且静默、全局开工作区关、压缩关但召回开）与召回中卸载无迟到注入回归。`test/rebuild-acceptance.js` 的向量计数夹具设置 `autoRecall: false`，只统计搜索/补齐/重建嵌入；召回行为由召回验收单独覆盖。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --check index.js && node --check test/staging.test.js && node --check test/rebuild-acceptance.js && node --check test/recall-acceptance.js` | 0 | 语法检查通过；工作树源码/文档冲突标记检查为 0。 |
| 红轮探针（`test/.probe/recall-red` 副本：禁用语义召回任务；探针已清理）`node --test --test-name-pattern='real sqlite-vec semantic clues' test/.probe/recall-red/test/staging.test.js` | 1 | 新增真实 sqlite-vec 语义用例失败（1 fail / 0 pass）：应注入 1 条语义线索时仅返回原消息（`1 !== 2`）。 |
| 红轮探针（同一副本：召回受 `settings.enabled` 门控；探针已清理）`node --test --test-name-pattern='follows combined switches' test/.probe/recall-red/test/staging.test.js` | 1 | 组合开关用例失败（1 fail / 0 pass）：压缩关闭但召回开启时未注入语义线索（`1 !== 2`）。 |
| `npm test` | 0 | 135 项全部通过，0 失败、0 跳过（主线 126 项 + #23 原有召回 7 项 + 新增真实 sqlite-vec 语义/组合开关与卸载无注入 2 项）。覆盖原有 FTS/混合检索/补齐/重建/存储与召回触发、双预算、静默、工作区开关、300 ms 共用预算、部分超时、迟到忽略、冷却及真实 sqlite-vec 语义命中。 |
| `node test/recall-acceptance.js` | 0 | 工件 `.recall-ZU75ca`。6 个隔离场景：核心 1 条线索 45 Token，短确认与无关消息新增 0；5 卡返回 3 条 88/200 Token；工作区全局关→工作区开、全局开→工作区关、压缩关且召回开通过；全局关闭 0；静默 `silent=true, collapsed=true`；默认 300 ms 下部分超时 440 ms 用关键词线索、无结果 398 ms 跳过、900 ms 迟到未再注入、冷却期间嵌入请求 0 且关键词仍命中。 |
| `node test/recall-acceptance.js --real`（预检 `GET http://127.0.0.1:54841/v1/models` 列出 `summarymodel` 与 `embeddinggemma-2-f16`，`owned_by=ghostmodeldeck`） | 0 | 工件 `.recall-IuwyFc`。6 个脚本化场景 + 2 个真实本地探测：本地 GMD `summarymodel` HTTP 200，usage prompt 8814 / completion 177 / total 8991，出站带回 1 条线索 45 Token；本地 `embeddinggemma-2-f16` 请求 `http://127.0.0.1:54841/v1/embeddings`，`recall_health` 记录 provider `semantic:embeddinggemma-2-f16:http://127.0.0.1:54841/v1/embeddings`、`failures=0`、`cooldown_until=0`；全程无在线回退。 |
| `node test/acceptance.js --native --workspace-lifecycle` | 0 | 根工件 `.acceptance-jkdgaQ`。安装与宿主均退出 0；关闭对照 4 请求，工作区开启组 10 请求（停用重开 4、重新开启 2）；`sameSession=true`、`displayDigest=6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8`、停用回读一致、重开不追溯历史输出。 |
| `node test/acceptance.js --native --hybrid` | 0 | 根工件 `.acceptance-VQQTWO`。四组各 8 次请求、安装/宿主退出 0；在线组 `embeddingInputs=5`、关键词与同义改写均 `hybrid`、`synonymTop=true`、原始输出未嵌入；离线/缺配置/扩展失败分别 `fts` + `unavailable`/`disabled`/`unavailable`。 |
| `node test/acceptance.js --native --search` | 0 | 工件 `.acceptance-ULCj94/on`。18 次请求；中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页 `[2,1]`、预算 `[415,1000]` 通过。 |
| `node test/acceptance.js --native --backfill` | 0 | 工件 `.acceptance-oBaEyg/on`。18 次请求；检查点 `[2,4,6,6]`、`maxActiveCards=1`、在线卡片嵌入 6 次、查询嵌入 3 次、离线尝试 18 次、最终 `hybrid`、空闲新增请求 0、原始输出未嵌入。 |
| `node test/rebuild-acceptance.js` | 0 | 工件 `.acceptance-TqVRLM`。旧空间两会话共 5 条 768 维向量；重启与兼容地址变化仅查询嵌入 `['温度']`、向量/卡片索引/快照不变；切换同维别名重建期间两次 `fts/unavailable` 均返回 4 张卡且证据/卡片可读，最终 `backfill completed, failed=0, remaining=0`、`hybrid/sqlite-vec` 新模型 768 维，旧模型/孤立向量 0、主会话 4、第二会话 0，卡片各嵌入 1 次共 4 次、查询嵌入 3 次、并发上限 1、原始输出未嵌入、宿主配置/历史/工作区未变。 |

缺口与边界：本轮未复跑其他与嵌入计数无关的验收脚本（如 `--phase`、`--auto-stage`、`--merge-cards`、quota/cleanup/spill）；这些路径在本次整合中未改动，且 `npm test` 覆盖对应单元回归。真实推理只通过 `recall-acceptance.js --real` 访问预检后的本地 `127.0.0.1:54841/v1` `gmd/summarymodel`（脚本化响应器仅转发该回环路由），没有在线回退；其他验收均为脚本化环回/本地记录代理嵌入。工作树中合并状态文件仅编辑在工作区，未暂存或提交。

## PR #50 整合复核续：单调截止时间与只读有界自动召回

同一工作树 `DSH-Context-Staging/23-auto-recall`，仅编辑工作区文件，未执行 Git 元数据操作或提交，未改动日常环境。复核修正如下：

- **单调截止时间**：引入 `node:perf_hooks` 的 `performance.now()`，`planRecall` 为关键词和语义来源计算同一个单调截止时间并传入；`collectRecall` 在启动每个来源前检查截止，在来源同步或异步返回时再次检查。同步 SQL/评分阻塞事件循环时，即使 Promise 微任务先于 `setTimeout` 执行，越过截止时间返回的结果也会被标记为超时并立即结束，等待中的来源被 abort；截止前已结算的来源结果保留。`semanticLookup` 的截止时间也改为单调时钟并接受共享 deadline；手动检索的 `embeddingTimeoutMs` 路径保持行为兼容。
- **自动路径有界候选**：`keywordRecallProvider` 只读查询已有 `card_fts`/`card_index`/`snapshots`，只取评分所需列，`ORDER BY bm25` 并加 `LIMIT ?`；默认 FTS 候选上限 24（随 `recallMaxResults` 在 24–96 间调节）。`semanticLookup` 新增仅自动召回使用的只读路径：复用本会话/模型预筛、空间版本与元数据校验，但 KNN `k` 固定为有界候选上限（默认 16，随 `recallMaxResults` 在 16–64 间调节），不走手动检索超过 4096 时的全量分段补齐，也不使用 `.all` 全量命中后再分段。手动 `context_staging_search` 的深页/分段/模型会话预筛与 `context_staging_backfill` 保持原实现。
- **不在自动召回内修复或重建**：自动关键词路径不再调用 `syncSearchIndex` 或修复索引，FTS 表缺失/查询错误按关键词来源失败记录并冷却；自动语义路径在空间元数据未就绪、维度不匹配、扩展/查询故障时只记录语义来源失败并冷却，不调用 `syncEmbeddingSpace` 重置、`resetVectorSpace` 或 `triggerBackfill`。无本会话模型向量映射时只读跳过语义查询，不发嵌入请求。`recall-acceptance.js --real` 改用已存储 4 维脚本空间的工作区作为真实探测目标，验证真实 768 维向量只触发语义来源失败（`failures=1, cooldown_until=0`）且空间仍为 4 维、卡片映射未重建（同步更新既有验收断言；原离线/超时/冷却单测先写入本地向量再模拟服务失败）。
- **测试与文档**：新增 5 项单元回归（同步越界丢弃、截止前部分结果保留、FTS/向量候选上限且无修复重建、关键词源故障冷却不修索引、语义空间不匹配不重置重建），并保留全部原有测试；README 区分 300 ms 来源等待预算与端到端进程时长，并说明自动召回只读有界语义。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `node --check index.js && node --check test/staging.test.js && node --check test/recall-acceptance.js && node --check test/rebuild-acceptance.js` | 0 | 语法检查通过，冲突标记检查为 0。 |
| 红轮探针（`test/.probe/recall-deadline-red` 副本移除 `collectRecall` 启动/结算的单调截止检查；已清理）：`node --test --test-name-pattern='discards a synchronous provider return\|keeps a pre-deadline result' test/.probe/recall-deadline-red/test/staging.test.js` | 1 | 2 fail / 0 pass：同步返回越过 25 ms 截止仍被当作成功注入（消息数 2 而非 1）；截止前关键词结果存在时越界的语义线索未被丢弃（`post-deadline semantic clue is discarded` 断言失败）。 |
| 红轮探针（`test/.probe/recall-bounds-red` 副本让关键词错误静默返回、移除 FTS LIMIT、恢复自动语义维度不匹配时重置与补齐；已清理）：`node --test --test-name-pattern='bounds keyword and vector\|cools down a failing keyword\|semantic space mismatch' test/.probe/recall-bounds-red/test/staging.test.js` | 1 | 3 fail / 0 pass：自动 FTS 查询缺少候选 LIMIT；FTS 表缺失时关键词失败计数为 0（期望 1）；维度不匹配触发卡片重建请求（嵌入请求数 3 而非 2）。 |
| `npm test` | 0 | 140 项通过，0 失败、0 跳过（主线 126 + 原召回 7 + 上一轮新增 2 + 本轮新增 5）。新增用例覆盖同步阻塞越过单调截止（预算 25 ms/35 ms，同步阻塞 70 ms/85 ms，端到端耗时包含阻塞）、部分结果保留、FTS `LIMIT ?` 参数 24 且行数受限、向量 `k = ?` 参数 16 且行数受限、自动路径无 `DROP/CREATE VIRTUAL/DELETE FROM card_vectors/NOT EXISTS` 修复重建 SQL、关键词故障逐次累计与冷却后跳过、语义空间不匹配不重置 `vector_meta`/`card_embedding_map`。 |
| `node test/recall-acceptance.js` | 0 | 工件 `.recall-MqklXI`。6 个隔离场景：核心 1 条线索 45 Token，短确认/无关新增 0；5 卡返回 3 条 88/200 Token；全局/工作区开关与压缩关召回开通过；全局关闭 0；静默 `silent=true, collapsed=true`；超时场景外部观测部分等待 376 ms、无结果 382 ms、迟到响应 901 ms、冷却期间嵌入请求 0（这些是宿主端到端观测，不等于 300 ms 来源预算；内部预算与同步越界由单元测试断言）。 |
| `node test/recall-acceptance.js --real`（预检 `GET http://127.0.0.1:54841/v1/models` 列出 `summarymodel` 与 `embeddinggemma-2-f16`） | 0 | 工件 `.recall-BS6c9x`。6 个脚本化场景 + 2 个真实本地探测：本地 GMD `summarymodel` HTTP 200，usage prompt 8886 / completion 15 / total 8901，recall 1 条 45 Token；本地 `embeddinggemma-2-f16` 请求 `http://127.0.0.1:54841/v1/embeddings` 返回真实 768 维向量，自动召回只读校验发现与脚本 4 维空间不匹配，`recall_health` 记录 `failures=1, cooldown_until=0`，`vector_meta.dims=4` 与卡片映射维度 4 保持不变、`rebuilt=false`；关键词线索正常注入，无在线回退。 |
| `node test/acceptance.js --native --hybrid` | 0 | 根工件 `.acceptance-8dKic9`。四组各 8 次请求、安装/宿主退出 0；在线组 `embeddingInputs=5`、关键词与同义改写均 `hybrid`、`synonymTop=true`、原始输出未嵌入；离线/缺配置/扩展失败分别 `fts` + `unavailable`/`disabled`/`unavailable`；手动检索深页与预筛回归保持。 |
| `node test/acceptance.js --native --workspace-lifecycle` | 0 | 根工件 `.acceptance-wka5X0`。关闭对照 4 请求、工作区开启组 10 请求（停用重开 4、重新开启 2）；`sameSession=true`、展示摘要 `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8`、停用回读一致、重开不追溯历史输出。 |
| `node test/acceptance.js --native --search` | 0 | 工件 `.acceptance-m3cv40/on`。18 次请求；中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页 `[2,1]`、预算 `[415,1000]` 通过。 |
| `node test/acceptance.js --native --backfill` | 0 | 工件 `.acceptance-CT3DOl/on`。18 次请求；检查点 `[2,4,6,6]`、`maxActiveCards=1`、在线卡片嵌入 6 次、查询嵌入 3 次、离线尝试 18 次、离线卡片压缩 `[41,27,25,26,24,23]` ms、全文查询 21 ms、最终 `hybrid`、空闲新增请求 0、原始输出未嵌入。 |
| `node test/rebuild-acceptance.js` | 0 | 工件 `.acceptance-e10NP6`。旧空间两会话共 5 条 768 维向量；重启与兼容地址变化仅查询嵌入 `['温度']`、向量/卡片索引/快照不变；切换同维别名重建期间两次 `fts/unavailable` 均返回 4 张卡且证据/卡片可读，最终 `backfill completed, failed=0, remaining=0`、`hybrid/sqlite-vec` 新模型 768 维，旧模型/孤立向量 0、主会话 4、第二会话 0，卡片各嵌入 1 次共 4 次、查询嵌入 3 次、并发上限 1、原始输出未嵌入、宿主配置/历史/工作区未变。 |

缺口与边界：本轮仍只使用隔离工作树、合成夹具与本地回环路由；真实推理只经 `recall-acceptance.js --real` 转发到预检后的本地 `gmd/summarymodel`，无在线回退。未改动手动检索的全量分段、分页或补齐重建实现，未复跑其余未受影响的验收脚本（quota/cleanup/spill/--phase 等）；Git 合并索引仍未暂存提交。

## PR #51 整合复核：#24 在原位置折叠并跳转并入 origin/main

工作目录 `/Volumes/外挂/Ghost233HomeRepo/worktrees/DSH-Context-Staging/24-inline-fold`，分支 `issue/24-inline-fold`。仅编辑工作树文件，未执行 Git 元数据操作、未提交或推送；未改动日常 profile。合并冲突文件 `client.js`、`index.js`、`test/staging.test.js`、`test/EVIDENCE.md` 已合入双方功能。`index.js` 保留主线的保存点/事务、恢复栅栏与提交校验，同时保存 #24 的 `kind/title/conclusion/ranges/entries/benefit` 元数据；`listCards` 复用自有 `snapshots` 与 `submissions` 生命周期，不依赖搜索索引即可展示摘要。另修正 #50 的独立自动召回创建会话状态后，压缩关闭时 `context_staging_phase` 仍可能处理提交的回归。

### 红轮与实现修正

| 命令或探针 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 新增状态断言与“索引失败后摘要仍可读”用例后：`node --test --test-name-pattern='card summaries survive\|reopen distinguishes' test/staging.test.js` | 1 | 红轮：`card.status` 均为 `undefined`（期望 committed/unsubmitted/unknown）；随后为卡片摘要加入 `submissions.status` 与客户端缺失/状态提示 |
| 修正前 `node test/acceptance.js --multi-range` | 1 | 红轮：关闭组阶段工具因 #50 自动召回已创建会话状态而返回“No complete eligible PTC groups”，`Expected a submit receipt on each outbound request` 断言失败；为阶段工具补上压缩启用检查后通过 |
| 新增“auto recall does not enable compression tools”用例后 `node --test --test-name-pattern='auto recall does not enable compression' test/staging.test.js` | 0 | 压缩关闭、自动召回开启且 pre-step 已创建状态时，阶段提交返回 skipped / No enabled session history，原事件保留 |
| `node --check index.js && node --check client.js && node --check test/staging.test.js` | 0 | 语法检查通过；上述四个冲突文件无冲突标记 |

### 回归命令

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| `npm test` | 0 | 144 项通过，0 失败、0 跳过（主线 140 + #24 原有 2 + 本轮新增 2）。覆盖卡片元数据、合并收益、状态/清理、索引失败、设置保护、配额与清理、检索、向量与自动召回 |
| `node test/acceptance.js --merge-cards` | 0 | 工件 `.acceptance-QI728E/on`。13 次脚本化请求，退出码 0；既有父卡片、重开、逐级回读断言通过；evidenceDigest `343dba32…` |
| `node test/acceptance.js --multi-range` | 0 | 工件 `.acceptance-Y5JDXP`；关闭/开启组各 6 次请求，退出码 0；跨区间保留、插入用户消息与 Git 顺序断言通过；messageBytes 55,313 → 44,315 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | 工件 `.acceptance-LJGZLy/on`。13 次脚本化请求；两次回读、两次跨会话拒绝；第二张同源卡片新增快照 0 B，bodyBytes 7,340 |
| `node test/recall-acceptance.js` | 0 | 工件 `.recall-A1cs04`。6 个隔离脚本化场景：核心 1 条 45 Token、短确认/无关 0；5 卡 3 条 88/200 Token；工作区/压缩组合开关通过；关闭 0 次；silent=true, collapsed=true；超时部分等待 364 ms、无结果 373 ms、迟到 902 ms 未再注入、冷却嵌入 0 |
| `node test/recall-acceptance.js --real` | 1 | 本地 `http://127.0.0.1:54841/v1/models` 预检列出 `summarymodel` 与 `embeddinggemma-2-f16`（`owned_by=ghostmodeldeck`）；6 个脚本化场景通过。真实本地 GMD 请求返回 HTTP 200 且新召回事件已注入，但测试脚本在 `local GMD returned usage` 断言处失败（`usage` 为 undefined）；随即停止，未执行真实嵌入探测，无任何在线回退 |
| `node test/acceptance.js --native --search` | 0 | 工件 `.acceptance-gfAjX2/on`。18 次脚本化请求；中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页 `[2,1]` 与预算 `[415,1000]` 通过 |
| `node test/acceptance.js --native --hybrid` | 0 | 工件 `.acceptance-ezwqKQ`。4 组各 8 次请求；在线组 embeddingInputs=5、关键词与同义改写均 hybrid、synonymTop=true、原始输出未嵌入；离线/缺配置/扩展失败回退 fts 且后两组无嵌入请求 |

### 隔离 Web 验收（已验证的测试 Chrome CDP 127.0.0.1:39227）

隔离安装的 Web profile 与合成会话均在工作树临时目录内，通过默认 `agent-browser` 包装接入已启动的有窗口测试 Chrome；未启动替代浏览器，未连接日常 profile。验收后已终止隔离 Web 进程并清理临时 home；脱敏截图与探针脚本归档于 `test/.acceptance-ui-reconcile51/`（忽略目录）。

- **多区间（`.acceptance-Y5JDXP` 合成会话）**：折叠态只有一张完整卡片与较早位置的一条折叠条，ID 同为 synthetic `cs-d191…`；完整卡片显示标题回退「上下文摘要」、结论「The phase verified the fixture records.」、风险 0 条、预计 2,753 → 69 Token、节省 2,684（97.5%）、子项 0、原始事件 4 条。仅隐藏 2 条对应 `tool-call` 原生行，穿插的用户指令与 Git 步骤保持原位。点击「跳到完整卡片」后焦点落到完整卡片 `section[id^="dsh-context-staging-card-"]`。
- **极简 / 原记录 + 卡片 / 原位展开**：极简单行显示结论、节省 2,684 Token、子项 0、风险 0；「原记录 + 卡片」隐藏规则为 0、折叠条消失、原生过程组保留且可交互；「原位展开」隐藏规则为 0，原生行由官方组件继续渲染；恢复折叠后重新出现且仅隐藏对应 2 条原生行。截图：`01-folded.png`、`02-minimal.png`、`03-originals.png`、`04-expanded.png`。
- **设置页、配额与清理**：在「账号菜单 → 设置 → 通用设置 → 数据管理」看到「上下文暂存占用」、容量上限 2048 MiB、四级水位、释放顺序与类别、会话占用 1,113 B（卡片与引用 904 B、展示快照 0 B、搜索索引 209 B、向量 0 B）。通过公开设置 UI 输入卡片 ID 删除单张卡片后，占用明细归零；刷新会话显示一张非阻塞缺失提示「这张卡片的摘要已清理或暂不可用，原始会话记录仍可使用。」，隐藏规则为 0，原生记录可见且官方过程组仍可展开（`aria-expanded=true`）。截图：`05-settings.png`、`06-settings-after-delete.png`、`07-cleaned-card.png`。
- **合并父卡片（`.acceptance-QI728E` 合成会话）**：仅显示一张完整父卡片（kind=parent，标题 fixture-temperature），子卡片不重复展示；显示 3 条风险与未决、预计 400 → 128 Token、节省 272（68%）、子项 2、原始事件 4 条及两个子卡片 ID；隐藏 2 条对应原生工具行。截图：`01-merge-cards.png`。
- **索引失败与状态卡片**：拦截 `*/api/context-staging/cards*` 后重开合并会话，只出现一条非阻塞错误提示「上下文暂存卡片暂时不可用，原始会话记录仍可使用。重试」，隐藏规则为 0，全部原生文本保持可见；解除拦截刷新后父卡片与折叠恢复。隔离插件库中分别写入 `unknown` 与 `unsubmitted` 替换状态后刷新，卡片显示「这次替换结果未知…」/「这次替换未提交…」提示且仍可查看摘要；截图：`02-cards-route-aborted.png`、`03-unknown-status.png`。
- **浏览不注入**：清空浏览器网络日志后依次切换极简、原记录 + 卡片、原位展开、恢复折叠、跳转，结果 `No requests captured`；同一会话的 `session.v4.jsonl.zstd` 与插件 `snapshots.sqlite` 的 SHA-256 前后一致（`3343c311…`、`6147ec32…`、`8090322d…`）。仅切换模式与读写摘要，不调用模型、回读工具或会话追加。
- **#50 静默/折叠提示可见效果（`.recall-dKs7Ok/silent` 合成会话）**：提示消息由原生 `input-message` 渲染为 `data-chat-flow-kind="context"`，默认位于收起的轮次过程组内；展开轮次与「已注入上下文」后显示折叠行「上下文注入 context-staging」，点击展开可看到正文（1 clue / 45 tokens）及来源元数据 `{collapsed:true, silent:true, count:1, usedTokens:45, clues:…}`。DSH 公开 `conversation.chat.node` 只按节点类型注册，宿主不读取 `recall.silent`/`recall.collapsed` 字段做差异化视觉；插件未覆盖原生上下文注入节点，保留官方展示入口。截图：`01-recall-hint.png`、`05-recall-turn2-expanded.png`、`06-recall-hint-open.png`。

缺口与边界：`recall-acceptance.js --real` 在本地 `gmd/summarymodel` 的 usage 捕获断言处失败（HTTP 200、召回注入已发生），真实嵌入探测未执行；其余真实推理未运行，所有脚本化验收只使用隔离环回响应器与本地嵌入代理。首次连接测试 Chrome 时误用了显式 `--cdp` 参数，绕过了默认包装并触发了同一测试 Chrome（127.0.0.1:39227）的重启；后续已改用默认包装后台标签完成全部截图与交互验证。Git 索引仍保留合并未暂存状态，待根会话统一提交。

### 追加复核：父卡折叠限定与客户端红绿测试

同一工作树、同批未暂存；仅编辑工作树文件，未操作 Git 元数据，未重试真实推理，未启动或重启浏览器。改动：`client.js`、新增 `test/client.test.js`、`package.json`（`npm test` 纳入客户端测试）、`README.md`、`test/EVIDENCE.md`。

实现要点：
- `isConfirmedCard` 仅把 `status` 为 `committed` 或缺失/null（兼容旧卡）视为已确认；`hasFullCardNode` 在当前 `order`/`nodeStore` 中查找 `kind=context-staging-card`、`data.full === true` 且 `data.cardId` 匹配的完整节点。`parentOfCard` 仅当父卡已确认且当前时间线存在该完整节点时折叠子卡，遍历全部父关系（任一合格父卡即可折叠）、排除自引用；多层路径按直接父卡各自条件判定。
- `canFold` 仅在卡片已确认、处于折叠模式且未原位展开时计算条目集合与隐藏键；未提交/待确认/未知卡片自身（完整卡片与折叠条）不注入 `[data-chat-node-key]` 隐藏 CSS，继续渲染状态提示、极简/原记录+卡片/原位展开按钮及官方原生记录。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 红轮（实现前）：`node --test test/client.test.js` | 1 | 4 fail / 0 pass：缺父卡完整节点仍隐藏子卡；pending 父卡注入 `[data-chat-node-key="native-20"]` 隐藏样式；多父关系中未提交父卡导致子卡被隐藏；未提交多层根卡仍隐藏已提交中间父卡 |
| `node --check index.js && node --check client.js && node --check test/client.test.js && node --check test/staging.test.js` | 0 | 入口与测试语法检查通过 |
| 绿轮：`node --test test/client.test.js` | 0 | 4 项通过、0 失败。客户端测试通过 VM 加载真实 `client.js` 注册与卡片节点定义，使用最小 hooks 渲染真实 CardView，覆盖：已确认/旧卡（无 `status` 属性）父卡且有完整节点时折叠子卡；父卡缺完整节点时不折叠；pending/unsubmitted/unknown 父卡与单卡、折叠条均不注入隐藏 CSS 且保留状态提示与三个视图按钮；多个父关系（两个 committed 父卡、未提交+无节点 committed、unknown+committed、unsubmitted+legacy 等）；已提交多层路径、中间父卡缺完整节点与未提交根卡场景 |
| `npm test` | 0 | 148 项通过、0 失败、0 跳过（原 144 项全部保留 + 新增客户端 4 项） |
| `node test/acceptance.js --merge-cards` | 0 | 工件 `.acceptance-HFLQyl/on`，13 次脚本化请求，父卡/重开/逐级回读断言通过，evidenceDigest `343dba32…` |
| `node test/acceptance.js --multi-range` | 0 | 工件 `.acceptance-bpF4Ay`，关闭/开启组各 6 次脚本化请求，messageBytes 55,313 → 44,315，既有跨区间断言通过 |

缺口与边界：按本轮要求未重跑真实推理或浏览器交互；客户端行为由上述自动化 CardView 测试覆盖，未产生新的浏览器截图。Git 索引仍为合并未暂存状态。

## PR #52 工作树整合复验：#25 逐级展开并入最新 #24 / origin/main

在既有 PR #52 工作树（`issue/25-drilldown-cards`）整合 `origin/main`（含 PR #51 的最新 #24）与 #25。仅编辑本工作树，未改动 Git 元数据、未提交或推送；合并冲突仍保留在索引中待根会话统一处理。

- `client.js`：保留 #24 的父卡限定（`isConfirmedCard`、`hasFullCardNode`、仅已确认且当前时间线存在完整节点的父卡才折叠子卡）、清理/缺失卡片提示、状态提示、极简/完整与原记录+卡片模式、原位展开；并入 #25 的 `drilled`/`details` 状态与逐层展开控件。多父关系按所有合格父卡计算可见性：任一已可见且已展开的合格父卡可显示共享子卡；收起一个父卡时只清理不再可达的后代状态；返回父卡片优先聚焦当前仍展开且可见的父卡。子卡原位跳转仍只改本卡展开状态并沿用已加载摘要；每张卡片只显示自身当次 `benefit`。
- `package.json`：`npm test` 合并为 `node --test test/staging.test.js test/client.test.js test/drilldown.test.js`。
- `test/fixture.js`、`test/acceptance.js`：合并 #25 的 `interleave` / `--drilldown-cards` 与主线 `snapshotReview`、`cancel`、`--manual-cleanup` 等夹具和开关；`off` / `failed` 条件取双方并集。
- `test/client.test.js`：保留主线 4 项客户端回归，新增 3 项交叉回归（多父关系、另一父卡仍展开时保留分支与焦点、未确认/清理父卡原生可见、逐卡收益/原过程隐藏恢复/模式切换不发起请求）。同步在 `test/drilldown.test.js` 的合成时间线快照中补入真实完整卡片节点，以符合“存在完整节点”的主线契约。
- `README.md`：自动合并保留 #25 的逐级展开说明与验收命令，以及主线新增章节。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 红轮（整合修正前）：`node --test test/client.test.js test/drilldown.test.js` | 1 | 10 fail / 1 pass：主线 4 项父卡限定回归与 3 项新增交叉回归均失败，`drilldown.test.js` 3 项展开行为失败（子卡未按已确认完整父卡隐藏） |
| 绿轮：`node --test test/client.test.js test/drilldown.test.js` | 0 | 11 项通过、0 失败；新增覆盖多父共享子卡、有效父卡焦点返回、未确认/缺失父卡、逐卡收益与原过程/模式切换零请求 |
| `npm test` | 0 | 155 项通过、0 失败（主线 staging 144 项 + 主线客户端 4 项 + #25 drilldown 4 项 + 新增交叉 3 项）。工作树 node_modules 内本地复用 sqlite-vec 0.1.9 运行嵌入回归，无在线回退 |
| `node test/acceptance.js --drilldown-cards` | 0 | 工件 `.acceptance-N2f3IN/on`，15 次脚本化环回请求；第 10 次请求出现中间父卡（`cs-5716d6db…`），第 14 次出现根父卡（`cs-cdf5e949…`）；根合并后仅 1 条根卡片、穿插指令仍在、A/B/C 子卡正文未进入后续请求，隐藏原文标记未出现 |
| `node test/acceptance.js --merge-cards` | 0 | 工件 `.acceptance-RxmuDl/on`，13 次脚本化请求，既有合并/重开/逐级回读通过，evidenceDigest `343dba32…` |
| `node test/acceptance.js --multi-range` | 0 | 工件 `.acceptance-Evorg6/{off,on}`，两组各 6 次请求，messageBytes 55,317 → 44,319，既有跨区间断言通过 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | 工件 `.acceptance-YKAGCn/on`，13 次请求；去重、两次回读与两次跨会话拒绝通过 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | 工件 `.acceptance-PUMbrt/on`，31 次请求；未认证 401、运行中 409、释放快照/保留卡片/缺失与重开断言通过 |
| 语法检查 `node --check`（index.js、client.js、client/drilldown/acceptance/fixture/staging 测试）；`npm pack --dry-run --ignore-scripts` | 0 | 7 个 JS 文件语法通过；打包清单 8 个文件 |
| 隔离 Web 合成会话（测试 Chrome 默认包装后台标签，未传显式 `--cdp`、未重启浏览器） | 0 | 截图与状态 JSON 归档在 `test/.acceptance-ui-reconcile25/`（忽略目录）。默认仅显示 1 张根完整卡片，直接子卡未渲染；展开根后仅中间父卡与 C 以收起子卡渲染，孙卡 A/B 仍不渲染；展开中间父卡后 A/B 以收起子卡出现。DOM 顺序为 A 卡片 → 穿插用户指令 → B 卡片 → 穿插用户指令 → 中间父卡 → C 卡片 → 根卡片，穿插消息原位保持。A 卡片详情仅显示自身 699 → 195 Token、节省 504（72.1%）与自身风险；A 跳到原过程后隐藏行由 3 → 2、按钮变收起原过程；返回父卡片后 `document.activeElement` 为中间父卡 section（`cs-0566c739…`）。再收起原过程恢复 3 条隐藏；收起中间父卡后 A/B 消失且状态清除，重开后 A/B 默认收起；收起并重开根后恢复仅直接子卡收起。根极简/完整、原记录+卡片（隐藏 0）、折叠原记录（隐藏 3）、原位展开（隐藏 0）、收起原文（隐藏 3）均通过。浏览前清空网络日志后全程 `No requests captured`、页面 errors 为空；合成 session v4 日志 SHA-256 `731544fa…` 与插件 snapshots.sqlite SHA-256 `324dcf0c…` 前后一致。隔离副本将提交状态依次改为 unknown/pending/unsubmitted 后刷新，5 张卡片均为 `full` 原生可见、隐藏行 0、无“展开子项”按钮，分别显示对应状态提示（截图 `01-root-default.png`…`10-unconfirmed-*.png`） |

隔离 Web 使用独立临时 HOME/profile，插件以 `link:` 安装到隔离 web profile；合成会话来自脚本化验收工件 `.acceptance-lEcO5e/on` 的副本，未连接日常 profile、未调用真实推理或嵌入服务。验证结束后关闭了隔离 Web 进程、测试 Chrome 会话标签并删除临时 HOME；保留脱敏截图与状态文件。

缺口与边界：仍为合并未暂存/未提交状态（索引中 `client.js`、`package.json`、`test/EVIDENCE.md`、`test/acceptance.js`、`test/fixture.js` 待根会话暂存合并）；未运行真实推理或真实嵌入，Web 未新增模型请求，仅验证脚本化环回与隔离浏览器行为。按 Modern Web Guidance（accessibility/html）复核了现有 `aria-expanded`/`aria-pressed`、`focus({preventScroll:true})` 后 `scrollIntoView` 与 `prefers-reduced-motion` 降级，未新增额外 UI。


## PR #53 工作树整合复验：#26 右侧面板并入 #24/#25 及 origin/main

在既有 PR #53 工作树（`issue/26-side-panel`）整合 `origin/main`（d008a10，含 #25 逐级展开及全部主线卡片状态、工作区、清理、检索逻辑）。仅编辑本工作树，未操作 Git 元数据、未提交或推送；合并冲突仍保留在索引中待根会话统一处理。外层权限为普通 `workspace-write`，DSH `0.3.0-rc.2`。服务端与浏览器验收只使用脚本化环回验收生成的合成会话和合成数据，未调用真实模型或嵌入服务，未连接日常 profile。

- `client.js`：保留双方卡片词典；卡片完整节点的「在侧栏查看」控件并入主线子卡片收起/展开与企业卡片控件；保留侧栏面板、证据范围读取和官方临时全文提示。修正面板在切换会话/筛选/证据请求时只展示与当前 sessionId、筛选键、cardId/sourceSeq/block/行范围匹配的响应：卡片、搜索、证据状态均记录请求标识，旧响应即使迟到也不会渲染，响应正文的 cardId/sourceSeq/block 不匹配时按错误提示。`ctx.locale.bind` 在测试及无 bind 宿主下回退到卡片词典，避免面板注册导致原生聊天卡片不可用。
- `index.js`：保留主线 `saved.released` 清理标记与 `snapshotHash` 去重正文存储，以及 #26 的 `restoreEvidence` 来源判定与错误码；缺失/已释放快照统一为 410 `snapshot-missing`，引用无法核验为 410 `reference-unavailable`，卡片不存在或跨会话为 404 `card-missing`。`restoreContent` 复用同一实现，保持主线错误文本兼容。官方临时全文只解析并展示提示，不读取定位符。
- `test/staging.test.js`：合并夹具辅助函数（quota/addSession/disposeSession 与 evidence），保留双方测试并新增两项：证据清理/卡片删除后列表、缺失与引用状态如实反馈且不替代来源；相同卡片 ID 在两个会话间证据与搜索隔离。
- `test/panel.test.js`：新增 3 项客户端回归：切换会话时不渲染旧卡片或旧证据并忽略迟到响应；切换卡片后丢弃旧证据并拒绝响应正文与当前卡片不匹配；缺失快照/缺失卡片提示及重试。测试断言全部请求仅指向 `/api/context-staging/cards` 或 `/api/context-staging/evidence`，无嵌入或模型请求。
- `package.json`：`npm test` 保留主线三个测试文件并加入 `test/panel.test.js`。
- 为运行主线向量回归，从只读工作树的本地缓存复制 `sqlite-vec` 0.1.9 与 `sqlite-vec-darwin-arm64` 到本工作树被忽略的 `node_modules/`；未联网安装或更改锁文件。

| 命令 | 退出码 | 脱敏证据 |
| --- | ---: | --- |
| 冲突解决后首次 `npm test`（修正前） | 1 | 157 项中 101 通过 / 56 失败：客户端 `ctx.locale.bind` 导致 `client.test.js` 7 项及 `drilldown.test.js` 失败；`restoreEvidence` 错误文本与主线预期的「original display snapshot is missing」不一致；未复制本地 `sqlite-vec` 导致向量与嵌入相关回归失败。随后修正接线并复用本地依赖 |
| 新客户端守卫红轮（临时移除会话身份守卫后运行 `node --test test/panel.test.js`，其余守卫保留） | 1 | 3 项中 1 失败：`PanelView never renders cards or evidence from a previous session after switching sessions` 失败，其余 2 项通过；恢复源码后文件逐字一致 |
| 绿轮 `node --test test/panel.test.js` | 0 | 3 项通过、0 失败 |
| `npm test` | 0 | 165 项通过、0 失败（165 tests / 0 fail）。含主线的清理、配额、逐级展开、检索、混合检索、自动召回与向量回归，以及 #26 侧栏 5 项与新增 2 项、`client.test.js`/`drilldown.test.js` 11 项、`panel.test.js` 3 项 |
| `node test/acceptance.js --drilldown-cards` | 0 | 工件 `.acceptance-D0VHP8/on`，15 次脚本化环回请求；第 10 次出现中间父卡，第 14 次出现根父卡，仅保留一条根卡片替换，穿插用户指令保持原位 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | 31 次请求；未认证 401、运行中删除 409、释放快照后保留卡片字节、缺失证据与重开宿主历史断言通过 |
| `node test/acceptance.js --native --search` | 0 | 工件 `.acceptance-CPgTxS/on`，18 次请求；中文关键词、精确 ID、纠正筛选、跨层去重、路径、分页 [2,1] 与 Token 预算通过 |
| `node test/spill-acceptance.js --ranged` | 0 | 工件 `.acceptance-9zvg8L`，spill 组 stdout/reopened 6/11 次请求，六组通过；官方临时文件过期后既有引用/展示快照与按范围回读仍通过 |
| `node --check index.js`、`client.js`、`test/staging.test.js`、`test/panel.test.js`、`test/client.test.js`、`test/drilldown.test.js`；`npm pack --dry-run --ignore-scripts`（工作树缓存） | 0 | 语法检查通过；打包清单 8 个文件，包含 `client.js` 与主入口 |
| 隔离 Web 合成会话回归（测试 Chrome 默认包装后台标签，未显式 `--cdp`、未重启；隔离 home/profile 在工作树忽略目录 `.acceptance-ui-reconcile26`） | 0 | 状态 JSON、脱敏截图与网络记录归档在 `test/.acceptance-ui-reconcile26/screens/`。复用 `.acceptance-D0VHP8/on` 的合成嵌套会话并播种 3 张合成长日志/缺失/失效引用卡片 |

隔离 Web 实际外部行为：

- 聊天卡片「在侧栏查看」打开官方右侧边栏标签「上下文暂存」并定位到对应父卡片；父卡片显示「合并父卡片只保存结论与归属」提示和 2 个子卡片入口，点击子卡片切换到对应卡片并出现「打开父卡片」。列表显示 8/8 张卡片；搜索「缺失」显示 1/8 且只返回缺失快照卡片；类型筛选「合并卡片」显示 2/8；切换卡片时聊天滚动位置保持 500。
- 长日志卡标注「展示快照」，首屏第 1–80 行（共 141 行），点击「下一段」加载第 81–141 行并显示末尾官方省略提示；输入起始行 12、每段行数 7 后加载第 12–18 行，正文逐行匹配合成内容；「官方临时全文」区域单独展示完整取回提示与「复制官方提示」按钮，并说明不读取定位符、不绕过权限、不探测或替代已过期官方文件。
- 缺失快照卡显示「保存的展示快照已缺失…」与重试；失效引用卡显示「原会话记录已变化或不可读…」与重试；通过公开存储路由删除选中的待清理卡片后刷新，列表降为 7/7 且详情显示「卡片不存在、已被回收或不属于当前会话…」，不显示替代正文；释放展示证据后刷新，长日志卡仍留在列表，证据区域显示「保存的展示快照已缺失…」。切换新建会话后右侧面板关闭，页面无旧会话卡片或证据文本。
- 浏览前清空浏览器网络日志后，依次执行选择长日志卡、下一段、自定义行范围、搜索、选择缺失/失效引用/父卡/子卡，网络记录只有 6 条 `GET /api/context-staging/cards` 或 `GET /api/context-staging/evidence`（4 条 200、2 条 410），插件路由之外请求为 0，没有模型或嵌入请求，也没有调用回读工具。浏览前后同一会话 `session.v4.jsonl.zstd` 与插件 `snapshots.sqlite` 的 SHA-256 逐项一致（`diff` 无输出）；截图 `01-long-log-first-range.png` 至 `07-after-evidence-release.png` 与状态 `status-01.json` 至 `status-11-new-session.json` 已保留。测试后关闭隔离 Web 进程与本次测试标签，未重启测试 Chrome。

缺口与边界：Git 索引仍为合并未解决状态（`client.js`、`index.js`、`test/EVIDENCE.md`、`test/staging.test.js` 待根会话暂存与提交）。未运行真实推理或真实嵌入；隔离 Web 只读取合成会话，未发送新消息，因此没有真实模型请求对照。浏览器状态显示为测试 Chrome 当前主题（深色），未改动插件样式。
