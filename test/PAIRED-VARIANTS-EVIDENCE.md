# #85 种子材料与配对验收

对应父规格 T10 中的固定基准、种子变体和输入隔离。基准提交为 `704f6d21817f0dbdfc02332e6e93856f6d56a369`。

## 复跑

在仓库根目录执行。使用已安装的官方 DSH CLI 和随附 Node。

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" --test test/paired-variants.test.js test/long-session-material.test.js test/version-fidelity-material.test.js
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/paired-variants.js --fixed
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/paired-variants.js --seed t10-private-fixture-alpha
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/paired-variants.js --replay test/.acceptance-session-files-paired-jA3FVp/fixture-manifest.json
```

`--fixed` 使用 #83、#84 原始材料。原 `--long-session-31` 和 `--version-fidelity-five-stages` 入口可单独运行。`--seed` 用同一个清单依次驱动每套场景的两臂。`--replay` 先检查清单校验值，再按所记的版本和种子复算材料。

## 原始证据与后续接入

`Paired evidence` 行给出本次配对清单和报告目录。`fixture-manifest.json` 包含生成器版本、种子、按场景分组的相对材料及 SHA-256。夹具驱动在会话结束或失败后保存清单。每套场景的 `pair-report.json` 关联两臂的独立宿主会话、随机运行目录、材料校验和原件及最终工作文件的逐文件哈希。各臂目录保留实际的 `.requests.json`、`.out`、`.process.json`、`.err` 及场景证据。

后续验收可从 `paired-variants.js` 的 `createPairedManifest(seed)` 一次取得两套材料，然后把同一场景材料传给 `checkLongSession` 或 `checkVersionFidelity`。两臂分别提供自己的 `root`、`cwd`、`evidenceDir` 和会话驱动。清单用于驱动和判分，模型端只收到任务及当时由工具产生的合法展示。日志原件和历史版本归档在会话结束后落盘，模型请求内没有私有清单、评分报告或另一臂路径。

本回放使用本机脚本化模型端点，验证两套场景和配对输入机制。#86–89 可复用材料入口执行真实模型验收与后续对照。

长会话在移除日志前中止时，已经生成的日志留在工作目录。进入第 29 轮后中止时，驱动在模型退出后从材料清单重建原始日志。换版场景只归档工作目录中已经写入完毕的源码和日志版本。场景和归档都失败时，保留首个场景错误并单独记录归档错误。

## 回放结果

- 固定配对退出 `0`，证据目录 `test/.acceptance-session-files-paired-oXYhcx`。材料 SHA-256 为 `c4c10d66eaee019c93fda6954111ae75bd84c5636621eb6a03fa8a073786fb5d`。
- 种子配对退出 `0`，证据目录 `test/.acceptance-session-files-paired-jA3FVp`。材料 SHA-256 为 `2dfd3897f32b2cfe8539932257569d45c3f303c28e8d55beded3224d6cf059f1`。
- 两套材料各产生四个独立会话，记录 284 次模型请求及两臂共 98 份原始文件。每个长会话完成 31 轮和 23 份日志检查。每个换版会话完成五阶段、12 次换版、七种工具组合，答对、原文送达和逐字恢复均为 13/13。组内归档及工作文件哈希一致，第二臂运行后第一臂的文件哈希仍一致。
