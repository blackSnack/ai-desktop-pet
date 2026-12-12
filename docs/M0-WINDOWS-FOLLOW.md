# M0：Windows 桌面跟随候选

状态：已把 Windows follow module 接到独立宠物窗，待 Windows 构建和实机体验，**不等于点穿、全屏自动跨屏或 Windows 验收通过**。

## 点击后发生什么

1. 管理窗的「桌面跟随」默认关。用户点开后才创建并显示小型、非焦点 `pet-overlay`；向导、设置和管理窗不动。宠物窗从已有本地素材包桥读取最近有效版本，无保存时使用合成演示。它不启用生图、视频或其他网关请求。
2. 独立渲染器最多每 50 ms 请求下一步，原生层再次限速，不向渲染器返回光标位置，只返回移动状态和方向。无后台钩子、键盘/按钮状态读取、全屏截图、坐标历史或上报。关掉后窗口隐藏，轮询取消；关闭主窗时关掉宠物窗。宠物窗隐藏、最小化或原生出错时不继续采样。
3. 按下宠物时暂停窗体跟随；拖拽及落地在窗体内部，等本地动作结束后恢复。原生层根据代次拒绝过期移动和暂停请求。未实现把宠物窗直接拖到另一个屏幕。
4. 原生坐标全部使用有符号物理像素，仅将速度、间距和摆放留边按所在显示器比例换算。初次摆放在管理窗当前显示器的工作区内；不越过任务栏。指针跑到其他屏幕时宠物停在原屏，想换屏可移动管理窗后重新打开跟随。

浏览器和其他系统保留原来的窗口内鼠标跟随，不声称具有系统桌面级移动。

## 不把透明背景当成点穿

CSS `pointer-events:none` 不等于下层独立应用收到点击。Tauri 的整窗忽略开关也不能证明逐像素命中，未使用它冒充。若实机 WebView2 无法同时保证“点毛毛能拖、点透明处能继续用下方软件”，单独评估小型 Win32 layered sprite window 作为宠物表现层；微软文档说明零 alpha 区域逐像素穿透的行为，仍要实测。不以 `WM_NCHITTEST` 的 `HTTRANSPARENT` 同线程路径代替跨应用验收。

## 证据和剩余验收

- 便携 TypeScript 三个合成用例验证：关/隐藏/拖拽不创建采样定时器、单飞且隐藏后丢弃旧结果、停止/错误后不继续。
- 五个 Rust 几何用例覆盖负坐标、缩放、同屏限制、任务栏和延迟；真实编译另结。Windows 仍需验证 WebView2 本地双窗口加载、非焦点、用户操作时暂停以及混合 DPI 多屏移动。
- 最终测试：用 Windows 100% 主屏与左侧 150% 或上方副屏，实试跨屏停留、换屏重开、关停、隐藏、窗口内拖拽和背景应用焦点。屏幕像素点穿另报结果，不用合成测代替。

一手参考：[Tauri 窗口坐标](https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindow.html#method.cursor_position)、[显示器工作区](https://docs.rs/tauri/latest/tauri/window/struct.Monitor.html)、[Windows DPI 变更](https://learn.microsoft.com/en-us/windows/win32/hidpi/wm-dpichanged)、[Windows layered window](https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features#layered-windows)。
