# #27 统一候选验收记录

候选：`ad05d9d093de60c8c9bdbacde9f08cd9c612b06f`（`issue/27-release-candidate` 工作树，已快进 main）。
隔离宿主为 DSH `0.3.0-rc.2` 与 Node `v24.22.3`。测试使用独立 HOME、profile、工作区及合成夹具。外层保持 workspace-write，PTC 测试沿用隔离配置，未改日常环境。
只调整验收脚本和证据，未修改插件源码及包配置。本地复用了 sqlite-vec 0.1.9 与 darwin-arm64 缓存。

## 验收结论与复现条件

**已完成联合复测，仍有宿主显示和测量缺口。** 165 项单测通过。正式插件文件与主线候选逐项一致。

- [T1 真实请求对照](T1-RC.md) 已验证原文标记、工具配对、单张结论和逐字回读。提交后下一请求少 2,419 个输入 Token，计入回读后四次合计少 2,239 个。
- [T4 成本对照](COST-RC.md) 完成 15 组、189 次真实请求。两次 60 秒超时后改为 180 秒上限。测试门槛 1 Token，自动召回关闭。相同预算下总输入少 9,280，输入减缓存多 4,256。严格匹配 B 组 24/63、C 组 26/63，不足以认定质量或速度提升。
- [T9 浏览对照](UI-RC.md) 用相同会话副本分别发送消息。剔除宿主端口和时间后出站请求完全一致。响应器为本地脚本。静默标记可见但宿主未区别呈现。
- 旧版与当前候选均为 0.1.0。升级通过官方 CLI 在同一隔离 profile 更换本地链接，未验证注册表版本升级。旧版可用本仓库提交 `4a774b4d5ef3e74b0cb02cd840dde56450f1b0c3` 的只读检出。

```sh
export STAGING_PREVIOUS_CANDIDATE=/path/to/previous-checkout
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
node test/release-lifecycle.js
npm test
```

## 生命周期与脚本化回归

-  T1–T3、T5–T8、T10–T11 脚本化全矩阵与全部现有非成本/非 Web/非 `--real` 模式均通过，退出码均为 `0`（见下表）。
- 原生插件独立安装、旧候选升级、卸载及卸载后宿主原生行为/官方资产核对通过，由新增验收脚本 `node test/release-lifecycle.js` 验证，退出码 `0`。
- 新增一项验收夹具时序修正（`test/fixture.js`，仅测试夹具）：修正前 `--safe-cancel` 与 `--safe-cancel-stop` 红轮退出 `1`，修正后均退出 `0`。功能源码未改，详见下文。

## 1. 原生插件安装、更新、卸载与宿主资产

脚本：`node test/release-lifecycle.js`，退出码 `0`，工件目录 `test/.acceptance-release-jLTHgK/`（含 `summary.json`、install/upgrade/uninstall 日志、各场景 `requests.json`/`usage` 等价捕获与 `runs/*/process.json`）。

旧候选来源：只读兄弟工作树 `../18-quota-pause`（已确认旧候选，兼容本机 DSH rc-2）复制到隔离临时目录；新候选从当前工作树复制到隔离临时目录，分别以官方 CLI 离线安装。

真实版本区别（同包名/同版本号 `0.1.0`，文件内容与能力不同；记录哈希而非仅看版本号）：

| 项 | 旧候选（18-quota-pause 副本） | 当前候选（ad05d9d 副本） |
| --- | --- | --- |
| index.js 字节 | 77,840 | 217,150 |
| index.js SHA-256 | `3e4c875f347016752d5d7fc24ebdf0fee607ef1a92811e93c7dd3cec8d5b029a` | `b0746f8a6f972b27dfa82633427be628a217423829f9870ccabf7e3a0acd30c1` |
| package.json SHA-256 | `5ca7c7a96aca4617f50e770f57e0a8e7e53754ff7659a4fd18d4b54b58894b02` | `815ac491820affeaa603c1cf48472546570bac445641d7f985de686a2bf9303c` |
| 公开工具 | stage / phase / merge / read（4） | 上述 4 个 + search / review / backfill（7） |
| 依赖声明 | 无 sqlite-vec 可选依赖 | `optionalDependencies.sqlite-vec 0.1.9`；client 注入 settings + conversation + chat |

执行步骤与观察（均为隔离 profile/headless，官方 CLI 退出码 0）：

1. **安装旧候选**：`dsh plugin --profile headless add link:<old-copy> --offline --ignore-scripts` → `0`。profile `bundles` 含 `dsh-context-staging`，`node_modules/dsh-context-staging` 解析到旧副本。脚本化旧候选会话 4 次本地环回请求：首次展示原始 7,340 字节合成结果，随后同调用 ID 替换为卡片并可按 ID 逐字回读；旧 SQLite 中卡片行可读。
2. **升级到当前候选**：`dsh plugin --profile headless add link:<new-copy> --offline --ignore-scripts` → `0`。同一 profile 仍只有一个 `dsh-context-staging` bundle，依赖链接改指当前候选，`package.json` 的 `./client` 导出存在。重开旧会话（同一 Session ID）：新工具 `context_staging_search` / `context_staging_backfill` 出现；旧卡被升级后的全文检索命中（含旧卡 ID 与结论）；按旧 ID 回读与升级前 7,340 字节原文逐字一致。
3. **官方 Spill 对照前资产**：在当前候选会话中触发官方 Spill（`spill-policy maxInlineTokens=500` + 隔离 `spill-local` 根，`cleanupPeriodDays=0`）：首次展示为带定位符的官方省略预览（不含中段独有标记），官方外置文件位于隔离根内并含完整合成内容；插件只收起已展示预览，按 ID 回读精确等于该预览。
4. **卸载**：`dsh plugin --profile headless remove dsh-context-staging` → `0`。profile `package.json` 中 bundle 与依赖均移除。卸载前后官方资产清单逐文件 SHA-256/字节完全一致：1 个官方 Spill 文件、4 个会话文件、2 个投影缓存文件；插件自有 `storages/context-staging/snapshots.sqlite` 字节也保持一致（卸载不自动删除插件数据）。观察：pnpm remove 在该隔离 profile 的 `node_modules/` 留下了 `dsh-context-staging -> ../../../../new-bundle` 符号链接；但后续 DSH 请求的工具定义中已无任何 `context_staging_*` 工具，bundle 清单亦无该插件，宿主按未安装运行。
5. **卸载后原生行为**：
   - 新会话原生 Spill：首次预览定位符归一化后与卸载前一致（官方省略中段）；原生 `read` 显式读取官方定位符得到 8,337 字节（含独有标记与截断通知），原官方 Spill 文件内容未被改动；请求工具列表不含 `context_staging_*`；宿主退出 `0`。
   - 重开卸载前已保存的会话：同一 Session ID 成功加载，历史中仍保留插件当时写入的卡片结论与来源，请求工具列表无插件工具；退出 `0`。
   - 原生压力裁剪与摘要：启用官方 `compaction-basic` + `tool-result-pruner`（无插件 bundle），脚本化会话触发一次官方摘要请求，宿主 stderr 记录 `compaction/prune failed:false`、`compaction/summary failed:false`、`compaction/end failed:false`，下一条正常请求包含原生摘要检查点文本；退出 `0`。

旧候选尝试记录：最初尝试用起始基线 `../9-native-handoff`（其 manifest `engines.dsh` 仅为 `0.3.0-rc.1`）安装到 DSH `0.3.0-rc.2`，官方 CLI 以退出码 `1` 拒绝：`installation rejected: Plugin dsh-context-staging@0.1.0 is incompatible with dsh 0.3.0-rc.2: requirements {"engines.dsh":"0.3.0-rc.1"}`，并提示需要显式 exact-version exemption。按约束未授予豁免、未绕过引擎检查，改用 `18-quota-pause` 旧候选完成升级验收。

## 2. 全矩阵命令、退出码与工件

日志保存在 `test/.acceptance-release-logs/*.log`；捕获目录均在 `test/` 下的忽略目录，保留合成脱敏数据。

| 命令 | 退出码 | 工件与关键断言（脚本化环回） |
| --- | ---: | --- |
| `npm test`（最终复跑） | 0 | 165 tests / 165 pass / 0 fail / 0 skipped，含安装版 DSH 注册测试、客户端/逐级展开/侧栏、检索/向量/召回/配额/清理/恢复回归 |
| `node test/acceptance.js --native` | 0 | `.acceptance-zsYSbY/{off,on,save-failure}`，各 4 请求；下一请求原文消失、单卡、逐字回读；保存失败保留原文 |
| `node test/acceptance.js` | 0 | `.acceptance-M06XCp/{off,on}`，各 4 请求；PTC 单输出开关对照 |
| `node test/acceptance.js --phase` | 0 | `.acceptance-0O0URy/{off,on,save-failure}`，各 6 请求；第 5 条消息 52,595→43,598 字节，保存失败保留原文 |
| `node test/acceptance.js --auto-stage` | 0 | `.acceptance-pxILVg/{off,on}`，各 5 请求；第 5 条 52,330→43,790 字节，结论一次、未决保留、重开 |
| `node test/acceptance.js --multi-range` | 0 | `.acceptance-On7tZX/{off,on}`，各 6 请求；第 5 条 55,319→44,321 字节，A/Git/B 穿插配对与 phaseValue 保留 |
| `node test/acceptance.js --multi-range --multi-range-prune` | 0 | `.acceptance-yi4piQ/{off,on}`，各 6 请求；官方裁剪 A 保留配对，B 独立提交；48,692→46,261 字节 |
| `node test/acceptance.js --batch` | 0 | `.acceptance-ZrL4qn/{off,on}`，各 6 请求；门槛 3,277，两张独立任务卡分别回读；61,521→44,887 字节 |
| `node test/acceptance.js --pressure-check` | 0 | `.acceptance-jTlFoQ/{off,on}`，各 6 请求；低于批量门槛的登记阶段跨 80% 提前线收起一次，持续高占用不重复提交 |
| `node test/acceptance.js --merge-cards` | 0 | `.acceptance-yKsYnB/on`，13 请求，第 10 请求为重开首请求；父卡替代子卡、carry 保留、父→子→证据逐级回读，evidenceDigest `343dba32…` |
| `node test/acceptance.js --drilldown-cards` | 0 | `.acceptance-dz0QBi/on`，15 请求；中间父卡第 10、根父卡第 14 请求出现，共 2 子项，根合并后仅一条根卡 |
| `node test/acceptance.js --retain-lines` | 0 | `.acceptance-UZW1jd/{off,on}`，各 7 请求；CRLF/尾空格/截断通知/范围回读逐字通过；61,746→45,386 字节 |
| `node test/acceptance.js --native --session-reference` | 0 | `.acceptance-nW81Cf/{off,on,save-failure}`；原始事件/投影校验、官方裁剪、插件替换、重开定点回读与跨会话拒绝通过（详见第 3 节） |
| `node test/acceptance.js --native --session-reference --history=10000` | 0 | `.acceptance-HfDgbO`；增加 10,000 条仅日志历史，重开后 historyEvents=10053，定点读取与 53 条对照一致 |
| `node test/acceptance.js --native --native-handoff` | 0 | `.acceptance-QceS5X/{off,on}`；关闭组 6、开启组 9 请求，官方裁剪/压力摘要后单条历史提示及重开逐字回读 |
| `node test/acceptance.js --native --workspace-lifecycle` | 0 | `.acceptance-gUQxqP/{off,on}`；关闭 4、开启 10、停用重开 4、重新开启重开 2 请求；同 Session 历史在停用后精确回读，关闭期间不追溯 |
| `node test/acceptance.js --native --snapshot-review` | 0 | `.acceptance-n8ucHz/on`，13 请求；unchanged/changed/corrected 三态、历史原文不变、旧卡附明确纠正提示、纠正可单独回读 |
| `node test/acceptance.js --native --dedup-snapshots` | 0 | `.acceptance-uOHS2w/on`，13 请求；同源展示副本复用 bodyBytes=7340、第二张同源卡新增存储 0 字节，2 次回读与 2 次跨会话拒绝 |
| `node test/acceptance.js --native --manual-cleanup` | 0 | `.acceptance-yLPktA/on`，31 请求；未认证 401、运行中清理 409、释放快照后保留卡片、缺失原文/缺失卡片提示及宿主历史重开通过 |
| `node test/quota-acceptance.js` | 0 | `.quota-acceptance-4esozc`；默认额度 2,147,483,648；80%/90% 各一次提醒、运行会话保护、自定义释放顺序持久化与恢复默认、释放并到达目标、官方哨兵文件未变 |
| `node test/quota-pause-acceptance.js` | 0 | `.quota-pause-acceptance-7Be9HH/{expand,release}`；超额暂停新增压缩并保留已写入卡/原文/官方 Spill 预览，暂停期间回读与原生读取可用，扩容或释放后无需重启恢复，通知顺序 warning-low/high/reclaim/paused/resumed |
| `node test/acceptance.js --safe-cancel` | 0 | `.acceptance-Af8PwJ/on`，6 请求；before-snapshot 0 卡 0 替换 → after-snapshot 1 卡 0 替换 → after-commit 1 卡 1 替换；源工具累计执行 1 次，逐字回读 SHA-256 `6d964522…`（见夹具修正说明） |
| `node test/acceptance.js --safe-cancel-stop` | 0 | `.acceptance-krq8rz/on`，6 请求；停止后源原文继续出站，随后重试只替换一次，源工具只执行一次 |
| `node test/acceptance.js --safe-cancel-prune` | 0 | `.acceptance-REVzJT/on`，5 请求；保存后官方裁剪替换预览，卡片不覆盖原生结果，原归档可按 ID 读取 |
| `node test/acceptance.js --native --search` | 0 | `.acceptance-NKEAUx/on`，18 请求；中文关键词、精确 ID、纠正筛选、跨层去重与路径、分页 [2,1]、Token 预算 [415,1000] |
| `node test/acceptance.js --native --hybrid` | 0 | `.acceptance-RgfZMS` 4 组各 8 请求；仅经本地 GMD 嵌入代理（127.0.0.1:54841/v1，禁重定向）得到 768 维；关键词/同义改写 hybrid、synonymTop=true、embeddingInputs=5、原始输出未嵌入；离线/缺配置/扩展失败均降级 fts 且后两组无嵌入请求 |
| `node test/acceptance.js --native --backfill` | 0 | `.acceptance-JyPPX9/on`，18 请求；离线期间压缩与全文不等待，恢复后自然事件限量补齐 checkpoints [2,4,6,6]、maxActiveCards=1、offlineAttempts=18、手工补齐 completed requested=2 embedded=2 remaining=0、无空闲轮询、原始输出未嵌入 |
| `node test/rebuild-acceptance.js` | 0 | `.acceptance-Dg9qVX`；重启/兼容地址变化向量不变；切到同维不兼容模型别名后旧向量清除、重建期间 fts 与卡片/证据可读、按批重建后 hybrid，其他会话旧向量清除且不重建，host history/profile/workspace 不变 |
| `node test/recall-acceptance.js` | 0 | `.recall-jPuPe8`；6 场景：核心 1 条 45 Token、短确认/无关 0；5 卡取 3 条 88/200 Token；工作区/全局/压缩组合；关闭 0 次；silent+collapsed；超时部分等待 359ms、无结果 418ms、迟到 900ms 不再注入、冷却嵌入 0 |
| `node test/spill-acceptance.js` | 0 | `.acceptance-f15XG2`；六组（spill/s-off/no-budget/no-backend/spill-failure/stage-failure）安装与宿主均退出 0；首次展示隔离、写入失败降级、过期后正式引用/旧 SQLite 预览重开回读通过 |
| `node test/spill-acceptance.js --ranged` | 0 | `.acceptance-XR3Rwg`；范围回读保留官方 `[...]` 中段边界、截断提示与 Spill 通知，不恢复未读中段 |
| `node test/spill-acceptance.js --crash-recovery` | 0 | `.acceptance-kYF1Fg`；snapshot-write/snapshot-saved/replacement-durable/outcome-unknown 四组首进程 SIGKILL 后重开均退出 0，官方 Spill 文件过期后按保存证据恢复 |
| `node test/release-lifecycle.js` | 0 | `.acceptance-release-jLTHgK`；旧装→升级→卸载→卸载后原生行为/资产核对通过（详见第 1 节） |
| `node --check test/release-lifecycle.js && node --check test/fixture.js` | 0 | 语法检查通过 |
| `npm_config_cache="$PWD/test/.probe/npm-cache" npm pack --dry-run --ignore-scripts` | 0 | 干燥运行列 8 个文件：README、client.js、cordis.patch.yml、icon.svg、index.js、locale/en.json、locale/zh.json、package.json |

## 3. 官方共存：`#1` 五项结论与本轮复核

对应现行 `test/EVIDENCE.md` 的首波验证；本轮在统一候选上重跑 `--native --session-reference`（`.acceptance-nW81Cf`）、`--history=10000`（`.acceptance-HfDgbO`）、`--native --native-handoff`（`.acceptance-QceS5X`）、`--pressure-check`（`.acceptance-jTlFoQ`）与 Spill 三模式（`.acceptance-f15XG2`、`.acceptance-XR3Rwg`、`.acceptance-kYF1Fg`）。

1. **公开 Session 定点读取（原事件 + 投影 + 跨会话拒绝）**：关闭组与开启组首次出站均含两块展示文本（原始/投影摘要相同，wire digest `6d9645221045211467b10c3ca7ab8b44ce2cf454f90c4eb42541cd9c70dfdfb8`，raw/projected 摘要 `d9576bc4…`），`foreignRejected=true`，块数 2；未展示嵌套对象从未进入请求。
2. **原位替换后按原标识回读**：插件替换组 `cardOnSurface=true`、`onSurface=false`、`officialPrune=false`，重开后仍按原事件序号读出原两块展示内容；关闭组未产生卡片。Spill 六组中成功外置/无预算/无后端/保存失败均按展示预览与显式原生读取区分，删除隔离 Spill 文件并 `ENOENT` 后，正式引用与旧 SQLite 展示副本仍可恢复预览，范围回读保留原省略通知。
3. **重启后同一引用可用**：开启组与关闭组重开进程均退出 0；同一 `ref` 在 before/after/reopened 三阶段保持，`historyEvents=53`（`--history=10000` 为 `10053`），重开首个请求耗时约 0.8–1.7 秒（含独立宿主启动），插件/宿主进程无残留子进程。
4. **官方裁剪/原生压缩后回读与接续**：关闭组 `officialPrune=true` 且下一请求含 `[... tool result middle pruned ...]`、原中段标记消失，重开仍可读原事件；`--native --native-handoff` 关闭组 6/开启组 9 请求，官方裁剪与压力摘要成功后开启组仅追加一条历史查询提示、按 ID 与重开后逐字读回 7,340 字节；`--pressure-check` 持续高占用不重复触发。
5. **固定片段读取成本**：53 条日志对照重开首读约 0.024–0.038 ms、2,000 次热读约 0.49–0.53 ms、读取阶段 fsReadOperations=0、RSS 增量约 0–32 KiB；10,053 条日志首读约 0.030–0.060 ms、2,000 次热读约 0.73–0.82 ms、fsReadOperations=0、RSS 增量约 0.85–0.88 MiB；宿主重开进程累计 CPU/RSS 单列在捕获报告中。样本为单次运行且含并发/调度波动，不作为性能上限。

卸载后的追加核对见第 1 节：官方 Spill 文件、会话日志、投影缓存与插件 SQLite 在卸载前后字节一致；卸载后官方 Spill 预览/显式读取、已保存会话重开、原生压力裁剪与摘要均继续工作且工具列表无插件工具。

## 4. 验收夹具修正（仅测试脚本）

文件：`test/fixture.js`（`registerCancellationFixture` 的 after-snapshot 观察条件）。

- 红轮：`node test/acceptance.js --safe-cancel` 与 `--safe-cancel-stop` 均退出 `1`，工件 `.acceptance-wCATwi`、`.acceptance-7UIe8D`。断言差异：预期 after-snapshot `snapshots:1`，实际 `snapshots:0`；`STAGING-CANCEL` 记录为 before-snapshot 0 / after-snapshot 0 / after-commit 1。日志见 `test/.acceptance-release-logs/acceptance-safe-cancel.log` 等（最终绿轮已覆盖同一日志路径，红轮工件目录保留）。
- 原因：候选在会话初始化/自动召回路径可能提前创建 SQLite 文件，夹具原先只等待 `existsSync(snapshotPath)`，在快照行尚未提交时就提前注入 after-snapshot 用户消息，插件按新消息保护拒绝替换，导致边界观察落空；不是功能回归。
- 修正：观察条件改为在只读连接中轮询当前 `session_id` 至少存在一条 `snapshots` 行，再注入边界消息；未改插件源码、配置或数据库结构。
- 绿轮：`--safe-cancel` 退出 `0`（`.acceptance-Af8PwJ`）、`--safe-cancel-stop` 退出 `0`（`.acceptance-krq8rz`）、`--safe-cancel-prune` 退出 `0`（`.acceptance-REVzJT`），边界观察均为 before 0/0/1、after 1/0/1、after-commit 1/1/1（prune 组无 after-commit），源工具均只执行一次。

## 5. 缺口、边界与残留

- 旧候选 `9-native-handoff`（rc-1-only engines）无法在 DSH `0.3.0-rc.2` 直接安装；官方 CLI 要求显式 exact-version exemption，本验收未授予也未绕过，改用同样经确认且兼容 rc-2 的 `18-quota-pause` 作为升级前版本。若发布要求覆盖所有历史 rc-1 旧版升级，需要单独确认是否允许该豁免或提供兼容版。
- `pnpm remove` 后隔离 profile 的 `node_modules/dsh-context-staging` 符号链接残留（manifest 与 bundles 已移除，DSH 实际未加载插件，工具列表无插件工具）。是否属于官方 CLI 清理缺陷需上游确认；本验收未手工删除该链接以保留原始观察。
- 卸载保留插件自有 SQLite 文件不变；符合“官方资产不被动、插件暂停任务释放”的已验证范围，若产品要求卸载自动清除插件数据需另行定义并验收。
- 原生独立的 `tool-result-pruner` 只在官方 `compaction-basic` 压力/溢出路径调用，因此卸载后原生裁剪以压力场景中的 `compaction/prune` 事件验证；未单独构造无插件的手工 prune 触发脚本。
- 所有验收子进程均由 `spawn` 等待退出（观测 code=0；崩溃组为预期 SIGKILL 后重开成功）；无遗留后台作业。`/bin/ps` 在沙箱内可能不可用，未做系统级进程表独立核验。工件与日志均位于工作树忽略目录 `test/.acceptance-*`、`test/.recall-*`、`test/.quota-*`，`node_modules/sqlite-vec*` 为本地只读缓存复制。
