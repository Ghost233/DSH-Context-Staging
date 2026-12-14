# T9 · 使用同一候选核对聊天与侧栏

主线 `ad05d9d093de60c8c9bdbacde9f08cd9c612b06f` 与 PR #53 的 `0c6277f9e88cdf5f91f643edb65459ec4fe5fa5a` 文件树均为 `ef597946b59b03429181e3553452ec911070884c`。以下复用该文件树在隔离 Web 的合成会话记录，并单独复跑客户端与请求测试。

| 检查 | 结果 |
|---|---|
| `node --test test/client.test.js test/drilldown.test.js test/panel.test.js` | 退出 0，14 项通过。包括多父可见性、状态未知时保留原生行、焦点返回和切换时丢弃迟到响应。 |
| `node test/acceptance.js --drilldown-cards` | 退出 0，15 次脚本化出站请求，第 10 次出现父卡，第 14 次出现根卡。 |
| 隔离 Web 侧栏 | 复查 [联合分支浏览记录](https://github.com/Ghost233/DSH-Context-Staging/blob/ad05d9d093de60c8c9bdbacde9f08cd9c612b06f/test/EVIDENCE.md#L1008-L1016)。141 行展示快照分 1–80 和 81–141 两段，另选 12–18。阅读位置保持 500。 |
| 浏览网络 | 实际核对 6 次 GET，卡片列表 1 次，证据 5 次，共 4 次成功、2 次资料不可用。没有模型或嵌入请求。 |
| 持久化 | 核对浏览前后会话与插件数据库的散列，两份清单中 3 个 SHA-256 一一相同。 |

## 限制

首次侧栏检查未发送新消息。下方补测使用两个相同初始历史的副本，直接比较浏览后的下一请求。

## 浏览前后出站对照与静默召回复核（#27 / T9browse，候选 b93f5b8）

产品提交为 `ad05d9d`，在验收分支 `b93f5b8` 上进行。DSH 0.3.0-rc.2 和 Node v24.22.3，仅使用隔离 Web、合成会话与本地脚本化响应器。

新增脱敏复现脚本：

- `test/ui-harness.js`：隔离 Web profile 安装、本地脚本化响应器、隔离 Web 启动/停止、官方 `agent-browser` 默认包装调用（不传 `--cdp`，复用已有测试 Chrome 后台标签，不重启浏览器）、会话清理。
- `test/ui-browse-acceptance.js`：生成新的 `test/acceptance.js --drilldown-cards` 合成历史，复制为 control/browse 两个隔离 HOME/会话/插件 SQLite 副本；浏览组通过真实浏览器界面展开三层卡片并浏览侧栏长文本后，两组分别通过 Web 输入框发送相同下一条消息，捕获到达本地脚本化响应器的完整请求并比较。
- `test/ui-silent-acceptance.js`：由 `test/recall-acceptance.js` 生成 silent 召回合成会话，在隔离 Web 中核对宿主实际渲染的折叠行、展开正文、数量/占用与来源字段。

| 命令 | 退出码 | 脱敏工件与结果 |
| --- | ---: | --- |
| `node test/ui-browse-acceptance.js` | 0 | `test/.acceptance-ui-t9/`（`summary.json`、`comparison.json`、`browse-state.json`、`browser-browse-network.json`、`browse-persistence-before/after.json`、`control/request-body.bin|json`、`browse/request-body.bin|json`、`logs/*`、`run.log`）。浏览前后对照通过。 |
| `node test/ui-silent-acceptance.js` | 0 | `test/.acceptance-ui-silent/`（`summary.json`、`state-initial/after-groups/before-click/after-row-click.json`、`network.json`、`recall-acceptance.log`、`run.log`）。静默召回宿主实际渲染核对通过。 |
| `node --check test/ui-harness.js && node --check test/ui-browse-acceptance.js && node --check test/ui-silent-acceptance.js` | 0 | 三份验收脚本语法通过。 |

### 1. 浏览组实际浏览器操作（agent-browser 默认包装后台标签）

- 两组初始历史相同且隔离：control 与 browse 各为独立 HOME、web profile、会话日志、插件 SQLite 与工作区状态副本；两侧打开时均仅显示根完整卡片 1 张。捕获源为当次新建的 `test/acceptance.js --drilldown-cards` 工件（最终为 `test/.acceptance-kaeKQX/on`，记录于 `browse-state.json` 与 `capture.json`）。
- 浏览组展开三层：根完整卡片「展开子项」后可见 3 张（根、中间父卡、兄弟 C 子卡）；中间父卡「展开子项」后可见 5 张（孙卡 A/B 以子卡出现）；孙卡 A「展开详情」后按钮变为「收起详情」，节点由 child 变为 full（5 张卡片均可见）。
- 浏览组侧栏：从根卡片「在侧栏查看」打开右侧面板；选中合成的长日志卡（141 行展示快照）初始为「展示快照」来源并显示官方临时全文提示，首段 `第 1–80 行，共 141 行`；点「下一段」到 `第 81–141 行，共 141 行` 且正文以 `synthetic log line 081` 开头；输入起始行 12、每段 7 行后加载 `第 12–18 行，共 141 行`；切换到第二张合成卡显示 `Second synthetic card for sidebar switching.` 与独立证据，再切回长日志卡。
- 浏览期间浏览器网络日志（清空后重开记录）：6 次 GET 全部发往本地插件的 `/api/context-staging/cards`（1 次）与 `/api/context-staging/evidence`（5 次），全部 200；无 `/v1/`、模型或嵌入请求。浏览前后 browse 副本的会话日志树与插件 SQLite SHA-256 逐项一致（`browse-persistence-before.json` 与 `browse-persistence-after.json`）。

### 2. 相同下一条消息的完整出站请求对照

两组分别通过 Web 输入框发送同一消息 `T9-BROWSE-NEXT-MESSAGE: State the next step without tools.`；本地脚本化响应器各收到恰好 1 条 POST `/v1/chat/completions`，返回脚本化文本 `T9-BROWSE-ACK`（非真实推理）。完整请求原始字节已保存于 `test/.acceptance-ui-t9/{control,browse}/request-body.bin` 与解析后的 `request-body.json`。

| 比较项 | control（未浏览） | browse（展开三层 + 侧栏分页/切换） |
| --- | --- | --- |
| 原始请求字节数 | 101,055 | 101,055 |
| 原始请求 SHA-256 | `8e598bdbcd968343a9c0cec99b6adacb2b3372fcd5acdac2c26e5a0898abd798` | `4f66c064139aca1aa7df69f490a37a1567b1175fa307c1c3e6a7102b435814cd` |
| 归一化后字节数 | 101,043 | 101,043 |
| 归一化后 SHA-256 | `259182bc3abf59fce92378871493d973849e3c5c5088958713fc583ccd1e2767` | 同左（逐字节相同） |
| 顶层字段 | `max_completion_tokens, messages, model, store, stream, stream_options, tools` | 同左 |
| messages / tools | 归一化后逐字相同 | 同左，`tools` 逐字相同 |

原始请求只存在 2 处差异，均来自宿主注入的动态系统提醒，不是浏览内容：

1. `messages[35].content[0].text`：`Current DeepSeek Harness Web GUI URL` 分别指向两个隔离 Web 服务器的不同本地端口（各 1 次）。
2. `messages[37].content[0].text`：`Time sampled while preparing turn 2, step 1` 与 `Elapsed since the preceding model-visible message` 相差约 4 秒（各 1 次）。

仅把这三类宿主动态字段（Web GUI URL、采样时间、距上条消息经过秒数）归一化后，原始字节、messages、tools 全部相等，`unexpectedNonHostDiffCount=0`。标记计数两组完全一致：下一条用户消息 1、根结论 3、中间结论 2、孙卡 A/B 各 2、兄弟 C 2、穿插用户指令 2；仅存在于侧栏合成种子/浏览过程的 `synthetic log line`、长日志结论、切换目标卡结论均为 0，说明浏览没有向出站请求注入额外内容。该结论仅为本地脚本化请求对照，不代表真实模型收益或质量。

### 3. 静默召回标记、数量与占用在宿主的实际表现

使用当次 `test/recall-acceptance.js` 生成的 silent 会话（工件 `test/.recall-4wxAdd`，会话 `session-db8af109-b30a-44b4-b1f8-eda4419a1732`；摘要见 `test/.acceptance-ui-silent/summary.json`）。隔离 Web 中未发送任何消息：脚本化响应器请求数 0，浏览器无模型/嵌入网络请求。

- 默认展开轮次过程组后，召回消息由宿主原生渲染为流程内折叠的上下文注入行：`data-chat-flow-kind="context"`、可见、`aria-expanded="false"`、未展开正文；行文本为「上下文注入 / context-staging」（`state-before-click.json`）。
- 点击该行后展开：`aria-expanded="true"`，宿主显示正文 `Context Staging recall (1 clue, 45 tokens; cards only, not opened):` 及线索 `cs-a1cc669f-... [stage] 温度传感器校准: 温度传感器校准记录确认基线稳定可靠。`；同屏来源字段显示 `recall {"collapsed":true,"silent":true,"count":1,"usedTokens":45,"clues":[...]}`（`state-after-row-click.json`）。
- 结论：宿主实际折叠并展示 1 条线索 / 45 Token 占用；`silent:true` 与 `collapsed:true` 保留在来源元数据并随展开可见，但宿主没有为 `silent` 提供不同的折叠视觉样式（仍为原生上下文注入折叠行）。

### 4. 清理与未测项

- 两个脚本均在 `finally` 中关闭本次创建的浏览器标签并终止会话 daemon、停止隔离 DSH Web 进程（`summary.json` 的 cleanup 记录：Web 进程 `code=0, signal=null`，responder 与 browser session 关闭）。运行后检查 `/tmp/agent-browser/t9-*` 无残留会话文件，隔离 Web 进程已退出；未重启共享测试 Chrome。
- 浏览验证不评估真实生成质量、移动端视口或像素差异。宿主未对 silent 提供独立视觉区分。

### 5. 独立复跑

每次运行使用独立临时目录，避免覆盖已有证据。浏览与静默脚本再次退出 0，三个测试标签及对应 CLI 会话均关闭。浏览前后出站请求在归一化后完全一致，非宿主字段差异为零。原始捕获内容只保留在本地。
