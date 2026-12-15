# #58 混合工具消息验收

基准 `c43962bfbbeb8e9cb7611df8e85402f00d0f155e`。宿主为官方 DSH `0.3.0-rc.2`，测试使用独立 headless profile、会话和本地脚本化 HTTP 响应器。真实模型联验另行安排。

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
node test/answer-acceptance.js --mixed
node test/answer-acceptance.js --mixed --parallel
node test/answer-acceptance.js --mixed-readback
node test/acceptance.js --phase-mixed
node test/acceptance.js --phase
node test/acceptance.js --retain-lines
node test/acceptance.js --safe-cancel-stop
"$DSH_NODE_EXECUTABLE" --test --test-name-pattern="mixed phase|mixed visible prose|natural mixed answer|management receipt with visible prose|completed management pairs|approved multi-tool turns|a designated native result|a marked phase|phase and merge replacements|a stale native replacement|a recorded phase|phase batching|a batch preserves|a queued phase|a later explicit retention|a released pending phase|legacy phase excerpts|rolling answer retention|native parallel readbacks retire" test/staging.test.js
```

以上候选命令各退出 `0`。使用同版验收脚本在基准 `git archive` 副本上运行 `--mixed --parallel` 与 `--phase-mixed`，两者均退出 `1`。原生路径的下一请求仍有工具原文尾部标记，PTC 路径返回 `Unsupported or protected assistant call group`。

| 场景 | 验收 |
| --- | --- |
| 原生单次及并行 | 分别记录 5、8 次真实宿主请求。重开后消息仍包含用户原话、助手说明、同一调用与返回 ID、一次最终答复。原文尾部标记退出请求，逐字回读成功。并行回读两份证据时分别核对正文，两次回读后正文均可收起。 |
| 显式 PTC 提交 | 启用组 8 次请求，禁用和保存失败组各 5 次。含说明的两个 PTC 调用及其返回保持配对，后续及重开请求仍有原说明。含可见说明的管理回执继续保留。保存失败会明确报告且逐字保留原结果。重开前后回读均与原展示逐字一致，仅额外包含新一次 PTC `inspect` 的换行。原展示 SHA-256 `cde9f0856eed814d070d45061f753a9ae924b5ec10e6a0d47d225964625db765`。 |
| 普通 PTC 提交 | 启用、禁用与保存失败组各 6 次请求，沿用既有纯工具验收。 |
| 保留行与停止 | 保留行组各 7 次请求，指定 CRLF 原文和坐标可回读。停止组 6 次请求，写入快照后、替换提交前原文仍在，恢复原展示 7,340 字节。 |
| 插件自有夹具 | 21 项通过，涵盖串行和并行、PTC、显式保留范围、跨重开回读、合并及失败、中断和结果归属错误。两组混排之间插入纯 PTC 组，核对同卡全局 `part`、重开、指定保留行和摘要。独立审查中的 `interrupted` 结果标记由夹具验证，修正前退出 `1`，修正后随这 21 项通过。宿主公开 `tool/result` 类型用 `error` / `isError` 表达失败，类型没有定义该标记。 |

原始请求留在本工单工作树内的忽略目录。基准捕获为 `test/.acceptance-answer-baseline-FZuUpY/test/.acceptance-answer-eXnBWR/requests.json` 和 `test/.acceptance-answer-baseline-FZuUpY/test/.acceptance-iDO4K5/on/requests.json`。候选捕获目录由各命令输出。PTC 捕获可用 `node test/acceptance.js --phase-mixed --verify test/.acceptance-9C5aWw` 离线复核，退出 `0`。

## 原生证据回读再次收起

真实 Muse 验收定位到两次串行回读中，带说明的首份证据在下一轮仍有 18,965 字符，纯工具调用的第二份为 75 字符。用本仓库夹具在隔离 DSH 中复现，详细轨迹仅保留于工作树忽略目录。

- 以首次候选的源码 SHA-256 `4d2b174e0d1f0243b170415f4a09af15ee5191f8b4b2ef12b35632256e7289f0` 运行 `--mixed-readback`，退出 `1`。两次回读均收到 7,340 字符。自然结束后重开，带说明的第一份仍有 7,340 字符，第二份降至 75 字符。捕获在 `test/.acceptance-answer-pre-readback-sqAEBO/test/.acceptance-answer-TckzD9/requests.json`。
- 修复候选运行同一脚本，退出 `0`。9 次宿主请求、重开 3 次。两份证据在当轮均收到 7,340 字符，自然停止并重开后原工具调用及说明完整保留，两份结果各为 75 字符。重复回读与第一次完整展示逐字相等，再次停止并重开后，两份结果再次缩短。
- 夹具保留了搜索、卡片视图、不明消息、其他工具混用、错误、中断、明确保留及未完成的反例，还检查无净节省与并行回读。定向运行命令如下。

```sh
"$DSH_NODE_EXECUTABLE" --test --test-name-pattern="mixed phase|mixed visible prose|natural mixed answer|management receipt|completed management pairs|approved multi-tool turns|a designated native result|a marked phase|phase and merge replacements|a stale native replacement|a recorded phase|phase batching|a batch preserves|a queued phase|a later explicit retention|a released pending phase|legacy phase excerpts|rolling answer retention|native (parallel readbacks|evidence readback)|repeated full readbacks|standalone PTC readback" test/staging.test.js
```
