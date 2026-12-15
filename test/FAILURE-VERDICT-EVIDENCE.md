# #86 失败归档与原判复现

对应父规格故事 26 和 T12。工单基准为 `2484add293f8f444ed61ac0997fc4a55f7a4532e`。

## 离线复判

在仓库根目录用 Node 24 运行下列命令。复判从封存文件读取原数据，按记录的清单版本和种子复算材料校验，核对归档 SHA-256，再用原判规则复算并核对逐例差异。归档中的失败会正常重现并输出 `passed: false`。CLI 退出 `0` 表示复判成功，缺档、篡改、材料不一致或原判无法重现时退出 `1`。

```sh
env -u NODE_PATH node test/failure-verdict-replay.js --replay test/failure-verdict-five-stages.json --seed t10-private-fixture-alpha
env -u NODE_PATH node test/failure-verdict-replay.js --replay test/failure-verdict-long-session.json
env -u NODE_PATH node --test test/failure-verdict-replay.test.js test/paired-variants.test.js test/long-session-material.test.js test/version-fidelity-material.test.js
```

测试把 CLI、它的 Node 模块和两份归档复制到只有这些文件的新目录，再用空环境实际启动 CLI。`--revision <json>` 接受 `{id,cases:[{id,expected}]}`，对同一份实际数据另计，输出原判与修订判定。长期回归核对漏读在答案正确的同时仍保留 `delivered: false` 和 `verbatim: false`，修订答题口径时也保留两项覆盖缺口和旧分。替换须逐份出现不同的短引用，局部替换和单纯修改原展示都不算通过。

## 已封存样例

- `failure-verdict-five-stages.json` 记录 DSH `0.3.0-rc.2` 和 Node `v24.22.3` 本次隔离复跑。清单 SHA-256 `2dfd3897f32b2cfe8539932257569d45c3f303c28e8d55beded3224d6cf059f1`。完整五阶段通过 12 次换版、7 种组合及逐版三项保真检查。归档额外保留第一组通过的真实回读，以及错版、漏读、短引用、校验值截断、换行差异、请求了另一版本的题意反例和关闭成批替换的混排对照。位置以零起始请求索引、调用标识和一起回放的材料版本记录。混排原判从真实工具调用、两次模型请求的原展示哈希、短引用标志和进程回执得出。宿主进程正常退出，成批替换明确关闭。其他反例用真实送达的合成片段构造，模型归因示例来自受控截断。
- `failure-verdict-long-session.json` 留存 #83 实际失败。固定清单的种子为 `null`。第 31 轮 `g5w8PU` 中写入、读取完成，Bash 报 `SandboxUnavailableError`，宿主退出 `1`，归因为环境。第 28 轮 `XpoJZV` 的真实请求含 `region=eu` 文本块，旧解析将约束判缺失，无工具调用且宿主退出 `1`，归因为评分。归档保留两份原始请求、回执与进程记录的 SHA-256，以及可逐项复核的脱敏事实。第 83 号已修订的文本块解析与自有行为工具通过现有 `--long-session-31` 入口重新验证。

上述样例没有发现新确认的产品插件缺陷。混排压缩和逐字回读的正向检查仍由后续每次五阶段回归覆盖，受控漏压继续作为长期反例。线上自主模型和服务未参与。

## 重新采集五阶段失败归档

以下命令在独立 headless profile 中运行既有五阶段夹具，仅调用本机脚本化端点，使用同一份有种子材料和正常场景的请求，另外保存 `Failure verdict archive` 所指的脱敏 JSON。版本页、材料原件、原始请求、原始回执和诊断仍归原隔离运行目录。封存 JSON 只携带复判所需片段、调用位置、参数和校验。

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --version-fidelity-five-stages --archive-failure-verdicts t10-private-fixture-alpha
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --long-session-31
```

本次隔离采集证据目录为 `test/.acceptance-session-files-ota6E3`，修订后的 31 轮复验在 `test/.acceptance-session-files-pAdv9J`，两个命令均退出 `0`。脱机与材料测试退出 `0`，通过 11 项。

在工作树内的隔离副本中，把首个版本的预期重试值临时改为 `-1`。官方会话实得 `88`，采集命令保留首个断言并以 `1` 退出。脱机复判以 `0` 退出，复现 `88` 与 `-1` 的区别。原始证据位于 `test/.acceptance-failure-fault-8GL0uc/test/.acceptance-session-files-yULwxu`。尚无足够证据定责的意外失败归为未覆盖，等待复核。归档入口只接收本仓合成夹具。安全检查可拒收常见路径和明文凭据。无法安全按原样保存的断言值以校验值记录，仅支持事后匹配。未捕获原输入的异常保留失败位置和现有回执，由维护者结合原隔离证据确定原因。
