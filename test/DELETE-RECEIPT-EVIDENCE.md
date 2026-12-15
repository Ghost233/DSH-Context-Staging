# #80 永久删除回执核查

对应父规格 §6、故事 21–23 和 T7。工单基准为 `be4e452442c944608bd60463b486994ba0131e51`。

## 安装宿主

从当前 `DSH_INSTALL_DIR` 解析的 `@deepseek-ai/dsh`、`@deepseek-ai/dsh-session`、`@deepseek-ai/dsh-session-persistence` 和 `@deepseek-ai/dsh-workspace` 版号均为 `0.3.0-rc.2`。以下路径相对于安装版 `node_modules/@deepseek-ai/`。

| 公开契约或实现 | 核对结果 |
| --- | --- |
| `dsh-session-persistence/src/index.ts:160–234` | 持久化接口提供 `create`、`open`、`flush`、`stat` 和 `list`。`stat` 是点查快照，其 revision 是同实例同会话的变更令牌。没有权威永久删除回执接口。 |
| `dsh-session/src/store.ts:77–88` 与 `src/index.ts:53–61` | `get` 和 `list` 观察运行实例。`session/disposed` 在实例退出及发布回滚时触发。 |
| `dsh-api-session-controller/src/index.ts:156–161` | `api-session/removed` 直接转发 `session/disposed`。 |
| `dsh-session-persistence-jsonl/src/index.ts:598–627` | 查无日志、头部无法读取或底层文件在后续 stat 消失时都可能返回 `undefined`。 |
| `dsh-session-persistence-sqlite/src/sqlite.ts:1319–1335` | 数据库不可见或查无对应行都可能返回 `undefined`。 |
| `dsh-workspace/src/index.ts:468–489, 533–554` | 归档增补注册表中的归档集合，恢复时移除集合中的 ID，工作区会话位置保留。 |

rc.2 快速释放默认禁用。生产日检沿用 #79 的只读观察。永久删除的正向验收使用受控夹具，所有被操作文件都由夹具在隔离目录创建。

## 受控接口

文件模式仅在内部测试挂载时传入 `deletionEvidence`。`receipt(sessionId)` 取得已知早于本次日检的回执。`withReleaseLease(sessionId, receipt, callback)` 取得可信的独占保证，经回调向释放操作提供同步的租约有效性检查。`revalidate(sessionId, receipt)` 在租约内独立更新同一宿主存储的回执、健康和在用状态。生产挂载省略该适配器。

测试所用目录和文件归夹具独占。JS 进程内标记无法保证其他进程对路径无写入权限。实际接入前，宿主须兑现可跨相关写入方的独占契约，或提供等价的原子操作，且能识别租约失效。

## 基准保护回归

| 命令 | 结果 |
| --- | --- |
| `env -u NODE_PATH node --test --test-name-pattern="daily check" test/session-files.test.js test/session-daily-check.test.js` | 退出 0，3 项通过。 |
| `env -u NODE_PATH node test/session-files-acceptance.js --storage-retirement` | 退出 0，隔离官方 CLI 的故障阶段保留 1 份原卡，恢复后共有 2 份卡。原卡 SHA-256 为 `501f44a48546a340fb5e2b8382108c3181fd8209f700f6bad83a7f6c7ca79522`。 |

## 根独立验收

根工作会话生成了隔离的真实 DSH 文件格式资料，再用受控宿主回执复验。双会话样例只释放有可信回执的会话，共删除 25 个实际文件，释放 33,303 B。五组证据冲突和十组保护样例均保留。部分失败首日释放 32,213 B，第二日没有回执而保留剩余资料，第三日取得新证据并独立复查后释放剩余 1,090 B，第四日未新增日检记录。

旧版 #73 实际 DSH 路由使用不同的文件头字段顺序。加入限长头兼容后，独立正例释放 25 个文件、33,183 B。十类保护和五类矛盾证据均保留。部分失败首日释放 32,568 B，第二日缺回执保留 615 B，第三日独立复查释放 615 B。

## 受控样例红绿

`env -u NODE_PATH node --test --test-name-pattern="a prior authoritative deletion receipt" test/session-files.test.js` 在旧路由兼容前退出 1，断言指出证据卡未释放。兼容后退出 0。日检保留审计记录，其逻辑字节仍计入磁盘用量。已释放字节只累计成功移除的证据文件。会话文件清理后留空的已识别目录树不会触发新日检记录。

后续 #81 应复用这里的会话资料归属与文件身份检查、租约内在用复核和释放计量。#80 的候选证据来自权威回执。

| 最终候选验证命令 | 结果 |
| --- | --- |
| `env -u NODE_PATH node --test --test-timeout=15000 --test-reporter=dot test/session-files.test.js test/session-daily-check.test.js` | 退出 0，113 项通过。 |
| `env -u NODE_PATH node test/session-files-acceptance.js --storage-retirement` | 退出 0，故障阶段只有 1 份原卡，恢复后共有 2 份卡。原卡 SHA-256 为 `a1869de97a5fa0239141bac94b19275df82e64ac42ab1bf4e7f3d0a87597f1fc`。 |
| `node --check session-files.js && node --check test/session-files.test.js && git diff --check` | 退出 0。 |
