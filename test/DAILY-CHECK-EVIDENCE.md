# #79 每日只读核查验收

父规格 §6、故事 22、T7。基准 `d1fbc94c735e53cbc9a3388cf78c8743ff0d0c96`。本轮夹具使用各测试自己的文件目录，挂载正常的文件模式插件入口，并拒绝解析插件的 SQLite 依赖。

| 验证命令 | 结果 |
| --- | --- |
| `env -u NODE_PATH node --test --test-name-pattern="daily check" test/session-files.test.js`（实现前） | 退出 1，夹具观察到零次定点查询 |
| `env -u NODE_PATH node --test test/session-files.test.js test/session-daily-check.test.js` | 退出 0，108 项通过 |
| `env -u NODE_PATH TZ=America/New_York node --test test/session-daily-check.test.js` | 退出 0，5 项通过，春季跳时的自然日为 23 小时 |
| `env -u NODE_PATH node test/session-files-acceptance.js --storage-retirement` | 退出 0，写满时保留原展示和原卡片，恢复后可以新增卡片 |
| `env -u NODE_PATH node test/session-files-acceptance.js` | 退出 0，默认隔离 CLI 的首次保存、重开回读及故障恢复通过 |
| `env -u NODE_PATH node test/session-storage-browser.js` | 退出 0，22 个检查项，日检记录的 136 B 计入弹窗；浏览产生 0 次模型请求，浏览器与隔离 Web 进程均已关闭 |

- 两个独立插件挂载共享资料目录；同日重开跳过已有会话认领，只续查当天未认领会话。停机或时钟跳过多日只查当天。
- 夹具记录实际查询 ID、批次并发数及宿主正文访问次数。覆盖归档、无运行实例但存储确实存在、单次查空、异常、返回不匹配的 header、无可识别 ID 的旧资料和查询中替换存储目录。新的单会话核查记录进入当前会话元数据逻辑字节。
- 安装版 `@deepseek-ai/dsh` 清单为 `0.3.0-rc.2`。该版本 `dsh-session-persistence/src/index.ts` 的 `stat(id, { signal })` 合同只读取元数据；`dsh-session/src/store.ts` 的 `get(id)` 仅返回运行中的实例；`dsh-workspace/src/index.ts` 提供 `archivedSessionIds`。JSONL 的 `stat` 会在头部不可读或不存在时返回空；旧代文件还可能触发宿主自身计算元数据修订号。
- Headless 底座不安装工作区归档服务。Web 等宿主初始化后再读工作区归档状态，隔离 Web 记录为 `released` 和 `archived: false`。归档服务不可用时保存 `archived: null`。
- 已核实的 rc.2 接口未提供可消费的永久删除回执。结果中的 `not_found` 保留为 `uncertain`。原子认领先落盘，仅有认领而无结果的会话仍不确定，本轮无资料释放或删除。历史归属仅解析最多 1024 字节的既有文件头并核对会话哈希。
