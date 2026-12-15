# T11 自主任务成本对照

驱动使用一份固定或种子生成的配对材料，在独立 HOME 和工作区顺序运行官方组与候选组；使用同一会话继续各轮。模型自行选择工具，候选组启用 context-staging。两组保留 headless 原生工具和相同默认权限；任务依赖 read、grep、glob，候选额外提供插件工具，候选组启用最终答复批量处理，压缩授权范围为 read、grep、glob 且均无保留片段。上下文窗口 65536、输出上限 8192；未显式设置 reasoning，实际请求字段以记录为准。正式运行固定连接 `127.0.0.1:3425/v1` 的 `opencode-go/muse-ember-1.1-free`，不会回退到其他路由。

```sh
DSH_INSTALL_DIR=/path/to/dsh node test/autonomous-cost.js --fixed
DSH_INSTALL_DIR=/path/to/dsh node test/autonomous-cost.js --seed example --reverse
DSH_INSTALL_DIR=/path/to/dsh node test/autonomous-cost.js --replay /path/to/fixture-manifest.json
DSH_INSTALL_DIR=/path/to/dsh node --test test/autonomous-cost-driver.test.js
```

`--reverse` 交换两臂运行顺序，不能消除缓存和负载差异。候选臂在独立环境离线安装本工作树插件；实际 CLI 输出、错误、请求记录及报告保存在打印的隔离目录。报告中的原始数据可能包含任务内容，分享前须核对。运行失败保留已有证据并返回非零；缺失指标不是零。

请求、送达、替换和收起须逐项依据观察判断；答案正确不证明原文送达或压缩成功。不同查询、漏查和宿主摘要应分别解释，不把总输入差直接归因于插件。一次运行不能证明普遍性能收益。

本驱动支持在进程内注入上游函数以做脚本化测试；命令行没有更改正式路由的选项。脚本测试不代表真实模型任务完成。两臂使用不同中性目录和独立 HOME，但原生权限下尚未证明工作区不能访问兄弟目录；不得将其视为强安全隔离。运行期间不要从模型任务访问其他臂及外层目录。
