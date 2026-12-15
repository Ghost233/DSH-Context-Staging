# #81 延迟确认意外缺失

对应父规格 §6、故事 22–23 和 T7。基准为 `5d8b7676e4badb1676901508d7dc5bec88eded64`。

## 宿主核查

由运行安装的 `DSH_INSTALL_DIR` 解析到 `@deepseek-ai/dsh`、`dsh-session`、`dsh-session-persistence`、`dsh-session-persistence-jsonl`、`dsh-session-persistence-sqlite` 和 `dsh-workspace`，版本均为 `0.3.0-rc.2`。下表路径相对于安装版 `node_modules/@deepseek-ai/`。

| 契约或实现 | 核对结果 |
| --- | --- |
| `dsh-session-persistence/src/index.ts:51–68,160–233` | `location` 仅在部分成功的快照上提供。服务 identity 只在进程内有效。接口没有跨重启的存储健康代次，也没有覆盖清理期间恢复、归档与写入的原子保护。 |
| `dsh-session-persistence-jsonl/src/index.ts:440–448,598–627,1677–1715,1795–1806` | `stat` 在找不到日志或无法读出日志头时都可能为空。JSONL 专用 `hasStoredJsonl` 复用 `findLog`，根目录不存在时项目列表为空，无法区分载体消失和根目录掉线。 |
| `dsh-session-persistence-sqlite/src/persistence.ts:99–113,133–149,202–213` 及 `src/sqlite.ts:1319–1348` | SQLite 通过路由选择仓库，查不到所选快照时进入 JSONL 查询。内部行查询在数据库不可见时也可为空。SQLite 多会话共用文件，文件存在不能证明某个会话的载体缺失。 |
| `dsh-workspace/src/index.ts:468–489,543–554` | 归档集合和恢复事件不能充当跨进程释放租约。宿主普通写句柄从 `open` 取得，日检禁止开启会话。 |

安装版正常挂载延续只读日检，空结果仍记 `uncertain / not_found`，两个自动释放路径均保持禁用。生产接入需由宿主独立确认记录和载体，提供能跨重启识别存储替换及恢复的健康身份，并提供贯穿复检和释放的独占保证。

## 受控核查

沿用 `applyFiles` 内部第四参数。`absence(sessionId, signal)` 在日检和租约内分别取得证据，必须明确证明该会话的记录和载体均缺失、存储健康、会话不在用、未归档且不在恢复，并返回存储代次 `scope`。临时故障后即使回到同一目录，发生过不可观测的中断也要改变代次。`withReleaseLease(sessionId, evidence, callback)` 复用 #80 的独占契约，向回调提供同步的租约有效性检查。正例不传 `receipt`，所有操作文件均由夹具在隔离目录创建。

慢路径先独占认领当日整批，再复用单会话认领标识。如果任一会话未完成查询，或同批有多于一项不确定结果，整批均不积累慢路径证据。已凭权威回执复核并释放的会话不计作不确定，回执复核无需等慢探测。这个阈值也可能推迟多个独立消失会话的回收。

两次核查使用真实观察边界，从第一次确认完成到第二次核查开始至少间隔 24 小时。中间核查失败、会话恢复或资料被重建时重新积累。引用历史核查时同时检查会话状态、归档状态、释放结果及实际观察时间。短间隔传递首次观察时间时，还需复核原始记录。资料身份由目标相对路径和文件元数据修订组成，无需读正文，也不受日检记录自身变化影响。清理部分失败时只计实际释放量，保留归属锚点并重新确认后重试。

| 验证命令 | 结果 |
| --- | --- |
| `env -u NODE_PATH node --test --test-name-pattern="delayed absence holds" test/session-files.test.js` | 红退出 1，基线没有调用独立探测。绿退出 0。 |
| `env -u NODE_PATH node --test --test-name-pattern="requires 24 hours between" test/session-files.test.js` | 红退出 1，探测在 23h59 开始却错误释放。修复后纳入文件模式定向套件。 |
| `env -u NODE_PATH node --test --test-name-pattern="evidence is rebuilt\|release does not await" test/session-files.test.js` | 两项各单独红退出 1，修复后合跑退出 0，覆盖跨日重建仍保留与慢探测阻塞期间权威回执照常释放。 |
| `env -u NODE_PATH node --test --test-name-pattern="contradictory history" test/session-files.test.js` | 修复前退出 1，七种转换造成误释放，坏时间用例通过。修复后八项通过。 |
| `env -u NODE_PATH node --test --test-timeout=15000 test/session-files.test.js test/session-daily-check.test.js` | 退出 0，覆盖 142 项，包括双日门槛、矛盾的历史记录、活跃与归档、存储切换、集中异常、部分失败和已有认领。 |
| `env -u NODE_PATH TZ=America/New_York node --test test/session-daily-check.test.js` | 退出 0，5 项。 |
| `env -u NODE_PATH node test/session-files-acceptance.js --storage-retirement` | 退出 0。隔离官方 CLI 故障时保留原卡，恢复后共两张。原卡 SHA-256 为 `22944d0fcc733a87471a25c8d940ae9aba0e12547850d32f2caa5f4a5450eab5`。 |
