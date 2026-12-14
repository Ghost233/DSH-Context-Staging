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
