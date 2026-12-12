# Windows CI、构建与更新

本页说明自动化接口和启用条件，不能代替实际 Windows 构建和两版升级验收。

| 事件 | 产物 |
| --- | --- |
| 指向 main 的 PR、main 的每次 push | Windows x64 NSIS **未签名预览包**，以及 Rust/frontend/协议和发布脚本测试。能从 Actions 对应提交下载，不进入自动更新。 |
| 公开仓库上启用签名后的 main push | 同样的预览包，另产生版本绑定签名的 NSIS 安装包；最新录入更新源。 |
| 过时的 main 构建 | 保留该提交的 Actions 产物；不把旧版本推广为最新。 |

## 版本与发布说明

- 当前单一 Windows x64 渠道用 `0.1.<Actions run number>`。预览包的名字明确带 unsigned/preview，不能用它验收升级。重跑同一运行号／提交号不产生新版本。补发旧提交不会覆盖现有 release 或最新版本。若将来要改大版或运行号达到 65535，先更新流程中的版本规则与检查。
- 每个发布使用明确的提交 SHA、NSIS 文件、独立版本绑定签名、SHA-256、构建来源清单和 `latest.json`。发布先建草稿并核对主要文件，最后切到最新。无锁、无签名客户端、无 key 时仅保留预览。
- Release 说明从上次标为 latest 的提交起沿 main 第一父提交汇总，版本之间每次 main 合入都保留可追溯的标题与 SHA。合并时请用面向用户的题目说明修复或新功能，不写成“修改文件”。
- 并发时每个提交仍独立出包；仅最终推广步骤串行。GitHub 可替换旧的待推广任务，因此只推广仍是 main 分支头的已验证候选，后续说明补齐此前未推广的变更。若最新候选失败，已有签名版本保持不变。
- 下载第一次需从 GitHub Releases 取签名安装包。已安装的签名版本读取 `https://github.com/blackSnack/ai-desktop-pet/releases/latest/download/latest.json`。应用必须验证包签名及签名绑定的版本；Tauri 更新签名**并非** Windows Authenticode，不能保证 SmartScreen 不提示。
- 每个预览可附生成的锁文件作为候选，审查后再提交。签名要求追踪 `package-lock.json` 和 `src-tauri/Cargo.lock`，不得把首次动态解析的依赖直接推给安装用户。

## 仓库管理员启用签名

1. 先完成代码/素材许可、历史秘密扫描、两主题和 Windows 原生 M0 验收；启用 main 保护、PR 审核和必跑的 Windows 预览检查。保护 `.github/workflows/` 和发布脚本。所有外部 Actions 按已知完整提交 SHA 引用；更新版本前审查上游。
2. 在安全环境创建并妥善备份 Tauri updater key。管理员通过 GitHub 安全 Secrets 界面设置环境 `windows-release`（仅 main）的 `TAURI_SIGNING_PRIVATE_KEY` 与需要时的 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD`；公钥以该环境的变量 `TAURI_UPDATER_PUBLIC_KEY` 配置。不要把私钥放进仓库、日志、制品或对话。误用公钥/密钥不匹配应立即停止发布；后续密钥轮换需为已安装用户设计迁移。
3. 单独设置仓库 Actions 变量 `WINDOWS_RELEASE_ENABLED=true` 后才允许公开的签名发布。PR 任务只读、无发布环境或签名；Windows 签名作业也无写入 token。密钥只传给成熟 Tauri CLI 的独立签名步骤，普通编译和依赖安装步骤不接收私钥。只有最终 GitHub 发布作业拥有 `contents: write`。
4. 实机装版本 A，发布版本 B 后验收手动/自动检查、显示变更、下载验证、完成安装并重启，确认动作包不丢失；测试文件损坏、错签名、离线/超时和旧版本。不允许把合成或脚本测试称为实机成功。

官方参考：[Tauri 2 updater](https://v2.tauri.app/plugin/updater/)、[版本绑定的签名命令](https://v2.tauri.app/reference/cli/#signer-sign)、[GitHub Actions 权限](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions)。
