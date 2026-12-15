# #83 自有 31 轮连续任务回归

对应父规格 T8。基准 `ccc4a6b515100b9c403ba68dd6004f18f3bc1f56`。

## 复跑

在本插件仓库根目录执行。以下路径对应本次使用的 DSH `0.3.0-rc.2` 和 Node `24.22.3`。

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --long-session-31
```

每次运行使用工作树内独立的 headless profile，只在 `127.0.0.1` 提供脚本化模型响应。31 次 CLI 调用用同一个官方会话标识重新打开同一会话。脚本根据实际 HTTP 请求中的资料执行下一步，官方 DSH 负责编排工具和会话，插件负责压缩与历史回读。这是可重复的宿主机制回归，自主模型能否发现资料及自行完成任务需要单独验收。

`Evidence:` 行给出本次证据目录。各轮的 `.requests.json` 是实际 HTTP 请求内容，`.wire-bytes.json` 保存每次请求的原始字节数，`.out` 保存官方 JSON 会话、轮次、工具调用、工具回执与最终状态，`.err` 和 `.process.json` 保存进程诊断及退出状态。即使某轮失败，已捕获的请求和回执也留在该目录。

## 定向验证

- 入口接入前，带 `--long-session-31` 调用无法生成新场景完成回执，回执检查退出 `1`。入口接入后、场景实现前，专用命令因缺少场景模块退出 `1`。
- 场景初版运行退出 `1`。证据目录 `test/.acceptance-session-files-g5w8PU` 中的官方回执确认同一会话第 1 至 30 轮完成。第 31 轮写入和回读交接文件完成，原生 Bash 因本机无法叠加 Seatbelt 沙箱报 `SandboxUnavailableError`。
- 第二遍退出 `1`。`test/.acceptance-session-files-XpoJZV` 的第 28 轮真实请求显示用户内容为文本块数组，初版解析按字符串拼接导致约束提取失败。修订同时兼容字符串及文本块。
- `env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --fixed-tools` 退出 `0`。
- `env -u NODE_PATH "$DSH_NODE_EXECUTABLE" --test --test-reporter=dot test/session-files.test.js test/history-access-unicode.test.js` 退出 `0`，通过 141 项。

## 通过记录

`--long-session-31` 最终候选退出 `0`。原始证据在 `test/.acceptance-session-files-yD1jH2`，官方会话标识 `session-4dee97a8-054d-46fc-a0de-d38a4a690196`。按 31 份 `.out` 与 `.process.json` 交叉核对，轮号连续且全部正常完成，每个工具调用对应一份完成回执。66 次实际 HTTP 请求的最大原始请求体为 83,666 字节。

- 第 1、7、13、19 轮建立并更新约束。第 13 轮关闭容量核查，交接只保留负责人确认和上线日期。23 份合成日志各有 180 行，逐份核验计数和提取，共 23 个不同的提取值。
- 第 28 轮从收到的用户消息文本块提取历次约束与未决项。该轮只发 1 次请求，官方回执无工具调用。
- 第 29 轮在原日志目录移出工作区后，只调用两次历史目录和一次范围回读。回读前的三次请求不带目标行。第 15 轮实际送达的展示行与回读行逐字一致，SHA-256 为 `fb716e465bfa1e8122487702d6b2fe33bc826f7fa0452516e7026cc704483883`。第 30、31 轮的首个请求保留原调用与 `retired: true` 配对回执。
- 第 30 轮读取约定与旧配置，经原生 `edit` 修改并使用原生 `read` 回读。实际配置 `workspace/long-session-config.json` 为 37 字节，SHA-256 为 `d9376f0ca5c9c194aaf85a69b8ce59562697a8c22b320d27921558b1c4a0eae8`。
- 第 31 轮读取约定和现配置，写入并读回交接文件。实际文件 `workspace/long-session-handoff.txt` 为 107 字节，SHA-256 为 `1511a4a6d19688590b06a34f00e994c67894c8e8bfdaaf7c7afc958d4da72f32`。宿主执行绑定到这份合成配置的行为工具，回执为 `{"accepted":true,"attempts":5}`。该工具定义在 31 轮保持一致，只在最后一轮调用。
