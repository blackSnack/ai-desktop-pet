# 桌宠 M0 生图网关适配
这个 crate 在原生进程使用，不提供面向 WebView 的任意 HTTP、读取路径或下载接口。它一次接收提示词和 1–3 张参考图，输出一张可解码的 PNG/JPEG/WebP。将三视图拼图、正视图作为两张引用；母版和动作生成是上层分别发起的有状态任务，必须关联网关配置和用户已确认的母版。不要把本接口成功等同于角色相似度、透明度或动作完整性验收。

| 协议 | 用户配置的 API 根路径示例 | wire contract |
| --- | --- | --- |
| Magpie 图片编辑（M0 首选） | 用户已有的 Magpie HTTPS 网关（根路径含 `/v1`） | `POST images/edits` JSON；`model`（如 `gflow/nano3`）、`prompt`、`n:1`、`response_format:b64_json`、`image:[data:image/...]`、可选 Bearer；读取 `data[0].b64_json` |
| OpenAI 兼容图片编辑 | `http://127.0.0.1:8080/v1` | `POST images/edits` multipart；`model`、`prompt`、每图一个 `image[]`、可选 Bearer；读取 `data[0].b64_json` |
| Gemini 原生 GenerateContent | `https://gateway.local/gemini/v1beta` | `POST models/{model}:generateContent`；`contents.parts.inlineData`、`responseModalities`、可选 `x-goog-api-key`；读取第一候选非思考部分的 `inlineData` |

- Magpie 模式面向实际 HTTP 网关，不是 GFlow 插件内部的虚拟 URL。插件注册的裸模型名与网关路由不同；优先显式填写已有网关的 `gflow/nano3`（保留可编辑），不把可能切换模型的路由组作为隐式回退。只发送引用数据，不传本地文件路径，不假定外层支持 multipart 或模型能保持透明背景。
- [OpenAI Images Edit 官方契约](https://developers.openai.com/api/reference/resources/images/methods/edit) · [Gemini GenerateContent 官方契约](https://aistudio.google.com/api-reference/generate-content/generate-content)
- 网关不等于模型：提供商必须在所配协议下真正支持多图输入、图片输出和返回内联数据。只有模型列表、只回文本、仅返回 URL、异步任务 ID、OpenAI Responses API 或 Gemini Interactions-only 都不视作支持。crate 不硬编码默认模型、也没有自动降级成文本或绕过网关。
- HTTPS 按客户端默认信任链校验证书，不降低 TLS 校验。loopback HTTP 可供本机开发；局域网明文仅允许显式选择且无凭据的私有 IP（发送的图片也会是明文），有凭据的 LAN 网关须用 HTTPS。密钥只进指定头，不能作为 URL 参数或日志，不接收重定向，不下载返回 URL，不使用系统代理，不自动重试付费请求。
- 图片会做格式、尺寸、响应体和解码上限检查；不能代替资产层的透明度、对齐、去 EXIF、内容与身份确认。产品应先规范化本地输入再传入；原始素材、模型密钥不得放进仓库。
- 合成 loopback 契约测试：`cargo test --manifest-path crates/pet-gateway/Cargo.toml`。不联系真实服务、不发用户照片、不消费点数。用户网关、平台安装、完整 UI 到真实出图链路单独验收。

## 原生适配接线
用用户主动保存的版本根、协议、模型 ID 和从系统凭据库读出的可选密钥构造 `Gateway`；上层不保存请求失败后的候选图，并明确标识「未联系服务」「无法连接」「鉴权失败」「协议不支持/未返回图片」等状态。调用耗时网络和图片验证要离开 UI 线程，取消或关闭窗口后忽略过期结果，重新生成需要显式触发。

### Magpie discovery

On explicit catalog refresh, read `GET /v1/models?kind=image` from the same
configured gateway and apply the same redirect, no-proxy and authentication
policy as image edits. A bare Magpie host denotes its documented `/v1`
prefix. A reverse proxy's explicit root is kept as supplied. The catalog
never posts a generation job or carries images, and model metadata is not
proof that paid generation will succeed.

The chooser may list image-edit models and explicitly exposed groups
(`group/`, `auto/`, or an explicit group marker). An advertised endpoint list
without image edit is not eligible. Older rows with no edit metadata are
unverified, not promoted as ready; chat, video and explicitly text-only
entries are excluded. Do not fetch hidden groups from administrative APIs.

The generation adapters for OpenAI and Gemini remain available. Automatic
discovery currently reports unsupported for those dialects instead of
mistaking a general model list for image-edit capability.

Reference: [Magpie integration](https://usemagpie.ai/docs/integrate#models).
