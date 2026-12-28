# scripts — 这个目录里的工具

都是 PowerShell / Python 小脚本，直接双击或 `powershell -File xxx.ps1` 运行。
**注意：.ps1 里不写中文字面量**——PowerShell 5.1 按 ANSI 读脚本，UTF-8 中文会把引号配对搞断。

> 2026-12-23 整理：原来 63 个文件里混着 40 多个一次性探针（`_` 开头的截图/改设置/拖动测试脚本、
> `cdp.py`、`scan_*.py`、`ws_voice_test.py` 之类），已全部删除。这里只剩真正还会用的工具。

## 交付 / 部署

| 文件 | 干什么 | 用法 |
| --- | --- | --- |
| `build-exe.ps1` | 把 `pet-shell` 装订成 `DoubaoPet\DoubaoPet.exe`（免安装，268MB）。拷 Electron 运行时 + 改 exe 名 + 应用代码放 `resources\app`，不开 asar | `powershell -File build-exe.ps1` |
| `autostart.ps1` | 开机自启开关。`on` = 往启动文件夹 + 桌面各放快捷方式；`off` = 删掉启动文件夹那个 | `powershell -File autostart.ps1 on` / `off` |
| `setup-env.bat` | 首次配环境：建 venv、装依赖 | 双击 |

打包后的目录结构必须是：

```
doubao-desktop-pet\
  DoubaoPet\           exe 在这
  Open-LLM-VTuber\     后端和 .venv
  pet-shell\userdata\  设置和记忆（exe 版与开发版共用）
```

`main.js` 的 `findRoot()` 会从 exe 位置往上找这个结构，所以整个 `doubao-desktop-pet` 文件夹可以整体搬走，但**不能只把 DoubaoPet 文件夹拷出去**。

## 运行时辅助

| 文件 | 干什么 |
| --- | --- |
| `right-hook.ps1` | 低级鼠标钩子：鼠标穿透开着时，把落在桌宠窗口里的**右键**截下来给外壳弹菜单，左键照旧穿透 |
| `kill-right-hook.ps1` | 按 `userdata\right-hook.pid` 核对命令行后收掉上面那个钩子进程 |
| `switch-llm.ps1` | 切后端 `conf.yaml` 里的 LLM 线路 |
| `check-html-scripts.js` | 把 `companion.html` / `console.html` 里的内联 `<script>` 抽出来编译一遍，抓语法错误（改完 html 必跑）。用法：`node check-html-scripts.js ..\pet-shell\companion.html ..\pet-shell\console.html` |

## 立绘流水线（`assets\doubao-girl`）

顺序大致是：`build_avatars.py` / `build_one_avatar.py` 出图 → `refit_avatar.py` 重构（去灰影、对齐脚底）
→ `cutout.py` + `cleanup_alpha.py` 抠图清噪 → `make_frames.py` 出 base/blink/talk 帧
→ `make_wave.py` 从 `raw_wave\` 生成挥手序列 → 落到 `assets\doubao-girl\frames\<形象>\`。

| 文件 | 干什么 |
| --- | --- |
| `build_avatars.py` / `build_one_avatar.py` | 批量 / 单个生成立绘（读 `assets\doubao-girl\raw_multi`） |
| `refit_avatar.py` | 重构图：缩放对齐、去底部灰影、保证脚底在画布 98.7% 处 |
| `cutout.py` | 抠主体 |
| `cleanup_alpha.py` | 清半透明噪点（alpha < 阈值归零） |
| `crop_subject.py` | 按不透明像素裁边 |
| `fix_ground.py` | 修脚底/地面残留 |
| `lock_lower.py` | 锁下半身（做上半身摆动层用） |
| `split_orb.py` | 拆光球/特效层 |
| `make_frames.py` | 生成 `base.png` / `blink.png` / `talk.png` |
| `make_wave.py` | 从 `assets\doubao-girl\raw_wave` 生成 `wave\` 序列帧 |
| `make-icon.py` | 立绘 → `assets\doubao-pet.ico`（16~256 多尺寸，22% 圆角 + 淡蓝描边） |
| `make-faces.py` | 从每张 `base.png` 裁出 `face.png`（256×256，用 alpha 包围盒取头肩），给完整面板的聊天消息当头像。换立绘后要重跑 |

> `raw_multi\` 和 `raw_wave\` 是上面几条流水线的输入，**别删**。
> 其他 raw 版本（raw_v1 / raw2 / raw_wave_v1 / frames_oldbox / body.png）已在 2026-12-23 清掉。

## 已删除的东西（别再来一遍）

- `_shot.ps1` / `_shrink.py`：截图与压缩。现在直接 `System.Drawing` 全屏截 + PIL 缩放，写在对话里跑即可；
- `_dragtest.ps1`：**用真实鼠标模拟拖动**——会动光标、真按下松开，屏幕上开着菜单就会误点
  （历史上把档位点成 75%、把 ChatGPT 请上场过）。验证拖动请用日志里的 `[drag] end`；
- `cdp.py`：CDP 9222 接不上，改用 `--dom-check` / `--probe` 这些壳自带的自检参数；
- `scan_api.py` / `scan_ctx.py` / `scan_frontend.py` / `analyze_menu.py`：底座前端源码扫描，一次性；
- `ws_latency.py` / `ws_voice_test.py` / `bench_llm.py` / `probe_sapi.py`：语音与模型测速，一次性；
- `kill_shadow.py`：按颜色删灰影会啃掉人物，方案已被否决；
- `_settroupe.py` / `_fixsettings.py` / `_setmode.py` / `_set_default.py`：直接改 `settings.json` 的小工具，
  现在都改成"先 `Stop-Process -Name DoubaoPet` 再改再启动"，临时写一行就行。
