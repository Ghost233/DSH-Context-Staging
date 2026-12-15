# #89 同一候选联合验收

从 clean worktree 运行，两个入口均校验完整候选 SHA。真实入口需要根会话明确传入两个已授权的完整模型 ID，继续使用 #87 的固定回环。根可按原种子重跑修复后的整套候选。

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/joint-candidate-acceptance.js --offline <candidate-sha> <seed>
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/joint-candidate-acceptance.js --real <candidate-sha> <seed> <authorized-primary-provider/model>
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/joint-candidate-acceptance.js --append <candidate-sha> <seed> <authorized-comparison-provider/model> <first-evidence-dir> <primary-report-sha256>
```

应以首模型输出的 `Joint evidence` 目录执行追加。追加需要首轮打印的 `Primary report SHA-256`。该指纹绑定首轮原判、每对捕获与原始记录；另核对候选、宿主 CLI 文件哈希、材料和运行顺序。首模型若各臂通过，退出 `2` 并等待第二模型。执行或覆盖失败时退出 `1`。真实入口的 `passed` 仅判定自主任务、历史覆盖及自主成本。两模型和混排均满足且两臂每条请求都具有累计输入所需的总输入和未缓存输入时，自主判定才可通过。`equalEvidence.status` 标记等量证据需要单独报告。完整 T11 结论须另外核对两序等量证据及绑定原请求哈希的真实计量。

- 离线入口保存 T1–T9 用例退出码、日志指纹和隔离证据路径，并运行 #88 等量证据脚本的正反两序。命令通过和场景覆盖分别记录。请求体字节与 CLI RSS 由实际采集的夹具提供，离线结果没有真实模型 Token 计量。根可沿用 #88 的 `--report` 把绑定请求哈希的独立用量回执加入等量证据，见 [等量回放](equal-evidence-replay.js)。
- 真实入口在两模型各运行固定材料和指定种子材料的正反序。每个配对有独立 HOME、工作区和会话，原生工具权限与默认思考配置沿用 #87。原始材料和两臂的初始文件哈希记录在报告中。只有已送达请求的原件可证明历史覆盖，两个待核对事实均未提供在用户提示中。恢复前磁盘上的两个原件均被覆盖。
- `joint-report.json` 保存候选和宿主指纹、逐臂业务判分、模型身份、实际替换、回读、收起、请求级用量与时延。自主成本使用官方减候选，保留负数及未知值。等量回放和自主成本需要分别解读。`pair-*/requests.json` 将未重编码的请求体与 SHA-256 绑定。单臂 `record.json`、CLI 输出和错误保留完整路径、原始材料、公开事件及时间。脱敏报告可供转交，原始文件在隔离目录中供本地复核。
- 对可观察到的正常混排，用下一轮同一调用的工具结果判定。完整原文仍在且没有短引用时判失败。每条任务请求还逐字按顺序核对先前各轮的用户提示和最终答复。内容相同的多个消息也须各自保留，缺失项按请求编号标记未覆盖。报告标明观察到的宿主摘要，方便区分宿主压缩和插件替换。联合真实结果没有观测到混排则该项未覆盖。判分按原件实际送达、逐字或逐页校验和再收起，保留答对未覆盖状态。短结果的真实节省由宿主估算，所以自动检查只把至少 512 字节的展示计入候选观察，临界或受保护结果以宿主证据复核。
- #87 正反两次第 3 轮回读后，第 4 轮首请求的同一调用正文 SHA 未变。根会话回查原始宿主事件，两组分别有 4 次和 6 次 `data.message.isError=true`，均早于目标原文送达。两轮正常结束，最后一份退役登记属于第 4 轮。这符合错误触发的整轮保守保护，两序均缺少该第三轮读回收起的覆盖。联合结果按回读调用 ID 标记未覆盖。错误保护保留原文仍算该份收起未覆盖，其他回读收起不能抵消。插件归因需要宿主资格证据。
- 发现丢失、错替换、无法恢复或超限时，保存当前候选、原始捕获及原判，返回责任工单修复。修复后以同一基准、种子、模型和正反序重跑，另存新候选记录。每个结论需由相应阶段的实际证据支持。

本工单离线证据和根会话真实结果随候选记录归档。工作树以外的 Station 配置由根会话继续保持独立。
