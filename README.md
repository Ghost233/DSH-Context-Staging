# DSH Context Staging

给已读的工具输出建立一张结论卡片。工具结果在后续模型请求的原位置替换为卡片，原来展示给模型的文本及宿主截断提示可以按 ID 回读。现阶段覆盖一份成功的纯文本工具输出。

## 使用

在 DSH 0.3.0-rc.1 的插件管理器中添加这个包目录，或在目标 profile 中离线安装本地目录。

```sh
dsh plugin --profile headless add "link:$PWD" --offline --ignore-scripts
```

1. 正常使用工具。当后续模型步骤已收到这份结果并形成结论时，调用 `context_staging_stage`，传入 `conclusion`。省略 `sourceSeq` 会选当前插件实例观察到的最后一份成功纯文本工具结果。指定 `sourceSeq` 可精确选择某条会话结果事件。
2. 用返回的 `id` 调用 `context_staging_read`。PTC 中直接 `inspect(await tools.context_staging_read({ id }))` 可沿用宿主原有输出渲染和截断规则。

默认开启，SQLite 写在 `DSH_HOME/storages/context-staging/snapshots.sqlite`。把插件行的 `enabled` 设为 `false` 可停止新替换，保留按 ID 回读。配置覆盖整行 `config` 时，请同时保留 `snapshotPath`。插件从本次启用开始观察新结果，回读按当前会话隔离。已保存内容来自最终工具结果的纯文本块，保留块边界和空白。

插件先把卡片和恢复依据写入 SQLite，再通过公开的 `Session.append()` 原位替换单个 `tool/result`。原事件与展示投影逐块一致时，保存该会话的原事件序号和内容校验值。投影与原事件不同时，保存实际被替换的文本块。原有 SQLite 快照仍可直接读取。回读使用当前会话内的记录，定点核对原事件和内容校验值。官方 Spill 预览按展示内容恢复，外置全文仍由宿主管理。

替换沿用原调用 ID、结果元数据和 DSH 的 `compaction/prune` 计量。保存失败时请求继续包含原结果。回读会作为新的工具输出进入模型上下文。SQLite 记录先于替换提交，若宿主拒绝提交，已写入记录仍可留在数据库中。

## 验收

```sh
npm test
node test/acceptance.js --native
node test/acceptance.js --native --session-reference
node test/acceptance.js --native --session-reference --history=10000
node test/spill-acceptance.js
node test/acceptance.js
node test/acceptance.js --real
node test/acceptance.js --real --verify test/.acceptance-<capture>
```

运行验收需设置 `DSH_INSTALL_DIR` 为本机 DSH CLI 包目录，以及 `DSH_NODE_EXECUTABLE` 为本机 DSH 使用的 Node。脚本安装 bundle 到工作树下独立的 headless profile，校验默认数据库路径，并保留合成数据的请求和 usage。非 `--real` 模式用同进程的脚本化环回响应器。`--real` 只转发到 `http://127.0.0.1:54841/v1` 的 GMD `summarymodel`，若路由未验证或不可用即失败。`--verify` 读取已有捕获文件并执行同一套断言。

`--session-reference` 在宿主实际替换及官方工具结果裁剪后重开同一会话，核对原事件、显示投影和请求。`--history=10000` 增加合成的仅日志历史，并分开记录宿主重开和定点读取。Spill 测试覆盖实际预览、无预算、无后端、官方保存失败、插件保存失败以及外置文件消失后的回读。记录见 [验收证据](test/EVIDENCE.md)。

真实主验收检查下一条完整出站，包括历史推理和工具参数，再按原工具调用 ID 核对替换与回读。如果模型自行在推理或其他消息中复述了原文，该文本会随其原消息保留。预计的单卡收益由插件估算，实测输入以 GMD 返回的 usage 为准。
