# #66 原生宿主共享回读验收

使用 DSH `0.3.0-rc.2`、隔离 headless profile 和脚本化回环 OpenAI 兼容服务。每个比较场景使用独立会话。留存场景先在同一会话读回，再测试余量。回环服务接收真实宿主请求并返回脚本化响应。

```sh
DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh" DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node" "/Applications/Ghost DSH Station.app/Contents/Resources/node" test/session-files-acceptance.js --shared-read-window
DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh" DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node" "/Applications/Ghost DSH Station.app/Contents/Resources/node" test/session-files-acceptance.js --bounded
```

两条命令均退出 0。共享回读日志目录为 `test/.acceptance-session-files-Sx2U7d`，既有分页日志目录为 `test/.acceptance-session-files-wacbuL`。每次模型请求保留 `*.requests.json` 和 `*.wire-bytes.json`。CLI 子进程的 stderr 和退出状态分别保存在 `*.err` 和 `*.process.json`。日志使用合成材料并保存在本地。

在 12,000 token 声明窗口和 2,048 token 输出预留下，双大范围正反顺序均各返回 4,096 字节的准确前缀和续读点。含 NUL、TAB、反斜线、引号和补充平面字符的窄范围在两种顺序下均完整返回 20 码点（23 UTF-8 字节），另一读取同时返回 8,192 字节。前置大型其他工具结果消耗余量，未知的后置工具结果也使本次回读仅返回提示。声明窗口扩大至 65,536 时首片为 8,192 字节。先保留一次回读后，12,000 窗口首片缩至 256 字节。已有分页回归逐字重组 6 页。

回环 HTTP 请求体的峰值为 62,399 字节，来自 `shared-other-before`。该测量包含消息、工具定义和协议 JSON。安装版宿主按文本块序列化后的 UTF-16 长度估算 token，窄区间预留使用此估算及 JSON 最大转义长度。回环服务没有模型 tokenizer 的实际 token 读数。macOS `/usr/bin/time -l` 为每个独立 CLI 子进程记录峰值 RSS，最大值为 277,413,888 字节，来自 `shared-small-first`。

另执行 `env -u NODE_PATH node --test test/session-files.test.js test/history-access-unicode.test.js`，43 项通过，退出 0。两项紧余量用例分别验证普通回读加 12 字节窄区间，以及两个显式范围，在两种顺序下均完整返回。加入短区间预留前，这两项测试失败，退出 1。
