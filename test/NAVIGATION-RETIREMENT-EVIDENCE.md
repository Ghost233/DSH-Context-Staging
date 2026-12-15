# #67 纯导航收起验收

基准为 `2bc13f089346d9df890b9ce2eb0f10a645f7b205`。验收使用 DSH `0.3.0-rc.2`、Node `24.22.3`、隔离 headless profile、原生工具注册和脚本化回环 OpenAI 兼容服务。日志中的实际模型请求由 DSH 发送给回环服务，结果用于验证机制。

## 复跑

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --navigation-retirement
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --shared-read-window
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --bounded
env -u NODE_PATH node --test test/session-files.test.js test/history-access-unicode.test.js
```

## 定向回归

- 基准新增首个用例后，`env -u NODE_PATH node --test --test-name-pattern="explicitly finished directory" test/session-files.test.js` 退出 1，未收起的上一页产生 `0 !== 1`。实现后同一命令退出 0。
- 文件模式回归退出 0，58 项通过。覆盖明确完成后的重放、未确认、跳到不相干分支、改变游标要求的页大小、工具失败、显示成功但宿主标记中断、步骤未结束、调用 ID 无法消歧、用户插话、快照消失或损坏、持久化失败及期间取消。
- `--shared-read-window` 退出 0，八组宿主场景通过，证据位于 `test/.acceptance-session-files-moeWy4`。
- `--bounded` 退出 0，六页重组后两个块逐字一致，证据位于 `test/.acceptance-session-files-IeyRc7`。

## 隔离宿主结果

同一脚本以独立会话分别播种 12 份资料，通过来源标识区分每份展示。每组资料合计 144,242 UTF-8 字节。安装版 DSH 按单文本工具消息 `ceil(UTF-16 长度 / 4) + 8` 估算，来源合计为 36,158 token，超出声明的 20,000 token 窗口。每页近期资料只列两条，并通过同一快照的游标继续。

启用组和禁用组都验证原目录页先进入真实请求。启用组明确确认后的三个页面被替换为可重放的定位回执。未确认页面保持原样。禁用组在同一路线上的目录正文均保持原样。两组均以各自卡片 ID、结果序号及事件序号准确读到第 9、8 个来源的各 100 字节。片段 SHA-256 分别为 `bd495f0445a15ded3b641e3cff1a9d98dc3c8a8168d7930ff0c58b06b5378d06` 和 `44760e9bda6d14ef03e0b727716bc44b5186277e46537f39b7dec6aceb73cee9`。请求继续保留助手说明、调用与回执配对、用户约束和未决项。重开启用组后，三个短回执重新获得逐字相同的页面。原有卡片集合保持不变。

启用组比较请求峰值为 45,890 字节，禁用组比较请求峰值为 47,352 字节。该数据来自回环服务收到的完整请求体，两组各有会话及调用标识。

正式 `--navigation-retirement` 退出 0。原始请求、进程退出状态和各次请求字节保存在 `test/.acceptance-session-files-OvyhvM`，包括 `navigation-enabled.requests.json`、`navigation-disabled.requests.json` 与 `navigation-reopen.requests.json`。CLI 子进程由 macOS `/usr/bin/time -l` 记录，整组最大 RSS 为 287,670,272 字节，重开进程最大 RSS 为 261,881,856 字节。

独立只读复核覆盖仓库标准和规格。复核指出原配对断言可能漏掉并行组中的一个助手调用。最终脚本严格核对调查的七个调用 ID，并逐个核对唯一工具结果，局部复审确认修复。

## 验收边界

12,000 token 窗口的独立试跑产生 `insufficient_capacity`，证据位于 `test/.acceptance-session-files-Jinc4P`。正式用例将声明窗口调整到 20,000 token，用同样资料分别核对启用和禁用。启用时只有已确认完成的导航页进入收起流程。禁用组和没有明确确认的页继续保留。这里只测合成回环中的宿主行为及宿主窗口估算，未测自主模型选择、模型实际 token 使用量、整个超窗原文语料的逐页拼接或严格的等量净收益。六页范围拼接由 `--bounded` 单独验证。
