# #84 五阶段换版与事实保真

对应父规格 T9。基准为 `ba35d43df8e613173e1a54b132fd4131acd933a7`。

## 复跑

在仓库根目录执行。改用其他安装时，指定实际的 DSH CLI 包与配套 Node。

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --version-fidelity-five-stages
```

回放在工作树内使用独立 headless profile、原生工具和本仓的固定执行工具。固定执行工具只运行本次生成的合成源码，记录子进程 stdout、stderr、退出码和信号。模型供应端是本机脚本化 HTTP 端点。它从实际请求里的源码、日志和执行展示提取回答，真实模型的自主发现和答题能力另由 T10 核验。

## 原始证据

`Evidence:` 行给出证据目录。`version-fidelity-inputs/` 保存初版 0 及同路径替换后的第 1 至 12 版源码、日志。`version-fidelity-report.json` 把各版哈希、调用组合、首次实际展示、下一请求的替换摘要、卡片观察及回读范围关联起来。每个场景标签对应同名的 `.requests.json`、`.out`、`.process.json` 和 `.err`，分别保存实际发送的请求、宿主工具回执及最终回答、CLI 退出状态和诊断。请求索引从 0 开始，展示行及结果序号从 1 开始。

每版独立评判三项。回答正确要求精确匹配重试常量、64 字符校验值、错误码和退出码。原文送达要求本次回读的源码和日志响应都包含所需事实。逐字恢复将两份范围分别与首次实际送达的展示切片比较，包括宿主加入的行号和换行。结论更正重新打开后核对旧结论、修订结论、对应范围和未决的操作人批准。

漏读、仅有实际短引用、只答校验值前缀、换行差异和错版用独立判分对照。关闭成批替换时，真实混排整轮保留原展示，因此替换验收失败。该对照的工具调用及下一请求同样留存。

## 本次结果

使用 DSH `0.3.0-rc.2`、Node `24.22.3`。入口接入后的红测退出 `1`，缺少场景模块，日志在 `test/.acceptance-session-files-xIMUrd`。完整回放退出 `0`，原始证据在 `test/.acceptance-session-files-NoAw3x`，会话标识 `session-344e8b5d-3cba-486b-9412-ba1ab49142a9`。

- 五阶段共 24 轮、76 次实际请求。核对初版 0 和第 1–12 次同路径换版。七种工具组合按实际请求中的工具名称及同批、先后关系去重。
- 三项评分各为 13/13。逐版核对两份展示范围，共 26 份。发布原结论和更正时另外回读四份范围。
- 初版重试常量为 `71`，错误码为 `AUDIT_E402`，实际退出码为 `20`。最后一版分别为 `227`、`AUDIT_E486`、`32`。两个完整校验值及中间版本记录保存在汇总 JSON。
- 答对但漏读、仅见短引用或取错版本，送达和逐字均未通过。只答校验值前缀时，原文已送达且逐字一致，答对项失败。去掉一个换行后，答对和送达通过，逐字失败。混排对照的两份原展示完整进入下一轮请求，替换项失败。
- 重开后原结论保持原有引用，更正指向原结论并采用第 12 版。操作人批准仍未决。
