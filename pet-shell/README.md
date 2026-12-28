# doubao-desktop-pet（npm 包 = 外壳源码）

> 这是 **AI桌宠（Doubao Desktop Pet）** 的 Electron 外壳源码包，用于在 npm 上分发代码，**不是一个可以 `require()` 的库**。
> 安装完不会出现桌宠；要看它跑起来，请到 GitHub 仓库按 README 起步：
> **https://github.com/3410708040/doubao-desktop-pet**

## 它是什么

把豆包（或任意兼容 OpenAI 接口的大模型）做成常驻 Windows 桌面的桌宠：

- 透明无边框、全局置顶、鼠标穿透可选，托盘与全局快捷键（Alt+Q/E/W/M/S）
- 语音直连：静音 0.8 秒断句 → ASR → LLM → TTS，边说边打断
- 五角色（doubao / gpt / claude / dsh / xinglan）平级共存，各自独立会话、记忆、音色
- 形象双管线：立绘（帧动画）与 3D（VRM / three-vrm），右键随时切换
- 控制台：角色与音色配置、能力台、任务频道、实况监控、口令锁
- 任务卡：路线标注、时间戳 ID、折叠、人工接手

底座是 MIT 的 [Open-LLM-VTuber](https://github.com/Open-LLM-VTuber/Open-LLM-VTuber)（**不随本包分发**，需自行按上游文档部署），外壳为本项目自研。

## 怎么真的跑起来

```bash
git clone https://github.com/3410708040/doubao-desktop-pet
cd doubao-desktop-pet
npm --prefix pet-shell install
npm --prefix pet-shell start        # 或双击根目录的「启动AI桌宠.bat」
```

完整环境（Python 后端、SenseVoice 模型、音色 Key）见仓库 README 第一至四节。

## 许可与声明

MIT（见 LICENSE）。本项目是个人自制，**与字节跳动 / 豆包官方无关**，不含任何内置凭据；第三方组件许可见仓库 NOTICE.md。
