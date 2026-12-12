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

## 已跑的 Windows 证据

- Run [48996433454](https://github.com/blackSnack/ai-desktop-pet/actions/runs/48996433454) 在 Windows 2025 runner 按锁获取 36 个 npm 条目和 334 个 Windows Cargo 候选。生产 Vite 构建观察到 10 个包模块类别、1 个生成辅助模块；无未映射的 `node_modules` 路径。缺上游根目录原文的三个 npm 候选在该次 Vite 模块收集结果均未出现：`@lit-labs/ssr-dom-shim@1.6.0`、`@parse5/tools@0.3.0`、`data-uri-to-buffer@4.0.1`。仍应另验公共静态文件、CSS 和构建工具注入代码；该结果不清除所有三方义务。
- 同一运行确认五个 MPL-2.0 原生图候选：`cssparser@0.38.0`、`cssparser-macros@0.7.1`、`dtoa-short@0.3.5`、`option-ext@0.2.0`、`selectors@0.41.0`。归类报告用于区分运行时路径和构建/宏路径，两者均需结合同版本成品排查。若实际分发 MPL 覆盖代码，明确每个未修改覆盖包的精确发行源和可取得方式，保留其声明。不要因项目根 MIT 宽泛移除 MPL 部分的义务。见 [Mozilla MPL 2.0](https://www.mozilla.org/en-US/MPL/2.0/) 第 3.2 条及 [FAQ Q8](https://www.mozilla.org/en-US/MPL/2.0/FAQ/)。

- Run [48996709432](https://github.com/blackSnack/ai-desktop-pet/actions/runs/48996709432) 成功生成了 Cargo 许可原文候选；[证据产物](https://github.com/blackSnack/ai-desktop-pet/actions/runs/48996709432/artifacts/16626825101) 包含两套锁摘要、原文和 Vite 模块映射。四个 MPL 按图属于运行时候选（cssparser、dtoa-short、option-ext、selectors）；cssparser-macros 为 proc-macro/build 候选。Vite 输出还包含一类 Vite 生成的运行时模块，须纳入其 MIT 溯源。npm 保守差异 gate 仍为红：前述三项未在 Vite 成品模块图观察到，但尚未在安装包级闭合审计。
- `nsis_tauri_utils` 0.6.1 [发行源](https://github.com/tauri-apps/nsis-tauri-utils/releases/tag/nsis_tauri_utils-v0.6.1) 确认归档与各架构 DLL 摘要；同一上游 tag 没有 Cargo.lock，不能把根许可或 workspace 声明当作已得知发布 DLL 的完整三方清单。优先找上游同一发布的锁/SBOM/构建记录，或者采用锁定来源的可复现插件构建并验证兼容性。签名开关保持关闭。

## 独立安装验证与 NSIS 插件发布来源

- NSIS 3.13 对照 Tauri 固定发行归档 SHA-256 `ba63dffc4410ee89193e1cb5a41989991bd77c61068da17e3156d136b7b0b3d8`。预检设置 `NSIS_PATH` 使用该归档，使用 NSIS 原始 COPYING；两条验证都明确设置 zlib。预检不改变主分支的发布配置。
- 已找到 [0.6.1 上游发布构建](https://github.com/tauri-apps/nsis-tauri-utils/actions/runs/44782491012/job/136448554597)：精确源提交 `0e7fc3e4bb8abef88a58c2f8a0644c75bf4334ab`，日志在锁定四个依赖并完成三个架构构建后生成 ZIP `83aede92017ac290a7f2bd606b01950cab2c0e88093d5f2dc9d2ae83bd94db96` 并上传 [发行资产 772686201](https://api.github.com/repos/tauri-apps/nsis-tauri-utils/releases/assets/772686201)。构建日志列明 `nsis-plugin 0.1.2`、`semver 1.0.28`、`windows-sys 0.61.2`、`windows-link 0.2.1`。与 ZIP 和三份 DLL 哈希相符，不是按现有 Cargo.toml 猜测历史依赖。预检从固定源提交下载上游原始两份许可，从 crates.io 下载这四个已知版本及 index 中的 SHA-256 并提取许可或 NOTICE。
- 预检不上传安装包、不触及生产签名。主分支启用任何新打包前，须根据实际 runner 结果和成品目录复核：NSIS stub/插件、运行库、Vite 静态资源、SQLite/本地原生依赖、自解压安装后的字节与用户本地路径；同时保留两版本真实应用升级、坏签名拒绝及角色保留。

Exact end-to-end gates passed on candidate `5ef47ff0d5d63b4ba3dfcce57d8b7fcb19b7b42e` in [run 48997890065](https://github.com/blackSnack/ai-desktop-pet/actions/runs/48997890065): unsigned installed app and notice bytes; disposable signed 0.1.1→0.1.2 update, rejection of wrong signer, successful native restart and save retention. No test binaries/keys or loopback harness are bundled by production packaging.
