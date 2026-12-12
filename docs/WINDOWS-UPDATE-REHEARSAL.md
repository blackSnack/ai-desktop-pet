# Windows 签名更新演练

**本机 HTTPS 的两版升级已在一次性 Windows CI 上通过；正式发布源仍未验收。** 通过的普通未签名预览不会启用更新。演练按三级验收，不将一个级别的证据替代后一级。

| 验收级别 | 要证明什么 | 当前状态 |
| --- | --- | --- |
| 本地签名格式与版本绑定 | 用进程临时密钥签合成数据；修改载荷、改签署评论、错配版本和错钥均失败 | Node 测试可运行；不是 Windows 安装 |
| Windows 真实安装包离线验签 | 两个版本的实际 NSIS 包分别签署正确版本；不同版本共用一次性公钥；篡改检查拒绝 | 通过，独立签名包演练 |
| Windows 两版实际升级 | 旧版安装、HTTPS 查更、确认、安装器退出/重启、读取新版、保留原本地角色 | 通过：[Actions #48990504883](https://github.com/blackSnack/ai-desktop-pet/actions/runs/48990504883)，提交 `553a083c34bc720e1e0e33da4cc570e1a154c6e8` |

## 先执行离线检查

`node --test scripts/check-updater-signature.test.mjs`

该检查使用 Node 自带 Ed25519/BLAKE2b 和当前 Tauri 签署的版本封装；将可信评论验签后才读取版本。它不访问网络，也**不能替代客户端原生插件**。独立检查合法 NSIS 安装包时：

```text
node scripts/check-updater-signature.mjs path-to-setup.exe path-to-setup.exe.sig disposable.pub 0.1.2
```

## 无正式密钥的 Windows 两版演练

1. 使用可销毁 Windows VM/隔离用户、网卡只与测试 HTTPS 服务互通，独立测试构建目录和独立应用标识（不得覆盖正式版）。取两个逐次递增的测试版本，例如 `0.1.1`、`0.1.2`；两版在配置、包元数据、签署版本和测试清单使用同一版本标识。各自从审查过的同一代码树生成真实 NSIS 安装包，除测试标识、版本和测试只读更新源外保持一致。
2. **生产应用不增加测试 URL 开关、不跳过 TLS，不使用生产仓库发布流。** 如需验证真实端到端，另用一个只在测试目录生成的最小 Tauri/NSIS 测试程序，按正式锁文件中的 CLI 与原生 updater 版本构建。把测试 HTTPS 地址、一次性公钥、`requireSignedVersion: true` 和 `installMode: passive` 在该测试程序编译时固定写入配置。本次演练只在测试客户端中固定信任临时 CA，不改 Windows 系统信任，更不关闭 TLS 验证。此测试程序与生产包隔离，不留可下载公共产物。
3. 在无正式密钥的隔离 Windows job 里，用锁定的 CLI `tauri signer generate --ci --write-keys <只属于此 job 的临时路径>` 创建一次性密钥。密钥只放临时目录或 signer 子进程环境。禁止输出密钥或公开路径、上传私钥或签名环境 dump；将 key、证书、配置和安装器移出 Git 工作区。用 `tauri signer sign --app-version <对应版本> <包路径>` 为每个真实安装包签名。每个源版本用前述离线检查确认整包签名和版本。
4. 将新版包及测试更新清单仅放测试 HTTPS 源，清单含新版版本、可识别的变更摘要、`windows-x86_64` 资源、下载地址与该包签名。先记录旧版原生包版本，在本地写入一个合成角色并记下内容摘要。手动/开机检查，核对版本及摘要，点击确认，观察 Windows 安装器退出并重启，重新从运行程序读取版本并复核角色内容。
5. 相同隔离环境下独立重置旧版再测：包字节改动、错误公钥、缺少或不匹配的已签版本、离线。每次要求旧版仍能启动、角色不变、没有将已下载/已交给安装器冒记为升级成功。记录退出码、前后原生版本与合成角色摘要；不保留私钥和测试运行时证书。结束销毁 VM 或清理所有临时产物。退出并重新运行仍未确认不能写“完成升级”。

本次原生 UI 演练覆盖检查发现、错签拒绝、正确签名安装、自动重启和合成角色读回；不证明正式 GitHub 地址公开可达，也不证明正式版桌宠的创角忙态与升级按钮联动。正式启用前仍要核对 GitHub 资源、正式配置、新旧两版和真实产品原生更新界面。

## 正式签名隔离检查

- 编译 runner 不进入持有长期签名密钥的 environment；任意项目依赖安装/构建脚本都只在无私钥 runner 执行。上传单个安装器与 SHA-256、当前完整提交 SHA、运行 ID、版本和来源清单。
- 独立的全新 sign-only runner 才进仅主分支的受控发行环境。仅加载锁定、单独审计的签名工具和最短受审签名脚本；不要复用编译 runner 的 npm/Rust 缓存、检出的脚本、会话或进程。避免在私钥注入步骤执行安装器、仓库 JS 或 npm 生命周期脚本；验收身份和摘要后只对这一个包签名。推荐约束发布者以及受保护分支/环境。
- 发布 runner 不取签名私钥，只验证精确的签署载荷、验签结果、提交/版本一致性后才推广正式清单。首次开启前验证私钥备份、轮换流程和恢复路径。

依据：[Tauri 签名与更新](https://v2.tauri.app/plugin/updater/)、[Tauri CLI signer](https://v2.tauri.app/reference/cli/#signer-sign)、[Tauri CLI 2.12.0 版本绑定](https://v2.tauri.app/release/tauri-cli/v2.12.0/)。

### 启用条件

发行开关 `WINDOWS_RELEASE_ENABLED=true` 和用于嵌入校验的 `TAURI_UPDATER_PUBLIC_KEY` 放在**仓库变量**（公钥不是秘密）。私钥及可选密码仅在 `windows-release` environment 的秘密项中配置，绝不能放仓库级 secrets；该 environment 的部署分支选择「Selected branches and tags」，只加一条分支规则 `main`，不得添加标签、通配符或其他分支。签名 job 在读取密钥之前通过 GitHub API 重新验证此设置；可按需添加审查人。通过人工审查保护流水线、签名器版本、生产分支及锁文件的修改权限。不同变量层级若给出不同公钥，指纹不符会拒签或拒发。

三类 job 分别运行：Windows 无秘密编译、Ubuntu 无源代码 checkout 的独立签名、Ubuntu 仅有 Release 写权限的发布。签名 job 通过 GitHub API 核对同一运行/分支/提交、产物 ID 与压缩包摘要，限制允许读取的三个文件，不执行安装器，也不读取产物内的脚本。发布 job 再核对同一打包归档标识、安装包 SHA-256、完整密码学签名及签名绑定版本，才可生成正式更新清单。人工重跑需选择“重新运行所有 job”，避免用上一个尝试的安装包重跑独立发布或签名 job。
