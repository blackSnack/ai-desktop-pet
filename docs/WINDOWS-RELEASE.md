# Windows CI、构建与更新

本页说明日常 CI、独立升级演练和正式发行各自验证什么。

| 事件 | 产物 |
| --- | --- |
| 指向 main 的 PR、未启用签名发布时的 main push | Windows x64 NSIS **未签名预览包**，以及 Rust/frontend/协议和发布脚本测试。能从 Actions 对应提交下载，不进入自动更新。 |
| 独立的 `ci/installed-update` 演练 | 一次性签名与只信任临时 CA 的本机 HTTPS，验证已安装桌宠的更新界面。无正式密钥、无 Release，也无可下载的试验安装包。 |
| 公开仓库上启用签名后的 main push | 单次构建嵌入校验公钥的未签名 NSIS，使用同一份安装包完成安装、启动和离线声明检查，验过后交隔离签名作业。不另构建预览包。 |
| 过时的 main 构建 | 保留该提交的 Actions 产物；不把旧版本推广为最新。 |

## 版本与发布说明

- 当前单一 Windows x64 渠道用 `0.1.<Actions run number>`。预览包的名字明确带 unsigned/preview，不能用它验收升级。重跑同一运行号／提交号不产生新版本。补发旧提交不会覆盖现有 release 或最新版本。若将来要改大版或运行号达到 65535，先更新流程中的版本规则与检查。
- 每个发布使用明确的提交 SHA、NSIS 文件、独立版本绑定签名、SHA-256、构建来源清单和 `latest.json`。发布先建草稿并核对主要文件，最后切到最新。启用签名后若缺锁文件、签名客户端或公钥，该次发布失败，不退回重复构建预览。关闭开关后下一次 main push 可以再次出预览。
- Release 说明从上次标为 latest 的提交起沿 main 第一父提交汇总，版本之间每次 main 合入都保留可追溯的标题与 SHA。合并时请用面向用户的题目说明修复或新功能，不写成“修改文件”。
- 并发时每个提交仍独立出包；仅最终推广步骤串行。GitHub 可替换旧的待推广任务，因此只推广仍是 main 分支头的已验证候选，后续说明补齐此前未推广的变更。若最新候选失败，已有签名版本保持不变。
- 下载第一次需从 GitHub Releases 取签名安装包。已安装的签名版本读取 `https://github.com/blackSnack/ai-desktop-pet/releases/latest/download/latest.json`。应用必须验证包签名及签名绑定的版本；Tauri 更新签名**并非** Windows Authenticode，不能保证 SmartScreen 不提示。
- 每个预览可附生成的锁文件作为候选，审查后再提交。签名要求追踪 `package-lock.json` 和 `src-tauri/Cargo.lock`，不得把首次动态解析的依赖直接推给安装用户。

## 仓库管理员启用签名

1. 先完成代码/素材许可、历史秘密扫描、两主题和 Windows 原生 M0 验收；启用 main 保护、PR 审核和必跑的 Windows 预览检查。保护 `.github/workflows/` 和发布脚本。所有外部 Actions 按已知完整提交 SHA 引用；更新版本前审查上游。
2. 在受信任的管理环境创建并离线备份 Tauri updater 密钥。把 `TAURI_UPDATER_PUBLIC_KEY` 放在 **Settings → Secrets and variables → Actions → Variables** 的**仓库变量**（不是环境变量，也不是 secret）。把 `TAURI_SIGNING_PRIVATE_KEY` 和需要时的 `TAURI_SIGNING_PRIVATE_KEY_PASSWORD` **只**放在 **Settings → Environments → windows-release** 的环境 Secrets。部署规则选择「Selected branches and tags」，只添加一条类型为 Branch 的 `main` 规则，不加通配符、标签或其他分支。不要把私钥放进仓库级 secrets、仓库文件、日志、制品或对话。保留安全备份；丢失签名密钥会影响现有安装的后续更新。
3. 配置期间将仓库变量 `WINDOWS_RELEASE_ENABLED` 留空或设为 `false`；审核保护规则、确认公私钥配对和备份、准备好首次发行后，再单独改为 `true`。PR 任务只读、无生产签名环境；Windows 编译只取得公钥，隔离签名作业才接收环境私钥且无写入 token。只有最终 GitHub 发布作业拥有 `contents: write`。
4. 实机装版本 A，发布版本 B 后验收手动/自动检查、显示变更、下载验证、完成安装并重启，确认动作包不丢失；测试文件损坏、错签名、离线/超时和旧版本。不允许把合成或脚本测试称为实机成功。

## 已验证的独立演练

[Windows Actions #48990504883](https://github.com/blackSnack/ai-desktop-pet/actions/runs/48990504883)（演练提交 `553a083c34bc720e1e0e33da4cc570e1a154c6e8`）通过：已安装原生界面通过本机 HTTPS 查询；错误签名的安装包下载后被拒绝，旧进程和角色保持不变；同一安装包以正确密钥签名后，从 0.1.1 安装并自动重启为 0.1.2，重启后加载同一合成宠物，角色内容摘要相同。这不是正式密钥、GitHub Releases 更新地址或用户设备的验收。日常 PR 产物仍是未签名预览，不得用来验收自动更新。

官方参考：[Tauri 2 updater](https://v2.tauri.app/plugin/updater/)、[版本绑定的签名命令](https://v2.tauri.app/reference/cli/#signer-sign)、[GitHub Actions 权限](https://docs.github.com/en/actions/reference/workflows-and-actions/workflow-syntax#permissions)。
