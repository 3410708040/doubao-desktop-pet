# NOTICE / 声明

## 1. 与官方无关

本项目（AI桌宠 / Doubao Desktop Pet）是**个人自制的桌面外壳**，用来把豆包（以及任意兼容 OpenAI 接口的大模型）做成常驻桌面的桌宠形象。

- **不是**字节跳动 / 豆包官方的产品、客户端或插件，**与官方无任何关联、未获官方背书**。
- 使用时仍需自行拥有合法的豆包 / 火山方舟 / 其它模型服务账号，本项目不含任何内置凭据。
- 项目里的"豆包"字样仅用于说明它对接的是哪家服务，不表示商标授权。

## 2. 底座与第三方组件

| 组件 | 用途 | 许可 |
|---|---|---|
| [Open-LLM-VTuber](https://github.com/Open-LLM-VTuber/Open-LLM-VTuber) | 语音识别 / 大模型 / 语音合成 / Live2D 后端 | MIT（**不随本仓库分发**，需按上游文档自行部署） |
| three.js + @pixiv/three-vrm（`assets/pet-lib/three-vrm.bundle.js`） | 3D（VRM）形象渲染 | MIT |
| pixi.js（`assets/pet-lib/pixi.min.js`） | Live2D 渲染底座 | MIT |
| pixi-live2d-display（`assets/pet-lib/live2d-cubism4.min.js`） | Live2D 模型驱动 | MIT |
| Live2D Cubism Core（`assets/pet-lib/live2dcubismcore.min.js`） | Cubism 运行时 | **Live2D 专有许可**，仅限按 Live2D 官方条款使用；如再分发请先阅读其许可 |
| edge-tts | 缺 Key 时的免费音色兜底 | 调用微软在线服务 |

## 3. 形象与模型

- `assets/doubao-girl/` 下的立绘、`assets/pet-3d/xinglan/reference/` 下的三视图为本项目自制 / AI 生成，随仓库一并以 MIT 提供。
- `assets/pet-3d/vrm/` 下的 VRM 模型来自第三方（VRoid 生态），**许可各自归属原作者，未随本仓库分发**；需要时请按 `assets/pet-3d/README.md` 的说明自行放置。
- 如果你要商用，请先逐个确认你所使用模型与音色的许可。

## 4. 隐私

本仓库已做过提交前去敏：**不含**手机号、邮箱、身份证、住址、真实姓名、任何 API Key / Token。

`pet-shell/userdata/`（含本地配置与凭据）与 `logs/`（含运行日志与截图）已在 `.gitignore` 中排除，**不会**进入版本库。若你 fork 后要公开自己的分支，请同样确认这两处没有被误提交。
