# Windows 签名更新（候选，未实机验收）

- 首次从 GitHub Releases 安装**正式签名版本**。应用启动检查一次，也可在顶栏“更新”手动检查，显示原生安装版本和下一版本的纯文本变更摘要。仅点击“下载并安装”才下载并安装；不会自动中断创角，安装器接管关闭与重启。
- 预览包和非 Windows 构建禁用更新，不访问发布源。Windows 正式构建设置 `PET_SIGNED_UPDATER=1`，注入发布配置的真实公钥、唯一 HTTPS 源 `https://github.com/blackSnack/ai-desktop-pet/releases/latest/download/latest.json`、`requireSignedVersion: true` 和 Windows `installMode: passive`。CI 使用 Tauri CLI ≥ 2.12.0，并在发布前验证相同版本的签名元数据；签名没有版本绑定也不得发布。没有合格配置时，正式版无法启动，不做降级发布。
- 发布流水线按主分支实际变更生成 GitHub Release 正文，并把同一份简明变更写入 `latest.json` 的 `notes`。客户端只读取这个仓库的正式更新源，不把私钥、模型凭据、用户图片或动作包加入更新请求。
- 版本说明不当作代码执行。当离线、签名不匹配、格式不正确或 ZIP/安装器未完成时，不将当前版本标记为已升级；重启时从运行中的应用读回版本，不使用上次宣告版本冒充成功。
- 发布验证：在干净 Windows 环境先装旧签名包，确认当前版本；从内置源找到较新同渠道版本；核对 GitHub 变更说明与应用显示；启动更新、签名验证、退出和自动重启，再核对版本及既有本地宠物资料。拒绝篡改包、错误公钥、伪造更高版本加旧签名、离线时保留旧版。未完成两版串测前不称“已支持正式自动升级”。
- 私钥由维护者单独管理，只进发行环境秘密项；处理密钥轮换、遗失或泄露时，不在应用内默许新公钥。

官方实现依据：[Tauri Updater](https://v2.tauri.app/plugin/updater/)；[下载、验签与 Windows 安装](https://docs.rs/tauri-plugin-updater/2.14.1/tauri_plugin_updater/struct.Update.html)。
