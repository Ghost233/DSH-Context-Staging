# T11 等量证据回放

两臂沿用自主对照的四轮材料、用户消息、模型配置、原生工具和隔离 headless 入口。固定脚本让两臂各执行两次相同的原生 `read`，并返回相同的四个答复。候选组恢复过期日志时，通过第二次 `read` 的短引用逐字恢复指定历史行。第四轮核对该回读已收起。离线脚本只响应安装版 DSH 的隔离回环请求。它提供固定输出与调用，业务判断能力和生产模型时延不在这项实验的测量范围内。

```sh
export DSH_INSTALL_DIR="/Applications/Ghost DSH Station.app/Contents/Resources/node_modules/@deepseek-ai/dsh"
export DSH_NODE_EXECUTABLE="/Applications/Ghost DSH Station.app/Contents/Resources/node"
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/equal-evidence-replay.js --seed trial-85-9cd785b2-saffron
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/equal-evidence-replay.js --replay <正序捕获目录>/fixture-manifest.json --reverse
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/equal-evidence-replay.js --report <捕获目录> [用量文件]
```

也可用 `--fixed` 生成仓库的固定材料。两次执行使用各自的会话与独立 HOME。首行会给出捕获目录，验收失败时退出非零并保留已捕获的证据。

- `fixture-manifest.json` 固定种子、材料和 SHA-256。`capture.json` 记录运行目录及顺序。
- `requests.json` 按实际顺序索引每条请求，包括两臂的所有阶段和额外请求。`path` 指向未重编码的 HTTP 请求体，`bodySha256` 是对应原始文件的 SHA-256。实际请求含完整工具定义、消息与宿主提示，模型是 `opencode-go/muse-ember-1.1-free`，并请求流式用量。
- 两个运行目录分别保存隔离配置、CLI 输出及错误、`record.json` 和原始请求文件。记录包含安装状态、请求和 CLI 时间点、模型端脚本的响应及实际工具事件。报告读取时核对索引、原始字节哈希和解析后的请求内容。
- `report.json` 记录首次送达、原文替换、精确回读、再次收起、按调用标识配对和原生摘要覆盖。外部计量前，用量字段为空。捕获目录有完整合成任务内容及本机路径，分享前应按范围核对。

外部计量按 `requests.json` 顺序向指定的 Muse 回环原样提交每个请求体。用量文件为 JSON 数组，每项携带 `arm`、`turn`、`request`、`bodySha256`、`model`、`input`、`cachedInput`、`uncachedInput`、`output` 和 `reasoning`。无法取得的字段用 `null`。用量回执独立保存，通过 `--report` 读入并输出报告。Muse 的生成只用于测量，不进入 DSH 的脚本轨迹。

净输入差按官方累计减候选累计计算，每条实际请求都计入，包括定义、历史管理及回读。报告单列宿主摘要请求及其用量。峰值和均值按实际请求计算，离线首响应和端到端耗时采用捕获时间点。负值保留，缺值显示为未知。若缺少替换、完整等量交互、原样恢复或再次收起证据，报告不输出归因后的净输入差。

## 两序实测

DSH `0.3.0-rc.2`、Node `24.22.3`，清单 SHA-256 `157e003c68901d970738a1c46030ca4b7919337231d3cfd06315f92d4b824c10`。两序各四轮，完整送达的原生读取展示在归一隔离目录前缀后逐字相等。候选组第二次原生读取的历史引用在恢复轮送达展示第 76 行，交接轮的同一调用结果已换成收起回执。两序均未观察到原生摘要请求或检查点。

| 顺序 | 组 | 请求 | 累计输入 | 未缓存输入 | 峰值输入 | 平均输入 | 计量输出 | 计量思考 | 离线四轮合计 ms |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 正序 | 官方 | 6 | 91,549 | 7,525 | 17,696 | 15,258.2 | 2,750 | 2,427 | 2,539.9 |
| 正序 | 候选 | 7 | 95,398 | 8,314 | 16,183 | 13,628.3 | 2,859 | 2,071 | 2,800.8 |
| 反序 | 候选 | 7 | 95,450 | 8,366 | 16,189 | 13,635.7 | 2,805 | 2,264 | 2,639.6 |
| 反序 | 官方 | 6 | 91,589 | 7,437 | 17,704 | 15,264.8 | 1,647 | 1,366 | 2,495.2 |

正序净累计输入 **−3,849**，未缓存净输入 **−789**。反序分别是 **−3,861** 和 **−929**。候选组在两序中都降低了单条峰值输入，却增加了累计输入。候选组的额外回读请求分别使用 13,139 和 13,155 输入 Token。

根会话将 26 个原始请求体分别送给指定 Muse 回环，一份一发。上表的输出、思考和证据表中的 `measurement` 来自这次独立计量。离线首次响应与每轮耗时位于各臂的 `turns`，按真实 DSH 进程的捕获时间点记录。

脱敏证据保存了每条实际请求的 SHA-256、五项用量、每臂轨迹和标准化原始展示的哈希，以及最终判定。按顺序选取其中每组的 `requests`，通过下面的命令从保留的原始捕获目录复算。原始请求、工具返回正文与本机路径仅保存在各自隔离捕获目录。 [脱敏并列证据](equal-evidence-real.json)

```sh
jq --arg order forward '.orders[] | select(.order == $order) | [.requests[] | {arm,turn,request,bodySha256,model,input,cachedInput,uncachedInput,output,reasoning}]' test/equal-evidence-real.json > usage.json
env -u NODE_PATH "$DSH_NODE_EXECUTABLE" test/equal-evidence-replay.js --report <对应的原始捕获目录> usage.json
```

复算反序时使用 `--arg order reverse` 和反序原始捕获目录。重新运行产生新的原始请求与哈希，需按新索引重新计量。
