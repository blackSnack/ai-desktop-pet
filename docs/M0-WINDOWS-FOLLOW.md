# M0：Windows 桌面跟随与点穿方案

状态：候选设计和独立 Rust 模块。现有桌宠仍只有窗口内互动。**未接产品开关、未编译 Rust、未在 Windows 验证桌面级跟随或点穿。**

## 原生接口

- 新建独立的 `pet-overlay` 窗口，设置页/向导仍在固定的管理窗口；不得让整块向导跟随指针。用户打开「跟随鼠标」前，原生层不启动采样；默认关闭，不无感恢复。拖放、抚摸和系统/显示器状态切换优先；关闭、最小化、隐藏或退出即停。保留可点击的托盘关闭入口。
- 原生侧以 20–30 Hz 定时调用一次 Tauri `cursor_position()`；没有全局 hook、键盘捕获或屏幕采集。只在内存计算当前一帧位置差，不记录、持久化或把原始位置发给 WebView/模型。改位置前再次检查开关代次，在原生 UI 线程应用且不抢焦点；只给渲染层“行走/待机”和方向等状态。平台调用失败时停止本次，不切换桌面、重试旧样本或请求更高权限。
- Tauri 的采样、窗口边界、显示器边界和工作区都使用**带符号的物理坐标**；左侧/上方副屏可以为负。不要对全局坐标乘 DPI。仅将动作速度和安全距离从逻辑单位乘当前显示器比例，算出的物理位置用 Tauri `set_position(PhysicalPosition)`。若前端另需本窗口的逻辑坐标，先减客户区物理原点，再除以当前窗口比例，不拿浏览器的单一全局缩放混算。
- M0 候选策略：在当前显示器可工作区域跟随，保留任务栏，鼠标跨到别屏时停在本屏；用户手动将宠物移到别屏后，以新显示器位置和 DPI 恢复。跨屏时禁用采样，收到 `ScaleFactorChanged`/移动/显示拓扑事件后丢掉旧快照，等窗口完全在新工作区后再用新快照；不从旧屏跳到新屏。连续自动穿越混合 DPI 边界不计入这段候选。

## 点穿不是跟随

- CSS `pointer-events:none` 不能把操作送给下方别的应用。Tauri 的 `setIgnoreCursorEvents` 只切整窗，不能作为“透明处点穿、角色可点”的通过证据。此候选不改变任何指针路由。
- 如 Tauri/WebView2 实机无法同时满足两者，优先把 **2D 宠物展示窗**换成独立 Win32 layered window：使用 `UpdateLayeredWindow` 提交支持命中的逐像素透明表面，零 alpha 才穿透，不使用会让整窗失去命中的 `WS_EX_TRANSPARENT`。设置、创角和资产仍留 Tauri。微软 `WM_NCHITTEST` 的 `HTTRANSPARENT` 同线程限制也不能当跨应用命中通用解；具体 Windows 原生路径需实测再落地。

## 实测验收

1. 在本应用之外移动鼠标：开关关时没有原生采样/移动，开时宠物才跟随，停止后立刻停；下方应用始终保持焦点。
2. 100% 主屏 + 150% 左侧屏，以及上方负 Y 副屏：本屏跟随、鼠标跨屏保持、手动切屏后正确恢复，不能越出工作区或突然跳动。
3. 单测负坐标、缩放只应用一次、失效数据停留、限速、任务栏边界，并实测拔屏、缩放变化、隐藏和拖拽冲突。
4. 点穿另录用户实点结果：透明边缘点到独立应用，有效主体接住拖拽，释放后焦点不被夺走。不能用 WebView 内点击证明跨应用点穿。

纯坐标测试可在有 Rust 的非 Windows 环境单独执行：`rustc --edition 2021 --test src-tauri/src/windows_cursor.rs -o <scratch>/windows-cursor-tests`，再运行该测试文件。Windows 原生 API 编译需将模块接入 Tauri crate。两种验证均不能替代 Windows 双屏实测。

一手参考：[Tauri 窗口坐标](https://docs.rs/tauri/latest/tauri/webview/struct.WebviewWindow.html#method.cursor_position)、[显示器工作区与缩放](https://docs.rs/tauri/latest/tauri/window/struct.Monitor.html)、[Windows DPI 变更](https://learn.microsoft.com/en-us/windows/win32/hidpi/wm-dpichanged)、[Windows layered window 命中](https://learn.microsoft.com/en-us/windows/win32/winmsg/window-features#layered-windows)、[WM_NCHITTEST](https://learn.microsoft.com/en-us/windows/win32/inputdev/wm-nchittest)。
