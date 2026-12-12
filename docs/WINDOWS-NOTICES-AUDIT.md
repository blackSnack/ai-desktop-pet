# Windows 安装包第三方声明：证据采集

本页针对 Windows x64 NSIS，不是法律结论，不能单独作为发行许可通过。仓库 MIT 与 Web Awesome Core 上游 MIT 不能代替所有装包依赖。

## 已核实的当前范围

- `package-lock.json` 有 36 个 Windows x64 非 dev 候选（MIT、BSD-2/3-Clause、Apache-2.0 OR MIT、BlueOak-1.0.0）。锁文件名单既不等于 Vite 成品，也不能提供每个版权/NOTICE 原文。CI 从实际 `npm ci` 包读取 LICENSE、COPYING 和 NOTICE；保守多列，缺失逐项核对上游同版本，不能拿通用模板填上。
- Rust `src-tauri/Cargo.lock` 有 498 项（含其他平台和工具）。Windows MSVC 同版本的 `cargo metadata --locked --filter-platform x86_64-pc-windows-msvc` 用于真实目标依赖图，排除仅 dev 的边，保守列出 build/proc-macro 参与者。再以固定 cargo-about 针对同图抓取实际许可原文。未满足的许可证不能自动接受。Rust 检查程序本身不进产品。
- `ring` 0.17.14 的 crate 表达式是 Apache-2.0 **AND** ISC，并另外列出 BoringSSL 和内嵌 polyfill 声明。人工核对 crate 的 LICENSE、LICENSE-BoringSSL 及适用的许可证/NOTICE 原文；不能把它泛化成一个 MIT 标签。
- `rusqlite` 启用 `bundled`，`libsqlite3-sys` 原生静态链接 SQLite amalgamation。SQLite 核心为 public domain；Rust 包装器及其余原生代码仍须分开识别，不把整个组合当作 public domain。
- Tauri 的 NSIS installer stub、每个嵌入 plugin、实际压缩模块、加载器/辅助 EXE/DLL 不一定在应用两套包管理图里。已核对锁定 Tauri CLI 2.13.0 源码和真实预览 job 150658611120 的下载记录：该次使用了 NSIS 3.13 与 `nsis_tauri_utils` 0.6.1，因此还要审阅后者自己的 MIT OR Apache-2.0 和独立链接依赖。Tauri 的 NSIS 默认用 LZMA，NSIS 上游将其列为 CPL-1.0；不要在没有核对对应源/声明前忽略它。较简单的候选方案是对预览和发布显式锁成 Zlib，并重验安装、升级和体积，确认实际 stub 不含 LZMA 时再缩小声明范围。WebView2 默认 downloadBootstrapper 不等于把 WebView2 runtime 打进软件；MSVC 目标和默认不捆绑 VC runtime 均应通过安装器实物确认，不靠文档代替。
- 检查 Rust 工具链静态链接运行库、MSVC CRT，以及审阅 Vite CSS、图片、字体等资源；只在确实嵌入时进产品清单；检查最终 NSIS 及安装后目录，写明版本、来源、许可证、对应正文及内容摘要。

## 候选产物与正式门槛

`ci/windows-notices-audit` 的证据任务不构建、不签名、不发布安装器。输出包的依赖清单绑定两套 lock SHA-256，含 npm 原文及缺口；Cargo-about 输出是待复核的原文候选，机器路径不在报告里。Windows runner 找不到源文本、报告格式/依赖摘要发生变化、许可不明或 bundled 内容漏枚举时，不可标记为通过。离线生成若遇复杂许可证需要查精确已固定上游原文，不能忽略告警。

正式安装器须在同一锁版本下：① 复核两份报告并完成手工合并的 NSIS、其他原生组件版权和 NOTICE；② 把审核通过的用户可访问完整声明放入 Vite 本地资源及可单独阅读的安装资源/发布附件；③ 同一 signed release build 校验 notice 摘要及许可证文件不为空，Windows 实点检查安装后可离线打开；④ 仅对安装器产生的真实候选开启签名。作为隔离的出包门禁实现，不让签名/发布权限进入清单生成 job。

参考：[cargo-about 目标与策略](https://embarkstudios.github.io/cargo-about/cli/generate/config.html) · [ring 发布包声明](https://docs.rs/crate/ring/0.17.14/source/LICENSE) · [SQLite public domain](https://www.sqlite.org/copyright.html) · [NSIS 许可证](https://nsis.sourceforge.io/License) · [Microsoft WebView2 分发](https://learn.microsoft.com/en-us/microsoft-edge/webview2/concepts/distribution)。
