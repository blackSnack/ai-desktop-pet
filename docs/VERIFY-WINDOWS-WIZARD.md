# Windows 已安装预览：创角原生链路定向验证

仅供 GitHub-hosted Windows CI，对同一工作流、同一提交且已校验哈希的无签名 NSIS 预览运行：

```powershell
./scripts/smoke-windows-preview.ps1 -ArtifactDirectory (Join-Path $env:RUNNER_TEMP 'pet-preview') -VerifySyntheticWizard
```

需前置 `npm ci`。Playwright 连接安装版自己的 WebView2，未启动独立浏览器；只给一次性子进程设置调试环境，使用随机本机端口和独立用户目录，不修改生产应用或注册表。合成网关绑定回环，不连接真实账号或服务。

覆盖 R02–R05 和 C01 的合成成功路径：验证应用设置本身不发请求，两张可区分参考图实际由 Rust 发到 MAGPIE 协议夹具，各动作使用同一锁定母版，逐项确认和保存，关掉应用与网关后重开，并在管理窗口画出本地素材。未验证真实模型、签名更新、独立悬浮窗口、全局鼠标跟随或点穿。原生结果以显式启用后的 Windows 作业为准，不替代真实验收。

依据：[Playwright WebView2 连接](https://playwright.dev/docs/webview2)、[Microsoft WebView2 调试端口与用户目录](https://learn.microsoft.com/en-us/microsoft-edge/web-platform/devtools-mcp-server)。
