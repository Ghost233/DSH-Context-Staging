# #68 回读收起与重开验收

基线为 `c3c2b03b8fe66788f4a1ecfc3e7132a917147c64`。隔离验证使用 DSH `0.3.0-rc.2`、Node `24.22.3`、headless profile 和脚本化回环模型。HTTP 记录来自官方 DSH 发出的实际请求。

## 行为

文件模式在 `enabled` 和 `autoStage` 启用时，正常答复前保留比较正文。收起先在停止钩子记录候选，再由后一轮通过宿主精确的 `turn/end` 回执确认正常完成后进行。失败、取消、触及输出上限、完成前插话、未送达或原件无法验证时保留正文。压缩只替换相关工具结果，保留原调用和配对、用户约束、未决项、说明和新结论。

需要在以后请求中继续携带正文时，在本轮读取时传入 `retain: true`。续页继承这个设置。普通读取被收起后，历史卡片和磁盘副本仍可使用。新一轮提出重新查看要求时，使用工具回执的 `reopen` 参数逐字恢复原显示页。当前窗口不足时返回容量提示。

## 复跑

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
env -u NODE_PATH node --test test/session-files.test.js test/history-access-unicode.test.js
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --readback-retirement
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --shared-read-window
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --navigation-retirement
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js --bounded
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/session-files-acceptance.js
```

基线的首条定向单测退出 1，重开后没有预期的短回执。基线的隔离宿主用例也退出 1，比较时收到正文，下一次请求仍收到正文。宿主原始证据在 `test/.acceptance-session-files-oi3Alg`。

定向单测退出 0，共 70 项。保护回归包含下一模型请求未携带回读、显式保留和继续保留、工具中断、停止后插话、失败、取消、输出上限、原件缺失和授权撤回。

## 隔离请求结果

`--readback-retirement` 退出 0。两个不同来源的标记分别验证完整回读、范围页和串行续页。比较期间三份临时结果均逐字送达，完成后的下一进程请求携带三个短回执。再次重开后恢复的三份工具展示与先前逐字一致，随后再次收起。显式保留的片段在两次收起之后仍逐字存在。四个被测会话调用分别发送 3、1、2、1 次模型请求，均没有额外摘要请求。卡片及副本名称清单保持一致。

| 阶段 | 实际 HTTP 请求体字节 | CLI 峰值 RSS（字节） |
| --- | ---: | ---: |
| 比较 | 31,150 / 42,993 / 47,101 | 264,339,456 |
| 后续请求 | 34,376 | 241,958,912 |
| 重开逐字恢复 | 34,507 / 48,845 | 256,507,904 |
| 再次收起后的请求 | 36,099 | 219,660,288 |

原始请求、各步请求大小和进程退出状态位于 `test/.acceptance-session-files-aexUm5`。表中请求任务和历史长度随步骤变化，适用于复核机制和峰值。

四项原有宿主回归均退出 0。共享窗口、纯导航、六页范围逐字拼接及默认外置工具结果、原生压缩与中断恢复的原始证据分别在 `test/.acceptance-session-files-nMvrUF`、`test/.acceptance-session-files-Y7vp6B`、`test/.acceptance-session-files-yQ3z9u`、`test/.acceptance-session-files-pOKbDM`。
