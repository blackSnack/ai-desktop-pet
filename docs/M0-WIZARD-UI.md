# M0 创角界面组件

创角和网关设置使用本地打包的 Web Awesome Core 3.14.0（MIT），只导入用到的核心组件和主题。无 Pro、CDN 或运行时 UI 服务；设置了本地默认图标目录，当前仅用自带的 system 图标；文件输入仍是有独立标签的原生文件选择器。无新的前端框架，没有改 Rust 原生桥或行为状态机。许可证见 [第三方说明](../THIRD_PARTY_NOTICES.md)。

流程：MAGPIE 或自定义网关与图像模型 → 三视图拼图和正视图 → 生成并确认母版 → 四个动作逐项预览、重试和确认 → 保存或试播。推荐的 gflow/nano3 只是可改的候选，不从假模型列表宣称连接成功。系统提示词默认发起时使用，页面可选展开只读预览，不要求填写、不覆盖原生提示词。

验收：
- npm test：焦点进出、模型预设不会串协议、实际原生系统提示词一致性和原有 M0 业务测试。
- npx playwright install chromium、npm run test:ui：模拟素材跑真实 Chromium 键盘进入、Tab/Shift+Tab 焦点限制、Escape 返回、文件选择和取消、四动作试播；阻止并记录任何外部网络请求。无真实网关、照片或费用。
- 原生 Windows WebView2、打包体积增量、可达性人工复核另验；Chromium 不等于 Windows 原生结果。

Windows CI 的无签名预览作业先跑 TypeScript 检查、单元测试和 Chromium 键盘用例，再跑原生测试和打包。浏览器测试禁止 Service Worker，并拦截外部 HTTP(S)；它也核对无签名预览的更新按钮不下载或安装。签名发布的条件不变。
