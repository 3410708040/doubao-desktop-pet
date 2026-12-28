/*
 * AI桌宠 · Electron 外壳
 * ---------------------------------------------------------------
 * 1) 拉起 Python 后端（Open-LLM-VTuber），端口就绪再开窗
 * 2) 透明 + 无边框 + 全局置顶窗口，加载网页端并切到 pet 模式
 * 3) 托盘：语音开关（mic-toggle）/ 鼠标穿透 / 换装 / 重启后端 / 退出
 * 4) 与前端约定的 IPC：db-set-mode / mic-toggle / interrupt / force-ignore-mouse
 */

const {
  app,
  BrowserWindow,
  Tray,
  Menu,
  globalShortcut,
  nativeImage,
  session,
  shell,
  ipcMain,
  screen,
  desktopCapturer,
  dialog,
  clipboard,
} = require("electron");
const path = require("path");
const fs = require("fs");
const crypto = require("crypto");
const http = require("http");
const { spawn, execFile } = require("child_process");

// 立绘 PNG 是就地替换的（文件名不变），Chromium 会拿 HTTP 缓存给旧图，
// 关掉缓存才能保证改完图重启就生效。
app.commandLine.appendSwitch("disable-http-cache");

// ---------------------------------------------------------------- 路径
// 开发时 __dirname = ...\pet-shell，打包后 = ...\AI桌宠\resources\app。
// 所以不能只靠 ".."，按候选顺序找一个真的有 Open-LLM-VTuber\run_server.py 的根目录。
function findRoot() {
  const cands = [];
  if (process.env.DB_PET_ROOT) cands.push(process.env.DB_PET_ROOT);
  cands.push(path.resolve(__dirname, ".."));
  // 打包版：exe 在 <root>\DoubaoPet\，app 在 <root>\DoubaoPet\resources\app
  try {
    const exeDir = path.dirname(process.execPath);
    cands.push(path.resolve(exeDir, ".."));
    cands.push(exeDir);
    cands.push(path.resolve(exeDir, "..", ".."));
  } catch (_) {}
  for (const c of cands) {
    try {
      if (fs.existsSync(path.join(c, "Open-LLM-VTuber", "run_server.py"))) return c;
    } catch (_) {}
  }
  return path.resolve(__dirname, "..");
}
const ROOT = findRoot();
const REPO = path.join(ROOT, "Open-LLM-VTuber");
const PY = path.join(REPO, ".venv", "Scripts", "python.exe");
const PORT = 12393;
const APP_URL = `http://127.0.0.1:${PORT}/`;

// 数据统一留在 <root>\pet-shell\userdata：开发版和打包版共用一份设置，不用重设
const DATA_DIR = path.join(ROOT, "pet-shell", "userdata");
fs.mkdirSync(DATA_DIR, { recursive: true });
app.setPath("userData", DATA_DIR); // 不往 C 盘写
const SETTINGS_FILE = path.join(DATA_DIR, "settings.json");
const PID_FILE = path.join(DATA_DIR, "shell.pid");
try {
  fs.writeFileSync(PID_FILE, String(process.pid), "ascii");
} catch (_) {}
const LOG_DIR = path.join(ROOT, "logs");
fs.mkdirSync(LOG_DIR, { recursive: true });

// 记忆与亲密度：独立模块，数据落 userdata/memory.json（E 盘）
// 亲密度按人各记一份，五个 id 由 memory.js 自带默认表（与下面的 GIRL_IDS 同一组，
// 这里不传是因为 GIRL_IDS 还没定义，传了会踩 TDZ）
const { createMemory, LEVELS } = require("./memory.js");
const memory = createMemory(DATA_DIR, { defaultGirl: "xinglan" });

// ---------------------------------------------------------------- 状态
const defaults = {
  width: 460,
  height: 660,
  x: null,
  y: null,
  mode: "pet", // pet | window
  clickThrough: false,
  voiceOn: false, // 语音默认关闭，用户点了麦克风才开（开过一次后会被记住）
  avatar: "girl", // girl = 自绘 AI 桌宠 | live2d = 原 Live2D 模型
  girlVer: "xinglan", // 自绘形象：xinglan(通用·默认) | doubao | gpt | claude | dsh
  chatBar: false, // 底部文字输入条是否常显（默认收起，Alt+I 随时开）
  statusBubble: true, // 状态条是否贴到人物旁边做成气泡（false = 保留底部固定）
  sayBubble: true, // 人物下方字幕气泡：显示「我说的话」和「她的回答」
  micTag: true, // 「在听 · 直接说话就行」小标：麦开着就贴脚边亮一行，字幕出来就让位
  // 把活交给本机客户端之后，最后那一下要不要替用户按：
  // off = 只复制（现状）| paste = 唤起客户端后自动 Ctrl+V 填进去 | send = 再补一个回车
  // 客户端是别的进程，只能靠「抢到前台 + 模拟按键」，抢不到前台就自动退化成只复制。
  autoSend: "paste",
  // 本机 Python：office.py 靠它写 docx / xlsx / pptx、抽 PDF 文字。
  // 换机器或换虚拟环境时只改这里（控制台「任务与权限」也能改）。
  pyExe: "D:\\NewPython\\anzhaungbao\\Environment\\python.exe",
  relayToClient: true, // 桌宠说的话转给官方客户端执行（不吃本地小模型）
  followAvatar: false, // 打开某客户端时是否顺手把形象也换成它（通用形象下默认不换）
  petScale: 0.75, // 桌宠缩放倍率（相对 baseW/baseH），默认 75%
  // 形象来源：sprite = 立绘（默认）| live2d = 这位形象的 2D 建模 | vrm = 这位形象的 3D 模型
  // 「建模」「3D」都不是全局共用一个模型，而是**每个形象各有一份**：谁上场就用谁的。
  // 没建模 / 没 3D 的那位切过去会自己退回立绘，不会空着。
  figureSource: "sprite",
  l2dModels: { xinglan: "xinglan" }, // { 形象id: 建模目录名 }；目录在 live2d-models\<名字>\
  vrmModels: {}, // { 形象id: vrm 文件名 }；文件在 assets\pet-3d\vrm\<名字>.vrm
  // 3D 模型的显示名：{ 文件名: "自定义名字" }。文件名只是磁盘上的标识，下拉里可以显示中文名。
  vrmAlias: {},
  // 3D 模型的手感覆盖：{ 文件名: { stiffness, drag, gravity } }。
  // 不填就走自适应（刚度低于 1.15 顶上去、阻尼低于 0.9 顶上去、重力只往下压）。
  // 之所以要这个：物理参数是作者写在 .vrm 里的，不同模型差 3 倍以上（见 vrm3d.js 的注释）。
  vrmTune: {},
  stage: false, // 已弃用：改由 troupe 决定桌面上有谁
  troupe: null, // 桌面上有谁：null = 还没设过（首次按 girlVer 初始化）；[] = 全都回屋了
  companionPos: {}, // 每个桌宠自己的位置 { id: [x, y] }，各拖各的，重启站回原地
  companionScale: { doubao: 0.75, gpt: 0.75, claude: 0.75, dsh: 0.75, xinglan: 0.75 }, // 每人一份体型
  // 统一体型锁：默认开着。星澜点「总档位」= 全场强制统一，个人那份一律不生效；
  // 某个形象在自己菜单里动了「我的大小」，就自动解锁（只有她脱离统一，别人照旧跟总档位）。
  scaleUnified: true,
  chatWith: "", // 正在和谁说话（点哪个桌宠就记成谁）
  baseW: 572,
  baseH: 752,
  workspaceId: "doubao", // 当前绑定的工作台（与形象一一对应）
  workBounds: null, // 工作台窗口位置尺寸
  apps: {}, // 本地客户端路径，例如 { dsh: "D:\\...\\dsh.exe" }
  modelCfg: { provider: "ollama_llm", model: "qwen2.5:7b-instruct-q4_K_M", base_url: "http://localhost:11434/v1", api_key: "" },
  // 对话谁来回：只看 relayToClient（true = 已装客户端接力，false = 本机模型 B 云端 API 优先、C ollama 兜底）。
  // 曾经还有一个 answerVia 字段写着 client，但全代码没有一处读它，跟真开关打架，已删。
  bubbleSec: 12, // 对话气泡停留秒数，0 = 一直挂着
  // 模型接工具（brain.js）：开着的时候，规则认不出的活先问模型「你打算用哪个工具」，
  // 模型选得出就真跑（本地工具），选不出才退回任务包。关掉就只走规则。
  toolBrain: true,
  toolHops: 3, // 一轮最多让它连着动几次手（本地小模型慢，给 3 跳）
  toolHopsApi: 8, // 云端模型才敢放开：写工程 + 自检要好几跳
  toolTimeout: 120, // 单次请求等多久（秒）
  engineerFree: true, // 工程模式：模型跑 node/python/pwsh 的自检命令不再逐条弹确认（白名单内、只碰 E/D 盘）
                      // 开发阶段默认开着；不放心就在控制台关掉，关掉后每条命令都要点一下
  nativeBar: "show", // 完整面板里底座原生工具条（齿轮/人/时钟 + 新建对话/图层）：hide | show
                     // 默认先留着：它的类名随底座版本变，等 logs/dom-live.json 抓到真实结构再逐条精准隐藏
  voiceSpeed: 0, // edge-tts 语速百分比
  affinityBadge: true, // 人物旁边是否显示亲密度小徽章
  transMode: "auto", // auto = 简单问题原样、长问题摘要；full = 全量转述
  // 会话复用：网页版每 loadURL 一次就是一个新会话，聊十次就有十条孤立的记录。
  // 打开的时候记住「上次停在哪个会话」，下次直接进去接着聊。
  sessionReuse: true,
  workspaceUrl: {}, // { doubao: "https://www.doubao.com/chat/xxxx", ... }
  // ---------------- 任务与权限（2026-12-25 多 agent 协同） ----------------
  // 权限档位：read 只读 | write 可改（删除/覆盖/脚本仍单独确认）| all 全部（可删可批量可跑脚本）
  // 硬红线不受档位影响：C 盘只读、系统/程序目录禁写、删除进备份、密钥文件禁读
  permLevel: "write",
  // 指定某人干活、她干不了时：ask = 先问一句再转；auto = 直接转
  autoDelegate: "ask",
  // 被派出去的人能不能再往下转（默认不能，最多一级，防踢皮球）
  allowChain: false,
  // 同一时刻只允许一个角色动文件：动手前上锁，收工解锁，其余排队
  workLock: true,
  // 角色旁边挂一张任务小卡（在干嘛、干到哪了）
  taskCard: true,
  // 启动默认：输入框默认收起、麦克风默认关（都在控制台里可改）
  startChatBar: false,
  startVoice: false,
  // 派活表覆盖：{ office:"doubao", code:"gpt", longrun:"claude", batch:"dsh", other:"host" }
  delegateTable: {},
  // 工具允许动的目录（白名单，C 盘永不写入）
  workRoots: ["E:\\", "D:\\"],
  // 任务卡/任务记录保留条数
  taskKeep: 40,
  // 控制台里"新加一位"的形象：{ id, name, label, dir, at }
  // 加进来就算一个正常个体 —— 模型/音色/记忆/亲密度/上下场全都跟内置那几位一样走
  customGirls: [],
};
// 自绘形象清单，必须与 PET_GIRL_SCRIPT 里的 GIRLS 保持一致
const GIRL_IDS = ["doubao", "gpt", "claude", "dsh", "xinglan"];
const GIRL_LABELS = {
  doubao: "豆包 · 薰衣草紫纱",
  gpt: "ChatGPT · 墨绿长礼服",
  claude: "Claude · 陶土橙薄纱",
  dsh: "DeepSeek Harness · 星芒蓝紫礼服",
  xinglan: "星澜（通用）· 半写实",
};
// 权限三档的短名：菜单、控制台、日志都用这一份，避免三处各写一套说法
const PERM_LABEL = { read: "读", write: "写", all: "全部" };

// —— 每个形象自己的「建模」——
// 一个形象 = 一张立绘（必有）+ 一份建模（可无）。切「立绘 | 建模」就是切这两条皮，
// 换人时建模跟着人走：谁上场就用谁的模型，没有就退回立绘。
function l2dModelOf(id) {
  const m = (settings.l2dModels || {})[id];
  return typeof m === "string" ? m.trim() : "";
}
// 模型目录真在才算「已建模」，光配置里写个名字不算（防止下拉里出现点不开的空项）。
// 两种都算：真 Live2D（<名字>.model3.json）和轻量建模（lite.json）。
function l2dReady(name) {
  if (!name) return false;
  try {
    const d = path.join(REPO, "live2d-models", name);
    return (
      fs.existsSync(path.join(d, name + ".model3.json")) || fs.existsSync(path.join(d, "lite.json"))
    );
  } catch (_) {
    return false;
  }
}

// —— 每个形象自己的「3D 模型」（.vrm）——
// 第三档形象源：真三维 + 骨骼。同样是"一个形象一份"，换人跟着人走。
// 模型统一放项目自己的资源目录 assets\pet-3d\vrm（跟立绘、前端库一个地方），
// 不再塞在底座 Open-LLM-VTuber 下面；老位置还留着的话照样读得到，免得旧文件一下全"消失"。
const VRM_DIR = path.join(ROOT, "assets", "pet-3d", "vrm");
const VRM_DIR_OLD = path.join(REPO, "vrm-models");
function vrmDir() {
  try {
    if (fs.existsSync(VRM_DIR)) return VRM_DIR;
  } catch (_) {}
  return VRM_DIR_OLD;
}
function vrmModelOf(id) {
  const m = (settings.vrmModels || {})[id];
  return typeof m === "string" ? m.trim() : "";
}
// 一个 3D 模型再小也得有几 MB；100KB 以下的一律当作"还没下完/下坏了"，
// 否则下载中的空壳文件会立刻出现在下拉里，一选就白屏。
const VRM_MIN_BYTES = 100 * 1024;
function vrmFileOk(p) {
  try {
    const st = fs.statSync(p);
    return st.isFile() && st.size >= VRM_MIN_BYTES;
  } catch (_) {
    return false;
  }
}
function vrmReady(name) {
  if (!name) return false;
  try {
    return vrmFileOk(path.join(vrmDir(), name + ".vrm"));
  } catch (_) {
    return false;
  }
}
// 3D 模型目录里现有的 .vrm（控制台下拉的候选）
function listVRMModels() {
  try {
    const d = vrmDir();
    if (!fs.existsSync(d)) return [];
    return fs
      .readdirSync(d)
      .filter((f) => /\.vrm$/i.test(f))
      .filter((f) => vrmFileOk(path.join(d, f)))
      .map((f) => f.replace(/\.vrm$/i, ""))
      .sort();
  } catch (_) {
    return [];
  }
}

// 「桌面上有谁」：每个形象都是独立个体，上不上场由你一个个点。
// 没有主次、没有候场队列，也允许全都回屋（用右键或托盘再叫回来）。
// 但**每次启动都从星澜一个人开始**：上次退出时场上是谁不带到下一次，
// 否则昨天测试留下的阵容，今天开机还躺在那儿，看着像程序没重启。
const START_GIRL = "xinglan";
function getTroupe() {
  if (!Array.isArray(settings.troupe)) {
    settings.troupe = [START_GIRL];
    saveSettings();
  }
  const raw = settings.troupe;
  const list = raw.filter((id) => GIRL_IDS.indexOf(id) >= 0);
  return list.filter((id, i) => list.indexOf(id) === i);
}

// 启动那一下把阵容和主窗形象都拉回默认，并把这份状态落盘，
// 免得进程里是星澜、文件里还是豆包，下下一轮又乱回去。
function resetTroupeOnBoot() {
  settings.troupe = [START_GIRL];
  settings.girlVer = START_GIRL;
  saveSettings();
}

// 主窗这个"身体"归 girlVer 用；她若不在场上，主窗就把人藏起来，只剩空壳。
function girlOnStage() {
  const v = GIRL_IDS.indexOf(settings.girlVer) >= 0 ? settings.girlVer : "xinglan";
  return getTroupe().indexOf(v) >= 0;
}

function troupeShort(id) {
  return String(GIRL_LABELS[id] || id).split("·")[0].trim();
}

// ---------------------------------------------------------------- 点名 / 广播
// 五个形象各有各的名字。用户喊名字就是「我在跟这一位说话」，没喊就是对着全场说。
//
// 要点：
//   1. 喊了名字 → 这一轮由她当发言人（她张嘴、同伴只是听着）；
//      没喊名字 → 主窗那位说话，其余在场的听着（不是五个人一起张嘴）。
//   2. 「XX 出来一下」= 语音唤上场，和右键点「上场」等价，不用手动。
//   3. 「XX 回屋吧」= 语音让她下场。
//   4. 名字按长度从长到短匹配（chatgpt 先于 gpt），「豆包桌宠」这种在说软件的说法不算喊人。
const GIRL_NAMES = {
  xinglan: ["星澜", "星兰", "小星"],
  doubao: ["豆包", "小豆", "豆包娘"],
  gpt: ["chatgpt", "gpt", "g老师", "小g"],
  claude: ["claude", "克劳德"],
  dsh: ["deepseek", "dsh", "小d"],
};
// 气泡里回话用的口头称呼（别念全名「DeepSeek Harness · 星芒蓝紫礼服」）
const GIRL_CALL = { xinglan: "星澜", doubao: "豆包", gpt: "GPT", claude: "Claude", dsh: "DSH" };
// 喊人用的名字表：控制台后加的人也要能被喊到，所以这份不是一次算死，加/删人时重建
let NAME_ENTRIES = [];
function rebuildNameEntries() {
  const arr = [];
  GIRL_IDS.forEach((id) => {
    const names = GIRL_NAMES[id] || (GIRL_CALL[id] ? [GIRL_CALL[id]] : []);
    names.forEach((n) => arr.push({ id, n: String(n).toLowerCase() }));
  });
  arr.sort((a, b) => b.n.length - a.n.length); // 长名优先：chatgpt 不能被 gpt 抢走
  NAME_ENTRIES = arr;
}
rebuildNameEntries();
// 「豆包桌宠」「GPT 客户端」这类是在聊软件，不是在喊人
const NAME_SELF_NOUN = /^(桌宠|程序|软件|应用|客户端|电脑版|桌面版|exe|接口|模型)/i;

function detectAddressee(raw) {
  const text = String(raw || "").toLowerCase();
  if (!text) return null;
  let hit = null;
  for (const e of NAME_ENTRIES) {
    const at = text.indexOf(e.n);
    if (at < 0) continue;
    if (NAME_SELF_NOUN.test(text.slice(at + e.n.length, at + e.n.length + 4))) continue;
    hit = { id: e.id, name: e.n, at };
    break;
  }
  if (!hit) return null;
  const before = text.slice(Math.max(0, hit.at - 6), hit.at).trim();
  const after = text.slice(hit.at + hit.name.length, hit.at + hit.name.length + 10);
  if (/(出来|上场|上来|过来|来一下|现身|露面|站到|站过来|出来一下)/.test(after) || /(叫|请|让)$/.test(before)) {
    return { id: hit.id, act: "summon" };
  }
  if (/(回屋|回去|下去|退下|休息|先走|下场|隐身|歇着)/.test(after)) {
    return { id: hit.id, act: "dismiss" };
  }
  return { id: hit.id, act: "address" };
}

// 本轮谁在说话。空字符串 = 没点名，默认主窗那位。
// 有有效期：过一会儿没人再点她，就自动回到「默认发言人」，免得她一直抢着答。
let speakerId = "";
let speakerAt = 0;
const SPEAKER_TTL = 120 * 1000;

function currentSpeakerId() {
  if (speakerId && Date.now() - speakerAt > SPEAKER_TTL) speakerId = "";
  return speakerId;
}

function setSpeaker(id) {
  const next = GIRL_IDS.indexOf(id) >= 0 ? id : "";
  const changed = next !== speakerId;
  speakerId = next;
  speakerAt = Date.now();
  if (changed) logLine(`[name] 发言人 ${next || "(默认)"}`);
  applySpeaker();
  // 轮到她说话了：嗓子换成她的、大脑也换成她的（各人有各人的模型和人设）
  if (changed) {
    // 点名了 → 换成她；没点名（回到默认）→ 换回默认那位。
    // 只写 if (next) 的话，点完名再回到默认，后端装的还是上一位的大脑 —— 自检抓出来的坑。
    const tgt = next || String(settings.girlVer || "xinglan");
    logLine(`[name] 嗓子与大脑跟随 → ${tgt}`);
    applyPersonaVoice(tgt).catch(() => {});
    applyPersonaBrain(tgt).catch(() => {});
  }
  return changed;
}

// 把「谁是发言人」摊到每个窗口：
//   主窗：不是她说话时，speaking 降级成 listening（只动耳不动嘴）
//   同伴窗：同上，台词归谁谁才张嘴
function applySpeaker() {
  const who = currentSpeakerId();
  const hostId = GIRL_IDS.indexOf(settings.girlVer) >= 0 ? settings.girlVer : "xinglan";
  const hostMine = !who || who === hostId;
  if (win && !win.isDestroyed()) {
    try {
      win.webContents
        .executeJavaScript(
          `window.__dbSpeaker=${JSON.stringify(who)};window.__dbSpeakerMine=${hostMine};`,
          true
        )
        .catch(() => {});
    } catch (_) {}
  }
  for (const [id, c] of companions) {
    if (!c || c.isDestroyed()) continue;
    try {
      c.webContents.send("companion-speaker", !!who && who === id);
    } catch (_) {}
  }
}

// 点一下「她」：上场 / 回屋。各过各的，谁也不牵制谁。
function toggleTroupe(id) {
  if (GIRL_IDS.indexOf(id) < 0) return getTroupe();
  getTroupe(); // 确保已初始化
  const list = getTroupe().slice();
  const at = list.indexOf(id);
  if (at >= 0) list.splice(at, 1);
  else list.push(id);

  // 回屋的正好是主窗那位：主窗不能空着，得顺位给下一个人。
  // 但"顺位"不能让下一个人连人带泡跑到主窗的位置去——那看着就像她瞬移了。
  // 所以先量下接棒人此刻站在哪，等主窗换完形象，把主窗搬到她脚底下。
  const before = settings.girlVer;
  let handoff = null;
  if (at >= 0 && before === id && list.length) {
    const next = list[0];
    const cw = companions.get(next);
    if (cw && !cw.isDestroyed()) {
      const cb = cw.getBounds();
      handoff = { cx: cb.x + Math.round(cb.width / 2), footY: cb.y + cb.height };
    }
    logLine(`[troupe] ${id} 回屋，主窗顺位给 ${next}${handoff ? " 并搬到他/她的脚底下" : ""}`);
  }

  settings.troupe = list;
  if (list.length && list.indexOf(settings.girlVer) < 0) settings.girlVer = list[0];
  saveSettings();
  if (settings.girlVer !== before) {
    if (typeof applyAvatar === "function") applyAvatar("girl");
    if (win && !win.isDestroyed()) {
      win.webContents
        .executeJavaScript(
          `(window.__dbGirl && window.__dbGirl.setVersion(${JSON.stringify(settings.girlVer)}), true)`
        )
        .catch(() => {});
    }
    logLine(`[troupe] 主窗换成 ${settings.girlVer}`);
  }
  // 先搬主窗再 sync：sync 拿主窗位置当第一块占位，搬晚了新的同伴窗会先挤到旧位置
  if (handoff && settings.mode === "pet") moveHostOver(handoff.cx, handoff.footY);
  syncCompanions();
  if (typeof petToast === "function") {
    petToast(at >= 0 ? troupeShort(id) + " 回屋了" : troupeShort(id) + " 上场了");
  }
  logLine(`[troupe] ${list.join(",") || "(空)"}`);
  // 上场几个人就备几份大脑：上场立刻预留，回屋立刻放掉，不白占内存
  syncPersonaPool().catch(() => {});
  return list;
}

// 把主窗挪到「脚底落在 footY、横向中心落在 cx」的位置，尺寸按新那位重算。
// 只在桌宠模式用：完整面板是整屏铺开的，不参与站位。
function moveHostOver(cx, footY) {
  if (!win || win.isDestroyed()) return false;
  const { w, h, zoom } = petWindowSize(hostScale());
  const wa = screen.getDisplayMatching(win.getBounds()).workArea;
  let nx = Math.round(Number(cx) || 0) - Math.round(w / 2);
  let ny = Math.round(Number(footY) || 0) - h;
  nx = Math.max(wa.x + 4, Math.min(nx, wa.x + wa.width - w - 4));
  ny = Math.max(wa.y + 4, Math.min(ny, wa.y + wa.height - h - 4));
  settings.x = nx;
  settings.y = ny;
  saveSettings();
  try {
    win.setBounds({ x: nx, y: ny, width: w, height: h });
  } catch (_) {}
  applyPetZoom(zoom);
  applyBodyHeight(hostScale());
  logLine(`[stage] 主窗搬到 ${nx},${ny} ${w}x${h}（接棒的人原地不动）`);
  return true;
}

// 形象 ↔ 工作台：点谁的立绘，就切到谁的客户端。
// web = 在桌宠自带的工作台窗口里内嵌官方网页；app = 唤起本机已装的客户端。
// preferLocal = 先扫本机有没有装桌面版，装了就唤起，没有再退回内嵌网页。
//   豆包也给了 preferLocal：菜单里点「客户端 · 豆包」就是唤起本机那个豆包窗口（平时聊天/办事用它）。
//   但**对话 relay 始终用 forceWeb**——填字、发送、读回答只能在自己控制的页面里做，
//   本机客户端是独立进程，读不到它的回答。两条路各管各的，互不干扰。
const WORKSPACES = {
  doubao: {
    label: "豆包",
    kind: "web",
    preferLocal: true,
    url: "https://www.doubao.com/chat/",
    lnkNames: ["豆包", "doubao"],
  },
  gpt: {
    label: "ChatGPT",
    kind: "web",
    preferLocal: true,
    url: "https://chatgpt.com/",
    // codex / openai：现在 OpenAI 在 Windows 上是「ChatGPT 桌面版 + Codex」一起发的，
    // 开始菜单里可能叫 ChatGPT，也可能挂着 Codex 的名字，都算它。
    lnkNames: ["chatgpt", "openai", "codex"],
  },
  claude: {
    label: "Claude",
    kind: "web",
    preferLocal: true,
    url: "https://claude.ai/new",
    lnkNames: ["claude"],
  },
  dsh: { label: "DeepSeek Harness", kind: "app", preferLocal: true, exe: "", lnkNames: ["deepseek harness", "deepseek", "dsh", "aidsh"] },
};
const WORKSPACE_IDS = ["doubao", "gpt", "claude", "dsh"];

// 每个人格一整套自己的菜单，不只是换个颜色：
//   skin  —— 换皮：面板形状、头部版式、条目样式、底部图标栏全都不一样（见 PET_MENU_SCRIPT 的 [data-skin]）
//   order —— 分组顺序与取舍：通用是全集，其它四套只留自己用得上的那几组，切脸条目数都变
//   dock  —— 底部图标按钮也各配一套
//   group / items —— 专属首组
const PERSONA = {
  xinglan: {
    accent: "#a68cff",
    skin: "glass",
    title: "AI 桌宠 · 通用",
    subtitle: "五个客户端都能叫",
    group: "快捷",
    footer: "说「豆包豆包…」直接派活",
    // 2026-12-28 精简：pet（熟络/亲密度）与 work（工作台）整组搬进控制台，
    // 菜单只留快捷、路线、互动、音色、形象、界面、大小。见 GROUP_MAP 上的说明。
    order: ["persona", "relay", "interact", "sound", "avatar", "ui", "size"],
    dock: ["passthrough", "mode", "home", "reload", "console", "quit"],
    items: () => [
      {
        type: "grid",
        items: [
          { id: "ws:open:doubao", icon: "window", label: "豆包" },
          { id: "ws:open:gpt", icon: "window", label: "ChatGPT" },
          { id: "ws:open:claude", icon: "window", label: "Claude" },
          { id: "ws:open:dsh", icon: "window", label: "DeepSeek" },
        ],
      },
      { id: "ws:new", icon: "refresh", label: "开新对话" },
      { id: "ws:copy", icon: "log", label: "复制上一条回复" },
    ],
  },
  doubao: {
    accent: "#f0a2d8",
    skin: "bubble",
    title: "豆包",
    subtitle: "日常陪伴 · 说话就派活",
    group: "陪我聊",
    footer: "语音默认关着，点麦克风再开",
    order: ["persona", "relay", "interact", "ui", "avatar", "size"],
    dock: ["mode", "home", "reload", "console", "quit"],
    items: () => [
      { id: "ws:open:doubao", icon: "window", label: "打开豆包" },
      { id: "ws:new", icon: "refresh", label: "开一段新对话" },
      { id: "ws:copy", icon: "log", label: "把上一条回复抄下来" },
    ],
  },
  gpt: {
    accent: "#5fbf9a",
    skin: "paper",
    title: "ChatGPT 桌宠",
    subtitle: "写作 · 代码 · 翻译",
    group: "写与译",
    footer: "重活丢给客户端，桌宠只管递话",
    order: ["persona", "relay", "interact", "avatar", "size"],
    dock: ["mode", "project", "home", "console", "quit"],
    items: () => [
      { id: "ws:open:gpt", icon: "window", label: "打开 ChatGPT" },
      { id: "ws:new", icon: "refresh", label: "开新对话" },
      { id: "ws:copy", icon: "log", label: "复制上一条回复" },
      { type: "sep" },
      { id: "app:project", icon: "log", label: "打开项目根目录" },
    ],
  },
  claude: {
    accent: "#e08a5a",
    skin: "panel",
    title: "Claude 桌宠",
    subtitle: "长文分析 · 结构梳理",
    group: "长文",
    footer: "长文丢进去，她替你拆结构",
    order: ["persona", "relay", "interact", "ui", "avatar", "size"],
    dock: ["mode", "home", "reload", "console", "quit"],
    items: () => [
      { id: "ws:open:claude", icon: "window", label: "打开 Claude" },
      { id: "ws:new", icon: "refresh", label: "开新对话" },
      { id: "ws:copy", icon: "log", label: "复制上一条回复" },
      { type: "sep" },
      { id: "win:home", icon: "move", label: "回到右下角" },
    ],
  },
  dsh: {
    accent: "#7f9cff",
    skin: "mono",
    title: "DeepSeek Harness 桌宠",
    subtitle: "本地开发 · 唤起本机 App",
    group: "本地程序",
    footer: "没配过程序？点上面那行指定 exe",
    order: ["persona", "relay", "size", "ui"],
    dock: ["mode", "dshpick", "project", "console", "quit"],
    items: () => [
      { id: "ws:open:dsh", icon: "window", label: "唤起 DSH" },
      { id: "app:dshpick", icon: "window", label: "指定 DSH 程序" },
      { type: "sep" },
      { id: "app:project", icon: "log", label: "打开项目根目录" },
      { id: "win:home", icon: "move", label: "回到右下角" },
    ],
  },
};


let settings = { ...defaults };
let voiceLive = !!settings.startVoice; // 麦克风实际开没开（运行时状态，不写盘；启动时按控制台的 startVoice）
// 启动默认「语音关」时，把上次留下的 voiceOn=true 也按下去：否则菜单写着「语音开」、
// 麦克风却是关的，人会被自己的菜单骗，还会触发一次「帮你按一下」的自检。
if (!settings.startVoice && settings.voiceOn) {
  settings.voiceOn = false;
  try {
    saveSettings();
  } catch (_) {}
}

// ---------------------------------------------------------------- 干活模块
// 任务模型 / 本地工具 / 权限与工作锁都在 work.js 里，这里只把「它是谁、往哪扇窗说话」接进去。
// 依赖用函数包一层：真正的窗口要到后面才创建，现在只是登记，不会立刻执行。
const work = require("./work.js")({
  getSettings: () => settings,
  saveSettings: () => saveSettings(),
  log: (m) => logLine(m),
  DATA_DIR: DATA_DIR,
  sayToAgent: (id, text, ms) => sayToAgent(id, text, ms),
  pushTaskToAgent: (id, card) => sendTaskCard(id, card),
  hostAgentId: () => hostAgentId(),
  agentName: (id) => agentName(id),
  onStage: (id) => getTroupe().indexOf(id) >= 0,
  notify: (t) => petToast(t),
  confirm: (o) => askWorkConfirm(o),
  pick: (o) => askWorkPick(o),
  openAppWithClipboard: (id, text) => openAppWithClipboard(id, text),
  writeToProducts: (name, text) => writeToProducts(name, text),
  onTasksChanged: () => {
    pushConsoleState();
  },
  onTaskDone: (t) => {
    logLine(`[task] 收工 ${t.id} ${t.owner} ${shortText(t.note, 60)}`);
  },
});

// 模型接工具：给模型一份本地工具清单，它说要调哪个，这里拿去真跑。
// 见 brain.js —— 外壳侧的「小脑袋」，不动 Python 底座。
const brain = require("./brain.js")({
  work: work,
  log: (m) => logLine(m),
  getSettings: () => settings,
  hostAgentId: () => hostAgentId(),
});

// ---------------------------------------------------------------- 可调参数表
// 这些东西原来全是写死在代码里的字面量：耳朵阈值、转述多少字收、TTS 超时、轮询间隔……
// 想调一次就得改代码、重新覆盖、重启。现在统一收进这张表：
//   默认值在这儿，用户改过的存 settings.tuning，控制台「调参」页直接改，改完立刻生效。
// 读的地方一律走 tune(key)，不要缓存成模块级常量，否则改了要重启才看得见。
const TUNE_DEFS = {
  // ---- 耳朵（页面里量音量，改完立刻推给页面）
  earMinBase: { v: 0.008, min: 0.001, max: 0.2, step: 0.001, label: "耳朵噪底下限", unit: "", g: "ear", hint: "环境很吵就往上加，太灵敏（随口一响就打断）就加这个" },
  earGain: { v: 2.6, min: 1.2, max: 8, step: 0.1, label: "噪底倍数", unit: "×", g: "ear", hint: "阈值 = 底噪 × 这个倍数，越大越不容易误判" },
  earHold: { v: 3, min: 1, max: 12, step: 1, label: "连续几拍算说话", unit: "拍", g: "ear", hint: "一拍约 110ms。调大能过滤咳嗽、敲键盘" },
  earCool: { v: 1600, min: 300, max: 8000, step: 100, label: "打断冷却", unit: "ms", g: "ear", hint: "一次打断后多久内不再判，避免一句话打三次" },
  earDuckMul: { v: 2.2, min: 1, max: 8, step: 0.1, label: "她念时的抬高倍数", unit: "×", g: "ear", hint: "她在说话时阈值再乘这个数。老是「自己打断自己」就把这个调大" },
  earWarm: { v: 900, min: 0, max: 3000, step: 100, label: "开口后静默期", unit: "ms", g: "ear", hint: "她刚开口这段时间不判，等回声消除收敛" },

  // ---- 说话与转述
  sayMeMs: { v: 8000, min: 1500, max: 30000, step: 500, label: "我说的那句停留", unit: "ms", g: "talk", hint: "语音提问时，你的话先显示多久再被回答换掉" },
  reSoft: { v: 70, min: 20, max: 300, step: 5, label: "转述·短话上限", unit: "字", g: "talk", hint: "不超过这么多字就原样念，超了才收成摘要" },
  reHard: { v: 80, min: 30, max: 400, step: 5, label: "转述·收口字数", unit: "字", g: "talk", hint: "摘要最多念到这么多字" },
  interruptGap: { v: 400, min: 0, max: 3000, step: 50, label: "打断去重间隔", unit: "ms", g: "talk", hint: "同一次开口里，重复的打断请求在这么短时间内只算一次" },

  // ---- 抓回复
  relayTick: { v: 1200, min: 400, max: 4000, step: 100, label: "抓回复轮询间隔", unit: "ms", g: "relay", hint: "越小抓得越快，但页面压力大" },
  relayMax: { v: 160, min: 20, max: 600, step: 10, label: "轮询最多次数", unit: "次", g: "relay", hint: "最多次数 × 间隔 = 最多等多久" },

  // ---- 语音合成
  ttsSapiMs: { v: 12000, min: 2000, max: 60000, step: 1000, label: "本机语音超时", unit: "ms", g: "tts", hint: "本机 SAPI 合成超时就改走在线语音" },
  ttsEdgeMs: { v: 40000, min: 5000, max: 120000, step: 5000, label: "在线语音超时", unit: "ms", g: "tts", hint: "联网慢可以调大，但太大等于干等" },

  // ---- 状态机时序（头上那个状态条什么时候变、挂多久）
  heardHold: { v: 2600, min: 500, max: 10000, step: 100, label: "听到后亮多久", unit: "ms", g: "state", hint: "麦收到声音后，状态条显示「听到了，正在转写」的时长。太短会一闪就没了" },
  linkHold: { v: 8000, min: 1000, max: 30000, step: 500, label: "连接中最久挂多久", unit: "ms", g: "state", hint: "刚开麦、VAD 还没起来时先显示「连接中」。超过这个时间就不再装样子，免得一直挂着" },
  waitHold: { v: 90000, min: 10000, max: 300000, step: 5000, label: "思考中最久挂多久", unit: "ms", g: "state", hint: "发出去了、一直没回音，超过这么久就不再显示「思考中」，交给下面那条判定" },
  waitSoft: { v: 45, min: 10, max: 180, step: 5, label: "慢提示·第几秒", unit: "秒", g: "state", hint: "还没出字时，先冒一句「还在算…」，免得你以为卡死了。0 附近会太吵，最小 10" },
  waitHard: { v: 150, min: 30, max: 600, step: 10, label: "判定没回·第几秒", unit: "秒", g: "state", hint: "超过这么久还没一个字，就判定模型没回并提示检查。后端自己的超时通常更早出手" },

  // ---- 大脑守卫（这组真生效在后端 Python，改完会热推过去，不用重启）
  llmTimeout: { v: 90, min: 20, max: 600, step: 10, label: "单次请求超时", unit: "秒", g: "brain", hint: "整次调用最多等多久。云端 API 可以调小，本地慢模型要留足" },
  llmFirst: { v: 120, min: 10, max: 600, step: 10, label: "等第一个字的上限", unit: "秒", g: "brain", hint: "本地 7B 实测首 token 约 7.5 秒，太小会一直判失败" },
  llmIdle: { v: 120, min: 5, max: 600, step: 5, label: "生成中途最长空档", unit: "秒", g: "brain", hint: "流式生成时，两段字之间最多允许空多久，超了算断流" },
  llmRetries: { v: 1, min: 0, max: 5, step: 1, label: "没开口前重试次数", unit: "次", g: "brain", hint: "已经吐过字就不重试（重来会重复说一遍）。0 = 不重试" },
  llmBreakN: { v: 3, min: 1, max: 20, step: 1, label: "连续失败几次熔断", unit: "次", g: "brain", hint: "连着失败这么多次就先停一会儿，免得每次说话都白等" },
  llmBreakSec: { v: 60, min: 5, max: 600, step: 5, label: "熔断冷却时长", unit: "秒", g: "brain", hint: "熔断后多少秒自动恢复重试" },
};

// 调参页的组标题与顺序（表里没写 g 的归入「其他」）
const TUNE_GROUPS = [
  ["ear", "耳朵 · 打断灵敏度"],
  ["talk", "说话与转述"],
  ["relay", "抓回复"],
  ["tts", "语音合成"],
  ["state", "状态机时序"],
  ["brain", "大脑守卫（模型）"],
  ["other", "其他"],
];

// 大脑守卫：控制台里的键 ↔ 后端 LLM 实例上的属性名
// 这六个原来只能改 conf.yaml 再重启后端（一次两分钟），现在改完立刻推过去
const LLM_TUNE_MAP = {
  llmTimeout: "timeout",
  llmFirst: "first_packet_timeout",
  llmIdle: "idle_timeout",
  llmRetries: "max_retries",
  llmBreakN: "breaker_threshold",
  llmBreakSec: "breaker_cooldown",
};

function tune(key) {
  const d = TUNE_DEFS[key];
  const base = d ? d.v : 0;
  const raw = (settings.tuning || {})[key];
  const n = Number(raw);
  if (!Number.isFinite(n)) return base;
  if (d && (n < d.min || n > d.max)) return base;
  return n;
}

// 把「页面里跑的那几个参数」推过去。耳朵是在页面里量的音量，
// 阈值这类东西只能让页面自己知道，主进程改完必须同步一份给它。
function applyTuneLive() {
  const cfg = {
    base: tune("earMinBase"),
    gain: tune("earGain"),
    hold: tune("earHold"),
    cool: tune("earCool"),
    duck: tune("earDuckMul"),
    warm: tune("earWarm"),
  };
  if (win && !win.isDestroyed()) {
    // 状态机那几个时长也在页面里判（statusTick 是注入进去跑的），一起推
    const stateCfg = {
      heard: tune("heardHold"),
      link: tune("linkHold"),
      wait: tune("waitHold"),
    };
    win.webContents
      .executeJavaScript(
        `window.__dbEarCfg = ${JSON.stringify(cfg)}, window.__dbMeMs = ${tune("sayMeMs")}, ` +
          `window.__dbHeardHold = ${stateCfg.heard}, window.__dbLinkHold = ${stateCfg.link}, ` +
          `window.__dbWaitHold = ${stateCfg.wait}, true`,
        true
      )
      .catch(() => {});
  }
  logLine(`[tune] 耳朵 cfg=${JSON.stringify(cfg)} 我说话 ${tune("sayMeMs")}ms 状态机 听到${tune("heardHold")}/连接${tune("linkHold")}/思考${tune("waitHold")}ms`);
}

// 大脑守卫热同步：把控制台里的六个数推给后端 LLM 实例（不用重启后端）
function llmGuardPayload() {
  const p = {};
  for (const k of Object.keys(LLM_TUNE_MAP)) p[LLM_TUNE_MAP[k]] = tune(k);
  return p;
}

async function pushLlmGuard(quiet) {
  const payload = llmGuardPayload();
  try {
    const r = await httpJson("POST", "/pet/llm-guard", payload);
    if (!r || r.ok === false) {
      const why = (r && (r.error || r.detail)) || "后端拒绝";
      logLine(`[tune] 大脑守卫没推成功：${why}`);
      return { ok: false, error: why };
    }
    const a = (r && r.applied) || payload;
    logLine(`[tune] 大脑守卫已同步 ${JSON.stringify(a)}（${(r && r.provider) || "?"} ${(r && r.model) || ""}）`);
    return { ok: true, applied: a };
  } catch (e) {
    const why = String((e && e.message) || e);
    if (!quiet) logLine(`[tune] 大脑守卫同步失败（后端可能还没起来）：${why}`);
    return { ok: false, error: why };
  }
}

try {
  Object.assign(settings, JSON.parse(fs.readFileSync(SETTINGS_FILE, "utf8")));
} catch (e) {
  // 读不动就别装没事：整个配置会退回默认值（形象来源、模型表全丢），必须留证据
  if (e && e.code !== "ENOENT") {
    try {
      fs.appendFileSync(
        path.join(LOG_DIR, "shell.log"),
        `[${new Date().toISOString()}] [settings] 读取失败，退回默认值：${e && e.message}\n`,
        "utf8"
      );
    } catch (_) {}
  }
}

// 2D 建模那一档已经下线，只留「立绘」和「3D」两条形象管线。
// 老配置里如果还写着 live2d，直接当立绘处理，免得起不来的情况。
if (settings.figureSource === "live2d") {
  settings.figureSource = "sprite";
  try {
    fs.appendFileSync(
      path.join(LOG_DIR, "shell.log"),
      `[${new Date().toISOString()}] [settings] figureSource=live2d 已下线，回退成立绘\n`,
      "utf8"
    );
  } catch (_) {}
}

// ---------------------------------------------------------------- 自定义形象
// 控制台「新加一位」的人存进 settings.customGirls。启动时先把他补进 GIRL_IDS / GIRL_LABELS，
// 后面所有按 GIRL_IDS 铺开的东西（控制台的模型页、音色页、记忆页，桌宠的上下场、点名、
// 每个角色一套大脑/嗓子）就会自动多出这一位，不需要再各处加一遍。
// 立绘目录：dir 指向 /pet-assets/<dir>/base.png，默认借星澜那套帧（她自己有图再换）。
const GIRL_DIR = {};
// 立绘帧根目录：后端把它挂在 /pet-assets 下，控制台和桌宠都从这儿取图
const FRAMES_DIR = path.join(ROOT, "assets", "doubao-girl", "frames");
function registerCustomGirls() {
  const list = Array.isArray(settings.customGirls) ? settings.customGirls : [];
  list.forEach((g) => {
    if (!g || !g.id) return;
    const id = String(g.id);
    if (GIRL_IDS.indexOf(id) < 0) GIRL_IDS.push(id);
    const label = String(g.label || g.name || id);
    GIRL_LABELS[id] = label;
    GIRL_DIR[id] = String(g.dir || "xinglan") + "/";
    // 喊名字也要认他：用名字本身当关键词（「小夏，出来一下」）
    const call = String(g.name || label.split("·")[0]).trim();
    if (call) {
      GIRL_CALL[id] = call;
      GIRL_NAMES[id] = [call];
    }
  });
  rebuildNameEntries();
  // 记忆/亲密度也认这几位：不然新人的私事会被当成"共享"记到大家头上
  try {
    memory.useGirls(GIRL_IDS);
  } catch (_) {}
}
registerCustomGirls();
// 建模表迁移放在这儿：settings 已读、自定义形象也补进 GIRL_IDS 了，
// 只补一次，用户手配过的不覆盖。注意不能更早调——那时 settings 还在 TDZ 里。
migrateL2DModels();

// 给注入页面那份脚本用的形象清单（含目录），顺序与 GIRL_IDS 一致
function girlsForScript() {
  return GIRL_IDS.map((id) => ({
    id: id,
    dir: GIRL_DIR[id] || id + "/",
    label: GIRL_LABELS[id] || id,
  }));
}

function saveSettings() {
  try {
    fs.writeFileSync(SETTINGS_FILE, JSON.stringify(settings, null, 2), "utf8");
  } catch (e) {
    console.error("保存配置失败", e);
  }
}

// 老配置里没有建模表（或表是空的）时，自动认一下目录里已有的建模：
// 约定「目录名 = 形象 id」——live2d-models\xinglan\lite.json 就是星澜的建模。
// 这样新加的形象只要按这个命名丢文件夹，开一次控制台就自动出现在她的建模下拉里。
function migrateL2DModels() {
  const map = settings.l2dModels;
  if (map && typeof map === "object" && Object.keys(map).length) return;
  const next = {};
  GIRL_IDS.forEach((id) => {
    if (l2dReady(id)) next[id] = id;
  });
  if (!Object.keys(next).length) return;
  settings.l2dModels = next;
  saveSettings();
}

let win = null;
let tray = null;
let backend = null;
let backendLog = null;
let serverReady = false;
const APP_STARTED_AT = Date.now(); // 控制台「已运行」用它算

// ---------------------------------------------------------------- 日志
function logLine(text) {
  try {
    fs.appendFileSync(
      path.join(LOG_DIR, "shell.log"),
      `[${new Date().toISOString()}] ${text}\n`,
      "utf8"
    );
  } catch (_) {}
}

function pipeTo(fileName, chunk) {
  if (!backendLog || backendLog.path !== path.join(LOG_DIR, fileName)) {
    try {
      backendLog = fs.createWriteStream(path.join(LOG_DIR, fileName), {
        flags: "a",
      });
    } catch (_) {}
  }
  backendLog.write(chunk);
}

// ---------------------------------------------------------------- 后端
function pingOnce() {
  return new Promise((resolve) => {
    const req = http.get(
      { host: "127.0.0.1", port: PORT, path: "/", timeout: 1500 },
      (res) => {
        res.resume();
        resolve(true);
      }
    );
    req.on("error", () => resolve(false));
    req.on("timeout", () => {
      req.destroy();
      resolve(false);
    });
  });
}

async function waitForServer(maxMs = 300000) {
  const t0 = Date.now();
  while (Date.now() - t0 < maxMs) {
    if (await pingOnce()) return true;
    await new Promise((r) => setTimeout(r, 800));
  }
  return false;
}

async function ensureBackend() {
  if (await pingOnce()) {
    serverReady = true;
    logLine("检测到已有后端在运行，复用");
    return true;
  }
  if (!fs.existsSync(PY)) {
    logLine(`找不到 Python 解释器：${PY}`);
    return false;
  }

  logLine(`启动后端：${PY} run_server.py`);
  backend = spawn(PY, ["run_server.py"], {
    cwd: REPO,
    windowsHide: true,
    env: {
      ...process.env,
      PYTHONIOENCODING: "utf-8",
      PYTHONUNBUFFERED: "1",
      HF_HOME: path.join(ROOT, ".cache", "hf"),
      MODELSCOPE_CACHE: path.join(ROOT, ".cache", "ms"),
      // 麦克风：后端连上时会推一条 start-mic，放不放行由前端按 window.__dbMicWanted 判
      // （见 PET_WS_HOOK_SCRIPT 的 blockStartMic）。以前这里设 "0" 让后端干脆别发，
      // 结果「通话」只是把开关点亮，前端麦克风从来没真开过 —— 说话自然一点反应都没有。
      // 现在交给前端那一层判断：voiceOn=true 就放行，=false 才拦。
      DB_PET_AUTO_MIC: "1",
    },
  });
  backend.stdout.on("data", (d) => pipeTo("backend.log", d));
  backend.stderr.on("data", (d) => pipeTo("backend.log", d));
  backend.on("exit", (code) => {
    logLine(`后端退出，code=${code}`);
    backend = null;
  });

  serverReady = await waitForServer();
  logLine(`后端就绪：${serverReady}`);
  // 后端活过来就把主窗那位装上去（带她自己的历史），其余在场的只预备不抢位
  if (serverReady) {
    applyPersonaBrain(settings.girlVer)
      .catch(() => {})
      .then(() => syncPersonaPool().catch(() => {}));
  }
  return serverReady;
}

function killBackend() {
  if (!backend) return;
  try {
    execFile("taskkill", ["/pid", String(backend.pid), "/T", "/F"]);
  } catch (_) {
    backend.kill();
  }
  backend = null;
}

// ---------------------------------------------------------------- 窗口
// 把窗口拉回「至少还看得见人」的范围。
// 不要求整窗在屏幕内（允许甩到边上、多屏之间跨），但窗口里那块人物主体得留在屏里。
// 之前主窗口拖动完全没有边界约束，拖出屏幕就再也抓不回来了，重启还会记住那个坐标。
function clampToNearestDisplay(b, ratioW, ratioH) {
  const areas = screen.getAllDisplays().map((d) => d.workArea);
  if (!areas.length) return b;
  // 用窗口中心点找最近的那块屏（多屏时不会跳到另一块屏的角落）
  const cx = b.x + b.width / 2;
  const cy = b.y + b.height / 2;
  let best = areas[0];
  let bestD = Infinity;
  for (const a of areas) {
    const nx = Math.min(Math.max(cx, a.x), a.x + a.width);
    const ny = Math.min(Math.max(cy, a.y), a.y + a.height);
    const d = (nx - cx) * (nx - cx) + (ny - cy) * (ny - cy);
    if (d < bestD) {
      bestD = d;
      best = a;
    }
  }
  const a = best;
  // 至少有这么大一块留在可见工作区内
  const minW = Math.max(48, Math.round(b.width * (ratioW === undefined ? 0.6 : ratioW)));
  const minH = Math.max(64, Math.round(b.height * (ratioH === undefined ? 0.7 : ratioH)));
  const minX = a.x - b.width + minW;
  const maxX = a.x + a.width - minW;
  const minY = a.y - b.height + minH;
  const maxY = a.y + a.height - minH;
  let x = b.x;
  let y = b.y;
  if (maxX >= minX) x = Math.min(Math.max(x, minX), maxX);
  else x = a.x + Math.round((a.width - b.width) / 2);
  if (maxY >= minY) y = Math.min(Math.max(y, minY), maxY);
  else y = a.y + Math.round((a.height - b.height) / 2);
  return { x: Math.round(x), y: Math.round(y), width: b.width, height: b.height };
}

function initialBounds() {
  const petMode = settings.mode === "pet";
  // 完整面板从第一帧就得是整个工作区。
  // 底座前端是固定宽度布局，先按小窗口建窗再 setBounds 撑大，它内部不 reflow，
  // 画面就会被"放大裁掉一块"——这才是用户看到的"完整版打开后很奇怪"。
  if (!petMode) {
    const area = screen.getPrimaryDisplay().workArea;
    return { x: area.x, y: area.y, width: area.width, height: area.height };
  }
  const size = petWindowSize(hostScale());
  const width = size.w;
  const height = size.h;
  const prevH = settings.height || height;
  // 桌宠模式以「底边贴地、左边界不动」为锚，改尺寸时人物脚不跑
  const x = settings.x;
  const y = settings.y === null || settings.y === undefined ? null : settings.y + prevH - height;
  // 只要还有一部分落在某块屏幕里，就沿用上次的位置（支持全屏任意拖动、多屏）。
  // 落在屏幕外的那种脏坐标不沿用，钳回最近的屏幕里——直接回默认位置太突兀，
  // 用户会觉得"我刚摆好的位置没了"。
  if (Number.isFinite(x) && Number.isFinite(y)) {
    const fixed = clampToNearestDisplay({ x, y, width, height }, 0.94, 1.0);
    if (fixed.x !== x || fixed.y !== y) {
      logLine(`[win] 上次位置 (${x},${y}) 在屏幕外，钳回 (${fixed.x},${fixed.y})`);
    }
    return { x: fixed.x, y: fixed.y, width, height };
  }

  const area = screen.getPrimaryDisplay().workArea;
  return {
    x: area.x + area.width - width - 24,
    y: area.y + area.height - height - 40,
    width,
    height,
  };
}

function createWindow() {
  const b = initialBounds();
  win = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: true,
    minimizable: true,
    maximizable: false,
    // 桌宠是常驻后台的小东西：只在托盘里待着，不上任务栏。
    // （之前为了"能在任务栏找到它"改成 false，但用户实际体验是——
    //   任务栏点它也没用，反而占一格，明确要求撤掉。）
    skipTaskbar: true,
    title: "AI桌宠",
    icon: path.join(__dirname, "assets", "doubao-pet.ico"),
    alwaysOnTop: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: "no-user-gesture-required",
    },
  });

  win.setAlwaysOnTop(true, "screen-saver");
  win.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });

  session.defaultSession.setPermissionRequestHandler((_wc, _p, cb) => cb(true));
  session.defaultSession.setPermissionCheckHandler(() => true);

  // 载入的客户端页面 <title> 是 Open-LLM-Vtuber，会把窗口标题冲掉，
  // 任务栏那一格就变成 "Open-LLM-Vtuber" 了。锁死成 AI桌宠。
  win.on("page-title-updated", (e) => {
    e.preventDefault();
    win.setTitle("AI桌宠");
  });
  win.setTitle("AI桌宠");

  win.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });

  // 诊断：把渲染进程的关键日志与报错写进 shell.log
  // 底座前端在没有 Live2D 模型时，每帧都抛 getHitAreasCount / Canvas is null，
  // 一秒几十行，会把 [mic] [ear] 听清你说 这些真正有用的行全冲掉（2026-12-25 就被它坑了一整轮）。
  // 同一条同源噪音 60 秒内只留第一条。
  const consoleNoiseAt = Object.create(null);
  win.webContents.on("console-message", (...args) => {
    const d = args[1] && typeof args[1] === "object" ? args[1] : null;
    const level = d ? d.level : args[1];
    const msg = d ? d.message : args[2];
    if (typeof msg !== "string") return;

    if (/getHitAreasCount|Canvas is null|skipping resize/.test(msg)) {
      const k = msg.slice(0, 60);
      const now = Date.now();
      if (now - (consoleNoiseAt[k] || 0) < 60000) return;
      consoleNoiseAt[k] = now;
    }

    // 麦克风状态：页面那侧自己拉起/停下 VAD，只记账，不改用户意图
    // （老写法 setVoiceFlag(true) 会把 voiceLive 掰开，见 onPageMic 上的注释）
    if (/Starting microphone|Initializing VAD/.test(msg)) onPageMic(true);
    if (/Stopping microphone|Stopping VAD/.test(msg)) onPageMic(false);

    // 过滤刷屏日志，只留错误和关键节点。
    // 「听清你说=…」是 ASR 到底通没通的唯一直接证据（层级是 warn，会被普通过滤吞掉），必须留。
    const keep =
      Number(level) >= 2 ||
      /^\[menu|\[chat\]|\[seq\]|microphone|VAD|Live2D|Error|error|Failed|失败|听清你说|电平|耳朵已开|耳朵打不开/.test(msg);
    if (!keep) return;
    if (msg.startsWith("Received message from server")) return;
    logLine(`console[${level}] ${msg.slice(0, 1600)}`);
  });
  win.webContents.on("did-fail-load", (_e, code, desc, url) =>
    logLine(`did-fail-load ${code} ${desc} ${url}`)
  );
  win.webContents.on("preload-error", (_e, p, err) =>
    logLine(`preload-error ${p} ${err && err.message}`)
  );
  win.webContents.on("render-process-gone", (_e, details) =>
    logLine(`render-process-gone ${JSON.stringify(details)}`)
  );
  win.webContents.on("did-finish-load", () => logLine("did-finish-load"));
  // WebSocket 劫持要在前端连 ws 之前挂上，dom-ready 是最早的稳定时机。
  // 设「用户要不要麦」必须排在 hook 前面：后端一连上就推 start-mic，
  // 那一刻 __dbMicWanted 还没设，就会被当成「用户没要求」吃掉，麦永远开不了。
  win.webContents.on("dom-ready", () => {
    const want = voiceLive ? "true" : "false";
    // 启动默认关麦：光拦住后端的 start-mic 还不够，底座页面自己会从 localStorage
    // 读回上一次的 micOn=true 然后自己开麦。所以关麦时把这条记忆一并按成 false。
    win.webContents
      .executeJavaScript(
        `window.__dbVoiceOn = ${want}; window.__dbMicWanted = ${want}; window.__dbMicReal = ${want};` +
          (voiceLive ? "" : `try{localStorage.setItem('micOn','false')}catch(e){}`) +
          `true`,
        true
      )
      .catch(() => {})
      .then(() =>
        win.webContents
          .executeJavaScript(PET_WS_HOOK_SCRIPT, true)
          .catch((e) => logLine(`注入对话捕获失败：${e}`))
      );
  });

  win.loadURL(APP_URL);

  win.webContents.on("did-finish-load", () => {
    injectView();
    win.showInactive();
    // 页面刷过一遍，window.__dbSpeakerMine 就没了，得重新告诉它这轮台词归谁
    setTimeout(() => applySpeaker(), 600);
    // 页面就绪后把「人物身高」补上：只有人物按档位变，窗口给 UI 留了下限
    if (settings.mode === "pet") {
      applyPetZoom(petWindowSize(hostScale()).zoom);
      applyBodyHeight(hostScale());
    }
    // 舞台是独立小窗：开机时记着是开的就重新摆出来
    if (settings.mode === "pet") setTimeout(() => syncCompanions(), 3000);
    // 自测：人物到底画出来没有（#db-girl 的 rect / 图 naturalWidth / CSS 变量）
    if (process.argv.includes("--dom-check") && !global.__domCheckDone) {
      global.__domCheckDone = true;
      setTimeout(async () => {
        try {
          const info = await win.webContents.executeJavaScript(
            `(function(){
              var g=document.getElementById('db-girl');
              var im=document.getElementById('db-girl-img');
              var r=g?g.getBoundingClientRect():null;
              var cs=g?getComputedStyle(g):null;
              var ir=im?im.getBoundingClientRect():null;
              var root=getComputedStyle(document.documentElement);
              return JSON.stringify({
                bodyClass:document.body.className,
                hasGirl:!!g,
                girlRect:r?[Math.round(r.left),Math.round(r.top),Math.round(r.width),Math.round(r.height)]:null,
                display:cs?cs.display:null, opacity:cs?cs.opacity:null,
                visibility:cs?cs.visibility:null, zIndex:cs?cs.zIndex:null,
                hasImg:!!im, imgComplete:im?im.complete:null,
                natural:im?[im.naturalWidth,im.naturalHeight]:null,
                src:im?im.src:null,
                imgRect:ir?[Math.round(ir.left),Math.round(ir.top),Math.round(ir.width),Math.round(ir.height)]:null,
                bodyH:root.getPropertyValue('--db-body-h').trim(),
                zoom:root.getPropertyValue('--db-pet-zoom').trim(),
                view:[window.innerWidth,window.innerHeight]
              });
            })()`,
            true
          );
          logLine(`[dom] ${info}`);
        } catch (e) {
          logLine(`[dom] fail ${e && e.message}`);
        }
        setTimeout(() => app.exit(0), 600);
      }, 10000);
    }
    // 自测：验证「自己挑谁上场」这条链（控制台/菜单共用的 toggleTroupe）
    if (process.argv.includes("--troupe-selftest")) {
      const shot = async (name) => {
        try {
          const srcs = await desktopCapturer.getSources({
            types: ["screen"],
            thumbnailSize: { width: 2240, height: 1400 },
          });
          if (srcs.length) {
            fs.writeFileSync(path.join(LOG_DIR, name), srcs[0].thumbnail.toPNG());
            logLine(`[ts] shot ${name}`);
          }
        } catch (e) {
          logLine(`[ts] shot fail ${e && e.message}`);
        }
      };
      setTimeout(() => logLine(`[ts] add doubao -> ${toggleTroupe("doubao").join(",")}`), 12000);
      setTimeout(() => shot("troupe-2.png"), 18000);
      setTimeout(() => logLine(`[ts] add claude -> ${toggleTroupe("claude").join(",")}`), 22000);
      setTimeout(() => shot("troupe-3.png"), 26000);
      setTimeout(async () => {
        for (const [id, w] of companions) {
          try {
            const img = await w.webContents.capturePage();
            const sz = img.getSize();
            fs.writeFileSync(path.join(LOG_DIR, `comp-${id}.png`), img.toPNG());
            logLine(`[ts] cap ${id} ${sz.width}x${sz.height}`);
          } catch (e) {
            logLine(`[ts] cap ${id} fail ${e && e.message}`);
          }
        }
        try {
          const img = await win.webContents.capturePage();
          const sz = img.getSize();
          fs.writeFileSync(path.join(LOG_DIR, "comp-shell.png"), img.toPNG());
          logLine(`[ts] cap shell ${sz.width}x${sz.height}`);
        } catch (e) {
          logLine(`[ts] cap shell fail ${e && e.message}`);
        }
        // 体型探针：主窗与每个同伴的图实际渲染高度必须一致
        try {
          const probe = `(function(){
            var i=document.querySelector('#db-girl img')||document.querySelector('img');
            var r=i?i.getBoundingClientRect():null;
            return JSON.stringify({
              bodyH:getComputedStyle(document.documentElement).getPropertyValue('--db-body-h'),
              zoom:getComputedStyle(document.documentElement).getPropertyValue('--db-pet-zoom'),
              imgH:r?Math.round(r.height):0,
              imgW:r?Math.round(r.width):0,
              nat:i?i.naturalWidth+'x'+i.naturalHeight:''
            });
          })()`;
          logLine("[body] shell " + (await win.webContents.executeJavaScript(probe, true)));
          for (const [id, w] of companions) {
            try {
              logLine(`[body] ${id} ` + (await w.webContents.executeJavaScript(probe, true)));
            } catch (e) {
              logLine(`[body] ${id} fail ${e && e.message}`);
            }
          }
        } catch (e) {
          logLine(`[body] shell fail ${e && e.message}`);
        }
      }, 28000);
      // 她自己的菜单能不能摊开（--troupe-hold 时跳过，别让菜单挡住人）
      if (process.argv.indexOf("--troupe-hold") < 0)
      setTimeout(async () => {
        const c = companions.get("claude");
        if (!c || c.isDestroyed()) return;
        try {
          const txt = await c.webContents.executeJavaScript(
            "(function(){ if(window.__compRefresh) window.__compRefresh(); if(window.__compShow) window.__compShow(true); var m=document.getElementById('menu'); return m ? m.innerText.replace(/\\n+/g,' | ').slice(0,120) : 'no-menu'; })()",
            true
          );
          logLine(`[ts] compmenu ${txt}`);
          await new Promise((r) => setTimeout(r, 400));
          const img = await c.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "compmenu-claude.png"), img.toPNG());
          logLine(`[ts] compmenu shot`);
        } catch (e) {
          logLine(`[ts] compmenu fail ${e && e.message}`);
        }
      }, 30000);
      // --troupe-hold：加完人就不撤，方便拍「多人同屏」的交付图
      if (process.argv.indexOf("--troupe-hold") < 0) {
        setTimeout(() => {
          toggleTroupe("claude");
          toggleTroupe("doubao");
          logLine(`[ts] back -> ${getTroupe().join(",")} companions=${Array.from(companions.keys()).join(",")}`);
        }, 34000);
        setTimeout(() => shot("troupe-1.png"), 38000);
      }
    }
    // 自检：把「本机客户端探测」的结论原样打出来，扫到就顺手存进 settings.apps
    if (process.argv.includes("--ws-probe")) {
      setTimeout(() => {
        try {
          for (const id of WORKSPACE_IDS) {
            const f = findDesktopApp(id);
            logLine(`[wsp] ${id} desktop=${f ? f.kind + " " + f.path : "none"}`);
          }
          logLine(`[wsp] codexCli=${findCodexCli() || "none"}`);
          logLine(`[wsp] apps=${JSON.stringify(settings.apps || {})}`);
        } catch (e) {
          logLine("[wsp] fail " + (e && e.message));
        }
        setTimeout(() => app.quit(), 500);
      }, 7000);
    }

    // 自检：形象名册（加一位 → personas/点名/亲密度都多出一个 → 再删掉复原）
    // 不落图，只走内存与 settings，删完就跟没加过一样（personaCfg 会留一个空壳，无害）
    if (process.argv.includes("--girl-selftest")) {
      setTimeout(async () => {
        try {
          const n0 = GIRL_IDS.length;
          const r = await girlAdd({ name: "自检小夏" });
          const n1 = GIRL_IDS.length;
          const st = buildConsoleState();
          const p = (st.personas || []).find((x) => x.id === r.id) || {};
          // 能不能被喊到
          const said = detectAddressee("自检小夏，过来一下");
          logLine(
            `[girl-selftest] 加 ${r.id} → 名册 ${n0}→${n1} personas=${(st.personas || []).length} ` +
              `name=${p.name || "?"} dir=${p.dir || "?"} custom=${!!p.custom} 点名=${said ? said.act : "没认出来"}`
          );
          await girlDel({ id: r.id });
          const st2 = buildConsoleState();
          logLine(
            `[girl-selftest] 删 ${r.id} → 名册 ${GIRL_IDS.length} personas=${(st2.personas || []).length} ` +
              `还在=${(st2.personas || []).some((x) => x.id === r.id)} 喊人表=${NAME_ENTRIES.length} 行`
          );
        } catch (e) {
          logLine(`[girl-selftest] fail ${e && e.message}`);
        }
      }, 60000);
    }

    // 自检：点名之后这笔账算谁的、她的大脑是不是真换上又放掉
    // 以前「豆包豆包」之后她答的话和亲密度全记在星澜头上，这条就是钉死它别回退。
    if (process.argv.includes("--who-selftest")) {
      setTimeout(async () => {
        try {
          const before = currentSpeakerId();
          setSpeaker("doubao");
          await new Promise((r) => setTimeout(r, 700));
          const who = affinityWho();
          const r = await applyPersonaBrain("doubao");
          logLine(
            `[who-selftest] 点名豆包 → affinityWho=${who} speaker=${currentSpeakerId()} ` +
              `persona=${r && r.ok ? r.provider + "/" + r.model : "没换上"} pool=${Object.keys(personaPool).join(",") || "(空)"}`
          );
          await new Promise((r2) => setTimeout(r2, 500));
          setSpeaker(before || "");
          await releasePersonaBrain("doubao");
          logLine(
            `[who-selftest] 复原 speaker=${currentSpeakerId() || "(默认)"} affinityWho=${affinityWho()} pool=${Object.keys(personaPool).join(",") || "(空)"}`
          );
        } catch (e) {
          logLine(`[who-selftest] fail ${e && e.message}`);
        }
      }, 100000);
    }

    // 自检：喊名字这条链（点名改发言人 / 语音唤上场 / 语音回屋 / 说软件名不算喊人）
    // 只动阵容，不碰模型（不发后端、不开客户端），跑完把阵容恢复原样
    if (process.argv.includes("--name-selftest")) {
      setTimeout(() => {
        const before = getTroupe().slice();
        const cases = ["gpt出来一下", "今天天气怎么样", "claude 你怎么看", "gpt 回屋吧", "豆包桌宠真好看"];
        for (const c of cases) {
          let consumed = false;
          try {
            consumed = handleAddressee(c);
          } catch (e) {
            logLine(`[ns] fail ${c} ${e && e.message}`);
          }
          logLine(
            `[ns] "${c}" consumed=${consumed} troupe=${getTroupe().join(",") || "(空)"} speaker=${currentSpeakerId() || "(默认)"}`
          );
        }
        settings.troupe = before;
        saveSettings();
        syncCompanions();
        logLine(`[ns] restored ${before.join(",") || "(空)"}`);
        setTimeout(() => app.quit(), 900);
      }, 9000);
    }

    // 自检：每个同伴窗的立绘层是否真的在动（读 computedStyle，不截图、不写盘、不动阵容）
    if (process.argv.includes("--comp-domcheck")) {
      setTimeout(async () => {
        const shellProbe = `(function(){
          var g=document.getElementById('db-girl');
          var i=document.getElementById('db-girl-img');
          var t=document.querySelector('#db-torso img');
          return JSON.stringify({
            display: g ? getComputedStyle(g).display : 'none',
            src: i ? String(i.getAttribute('src')||'') : '',
            nat: i ? (i.naturalWidth+'x'+i.naturalHeight) : '',
            animBody: i ? getComputedStyle(i).animationName : '',
            animTorso: t ? getComputedStyle(t).animationName : '',
            cls: (g ? g.className : '')
          });
        })()`;
        const compProbe = `(function(){
          var b=document.getElementById('body'), t=document.querySelector('#torso img');
          var r=b?b.getBoundingClientRect():null;
          return JSON.stringify({
            body: !!b,
            src: b ? String(b.getAttribute('src')||'') : '',
            nat: b ? (b.naturalWidth+'x'+b.naturalHeight) : '',
            rect: r ? (Math.round(r.width)+'x'+Math.round(r.height)) : '',
            animBody: b ? getComputedStyle(b).animationName : '',
            animTorso: t ? getComputedStyle(t).animationName : '',
            cls: document.body.className,
            api: typeof window.__compPlay
          });
        })()`;
        try {
          logLine("[cdc] shell " + (await win.webContents.executeJavaScript(shellProbe, true)));
        } catch (e) {
          logLine("[cdc] shell fail " + (e && e.message));
        }
        for (const [id, w] of companions) {
          try {
            logLine(`[cdc] ${id} ` + (await w.webContents.executeJavaScript(compProbe, true)));
          } catch (e) {
            logLine(`[cdc] ${id} fail ${e && e.message}`);
          }
        }
        logLine("[cdc] done");
        setTimeout(() => app.quit(), 700);
      }, 76000);
    }

    // 自测：模拟点一下第一个同伴，验证「点谁都各是各的」
    if (process.argv.indexOf("--companion-selftest") >= 0) {
      setTimeout(() => {
        const first = Array.from(companions.keys())[0];
        const c = first ? companions.get(first) : null;
        if (!c || c.isDestroyed()) {
          logLine("[cs] no companion window");
          return;
        }
        const b = c.getBounds();
        const px = Math.round(b.width / 2);
        const py = Math.round(b.height * 0.55);
        c.webContents.sendInputEvent({ type: "mouseDown", x: px, y: py, button: "left", clickCount: 1 });
        setTimeout(() => {
          c.webContents.sendInputEvent({ type: "mouseUp", x: px, y: py, button: "left", clickCount: 1 });
        }, 60);
        logLine(`[cs] click ${first} at ${px},${py}`);
        setTimeout(() => {
          logLine(`[cs] girlVer=${settings.girlVer} companions=${Array.from(companions.keys()).join(",")}`);
        }, 2200);
      }, 14000);
    }
    // 自测：全员回屋这条路（主窗藏人 + 兜底提示），再把人请回来
    if (process.argv.indexOf("--empty-selftest") >= 0) {
      const grab = (name) =>
        setTimeout(async () => {
          try {
            const img = await win.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, name), img.toPNG());
            logLine(`[ts] shell shot ${name}`);
          } catch (e) {
            logLine(`[ts] shell shot fail ${e && e.message}`);
          }
        }, 0);
      setTimeout(() => {
        settings.troupe = [];
        saveSettings();
        syncCompanions();
        logLine(`[ts] empty troupe=${getTroupe().length} companions=${companions.size}`);
      }, 12000);
      setTimeout(() => grab("empty-1.png"), 15000);
      setTimeout(() => {
        settings.troupe = ["xinglan"];
        saveSettings();
        syncCompanions();
        logLine(`[ts] restore troupe=${getTroupe().join(",")}`);
      }, 19000);
      setTimeout(() => grab("empty-2.png"), 22000);
    }
    try {
      logLine(
        `[bounds] ${JSON.stringify(win.getBounds())} base=${settings.baseW}x${settings.baseH} s=${settings.petScale} min=${JSON.stringify(win.getMinimumSize())} mode=${settings.mode}`
      );
    } catch (_) {}
    if (settings.clickThrough) applyClickThrough(true);
    // 前端加载完后由 renderer-ready-for-mode-change 触发握手，这里兜底一次
    setTimeout(() => sendMode(settings.mode), 2500);
    // 语音不自动开：麦克风必须由用户亲手点（菜单 / 托盘 / Alt+Q）。
    // 2026-12-25：启动默认值改成可配（控制台「任务与权限」页），默认仍是关；
    // 想要开机就听，把 startVoice 打开即可，这里到点再帮她按一下麦克风。
    global.__voiceSynced = true;
    // 别在这里把 voiceLive 拍回 false：用户上次开着麦，重启后菜单/静音都要跟着 settings 走
    voiceLive = !!settings.startVoice;
    if (settings.startVoice) {
      setTimeout(() => {
        try {
          if (!voiceLive) toggleVoice();
        } catch (_) {}
      }, 8000);
    }
    // 自检：验证「底部输入条 → 原生输入框 → 后端」这条链路真的通
    // （独立参数：--chat-selftest 现在是语音那整条链路，别再互相打架）
    if (process.argv.includes("--chatbar-selftest")) {
      setTimeout(() => {
        win.webContents
          .executeJavaScript(`(window.__dbChatSend ? window.__dbChatSend('你好，我是桌宠文字自检') : 'no-bridge')`)
          .then((r) => logLine(`[chat-selftest] 结果=${r}`))
          .catch((e) => logLine(`[chat-selftest] 失败=${e}`));
      }, 45000);
    }
    // 自检：真的问一句「今天星期几」，看气泡有没有显示「我问的」和「她答的」
    if (process.argv.includes("--ask-test") && !global.__askDone) {
      global.__askDone = true;
      setTimeout(() => {
        win.webContents
          .executeJavaScript(
            `(window.__dbChatBar && window.__dbChatBar(true), window.__dbChatSend && window.__dbChatSend('今天是星期几？'))`
          )
          .then((r) => logLine(`[ask] 已发送=${r}`))
          .catch((e) => logLine(`[ask] 发送失败=${e}`));
      }, 62000);
      setTimeout(async () => {
        // 抓的是「工作台」那页，不是桌宠这页——之前一直抓错窗口，日志永远是空
        const target = workWin && !workWin.isDestroyed() ? workWin : null;
        if (!target) {
          logLine("[ask] 没有工作台窗口，无从抓消息");
        } else {
          try {
            const dom = await target.webContents.executeJavaScript(
              `(function(){
                var pick = ['.flow-markdown-body','[class*="markdown"]','[data-testid*="message"]','[class*="message-content"]'];
                var stat = [];
                for (var p = 0; p < pick.length; p++) {
                  var n = document.querySelectorAll(pick[p]).length;
                  stat.push(pick[p] + '=' + n);
                }
                var body = (document.body.innerText || '').replace(/\\s+/g, ' ').trim();
                var last = '';
                var md = document.querySelectorAll('[class*="markdown"]');
                if (md.length) last = (md[md.length - 1].innerText || '').replace(/\\s+/g, ' ').slice(0, 200);
                return 'title=' + document.title + ' | nodes=' + stat.join(',') +
                  ' | lastMd=' + last + ' | bodyLen=' + body.length + ' | body=' + body.slice(0, 260);
              })()`,
              true
            );
            logLine("[ask] 工作台页面=" + dom);
          } catch (e) {
            logLine("[ask] 抓消息失败 " + e);
          }
        }
        try {
          const img = target ? await target.webContents.capturePage() : await win.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "ask-test.png"), img.toPNG());
          logLine("[ask] 截图已存");
        } catch (e) {
          logLine("[ask] 截图失败 " + e);
        }
      }, 135000);
    }
    // 自检：探测豆包工作台网页的输入框与发送键（为「把话转给客户端」做准备）
    if (process.argv.includes("--probe-ws") && !global.__probeWsDone) {
      global.__probeWsDone = true;
      setTimeout(() => {
        try {
          openWorkspace(settings.workspaceId || "doubao");
        } catch (e) {
          logLine(`[probe-ws] 打开工作台失败 ${e && e.message}`);
        }
      }, 15000);
      setTimeout(async () => {
        if (!workWin || workWin.isDestroyed()) {
          logLine("[probe-ws] 没有工作台窗口");
          return;
        }
        try {
          const r = await workWin.webContents.executeJavaScript(
            `(function(){
              var out = [];
              document.querySelectorAll('textarea,[contenteditable="true"],button,[role="button"]').forEach(function(e){
                var r = e.getBoundingClientRect();
                if (r.width < 10 || r.height < 10) return;
                out.push(e.tagName + '#' + (e.id || '')
                  + '.' + String(e.className || '').replace(/\\s+/g, '.').slice(0, 46)
                  + ' [' + Math.round(r.left) + ',' + Math.round(r.top) + ','
                  + Math.round(r.width) + 'x' + Math.round(r.height) + ']'
                  + ' aria=' + (e.getAttribute('aria-label') || '')
                  + ' txt=' + (e.innerText || '').replace(/\\s+/g, ' ').slice(0, 16));
              });
              return out.slice(0, 45).join('\\n');
            })()`,
            true
          );
          logLine("[probe-ws] " + r);
          // 工作台常被客户端全屏窗口压在后面，屏幕实拍看不到，
          // 所以直接抓窗口自己的画面，用来判断当前是不是登录页。
          const img = await workWin.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "ws-live.png"), img.toPNG());
          const urlNow = workWin.webContents.getURL();
          logLine("[probe-ws] ws-live.png 已存 url=" + urlNow);
        } catch (e) {
          logLine("[probe-ws] 失败 " + e);
        }
      }, 38000);
    }
    if (process.argv.includes("--probe") && !global.__probeDone) {
      global.__probeDone = true;
      setTimeout(() => {
        win.webContents
          .executeJavaScript(
            `(function(){
              var out = [];
              function walk(el, d) {
                if (d > 8) return;
                var r = el.getBoundingClientRect();
                var cs = getComputedStyle(el);
                if (r.width >= 120 && r.height >= 100 && cs.display !== 'none') {
                  out.push(d + ':' + el.tagName + '#' + (el.id || '')
                    + '.' + String(el.className || '').replace(/\\s+/g, '.').slice(0, 64)
                    + ' [' + Math.round(r.left) + ',' + Math.round(r.top) + ','
                    + Math.round(r.width) + 'x' + Math.round(r.height) + ']'
                    + ' ' + cs.position + '/' + cs.overflowY);
                }
                for (var i = 0; i < el.children.length; i++) walk(el.children[i], d + 1);
              }
              walk(document.body, 0);
              var hit = 'none';
              var all = document.querySelectorAll('*');
              for (var i = 0; i < all.length; i++) {
                var e = all[i];
                if (e.children.length) continue;
                var tx = (e.textContent || '').trim();
                if (tx.indexOf('暂无消息') < 0 && tx.indexOf('开始对话') < 0) continue;
                var p = e.parentElement;
                hit = tx.slice(0, 20) + ' <= ' + e.tagName + '.' + String(e.className || '').slice(0, 40)
                  + ' parent=' + (p ? p.tagName + '.' + String(p.className || '').slice(0, 50) : '');
                var g = p, hops = [];
                for (var k = 0; k < 4 && g; k++) {
                  var rr = g.getBoundingClientRect();
                  hops.push('<' + g.tagName + '.' + String(g.className || '').replace(/\\s+/g, '.').slice(0, 40) + ' '
                    + Math.round(rr.left) + ',' + Math.round(rr.top) + ' ' + Math.round(rr.width) + 'x' + Math.round(rr.height) + '>');
                  g = g.parentElement;
                }
                hit += ' || ' + hops.join(' ');
                break;
              }
              return 'HIT ' + hit + '\\nTREE ' + out.slice(0, 90).join('\\n');
            })()`,
            true
          )
          .then((r) => logLine("[probe] " + r))
          .catch((e) => logLine("[probe] fail " + e));
      }, 16000);
    }
    // 自检：自动拉起当前形象对应的工作台
    if (process.argv.includes("--ws-selftest") && !global.__wsSelftestDone) {
      global.__wsSelftestDone = true;
      setTimeout(() => openWorkspace(settings.workspaceId || "doubao"), 6000);
    }
    // 自检：字幕气泡（我说话 / 她回答）渲染
    if (process.argv.includes("--say-selftest") && !global.__sayDone) {
      global.__sayDone = true;
      const shot = async (name) => {
        try {
          const img = await win.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, `say-${name}.png`), img.toPNG());
          logLine(`[say] ${name} saved`);
        } catch (e) {
          logLine(`[say] ${name} fail ${e && e.message}`);
        }
      };
      setTimeout(() => {
        win.webContents
          .executeJavaScript(
            `window.__dbChatBar && window.__dbChatBar(false); window.__dbSay && window.__dbSay('me','今天下午三点提醒我开会')`,
            true
          )
          .catch(() => {});
        setTimeout(() => shot("me"), 900);
      }, 12000);
      setTimeout(() => {
        win.webContents
          .executeJavaScript(
            `window.__dbSay && window.__dbSay('ai','好的，三点开会我已经记下了，提前十分钟叫你。')`,
            true
          )
          .catch(() => {});
        setTimeout(() => shot("ai"), 900);
      }, 16000);
    }
    // 自检：把四个工作台形象依次换上去各截一张，确认切换与渲染都正常
    if (process.argv.includes("--avatar-sweep") && !global.__sweepDone) {
      global.__sweepDone = true;
      ["doubao", "gpt", "claude", "dsh", "xinglan"].forEach((id, i) => {
        setTimeout(() => {
          win.webContents
            .executeJavaScript(`(window.__dbGirl && window.__dbGirl.setVersion(${JSON.stringify(id)}), true)`)
            .catch(() => {});
          setTimeout(async () => {
            try {
              const img = await win.webContents.capturePage();
              fs.writeFileSync(path.join(LOG_DIR, `avatar-${id}.png`), img.toPNG());
              logLine(`[sweep] ${id} saved`);
            } catch (e) {
              logLine(`[sweep] ${id} fail ${e && e.message}`);
            }
          }, 1800);
        }, 8000 + i * 4200);
      });
    }
    // 自检：五套形象菜单各截一张，确认标题/强调色/专属项都跟着形象换
    if (process.argv.includes("--menu-selftest") && !global.__menuShotDone) {
      global.__menuShotDone = true;
      const ids = ["xinglan", "doubao", "gpt", "claude", "dsh"];
      setTimeout(async () => {
        try {
          const b = win.getBounds();
          win.setBounds({ x: b.x, y: b.y, width: 430, height: 920 });
        } catch (_) {}
        for (let i = 0; i < ids.length; i++) {
          const id = ids[i];
          settings.girlVer = id;
          applyAvatar("girl");
          await new Promise((r) => setTimeout(r, 700));
          try {
            await openPetMenu({ x: 8, y: 8, src: "selftest" });
          } catch (e) {
            logLine(`[menu-shot] ${id} open fail ${e && e.message}`);
          }
          await new Promise((r) => setTimeout(r, 900));
          try {
            const img = await win.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, `menu-${id}.png`), img.toPNG());
            logLine(`[menu-shot] ${id} saved`);
          } catch (e) {
            logLine(`[menu-shot] ${id} fail ${e && e.message}`);
          }
          try {
            win.webContents.send("pet-menu-close");
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 300));
        }
        settings.girlVer = "xinglan";
        applyAvatar("girl");
        logLine("[menu-shot] done");
      }, 9000);
    }
    // 自检：面板那套窗口行为（最小化 / 关闭 / 托盘唤回）是不是都回桌宠、尺寸对不对
    if (process.argv.includes("--win-probe") && !global.__wpDone) {
      global.__wpDone = true;
      const wFile = path.join(LOG_DIR, "win-probe.txt");
      const wd = (s) => {
        try {
          fs.appendFileSync(wFile, `[${new Date().toISOString()}] ${s}\n`, "utf8");
        } catch (_) {}
      };
      setTimeout(async () => {
        const info = () => {
          if (!win || win.isDestroyed()) return "win=null";
          const b = win.getBounds();
          return `mode=${settings.mode} visible=${win.isVisible()} min=${win.isMinimized()} bounds=${b.width}x${b.height}@${b.x},${b.y}`;
        };
        try { fs.writeFileSync(wFile, "", "utf8"); } catch (_) {}
        wd("start " + info());
        switchMode("window");
        await new Promise((r) => setTimeout(r, 1400));
        wd("panel " + info());
        try {
          win.minimize();
        } catch (e) {
          wd("minimize fail " + (e && e.message));
        }
        await new Promise((r) => setTimeout(r, 1800));
        wd("after-min " + info());
        switchMode("window");
        await new Promise((r) => setTimeout(r, 1200));
        try {
          win.close();
        } catch (e) {
          wd("close fail " + (e && e.message));
        }
        await new Promise((r) => setTimeout(r, 1800));
        wd("after-close " + info());
        wd("done");
      }, 15000);
    }

    // 菜单独立窗口探针：开一次菜单，把「菜单窗自己」截一张图，确认渲染与摆位
    if (process.argv.includes("--menu-probe") && !global.__menuProbeDone) {
      global.__menuProbeDone = true;
      setTimeout(async () => {
        try {
          await openPetMenu({ x: 24, y: 24, src: "selftest" });
          await new Promise((r) => setTimeout(r, 1400));
          logLine(
            `[menu-probe] win=${!!menuWin} bounds=${JSON.stringify(menuWin && menuWin.getBounds())} visible=${!!menuWin && menuWin.isVisible()}`
          );
          const img = await menuWin.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "menu-probe.png"), img.toPNG());
          logLine("[menu-probe] saved");
        } catch (e) {
          logLine(`[menu-probe] fail ${e && e.message}`);
        }
      }, 12000);
    }
    // 同伴任务卡探针：把豆包请上场，往她窗里推一张任务卡，截一张她自己的图
    if (process.argv.includes("--companion-probe") && !global.__compProbeDone) {
      global.__compProbeDone = true;
      setTimeout(async () => {
        try {
          if (getTroupe().indexOf("doubao") < 0) toggleTroupe("doubao");
          await new Promise((r) => setTimeout(r, 5000));
          sendTaskCard("doubao", {
            id: "tprobe",
            goal: "把 E 盘那份简历改个名",
            state: "running",
            stateLabel: "在干",
            note: "正在核对旧名字…",
            at: Date.now(),
          });
          await new Promise((r) => setTimeout(r, 1200));
          const c = companions && companions.get("doubao");
          if (!c || c.isDestroyed()) {
            logLine("[comp-probe] 豆包窗没起来");
            return;
          }
          const img = await c.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "companion-task.png"), img.toPNG());
          const tw = cardWins.get("doubao");
          if (tw && !tw.isDestroyed()) {
            const img2 = await tw.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "companion-taskcard.png"), img2.toPNG());
            logLine(`[comp-probe] 小卡窗 bounds=${JSON.stringify(tw.getBounds())} 可见=${tw.isVisible()}`);
          }
          logLine("[comp-probe] 截图 logs/companion-task.png");
        } catch (e) {
          logLine(`[comp-probe] fail ${e && e.message}`);
        }
      }, 30000);
    }
    // 同伴菜单体检：拖得动吗、菜单矩形报上来没有、内容跟星澜那份是不是同一份
    //   DoubaoPet.exe --compmenu-probe
    // 用户报「星澜菜单能拖、豆包菜单拖不动」——用合成指针事件真推一遍，看窗口动没动。
    if (process.argv.includes("--compmenu-probe") && !global.__cmpDone) {
      global.__cmpDone = true;
      const cmpFile = path.join(LOG_DIR, "compmenu-probe.txt");
      const cw = (ms) => new Promise((r) => setTimeout(r, ms));
      const put = (s) => {
        try { fs.appendFileSync(cmpFile, `[${new Date().toISOString()}] ${s}\n`, "utf8"); } catch (_) {}
        logLine(`[compmenu] ${s}`);
      };
      setTimeout(async () => {
        try {
          try { fs.writeFileSync(cmpFile, "", "utf8"); } catch (_) {}
          if (getTroupe().indexOf("doubao") < 0) toggleTroupe("doubao");
          await cw(4000);
          const c = companions && companions.get("doubao");
          if (!c || c.isDestroyed()) { put("豆包窗没起来"); return; }
          const b0 = c.getBounds();
          put(`未开菜单 bounds=${JSON.stringify(b0)}`);
          // 菜单数据：跟主窗是不是同一份构建器
          const d = await buildPetMenuData({ who: "doubao", x: 8, y: 8 });
          const flat = (d.groups || []).flatMap((g) => (g.items || []).map((it) => it.id || it.act || ""));
          put(`菜单组=${(d.groups || []).map((g) => g.title + ":" + (g.items || []).length).join(" | ")}`);
          put(`动作项=${flat.join(",")}`);
          put(`语音按钮=${d.voiceOn ? "on" : "off"} 麦克风项=${flat.filter((x) => /voice|mic/.test(x)).join(",") || "无"}`);
          // 打开菜单
          await c.webContents.executeJavaScript("window.__compShow(true)", true);
          await cw(1400);
          const b1 = c.getBounds();
          put(`开菜单后 bounds=${JSON.stringify(b1)} 页面报的菜单矩形=${JSON.stringify(companionRect)}`);
          try {
            const im = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "compmenu-open.png"), im.toPNG());
            put("截图 compmenu-open.png");
          } catch (e) {}
          // 合成拖动：在菜单头部按下 → 右移 60 / 下移 40 → 松开
          const fired = await c.webContents.executeJavaScript(
            `(function(){
              var m=document.getElementById('menu');
              if(!m||!m.classList.contains('show')) return 'no-menu';
              var r=m.getBoundingClientRect();
              var cx=Math.round(r.left+r.width/2), cy=Math.round(r.top+16);
              function fire(t,x,y,btn){
                var el=document.elementFromPoint(x,y)||m;
                var ev=new PointerEvent(t,{bubbles:true,cancelable:true,clientX:x,clientY:y,
                  screenX:window.screenX+x,screenY:window.screenY+y,pointerId:1,pointerType:'mouse',isPrimary:true,button:0,buttons:btn});
                el.dispatchEvent(ev);
              }
              fire('pointerdown',cx,cy,1);
              fire('pointermove',cx+60,cy+40,1);
              fire('pointerup',cx+60,cy+40,0);
              return 'fired at '+cx+','+cy;
            })()`,
            true
          );
          put(`合成拖动 ${fired}`);
          await cw(1000);
          const b2 = c.getBounds();
          const moved = b1.x !== b2.x || b1.y !== b2.y;
          put(`拖动后 bounds=${JSON.stringify(b2)} 位移=${b2.x - b1.x},${b2.y - b1.y} 结论=${moved ? "能动" : "没动"}`);
          try {
            const im2 = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "compmenu-drag.png"), im2.toPNG());
            put("截图 compmenu-drag.png");
          } catch (e) {}
          // 点空白能不能关：在窗口左上角（菜单和人都不在）合成一次按下
          const blank = await c.webContents.executeJavaScript(
            `(function(){
              var m=document.getElementById('menu');
              if(!m||!m.classList.contains('show')) return 'no-menu';
              var r=m.getBoundingClientRect();
              var x=3, y=3;
              // 万一左上角正好被菜单/人盖住，就换窗口右下角
              var el=document.elementFromPoint(x,y);
              if((el&&(m.contains(el)||(el.closest&&el.closest('#ph'))))){ x=window.innerWidth-4; y=window.innerHeight-4; el=document.elementFromPoint(x,y); }
              var ev=new PointerEvent('pointerdown',{bubbles:true,cancelable:true,clientX:x,clientY:y,
                screenX:window.screenX+x,screenY:window.screenY+y,pointerId:2,pointerType:'mouse',isPrimary:true,button:0,buttons:1});
              (el||document.body).dispatchEvent(ev);
              return 'clicked '+x+','+y+' on '+(el?el.tagName:'?');
            })()`,
            true
          );
          await cw(700);
          const stillOpen = await c.webContents.executeJavaScript(
            `!!(document.getElementById('menu')||{}).classList && document.getElementById('menu').classList.contains('show')`,
            true
          );
          put(`点空白 ${blank} → 菜单${stillOpen ? "还开着（没关掉）" : "已关闭"}`);
          // 收菜单，看窗口能不能回到原位
          await c.webContents.executeJavaScript("window.__compShow(false)", true);
          await cw(1200);
          put(`关菜单后 bounds=${JSON.stringify(c.getBounds())} 原=${JSON.stringify(b0)}`);
        } catch (e) {
          put(`fail ${e && e.stack ? String(e.stack).slice(0, 240) : e}`);
        }
      }, 40000);
    }

    // 端到端链路探针：点名 → 本人接 → 真干 → 挂卡；不点名 → 星澜接 → 派/自干
    // 只喂文本，不碰语音，验证「路由 + 派活 + 小卡 + 汇报」整条链是通的。
    if (process.argv.includes("--chain-probe") && !global.__chainProbeDone) {
      global.__chainProbeDone = true;
      setTimeout(async () => {
        try {
          if (getTroupe().indexOf("doubao") < 0) toggleTroupe("doubao");
          await new Promise((r) => setTimeout(r, 5000));
          const t1 = "豆包，帮我找一下 E 盘里名字带 简历 的文件";
          logLine(`[chain] 喂1 ${t1} 接住=${await handleTaskIntent(t1)}`);
          await new Promise((r) => setTimeout(r, 12000));
          const c1 = cardOfAgent("doubao");
          logLine(
            `[chain] 豆包卡=${c1 ? c1.state + "|" + c1.stateLabel + " " + shortText(c1.note, 40) : "none"}`
          );
          const tw1 = winOfAgentCard("doubao");
          if (tw1 && !tw1.isDestroyed()) {
            const im = await tw1.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "chain-doubao.png"), im.toPNG());
            logLine(`[chain] 豆包小卡窗 bounds=${JSON.stringify(tw1.getBounds())}`);
          }
          const t2 = "帮我体检一下这台电脑";
          logLine(`[chain] 喂2 ${t2} 接住=${await handleTaskIntent(t2)}`);
          await new Promise((r) => setTimeout(r, 15000));
          const c2 = cardOfAgent(hostAgentId());
          logLine(
            `[chain] 星澜卡=${c2 ? c2.state + "|" + c2.stateLabel + " " + shortText(c2.note, 40) : "none"} 阵容=${getTroupe().join(",")}`
          );
          const st = work.state();
          logLine(
            `[chain] 任务表=${(st.tasks || [])
              .slice(0, 3)
              .map((t) => `${t.state}/${t.ownerName}/${t.goal}`)
              .join(" ; ")}`
          );
          const tw2 = winOfAgentCard(hostAgentId());
          if (tw2 && !tw2.isDestroyed()) {
            const im = await tw2.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "chain-xinglan.png"), im.toPNG());
          }
        } catch (e) {
          logLine(`[chain] fail ${e && e.stack ? e.stack.slice(0, 300) : e}`);
        }
      }, 52000);
    }
    // 控制台探针：把口令门在后端「按住」（只在本进程截一张图用），直接看「任务与权限」页
    if (process.argv.includes("--console-probe") && !global.__ctlProbeDone) {
      global.__ctlProbeDone = true;
      setTimeout(async () => {
        let c = null;
        try {
          // 自检要读 ctl:* 这些带口令门的通道，而口令只有用户知道。
          // 只在这条命令行参数下、只给这张自检窗短暂放行 150 秒；收工立刻把门落回去。
          ctlUnlockedUntil = Date.now() + 150 * 1000;
          logLine("[console-probe] 自检窗临时放行 150 秒（口令门只在本次自检期间打开）");
          c = openConsole();
          // 隐藏窗的 capturePage 会拿到上一帧（截图和页面差一页），自检期间先让它真显示
          try { c.showInactive(); } catch (_) {}
          await new Promise((r) => setTimeout(r, 5200));
          // 口令门是防「别人碰电脑」，自检截图不需要绕过它去调 IPC：
          // 直接把状态从主进程推过去，再在页面上把门盖住 + 切到「任务与权限」，纯展示用。
          try {
            c.webContents.send("ctl:push", buildConsoleState());
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 500));
          const ok = await c.webContents.executeJavaScript(
            `(function(){
              var g=document.getElementById('gate'); if(g) g.style.display='none';
              var st = window.__lastState || null;
              if (window.__goPage) window.__goPage('work');
              var row=document.getElementById('perm-row');
              return 'perm=' + (row ? row.children.length : 0) + ' tasks=' + (document.querySelectorAll('#task-list .row').length);
            })()`,
            true
          );
          logLine(`[console-probe] ${ok}`);
          await new Promise((r) => setTimeout(r, 600));
          const img = await c.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "console-work.png"), img.toPNG());
          logLine("[console-probe] 截图 logs/console-work.png");

          // 再切回监控看板，验「运行日志」面板真的渲染出来了：
          // 光看截图不够，先把 IPC 拿到的条目和 DOM 里的行数一起读回来。
          const logInfo = await c.webContents.executeJavaScript(
            `(async function(){
               if (window.__goPage) window.__goPage('dash');
               await new Promise(function(r){ setTimeout(r, 700); });
               var dump = '';
               try {
                 var res = await window.petCtl.logs({ lines: 200, src: 'all' });
                 var items = (res && res.items) || [];
                 var f = items[0] || {}, l = items[items.length - 1] || {};
                 dump = 'IPC=' + items.length + ' 首=' + JSON.stringify(f).slice(0, 88)
                      + ' 尾=' + JSON.stringify(l).slice(0, 88);
               } catch (e) { dump = 'IPC失败:' + e.message; }
               try { if (window.__logRefresh) window.__logRefresh(); } catch (e) {}
               await new Promise(function(r){ setTimeout(r, 1600); });
               var box = document.getElementById('term');
               var ln = box ? box.querySelectorAll('.ln') : [];
               var clip = function(e){ return e ? String(e.textContent || '').replace(/\\s+/g, ' ').slice(0, 50) : ''; };
               return dump + ' || DOM=' + ln.length + ' 首[' + clip(ln[0]) + '] 尾[' + clip(ln[ln.length - 1]) + ']'
                    + ' 状态=' + (document.getElementById('term-state') || {}).textContent;
             })()`,
            true
          );
          logLine(`[console-probe] 日志面板 ${logInfo}`);
          // 截图要窗口“醒着”才拍得到内容：有时在后台 capturePage 会给出 0 字节空图，
          // 拍之前先顶到前面并确认内容尺寸。
          try {
            c.show();
            c.focus();
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 900));
          let dims = "?";
          try {
            dims = await c.webContents.executeJavaScript(
              "document.body.scrollWidth + 'x' + document.body.scrollHeight + ' term=' + ((document.getElementById('term')||{}).offsetHeight||0)",
              true
            );
          } catch (_) {}
          const img2 = await c.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "console-dash.png"), img2.toPNG());
          logLine(`[console-probe] 截图 logs/console-dash.png ${dims} bytes=${img2.toPNG().length}`);
          // 页头已删：「监控看板 / 这一位现在什么样」那两行、以及 who 条前面的「当前查看」都不该在
          try {
            const hdr = await c.webContents.executeJavaScript(
              `(function(){
                 var t = document.getElementById('page-title');
                 var s = document.getElementById('page-sub');
                 var wl = document.querySelector('.who-label');
                 var chips = document.querySelectorAll('#who-list .who-chip');
                 return '页头=' + ((t || s) ? '还在(应删)' : '无') +
                        ' 当前查看字样=' + (wl ? '还在(应删)' : '无') +
                        ' 切换条=' + chips.length;
               })()`,
              true
            );
            logLine(`[console-probe] 页头 ${hdr}`);
          } catch (e) {
            logLine("[console-probe] 页头检查失败 " + (e && e.message));
          }

          // 切角色实测：切到豆包，看板/记忆的账必须真的跟着变，再切回来
          try {
            const swap = await c.webContents.executeJavaScript(
              `(async function(){
                 function snap(){
                   var a = document.getElementById('aff-day');
                   var t = document.getElementById('turn-count');
                   var f = document.getElementById('fact-count');
                   var on = document.querySelector('#who-list .who-chip.on');
                   return { who: on ? (on.textContent||'').trim() : '', aff: a ? a.textContent : '',
                            turns: t ? t.textContent : '', facts: f ? f.textContent : '' };
                 }
                 if (!window.petCtl || !window.petCtl.whoPick) return 'no-whoPick';
                 var before = snap();
                 await window.petCtl.whoPick('doubao');
                 await new Promise(function(r){ setTimeout(r, 900); });
                 var mid = snap();
                 // 切回用户自己原来在看的那位，别把人家选的给改了
                 var on = document.querySelector('#who-list .who-chip.on');
                 var backId = (on && on.dataset.who) || 'xinglan';
                 await window.petCtl.whoPick(backId);
                 await new Promise(function(r){ setTimeout(r, 900); });
                 var back = snap();
                 return '起始=' + JSON.stringify(before) + ' 切豆包=' + JSON.stringify(mid) +
                        ' 切回(' + backId + ')=' + JSON.stringify(back);
               })()`,
              true
            );
            logLine(`[console-probe] 角色切换 ${swap}`);
          } catch (e) {
            logLine("[console-probe] 角色切换失败 " + (e && e.message));
          }

          // 调参页：验分组渲染 + 大脑守卫是否真读到了后端实时值
          let tuneInfo = "";
          try {
            tuneInfo = await c.webContents.executeJavaScript(
              `(async function(){
                 if (window.__goPage) window.__goPage('tune');
                 await new Promise(function(r){ setTimeout(r, 2000); });
                 var box = document.getElementById('tune-list');
                 var rows = box ? box.querySelectorAll('[data-tune]') : [];
                 var keys = [];
                 for (var i=0;i<rows.length;i++) keys.push(rows[i].dataset.tune || '');
                 var brain = keys.filter(function(k){ return k.indexOf('llm') === 0; }).length;
                 var heads = box ? box.querySelectorAll('.tr-group') : [];
                 var title = '';
                 for (var j=0;j<heads.length;j++) title += String(heads[j].textContent || '').trim() + '|';
                 // 顺带把「当前查看的人」和角色条带出来，验证分角色真的通了
                 var who = '';
                 var on = document.querySelector('#who-list .who-chip.on');
                 if (on) who = (on.textContent || '').trim();
                 var note = document.getElementById('who-note');
                 return 'rows=' + rows.length + ' brain=' + brain + ' 组=' + title +
                        ' 在看=' + who + ' 备注=' + (note ? note.textContent : '');
               })()`,
              true
            );
          } catch (e) {
            tuneInfo = "失败:" + (e && e.message);
          }
          logLine(`[console-probe] 调参页 ${tuneInfo}`);
          await new Promise((r) => setTimeout(r, 600));
          try {
            const img3 = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-tune.png"), img3.toPNG());
            logLine("[console-probe] 截图 logs/console-tune.png");
          } catch (e) {
            logLine("[console-probe] tune 截图失败 " + (e && e.message));
          }
          // 再滚到最底下那组（大脑守卫），单独拍一张，确认后端实时值真的显示出来了
          try {
            const lastVal = await c.webContents.executeJavaScript(
              `(async function(){
                 var box = document.getElementById('tune-list');
                 var rows = box ? box.querySelectorAll('[data-tune]') : [];
                 var row = rows[rows.length - 1];
                 if (row && row.scrollIntoView) row.scrollIntoView({ block: 'center' });
                 await new Promise(function(r){ setTimeout(r, 500); });
                 var v = [];
                 for (var i=rows.length-6;i<rows.length;i++) { if (rows[i]) v.push((rows[i].dataset.tune||'') + '=' + rows[i].value); }
                 return v.join(' ');
               })()`,
              true
            );
            logLine(`[console-probe] 大脑守卫当前值 ${lastVal}`);
            const img4 = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-tune2.png"), img4.toPNG());
            logLine("[console-probe] 截图 logs/console-tune2.png");
          } catch (e) {
            logLine("[console-probe] tune2 截图失败 " + (e && e.message));
          }
          // 音色页：确认"正在编辑谁 / 她有没有自己的嗓子"真的画出来了
          try {
            const vInfo = await c.webContents.executeJavaScript(
              `(async function(){
                 if (window.__goPage) window.__goPage('voice');
                 await new Promise(function(r){ setTimeout(r, 1200); });
                 var w = document.getElementById('voice-who');
                 var o = document.getElementById('v-own');
                 var t = document.getElementById('v-save');
                 return '在配=' + (w ? w.textContent : '') + ' 按钮=' + (t ? t.textContent : '') +
                        ' 说明=' + (o ? o.textContent.slice(0, 40) : '');
               })()`,
              true
            );
            logLine(`[console-probe] 音色页 ${vInfo}`);
            const img5 = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-voice.png"), img5.toPNG());
            logLine("[console-probe] 截图 logs/console-voice.png");
          } catch (e) {
            logLine("[console-probe] voice 截图失败 " + (e && e.message));
          }
          // 模型页：确认"这份模型是谁的 / 会不会真落到后端"说得清楚
          try {
            const mInfo = await c.webContents.executeJavaScript(
              `(async function(){
                 if (window.__goPage) window.__goPage('model');
                 await new Promise(function(r){ setTimeout(r, 1200); });
                 var w = document.getElementById('model-who');
                 var o = document.getElementById('m-own');
                 var t = document.getElementById('m-save');
                 var sy = document.getElementById('sys-text');
                 var card = document.getElementById('sys-card');
                 var vis = !!(card && window.getComputedStyle(card).display !== 'none');
                 // 真把下拉切到云端再切回来，确认这块会自己收起来
                 var sel = document.getElementById('m-provider');
                 var flip = '没测';
                 if (sel && card) {
                   var old = sel.value;
                   sel.value = 'openai_compatible_llm';
                   sel.dispatchEvent(new Event('change'));
                   await new Promise(function(r){ setTimeout(r, 300); });
                   var off = window.getComputedStyle(card).display === 'none';
                   sel.value = old;
                   sel.dispatchEvent(new Event('change'));
                   await new Promise(function(r){ setTimeout(r, 200); });
                   var back = window.getComputedStyle(card).display !== 'none';
                   flip = off && back ? '切云端=隐藏 切回=显示' : ('off=' + off + ' back=' + back);
                 }
                 return '在配=' + (w ? w.textContent : '') + ' 按钮=' + (t ? t.textContent : '') +
                        ' 人设块=' + (card ? (vis ? '显示' : '隐藏') : '无') +
                        ' 人设字=' + (sy ? sy.value.length : -1) +
                        ' 切换=' + flip +
                        ' 说明=' + (o ? o.textContent.slice(0, 26) : '');
               })()`,
              true
            );
            logLine(`[console-probe] 模型页 ${mInfo}`);
            const img6 = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-model.png"), img6.toPNG());
            logLine("[console-probe] 截图 logs/console-model.png");
          } catch (e) {
            logLine("[console-probe] model 截图失败 " + (e && e.message));
          }
          // 形象页：名册（谁在场、能不能移出）+ 加人表单 + 换形象
          try {
            const lkInfo = await c.webContents.executeJavaScript(
              `(async function(){
                 if (window.__goPage) window.__goPage('look');
                 await new Promise(function(r){ setTimeout(r, 1200); });
                 var rows = document.querySelectorAll('#roster .rst');
                 var del = document.querySelectorAll('#roster [data-delgirl]');
                 var gal = document.querySelectorAll('#gal .p');
                 var tr = document.querySelectorAll('#troupe .p');
                 var cnt = document.getElementById('roster-count');
                 return '名册=' + rows.length + ' 移出键=' + del.length +
                        ' 换形象=' + gal.length + ' 在场条=' + tr.length +
                        ' 计数=' + (cnt ? cnt.textContent : '');
               })()`,
              true
            );
            logLine(`[console-probe] 形象页 ${lkInfo}`);
            const imgL = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-look.png"), imgL.toPNG());
            logLine("[console-probe] 截图 logs/console-look.png");
            // 下半页：换形象那排（横向内滚动）+ 桌面上站着谁
            try {
              const galInfo = await c.webContents.executeJavaScript(
                `(async function(){var g=document.getElementById('gal');if(g)g.scrollIntoView({block:'center'});await new Promise(function(r){setTimeout(r,600);});var h=document.getElementById('gal');return h?('可视'+h.clientWidth+'/共'+h.scrollWidth):'无';})()`,
                true
              );
              logLine(`[console-probe] 换形象横向 ${galInfo}`);
              const imgL2 = await c.webContents.capturePage();
              fs.writeFileSync(path.join(LOG_DIR, "console-look2.png"), imgL2.toPNG());
              logLine("[console-probe] 截图 logs/console-look2.png");
            } catch (e2) {
              logLine("[console-probe] look2 失败 " + (e2 && e2.message));
            }
            // 新增一位：加进名册 → 名册/建模行都要多一条 → 截一张 → 再删回去
            try {
              const add = await girlAdd({ name: "测试小夏" });
              await new Promise((r) => setTimeout(r, 900));
              try { c.webContents.send("ctl:push", buildConsoleState()); } catch (_) {}
              await new Promise((r) => setTimeout(r, 900));
              const chk = await c.webContents.executeJavaScript(
                `(async function(){if(window.__goPage)window.__goPage('look');await new Promise(function(r){setTimeout(r,900);});var rows=document.querySelectorAll('#roster .rst').length;var l=document.querySelectorAll('#l2d-rows .l2d-row').length;var names=[].map.call(document.querySelectorAll('#l2d-rows .l2d-row'),function(x){return (x.innerText||'').split('\\n')[0].trim();});var gw=document.querySelector('#gal .p');var gwid=gw?Math.round(gw.getBoundingClientRect().width):0;var g=document.getElementById('gal');var gs=g?(g.clientWidth+'/'+g.scrollWidth):'-';var r0=document.getElementById('roster');if(r0)r0.scrollTop=r0.scrollHeight;if(g)g.scrollIntoView({block:'center'});var lr=document.getElementById('l2d-rows');if(lr)lr.scrollIntoView({block:'center'});await new Promise(function(r){setTimeout(r,1900);});return '名册行='+rows+' 建模行='+l+' 建模名='+names.join('/')+' 卡宽='+gwid+' 换形象'+gs;})()`,
                true
              );
              logLine(`[console-probe] 加人 ${add && add.id} ${add && add.ok ? "ok" : JSON.stringify(add)} → ${chk}`);
              const imgL3 = await c.webContents.capturePage();
              fs.writeFileSync(path.join(LOG_DIR, "console-look3.png"), imgL3.toPNG());
              logLine("[console-probe] 截图 logs/console-look3.png（新增一位之后）");
              if (add && add.ok) await girlDel({ id: add.id });
              await new Promise((r) => setTimeout(r, 700));
              try { c.webContents.send("ctl:push", buildConsoleState()); } catch (_) {}
              const after = await c.webContents.executeJavaScript(
                `(document.querySelectorAll('#roster .rst').length + '/' + document.querySelectorAll('#l2d-rows .l2d-row').length)`,
                true
              );
              logLine(`[console-probe] 删回 ${add && add.id} → 名册/建模=${after}`);
            } catch (e3) {
              logLine("[console-probe] 加人失败 " + (e3 && e3.message));
            }
          } catch (e) {
            logLine("[console-probe] look 截图失败 " + (e && e.message));
          }
          // 亲密度页：大环 + 四条规则 + 全员对照表 + 等级表
          try {
            const afInfo = await c.webContents.executeJavaScript(
              `(async function(){
                 if (window.__goPage) window.__goPage('aff');
                 await new Promise(function(r){ setTimeout(r, 1200); });
                 var rows = document.querySelectorAll('#aff2-rows .aff-row');
                 var rules = document.querySelectorAll('.aff-rules .rr');
                 var arc = document.getElementById('aff2-arc');
                 var pts = document.getElementById('aff2-pts');
                 var lv = document.querySelectorAll('#ladder tbody tr, #ladder tr');
                 return '对照行=' + rows.length + ' 规则块=' + rules.length +
                        ' 环=' + (arc ? arc.getAttribute('stroke-dasharray') : '无') +
                        ' 点数=' + (pts ? pts.textContent : '') +
                        ' 等级行=' + lv.length;
               })()`,
              true
            );
            logLine(`[console-probe] 亲密度页 ${afInfo}`);
            const imgA = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-aff.png"), imgA.toPNG());
            logLine("[console-probe] 截图 logs/console-aff.png");
          } catch (e) {
            logLine("[console-probe] aff 截图失败 " + (e && e.message));
          }
          // 关于页：一行一个路径、能点开
          try {
            const abInfo = await c.webContents.executeJavaScript(
              `(async function(){
                 if (window.__goPage) window.__goPage('about');
                 await new Promise(function(r){ setTimeout(r, 900); });
                 var rows = document.querySelectorAll('#about-paths .prow');
                 var pb = document.querySelectorAll('#about-paths .pb');
                 return '路径行=' + rows.length + ' 打开键=' + pb.length;
               })()`,
              true
            );
            logLine(`[console-probe] 关于页 ${abInfo}`);
            const imgB = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-about.png"), imgB.toPNG());
            logLine("[console-probe] 截图 logs/console-about.png");
          } catch (e) {
            logLine("[console-probe] about 截图失败 " + (e && e.message));
          }
          // 实验舱：看板顶上那个罩子里有没有人、读数有没有、加人入口在不在
          try {
            const tInfo = await c.webContents.executeJavaScript(
              `(async function(){
                 if (window.__goPage) window.__goPage('dash');
                 await new Promise(function(r){ setTimeout(r, 1400); });
                 var mainEl = document.getElementById('main');
                 if (mainEl) mainEl.scrollTop = 0;
                 var img = document.getElementById('tank-img');
                 var nm = document.getElementById('tank-name');
                 var rd = document.querySelectorAll('#tank-read .tread');
                 var pk = document.querySelectorAll('#tank-pick .pk');
                 var mg = document.getElementById('tank-manage');
                 var rst = document.querySelectorAll('#roster .rst');
                 var tg = document.querySelectorAll('#tank-read .tread .t');
                 var src = img ? img.currentSrc || img.src : '';
                 // 整机实况必须是舱外的一个独立视图，且 7 格都在里面
                 var allBox = document.getElementById('tank-all');
                 var pu = document.getElementById('pulse');
                 var inAll = pu && allBox && allBox.contains(pu) ? '在整机视图' : '不在(错)';
                 var pn = document.querySelectorAll('#pulse .pi');
                 var arN = document.querySelectorAll('#all-roster .ar').length;
                 return '罩中人=' + (nm?nm.textContent:'') +
                        ' 读数项=' + rd.length +
                        ' 相对小标=' + (tg.length ? tg.length + '个(应删)' : '无') +
                        ' 重复选择条=' + (pk.length ? pk.length + '个(应删)' : '无') +
                        ' 整机=' + (inAll + ' 项=' + pn.length + ' 行=' + arN) +
                        ' 名册行=' + rst.length +
                        ' 底部说明=' + (mg ? '还在(应删)' : '无') +
                        ' 图=' + String(src).split('/').slice(-2).join('/');
               })()`,
              true
            );
            logLine(`[console-probe] 实验舱 ${tInfo}`);
            const img7 = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-tank.png"), img7.toPNG());
            logLine("[console-probe] 截图 logs/console-tank.png");
          } catch (e) {
            logLine("[console-probe] tank 截图失败 " + (e && e.message));
          }
          // 整机实况：切过去（舱要让位）、拍一张，再切回来
          try {
            const av = await c.webContents.executeJavaScript(
              `(async function(){
                 function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
                 if (!window.__viewAll) return '没有 __viewAll';
                 window.__viewAll(true); await wait(650);
                 var one = document.getElementById('tank-one'), all = document.getElementById('tank-all');
                 var o = getComputedStyle(one).display, a2 = getComputedStyle(all).display;
                 var chip = document.querySelector('#who-list .who-chip[data-who="__all"]');
                 return '舱=' + (o === 'none' ? '让位' : '还开着(错)') +
                        ' 整机=' + (a2 === 'none' ? '没开(错)' : '开') +
                        ' 高亮=' + (chip && chip.classList.contains('on') ? '是' : '没(错)') +
                        ' 项=' + document.querySelectorAll('#pulse .pi').length +
                        ' 行=' + document.querySelectorAll('#all-roster .ar').length +
                        ' 汇总=' + ((document.getElementById('ta-sum') || {}).textContent || '').slice(0, 46);
               })()`,
              true
            );
            logLine(`[console-probe] 整机视图 ${av}`);
            const imgAll = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-all.png"), imgAll.toPNG());
            logLine("[console-probe] 截图 logs/console-all.png");
            await c.webContents.executeJavaScript("window.__viewAll(false)", true);
          } catch (e) {
            logLine("[console-probe] 整机视图失败 " + (e && e.message));
          }
          // 换人复验：把「当前查看」从第一位切到最后一位，罩子里的标题/读数必须跟着换
          try {
            const swap = await c.webContents.executeJavaScript(
              `(async function(){
                 function snap(){
                   var t = document.getElementById('tank-name');
                   var rd = document.querySelectorAll('#tank-read .tread');
                   var v = [];
                   for (var i=0;i<rd.length;i++){ var b=rd[i].querySelector('.v'); v.push(b?b.textContent.trim():''); }
                   return (t?t.textContent.trim():'') + ' / ' + v.join('|');
                 }
                 function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
                 var chips = document.querySelectorAll('#who-list .who-chip[data-who]:not([data-who="__all"])');
                 if (chips.length < 2) return 'who-chip 不足=' + chips.length;
                 chips[0].click(); await wait(900);
                 var a = snap();
                 chips[chips.length-1].click(); await wait(900);
                 var b2 = snap();
                 chips[0].click(); await wait(400);
                 return '甲=' + a + ' ⏎ 乙=' + b2 + ' ⏎ 跟着换=' + (a !== b2);
               })()`,
              true
            );
            logLine(`[console-probe] 换人复验 ${swap}`);
          } catch (e) {
            logLine("[console-probe] 换人复验失败 " + (e && e.message));
          }
          // 本地工具页：清单齐不齐、调试入口认不认得出工具、自建工具在不在表里
          try {
            const tk = await c.webContents.executeJavaScript(
              `(async function(){
                 function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
                 window.__goPage('tools');
                 // 四类能力要扫一堆目录，IPC 有时 1.4 秒还没回来，等组头出来再数
                 for (var i = 0; i < 30; i++) {
                   if (document.querySelector('#tools-table .gh')) break;
                   await wait(200);
                 }
                 var rows = document.querySelectorAll('#tools-table .tr[data-tool]');
                 var mine = document.querySelectorAll('#ct-list .tr[data-tool]').length;
                 var cnt = (document.getElementById('tools-count')||{}).textContent || '';
                 var perm = (document.getElementById('tools-perm')||{}).textContent || '';
                 var inp = document.getElementById('tool-text');
                 var out = document.getElementById('tool-out');
                 if (inp) inp.value = '帮我找一个 xlsx 文件';
                 var b = document.getElementById('tool-plan');
                 if (b) b.click();
                 await wait(1200);
                 var res = (out ? out.textContent : '').replace(/\\s+/g, ' ').slice(0, 130);
                 return '行=' + rows.length + ' 自建=' + mine + ' 计数=' + cnt + ' ' + perm + ' ‖ ' + res;
               })()`,
              true
            );
            logLine(`[console-probe] 本地工具页 ${tk}`);
            // 能力台四组是否都在：本机 / 外网 / 别人的手 / 说明书
            try {
              const gh = await c.webContents.executeJavaScript(
                "Array.from(document.querySelectorAll('#tools-table .gh')).map(function(x){return x.textContent.replace(/\\s+/g,' ').trim()}).join(' | ')",
                true
              );
              logLine(`[console-probe] 能力台分组 ${gh}`);
            } catch (e2) {
              logLine("[console-probe] 能力台分组读不到 " + (e2 && e2.message));
            }
            // 搜「翻」：验证跨组搜索 + 命中自动展开（搜索不该要求先知道它在哪一类）
            try {
              const sq = await c.webContents.executeJavaScript(
                "(function(){var q=document.getElementById('tools-q'); if(!q) return 'no input'; q.value='翻'; q.dispatchEvent(new Event('input')); return 'typed';})()",
                true
              );
              await new Promise((r2) => setTimeout(r2, 600));
              const imgS = await c.webContents.capturePage();
              fs.writeFileSync(path.join(LOG_DIR, "console-tools-search.png"), imgS.toPNG());
              const hit = await c.webContents.executeJavaScript("document.querySelectorAll('#tools-table .tr[data-tool]').length", true);
              logLine(`[console-probe] 搜索「翻」 ${sq}，命中 ${hit} 行 → logs/console-tools-search.png`);
              await c.webContents.executeJavaScript(
                "(function(){var q=document.getElementById('tools-q'); if(q){q.value=''; q.dispatchEvent(new Event('input'));} return 1;})()",
                true
              );
              await new Promise((r3) => setTimeout(r3, 400));
            } catch (e3) {
              logLine("[console-probe] 搜索检查失败 " + (e3 && e3.message));
            }
            const imgTk = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-tools.png"), imgTk.toPNG());
            logLine("[console-probe] 截图 logs/console-tools.png");
            // 滚到最底下再拍一张：自建表单和自建清单都在下面
            await c.webContents.executeJavaScript(
              "var m=document.getElementById('main'); if(m) m.scrollTop = m.scrollHeight;",
              true
            );
            await new Promise((r) => setTimeout(r, 500));
            const imgTk2 = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-tools2.png"), imgTk2.toPNG());
            logLine("[console-probe] 截图 logs/console-tools2.png");
          } catch (e) {
            logLine("[console-probe] 本地工具页失败 " + (e && e.message));
          }
          // 逐页点一遍：谁该显示「当前查看」、显示时页里的名字是不是真跟着那位走
          try {
            const audit = await c.webContents.executeJavaScript(
              `(async function(){
                 function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
                 var pages = ['dash','mem','aff','model','voice','look','tune','work','about'];
                 var out = [];
                 for (var i=0;i<pages.length;i++){
                   var p = pages[i];
                   window.__goPage(p);
                   await wait(240);
                   var w = document.getElementById('who');
                   var vis = !!(w && w.style.display !== 'none');
                   var nm = '';
                   var box = document.getElementById(p === 'mem' ? 'mem-who' : p === 'model' ? 'model-who' : p === 'voice' ? 'voice-who' : '');
                   if (box) nm = box.textContent.trim();
                   out.push(p + ':' + (vis ? '显' : '隐') + (nm ? '(' + nm + ')' : ''));
                 }
                 window.__goPage('dash');
                 await wait(200);
                 return out.join('  ');
               })()`,
              true
            );
            logLine(`[console-probe] 逐页核对 ${audit}`);
          } catch (e) {
            logLine("[console-probe] 逐页核对失败 " + (e && e.message));
          }
          // 任务频道：切到任务页、选中最近一条 ego 的活，把「接手 / 交回」那排按钮一起拍下来
          try {
            const egos = work.tasks().filter((t) => t.route === "ego");
            const tgt = egos.length ? egos[egos.length - 1] : null;
            const btns = await c.webContents.executeJavaScript(
              `(async function(){
                 function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
                 window.__goPage('work');
                 await wait(350);
                 ${tgt ? `if (window.__goTask) window.__goTask(${JSON.stringify(tgt.id)});` : ""}
                 await wait(1000);
                 var b = document.querySelectorAll('#chan-body .act button');
                 var out = [];
                 for (var i=0;i<b.length;i++) out.push(b[i].id || b[i].textContent.trim());
                 return out.join(' | ');
               })()`,
              true
            );
            const imgCh = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-taskchan.png"), imgCh.toPNG());
            logLine(`[console-probe] 任务频道 ${tgt ? tgt.id : "(没有 ego 活)"} 按钮=${btns} → logs/console-taskchan.png`);
            // 再点一下「我接手」：这时那排按钮里会出现「交回给她（回现场）」，把这个状态也拍下来
            const rel = await c.webContents.executeJavaScript(
              `(async function(){
                 function wait(ms){ return new Promise(function(r){ setTimeout(r, ms); }); }
                 var h = document.getElementById('chan-hold');
                 if (!h) return '(没有接手按钮)';
                 h.click();
                 await wait(1300);
                 var r = document.getElementById('chan-release');
                 return r ? ('有交回：' + r.textContent.trim()) : '(点完没出现交回)';
               })()`,
              true
            );
            const imgRel = await c.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "console-taskchan-release.png"), imgRel.toPNG());
            logLine(`[console-probe] ${rel} → logs/console-taskchan-release.png`);
          } catch (e) {
            logLine("[console-probe] 任务频道截图失败 " + (e && e.message));
          }
          // 形象来源：把桌宠切成 Live2D 拍一张，再切回立绘拍一张（两条管线都得能站住）
          try {
            if (win && !win.isDestroyed()) {
              const st = await win.webContents.executeJavaScript(
                "(window.__dbGirl && window.__dbGirl.setFigureSource) ? (window.__dbGirl.setFigureSource('live2d'), window.__dbGirl.live2dState()) : 'no-girl'",
                true
              );
              await new Promise((r) => setTimeout(r, 2500));
              const imgL = await win.webContents.capturePage();
              fs.writeFileSync(path.join(LOG_DIR, "figure-live2d.png"), imgL.toPNG());
              logLine(`[console-probe] Live2D 来源 ${st} → logs/figure-live2d.png`);
              // Live2D 画面为空时最需要知道的是「canvas 到底在不在、model 挂没挂上、core 有没有」，
              // 这三件事一句 diag 就能定位，比重新翻整个打包 js 快得多。
              try {
                const diag = await win.webContents.executeJavaScript(
                  "(function(){var o={};try{var cs=[].slice.call(document.querySelectorAll('canvas'));" +
                    "o.canvases=cs.map(function(c){var r=c.getBoundingClientRect();var g=getComputedStyle(c);" +
                    "return {id:c.id,cls:String(c.className||'').slice(0,40),w:c.width,h:c.height,cw:c.clientWidth,ch:c.clientHeight," +
                    "vis:c.style.visibility,disp:g.display,op:g.opacity,rect:[Math.round(r.x),Math.round(r.y),Math.round(r.width),Math.round(r.height)]};});" +
                    "var a=window.getLAppAdapter&&window.getLAppAdapter();o.adapter=!!a;" +
                    "if(a){o.adapterKeys=Object.keys(a).slice(0,24);var m=a.getModel?a.getModel():null;o.hasModel=!!m;" +
                    "if(m){o.modelKeys=Object.keys(m).slice(0,24);o.mw=m.width;o.mh=m.height;}}" +
                    "o.core=typeof window.Live2DCubismCore;o.pixi=!!(window.PIXI);" +
                    "o.scripts=[].slice.call(document.scripts).map(function(s){return String(s.src||'').split('/').pop();}).slice(0,20);" +
                    "}catch(e){o.err=e.message;}return JSON.stringify(o);})()",
                  true
                );
                logLine(`[console-probe] Live2D diag ${String(diag).slice(0, 1200)}`);
              } catch (e4) {
                logLine("[console-probe] Live2D diag 失败 " + (e4 && e4.message));
              }
              const st2 = await win.webContents.executeJavaScript(
                "(window.__dbGirl && window.__dbGirl.setFigureSource) ? (window.__dbGirl.setFigureSource('sprite'), window.__dbGirl.isOn()) : 'no-girl'",
                true
              );
              await new Promise((r) => setTimeout(r, 900));
              const imgS2 = await win.webContents.capturePage();
              fs.writeFileSync(path.join(LOG_DIR, "figure-sprite.png"), imgS2.toPNG());
              logLine(`[console-probe] 切回立绘 on=${st2} → logs/figure-sprite.png`);
            }
          } catch (e) {
            logLine("[console-probe] 形象来源切换失败 " + (e && e.message));
          }
        } catch (e) {
          logLine(`[console-probe] fail ${e && e.message}`);
        } finally {
          // 自检用完立刻收口：关掉这扇自检窗，把口令门重新落下来
          ctlUnlockedUntil = 0;
          try {
            if (c && !c.isDestroyed()) c.close();
          } catch (_) {}
          logLine("[console-probe] 收工：自检窗已关，口令门已落回");
        }
      }, 26000);
    }
    // 语音自检：把一条假的 ASR 转写从「页面的原生 ws」派发进去，
    // 验证 preload 钩子 → 主进程 → 气泡/状态条 这条链是不是真通。
    // 注意：底座的处理器也会收到这条，等于真跟她说一句话（本地模型会答，慢是正常的）。
    if (process.argv.includes("--voice-selftest") && !global.__vsDone) {
      global.__vsDone = true;
      setTimeout(async () => {
        try {
          if (!win || win.isDestroyed()) return logLine("[voice-selftest] 主窗不在");
          const r = await win.webContents.executeJavaScript(
            `(function(){
               var ws = window.__dbLastWs;
               if (!ws) return 'no-ws';
               try {
                 var ev = new MessageEvent('message', { data: JSON.stringify({ type:'user-input-transcription', text:'喂喂，一二三，语音自检' }) });
                 ws.dispatchEvent(ev);
                 return 'sent';
               } catch (e) { return 'err:' + e.message; }
             })()`,
            true
          );
          logLine(`[voice-selftest] 派发 ${r}`);
          await new Promise((res) => setTimeout(res, 2500));
          const st = await win.webContents.executeJavaScript(
            `(function(){
               var b = document.getElementById('db-say');
               var t = document.getElementById('db-mictag');
               return JSON.stringify({
                 say: b ? b.textContent : '',
                 kind: b ? (b.dataset.kind || '') : '',
                 show: b ? b.classList.contains('show') : false,
                 tag: t ? t.textContent : ''
               });
             })()`,
            true
          );
          logLine(`[voice-selftest] 结果 ${st}`);
          try {
            fs.writeFileSync(path.join(LOG_DIR, "voice-selftest.png"), (await win.webContents.capturePage()).toPNG());
            logLine("[voice-selftest] 截图 logs/voice-selftest.png");
          } catch (_) {}
        } catch (e) {
          logLine(`[voice-selftest] fail ${e && e.message}`);
        }
      }, 45000);
    }
    // 干活自检：跑一件真正会产生产物的活（只读体检），
    // 顺便验三件事：任务卡有没有挂上、产物有没有落盘、汇报有没有落到对应那位脚下。
    if (process.argv.includes("--work-selftest") && !global.__workProbeDone) {
      global.__workProbeDone = true;
      setTimeout(async () => {
        try {
          // 先把「哪句算活、算成什么工具」跑一遍：规则错了，后面真干就是瞎干
          [
            "帮我把 E:\\logs\\a.log 改名成 b.log",
            "把 E:\\temp 这个文件夹压缩一下",
            "帮我找一下简历.pdf",
            "帮我看看 E:\\logs\\shell.log 写了什么",
            "帮我体检一下这台电脑",
            "豆包出来一下",
            "帮我记住我喜欢喝美式",
            "你能帮我修电脑吗",
          ].forEach((c) => {
            let pl = null;
            try {
              pl = work.plan(c);
            } catch (e) {
              pl = { err: String(e && e.message) };
            }
            logLine(`[work-case] ${c} → isTask=${work.isTaskText(c)} plan=${JSON.stringify(pl)}`);
          });
          logLine(`[work-selftest] isTask=${work.isTaskText("帮我体检一下这台电脑")} plan=${JSON.stringify(work.plan("帮我体检一下这台电脑"))}`);
          const tk = await work.run("帮我体检一下这台电脑", hostAgentId(), { line: "自检：我先体检一下。" });
          logLine(`[work-selftest] state=${tk.state} note=${shortText(tk.note, 80)} arts=${(tk.artifacts || []).length}`);
          await new Promise((r) => setTimeout(r, 1800));
          const c0 = cardOfAgent(hostAgentId()) || null;
          logLine(`[work-selftest] card=${c0 ? (c0.state + "|" + c0.stateLabel + " · " + c0.goal + " " + c0.note + " 任务 " + c0.id) : "none"}`);
          // 人物那张 + 任务小卡那张，各截一张：前者看有没有白框挡人，后者看字排得下不下
          const img = await win.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "work-task.png"), img.toPNG());
          logLine("[work-selftest] 截图已存 logs/work-task.png");
          const tw = winOfAgentCard(hostAgentId());
          if (tw && !tw.isDestroyed()) {
            const img2 = await tw.webContents.capturePage();
            fs.writeFileSync(path.join(LOG_DIR, "taskcard.png"), img2.toPNG());
            logLine(`[work-selftest] 小卡窗 bounds=${JSON.stringify(tw.getBounds())} 截图 logs/taskcard.png`);
          }
        } catch (e) {
          logLine(`[work-selftest] fail ${e && e.stack ? e.stack.slice(0, 400) : e}`);
        }
      }, 22000);
    }
  });

  let t = null;
  const persist = () => {
    clearTimeout(t);
    t = setTimeout(() => {
      if (!win || win.isDestroyed() || win.isMinimized()) return;
      // 完整面板是铺满整个工作区的，把这套坐标写回去会让桌宠下次从 (0,0) 起步
      if (settings.mode !== "pet") return;
      const bb = win.getBounds();
      settings.x = bb.x;
      settings.y = bb.y;
      settings.width = bb.width;
      settings.height = bb.height;
      // 基准尺寸是设计常量（572×752=100%），绝不按当前窗口反推：
      // 反推会让每次启动都把当前尺寸当新基准，档位越用越飘（曾把 baseW 从 572 涨到 924，
      // 于是 50% 显示成 462 宽，25/75/100 三档还会被 fitScaleLimit 过滤掉）
      saveSettings();
    }, 400);
  };
  win.on("move", () => {
    persist();
    relayoutCompanionsSoon();
  });
  win.on("resize", () => {
    persist();
    relayoutCompanionsSoon();
  });
  // 完整面板右上角有两个原生按钮（最小化 / 关闭）。以前两个都是「把窗收掉」：
  // 最小化到任务栏（桌宠又不挂任务栏，等于消失），关闭则直接销毁窗口，
  // 托盘还在但点开也回不来，或者回来时窗口仍是面板那套全屏尺寸，
  // 桌宠就变成铺满整屏的一张大图、只能在小范围里拖。
  // 现在两个都当「回桌面」：
  //   最小化 → 先还原窗口，再切回桌宠版式（尺寸按档位复位）
  //   关闭   → 不销毁，切回桌宠；真要退出走托盘菜单的「退出」
  const backToPet = (why) => {
    if (!win || win.isDestroyed()) return;
    try {
      if (win.isMinimized()) win.restore();
    } catch (_) {}
    if (settings.mode !== "pet") switchMode("pet");
    else restorePetBounds();
    win.show();
    win.setAlwaysOnTop(true, "screen-saver");
    logLine(`[win] ${why} → 回桌宠`);
  };
  win.on("minimize", () => {
    setTimeout(() => backToPet("最小化"), 80);
  });
  win.on("close", (e) => {
    if (global.__petQuitting) return;
    e.preventDefault();
    backToPet("关闭");
  });
  win.on("closed", () => {
    closeCompanions();
    win = null;
  });

  if (process.argv.includes("--dev")) openDevWindow();
}

function openDevWindow() {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.openDevTools({ mode: "detach" });
  } catch (_) {}
}

// ---------------------------------------------------------------- 控制台
// 监控看板（记忆/亲密度）+ 信息配置（模型/音色/形象）。
// 独立窗口，走单独的 preload，只给一组窄接口。
let consoleWin = null;

function openConsole() {
  if (consoleWin && !consoleWin.isDestroyed()) {
    consoleWin.show();
    consoleWin.focus();
    consoleWin.webContents.send("ctl:push", buildConsoleState());
    return consoleWin;
  }
  const disp = screen.getDisplayNearestPoint(screen.getCursorScreenPoint());
  const area = disp.workArea;
  const width = Math.min(1120, Math.round(area.width * 0.72));
  const height = Math.min(820, Math.round(area.height * 0.84));
  consoleWin = new BrowserWindow({
    width,
    height,
    x: area.x + Math.round((area.width - width) / 2),
    y: area.y + Math.round((area.height - height) / 2),
    minWidth: 900,
    minHeight: 620,
    title: "AI桌宠 · 控制台",
    icon: path.join(__dirname, "assets", "doubao-pet.ico"),
    backgroundColor: "#0e1014",
    autoHideMenuBar: true,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      preload: path.join(__dirname, "console-preload.js"),
      spellcheck: false,
    },
  });
  consoleWin.setMenuBarVisibility(false);
  consoleWin.loadFile(path.join(__dirname, "console.html"));
  // 桌宠是「屏幕保护级置顶」，压在控制台上会挡住左栏（那枚亲密度气泡尤其碍事），
  // 开控制台期间先让它回普通层，关掉再恢复。
  try {
    if (win && !win.isDestroyed()) win.setAlwaysOnTop(false);
  } catch (_) {}
  consoleWin.on("closed", () => {
    consoleWin = null;
    try {
      if (win && !win.isDestroyed()) win.setAlwaysOnTop(true, "screen-saver");
    } catch (_) {}
  });
  logLine("[ctl] 控制台已打开");
  return consoleWin;
}

// 控制台一次要的全部状态。字段名与控制台页面一一对应，改这里要同步改页面。
function dayKey(ts) {
  const d = new Date(ts);
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function buildConsoleState() {
  // 控制台右上那个「当前查看」：看板 / 记忆 / 亲密度 / 音色 / 模型 都跟着它走。
  // 不设就用主窗那位。以前这里写死 settings.girlVer，所以切谁看着都一样。
  const who = GIRL_IDS.indexOf(String(settings.consoleWho || "")) >= 0
    ? String(settings.consoleWho)
    : String(settings.girlVer || "xinglan");
  const aff = memory.affinity(who);
  const st = memory.stats(who);
  const db = memory.db();
  const persona = PERSONA[settings.girlVer] || PERSONA.xinglan;
  const pcWho = (settings.personaCfg || {})[who] || {};
  // 顶栏那行「模型 / 音色」要说的是「当前查看这位」的，说全局的会让人以为切了没变
  const voiceOfWho = pcWho.voice || petState.voice || "";
  const voiceLabel =
    (EDGE_VOICES.concat(VOLC_VOICES).find((v) => v.id === voiceOfWho) || {}).label ||
    "edge · 晓晓";

  // 近 7 天每天聊了几轮（账本来自 memory.json 的 turns，按当前查看的人过滤）
  const series = [];
  const bucket = {};
  for (let i = 6; i >= 0; i--) {
    const d = new Date();
    d.setDate(d.getDate() - i);
    const k = dayKey(d.getTime());
    bucket[k] = 0;
    series.push({ day: k, label: k.slice(5).replace("-", "/"), n: 0 });
  }
  for (const t of db.turns || []) {
    if (t.who && t.who !== who) continue; // 别人的账不画进这张图
    const k = dayKey(t.at || 0);
    if (k in bucket) bucket[k] += 1;
  }
  for (const s of series) s.n = bucket[s.day];

  // 记忆按标签分布（按当前查看的人：她自己的 + 共享的，别人的私事不算进来）
  const tagMap = {};
  for (const f of db.facts || []) {
    if (f.who && f.who !== who) continue;
    const k = String(f.tag || "其他");
    tagMap[k] = (tagMap[k] || 0) + 1;
  }
  const tagStat = Object.keys(tagMap)
    .map((k) => ({ tag: k, n: tagMap[k] }))
    .sort((a, b) => b.n - a.n);

  const mem = process.memoryUsage();

  return {
    cfg: {
      relay: settings.relayToClient !== false,
      voiceOn: voiceLive,
      persona: settings.girlVer || "xinglan",
      personaLabel: GIRL_LABELS[settings.girlVer] || "通用 · 半写实星澜",
      workspace: settings.workspaceId || "doubao",
      workspaceLabel: (WORKSPACES[settings.workspaceId] || {}).label || "-",
      voiceLabel: String(voiceLabel).split("·")[0].trim(),
      voiceOwn: !!pcWho.voice,
      voiceShared: !pcWho.voice,
      chatBar: settings.chatBar !== false,
      bubbleSec: Number(settings.bubbleSec) >= 0 ? Number(settings.bubbleSec) : 12,
      statusBubble: settings.statusBubble !== false,
      sayBubble: settings.sayBubble !== false,
      affinityBadge: settings.affinityBadge !== false,
      figureSource: settings.figureSource === "vrm" ? "vrm" : "sprite",
      // 当前主窗这位用的建模（换人时跟着变）+ 每个形象各自那一份
      live2dModel: l2dModelOf(settings.girlVer),
      l2dModels: Object.assign({}, settings.l2dModels || {}),
      l2dList: listLive2DModels(), // 目录里真实存在的建模文件夹
      // 3D：同样是「每位一份」
      vrmModel: vrmModelOf(settings.girlVer),
      vrmModels: Object.assign({}, settings.vrmModels || {}),
      vrmList: listVRMModels(),
      vrmAlias: Object.assign({}, settings.vrmAlias || {}), // 下拉里显示的自定义名字
      vrmDir: vrmDir(), // 界面直接显示"模型放哪"，并配一个一键打开
      followAvatar: !!settings.followAvatar, // 开客户端时顺带换脸（原菜单「工作台」那条，现控制台）
    },
    affinity: aff,
    levels: LEVELS,
    who, // 控制台"当前查看"的是谁
    // 「这一位自己」的实况：看板/实验舱只认这一份，别再拿全局值往上贴
    me: (() => {
      const pc = (settings.personaCfg || {})[who] || {};
      const label = String(GIRL_LABELS[who] || who);
      const house = String(settings.girlVer || "xinglan");
      const mine = [pc.model, pc.voice, typeof pc.speed === "number" ? "s" : "", pc.system].filter(Boolean).length;
      return {
        id: who,
        name: label.split("·")[0].trim(),
        note: label.split("·")[1] ? label.split("·")[1].trim() : "",
        label,
        dir: GIRL_DIR[who] || who + "/",
        custom: !!GIRL_DIR[who] && GIRL_IDS.slice(0, 5).indexOf(who) < 0,
        host: who === house,
        onStage: getTroupe().indexOf(who) >= 0,
        // 后端此刻装着的大脑是不是她这一套 / 她那份在不在缓存池里
        live: !!(lastPersonaLive && lastPersonaLive.who === who),
        pooled: Object.keys(personaPool).indexOf(who) >= 0,
        pooledAll: Object.keys(personaPool),
        // 她的大脑：自己的那份，没配就是继承全局
        brain: pc.model || (settings.modelCfg && settings.modelCfg.model) || "",
        brainOwn: !!pc.model,
        provider: (pc.modelCfg && pc.modelCfg.provider) || (settings.modelCfg && settings.modelCfg.provider) || "",
        // 她的嗓子
        voice: pc.voice || petState.voice || "zh-CN-XiaoxiaoNeural",
        voiceOwn: !!pc.voice,
        voiceLive: !!petState.voice && (pc.voice || petState.voice) === petState.voice,
        speed: typeof pc.speed === "number" ? pc.speed : settings.voiceSpeed || 0,
        // 人设 / 体型 / 账（人设只报长度，控制台不给改，也不显示内容）
        systemLen: String(pc.system || "").length,
        scale: scaleOf(who),
        memory: st.facts,
        today: st.todayTurns,
        turnsAll: st.turns,
        aff: aff.points,
        level: aff.levelName,
        affLv: aff.level,
        affName: aff.levelName,
        days: aff.days,
        // 四个人格里她单独覆盖了几项（0 = 全部跟全局一样）
        ownCount: mine,
      };
    })(),
    facts: memory.listFacts(who),
    turns: memory.recentTurns(60, who),
    // 计数单独给一份，前端别再拿数组当数字使（原来那块 [object Object] 就是这么来的）
    factCount: st.facts,
    turnCount: st.turns,
    todayTurns: st.todayTurns,
    eventCount: st.events,
    recent: st.lastTurns,
    events: st.lastEvents,
    series,
    tagStat,
    modelCfg: ((settings.personaCfg || {})[who] || {}).modelCfg || settings.modelCfg || {},
    // 后端此刻真装着谁的大脑（不再是"只有主窗能生效"，是热切换）
    liveLlm: lastPersonaLive,
    // 后端缓存里现有几份大脑：上场几个就是几份
    personaPool: Object.keys(personaPool).map((id) => ({
      id,
      provider: personaPool[id].provider,
      model: personaPool[id].model,
    })),
    voice: (() => {
      const pc = (settings.personaCfg || {})[who] || {};
      return {
        id: pc.voice || petState.voice || "zh-CN-XiaoxiaoNeural",
        // 这一位有没有自己的设定：没有就是继承全局那套，界面要标出来
        own: !!pc.voice,
        speed: typeof pc.speed === "number" ? pc.speed : settings.voiceSpeed || 0,
        speedOwn: typeof pc.speed === "number",
        // 后端此刻真正在用的嗓子（全后端只有一个，五个角色轮流用）
        live: petState.voice || "",
      };
    })(),
    voices: EDGE_VOICES.map((v) => ({ id: v.id, label: v.label })),
    personas: GIRL_IDS.map((id) => {
      const pc = (settings.personaCfg || {})[id] || {};
      const af = memory.affinity(id);
      return {
        id,
        name: GIRL_LABELS[id].split("·")[0].trim(),
        note: GIRL_LABELS[id].split("·")[1] ? GIRL_LABELS[id].split("·")[1].trim() : "",
        // 这一位自己的账，给「六个人的账」那张表用
        aff: af.points,
        affLv: af.level,
        affName: af.levelName,
        // 立绘目录（/pet-assets/<dir>base.png）与「是不是控制台后加的」
        dir: GIRL_DIR[id] || id + "/",
        custom: !!GIRL_DIR[id] && GIRL_IDS.slice(0, 5).indexOf(id) < 0,
        // 每个人自己那一份体型（点谁调谁，互不影响）
        scale: scaleOf(id),
        onStage: getTroupe().indexOf(id) >= 0,
        host: settings.girlVer === id,
        // 这一位自己的大脑和嗓子；没单独配就显示全局那套（用 ~ 标出是继承来的）
        model: pc.model || (settings.modelCfg && settings.modelCfg.model) || "",
        modelOwn: !!pc.model,
        providerOwn: (pc.modelCfg && pc.modelCfg.provider) || "",
        voice: pc.voice || petState.voice || "",
        voiceOwn: !!pc.voice,
        // 自己的人设（空 = 用 conf.yaml 里那份，也就是主窗的）；只报字数，控制台不放开改
        systemLen: String(pc.system || "").length,
        // 这一位的建模：名字 + 是否真的就绪（没建模就只能在立绘这条线上）
        l2d: l2dModelOf(id),
        l2dOk: l2dReady(l2dModelOf(id)),
        // 这一位的 3D 模型
        vrm: vrmModelOf(id),
        vrmOk: vrmReady(vrmModelOf(id)),
      };
    }),
    troupe: getTroupe(), // 桌面上站着谁
    backendBusy: !!global.__backendRestarting,
    // 监控用的活指标：2 秒推一次，看板上是动的
    pulse: {
      uptime: Math.floor((Date.now() - APP_STARTED_AT) / 1000),
      rss: Math.round(mem.rss / 1048576),
      heap: Math.round(mem.heapUsed / 1048576),
      backendReady: !!serverReady,
      engine: petState.active || petState.engine || "-",
      voiceId: petState.voice || "",
      volc: !!petState.volc_ready,
      peers: companions ? companions.size : 0,
      troupeCount: getTroupe().length,
      voiceOn: !!voiceLive,
      relay: settings.relayToClient !== false,
      busy: !!global.__backendRestarting,
      ts: Date.now(),
    },
    // 整机实况：全站口径，跟「当前看的是谁」无关；控制台把它当画面下面多一个视图
    all: (() => {
      const db2 = memory.db();
      const turnsAll = db2.turns || [];
      const factsAll = db2.facts || [];
      const todayK = dayKey(Date.now());
      const bucket2 = {};
      const series2 = [];
      for (let i = 6; i >= 0; i--) {
        const d = new Date();
        d.setDate(d.getDate() - i);
        const k = dayKey(d.getTime());
        bucket2[k] = 0;
        series2.push({ day: k, label: k.slice(5).replace("-", "/"), n: 0 });
      }
      let todayN = 0;
      for (const t of turnsAll) {
        const k = dayKey(t.at || 0);
        if (k in bucket2) bucket2[k] += 1;
        if (k === todayK) todayN += 1;
      }
      for (const s of series2) s.n = bucket2[s.day];
      const tagMap2 = {};
      for (const f of factsAll) {
        const k2 = String(f.tag || "其他");
        tagMap2[k2] = (tagMap2[k2] || 0) + 1;
      }
      const tagStat2 = Object.keys(tagMap2).map((k) => ({ tag: k, n: tagMap2[k] })).sort((a, b) => b.n - a.n);
      return {
        turns: turnsAll.length,
        today: todayN,
        facts: factsAll.length,
        onStage: getTroupe().length,
        roster: GIRL_IDS.length,
        pool: Object.keys(personaPool).length,
        liveWho: lastPersonaLive ? lastPersonaLive.who : "",
        liveModel: lastPersonaLive ? String(lastPersonaLive.model || "") : "",
        series: series2,
        tagStat: tagStat2,
      };
    })(),
    // 干活：权限档位 / 派活表 / 工作锁 / 任务记录（控制台「任务与权限」页一屏看全）
    work: work.state(),
    apps: settings.apps || {},
    workspaces: WORKSPACE_IDS.map((id) => ({ id, label: (WORKSPACES[id] || {}).label || id })),
    paths: {
      memory: memory.file,
      settings: SETTINGS_FILE,
      logs: LOG_DIR,
      conf: path.join(REPO, "conf.yaml"),
      frames: FRAMES_DIR,
      assets: path.join(ROOT, "assets"),
    },
    // 控制台「新加一位」用的：谁是自己加的、立绘从哪来
    customGirls: (settings.customGirls || []).map((g) => ({ ...g })),
    builtinCount: 5,
    // 立绘的 http 前缀：控制台是 file:// 打开的，只能用绝对地址往后端取图
    assetBase: `http://127.0.0.1:${PORT}/pet-assets/`,
  };
}

function pushConsoleState() {
  if (!consoleWin || consoleWin.isDestroyed()) return;
  try {
    consoleWin.webContents.send("ctl:push", buildConsoleState());
  } catch (_) {}
}

// YAML 同一层级下同名 key 重复 = ruamel 直接抛 DuplicateKeyError，后端起不来。
// 这里按「缩进层级」维护一个键集合：某层已出现过的键再出现就丢掉。
// 只在同层的兄弟块里判重，不同 provider 段互不影响。
function dedupeYamlKeys(text) {
  const out = [];
  const stack = []; // [{ indent, keys:Set }]
  for (const line of text.split("\n")) {
    const m = line.match(/^([ \t]*)([A-Za-z_][\w-]*):/);
    if (!m) {
      out.push(line);
      continue;
    }
    const indent = m[1].length;
    while (stack.length && stack[stack.length - 1].indent > indent) stack.pop();
    let top = stack[stack.length - 1];
    if (!top || top.indent < indent) {
      top = { indent, keys: new Set() };
      stack.push(top);
    }
    const key = m[2];
    if (top.keys.has(key)) continue; // 重复键：留第一行，后面丢掉
    top.keys.add(key);
    out.push(line);
  }
  return out.join("\n");
}

// 改 conf.yaml 的 llm 段：只动 key: value 行，保留注释与其它配置
function writeLlmConf(cfg) {
  const confPath = path.join(REPO, "conf.yaml");
  let text = fs.readFileSync(confPath, "utf8");
  const provider = String(cfg.provider || "ollama_llm");
  // 1) 选中的 provider
  text = text.replace(/(\n\s*llm_provider:\s*)('[^']*'|"[^"]*"|\S+)/, `$1'${provider}'`);
  // 2) model / base_url / api key 落到对应 provider 段里
  const blockRe = new RegExp(`(\\n\\s{4,8}${provider}:\\n)([\\s\\S]*?)(?=\\n\\s{4,8}[a-z_]+_llm:\\n|\\n\\s{2}\\w|$)`);
  const m = text.match(blockRe);
  if (m) {
    let body = m[2];
    // 段内第一行就是 key（前面没有换行），老写法 /\n\s*key:/ 在这里匹配不到，
    // 于是每调一次就插入一行 —— 这就是 ollama_llm 段出现两个 base_url 的由来。
    const setKV = (src, key, val) => {
      if (val == null || val === "") return src;
      const re = new RegExp(`(^|\\n)([ \\t]*${key}:[ \\t]*)('[^']*'|"[^"]*"|[^\\n#]*)`);
      if (re.test(src)) return src.replace(re, (_a, lead, head) => `${lead}${head}'${val}'`);
      const first = src.split("\n")[0] || "";
      const ind = (first.match(/^([ \t]*)/) || [])[1] || "        ";
      return `${ind}${key}: '${val}'\n${src}`;
    };
    if (cfg.model) body = setKV(body, "model", cfg.model);
    if (cfg.base_url) body = setKV(body, "base_url", cfg.base_url);
    if (cfg.api_key) body = setKV(body, "llm_api_key", cfg.api_key);
    text = text.replace(m[0], m[1] + body);
  }
  // 3) 兜底去重：老版本可能已经把重复 key 写进过文件，顺手洗干净
  const before = text;
  text = dedupeYamlKeys(text);
  if (before !== text) logLine("[ctl] conf.yaml 有重复 key，已自动去重");
  fs.writeFileSync(confPath, text, "utf8");
  return provider;
}

async function restartBackendSoft() {
  if (global.__backendRestarting) return;
  global.__backendRestarting = true;
  try {
    killBackend();
    serverReady = false;
    await new Promise((r) => setTimeout(r, 1600));
    await ensureBackend();
    logLine("[ctl] 后端已按新配置重启");
  } catch (e) {
    logLine(`[ctl] 后端重启失败 ${e && e.message}`);
  } finally {
    global.__backendRestarting = false;
    pushConsoleState();
  }
}

// ---------------------------------------------------------------- 视图注入
// ---------------------------------------------------------------- 多角色：底座窗
// 五个角色平级：每个角色都该有一份完整的底座页面（自己的会话、自己的耳朵、自己的嗓子）。
// 星澜只是「名字叫通用」的那一个，不是别人的宿主。
// 下面这扇窗就是普通底座页面：独立 partition 隔离存储（16.3 实测同源 localStorage 会互相覆盖），
// 再注入我们那套立绘 / 状态条 / 字幕，最后按人切形象。
// 现在只当实验窗用（--persona-probe 起），确认没问题再替换 companion.html 那套自绘壳。
const basePersonaWins = new Map();

function createBasePersonaWindow(id) {
  if (GIRL_IDS.indexOf(id) < 0) return null;
  const old = basePersonaWins.get(id);
  if (old && !old.isDestroyed()) return old;
  const area = screen.getPrimaryDisplay().workArea;
  // 和主窗用同一套档位尺寸，五个角色看起来才是一家的
  const psize = petWindowSize(hostScale());
  grantPartition("persist:pet-" + id);
  const w = new BrowserWindow({
    x: area.x + 60,
    y: area.y + 60,
    width: psize.w,
    height: psize.h,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    skipTaskbar: true,
    alwaysOnTop: false,
    show: false,
    title: "AI桌宠 · " + id,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: "no-user-gesture-required",
      // 一个角色一份存储：同源共享会把 micOn / 会话 id 互相覆盖
      partition: "persist:pet-" + id,
    },
  });
  w.__girlId = id;
  w.webContents.on("page-title-updated", (e) => {
    e.preventDefault();
    w.setTitle("AI桌宠 · " + id);
  });
  // 麦必须先按住：底座页面一连上就推 start-mic，还会从 localStorage 读回上次的 micOn
  w.webContents.on("dom-ready", () => {
    w.webContents
      .executeJavaScript(
        "window.__dbVoiceOn=false; window.__dbMicWanted=false; window.__dbMicReal=false;" +
          "try{localStorage.setItem('micOn','false')}catch(e){} true",
        true
      )
      .catch(() => {})
      .then(() =>
        w.webContents.executeJavaScript(PET_WS_HOOK_SCRIPT, true).catch(() => {})
      );
  });
  w.webContents.on("did-finish-load", () => {
    injectBasePersona(w, id);
    setTimeout(() => {
      if (w && !w.isDestroyed()) w.showInactive();
    }, 800);
  });
  w.on("closed", () => {
    if (basePersonaWins.get(id) === w) basePersonaWins.delete(id);
    if (w.__statusTimer) clearInterval(w.__statusTimer);
  });
  // 状态条得有人推：主窗那条是主进程每 420 毫秒点一次，角色窗也得有同一个节拍，
  // 否则脚下永远空着（看着就像"这个人没在运行"）。
  w.__statusTimer = setInterval(() => {
    if (!w || w.isDestroyed()) return;
    w.webContents
      .executeJavaScript("window.__dbStatus && window.__dbStatus()", true)
      .catch(() => {});
  }, 400);
  basePersonaWins.set(id, w);
  w.loadURL(APP_URL);
  logLine(`[persona] 开底座窗 ${id} partition=persist:pet-${id}`);
  return w;
}

function injectBasePersona(w, id) {
  if (!w || w.isDestroyed()) return;
  // 用 <style> 标签塞样式，比 insertCSS 靠谱：SPA 首屏还没稳定时 insertCSS
  // 会落到旧文档上，看着"注入了却没效果"（角色窗一开始就是这样，底座 UI 全露）。
  try {
    const css = fs.readFileSync(path.join(__dirname, "pet.css"), "utf8");
    w.webContents
      .executeJavaScript(
        "(function(){var id='db-pet-css';var s=document.getElementById(id);" +
          "if(!s){s=document.createElement('style');s.id=id;}" +
          "s.textContent=" +
          JSON.stringify(css) +
          ";document.head.appendChild(s);return document.styleSheets.length})()",
        true
      )
      .catch((e) => logLine(`[persona] 塞样式失败 ${e && e.message}`));
  } catch (e) {
    logLine(`[persona] 读 pet.css 失败 ${e && e.message}`);
  }
  // 只注入「显出人来 + 状态条 + 字幕」这三样，菜单/任务卡/左侧栏先不接，
  // 免得一次把主窗那套全搬过来，坏在哪都分不清。
  // 2026-12-25 夜补：光有立绘不够，底座原生的聊天卡片/输入框/绿色「已连接」全露在外面。
  // 主窗是靠着 UX（拖动层）+ CHAT（自建输入条）这两段才盖干净的，所以这两段也上。
  const blocks = [
    ["ux", PET_UX_SCRIPT],
    ["girl", petGirlScript()],
    ["i18n", STATUS_I18N_SCRIPT],
    ["chat", PET_CHAT_SCRIPT],
    ["face", PET_FACE_SCRIPT],
    ["say", PET_SAY_SCRIPT],
  ];
  blocks.forEach(([tag, code]) => {
    w.webContents
      .executeJavaScript(code, true)
      .catch((e) => logLine(`[persona] 注入 ${tag} 失败 ${e && e.message}`));
  });
  setTimeout(() => {
    if (!w || w.isDestroyed()) return;
    w.webContents
      .executeJavaScript(
        `(function(){
          try { document.body.classList.add('db-mode-pet'); } catch (e) {}
          if (window.__dbGirl) {
            window.__dbGirl.setVersion(${JSON.stringify(id)});
            window.__dbGirl.setOn(true);
          }
          // 底座自己的 Live2D canvas 要按下去，不然立绘底下还站着一个原始模型
          Array.prototype.forEach.call(document.querySelectorAll('canvas'), function (c) {
            if (c.id === 'db-girl-canvas') return;
            c.style.opacity = '0';
            c.style.pointerEvents = 'none';
          });
          // 原生 UI 里这几块在桌宠版式下不该露：顶部标题条、连接状态、聊天卡片、输入区
          document.body.classList.add('db-say-off');
          try { window.__dbMicTag && window.__dbMicTag(true); } catch (e) {}
          // 桌宠版式只留自绘层：底座的整套应用外壳（标题条 / 已连接 / 聊天卡片 / 输入区）
          // 按结构一次性按掉。hash 类名每版都变，不能拿类名当选择器；
          // 用「#root 的直接子元素里，id 不是 db- 开头的」这条结构规则，稳。
          try {
            var keep = function (el) {
              var id = el.id || '';
              if (id.indexOf('db-') === 0) return true;
              if (id === 'root') return true;
              var tag = (el.tagName || '').toLowerCase();
              return tag === 'script' || tag === 'style' || tag === 'link';
            };
            var root = document.getElementById('root');
            if (root) {
              Array.prototype.forEach.call(root.children, function (c) {
                if (keep(c)) return;
                var hasGirl = c.querySelector && c.querySelector('#db-girl, #db-say, #db-mictag');
                if (hasGirl) return;
                c.style.setProperty('display', 'none', 'important');
              });
            }
            Array.prototype.forEach.call(document.body.children, function (c) {
              if (keep(c)) return;
              var hasGirl = c.querySelector && c.querySelector('#db-girl, #db-say, #db-mictag');
              if (hasGirl) return;
              c.style.setProperty('display', 'none', 'important');
            });
          } catch (e) {}
          return true;
        })()`,
        true
      )
      .catch((e) => logLine(`[persona] 切形象失败 ${e && e.message}`));
  }, 900);
}

// ---------------------------------------------------------------- 多角色：影子耳朵
// 现在上场的同伴是 companion.html 自绘的（立绘/菜单/拖动都齐），但它只是一张网页，
// 没有底座的 VAD、没有麦克风、没有 TTS —— 所以"豆包只能对话不能听"。
// 要在不动这层 UI 的前提下让每个角色真的能听能说，就给她配一只看不见的底座窗：
// 后台加载同一个 APP_URL，自己开麦、自己收字、自己出声；立绘和菜单继续归 companion.html。
// 关掉这只耳朵 = 这个角色不再听（用户要的"麦克风关了就少一只耳朵"）。
const shadowEars = new Map();

// 独立 partition = 独立 session，主窗那套「一律允许」只设在 defaultSession 上，
// 所以角色窗/耳朵窗里 getUserMedia 会被直接拒，VAD 永远起不来（--ear-probe 就踩了这个）。
function grantPartition(part) {
  try {
    const s = session.fromPartition(part);
    s.setPermissionRequestHandler((_wc, _p, cb) => cb(true));
    s.setPermissionCheckHandler(() => true);
    return s;
  } catch (e) {
    logLine(`[session] ${part} 权限设置失败 ${e && e.message}`);
    return null;
  }
}

function createShadowEar(id, opts) {
  if (GIRL_IDS.indexOf(id) < 0) return null;
  const old = shadowEars.get(id);
  if (old && !old.isDestroyed()) return old;
  const wantMic = !(opts && opts.mic === false);
  grantPartition("persist:pet-ear-" + id);
  const w = new BrowserWindow({
    // 不能 show:false：不可见窗口的音频/定时器会被 Chromium 收着跑，VAD 起不来。
    // 放在屏幕右下角、不透明度 0、鼠标全穿透 —— 看不见也点不到，但它是"真的在跑"。
    x: 40,
    y: 40,
    width: 420,
    height: 560,
    show: true,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    skipTaskbar: true,
    focusable: false,
    title: "ear-" + id,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
      autoplayPolicy: "no-user-gesture-required",
      partition: "persist:pet-ear-" + id,
    },
  });
  w.__girlId = id;
  w.__wantMic = wantMic;
  try {
    w.setOpacity(0);
    w.setIgnoreMouseEvents(true, { forward: false });
    w.setAudioMuted(false);
  } catch (_) {}
  w.webContents.on("dom-ready", () => {
    const on = wantMic ? "true" : "false";
    // 只设「想不想开麦」的旗子，不去写 localStorage.micOn —— 那是前端自己的账，
    // 一改就与它的 state 错位，之后每次切换都会反着走。
    w.webContents
      .executeJavaScript(
        `window.__dbVoiceOn=${on}; window.__dbMicWanted=${on}; window.__dbMicReal=${on}; true`,
        true
      )
      .catch(() => {})
      .then(() => w.webContents.executeJavaScript(PET_WS_HOOK_SCRIPT, true).catch(() => {}));
  });
  w.webContents.on("did-finish-load", () => {
    logLine(`[ear] ${id} 底座页已加载 wantMic=${wantMic}`);
    // 底座前端的 mic-toggle 监听挂在 useIpcHandlers 里，条件之一是 mode === "pet"。
    // 新开的一页默认是 "window"，监听根本没注册 —— 发什么都是白发。先把它推进 pet 模式。
    try {
      w.webContents.send("mode-changed", "pet");
      logLine(`[ear] ${id} 已切 pet 模式（mic-toggle 监听才会注册）`);
    } catch (_) {}
    if (wantMic) setTimeout(() => ensureEarMic(id).catch(() => {}), 1500);
  });
  w.webContents.on("closed", () => {
    if (shadowEars.get(id) === w) shadowEars.delete(id);
    if (w.__statusTimer) clearInterval(w.__statusTimer);
  });
  // 耳朵窗里前端到底做了什么，主窗那套过滤日志在这里全被吞掉了，
  // 只留麦克风/音频相关的行 —— 「投了消息没反应」必须看见它自己的输出才判得出来。
  w.webContents.on("console-message", (...args) => {
    const d = args[1] && typeof args[1] === "object" ? args[1] : null;
    const msg = d ? d.message : args[2];
    if (typeof msg !== "string") return;
    if (!/microphone|VAD|mic|Mic|audio|Audio|permission|Permission|Error|error|失败|denied|NotAllowed/.test(msg)) return;
    logLine(`[earc ${id}] ${msg.slice(0, 500)}`);
  });
  shadowEars.set(id, w);
  w.loadURL(APP_URL);
  logLine(`[ear] 开影子耳朵 ${id} partition=persist:pet-ear-${id} mic=${wantMic}`);
  return w;
}

function closeShadowEar(id) {
  const w = shadowEars.get(id);
  if (w && !w.isDestroyed()) w.destroy();
  shadowEars.delete(id);
}

// 给某只耳朵切一下麦。前端 mic-toggle 是纯切换（看它自己的 micOn state），
// 不认命令字、也不认我们改 localStorage —— 只能「读账 → 方向不对就切 → 再看」。
function earToggle(id) {
  const w = shadowEars.get(id);
  if (!w || w.isDestroyed()) return false;
  try {
    w.webContents.send("mic-toggle", "mobile");
    return true;
  } catch (e) {
    return false;
  }
}

// 把耳朵开成「真在收声」。
// 每轮先看账（localStorage.micOn 就是前端 micOn 的真实值，它用 useLocalStorage 双向同步）：
//   账=关 → 切一次（这就把它打开了）
//   账=开但 VAD 没起 → 切两次（关→开），把采集从哑巴状态里拽出来
// 最多六轮，每轮之间给底座 2~3 秒建采集 + worklet。
async function ensureEarMic(id, tries) {
  const n = tries || 0;
  const w = shadowEars.get(id);
  if (!w || w.isDestroyed()) return false;
  const st = await earState(id);
  if (st && st.vad) {
    logLine(`[ear] ${id} VAD 已起（第 ${n} 次检查）`);
    return true;
  }
  if (n >= 6) {
    logLine(`[ear] ${id} VAD 始终没起，最后状态 ${JSON.stringify(st)}`);
    return false;
  }
  const on = !!(st && st.lsMic === "true");
  if (!on) {
    earToggle(id);
    logLine(`[ear] ${id} 第 ${n + 1} 次：账=关 → 切一次开`);
    await new Promise((res) => setTimeout(res, 2000));
  } else {
    earToggle(id);
    await new Promise((res) => setTimeout(res, 700));
    earToggle(id);
    logLine(`[ear] ${id} 第 ${n + 1} 次：账=开但 VAD 没起 → 关再开`);
    await new Promise((res) => setTimeout(res, 3000));
  }
  return ensureEarMic(id, n + 1);
}

// 一只耳朵到底有没有真在听：VAD 起没起、麦真开没开、页面往后端发了什么
async function earState(id) {
  const w = shadowEars.get(id);
  if (!w || w.isDestroyed()) return { none: true };
  try {
    const r = await w.webContents.executeJavaScript(
      `JSON.stringify({
        vad: !!window.__dbVadOn,
        micReal: window.__dbMicReal === true,
        voiceOn: window.__dbVoiceOn === true,
        lsMic: (function(){try{return localStorage.getItem('micOn')}catch(e){return 'ERR'}})(),
        ws: (function(){try{return window.__dbWsSent?Object.keys(window.__dbWsSent).join(','):'none'}catch(e){return 'ERR'}})(),
        say: (function(){var e=document.getElementById('db-say');return e?String(e.textContent||'').slice(0,40):'none'})()
      })`,
      true
    );
    return JSON.parse(r);
  } catch (e) {
    return { err: e && e.message };
  }
}

// 耳朵到底能不能拿到麦克风：窗口可见性 + 真调一次 getUserMedia。
// 「投了 start-mic 返回 ok、VAD 却不起」必须先分清是设备/权限被拒，还是前端逻辑没走。
async function earDiag(id) {
  const w = shadowEars.get(id);
  if (!w || w.isDestroyed()) return { none: true };
  try {
    const r = await w.webContents.executeJavaScript(
      `(async function(){
        var out = { vis: document.visibilityState, hidden: document.hidden === true };
        try {
          var st = await navigator.mediaDevices.getUserMedia({ audio: true });
          out.gum = 'ok';
          out.tracks = st.getAudioTracks().length;
          st.getTracks().forEach(function (t) { try { t.stop(); } catch (e) {} });
        } catch (e) { out.gum = 'err:' + (e && e.name) + ':' + String(e && e.message).slice(0, 60); }
        try {
          var p = await navigator.permissions.query({ name: 'microphone' });
          out.perm = p.state;
        } catch (e) { out.perm = 'q-err'; }
        out.wsMsg = typeof window.__dbWsMsg;
        return JSON.stringify(out);
      })()`,
      true
    );
    return JSON.parse(r);
  } catch (e) {
    return { err: e && e.message };
  }
}

function injectView() {  if (!win || win.isDestroyed()) return;
  try {
    const css = fs.readFileSync(path.join(__dirname, "pet.css"), "utf8");
    win.webContents.insertCSS(css).catch(() => {});
  } catch (e) {
    logLine(`读取 pet.css 失败：${e}`);
  }
  win.webContents
    .executeJavaScript(PET_MENU_SCRIPT, true)
    .catch((e) => logLine(`注入自绘菜单失败：${e}`));
  win.webContents
    .executeJavaScript(PET_UX_SCRIPT, true)
    .catch((e) => logLine(`注入桌宠交互失败：${e}`));
  win.webContents
    .executeJavaScript(petGirlScript(), true)
    .catch((e) => logLine(`注入桌宠形象层失败：${e}`));
  // 3D 形象层（VRM + three）：单独一个文件，能单独 node --check，不用塞进模板字符串
  try {
    const vrmJs = fs.readFileSync(path.join(__dirname, "vrm3d.js"), "utf8");
    win.webContents
      .executeJavaScript(vrmJs, true)
      .catch((e) => logLine(`注入 3D 形象层失败：${e}`));
  } catch (e) {
    logLine(`读取 vrm3d.js 失败：${e}`);
  }
  // 完整面板的左侧窄栏单独放文件里，改样式/结构不必动主进程
  try {
    const sideJs = fs.readFileSync(path.join(__dirname, "side.js"), "utf8");
    win.webContents
      .executeJavaScript(sideJs, true)
      .catch((e) => logLine(`注入左侧窄栏失败：${e}`));
  } catch (e) {
    logLine(`读取 side.js 失败：${e}`);
  }
  setTimeout(() => applyAvatar(settings.avatar), 1200);
  win.webContents
    .executeJavaScript(STATUS_I18N_SCRIPT, true)
    .catch((e) => logLine(`注入状态中文化失败：${e}`));
  win.webContents
    .executeJavaScript(PET_CHAT_SCRIPT, true)
    .catch((e) => logLine(`注入文字聊天失败：${e}`));
  win.webContents
    .executeJavaScript(PET_FACE_SCRIPT, true)
    .catch((e) => logLine(`注入消息头像失败：${e}`));
  win.webContents
    .executeJavaScript(PET_ERR_TIP, true)
    .catch((e) => logLine(`注入报错中文提示失败：${e}`));
  win.webContents
    .executeJavaScript(PET_SAY_SCRIPT, true)
    .catch((e) => logLine(`注入对话字幕失败：${e}`));
  win.webContents
    .executeJavaScript(PET_TASK_SCRIPT, true)
    .catch((e) => logLine(`注入任务小卡失败：${e}`));
  setTimeout(() => {
    if (settings.sayBubble === false) {
      win.webContents
        .executeJavaScript(`document.body.classList.add('db-say-off')`, true)
        .catch(() => {});
    }
  }, 1500);
  // 版式分流：完整面板下要收起整屏拖动层、把人物缩小靠边，否则左侧栏点不动
  setTimeout(() => {
    applyModeClass(settings.mode);
    if (settings.mode === "window") fillWorkArea();
    win.webContents
      .executeJavaScript(`window.__dbRelay = ${settings.relayToClient !== false ? "true" : "false"}`, true)
      .catch(() => {});
  }, 1500);
  // 输入条默认收起，要用时菜单 / Alt+I / 右下角圆钮随时展开
  // 2026-12-25：启动时展开还是收起，改由控制台的 startChatBar 决定（默认收起）
  setTimeout(() => {
    win.webContents
      .executeJavaScript(`(window.__dbChatBar && window.__dbChatBar(${settings.startChatBar === true}))`, true)
      .catch(() => {});
    if (settings.statusBubble === false) {
      win.webContents
        .executeJavaScript(`document.body.classList.add('db-bubble-off')`, true)
        .catch(() => {});
    }
    // 启动默认「语音关」：运行时的开关也得按下去，否则菜单亮着「语音开」、麦却是关的
    if (!settings.startVoice && (voiceLive || settings.voiceOn)) {
      voiceLive = false;
      settings.voiceOn = false;
      saveSettings();
    }
    // 语音到底出不出声只认麦克风开关；顺便把亲密度徽章挂上去
    win.webContents
      .executeJavaScript(
        `window.__dbVoiceOn = ${voiceLive ? "true" : "false"}; window.__dbMicReal = ${voiceLive ? "true" : "false"}; true`,
        true
      )
      .catch(() => {});
    // Chromium 层也同步静音：麦克风没开就一个音都不出
    try {
      win.webContents.setAudioMuted(!voiceLive);
      logLine(`[voice] voiceOn=${voiceLive} muted=${win.webContents.isAudioMuted()}`);
    } catch (_) {}
    // 启动默认关麦：底座页面自己会从 localStorage 把上次的 micOn=true 读回来开麦，
    // 光拦消息不够。VAD 加载完（约 3～5 秒）之后页面才真把麦克风放开，
    // 所以补刀得打好几次：1.2 秒抹记忆标志，4 秒和 8 秒各再抓一次真起来的 VAD。
    if (!settings.startVoice) [1200, 4000, 8000].forEach((d) => setTimeout(forceMicOffAtBoot, d));
    applyAffinityBadge();
    // 气泡停留时长（0 = 常驻），页面刷新后要重新告诉它
    applyBubbleSec();
    // 「在听」小标跟着页面走：页面刷新后 __dbMicTag 没了，得重新推
    // （脚本可能还没注入完，所以 0.9 秒后再兜一次）
    if (win && !win.isDestroyed()) {
      const pushMicTag = () =>
        win.webContents
          .executeJavaScript(`window.__dbMicTag ? window.__dbMicTag(${settings.micTag !== false}) : false`, true)
          .catch(() => {});
      pushMicTag();
      setTimeout(pushMicTag, 900);
      // 语音链路体检：每 4 秒看一眼「页面向后端发了哪些消息」，
      // 有增量就落一行日志。对着麦说话没反应时，看这一行就能分清三种情况：
      //   没有 mic-audio-data  → 麦克风根本没采到音（权限/设备）
      //   有 data 没有 mic-audio-end → 声音上去了但断句没触发（底座 micOn 状态没同步）
      //   有 end 没有 transcribe → 后端 ASR 没出字
      let wsLast = {};
      let wsTimer = setInterval(async () => {
        if (!win || win.isDestroyed()) return;
        let cur = null;
        try {
          cur = await win.webContents.executeJavaScript(
            `JSON.stringify(window.__dbWsSent || {})`,
            true
          );
        } catch (_) {
          return;
        }
        let obj = {};
        try { obj = JSON.parse(cur || "{}") || {}; } catch (_) { return; }
        const diff = [];
        Object.keys(obj).forEach((k) => {
          const d = (obj[k] || 0) - (wsLast[k] || 0);
          if (d > 0) diff.push(k + "+" + d);
        });
        wsLast = obj;
        if (diff.length) logLine("[ws] send " + diff.join(" "));
      }, 4000);
      if (win && win.once) win.once("closed", () => clearInterval(wsTimer));
    }
    // 调参：耳朵阈值、我这句话停留…… 页面刷新后也得重新灌一遍
    try {
      applyTuneLive();
    } catch (_) {}
    // 耳朵：启动时麦克风就是开着的（voiceOn 记住的是上次），也得跟着开
    applyEar();
    // 启动自检：语音开着就得真在收声，别出现「开关亮着、说话没反应」的哑巴状态。
    // 反过来也一样：启动默认「语音关」的时候，麦克风就该是关的，别再自作聪明帮她按一下。
    if (settings.startVoice) {
      setTimeout(async () => {
        const ok = await ensureMic("启动自检");
        if (!ok && win && !win.isDestroyed()) petToast("麦克风没打开，帮你按了一下");
      }, 10000);
    } else {
      logLine("[mic] 启动默认关：跳过麦克风自检");
    }
  }, 1500);

  // 记录 DOM 结构，方便后续精修 pet.css
  // 除了 --dump-dom，完整面板第一次渲染稳下来后也自动存一份 logs/dom-live.json：
  // 底座那排原生按钮的类名每次升级都可能变，靠这份快照才能精准处理，不必瞎猜选择器。
  if (process.argv.includes("--dump-dom") || settings.domSnapshot !== false) {
    setTimeout(async () => {
      try {
        const dump = await win.webContents.executeJavaScript(
          `(() => {
             const walk = (el, depth) => {
               if (depth > 6 || !el) return [];
               const kids = [...el.children];
               const rect = el.getBoundingClientRect();
               return [{
                 tag: el.tagName.toLowerCase(),
                 id: el.id || undefined,
                 cls: (el.className && typeof el.className === 'string') ? el.className.slice(0, 80) : undefined,
                 rect: [Math.round(rect.x), Math.round(rect.y), Math.round(rect.width), Math.round(rect.height)],
                 children: kids.flatMap(k => walk(k, depth + 1)),
               }];
             };
             return JSON.stringify(walk(document.body, 0), null, 1);
           })()`
        );
        const name = process.argv.includes("--dump-dom") ? "dom-dump.json" : "dom-live.json";
        fs.writeFileSync(path.join(LOG_DIR, name), dump, "utf8");
        logLine(`DOM 结构已导出到 logs/${name}`);
      } catch (e) {
        logLine(`导出 DOM 失败：${e}`);
      }
    }, 6000);
  }
}

// 桌宠窗口里的文字聊天。
// 前端原生输入行被 pet 模式的容器裁掉了（祖先带 transform + overflow:hidden，
// 顶出来也不稳，React 一重渲染就打回原形）。所以这里自建一条底部输入条挂在 body 上，
// 发送时把文字写进原生 input 再派发 Enter —— 完全走前端自己的发送逻辑，不改协议。
// 完整面板里聊天消息左边那个小圆头像。
// 底座原生渲染的是 <img alt="avatar" src="/avatars/<角色卡里的图>">，也就是最初版那张，
// 换哪个形象都是它。这里把 src 换成本形象的 face.png（scripts/make-faces.py 从立绘裁的脸），
// 并用 MutationObserver 跟着新消息走 —— 不改前端包，也不动后端配置。
const PET_FACE_SCRIPT = `
(() => {
  if (window.__dbFace) { window.__dbFace.sync(); return true; }

  const curVer = () => {
    try {
      if (window.__dbGirl && window.__dbGirl.version) return window.__dbGirl.version() || 'xinglan';
    } catch (e) {}
    return window.__dbFaceVer || 'xinglan';
  };

  const srcOf = (id) => '/pet-assets/' + id + '/face.png';

  const fixOne = (img) => {
    if (!img || img.tagName !== 'IMG') return;
    const alt = String(img.getAttribute('alt') || '').toLowerCase();
    const src = String(img.getAttribute('src') || '');
    // 只认角色头像：底座的 AI 消息头像就是 alt="avatar"、src 指向 /avatars/
    const isChar = alt === 'avatar' || src.indexOf('/avatars/') >= 0;
    if (!isChar) return;
    const id = curVer();
    if (img.dataset.dbFace === id) return;
    img.dataset.dbFace = id;
    img.style.width = '100%';
    img.style.height = '100%';
    img.style.objectFit = 'cover';
    img.style.objectPosition = '50% 50%';
    img.style.borderRadius = '50%';
    const p = img.parentElement;
    if (p) {
      try { p.style.overflow = 'hidden'; p.style.borderRadius = '50%'; } catch (e) {}
    }
    // 别让它加载失败时退回"字母头像"
    img.onerror = function () { try { img.style.background = 'rgba(168,140,255,.22)'; } catch (e) {} };
    img.src = srcOf(id) + '?v=' + Date.now();
    try { console.log('[face] ' + alt + ' -> ' + id); } catch (e) {}
  };

  const scan = () => {
    try {
      Array.prototype.forEach.call(document.querySelectorAll('img[alt="avatar"], img[src*="/avatars/"]'), fixOne);
    } catch (e) {}
  };

  const norm = () => {
    // 顺手把角色卡头像那种"字母底"也压掉：替不掉的（比如用户自己的头像）不动
    scan();
  };

  window.__dbFace = {
    sync: function (v) { if (v) window.__dbFaceVer = v; norm(); },
    ver: curVer,
  };

  if (!window.__dbFaceObs) {
    window.__dbFaceObs = new MutationObserver(function (muts) {
      let hasImg = false;
      for (let i = 0; i < muts.length; i++) {
        const t = muts[i].target;
        if (!t || !t.querySelectorAll) continue;
        if (t.tagName === 'IMG' || t.querySelector('img')) { hasImg = true; break; }
      }
      if (hasImg) scan();
    });
    window.__dbFaceObs.observe(document.body, { childList: true, subtree: true });
  }

  scan();
  // 首屏是懒渲染，隔一会儿再补两遍
  setTimeout(scan, 800);
  setTimeout(scan, 2600);
  return true;
})();
`;

// 面板里那条英文报错（Error calling the chat endpoint: Connection error...）对用户没用。
// 不去动前端逻辑，只在它出现的位置补一条中文提示，告诉他下一步点哪儿。
const PET_ERR_TIP = `
(() => {
  if (window.__dbErrTip) return true;
  const KEY = 'Error calling the chat endpoint';
  const cn = '连不上对话模型。走客户端接力时不用管这条；想用本机模型，先在控制台「回答路线」里选 B 云端 API 填 Key，或把本机 Ollama 起来。';
  let last = 0;

  const tipify = () => {
    const now = Date.now();
    if (now - last < 900) return;
    last = now;
    const nodes = document.querySelectorAll('div, p, span');
    for (let i = 0; i < nodes.length; i++) {
      const el = nodes[i];
      if (el.dataset && el.dataset.dbErrTip) continue;
      if (el.children.length > 0) continue;
      const t = el.textContent || '';
      if (t.indexOf(KEY) < 0) continue;
      el.dataset.dbErrTip = '1';
      const tip = document.createElement('div');
      tip.textContent = cn;
      tip.style.cssText =
        'margin-top:6px;padding:6px 9px;border-radius:9px;font-size:11px;line-height:1.55;' +
        'color:#ffe6c4;background:rgba(255,170,80,.12);border:1px solid rgba(255,170,80,.32);';
      el.appendChild(tip);
      el.style.color = 'rgba(255,150,150,.62)';
      el.style.fontSize = '10.5px';
    }
  };

  window.__dbErrTip = { run: tipify };
  if (!window.__dbErrObs) {
    window.__dbErrObs = new MutationObserver(tipify);
    window.__dbErrObs.observe(document.body, { childList: true, subtree: true });
  }
  setTimeout(tipify, 2000);
  return true;
})();
`;

const PET_CHAT_SCRIPT = `
(() => {
  if (window.__dbChat) return true;
  window.__dbChat = true;

  const say = (m) => {
    try { console.warn('[chat] ' + m); } catch (_) {}
  };

  const pick = () => {
    const cands = Array.from(document.querySelectorAll('input.chakra-input'));
    if (cands.length) {
      const byHint = cands.find((e) =>
        /输入|说|聊|问|type|message|chat|send/i.test(e.getAttribute('placeholder') || '')
      );
      return byHint || cands[0];
    }
    const areas = Array.from(document.querySelectorAll('textarea'));
    return areas.find((e) => /输入|说|聊|问/i.test(e.getAttribute('placeholder') || '')) || areas[0] || null;
  };

  const fireEnter = (el) => {
    const opt = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
    el.dispatchEvent(new KeyboardEvent('keydown', opt));
    el.dispatchEvent(new KeyboardEvent('keypress', opt));
    el.dispatchEvent(new KeyboardEvent('keyup', opt));
  };

  // 打字这条路必须和语音走同一个总入口（dbBridge.route → routeUserText）：
  // 塞进底座原生输入框再回车的老写法会被底座自己发成一条 text-input，
  // 主进程的接活判定根本轮不到，「喊星澜写个文档」就被当成聊天扔给模型了。
  const sendText = (text) => {
    const raw = String(text == null ? '' : text).trim();
    if (!raw) return false;
    if (window.dbBridge && window.dbBridge.route) {
      try {
        window.dbBridge.route(raw, false);
        say('已发送：' + String(raw).slice(0, 24));
        return true;
      } catch (_) {}
    }
    // 兜底（桥没注入时）：塞进底座原生输入框，让它自己发
    const el = pick();
    if (!el) {
      say('没有找到原生输入框，发不出去');
      return false;
    }
    const proto = el.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
    const desc = Object.getOwnPropertyDescriptor(proto, 'value');
    if (desc && desc.set) desc.set.call(el, text);
    else el.value = text;
    el.dispatchEvent(new Event('input', { bubbles: true }));
    try { el.focus(); } catch (_) {}
    fireEnter(el);
    say('已发送：' + String(text).slice(0, 24) + '（原生框 placeholder=' + (el.getAttribute('placeholder') || '-') + '）');
    return true;
  };
  window.__dbChatSend = sendText;

  const build = () => {
    // 右下角那个圆形对话气泡（💬）不要了：想说话双击人物进完整面板，
    // 比一个飘在人物旁边的圆钮干净。输入条本身留着（Alt+I 还能叫出来），
    // 但默认收起，不再自己冒出来。
    const oldTg = document.getElementById('db-chat-toggle');
    if (oldTg && oldTg.parentNode) oldTg.parentNode.removeChild(oldTg);
    if (window.__dbChatVisible === undefined) window.__dbChatVisible = false;
    if (document.getElementById('db-chat')) return;
    const bar = document.createElement('div');
    bar.id = 'db-chat';
    const inp = document.createElement('input');
    inp.id = 'db-chat-input';
    inp.type = 'text';
    inp.placeholder = '跟她说点什么，回车发送';
    const btn = document.createElement('button');
    btn.id = 'db-chat-send';
    btn.type = 'button';
    btn.textContent = '发送';
    const close = document.createElement('button');
    close.id = 'db-chat-close';
    close.type = 'button';
    close.title = '收起输入框';
    close.textContent = '×';
    close.addEventListener('click', (e) => {
      e.stopPropagation();
      window.__dbChatBar(false);
    });
    const go = () => {
      const v = inp.value.trim();
      if (!v) return;
      if (sendText(v)) inp.value = '';
    };
    inp.addEventListener('keydown', (e) => {
      if (e.key === 'Enter' && !e.isComposing) {
        e.preventDefault();
        e.stopPropagation();
        go();
      }
    });
    btn.addEventListener('click', go);
    bar.appendChild(inp);
    bar.appendChild(btn);
    bar.appendChild(close);
    // 重建时保持当前收起/展开状态，否则 3 秒一次的重建会把收起的输入条又亮出来
    if (window.__dbChatVisible === false) bar.classList.add('db-hidden');
    document.body.appendChild(bar);
    try { document.body.classList.toggle('db-chat-open', window.__dbChatVisible !== false); } catch (_) {}
    say('自建输入条已就位，原生输入框=' + (pick() ? '有' : '无'));
  };

  // 输入条显示/收起（菜单、Alt+I、右上角小叉都走这里；圆钮已下线）
  window.__dbChatBar = (show) => {
    window.__dbChatVisible = !!show;
    const bar = document.getElementById('db-chat');
    if (bar) bar.classList.toggle('db-hidden', !show);
    // 字幕气泡据此决定贴在输入条上方还是贴底
    try { document.body.classList.toggle('db-chat-open', !!show); } catch (_) {}
    return window.__dbChatVisible;
  };

  build();
  window.__dbChatBar(window.__dbChatVisible === true);
  setInterval(build, 3000);
  return true;
})()
`;

// ---------------------------------------------------------------- 对话字幕
// 这套东西要抓的是前端和后端之间的 WebSocket 流量：
//   服务端 → 前端  user-input-transcription  我说话被 ASR 成什么
//   服务端 → 前端  full-text                 她回的那句话
// 必须在 dom-ready 就挂上（前端一连 ws 就要被包到），所以单独一段、单独注入时机。
const PET_WS_HOOK_SCRIPT = `
(() => {
  if (window.__dbWsHook) return true;
  window.__dbWsHook = true;
  window.__dbSayQueue = window.__dbSayQueue || [];
  const SKIP = /^(connection established|thinking\\.*\\.*|ai wants to speak something\\.*\\.*|conversation-chain-start|conversation-chain-end|microphone|start-mic|stop-mic)$/i;
  const push = (kind, text) => {
    if (!text || typeof text !== 'string') return;
    const t = text.replace(/\\s+/g, ' ').trim();
    if (!t || SKIP.test(t)) return;
    const q = window.__dbSayQueue;
    // 同一条只留一份（partial-text 会重复刷同句）
    if (q.length && q[q.length - 1].text === t && q[q.length - 1].kind === kind) return;
    q.push({ kind, text: t, at: Date.now() });
    if (q.length > 30) q.splice(0, q.length - 30);
  };
  const parse = (raw) => {
    let d;
    try { d = JSON.parse(raw); } catch (_) { return; }
    if (!d || typeof d !== 'object') return;
    if (typeof d.text !== 'string') return;
    if (d.type === 'user-input-transcription') {
      // 只留一份备查，不进气泡队列：
      // 「我这句话」统一由主进程 showSay 决定落在谁脚下，两边都推会显示两遍
      window.__dbLastAsr = d.text;
      window.__dbLastAsrAt = Date.now();
      // 打一行「到底听清没有」：这是判断 ASR 通不通最直接的证据
      console.warn('[db] 听清你说=' + String(d.text).slice(0, 60));
      // 语音这条路不走 text-input（后端自己转写、自己跑模型），主进程收不到我那句话。
      // 单独报一条过去，不然界面上永远看不到「我刚才说了什么」。
      try {
        if (window.dbBridge && window.dbBridge.heard) window.dbBridge.heard(d.text);
      } catch (e) {}
    }
    else if (d.type === 'full-text') push('ai', d.text);
  };
  // 双线对话的统一入口。
  // 前端把「用户说的话」包成 text-input 往后端发，我们一律先截下来交给主进程路由：
  //   relay 开 → 递给官方客户端（后端既不调 LLM 也不合成 TTS）
  //   命中本地动作/记忆指令 → 桌宠自己办（挥手、开客户端、记事）
  //   都不是 → 主进程再把这句原样塞回后端，走本地/配置的模型
  // 这样「麦克风关着却莫名其妙在说话」这类串线就不存在了。
  if (typeof window.__dbRelay !== 'boolean') window.__dbRelay = true;
  const takeInput = (d) => {
    if (!d || typeof d !== 'object') return false;
    if (d.type !== 'text-input' || typeof d.text !== 'string' || !d.text.trim()) return false;
    const t = d.text.trim();
    // 这句是「说出来的」还是「打出来的」？ASR 命中时会先推一条 user-input-transcription，
    // 只要这两三秒内有过 ASR 结果就当语音（不比对文本：ASR 加个标点或改个词就比不上，
    // 那样会白白吞掉「我说的」气泡）。打字不会伴随 transcription，所以不会误判。
    let fromVoice = false;
    try {
      const asr = String(window.__dbLastAsr || '').trim();
      const age = Date.now() - Number(window.__dbLastAsrAt || 0);
      if (asr && age < 3500) {
        fromVoice = true;
        window.__dbLastAsr = '';
      }
    } catch (_) {}
    // 有路由就走路由：我这句话由主进程统一显示在「被问那位」脚下，
    // 这里不再塞队列 —— 塞了主窗和同伴窗会各显示一份，像说了两遍。
    if (window.dbBridge && window.dbBridge.route) {
      try { window.dbBridge.route(t, fromVoice); } catch (_) {}
      return true;
    }
    const q = window.__dbSayQueue || (window.__dbSayQueue = []);
    if (!(q.length && q[q.length - 1].kind === 'me' && q[q.length - 1].text === t)) {
      q.push({ kind: 'me', text: t, at: Date.now() });
    }
    if (window.__dbRelay && window.dbBridge && window.dbBridge.toWorkspace) {
      try { window.dbBridge.toWorkspace(t); } catch (_) {}
      return true;
    }
    return false;
  };

  // 底座会把每句回复合成音频塞给前端播放；麦克风没开就一律静音。
  // 早期只拦 blob:/data:audio，可 TTS 也有 http 音频流的形态，用户就听到「麦关着还在说话」。
  // 现在不拦 play（免得卡住底座的播放队列），而是把 audio 元素本身静音。
  try {
    const P = window.HTMLMediaElement && window.HTMLMediaElement.prototype;
    if (P && P.play && !P.__dbPatched) {
      const rawPlay = P.play;
      P.play = function () {
        try {
          this.muted = !window.__dbVoiceOn;
        } catch (_) {}
        return rawPlay.apply(this, arguments);
      };
      P.__dbPatched = true;
    }
  } catch (_) {}

  // 麦到底开没开：前端把 micOn 记在 localStorage 里，变了就打一行。
  // 「开关亮着、麦没开」这种哑巴状态光看界面根本看不出来，只能靠日志。
  try {
    let lastMic = null;
    setInterval(() => {
      let v = null;
      try { v = localStorage.getItem('micOn'); } catch (_) {}
      if (v !== lastMic) {
        lastMic = v;
        console.warn('[db] 麦=' + (v === 'true' ? '已开' : '没开') + (window.__dbVoiceOn ? ' · 语音是开着的' : ' · 语音关着'));
      }
    }, 1500);
  } catch (_) {}
  // 底座自己的 VAD 才是真正决定「有没有在录音」的那一层。
  // 它启动时可能是 'Initializing VAD'（走按钮那条路），也可能是 '[VAD] Loading VAD...' /
  // '[VAD] initializing worklet'（后端 start-mic 那条路）—— 两种都得认，
  // 否则自动开麦时外壳会误以为没开，白按一下把人关掉再开。
  // micOn 只是记账，页面刷新后会从 localStorage 读回 true 却根本没启动 VAD —— 那才是最坑的哑巴状态。
  try {
    const rawLog = console.log;
    console.log = function () {
      try {
        const s = Array.prototype.join.call(arguments, ' ');
        if (s.indexOf('Stopping VAD') >= 0) {
          window.__dbVadOn = false;
          console.warn('[db] VAD 停了，不再收声');
        } else if (s.indexOf('Initializing VAD') >= 0 || s.indexOf('[VAD]') >= 0) {
          if (!window.__dbVadOn) {
            window.__dbVadOn = true;
            console.warn('[db] VAD 起来了，开始收声');
          }
        }
      } catch (_) {}
      return rawLog.apply(console, arguments);
    };
  } catch (_) {}

  const W = window.WebSocket;
  if (!W || W.__dbWrapped) return true;
  const Wrapped = function (url, protocols) {
    const ws = protocols === undefined ? new W(url) : new W(url, protocols);
    // 留个后门：主进程决定「这句还是交给后端模型」时要借这条 ws 原样再发一次
    window.__dbLastWs = ws;
    try {
      // 后端连上后会主动推 start-mic，前端收到就开麦。用户没亲手点之前一律吃掉，
      // 这样「麦克风默认关」才是真的关，而不是被自己的重连逻辑顶开。
      const blockStartMic = (ev) => {
        try {
          if (typeof ev.data === 'string') {
            const d = JSON.parse(ev.data);
            if (d && d.type === 'start-mic' && window.__dbMicWanted !== true) {
              console.warn('[db] 拦住 start-mic：麦克风默认关，点麦克风才开');
              return false;
            }
          }
        } catch (_) {}
        return true;
      };
      const origAdd = ws.addEventListener.bind(ws);
      ws.addEventListener = function (type, fn, opts) {
        if (type !== 'message' || typeof fn !== 'function') return origAdd(type, fn, opts);
        const guard = function (ev) {
          if (!blockStartMic(ev)) return;
          return fn.apply(this, arguments);
        };
        // 后门：主进程要「确定性地」开/关麦时，直接投一条假的后端消息给这个处理器，
        // 让前端走它自己的 startMic/stopMic，而不是发「切换」指令靠猜。
        try { window.__dbWsMsg = guard; } catch (_) {}
        return origAdd(type, guard, opts);
      };
      // 前端这份 bundle 用的是 ws.onmessage = fn，不是 addEventListener，setter 也得包
      let om = null;
      try {
        Object.defineProperty(ws, 'onmessage', {
          configurable: true,
          get() { return om; },
          set(fn) {
            if (typeof fn !== 'function') { om = fn; return; }
            om = function (ev) {
              if (!blockStartMic(ev)) return;
              return fn.apply(this, arguments);
            };
            try { window.__dbWsMsg = om; } catch (_) {}
          },
        });
      } catch (_) {}
      ws.addEventListener('message', (ev) => {
        if (typeof ev.data === 'string') parse(ev.data);
      });
      const rawSend = ws.send.bind(ws);
      ws.send = function (data) {
        try {
          if (typeof data === 'string') {
            let d = null;
            try { d = JSON.parse(data); } catch (_) {}
            if (d && takeInput(d)) {
              console.warn('[db] text-input 已转给客户端，本地模型不参与');
              return;
            }
          }
        } catch (_) {}
        return rawSend(data);
      };
    } catch (_) {}
    return ws;
  };
  Wrapped.prototype = W.prototype;
  ['CONNECTING', 'OPEN', 'CLOSING', 'CLOSED'].forEach((k) => { Wrapped[k] = W[k]; });
  Wrapped.__dbWrapped = true;
  window.WebSocket = Wrapped;
  return true;
})();
`;

// 字幕气泡本体：底部一条半透明毛玻璃，我说话偏蓝、她回答偏紫，9 秒淡出
const PET_SAY_SCRIPT = `
(() => {
  if (window.__dbSay) return true;
  const BOX = 'db-say';
  let timer = null;
  let holdTimer = null;
  let holding = false;   // 回答气泡挂起中：等语音说完才开始倒计时
  const el = () => {
    let e = document.getElementById(BOX);
    if (!e) {
      e = document.createElement('div');
      e.id = BOX;
      (document.body || document.documentElement).appendChild(e);
    }
    return e;
  };
  const secOf = () => {
    const v = Number(window.__dbBubbleSec);
    return Number.isFinite(v) && v >= 0 ? v : 12; // 默认 12 秒，0 = 一直显示
  };
  const hide = () => {
    const e = document.getElementById(BOX);
    if (e) e.classList.remove('show');
  };
  // 语音说完了（或者压根没发声）：从这一刻开始算「气泡停留」
  const release = () => {
    if (!holding) return;
    holding = false;
    clearTimeout(holdTimer);
    holdTimer = null;
    const s = secOf();
    if (s > 0) timer = setTimeout(hide, s * 1000);
  };
  // ms === -1：挂起模式。先把话摆出来，等 __dbSpeakEnd() 再按「气泡停留」计时。
  // 这样回答的消失时间是「语音念完 + N 秒」，不会话说一半气泡就没了。
  window.__dbSay = function (kind, text, ms) {
    const raw = String(text == null ? '' : text).replace(/\\s+/g, ' ').trim();
    if (!raw) return false;
    const e = el();
    e.dataset.kind = kind === 'me' ? 'me' : 'ai';
    e.textContent = raw.length > 180 ? raw.slice(0, 180) + '…' : raw;
    e.classList.add('show');
    clearTimeout(timer);
    clearTimeout(holdTimer);
    holding = false;
    if (Number(ms) === -1) {
      holding = true;
      // 兜底：有些回答没有语音（静音/没配 TTS），六秒内没进「说话中」就自己开始计时
      holdTimer = setTimeout(release, 6000);
      return true;
    }
    // 显式给了毫秒就按它，否则按「气泡停留」设置
    const wait = Number.isFinite(ms) && ms > 0 ? ms : secOf() * 1000;
    if (wait > 0) timer = setTimeout(hide, wait);
    return true;
  };
  // 外壳按后端状态呼这两下：开始说话 → 暂停兜底；说完 → 开始计消失时间
  window.__dbSpeakStart = function () { if (holding) { clearTimeout(holdTimer); holdTimer = null; } return true; };
  window.__dbSpeakEnd = function () { release(); return true; };
  window.__dbSayHide = function () { holding = false; clearTimeout(timer); clearTimeout(holdTimer); hide(); return true; };
  // ------------------------------------------------------- 状态机（全项目只此一处）
  // 2026-12-25 夜：头边那颗自绘状态点撤了，四态全部收到脚下这一条：
  //   连接中 → 在听 → 思考中 → 说话中。
  // 以前问题就出在「在听」是一行死字：看不出她到底在不在跑。现在每一态都有
  // 自己的颜色、节奏和动效，点一直在动=真的在跑，点不动=没在跑，一眼能分。
  let micTag = null;
  const micTagEl = () => {
    if (micTag && micTag.isConnected) return micTag;
    micTag = document.getElementById('db-mictag');
    if (!micTag) {
      micTag = document.createElement('div');
      micTag.id = 'db-mictag';
      document.body.appendChild(micTag);
    }
    return micTag;
  };
  const statusTick = () => {
    const el = micTagEl();
    let micOn = false;
    try { micOn = localStorage.getItem('micOn') === 'true'; } catch (e) {}
    // 只认主进程推的权威值。页面刷新后 localStorage 会还留着 micOn=true，
    // 光看它就会「亮着在听其实麦是关的」。
    const real = window.__dbMicReal === true;
    const vad = window.__dbVadOn === true;
    const muted = el.dataset.stop === '1';
    // 开麦那一刻打个点，只用来算「连接中」最多挂多久（VAD 起来要 1～6 秒）
    if (real && window.__dbWasReal !== true) window.__dbMicAt = Date.now();
    window.__dbWasReal = real;
    const capEl = document.querySelector('.css-1ft5twu');
    const cap = capEl ? String(capEl.textContent || '').replace(/\s+/g, '') : '';
    const sayEl = document.getElementById('db-say');
    const sayOn = !!(sayEl && sayEl.classList.contains('show'));
    const waitAt = Number(window.__dbWait || 0);
    if (waitAt && /说话中/.test(cap)) window.__dbWait = 0;
    const waiting = !!waitAt && Date.now() - waitAt < (Number(window.__dbWaitHold) || 90000);
    // 底座 VAD 每拍都会把录音切片发出去（mic-audio-data）。这个计数一涨，
    // 就说明麦真的在收音了 —— 比只亮一个「在听」实在得多。
    try {
      const sent = window.__dbWsSent && window.__dbWsSent['mic-audio-data'];
      if (typeof sent === 'number' && sent !== window.__dbMicSent) {
        if (typeof window.__dbMicSent === 'number') window.__dbHeardAt = Date.now();
        window.__dbMicSent = sent;
      }
    } catch (e) {}
    const heard = Date.now() - (Number(window.__dbHeardAt) || 0) < (Number(window.__dbHeardHold) || 2600);
    // 她在说：必须是「音频真的在播」，或者底座自己报「说话中」。
    // 以前这里拿「字幕气泡还在不在」当依据，结果开场白那种长驻字幕会让状态条永远挂着
    // 「说话中…」，看起来像卡死（2026-12-25 用户就是这么被误导的）。
    let audioPlaying = false;
    try {
      const a = window.__dbAudio;
      audioPlaying = !!a && a.paused === false && a.ended !== true && a.currentTime > 0;
    } catch (e) {}
    const speaking = audioPlaying || /说话中/.test(cap);
    // 在算：主进程标的等回答点，或者底座自己报「思考中」
    const thinking = !speaking && (waiting || /思考中/.test(cap));
    // 在听：麦确实开着（或页面自己开着）且 VAD 真在跑
    const micLive = !muted && (real || micOn) && vad;
    // 以前这里还有一档「连接中…」：麦没开、底座还在载组件时挂一句。用户原话是
    // 「不开麦就一直挂在那儿，不知道的人以为程序坏了」。状态条只回答「她现在在干什么」，
    // 不干活就不该说话，所以这一档整个去掉（见 README 16.30）。
    let s = '';
    let text = '';
    if (muted) {
      s = ''; text = '';
    } else if (speaking) {
      s = 'speak'; text = '说话中…';
    } else if (thinking) {
      s = 'think'; text = '思考中…';
    } else if (micLive) {
      s = heard ? 'heard' : 'listen';
      text = heard ? '听到了，正在转写…' : '在听 · 直接说话就行';
    }
    // 自检/演示用：临时锁一个状态，正常运行时这个变量不存在
    if (window.__dbDemoHold) {
      s = window.__dbDemoHold;
      text = window.__dbDemoText ||
        ({ link: '待机', listen: '在听 · 直接说话就行', think: '思考中…', speak: '说话中…', heard: '听到了，正在转写…' }[s] || '');
    }
    if (el.textContent !== text) el.textContent = text;
    if (s) el.setAttribute('data-s', s);
    else el.removeAttribute('data-s');
    el.classList.toggle('heard', s === 'heard');
    el.classList.toggle('show', !!s);
    // 她在说话时对话框占着底部，状态条上移让位，别两条压在一起
    if (s && sayOn) {
      const h = sayEl.offsetHeight || 44;
      el.style.bottom = (20 + h + 6) + 'px';
    } else {
      el.style.bottom = '';
    }
  };
  window.__dbMicTag = (on) => {
    const el = micTagEl();
    el.dataset.stop = on === false ? '1' : '0';
    statusTick();
    return true;
  };
  setInterval(statusTick, 400);
  statusTick();
  // 兼容老调用点（--bubble-check 等自检里读过 __dbStatus）
  window.__dbStatus = statusTick;
  // 消费 WS hook 收集到的消息
  let seen = 0;
  const pump = () => {
    const q = window.__dbSayQueue || [];
    if (q.length < seen) seen = 0;
    for (; seen < q.length; seen++) {
      const it = q[seen];
      if (Date.now() - it.at < 20000) window.__dbSay(it.kind, it.text);
    }
    seen = q.length;
  };
  setInterval(pump, 220);
  pump();
  // 客户端接力：主进程从工作台页面抓到回复后回填到这条字幕（等语音念完再计时）
  if (window.dbBridge && window.dbBridge.onWorkspaceReply) {
    window.dbBridge.onWorkspaceReply(function (t) {
      if (t) window.__dbSay('ai', t, -1);
    });
  }
  // 插话打断：主进程要立刻掐掉这句
  if (window.dbBridge && window.dbBridge.onVoiceStop) {
    window.dbBridge.onVoiceStop(function () {
      if (window.__dbStopVoice) window.__dbStopVoice();
      else {
        try { if (window.__dbAudio) window.__dbAudio.pause(); } catch (e) {}
        if (window.__dbSpeakEnd) window.__dbSpeakEnd();
      }
    });
  }

  // ---------------------------------------------------------------- 通话的「耳朵」
  // 底座的 VAD 在她自己念到一半时经常不再收声，光靠它插话永远打不断。
  // 这里自己开一路麦克风「只听响不响」：不录音、不送后端、不上传，只报一个音量数字。
  let earStream = null;
  let earCtx = null;
  let earAn = null;
  let earTimer = null;
  let earCal = [];
  let earBase = 0.015;
  let earHot = 0;
  let earCoolAt = 0;
  // 这几个数从主进程来（控制台「调参」页改，改完立刻推一份过来）。
  // 页面自己算不出「环境吵不吵、你说话多响该算打断」，只能让阈值可调。
  const earCfg = () => {
    const c = window.__dbEarCfg || {};
    return {
      base: Number.isFinite(Number(c.base)) ? Number(c.base) : 0.008,
      gain: Number.isFinite(Number(c.gain)) ? Number(c.gain) : 2.6,
      hold: Number.isFinite(Number(c.hold)) ? Number(c.hold) : 3,
      cool: Number.isFinite(Number(c.cool)) ? Number(c.cool) : 1600,
      duck: Number.isFinite(Number(c.duck)) ? Number(c.duck) : 2.2,
      warm: Number.isFinite(Number(c.warm)) ? Number(c.warm) : 900,
    };
  };
  const earTick = function () {
    try {
      if (!earAn) return;
      const cfg = earCfg();
      const buf = new Uint8Array(earAn.fftSize);
      earAn.getByteTimeDomainData(buf);
      let sum = 0;
      for (let i = 0; i < buf.length; i++) { const v = (buf[i] - 128) / 128; sum += v * v; }
      const rms = Math.sqrt(sum / buf.length);
      // 把实时电平留在 window 上：说话没反应时，第一件事是分清「麦里根本没声音」
      // 还是「有声音但阈值不对」，光看界面永远分不出来。
      try {
        window.__dbEarLevel = rms;
        if (!(window.__dbEarPeak > rms)) window.__dbEarPeak = rms;
      } catch (e) {}
      // 开头十来拍只学环境噪底（房间底噪、风扇声），免得一开麦就当成有人说话
      if (earCal.length < 10) { earCal.push(rms); return; }
      if (earCal.length === 10) {
        earBase = Math.max(cfg.base, (earCal.reduce((a, b) => a + b, 0) / earCal.length) * cfg.gain);
        earCal.push(0);
        console.warn('[db] 耳朵噪底=' + earBase.toFixed(4));
      }
      const now = Date.now();
      if (now < earCoolAt) return;
      // 电平留痕：只要比噪底响就记一行（1 秒最多一条）。
      // 「对着麦喊半天没反应」时，这一行能立刻分出是「麦没收着声音」还是「收着了但阈值太高」。
      try {
        if (rms > earBase && now - (window.__dbLvLogAt || 0) > 1000) {
          window.__dbLvLogAt = now;
          console.warn('[db] 电平 rms=' + rms.toFixed(4) + ' 噪底=' + earBase.toFixed(4));
        }
      } catch (e) {}
      // 她自己在念的时候，麦克风会收到自己的声音（外放尤其明显）。
      // 刚开口的那一小段不判（回声消除还在收敛），之后阈值抬高一截：
      // 这一路只该被「人凑近说话」触发，不该被自己的扬声器触发。
      let th = earBase;
      try {
        const a = window.__dbAudio;
        if (a && !a.paused) {
          if (now - (window.__dbSelfPlayAt || 0) < cfg.warm) return;
          th = earBase * cfg.duck;
        }
      } catch (e) {}
      if (rms > th) {
        earHot += 1;
        // 连续几拍（一拍约 110ms）都在响才算「说话了」，单次咳嗽、敲键盘不算
        if (earHot >= cfg.hold) {
          earHot = 0;
          earCoolAt = now + cfg.cool;
          // 记下「真的听到人声」的时刻：「在听」小标会跟着变成「听到了…」，
          // 万一哪天线断了，也能一眼看出是「没听到」还是「听到了但没转写出来」
          window.__dbHeardAt = now;
          if (window.dbBridge && window.dbBridge.ear) window.dbBridge.ear(rms);
        }
      } else if (earHot > 0) earHot -= 1;
    } catch (e) {}
  };
  window.__dbEarStart = function () {
    if (earStream || earTimer) return true;
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return false;
    navigator.mediaDevices
      .getUserMedia({ audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true } })
      .then(function (st) {
        earStream = st;
        const AC = window.AudioContext || window.webkitAudioContext;
        if (!AC) return;
        earCtx = new AC();
        earAn = earCtx.createAnalyser();
        earAn.fftSize = 1024;
        earCtx.createMediaStreamSource(st).connect(earAn);
        earCal = [];
        earHot = 0;
        earCoolAt = 0;
        earTimer = setInterval(earTick, 110);
        console.warn('[db] 耳朵已开');
      })
      .catch(function (e) { console.warn('[db] 耳朵打不开 ' + (e && e.message)); });
    return true;
  };
  window.__dbEarStop = function () {
    try { clearInterval(earTimer); } catch (e) {}
    earTimer = null;
    earAn = null;
    try { if (earStream) earStream.getTracks().forEach(function (t) { t.stop(); }); } catch (e) {}
    earStream = null;
    try { if (earCtx) earCtx.close(); } catch (e) {}
    earCtx = null;
    earCal = [];
    earHot = 0;
    return true;
  };
  return true;
})();
`;

// ---------------------------------------------------------------- 任务小卡
// 谁在干活，就在谁旁边挂一张小卡：在干 / 排队 / 等你 / 完成 / 没成。
// 干完一会儿自己收起来，不占地方；想看全程去控制台「任务与权限」。
const PET_TASK_SCRIPT = `
(() => {
  if (window.__dbTask) return true;
  const BOX = 'db-task';
  let timer = null;
  if (!document.getElementById('db-task-style')) {
    const st = document.createElement('style');
    st.id = 'db-task-style';
    st.textContent = \`
      #db-task {
        position: fixed; left: 8px; bottom: 88px; z-index: 40;
        max-width: 216px; padding: 7px 10px 8px 12px;
        border-radius: 12px;
        background: rgba(14, 16, 24, .72);
        -webkit-backdrop-filter: blur(10px) saturate(140%);
        backdrop-filter: blur(10px) saturate(140%);
        border: 1px solid rgba(255,255,255,.12);
        box-shadow: 0 8px 22px rgba(0,0,0,.34);
        color: #eceaf7; font: 11px/1.5 "Microsoft YaHei", "PingFang SC", sans-serif;
        pointer-events: none; opacity: 0; transform: translateY(4px);
        transition: opacity .2s ease, transform .2s ease;
        white-space: normal; word-break: break-word;
      }
      #db-task.show { opacity: 1; transform: none; }
      #db-task::before {
        content: ""; position: absolute; left: 0; top: 8px; bottom: 8px; width: 3px;
        border-radius: 3px; background: #8f7bff;
      }
      #db-task[data-state="running"]::before { background: #7ad0ff; }
      #db-task[data-state="queued"]::before { background: #ffc46b; }
      #db-task[data-state="wait"]::before { background: #ff9ecb; }
      #db-task[data-state="done"]::before { background: #7be3a6; }
      #db-task[data-state="fail"]::before { background: #ff7b8a; }
      #db-task .t1 { font-weight: 600; color: #fff; }
      #db-task .t2 { margin-top: 3px; color: #c9c6dc; }
      #db-task .t3 { margin-top: 2px; color: #8f9bb0; font-size: 10px; }
    \`;
    (document.head || document.documentElement).appendChild(st);
  }
  const el = () => {
    let e = document.getElementById(BOX);
    if (!e) {
      e = document.createElement('div');
      e.id = BOX;
      (document.body || document.documentElement).appendChild(e);
    }
    return e;
  };
  const hide = () => { const e = document.getElementById(BOX); if (e) e.classList.remove('show'); };
  window.__dbTask = function (card) {
    clearTimeout(timer);
    const e = el();
    if (!card) { hide(); return true; }
    e.dataset.state = card.state || 'running';
    e.innerHTML = '';
    const a = document.createElement('div');
    a.className = 't1';
    a.textContent = (card.stateLabel || '在干') + ' · ' + (card.goal || '');
    e.appendChild(a);
    if (card.note) {
      const b = document.createElement('div');
      b.className = 't2';
      b.textContent = card.note;
      e.appendChild(b);
    }
    const c = document.createElement('div');
    c.className = 't3';
    c.textContent = '任务 ' + (card.id || '');
    e.appendChild(c);
    e.classList.add('show');
    // 完成/没成放 4 秒就收；进行中的一直挂着，让人随时能看到在干嘛
    if (card.state === 'done' || card.state === 'fail' || card.state === 'wait') timer = setTimeout(hide, 4000);
    return true;
  };
  return true;
})();
`;

const STATUS_I18N_SCRIPT = `
(() => {
  if (window.__dbStatusI18n) return true;
  window.__dbStatusI18n = true;
  const MAP = {
    idle: '待机中',
    listening: '正在听你说…',
    thinking: '思考中',
    thinking_speak: '思考中',
    'thinking-speaking': '说话中',
    'thinking-speak': '说话中',
    speaking: '说话中',
    loading: '准备中',
    waiting: '准备中',
    connecting: '连接中',
    disconnected: '未连接',
    error: '出错了'
  };
  const walk = (root) => {
    const it = document.createNodeIterator(root, NodeFilter.SHOW_TEXT, null);
    let n;
    while ((n = it.nextNode())) {
      const raw = n.nodeValue;
      const key = raw.trim().toLowerCase();
      if (!key || raw.trim().length > 24) continue;
      const zh = MAP[key];
      if (zh && raw.trim() !== zh) n.nodeValue = raw.replace(raw.trim(), zh);
    }
  };
  const tick = () => { try { walk(document.body); } catch (_) {} };
  setInterval(tick, 400);
  tick();
  return true;
})();
`;

const PET_MENU_SCRIPT = `
(() => {
  if (window.__dbMenu) return true;
  const ipc = window.electron && window.electron.ipcRenderer;
  if (!ipc) return false;

  const P = {
    dot: 'M12 9v6',
    hand: 'M9 11V6.5a1.5 1.5 0 0 1 3 0V11M12 10.5a1.5 1.5 0 0 1 3 0V12M15 11.5a1.5 1.5 0 0 1 3 0V16a5 5 0 0 1-5 5h-1a4 4 0 0 1-3.2-1.6L6 15.6a1.4 1.4 0 0 1 2.2-1.7L9 15',
    smile: 'M12 21a9 9 0 1 0 0-18 9 9 0 0 0 0 18zM8.5 14.5a4 4 0 0 0 7 0M9 9.5h.01M15 9.5h.01',
    mic: 'M12 15a3 3 0 0 0 3-3V6a3 3 0 0 0-6 0v6a3 3 0 0 0 3 3zM5.5 11a6.5 6.5 0 0 0 13 0M12 17.5V21',
    dress: 'M9 3h6l-1 4 4 12H6L10 7 9 3z',
    window: 'M4 5h16v14H4zM4 9h16',
    move: 'M12 3v18M3 12h18M9.5 5.5L12 3l2.5 2.5M9.5 18.5L12 21l2.5-2.5M5.5 9.5L3 12l2.5 2.5M18.5 9.5L21 12l-2.5 2.5',
    refresh: 'M20 12a8 8 0 1 1-2.6-5.9M20 4v4h-4',
    log: 'M5 4h14v16H5zM8 8h8M8 12h8M8 16h5',
    power: 'M12 3v9M7.5 6.5a7 7 0 1 0 9 0',
    heart: 'M12 20s-7-4.6-7-9.4A3.9 3.9 0 0 1 12 8a3.9 3.9 0 0 1 7 2.6C19 15.4 12 20 12 20z',
    wave: 'M4 12h2M18 12h2M12 4v2M12 18v2M6.6 6.6l1.5 1.5M15.9 15.9l1.5 1.5M17.4 6.6l-1.5 1.5M8.1 15.9l-1.5 1.5',
    chat: 'M4 5h16v11H9l-5 4V5z',
    nod: 'M12 4v13M7.5 12.5L12 17l4.5-4.5',
    tilt: 'M4 17c2.6-8.4 13.4-8.4 16 0',
    pop: 'M12 3l2.2 4.6 5 .7-3.6 3.5.9 5-4.5-2.4-4.5 2.4.9-5L4.8 8.3l5-.7L12 3z',
    gear: 'M12 15a3 3 0 1 0 0-6 3 3 0 0 0 0 6zM19.4 15a1.7 1.7 0 0 0 .3 1.9l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.7 1.7 0 0 0-2.9 1.2v.2a2 2 0 1 1-4 0v-.1a1.7 1.7 0 0 0-2.9-1.2l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1A1.7 1.7 0 0 0 4.6 15H4.4a2 2 0 1 1 0-4h.1a1.7 1.7 0 0 0 1.2-2.9l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1A1.7 1.7 0 0 0 11.4 4V3.8a2 2 0 1 1 4 0V4a1.7 1.7 0 0 0 2.9 1.2l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.7 1.7 0 0 0 1.2 2.9h.2a2 2 0 1 1 0 4h-.1',
  };
  const svg = (n) =>
    '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" stroke-linejoin="round"><path d="' +
    (P[n] || P.dot) + '"/></svg>';

  const CSS = [
    '#db-menu{position:fixed;z-index:2147483647;width:264px;padding:9px;border-radius:18px;',
    'background:radial-gradient(132% 58% at 50% -12%,rgba(168,153,255,.20),rgba(168,153,255,0) 62%),rgba(22,23,30,.9);',
    'backdrop-filter:blur(24px) saturate(150%);-webkit-backdrop-filter:blur(24px) saturate(150%);',
    'border:1px solid rgba(255,255,255,.11);box-shadow:0 24px 64px rgba(0,0,0,.62),0 2px 8px rgba(0,0,0,.4),0 0 0 1px rgba(168,153,255,.06);',
    'color:#f2f3f7;font:13px/1.45 "Microsoft YaHei","PingFang SC",system-ui,sans-serif;',
    'visibility:hidden;opacity:0;transform:translateY(-4px) scale(.975);transition:opacity .13s ease,transform .13s ease,visibility .13s;',
    'max-height:calc(100vh - 22px);overflow-y:auto;overflow-x:hidden;user-select:none;}',
    '#db-menu:before{content:"";position:absolute;left:16px;right:16px;top:0;height:1px;',
    'background:linear-gradient(90deg,rgba(255,255,255,0),rgba(210,196,255,.55),rgba(255,255,255,0));pointer-events:none;}',
    '#db-menu.show{visibility:visible;opacity:1;transform:none;}',
    '#db-menu::-webkit-scrollbar{width:5px;}',
    '#db-menu::-webkit-scrollbar-thumb{background:rgba(255,255,255,.18);border-radius:3px;}',
    '#db-menu *{box-sizing:border-box;}',
    '#db-menu{box-sizing:border-box;}',
    '#db-menu .m-head{position:sticky;top:-9px;z-index:5;display:flex;align-items:center;gap:10px;padding:8px 9px 10px;border-radius:14px;overflow:hidden;',
    'background:linear-gradient(118deg,rgba(146,124,246,.30),rgba(96,84,180,.12) 62%,rgba(96,84,180,0)),rgba(24,25,33,.96);}',
    '#db-menu .m-head:before{content:"";position:absolute;right:-26px;top:-34px;width:104px;height:104px;border-radius:50%;pointer-events:none;',
    'background:radial-gradient(circle at 42% 40%,rgba(222,214,255,.34),rgba(150,132,255,.14) 52%,rgba(150,132,255,0) 72%);}',
    '#db-menu .m-head>*{position:relative;}',
    '#db-menu .m-ava{width:34px;height:34px;border-radius:12px;flex:0 0 auto;position:relative;overflow:hidden;',
    'background:radial-gradient(circle at 34% 30%,#e5dcff,#a68cff 58%,#6f5bd6);',
    'box-shadow:0 0 0 1px rgba(255,255,255,.2) inset,0 4px 10px rgba(0,0,0,.35);}',
    '#db-menu .m-ava img{position:absolute;width:196%;left:-26%;top:-1%;display:block;}',
    '#db-menu .m-tt{flex:1;min-width:0;}',
    '#db-menu .m-name{font-size:13.5px;font-weight:600;letter-spacing:.01em;}',
    '#db-menu .m-sub{font-size:11px;color:rgba(255,255,255,.46);white-space:nowrap;overflow:hidden;text-overflow:ellipsis;margin-top:1px;}',
    '#db-menu .m-vbtn{flex:0 0 auto;width:30px;height:30px;border-radius:10px;border:1px solid rgba(255,255,255,.1);',
    'background:rgba(255,255,255,.06);color:#fff;display:flex;align-items:center;justify-content:center;padding:0;cursor:pointer;}',
    '#db-menu .m-vbtn.on{background:rgba(150,132,255,.24);border-color:rgba(168,153,255,.5);color:#c8bcff;animation:dbpulse 2.4s ease-in-out infinite;}',
    '#db-menu .m-vbtn svg{width:15px;height:15px;}',
    '@keyframes dbpulse{0%,100%{box-shadow:0 0 0 0 rgba(168,153,255,.34);}55%{box-shadow:0 0 0 6px rgba(168,153,255,0);}}',
    '#db-menu .m-sep{height:1px;margin:5px 8px;background:linear-gradient(90deg,rgba(255,255,255,0),rgba(255,255,255,.11),rgba(255,255,255,0));}',
    '#db-menu .m-gt{display:flex;align-items:center;gap:7px;font-size:10px;letter-spacing:.1em;color:rgba(255,255,255,.38);padding:7px 9px 3px;}',
    '#db-menu .m-gt:before{content:"";width:3px;height:9px;border-radius:2px;flex:0 0 auto;',
    'background:linear-gradient(#c3b4ff,#7b68e8);box-shadow:0 0 6px rgba(150,132,255,.5);}',
    '#db-menu .m-gt:after{content:"";flex:1;height:1px;background:linear-gradient(90deg,rgba(255,255,255,.12),rgba(255,255,255,0));}',
    '#db-menu .m-item{display:flex;align-items:center;gap:9px;height:30px;padding:0 10px;border-radius:10px;cursor:pointer;',
    'color:rgba(255,255,255,.9);transition:background .1s ease,color .1s ease;}',
    '#db-menu .m-item:hover{background:rgba(255,255,255,.09);}',
    '#db-menu .m-item:active{background:rgba(168,153,255,.24);}',
    '#db-menu .m-item i{flex:0 0 auto;width:14px;height:14px;opacity:.62;display:flex;align-items:center;justify-content:center;}',
    '#db-menu .m-item:hover i{opacity:.95;}',
    '#db-menu .m-item i svg{width:14px;height:14px;}',
    '#db-menu .m-item .lab{flex:1;min-width:0;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;font-size:12.5px;}',
    '#db-menu .m-item .tail{flex:0 0 auto;font-size:11px;color:rgba(255,255,255,.4);display:flex;align-items:center;gap:5px;}',
    '#db-menu .m-item .tail svg{width:12px;height:12px;}',
    '#db-menu .m-item.checked{color:#cfc4ff;}',
    '#db-menu .m-item.checked .lab{font-weight:600;}',
    '#db-menu .m-item.danger{color:#ff8093;}',
    '#db-menu .m-item.off{opacity:.38;cursor:default;}',
    '#db-menu .m-item.off:hover{background:none;}',
    '#db-menu .m-item.hasKid .tail .arw{transition:transform .16s ease;opacity:.5;}',
    '#db-menu .m-item.open .tail .arw{transform:rotate(90deg);}',
    '#db-menu .m-item.sel{background:rgba(168,153,255,.22);color:#fff;}',
    '#db-menu .m-dockb.sel{background:rgba(168,153,255,.24);color:#fff;border-color:rgba(168,153,255,.5);}',
    '#db-menu .m-grid{display:grid;grid-template-columns:1fr 1fr;gap:3px;padding:2px 4px;}',
    '#db-menu .m-grid .m-item{height:32px;padding:0 8px;background:rgba(255,255,255,.035);}',
    '#db-menu .m-grid .m-item .lab{font-size:12px;}',
    '#db-menu .m-grid .m-item:hover{background:rgba(168,153,255,.18);}',
    '#db-menu .m-kids{display:none;max-height:320px;overflow-y:auto;overflow-x:hidden;padding:2px 2px 3px 12px;margin-left:10px;border-left:1px solid rgba(255,255,255,.1);}',
    '#db-menu .m-kids::-webkit-scrollbar{width:4px;}',
    '#db-menu .m-kids::-webkit-scrollbar-thumb{background:rgba(255,255,255,.16);border-radius:2px;}',
    '#db-menu .m-kids.open{display:block;}',
    '#db-menu .m-kids .m-item{height:30px;padding-left:9px;}',
    '#db-menu .m-kids .m-item .lab{font-size:12px;color:rgba(255,255,255,.84);}',
    '#db-menu .m-foot{display:flex;justify-content:space-between;font-size:10px;color:rgba(255,255,255,.28);padding:6px 10px 2px;}',
    '#db-menu .m-dock{position:sticky;bottom:-9px;z-index:4;display:flex;gap:6px;padding:8px 6px 4px;margin-top:3px;border-top:1px solid rgba(255,255,255,.075);',
    'background:rgba(24,25,33,.97);border-radius:0 0 12px 12px;}',
    '#db-menu .m-dockb{flex:1;height:34px;border-radius:11px;border:1px solid rgba(255,255,255,.09);',
    'background:rgba(255,255,255,.05);color:rgba(255,255,255,.72);display:flex;align-items:center;justify-content:center;',
    'padding:0;cursor:pointer;transition:background .1s ease,color .1s ease,border-color .1s ease,box-shadow .12s ease,transform .1s ease;}',
    '#db-menu .m-dockb svg{width:15px;height:15px;}',
    '#db-menu .m-dockb:hover{background:rgba(255,255,255,.13);color:#fff;transform:translateY(-1px);',
    'box-shadow:0 6px 14px rgba(120,100,240,.2);}',
    '#db-menu .m-dockb.on{background:rgba(150,132,255,.22);border-color:rgba(168,153,255,.45);color:#d3c8ff;}',
    '#db-menu .m-dockb.danger:hover{background:rgba(255,90,110,.22);color:#ffa2ad;border-color:rgba(255,120,140,.35);}',
    '#db-menu .m-dot{width:5px;height:5px;border-radius:50%;background:#8de3b0;box-shadow:0 0 6px rgba(141,227,176,.8);display:inline-block;margin-right:5px;vertical-align:1px;}',

    /* ============================================================
       五套换皮：切形象不只是换强调色，面板外形/头部版式/条目形状/
       分组标题/底部图标栏都是另一套。glass 是上面那套默认值。
       ============================================================ */

    /* ---- bubble · 豆包：居中大头像 + 全胶囊条目 ---- */
    '#db-menu[data-skin="bubble"]{width:272px;border-radius:26px;',
    'background:radial-gradient(120% 70% at 50% -14%,rgba(240,162,216,.30),rgba(240,162,216,0) 66%),rgba(34,24,33,.93);',
    'box-shadow:0 24px 64px rgba(0,0,0,.6),0 0 0 1px rgba(240,162,216,.10);}',
    '#db-menu[data-skin="bubble"] .m-head{flex-direction:column;align-items:center;text-align:center;gap:5px;padding:14px 12px 12px;border-radius:20px;',
    'background:linear-gradient(160deg,rgba(240,162,216,.26),rgba(240,162,216,.05) 60%,rgba(0,0,0,0)),rgba(38,27,37,.96);}',
    '#db-menu[data-skin="bubble"] .m-head:before{right:auto;left:50%;margin-left:-70px;top:-46px;width:140px;height:140px;}',
    '#db-menu[data-skin="bubble"] .m-ava{width:46px;height:46px;border-radius:50%;',
    'box-shadow:0 0 0 2px rgba(255,255,255,.5),0 6px 16px rgba(0,0,0,.4);}',
    '#db-menu[data-skin="bubble"] .m-tt{width:100%;}',
    '#db-menu[data-skin="bubble"] .m-name{font-size:14px;}',
    '#db-menu[data-skin="bubble"] .m-vbtn{position:absolute;right:10px;top:10px;width:28px;height:28px;border-radius:50%;}',
    '#db-menu[data-skin="bubble"] .m-gt{justify-content:center;letter-spacing:.18em;color:rgba(255,190,226,.62);}',
    '#db-menu[data-skin="bubble"] .m-gt:before,#db-menu[data-skin="bubble"] .m-gt:after{display:none;}',
    '#db-menu[data-skin="bubble"] .m-item{height:33px;border-radius:999px;background:rgba(255,255,255,.045);margin:2px 0;}',
    '#db-menu[data-skin="bubble"] .m-item:hover{background:rgba(240,162,216,.20);}',
    '#db-menu[data-skin="bubble"] .m-item.checked{color:#ffd6ec;}',
    '#db-menu[data-skin="bubble"] .m-grid{gap:4px;}',
    '#db-menu[data-skin="bubble"] .m-dock{border-top:none;background:transparent;}',
    '#db-menu[data-skin="bubble"] .m-dockb{height:36px;border-radius:50%;}',

    /* ---- paper · ChatGPT：墨绿哑光、直角、井号分组、左色条悬停 ---- */
    '#db-menu[data-skin="paper"]{width:276px;border-radius:6px;background:#101c18;',
    'background-image:linear-gradient(180deg,rgba(95,191,154,.07),rgba(0,0,0,0) 26%);',
    'border:1px solid rgba(128,196,168,.20);box-shadow:0 22px 54px rgba(0,0,0,.66);}',
    '#db-menu[data-skin="paper"]:before{background:linear-gradient(90deg,rgba(95,191,154,0),rgba(95,191,154,.5),rgba(95,191,154,0));}',
    '#db-menu[data-skin="paper"] .m-head{border-radius:2px;background:linear-gradient(96deg,rgba(95,191,154,.20),rgba(95,191,154,.03) 54%,rgba(0,0,0,0));}',
    '#db-menu[data-skin="paper"] .m-ava{border-radius:2px;background:linear-gradient(160deg,#8ee0bd,#2d7a60);}',
    '#db-menu[data-skin="paper"] .m-gt{font-family:Consolas,"Cascadia Mono",monospace;letter-spacing:.06em;}',
    '#db-menu[data-skin="paper"] .m-gt:before{content:"#";width:auto;height:auto;background:none;box-shadow:none;font-size:10.5px;color:rgba(140,214,184,.72);}',
    '#db-menu[data-skin="paper"] .m-gt:after{background:linear-gradient(90deg,rgba(95,191,154,.22),rgba(95,191,154,0));}',
    '#db-menu[data-skin="paper"] .m-item{height:32px;border-radius:1px;}',
    '#db-menu[data-skin="paper"] .m-item:hover{background:rgba(95,191,154,.14);box-shadow:inset 2px 0 0 #5fbf9a;}',
    '#db-menu[data-skin="paper"] .m-item.checked{color:#9ee8c6;}',
    '#db-menu[data-skin="paper"] .m-dock{border-radius:0;background:#0d1714;}',
    '#db-menu[data-skin="paper"] .m-dockb{border-radius:2px;}',
    '#db-menu[data-skin="paper"] .m-sep{margin:5px 2px;}',

    /* ---- panel · Claude：左侧贯穿细线、无渐变头、大行距、空底栏 ---- */
    '#db-menu[data-skin="panel"]{width:266px;border-radius:3px;padding-left:15px;background:rgba(30,22,17,.94);',
    'border:1px solid rgba(224,138,90,.18);box-shadow:0 20px 48px rgba(0,0,0,.6);}',
    '#db-menu[data-skin="panel"]:after{content:"";position:absolute;left:6px;top:10px;bottom:10px;width:1px;pointer-events:none;',
    'background:linear-gradient(180deg,rgba(224,138,90,.55),rgba(224,138,90,.08));}',
    '#db-menu[data-skin="panel"] .m-head{background:none;padding-left:2px;border-radius:0;}',
    '#db-menu[data-skin="panel"] .m-head:before{display:none;}',
    '#db-menu[data-skin="panel"] .m-ava{border-radius:2px;background:linear-gradient(160deg,#f0b28c,#a95c31);}',
    '#db-menu[data-skin="panel"] .m-gt{font-size:10.5px;letter-spacing:.14em;color:rgba(240,178,140,.66);padding-left:4px;}',
    '#db-menu[data-skin="panel"] .m-gt:before{display:none;}',
    '#db-menu[data-skin="panel"] .m-gt:after{background:linear-gradient(90deg,rgba(224,138,90,.28),rgba(224,138,90,0));}',
    '#db-menu[data-skin="panel"] .m-item{height:35px;border-radius:0;padding-left:4px;}',
    '#db-menu[data-skin="panel"] .m-item:hover{background:rgba(224,138,90,.13);}',
    '#db-menu[data-skin="panel"] .m-item.checked{color:#ffc7a3;}',
    '#db-menu[data-skin="panel"] .m-dock{background:transparent;border-top:1px solid rgba(224,138,90,.16);}',
    '#db-menu[data-skin="panel"] .m-dockb{border-radius:0;background:transparent;border-color:transparent;}',

    /* ---- mono · DSH：等宽终端、点阵底、美元符分组、方角 ---- */
    '#db-menu[data-skin="mono"]{width:280px;border-radius:4px;background:#0d1018;',
    'background-image:radial-gradient(rgba(127,156,255,.10) 1px,transparent 1px);background-size:12px 12px;',
    'border:1px solid rgba(127,156,255,.22);',
    'box-shadow:0 0 0 1px rgba(127,156,255,.06),0 20px 50px rgba(0,0,0,.66);',
    'font-family:Consolas,"Cascadia Mono","Microsoft YaHei",monospace;}',
    '#db-menu[data-skin="mono"] .m-head{border-radius:2px;background:rgba(13,16,24,.92);border-bottom:1px solid rgba(127,156,255,.18);}',
    '#db-menu[data-skin="mono"] .m-head:before{display:none;}',
    '#db-menu[data-skin="mono"] .m-ava{border-radius:2px;background:linear-gradient(160deg,#9fb4ff,#3c4fbf);}',
    '#db-menu[data-skin="mono"] .m-name:before{content:"~/ ";color:rgba(127,156,255,.66);}',
    '#db-menu[data-skin="mono"] .m-gt{letter-spacing:.04em;color:rgba(127,156,255,.6);}',
    '#db-menu[data-skin="mono"] .m-gt:before{content:"$";width:auto;height:auto;background:none;box-shadow:none;font-size:10.5px;color:#7f9cff;}',
    '#db-menu[data-skin="mono"] .m-gt:after{background:linear-gradient(90deg,rgba(127,156,255,.24),rgba(127,156,255,0));}',
    '#db-menu[data-skin="mono"] .m-item{height:29px;border-radius:2px;}',
    '#db-menu[data-skin="mono"] .m-item:hover{background:rgba(127,156,255,.14);box-shadow:inset 0 0 0 1px rgba(127,156,255,.34);}',
    '#db-menu[data-skin="mono"] .m-item.checked{color:#a9bdff;}',
    '#db-menu[data-skin="mono"] .m-dock{background:#0b0e15;border-radius:0 0 2px 2px;}',
    '#db-menu[data-skin="mono"] .m-dockb{border-radius:2px;}',
  ].join('');

  const st = document.createElement('style');
  st.id = 'db-menu-style';
  st.textContent = CSS;
  document.head.appendChild(st);

  const box = document.createElement('div');
  box.id = 'db-menu';
  document.body.appendChild(box);

  let data = null;
  let opened = false;

  const esc = (s) => String(s == null ? '' : s).replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));

  const itemHtml = (it, isKid) => {
    if (it.type === 'sep') return '<div class="m-sep"></div>';
    if (it.type === 'grid')
      return '<div class="m-grid">' + (it.items || []).map((k) => itemHtml(k, false)).join('') + '</div>';
    const cls = ['m-item'];
    if (isKid) cls.push('m-child');
    if (it.checked) cls.push('checked');
    if (it.danger) cls.push('danger');
    if (it.disabled) cls.push('off');
    if (it.children && it.children.length) cls.push('hasKid');
    const tail = it.children && it.children.length
      ? '<svg class="arw" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 6l6 6-6 6"/></svg>'
      : it.checked
      ? '<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.4" stroke-linecap="round" stroke-linejoin="round"><path d="M4 12.5l5 5L20 6.5"/></svg>'
      : it.badge
      ? '<span>' + esc(it.badge) + '</span>'
      : '';
    const kidHtml = it.children && it.children.length
      ? '<div class="m-kids">' + it.children.map((k) => itemHtml(k, true)).join('') + '</div>'
      : '';
    return (
      '<div class="' + cls.join(' ') + '" data-id="' + esc(it.id || '') + '">' +
      '<i>' + svg(it.icon || 'dot') + '</i>' +
      '<span class="lab">' + esc(it.label || '') + '</span>' +
      '<span class="tail">' + tail + '</span>' +
      '</div>' + kidHtml
    );
  };

  const render = () => {
    if (!data) return;
    // 每套形象一个皮肤：换皮换的是面板形状与版式，不只是颜色
    box.dataset.skin = String(data.skin || 'glass');
    // 每套形象一个强调色，顶部渐变色跟着形象走，切脸就能看出菜单换了
    const acc = String(data.accent || '#a68cff');
    const head =
      '<div class="m-head" style="background:linear-gradient(118deg,' + acc + '4d,' + acc + '16 62%,rgba(0,0,0,0)),rgba(24,25,33,.96)">' +
      '<div class="m-ava">' +
      (data.isGirl
        ? '<img src="/pet-assets/' + String(data.girlDir || '') + 'base.png" alt="">'
        : '') +
      '</div>' +
      '<div class="m-tt"><div class="m-name">' + esc(data.title || 'AI 桌宠') + '</div>' +
      '<div class="m-sub">' + esc(data.subtitle || '') + '</div></div>' +
      '<button class="m-vbtn' + (data.voiceOn ? ' on' : '') + '" data-vbtn="1" title="' +
      (data.voiceOn ? '语音开，点一下关掉' : '语音关，点一下打开') + '">' + svg('mic') + '</button>' +
      '</div><div class="m-sep"></div>';
    const body = (data.groups || [])
      .map((g) => '<div class="m-gt">' + esc(g.title || '') + '</div>' + (g.items || []).map((it) => itemHtml(it, false)).join(''))
      .join('');
    const dock = (data.dock || []).length
      ? '<div class="m-dock">' +
        data.dock
          .map(
            (d) =>
              '<button class="m-dockb' + (d.checked ? ' on' : '') + (d.danger ? ' danger' : '') +
              '" data-id="' + esc(d.id) + '" title="' + esc(d.title || '') + '">' + svg(d.icon || 'dot') + '</button>'
          )
          .join('') +
        '</div>'
      : '';
    const foot = '<div class="m-foot"><span><span class="m-dot"></span>' + esc(data.footer || '') + '</span><span>Esc 关闭</span></div>';
    box.innerHTML = head + body + '<div class="m-sep"></div>' + dock + foot;
  };

  // 把菜单自己的屏幕矩形报给外壳：全局左键钩子要靠它判断「这一下点的是不是菜单」，
  // 点在菜单外面就直接关，不用再等窗口失焦（点桌面、点别的程序时失焦并不总来得及时）。
  const reportRect = () => {
    try {
      const r = box.getBoundingClientRect();
      if (!r.width || !r.height) return;
      // CSS px → 屏幕 DIP：窗口 outerWidth 是 DIP，innerWidth 是 CSS px
      const k = window.innerWidth > 0 ? window.outerWidth / window.innerWidth : 1;
      ipc.send('pet-menu-rect', {
        x: Math.round(window.screenX + r.left * k),
        y: Math.round(window.screenY + r.top * k),
        w: Math.round(r.width * k),
        h: Math.round(r.height * k),
      });
    } catch (_) {}
  };

  const place = (x, y) => {
    const pad = 7;
    const gap = 18; // 和人物之间留一条缝，别把菜单糊在脸上
    box.classList.add('show');
    const w = box.offsetWidth || 264;
    const h = box.offsetHeight;
    const vw = window.innerWidth;
    const vh = window.innerHeight;
    // 默认摊在点击点的外侧；右边放不下就翻到左边，下边放不下就往上顶
    let left = x + gap;
    if (left + w > vw - pad) left = x - w - gap;
    left = Math.max(pad, Math.min(left, vw - w - pad));
    let top = y - Math.round(h * 0.12);
    if (top + h > vh - pad) top = vh - h - pad;
    if (top < pad) top = pad;
    box.style.left = left + 'px';
    box.style.top = top + 'px';
    reportRect();
  };

  // 子菜单展开/收起后高度变化，重新夹一次位置，避免底部被裁
  const reflow = () => {
    if (!opened) return;
    const pad = 7;
    const vh = window.innerHeight;
    const h = box.offsetHeight;
    let top = parseInt(box.style.top, 10) || pad;
    if (top + h > vh - pad) top = Math.max(pad, vh - h - pad);
    box.style.top = top + 'px';
    reportRect();
  };

  const dumpRects = () => {
    try {
      const rects = {};
      box.querySelectorAll('.m-item[data-id],.m-dockb[data-id]').forEach((n) => {
        if (!n.offsetParent) return;
        const b = n.getBoundingClientRect();
        rects[n.getAttribute('data-id')] = [Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2)];
      });
      const parents = {};
      box.querySelectorAll('.m-item.hasKid').forEach((n) => {
        const b = n.getBoundingClientRect();
        if (!n.offsetParent) return;
        parents[(n.querySelector('.lab') || {}).textContent || '?'] = [Math.round(b.left + b.width / 2), Math.round(b.top + b.height / 2)];
      });
      console.log('[menu-rect] ' + JSON.stringify({
        sx: window.screenX, sy: window.screenY, dpr: window.devicePixelRatio,
        iw: window.innerWidth, ih: window.innerHeight, parents: parents, rects: rects,
      }));
    } catch (e) { /* ignore */ }
  };

  const open = (payload) => {
    data = payload.data || {};
    render();
    opened = true;
    selIdx = -1;
    place(Math.round(payload.x || 40), Math.round(payload.y || 40));
    if (window.__dbPetUx && window.__dbPetUx.setMenuOpen) window.__dbPetUx.setMenuOpen(true);
    setTimeout(dumpRects, 140);
  };

  const close = () => {
    opened = false;
    box.classList.remove('show');
    if (window.__dbPetUx && window.__dbPetUx.setMenuOpen) window.__dbPetUx.setMenuOpen(false);
    console.log('[menu] closed');
  };

  box.addEventListener('mousedown', (ev) => {
    ev.stopPropagation();
    const hit = ev.target.closest ? ev.target.closest('[data-id]') : null;
    console.log('[menu-hit] ' + (hit ? hit.getAttribute('data-id') : 'bg'));
  });
  // 顶部麦克风是菜单里唯一的语音入口（下面不再重复放开关项）。
  // 拖菜单 = 拖窗口。主窗就是她本人那一块窗，菜单盖住上半身时总得留个能下手的
  // 地方；分组标题、分隔线、footer 这些"四周空白"按下就能带着窗口走。
  // 条目/按钮上按下照旧是点它们，不走拖动。
  box.addEventListener('mousedown', (ev) => {
    if (ev.button !== 0) return;
    const t = ev.target;
    if (t.closest && t.closest('.m-item,.m-dockb,.m-vbtn')) return;
    if (typeof window.__dbBeginWindowDrag === 'function') window.__dbBeginWindowDrag(ev);
  });

  // 点完先本地亮/灭给出即时反馈，主进程随后会把整份菜单数据重发一次对齐状态。
  box.addEventListener('click', (ev) => {
    const vb = ev.target.closest ? ev.target.closest('.m-vbtn') : null;
    if (vb) {
      vb.classList.toggle('on');
      ipc.send('pet-menu-action', 'toggle:voice');
      return;
    }
    const db = ev.target.closest ? ev.target.closest('.m-dockb') : null;
    if (db) {
      const did = db.getAttribute('data-id') || '';
      if (did) {
        close();
        ipc.send('pet-menu-action', did);
      }
      return;
    }
    const el = ev.target.closest ? ev.target.closest('.m-item') : null;
    if (!el || el.classList.contains('off')) return;
    const id = el.getAttribute('data-id') || '';
    const kids = el.nextElementSibling;
    if (kids && kids.classList.contains('m-kids')) {
      const isOpen = kids.classList.toggle('open');
      el.classList.toggle('open', isOpen);
      if (box.scrollHeight > window.innerHeight) kids.scrollIntoView({ block: 'nearest' });
      reflow();
      setTimeout(dumpRects, 60);
      return;
    }
    if (!id) return;
    // 点功能项不再关菜单：只有「会换窗口/换页面」的动作才收起来，
    // 其余（开关类、勾选类、调大小…）留在这儿继续点。
    // troupe: 也收——非星澜那个电源键是"她回屋"，人没了菜单留着没意义
    const CLOSE_AFTER = /^(win:mode|win:home|win:reload|app:quit|app:logs|app:project|app:devtools|pet:console|ws:open:|ws:new|ws:copy|ws:pick|app:dshpick|llm:console|troupe:)/;
    if (CLOSE_AFTER.test(id)) close();
    ipc.send('pet-menu-action', id);
  });
  box.addEventListener('contextmenu', (ev) => ev.preventDefault());

  document.addEventListener('mousedown', (ev) => {
    if (opened && !box.contains(ev.target)) close();
  }, true);

  // 键盘操作：↑↓ 选，Enter 执行，Esc 关闭
  let selIdx = -1;
  const selectables = () =>
    Array.from(box.querySelectorAll('.m-item:not(.off), .m-dockb'));
  const paintSel = () => {
    selectables().forEach((n, i) => n.classList.toggle('sel', i === selIdx));
    const cur = selectables()[selIdx];
    if (cur && cur.scrollIntoView) cur.scrollIntoView({ block: 'nearest' });
  };
  document.addEventListener('keydown', (ev) => {
    if (!opened) return;
    const list = selectables();
    if (ev.key === 'ArrowDown' || ev.key === 'ArrowUp') {
      if (!list.length) return;
      ev.preventDefault();
      selIdx = ev.key === 'ArrowDown'
        ? (selIdx + 1) % list.length
        : (selIdx - 1 + list.length) % list.length;
      paintSel();
      return;
    }
    if (ev.key === 'Enter') {
      const cur = list[selIdx];
      if (cur) {
        ev.preventDefault();
        cur.click();
      }
      return;
    }
    if (ev.key === 'Escape' || ev.keyCode === 27) close();
  }, true);
  // 窗口失焦不要立刻关：点一下菜单附近、或焦点被别的东西抢走时，
  // 原来是一 blur 就关，看起来就像「菜单一闪就退回去了」。
  // 这里等 260ms 再确认，期间焦点回来就不关。
  window.addEventListener('blur', () => {
    setTimeout(() => {
      if (opened && !document.hasFocus()) close();
    }, 260);
  });

  ipc.on('pet-menu-data', (_e, payload) => {
    try { open(payload || {}); } catch (err) { close(); }
  });
  ipc.on('pet-menu-close', () => close());

  window.__dbMenu = { open: open, close: close, isOpen: () => opened };
  return true;
})();
`;

const PET_UX_SCRIPT = `
(() => {
  if (window.__dbPetUx) { window.__dbPetUx.rebind && window.__dbPetUx.rebind(); return true; }
  const ipc = window.electron && window.electron.ipcRenderer;
  if (!ipc) return false;

  // ---------- 1. 整屏拖动层：桌宠可拖到屏幕任意位置 ----------
  let layer = document.getElementById('db-grab');
  if (!layer) {
    layer = document.createElement('div');
    layer.id = 'db-grab';
    document.body.appendChild(layer);
  }

  let dragging = false;
  let lastX = 0, lastY = 0;
  let moved = 0;
  // 从菜单上按下的拖动：菜单空白处也算把手。松手时别当成"戳了她一下"。
  let fromMenu = false;

  const onMove = (ev) => {
    if (!dragging) return;
    const dx = ev.screenX - lastX;
    const dy = ev.screenY - lastY;
    if (!dx && !dy) return;
    moved += Math.abs(dx) + Math.abs(dy);
    lastX = ev.screenX;
    lastY = ev.screenY;
    ipc.send('pet-drag-move', dx, dy);
    ev.preventDefault();
  };
  const onUp = () => {
    if (!dragging) return;
    dragging = false;
    document.removeEventListener('mousemove', onMove, true);
    document.removeEventListener('mouseup', onUp, true);
    document.body.style.cursor = '';
    // 几乎没移动 => 当成“点了一下她”（从菜单按下的不算）
    if (moved < 4 && !fromMenu && window.__dbGirl) {
      try { window.__dbGirl.react(); } catch (_) {}
    }
  };
  const beginDrag = (ev) => {
    if (ev.button !== 0) return;
    dragging = true;
    moved = 0;
    fromMenu = !!(ev.target && ev.target.closest && ev.target.closest('#db-menu'));
    lastX = ev.screenX;
    lastY = ev.screenY;
    document.body.style.cursor = 'grabbing';
    ipc.send('pet-drag-start');
    document.addEventListener('mousemove', onMove, true);
    document.addEventListener('mouseup', onUp, true);
    ev.preventDefault();
  };

  const handle = document.getElementById('db-drag') || (() => {
    const d = document.createElement('div');
    d.id = 'db-drag';
    d.title = '拖我移动桌宠';
    document.body.appendChild(d);
    return d;
  })();

  layer.addEventListener('mousedown', beginDrag);
  handle.addEventListener('mousedown', beginDrag);
  // 菜单那块也能当把手：右键菜单常盖住上半身，不给她自己留个能拖的地方，
  // 用户就只能点菜单里的条目。菜单脚本是另一段注入，靠这个全局函数接过来。
  window.__dbBeginWindowDrag = beginDrag;

  // ---------- 1.1 拖动层贴合人物本体 ----------
  // 以前拖动层铺满整窗，人物左右两侧的空白也能拖，手感很怪。
  // 这里按人物（#canvas）的实际视觉包围盒收窄，两侧再各削掉 18% 的透明留白。
  const girlEl = document.getElementById('canvas') || document.getElementById('db-girl');
  const syncGrab = () => {
    const r = girlEl ? girlEl.getBoundingClientRect() : null;
    if (!r || !(r.width > 40 && r.height > 40)) {
      layer.style.left = '30%';
      layer.style.width = '40%';
      layer.style.top = '8%';
      layer.style.height = '84%';
      layer.style.transform = 'none';
      return;
    }
    const insetX = Math.round(r.width * 0.26);
    const insetTop = Math.round(r.height * 0.03);
    layer.style.left = Math.round(r.left + insetX) + 'px';
    layer.style.width = Math.max(24, Math.round(r.width - insetX * 2)) + 'px';
    layer.style.top = Math.round(r.top + insetTop) + 'px';
    layer.style.height = Math.max(24, Math.round(r.bottom - insetTop - r.top - 8)) + 'px';
    layer.style.transform = 'none';
  };
  syncGrab();
  setInterval(syncGrab, 900);
  window.addEventListener('resize', syncGrab);

  // ---------- 1.5 穿透模式下只在人物本体上接住鼠标 ----------
  // 整窗 setIgnoreMouseEvents(true) 会让右键也穿到桌面，菜单就点不开了。
  // 这里把「人物热区」上报给主进程，主进程轮询光标位置动态切换穿透：
  // 压在人物上不穿透（右键开菜单、左键拖动），人物以外的空白继续穿透，桌面照常可点。
  let menuOpen = false;
  const reportHot = () => {
    const out = [];
    const push = (el, px, py) => {
      if (!el) return;
      const r = el.getBoundingClientRect();
      if (!(r.width > 24 && r.height > 24)) return;
      out.push([
        Math.round(r.left + r.width * px),
        Math.round(r.top + r.height * py),
        Math.round(r.right - r.width * px),
        Math.round(r.bottom - r.height * py),
      ]);
    };
    push(document.getElementById('db-girl'), 0.08, 0.01);
    push(document.getElementById('db-drag'), 0, 0);
    // 底部文字输入条也要算热区，不然穿透时打不了字
    push(document.getElementById('db-chat'), 0, 0);
    ipc.send('pet-hot-rect', out);
  };
  setInterval(reportHot, 600);
  setTimeout(reportHot, 1500);
  window.addEventListener('resize', () => setTimeout(reportHot, 120));

  // ---------- 2. 右键菜单（动作 / 表情 / 音色 / 形象 / 语音 …） ----------
  const collectCaps = () => {
    let motions = [];
    try {
      if (window.Live2DDebug && window.Live2DDebug.getMotionInfo) {
        const list = window.Live2DDebug.getMotionInfo();
        if (Array.isArray(list)) {
          motions = list.map((g) => ({ name: g.name, count: g.count || (g.motions ? g.motions.length : 0) }));
        }
      }
    } catch (_) {}
    let expressions = [];
    try {
      const a = window.getLAppAdapter && window.getLAppAdapter();
      const m = a && a.getModel && a.getModel();
      const refs = m && m.internalModel && m.internalModel.settings && m.internalModel.settings.expressions;
      if (Array.isArray(refs)) expressions = refs.map((e) => e.Name || e.name || '');
    } catch (_) {}
    return { motions, expressions };
  };

  const onContextMenu = (ev) => {
    const t = ev.target;
    const tag = t && t.tagName ? t.tagName.toLowerCase() : '';
    if (tag === 'input' || tag === 'textarea') return;   // 打字框保留原生菜单
    ev.preventDefault();
    const caps = collectCaps();
    ipc.send('pet-open-menu', {
      x: ev.clientX,
      y: ev.clientY,
      motions: caps.motions,
      expressions: caps.expressions,
    });
  };
  document.addEventListener('contextmenu', onContextMenu, true);

  // ---------- 3. 轻提示 ----------
  let toastEl = document.getElementById('db-toast');
  if (!toastEl) {
    toastEl = document.createElement('div');
    toastEl.id = 'db-toast';
    document.body.appendChild(toastEl);
  }
  let toastTimer = null;
  const toast = (text) => {
    toastEl.textContent = String(text || '');
    toastEl.classList.add('show');
    clearTimeout(toastTimer);
    toastTimer = setTimeout(() => toastEl.classList.remove('show'), 2600);
  };
  try {
    ipc.on('pet-toast', (_e, text) => toast(text));
  } catch (_) {}

  // ---------- 4. 底座自带那套字幕：只当数据源，不上屏 ----------
  // 底座的字幕胶囊是两层 div 各自带底色圆角，外层里还塞着输入框和按钮，
  // 清到最后仍会剩下自己的高度和一条淡壳（2026-12-25 连清三版都还有）。
  // 现在整段 display:none，只从它身上读文字（隐藏元素 textContent 照读），
  // 画面上要表达的状态统一交给脚下的 statusTick（见「在听」小标那一段）。
  const markIdle = () => {
    const src = document.querySelector('.css-1ft5twu');
    const text = src ? String(src.textContent || '').replace(/\s+/g, '') : '';
    // 底座那条字幕壳（就是「正在连接麦克风…」铺满底部的那条）在完整面板里换了一套 DOM，
    // 只按 hash 类名藏不干净。这里按特征找：包着 Close subtitle 按钮、宽度超过半屏、
    // 又是固定/绝对定位的那个容器，直接按掉。
    const subBtn = document.querySelector('[aria-label="Close subtitle"]');
    if (subBtn) {
      let p = subBtn;
      for (let i = 0; i < 4; i++) {
        p = p.parentElement;
        if (!p || p === document.body) break;
        const cs = getComputedStyle(p);
        const r = p.getBoundingClientRect();
        if (r.width > window.innerWidth * 0.55 && (cs.position === 'fixed' || cs.position === 'absolute')) {
          p.style.setProperty('display', 'none', 'important');
          break;
        }
      }
    }
    // 2026-12-25 夜：头边那颗自绘状态点撤掉。脚边那条「在听」小标已经能把
    // 连接中 / 在听 / 思考中 / 说话中 四态讲清楚，再挂一颗就是同一件事画两遍。
    // 这里只负责清掉旧页面里可能还留着的节点，状态本身统一交给 statusTick。
    if (!window.__dbStGone) {
      window.__dbStGone = 1;
      const old = document.getElementById('db-state');
      if (old && old.parentNode) old.parentNode.removeChild(old);
    }
    // 等回答期间底座只报「准备中」，看不出是在算还是卡死了。
    // 等回答时把等待点记着，statusTick 据此报「思考中」；她开口就解除。
    const waitAt = window.__dbWait || 0;
    if (waitAt && /说话中/.test(text)) window.__dbWait = 0;
    // 人物框随档位缩放/拖动都会变，徽章位置每拍按她自己的包围盒重算
    const girl = document.getElementById('db-girl');
    // 亲密度徽章：以前只在「亲密度变了」时重算一次，拖动/缩放/换模式之后
    // 就跟人物错位，看着像自己会跑。
    const affEl = document.getElementById('db-aff');
    if (girl) {
      if (affEl && affEl.dataset.show === '1') {
        const ga = girl.getBoundingClientRect();
        let ax = ga.left + ga.width * 0.66;
        let ay = ga.top + ga.height * 0.135;
        if (ax > window.innerWidth - 82) ax = window.innerWidth - 82;
        if (ax < 2) ax = 2;
        if (ay + 30 > window.innerHeight - 2) ay = window.innerHeight - 34;
        affEl.style.left = Math.round(ax) + 'px';
        affEl.style.top = Math.round(ay) + 'px';
        affEl.style.marginLeft = '0px';
        affEl.style.transform = 'none';
      }
      if (document.body.classList.contains('db-bubble-off')) {
        // 菜单里选了「固定在底部」：徽章也贴底（状态那条本来就在底部）
        affEl && (affEl.style.marginTop = '0px');
      }
    }
  };
  // 900ms 太钝：状态切换常常不到一秒就过去了，动效跟不上就像没动
  setInterval(markIdle, 420);
  setTimeout(markIdle, 500);
  setTimeout(markIdle, 1200);
  setTimeout(markIdle, 3600);

  window.__dbPetUx = {
    rebind() {
      if (layer && !layer.isConnected) document.body.appendChild(layer);
      if (handle && !handle.isConnected) document.body.appendChild(handle);
      if (toastEl && !toastEl.isConnected) document.body.appendChild(toastEl);
    },
    setMenuOpen(v) {
      menuOpen = !!v;
      ipc.send('pet-menu-visible', menuOpen);
      setTimeout(reportHot, 60);
    },
  };
  return true;
})();
`;

// ---------------------------------------------------------------- AI 桌宠自绘形象层
// 隐藏 Live2D canvas，改用差分帧（base / blink / talk）在页面里做 2.5D 动画：
// 呼吸浮动、随机眨眼、说话口型、思考歪头、点击弹跳。
const PET_GIRL_SCRIPT = `
(() => {
  if (window.__dbGirl) { window.__dbGirl.rebind && window.__dbGirl.rebind(); return true; }
  window.addEventListener('error', function (ev) {
    try { console.log('[girl-err] ' + ev.message + ' @' + ev.lineno + ':' + ev.colno); } catch (e) {}
  });
  const BASE = '/pet-assets/';
  const FRAMES = { base: 'base.png', blink: 'blink.png', talk: 'talk.png' };

  // 形象清单：dir 是 /pet-assets 下的子目录前缀（v2 帧直接放在根目录）。
  // 这份清单由主进程按 GIRL_IDS 现拼（含控制台新加的人），这里不再写死。
  const GIRLS = __DB_GIRLS_JSON__;
  // 形象来源：sprite = 自绘立绘帧（默认，现在跑的就是这套）；live2d = 2D 建模；vrm = 3D 模型。
  // 三条路并存，控制台一句话切过来，立绘那套代码原样留着当兜底（模型没好就先用人像）。
  let figureSource = __DB_FIGURE__ || 'sprite';
  // Live2D 用哪个模型：目录名，对应 /live2d-models/<名字>/<名字>.model3.json
  // 每个形象各有一份建模，这里是「当前这位」的；为空 = 这位还没建模
  const L2D_MODEL_DEFAULT = __DB_L2D_MODEL__ || '';
  let L2D_MODEL = L2D_MODEL_DEFAULT;
  // 3D 用哪个模型：vrm-models/<名字>.vrm 的文件名（不含后缀），同样是「当前这位」的
  const VRM_NAME_DEFAULT = __DB_VRM_NAME__ || '';
  let VRM_NAME = VRM_NAME_DEFAULT;
  // 3D 模型的手感覆盖：{ 文件名: {stiffness, drag, gravity} }。
  // 不填就走 vrm3d.js 里的自适应下限（软的顶硬、硬的保留），多数模型不用管这里。
  try {
    window.__dbSpringTune = __DB_SPRING_TUNE__ || {};
  } catch (e) {}
  const VER = {};
  GIRLS.forEach(function (g) { VER[g.id] = g.dir; });
  const SEQ_VER = {};
  let ver = 'doubao';
  let baseP = BASE + VER[ver];

  // 真肢体动作走「序列帧」：每一帧都是同一张立绘的差分，身体像素一致，
  // 只有手在动。全部帧与 base 同框，切图不会跳尺寸。
  const SEQ = {
    // 挥手：放慢到 1.5 秒一轮（原来 105ms 匀速 ×2 遍 = 抽搐感），
    // 帧时长按「起手慢 → 举起 → 摆两下 → 收手」变速，配合 a-seq 的整身起伏掩盖切帧跳变
    wave: {
      dir: 'wave/',
      frames: ['0', '3', '1', '2', '1', '3', '0'],
      times: [180, 230, 260, 200, 260, 230, 200],
      interval: 105,
      loops: 1,
    },
  };
  const seqReady = {};
  // 每个形象版本各有一套序列帧（v1 目录下也有 wave/），按 版本:动作 分别预加载
  const preloadSeq = function (v) {
    if (!SEQ_VER[v]) return;
    Object.keys(SEQ).forEach(function (k) {
      const s = SEQ[k];
      const skey = v + ':' + k;
      if (skey in seqReady) return;
      let left = s.frames.length;
      seqReady[skey] = false;
      s.frames.forEach(function (n) {
        const im = new Image();
        const fin = function () {
          left -= 1;
          if (left === 0) seqReady[skey] = true;
        };
        im.onload = fin;
        im.onerror = fin;
        im.src = BASE + VER[v] + s.dir + n + '.png';
      });
    });
  };
  preloadSeq(ver);

  let seqBusy = null;
  let seqTimer = null;

  let box = document.getElementById('db-girl');
  if (!box) {
    box = document.createElement('div');
    box.id = 'db-girl';
    // #db-torso 是同一张立绘的「上半身重复层」：靠互补遮罩只露腰以上，
    // 单独绕腰做缓慢摆动，下半身保持静止 —— 两层相对运动，看起来才是活体。
    box.innerHTML =
      '<img id="db-girl-img" alt="" draggable="false" src="' + baseP + FRAMES.base + '">' +
      '<div id="db-torso"><img id="db-torso-img" alt="" draggable="false" src="' + baseP + FRAMES.base + '"></div>' +
      '<div id="db-orb"><img alt="" draggable="false" src="' + BASE + 'orb.png"></div>';
    document.body.appendChild(box);
  }
  const img = document.getElementById('db-girl-img');
  const torsoImg = document.getElementById('db-torso-img');

  // 两层必须同帧，否则上半身会盖住挥手/眨眼的变化
  const setSrc = function (url) {
    img.src = url;
    if (torsoImg) torsoImg.src = url;
  };

  let enabled = false;
  let frame = 'base';
  let talking = false;
  let holding = false;
  let blinkTimer = null;
  let talkTimer = null;
  let state = 'idle';

  // 有些形象只有 base.png（没有眨眼/口型差分），探测后自动回落，避免裂图
  const frameOK = { base: true, blink: true, talk: true };
  const probeFrames = function () {
    ['blink', 'talk'].forEach(function (n) {
      frameOK[n] = true;
      const probe = new Image();
      probe.onerror = function () { frameOK[n] = false; };
      probe.src = baseP + FRAMES[n];
    });
  };

  const setFrame = (name) => {
    // 序列播放期间不接受眨眼/口型抢帧
    if (seqBusy) return;
    if (frameOK[name] === false) name = 'base';
    if (frame === name) return;
    frame = name;
    img.src = baseP + FRAMES[name];
    if (torsoImg) torsoImg.src = baseP + FRAMES[name];
  };

  // 播放一组序列帧；结束后回到静止帧
  const playSeq = (name) => {
    const s = SEQ[name];
    const skey = ver + ':' + name;
    window.__dbSeqLog = (window.__dbSeqLog || []).concat([skey + '#' + (seqReady[skey] ? 'R' : 'x') + '#' + (seqBusy || '-')]).slice(-20);
    if (!s || !seqReady[skey] || seqBusy) { console.log('[seq] skip ' + skey + ' ready=' + seqReady[skey] + ' busy=' + seqBusy); return false; }
    seqBusy = name;
    console.log('[seq] play ' + name + ' frames=' + s.frames.length * s.loops);
    clearTimeout(blinkTimer);
    // 整身轻微起伏，用连续动作盖住逐帧切换的顿感
    const host = document.getElementById('db-girl');
    const totalMs = (s.times || []).reduce(function (a, b) { return a + b; }, 0) || s.frames.length * s.interval;
    if (host) {
      host.style.setProperty('--seq-dur', totalMs + 'ms');
      host.classList.add('a-seq');
    }
    const endSeq = function () {
      if (host) host.classList.remove('a-seq');
    };
    const list = [];
    for (let i = 0; i < s.loops; i++) list.push.apply(list, s.frames);
    let i = 0;
    const step = function () {
      if (i >= list.length) {
        seqBusy = null;
        seqTimer = null;
        frame = '';
        endSeq();
        if (!talking && !holding) setFrame('base');
        scheduleBlink();
        return;
      }
      img.src = baseP + s.dir + list[i] + '.png';
      if (torsoImg) torsoImg.src = baseP + s.dir + list[i] + '.png';
      const d = (s.times && s.times[i]) || s.interval;
      i += 1;
      seqTimer = setTimeout(step, d);
    };
    step();
    return true;
  };

  // ---- Live2D 管线：自己建 canvas、自己起 pixi，不借底座那块画布 ----
  // 底座前端（v1.2.1 打包版）的 Live2D 在桌宠窗口里画不出来：模型对象元数据都在，
  // stage 里却没有孩子，canvas 一个像素都没有。逆向它不如自己画一层，反正后面要换星澜定制模型，
  // 尺寸/位置/动作得我们自己说了算。
  const l2d = { canvas: null, app: null, model: null, ready: false, loading: false, err: '', baseW: 0, baseH: 0, lite: false, liteFit: null };
  // 调试用：控制台/CDP 里可直接 __dbL2D.xShift=... 然后 fitL2D 现场微调构图
  window.__dbL2D = l2d;
  const l2dCanvasEl = () => {
    if (l2d.canvas && !l2d.canvas.isConnected) l2d.canvas = null;
    if (l2d.canvas) return l2d.canvas;
    const c = document.createElement('canvas');
    c.id = 'db-l2d';
    c.style.cssText =
      'position:fixed;left:0;top:0;width:100%;height:100%;z-index:1;pointer-events:none;display:none;';
    (document.body || document.documentElement).appendChild(c);
    l2d.canvas = c;
    return c;
  };
  const loadScript = (src) =>
    new Promise(function (res, rej) {
      if (window.__dbLib && window.__dbLib[src]) return res(true);
      const s = document.createElement('script');
      s.src = '/pet-lib/' + src;
      s.onload = function () {
        window.__dbLib = window.__dbLib || {};
        window.__dbLib[src] = true;
        res(true);
      };
      s.onerror = function () { rej(new Error('库加载失败 ' + src)); };
      document.head.appendChild(s);
    });
  // 按窗口大小摆模型：宽度铺满 96%，头顶留 4%，多出来的往上裁（半身像正好）
  // 注意 model.width 会随 scale 变，原始宽度得先量一次存下来，否则每次 resize 都越缩越小
  const fitL2D = () => {
    if (!l2d.model || !l2d.app) return;
    const w = l2d.app.renderer.width / l2d.app.renderer.resolution;
    const h = l2d.app.renderer.height / l2d.app.renderer.resolution;
    if (!l2d.baseW) {
      l2d.model.scale.set(1);
      l2d.baseW = l2d.model.width || 1;
      l2d.baseH = l2d.model.height || 1;
    }
    l2d.model.anchor.set(0.5, 0);
    const k = (w * 0.96) / l2d.baseW;
    l2d.model.scale.set(k);
    // mao_pro / shizuku 的贴图在 cubism 画布里有留白，光靠 anchor 居中会偏左，这里补一点
    l2d.model.x = w / 2 + w * (l2d.xShift == null ? 0.1 : l2d.xShift);
    l2d.model.y = Math.max(0, h * (l2d.yShift == null ? 0.04 : l2d.yShift));
  };
  // —— 轻量建模（lite）——
  // 一张立绘 + 网格形变：呼吸、长发飘、裙摆摆、轻微点头都在顶点上算，
  // 不用 Cubism 绑骨，也不需要一堆差分帧。目录里放 lite.json + 那张图就是"这位的建模"。
  // 它不是真 Live2D（做不了表情切换/口型），但比静态立绘活得多，且随时能换成真 moc3。
  const startLite = (root, cfg, app) => {
    return new Promise(function (resolve, reject) {
      const img = new Image();
      img.onload = function () {
        try {
          const PIXI = window.PIXI;
          const tex = PIXI.Texture.from(img);
          const cols = Math.max(2, Math.min(24, cfg.cols || 8));
          const rows = Math.max(2, Math.min(48, cfg.rows || 20));
          const plane = new PIXI.SimplePlane(tex, cols, rows);
          app.stage.addChild(plane);
          const buf = plane.geometry.getBuffer('aVertexPosition');
          const baseV = Float32Array.from(buf.data);
          const verts = buf.data;
          const t0 = performance.now();
          const amp = cfg.amp || {};
          const breath = amp.breath == null ? 1 : amp.breath;
          const swayA = amp.sway == null ? 1 : amp.sway;
          const headA = amp.head == null ? 1 : amp.head;
          const tick = function () {
            const t = (performance.now() - t0) / 1000;
            const W = img.width;
            const H = img.height;
            for (let j = 0; j <= rows; j++) {
              for (let i = 0; i <= cols; i++) {
                const k = (j * (cols + 1) + i) * 2;
                const u = i / cols; // 0 左 → 1 右
                const v = j / rows; // 0 上 → 1 下
                let dx = 0;
                let dy = 0;
                // 呼吸：胸口起伏 + 整身极轻的上下
                dy += Math.sin(t * 1.55) * H * 0.0022 * (1 - v) * breath;
                // 长发 / 纱裙：越往下、越靠外面，摆幅越大；相位随高度错开像波浪传下去
                const edge = Math.abs(u - 0.5) * 2;
                const sway = Math.sin(t * 1.15 + v * 3.2);
                dx += sway * W * 0.016 * (0.35 + 0.65 * v) * (0.55 + 0.45 * edge) * swayA;
                // 头部：小幅摆动，到腰以上就衰减没了（不然整条腿跟着甩）
                const head = Math.max(0, 1 - v / 0.36);
                dx += Math.sin(t * 1.7 + 0.6) * W * 0.010 * head * head * headA;
                dy += Math.cos(t * 1.35) * H * 0.0016 * head * head * headA;
                verts[k] = baseV[k] + dx;
                verts[k + 1] = baseV[k + 1] + dy;
              }
            }
            buf.update();
          };
          app.ticker.add(tick);
          // 摆位：按高度铺，宽高都从 lite.json 的 fit 调
          const fit = cfg.fit || {};
          const refit = function () {
            const w = app.renderer.width / app.renderer.resolution;
            const h = app.renderer.height / app.renderer.resolution;
            const k = (h * (fit.heightPct || 0.96)) / img.height;
            plane.scale.set(k);
            plane.x = w / 2 - (img.width * k) / 2 + w * (fit.xShift || 0);
            plane.y = h * (fit.yShift == null ? 0.02 : fit.yShift);
          };
          refit();
          l2d.liteFit = refit;
          resolve(true);
        } catch (e) {
          reject(e);
        }
      };
      img.onerror = function () {
        reject(new Error('建模的立绘图打不开 ' + root + (cfg.image || 'base.png')));
      };
      img.src = root + (cfg.image || 'base.png');
    });
  };
  const initLive2D = () => {
    if (l2d.ready) return Promise.resolve(true);
    if (l2d.loading) return l2d.loading;
    l2d.loading = (async function () {
      try {
        // 这位形象还没建模：直接判失败，外层会退回立绘，不用白跑一趟加载
        if (!L2D_MODEL) throw new Error('这位形象还没有建模');
        const cv = l2dCanvasEl();
        if (!window.PIXI) await loadScript('pixi.min.js');
        const w = Math.max(64, window.innerWidth);
        const h = Math.max(64, window.innerHeight);
        const root = 'http://127.0.0.1:12393/live2d-models/' + L2D_MODEL + '/';
        // 先看这位的建模是哪一种：有 lite.json = 轻量建模（一张图 + 网格形变），
        // 有 .model3.json = 真 Live2D（moc3 + 绑骨）。两种走同一个入口、同一块画布。
        let liteCfg = null;
        try {
          const rp = await fetch(root + 'lite.json', { cache: 'no-store' });
          if (rp.ok) liteCfg = await rp.json();
        } catch (e) {}
        const app = new window.PIXI.Application({
          view: cv,
          width: w,
          height: h,
          backgroundAlpha: 0,
          antialias: true,
          autoStart: true,
          resolution: Math.min(1.5, window.devicePixelRatio || 1),
        });
        if (liteCfg) {
          await startLite(root, liteCfg, app);
          l2d.app = app;
          l2d.model = null;
          l2d.lite = true;
          l2d.ready = true;
          l2d.err = '';
          console.warn('[db] 轻量建模就绪 ' + L2D_MODEL + ' ' + w + 'x' + h);
          return true;
        }
        if (!window.Live2DCubismCore) await loadScript('live2dcubismcore.min.js');
        if (!window.PIXI || !window.PIXI.live2d) await loadScript('live2d-cubism4.min.js');
        if (!window.PIXI || !window.PIXI.live2d) throw new Error('pixi/live2d 没就绪');
        const url = root + L2D_MODEL + '.model3.json';
        const model = await window.PIXI.live2d.Live2DModel.from(url, { autoInteract: false });
        model.anchor.set(0.5, 0);
        app.stage.addChild(model);
        l2d.app = app;
        l2d.model = model;
        l2d.lite = false;
        l2d.ready = true;
        l2d.err = '';
        fitL2D();
        try { model.motion('Idle'); } catch (e) {}
        console.warn('[db] Live2D 就绪 ' + L2D_MODEL + ' ' + w + 'x' + h);
      } catch (e) {
        l2d.err = String((e && e.message) || e);
        l2d.ready = false;
        console.warn('[db] 建模没起来：' + l2d.err + '（回落到立绘）');
      } finally {
        l2d.loading = false;
      }
      return l2d.ready;
    })();
    return l2d.loading;
  };
  const setLive2DVisible = (on) => {
    if (!on) {
      if (l2d.canvas) l2d.canvas.style.display = 'none';
      return;
    }
    const cv = l2dCanvasEl();
    cv.style.display = 'block';
    if (l2d.ready) return;
    initLive2D().then(function (ok) {
      if (ok) return;
      // 模型起不来就别让窗口空着：退回立绘，控制台里还能看到失败原因
      if (l2d.canvas) l2d.canvas.style.display = 'none';
      if (figureSource === 'live2d') {
        figureSource = 'sprite';
        applyOn(enabled);
      }
    });
  };
  window.addEventListener('resize', function () {
    if (!l2d.app || !l2d.canvas) return;
    l2d.app.renderer.resize(window.innerWidth, window.innerHeight);
    if (l2d.liteFit) l2d.liteFit();
    else fitL2D();
  });


  const scheduleBlink = () => {
    clearTimeout(blinkTimer);
    blinkTimer = setTimeout(function () {
      if (talking || holding) { scheduleBlink(); return; }
      if (frameOK.blink === false) { scheduleBlink(); return; }
      setFrame('blink');
      setTimeout(function () { if (!talking && !holding) setFrame('base'); }, 130);
      scheduleBlink();
    }, 2300 + Math.random() * 4600);
  };

  const startTalk = () => {
    if (talking) return;
    talking = true;
    if (frameOK.talk === false) return; // 无口型差分，保持静止立绘
    talkTimer = setInterval(function () {
      setFrame(Math.random() < 0.62 ? 'talk' : 'base');
    }, 115);
  };
  const stopTalk = () => {
    talking = false;
    if (talkTimer) clearInterval(talkTimer);
    talkTimer = null;
    if (!holding) setFrame('base');
  };

  const ANIMS = ['a-jump', 'a-nod', 'a-shy', 'a-bounce', 'a-spin', 'a-wave', 'a-tilt'];
  const playAnim = (name) => {
    // 3D：直接驱动骨骼（这才是真动作——抬手、点头、转身都是关节在转，不是整张图在晃）
    if (figureSource === 'vrm' && window.__db3Dapi && window.__db3Dapi.play(name)) return true;
    if (SEQ[name] && playSeq(name)) return;
    // 序列帧不可用（该形象没做差分帧）时退回 CSS 兜底动作，至少要有反应
    if (ANIMS.indexOf('a-' + name) < 0) return;
    box.classList.remove.apply(box.classList, ANIMS);
    void box.offsetWidth;
    box.classList.add('a-' + name);
    setTimeout(function () { box.classList.remove('a-' + name); }, 1500);
  };

  // 闭眼撒娇：按住闭眼帧 900ms
  const holdBlink = () => {
    holding = true;
    setFrame('blink');
    setTimeout(function () { holding = false; if (!talking) setFrame('base'); }, 900);
  };

  // 外部强制状态：客户端接力时桌宠自己念回复，这段时间底座的「状态灯」还是 idle，
  // 每 900ms 的 detect() 会把嘴型又按回去，所以强制态期间跳过推断。
  let forceStateUntil = 0;
  const applyState = (raw) => {
    const s0 = String(raw || 'idle');
    if (state === s0) return;
    state = s0;
    // 台词不归我时只当听众：后端一出声，五个人不该一起张嘴。
    // 判断依据由外壳推过来（window.__dbSpeakerMine），默认 true 才不会没反应。
    const shown = (s0 === 'speaking' && window.__dbSpeakerMine === false) ? 'listening' : s0;
    box.classList.remove('s-idle', 's-listening', 's-thinking', 's-speaking');
    box.classList.add('s-' + shown);
    if (shown === 'speaking') {
      startTalk();
      // 3D 没有「差分帧」这回事，张嘴靠 expression 抖口型
      if (figureSource === 'vrm' && window.__db3Dapi) window.__db3Dapi.speak(60000);
    } else {
      stopTalk();
      if (figureSource === 'vrm' && window.__db3Dapi) window.__db3Dapi.stopSpeak();
    }
    if (s0 === 'thinking') playAnim('tilt');
    // 上报的是「真实状态」而不是降级后的样子，否则同伴窗会被我这边带偏成全员聆听
    try {
      if (window.electron && window.electron.ipcRenderer) {
        window.electron.ipcRenderer.send('db-girl-state', s0);
      }
    } catch (e) {}
  };

  // 状态来源：状态胶囊文字（已由 STATUS_I18N_SCRIPT 中文化）
  let detectTimer = null;
  const detect = () => {
    if (Date.now() < forceStateUntil) return; // 本地念回放期间，别被底座状态灯带回 idle
    const t = document.body.innerText || '';
    let s = 'idle';
    if (t.indexOf('说话中') >= 0) s = 'speaking';
    else if (t.indexOf('思考中') >= 0) s = 'thinking';
    else if (t.indexOf('正在听你说') >= 0 || t.indexOf('聆听中') >= 0)
      s = window.__dbMicReal === true ? 'listening' : 'idle';
    applyState(s);
  };
  try {
    new MutationObserver(function () {
      clearTimeout(detectTimer);
      detectTimer = setTimeout(detect, 160);
    }).observe(document.body, { subtree: true, childList: true, characterData: true });
  } catch (_) {}
  setInterval(function () {
    detect();
    // Live2D / 3D 的 canvas 可能比注入脚本晚出现，持续兜底；走画布这条时反过来把立绘 div 藏掉
    if (enabled) setLive2DVisible(figureSource === 'live2d');
    if (enabled && figureSource === 'vrm' && window.__db3Dapi) {
      window.__db3Dapi.setVisible(true, VRM_NAME);
    }
  }, 900);

  // 强制状态（本地念回复时用）：传状态就一直钉住，传 null/'' 解除交还给 detect()
  window.__dbForceState = function (s) {
    if (!s) {
      forceStateUntil = 0;
      state = '';
      detect();
      return true;
    }
    forceStateUntil = Date.now() + 180000;
    applyState(String(s));
    return true;
  };
  // 播一段本地合成的语音（客户端接力那条路，外部网页不会替桌宠出声）
  window.__dbPlayVoice = function (url) {
    try {
      if (window.__dbAudio) {
        try { window.__dbAudio.pause(); } catch (e) {}
      }
      var a = new Audio(url);
      window.__dbAudio = a;
      a.onplay = function () {
        console.warn('[db] 语音开始播放');
        window.__dbSelfPlayAt = Date.now();
        if (window.__dbSpeakStart) window.__dbSpeakStart();
        window.__dbForceState('speaking');
      };
      var done = function () {
        console.warn('[db] 语音结束');
        if (window.__dbSpeakEnd) window.__dbSpeakEnd();
        window.__dbForceState(null);
      };
      a.onended = done;
      a.onerror = done;
      var p = a.play();
      if (p && p.catch) p.catch(function () { done(); });
      return true;
    } catch (e) {
      return false;
    }
  };
  window.__dbStopVoice = function () {
    try {
      if (window.__dbAudio) window.__dbAudio.pause();
    } catch (e) {}
    if (window.__dbSpeakEnd) window.__dbSpeakEnd();
    window.__dbForceState(null);
    return true;
  };
  // 主进程把合成好的音频以 {mime,data} 送过来，这里转 Blob 播（页面是 http 源，file:// 会被拦）
  window.__dbPlayVoiceData = function (payload) {
    try {
      if (!payload || !payload.data) {
        if (window.__dbSpeakEnd) window.__dbSpeakEnd();
        return false;
      }
      var bytes = payload.data;
      var blob = new Blob([bytes], { type: payload.mime || 'audio/wav' });
      var url = URL.createObjectURL(blob);
      return window.__dbPlayVoice(url);
    } catch (e) {
      if (window.__dbSpeakEnd) window.__dbSpeakEnd();
      return false;
    }
  };
  if (window.dbBridge && window.dbBridge.onVoice) {
    window.dbBridge.onVoice(function (p) { window.__dbPlayVoiceData(p); });
  }

  // 形象版本切换：帧目录不同，团子伴生体只在 v2 有
  const applyVersion = (v) => {
    ver = VER[v] === undefined ? 'doubao' : v;
    baseP = BASE + VER[ver];
    clearTimeout(seqTimer);
    seqBusy = null;
    frame = '';
    probeFrames();
    preloadSeq(ver);
    const orb = document.getElementById('db-orb');
    if (orb) orb.style.display = ver === 'v2' ? 'block' : 'none';
    box.classList.toggle('v1', ver === 'v1');
    if (enabled) setFrame('base');
  };

  const applyOn = (on) => {
    enabled = !!on;
    const l2d = figureSource === 'live2d';
    const vrm = figureSource === 'vrm';
    // 三条路互斥：立绘的时候把两块 canvas 都藏掉，建模/3D 的时候把立绘 div 藏掉
    box.style.display = enabled && !l2d && !vrm ? 'flex' : 'none';
    setLive2DVisible(enabled && l2d);
    if (window.__db3Dapi) window.__db3Dapi.setVisible(enabled && vrm, VRM_NAME);
    if (enabled && !l2d && !vrm) {
      frame = '';
      setFrame('base');
      detect();
      scheduleBlink();
    } else {
      clearTimeout(blinkTimer);
      holding = false;
      stopTalk();
    }
  };

  window.__dbGirl = {
    setOn: applyOn,
    setVersion: applyVersion,
    version: function () { return ver; },
    isOn: function () { return enabled; },
    // 形象来源：控制台切换时由主进程推过来，立刻生效，不用重载页面
    setFigureSource: function (s) {
      figureSource = (s === 'live2d' || s === 'vrm') ? s : 'sprite';
      applyOn(enabled);
      return true;
    },
    figureSource: function () { return figureSource; },
    // 3D 状态：给控制台/CDP 读
    vrmState: function () {
      if (window.__db3Dapi) return JSON.stringify(window.__db3Dapi.state());
      return JSON.stringify({ source: figureSource, model: VRM_NAME, kind: 'vrm', ready: false, err: '3D 脚本还没注入' });
    },
    vrmReload: function (name) {
      if (typeof name === 'string') VRM_NAME = name;
      if (window.__db3Dapi) window.__db3Dapi.reload(VRM_NAME);
      return true;
    },
    live2dState: function () {
      const c = l2d.canvas;
      return JSON.stringify({
        source: figureSource,
        model: L2D_MODEL,
        kind: l2d.lite ? 'lite' : 'live2d',
        ready: !!l2d.ready,
        loading: !!l2d.loading,
        err: l2d.err,
        w: c ? c.width : 0,
        h: c ? c.height : 0,
        shown: c ? c.style.display : '-',
      });
    },
    // 强制重开一次（换人或换模型后调用，不用整页 reload）
    // 传空串 = 这位形象没建模：清掉旧模型，下次切到建模时会自己退回立绘
    live2dReload: function (name) {
      if (typeof name === 'string') L2D_MODEL = name;
      try {
        if (l2d.app) l2d.app.destroy(true, { children: true });
      } catch (e) {}
      l2d.app = null;
      l2d.model = null;
      l2d.ready = false;
      l2d.err = '';
      l2d.baseW = 0;
      l2d.baseH = 0;
      l2d.lite = false;
      l2d.liteFit = null;
      if (l2d.canvas) l2d.canvas.remove();
      l2d.canvas = null;
      return setLive2DVisible(figureSource === 'live2d' && enabled);
    },
    // 构图微调：桌面调试/CDP 里改完 xShift/yShift 再调一次这个
    live2dFit: function () {
      if (l2d.liteFit) l2d.liteFit();
      else fitL2D();
      return true;
    },
    react: function () { playAnim('bounce'); },
    anim: function (n) { playAnim(n); },
    seqState: function () {
      return JSON.stringify({ ver: ver, frame: frame, busy: seqBusy, ready: Object.keys(seqReady).filter(function (k) { return seqReady[k]; }), all: Object.keys(seqReady), log: window.__dbSeqLog || [] });
    },
    blinkHold: holdBlink,
    state: function () { return state; },
    rebind: function () {
      if (box && !box.isConnected) document.body.appendChild(box);
      if (enabled) box.style.display = 'flex';
    },
  };
  return true;
})();
`;

// 形象清单是运行时拼的（控制台能新加人），不能把 JSON 焊死在模板里，
// 否则新加的那位要等整个程序重启才认得出。
function petGirlScript() {
  const fig = settings.figureSource === "vrm" ? "vrm" : "sprite";
  return PET_GIRL_SCRIPT
    .replace("__DB_GIRLS_JSON__", JSON.stringify(girlsForScript()))
    .replace("__DB_FIGURE__", JSON.stringify(fig))
    // 建模跟着人走：注入时给的是「主窗这位」自己的模型，没建模就是空串
    .replace("__DB_L2D_MODEL__", JSON.stringify(l2dModelOf(settings.girlVer)))
    // 3D 同理：每位自己的 .vrm 文件名，没有就是空串
    .replace("__DB_VRM_NAME__", JSON.stringify(vrmModelOf(settings.girlVer)))
    // 3D 手感覆盖表（settings.vrmTune），没有就是 {}，全部按自适应下限走
    .replace("__DB_SPRING_TUNE__", JSON.stringify(settings.vrmTune || {}));
}

// ---------------------------------------------------------------- 工作台（各 AI 客户端）
// 桌宠负责「人」，工作台负责「办公桌」：点谁的立绘就切到谁的客户端。
let workWin = null;
let workQuitting = false;
let workUrlTimer = null; // 定期记「当前停在哪个会话」（SPA 换会话不触发 did-finish-load）

function defaultWorkBounds() {
  const area = screen.getPrimaryDisplay().workArea;
  const width = Math.min(1200, Math.round(area.width * 0.64));
  const height = Math.min(960, Math.round(area.height * 0.88));
  return {
    x: area.x + 32,
    y: area.y + Math.round((area.height - height) / 2),
    width,
    height,
  };
}

function persistWorkBounds() {
  if (!workWin || workWin.isDestroyed() || workWin.isMinimized()) return;
  settings.workBounds = workWin.getBounds();
  saveSettings();
}

function ensureWorkWindow() {
  if (workWin && !workWin.isDestroyed()) return workWin;
  const b = settings.workBounds && settings.workBounds.width ? settings.workBounds : defaultWorkBounds();
  workWin = new BrowserWindow({
    x: b.x,
    y: b.y,
    width: b.width,
    height: b.height,
    minWidth: 520,
    minHeight: 420,
    frame: true,
    autoHideMenuBar: true,
    backgroundColor: "#FFFFFF",
    title: "AI 工作台",
    show: false,
    webPreferences: {
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      spellcheck: false,
      backgroundThrottling: false,
    },
  });

  workWin.webContents.setWindowOpenHandler(({ url }) => {
    shell.openExternal(url);
    return { action: "deny" };
  });
  // 豆包 / ChatGPT / Claude 会按 UA 判浏览器：带 Electron 字样直接白屏，
  // 所以工作台一律伪装成同版本 Chrome。
  const UA =
    "Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 " +
    "(KHTML, like Gecko) Chrome/126.0.0.0 Safari/537.36";
  workWin.webContents.setUserAgent(UA);
  try {
    workWin.webContents.session.setUserAgent(UA);
  } catch (_) {}
  workWin.webContents.on("did-fail-load", (_e, code, desc, url) =>
    logLine(`[ws] did-fail-load ${code} ${desc} ${url}`)
  );
  workWin.webContents.on("did-finish-load", () => {
    logLine(`[ws] did-finish-load ${workWin.webContents.getURL().slice(0, 120)}`);
    setTimeout(rememberWorkUrl, 1500);
  });
  // SPA 换会话不发 did-finish-load（只是 pushState），定期补一次，
  // 保证「关掉程序时停在哪个会话」这件事一定被记下来。
  if (workUrlTimer) clearInterval(workUrlTimer);
  workUrlTimer = setInterval(rememberWorkUrl, 6000);
  workWin.on("resize", persistWorkBounds);
  workWin.on("move", persistWorkBounds);
  workWin.on("close", (e) => {
    if (workQuitting) return;
    e.preventDefault();
    rememberWorkUrl();
    persistWorkBounds();
    workWin.hide();
    petToast("工作台收起来了，形象还在");
  });
  workWin.on("closed", () => {
    workWin = null;
  });
  return workWin;
}

// 工作台打开时若与桌宠重叠，把桌宠挪到工作台外侧，免得挡住她
function avoidPetOverlap(rect) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const apart =
    b.x + b.width <= rect.x || b.x >= rect.x + rect.width ||
    b.y + b.height <= rect.y || b.y >= rect.y + rect.height;
  if (apart) return;
  const area = screen.getDisplayNearestPoint({ x: rect.x, y: rect.y }).workArea;
  let nx = rect.x + rect.width + 12;
  if (nx + b.width > area.x + area.width) nx = rect.x - b.width - 12;
  if (nx < area.x) nx = area.x + area.width - b.width - 12;
  win.setPosition(Math.round(nx), Math.round(b.y));
}

async function chooseAppFor(id) {
  const ws = WORKSPACES[id];
  if (!ws || !win) return { ok: false, error: "没有客户端表，或主窗还没起来" };
  const r = await dialog.showOpenDialog(win, {
    title: "选择 " + ws.label + " 的程序",
    properties: ["openFile"],
    filters: [{ name: "程序", extensions: ["exe", "lnk", "bat"] }],
  });
  if (r.canceled || !r.filePaths.length) return { ok: false, canceled: true };
  settings.apps = settings.apps || {};
  settings.apps[id] = r.filePaths[0];
  saveSettings();
  // 从控制台「手动指定」进来的：探测缓存要作废，表立刻显示新路径
  __clientCache = { at: 0, list: [] };
  try {
    pushConsoleState();
  } catch (_) {}
  petToast("已记住 " + ws.label + " 程序，再点一次就能打开");
  logLine(`[ws] pick ${id} -> ${r.filePaths[0]}`);
  return { ok: true, id, path: r.filePaths[0] };
}

// 本机桌面版探测：能走客户端就别走网页（网页版限流最影响使用）
// 顺序：用户手动指定过的路径 → 常见安装路径 → 开始菜单快捷方式
const APP_PROBES = {
  doubao: [
    "%LOCALAPPDATA%\\Programs\\Doubao\\Doubao.exe",
    "%LOCALAPPDATA%\\Doubao\\Doubao.exe",
    "%LOCALAPPDATA%\\Programs\\doubao\\Doubao.exe",
    "%PROGRAMFILES%\\Doubao\\Doubao.exe",
    "%PROGRAMFILES(X86)%\\Doubao\\Doubao.exe",
  ],
  gpt: [
    "%LOCALAPPDATA%\\Programs\\ChatGPT\\ChatGPT.exe",
    "%LOCALAPPDATA%\\Programs\\chatgpt\\ChatGPT.exe",
    "%LOCALAPPDATA%\\ChatGPT\\ChatGPT.exe",
    // Codex 桌面版：装在 Programs\Codex 时主程序仍叫 ChatGPT.exe
    // （ProductName = Codex，Company = OpenAI OpCo，一个程序两套叫法）
    "%LOCALAPPDATA%\\Programs\\Codex\\ChatGPT.exe",
    "%LOCALAPPDATA%\\Programs\\codex\\ChatGPT.exe",
    "%LOCALAPPDATA%\\Programs\\Codex\\Codex.exe",
    "%PROGRAMFILES%\\ChatGPT\\ChatGPT.exe",
    "%PROGRAMFILES%\\Codex\\ChatGPT.exe",
    // 微软商店版是 AppExecutionAlias，实际是个 0 字节占位，但 spawn 它能唤起真 App
    "%LOCALAPPDATA%\\Microsoft\\WindowsApps\\ChatGPT.exe",
    "%LOCALAPPDATA%\\Microsoft\\WindowsApps\\OpenAI.ChatGPT-Desktop\\ChatGPT.exe",
  ],
  claude: [
    "%LOCALAPPDATA%\\AnthropicClaude\\claude.exe",
    "%LOCALAPPDATA%\\Programs\\Claude\\Claude.exe",
    "%LOCALAPPDATA%\\Programs\\claude\\Claude.exe",
    "%PROGRAMFILES%\\Claude\\Claude.exe",
    "%LOCALAPPDATA%\\Microsoft\\WindowsApps\\Claude.exe",
  ],
  dsh: [],
};

// PATH 上能直接敲出来的可执行名（对应各家的 App Paths / 内置别名）。
// 刻意不写 Codex.exe：OpenAI\Codex\bin 里的 codex.exe 是命令行版，
// 真去 spawn 它只会弹一个黑终端，用户要的是能聊天的桌面窗口。
const PATH_EXE_NAMES = {
  doubao: ["Doubao.exe"],
  gpt: ["ChatGPT.exe"],
  claude: ["claude.exe", "Claude.exe"],
  dsh: [],
};

function expandEnvPath(p) {
  return String(p || "").replace(/%([^%]+)%/g, (m, k) => process.env[k] || m);
}

// 开始菜单 / 桌面里翻 .lnk：搜到就说明本机装了桌面版
// 命中的名字里必须排除「卸载 / 安装程序 / 帮助」这类，否则 names 里一个「豆包」
// 就会把「卸载豆包.lnk」当成客户端，点一下弹出卸载程序（自检 --ws-probe 抓到过）。
// 桌面这一路不能省：有些程序（比如解压版的 Codex，主程序还叫 ChatGPT.exe）
// 装完只在桌面放一个快捷方式，开始菜单、注册表、Programs 目录全都没有痕迹。
const LNK_BAD = /(uninstall|unins\d*|卸载|移除|安装程序|setup|install|readme|帮助|help|changelog|更新|update)/i;

function findStartMenuLnk(names) {
  if (!names || !names.length) return "";
  const roots = [
    path.join(process.env.APPDATA || "", "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(process.env.ProgramData || "", "Microsoft", "Windows", "Start Menu", "Programs"),
    path.join(process.env.USERPROFILE || "", "Desktop"),
    path.join(process.env.PUBLIC || "C:\\Users\\Public", "Desktop"),
  ];
  const hits = [];
  const walk = (dir, depth) => {
    if (depth < 0 || !dir) return;
    let list = [];
    try {
      list = fs.readdirSync(dir, { withFileTypes: true });
    } catch (_) {
      return;
    }
    for (const d of list) {
      const full = path.join(dir, d.name);
      if (d.isDirectory()) {
        walk(full, depth - 1);
      } else if (/\.lnk$/i.test(d.name)) {
        const base = d.name.replace(/\.lnk$/i, "").toLowerCase();
        if (LNK_BAD.test(base)) continue;
        // 「Chrome 应用 / Edge 应用」永远只是网页 PWA，不是桌面客户端
        if (/chrome\s*应用|edge\s*应用|chrome apps/i.test(full)) continue;
        if (names.some((n) => base.indexOf(n.toLowerCase()) >= 0)) {
          // 命中了名字还要看它到底指不指向 exe；指向网页/空壳的不要，否则会把后面的好候选挡住
          if (!lnkIsWebShortcut(full)) hits.push(full);
        }
      }
    }
  };
  roots.forEach((r) => {
    if (r.length > 8) walk(r, 3);
  });
  return hits[0] || "";
}

// 开始菜单里的 .lnk 分两种：指向 exe 的是真桌面版，指向网址/浏览器/空壳的是假的。
// 判断"真桌面版"只有一个硬标准：它的 target 真的落在一个 exe 上。
// 光看二进制里有没有 ".exe" 字样不够 —— UWP/AppX 壳快捷方式（比如 DeepSeek Harness.lnk，822 字节）
// 里根本没有目标路径，却可能带图标路径之类含 .exe 的字符串。
// 这里直接用 Electron 的 shell.readShortcutLink 精确读，不依赖 PowerShell 和系统编码。
function lnkTargetOf(p) {
  try {
    const d = shell.readShortcutLink(p);
    return String((d && d.target) || "");
  } catch (_) {
    return null; // 读不出来（空壳 / UWP / 损坏）
  }
}

function lnkIsWebShortcut(p) {
  const t = lnkTargetOf(p);
  // 连 target 都读不出来：UWP 壳、损坏的快捷方式、指向协议名的，一律不算本机客户端
  if (t === null) return true;
  if (!t) return true;
  if (!/\.exe$/i.test(t)) return true;
  // target 是 exe、但其实是浏览器外壳（Chrome/Edge「安装为应用」的 PWA）
  if (/chrome_proxy|chrome\.exe|msedge\.exe|firefox\.exe|brave\.exe/i.test(t)) return true;
  return false;
}

// 在 PATH 里找一个 exe（等价于 Windows 的「App Paths」：装机时会把目录塞进 PATH）
function findExeOnPath(names) {
  const dirs = String(process.env.PATH || "").split(";").filter(Boolean);
  for (const d of dirs) {
    for (const n of names) {
      try {
        const p = path.join(d, n);
        if (fs.existsSync(p)) return p;
      } catch (_) {}
    }
  }
  return "";
}

// 只装了命令行版 Codex（npm 全局 codex.cmd / codex.ps1，或 OpenAI\Codex\bin\*\codex.exe）
// 这种情况不能当桌面客户端唤起：弹出来是个黑终端，用户反而更懵。
// 单独认出来，只用于把提示写准。
function findCodexCli() {
  const cli = findExeOnPath(["codex.cmd", "codex.ps1", "codex.exe", "codex"]);
  if (cli) return cli;
  try {
    const base = path.join(process.env.LOCALAPPDATA || "", "OpenAI", "Codex", "bin");
    if (fs.existsSync(base)) {
      for (const h of fs.readdirSync(base)) {
        const p = path.join(base, h, "codex.exe");
        if (fs.existsSync(p)) return p;
      }
    }
  } catch (_) {}
  return "";
}

// 找本机桌面版：返回 { kind: "exe" | "lnk", path } 或 null
function findDesktopApp(id) {
  const cached = settings.apps && settings.apps[id];
  if (cached && fs.existsSync(cached)) {
    if (/\.lnk$/i.test(cached) && lnkIsWebShortcut(cached)) {
      // 以前误存进来的网页快捷方式，别再当本机客户端
      delete settings.apps[id];
      saveSettings();
    } else {
      return { kind: /\.lnk$/i.test(cached) ? "lnk" : "exe", path: cached };
    }
  }
  const cands = APP_PROBES[id] || [];
  for (const raw of cands) {
    const p = expandEnvPath(raw);
    if (p && fs.existsSync(p)) {
      settings.apps = settings.apps || {};
      settings.apps[id] = p;
      saveSettings();
      return { kind: "exe", path: p };
    }
  }
  // PATH / App Paths：Start 菜单没建快捷方式、但装在 PATH 目录里的情况
  const exeNames = (PATH_EXE_NAMES[id] || []).slice();
  if (exeNames.length) {
    const onPath = findExeOnPath(exeNames);
    if (onPath) {
      settings.apps = settings.apps || {};
      settings.apps[id] = onPath;
      saveSettings();
      return { kind: "exe", path: onPath };
    }
  }
  const lnk = findStartMenuLnk((WORKSPACES[id] || {}).lnkNames);
  if (lnk && !lnkIsWebShortcut(lnk)) {
    // 快捷方式也存下来，下次开机不用再翻开始菜单
    settings.apps = settings.apps || {};
    settings.apps[id] = lnk;
    saveSettings();
    return { kind: "lnk", path: lnk };
  }
  return null;
}

function launchFound(id, found) {
  const ws = WORKSPACES[id];
  if (workWin && !workWin.isDestroyed()) workWin.hide();
  try {
    if (found.kind === "lnk") {
      shell.openPath(found.path);
    } else {
      spawn(found.path, [], { detached: true, stdio: "ignore", cwd: path.dirname(found.path) }).unref();
    }
    petToast("已唤起本机 " + ws.label);
    logLine(`[ws] desktop ${found.kind} ${found.path}`);
    return true;
  } catch (e) {
    petToast("唤起失败，改用网页：" + e.message);
    logLine(`[ws] desktop 失败 ${e && e.message}`);
    return false;
  }
}

// ---------------------------------------------------------------- 会话复用
// 网页版有个通病：loadURL 一次就是一个新会话。聊十次就是十条互不相干的记录，
// 上一句说过什么、让她记的东西，下一条会话里全都不在——利用率几乎为零。
// 做法：把「上次停在哪个会话」记进 settings，下次直接进那一条接着聊。
// 只看 URL 形态（各家会话页都有唯一 id），不依赖 DOM，页面改版也不怕。
// 会话 / 页面 id 的形态：豆包是 /chat/<id>，ChatGPT 是 /c/<id>，Claude 是 /chat/<id>。
// 只认「聊天会话」这一种。豆包还有「新工作任务 / 项目」（/work/...、/project/...），
// 里面也能发消息，但那是另一套东西——relay 一旦在任务里发，用户看到的就是
// 「怎么又开了一个新东西」。所以工作/项目页一律不当会话记，也不会被「回上次会话」拽进去。
const SESSION_PAT = /\/(?:c|chat|conversations?)\/([A-Za-z0-9_-]{8,})/;

function sessionUrlOf(id, url) {
  if (!url) return "";
  let u;
  try {
    u = new URL(url);
  } catch (_) {
    return "";
  }
  const base = WORKSPACES[id] && WORKSPACES[id].url ? WORKSPACES[id].url : "";
  let host = "";
  try {
    host = base ? new URL(base).host : "";
  } catch (_) {}
  // 跳到别的站（登录、验证码、外部跳转）别当成会话记下来
  if (host && u.host !== host) return "";
  if (/\/(login|signin|auth|callback|verify)/i.test(u.pathname)) return "";
  if (/^\/(chat|)\/?$/.test(u.pathname)) return ""; // 首页 / 新会话页
  if (!SESSION_PAT.test(u.pathname)) return "";
  return u.href;
}

// 打开时该进哪一页：记住的那条会话 → 否则默认入口
function startUrlFor(id) {
  const ws = WORKSPACES[id];
  if (!ws) return "";
  if (settings.sessionReuse === false) return ws.url;
  const kept = (settings.workspaceUrl || {})[id];
  if (kept && sessionUrlOf(id, kept)) {
    logLine(`[ws] 接着上次的会话 ${id} -> ${kept.slice(0, 90)}`);
    return kept;
  }
  return ws.url;
}

// 记下当前会话（只在真的变了才写盘，别每六秒刷一次 settings.json）
function rememberWorkUrl() {
  if (!workWin || workWin.isDestroyed()) return;
  let href = "";
  try {
    href = workWin.webContents.getURL();
  } catch (_) {}
  const id = settings.workspaceId || "doubao";
  const s = sessionUrlOf(id, href);
  if (!s) return;
  settings.workspaceUrl = settings.workspaceUrl || {};
  if (settings.workspaceUrl[id] === s) return;
  settings.workspaceUrl[id] = s;
  saveSettings();
  logLine(`[ws] 记住会话 ${id} -> ${s.slice(0, 90)}`);
}

function openWorkspace(id, opts) {
  const ws = WORKSPACES[id];
  if (!ws) return;
  settings.workspaceId = id;
  saveSettings();
  const forceWeb = !!(opts && opts.forceWeb);

  // 1) 能走本机桌面版就走本机。
  //    kind:"app"（DSH）必须走本机；preferLocal（ChatGPT / Claude）是「有就用，没有回网页」。
  //    踩过的坑：web 型无条件去开始菜单翻 lnk，翻到一个浏览器快捷方式就用 shell.openPath 打开，
  //    人已经进了网页、提示却写「已唤起本机」——所以 findDesktopApp 里死了这条：
  //    带 http 又不带 .exe 的快捷方式一律不算本机客户端。
  if (!forceWeb && (ws.kind === "app" || ws.preferLocal)) {
    const found = findDesktopApp(id);
    if (found && launchFound(id, found)) return;
  }
  // 2) kind:"app"（DSH）没扫到就让用户指路径；preferLocal 的 web 型不走这条路，直接回网页
  if (ws.kind === "app") {
    const exe = (settings.apps && settings.apps[id]) || ws.exe;
    if (!exe || !fs.existsSync(exe)) {
      petToast("还没指定 " + ws.label + " 程序");
      chooseAppFor(id);
      return;
    }
    if (workWin && !workWin.isDestroyed()) workWin.hide();
    try {
      spawn(exe, [], { detached: true, stdio: "ignore", cwd: path.dirname(exe) }).unref();
      petToast("已唤起 " + ws.label);
      logLine(`[ws] spawn ${exe}`);
    } catch (e) {
      petToast("唤起失败：" + e.message);
      logLine(`[ws] spawn 失败 ${e && e.message}`);
    }
    return;
  }

  // 3) 兜底走内嵌网页。优先回到「上次停在的那个会话」——
  //    直接 loadURL(首页) 每次都开一条新会话，聊十次就是十条互不相干的记录，
  //    上下文接不上、历史也翻不到，利用率几乎为零。
  const w = ensureWorkWindow();
  const target = startUrlFor(id);
  w.loadURL(target);
  w.setTitle(ws.label);
  w.show();
  w.focus();
  try {
    w.moveTop();
    // 桌宠和客户端都可能是置顶全屏，工作台不顶一下会被压在后面，
    // 而第一次用必须让用户看见它才能登录，所以先置顶 6 秒再放回去。
    w.setAlwaysOnTop(true, "screen-saver");
    setTimeout(() => {
      if (w && !w.isDestroyed()) w.setAlwaysOnTop(false);
    }, 6000);
  } catch (_) {}
  avoidPetOverlap(w.getBounds());
  // 措辞只说事实：网页版开了就说网页版开了。
  // 以前这里写「没找到本机 X 桌面版」，用户装了客户端、只是这一步本就该走网页时，
  // 看到这句会以为程序没扫到他的软件——实际上 relay 这条路是**故意**走网页的。
  if (forceWeb) logLine(`[ws] 对话通道走网页版 ${id} -> ${target}`);
  else if (id === "gpt") {
    const cli = findCodexCli();
    if (cli) logLine(`[ws] codex cli only -> ${cli}`);
  }
  petToast(ws.label + " 网页版已打开");
  // 这里以前打的是 ws.url（首页），可实际 loadURL 的是 target（可能是记住的会话），
  // 日志自己骗自己，排查「怎么又开新会话」时完全看不出来。打真实打开的那一页。
  logLine(`[ws] web ${id} -> ${target}`);

  // 自检：把工作台窗口画面截一份落盘，便于在没有输入注入的环境下核对渲染
  if (process.argv.includes("--ws-selftest")) {
    setTimeout(async () => {
      try {
        const img = await w.webContents.capturePage();
        fs.writeFileSync(path.join(LOG_DIR, `ws-shot-${id}.png`), img.toPNG());
        const probe = await w.webContents.executeJavaScript(
          "JSON.stringify({t:document.title,r:document.readyState,n:(document.body?document.body.innerText:'').slice(0,180)})"
        );
        logLine(`[ws] shot ${id} url=${w.webContents.getURL()} probe=${probe}`);
      } catch (e) {
        logLine(`[ws] shot fail ${e && e.message}`);
      }
    }, 16000);
  }
}

function hideWorkspace() {
  if (workWin && !workWin.isDestroyed()) {
    persistWorkBounds();
    workWin.hide();
  }
}

// 让当前客户端开一段新对话：网页类直接重新载入干净的会话地址，本机 App 只提示
function newConversation() {
  const id = settings.workspaceId || "doubao";
  const ws = WORKSPACES[id];
  if (!ws || ws.kind !== "web") {
    petToast(ws ? ws.label + " 是本机程序，新对话在它自己的窗口里点" : "先选个客户端");
    return;
  }
  if (!workWin || workWin.isDestroyed()) {
    openWorkspace(id);
    return;
  }
  workWin.loadURL(ws.url);
  workWin.setTitle(ws.label);
  workWin.show();
  workWin.focus();
  // 用户明确要一条新的：把记住的那条清掉。
  // 不清的话，下一句 relay 会以为「还停在首页」，又把他拽回旧会话里去。
  settings.workspaceUrl = settings.workspaceUrl || {};
  delete settings.workspaceUrl[id];
  saveSettings();
  petToast(ws.label + " 已开新对话");
  logLine(`[ws] new conversation ${id}`);
}

// 把客户端最后一条回复丢进剪贴板，方便贴到别处
async function copyLastReply() {
  if (!workWin || workWin.isDestroyed() || !workWin.isVisible()) {
    petToast("先把工作台打开");
    return;
  }
  let t = "";
  try {
    t = await workWin.webContents.executeJavaScript(replyPickerJs(), true);
  } catch (_) {}
  if (!t) {
    petToast("没抓到内容");
    return;
  }
  clipboard.writeText(t);
  petToast("已复制：" + t.slice(0, 16) + (t.length > 16 ? "…" : ""));
}

function applyAvatar(avatar) {
  settings.avatar = avatar === "live2d" ? "live2d" : "girl";
  saveSettings();
  if (!win || win.isDestroyed()) return;
  const on = settings.avatar === "girl" && girlOnStage();
  const v = GIRL_IDS.indexOf(settings.girlVer) >= 0 ? settings.girlVer : "xinglan";
  win.webContents
    .executeJavaScript(
      `(window.__dbGirl && (window.__dbGirl.setVersion(${JSON.stringify(v)}), window.__dbGirl.setOn(${on})), true)`
    )
    .catch(() => {});
  // 建模跟着人走：换人就换模型。这位没建模（空串）时页面会自己退回立绘，
  // 不会出现「换了人还站着上一位的模型」。
  win.webContents
    .executeJavaScript(
      `(window.__dbGirl && window.__dbGirl.live2dReload ? (window.__dbGirl.live2dReload(${JSON.stringify(l2dModelOf(v))}), true) : false)`
    )
    .catch(() => {});
  // 3D 也一样跟着人走
  win.webContents
    .executeJavaScript(
      `(window.__dbGirl && window.__dbGirl.vrmReload ? (window.__dbGirl.vrmReload(${JSON.stringify(vrmModelOf(v))}), true) : false)`
    )
    .catch(() => {});
  // 聊天消息里那个小圆头像跟着换人（底座原生用的是 /avatars/xxx.png，也就是最初版）
  win.webContents
    .executeJavaScript(`(window.__dbFace && window.__dbFace.sync(), true)`)
    .catch(() => {});
  // 她回屋了，底下那层 Live2D 也别露出来（不然"都回屋"还站着个毛）
  win.webContents
    .executeJavaScript(
      `(function(){
        var hide = ${on ? "false" : "true"};
        Array.prototype.forEach.call(document.querySelectorAll('canvas'), function (c) {
          if (c.id === 'db-girl-canvas') return;
          c.style.opacity = hide ? '0' : '';
          c.style.pointerEvents = hide ? 'none' : '';
        });
        return true;
      })()`,
      true
    )
    .catch(() => {});
}

function girlAnim(name) {
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript(
      `(window.__dbGirl ? (window.__dbGirl.anim(${JSON.stringify(name)}), 'ok@' + window.__dbGirl.version() + ' ' + window.__dbGirl.seqState()) : 'no-girl')`
    )
    .then((r) => logLine(`[anim] ${name} -> ${r}`))
    .catch((e) => logLine(`[anim] ${name} ERROR ${e && e.message}`));
}

function girlBlinkHold() {
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript("(window.__dbGirl && window.__dbGirl.blinkHold(), true)")
    .catch(() => {});
}

// 这一轮的话该落在谁的窗里：喊了谁就落谁的脚下，没点名就落主窗那位。
// 以前只有主窗有气泡，所以喊豆包、喊 ChatGPT，字也全飘在星澜身上——对不上人。
function sayTargetWin() {
  const id = currentSpeakerId();
  const hostId = GIRL_IDS.indexOf(settings.girlVer) >= 0 ? settings.girlVer : "xinglan";
  if (id && id !== hostId) {
    const c = companions.get(id);
    if (c && !c.isDestroyed()) return { w: c, id, companion: true };
  }
  if (win && !win.isDestroyed()) return { w: win, id: hostId, companion: false };
  return null;
}

// 语音生命周期的两下（准备出声 / 说完了），跟着目标窗走
function sayCtl(cmd) {
  const tgt = sayTargetWin();
  if (!tgt) return;
  try {
    if (tgt.companion) {
      tgt.w.webContents.send("companion-speak", cmd === "start" ? "start" : "end");
      return;
    }
    tgt.w.webContents
      .executeJavaScript(
        cmd === "start"
          ? "window.__dbSpeakStart && window.__dbSpeakStart(), true"
          : "window.__dbSpeakEnd && window.__dbSpeakEnd(), true",
        true
      )
      .catch(() => {});
  } catch (_) {}
}

// 让她开口（只写字幕气泡；语音是否出声由麦克风/静音开关决定）
// kind: "ai" 她说的 / "me" 我说的（语音提问时先把我这句话摆出来）
function showSay(kind, text, ms) {
  const tgt = sayTargetWin();
  if (!tgt) return;
  const t = String(text == null ? "" : text);
  if (!t.trim()) return;
  const k = kind === "me" ? "me" : "ai";
  // 「有回答进来」的统一打点：waitForReply 靠它判断这轮到底有没有人回话。
  // notice 是我们自己发的提示（「还在算…」「模型没回话」），不算回答，不能刷新这个点，
  // 否则提示本身会把「没等到回答」的判断给骗过去。
  if (k === "ai" && kind !== "notice") global.__lastAiAt = Date.now();
  const wait = ms === undefined || ms === null ? -1 : Number(ms);
  const n = Number.isFinite(wait) ? wait : -1;
  if (tgt.companion) {
    try {
      tgt.w.webContents.send("companion-say", { kind: k, text: t, ms: n });
    } catch (_) {}
    return;
  }
  tgt.w.webContents
    .executeJavaScript(
      `window.__dbSay ? window.__dbSay(${JSON.stringify(k)}, ${JSON.stringify(t)}, ${n}) : false`,
      true
    )
    .catch(() => {});
}

// 默认 -1 = 挂起：先显示，等后端「说话中」结束再按「气泡停留」计时
function sayToPet(text, ms) {
  showSay("ai", text, ms === undefined ? -1 : ms);
}

// ---------------------------------------------------------------- 干活：往谁窗里说话、任务卡、交接
function shortText(s, n) {
  const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return t.length > (n || 40) ? t.slice(0, n || 40) + "…" : t;
}
function hostAgentId() {
  return GIRL_IDS.indexOf(settings.girlVer) >= 0 ? settings.girlVer : "xinglan";
}
function agentName(id) {
  const l = GIRL_LABELS[id];
  if (!l) return "";
  return l.split("·")[0].trim();
}
// 某个角色的窗：主窗那位在 win 里，其余在场的是各自的 companion 窗
function winOfAgent(id) {
  if (!win || win.isDestroyed()) return null;
  if (id === hostAgentId()) return { w: win, id, companion: false };
  const c = companions && companions.get(id);
  if (c && !c.isDestroyed()) return { w: c, id, companion: true };
  return null;
}
// 定向说话：谁干活谁出声，别把别人的活报在星澜脚下
function sayToAgent(id, text, ms) {
  const t = String(text == null ? "" : text).trim();
  if (!t) return false;
  const tgt = winOfAgent(id);
  if (!tgt) return false;
  const wait = ms === undefined ? -1 : ms;
  try {
    if (tgt.companion) {
      tgt.w.webContents.send("companion-say", { kind: "ai", text: t, ms: wait });
    } else {
      tgt.w.webContents
        .executeJavaScript(`window.__dbSay && window.__dbSay('ai', ${JSON.stringify(t)}, ${wait})`, true)
        .catch(() => {});
    }
    return true;
  } catch (_) {
    return false;
  }
}
// ---------------------------------------------------------------- 任务小卡窗（一人一张牌，里面能展开）
// 演进过两回：最早塞进人物窗（同伴窗太窄，字挤成一列）→ 后来一任务一张卡
// （能同时看几件活，但活一多，屏幕上就糊满小牌子）→ 现在「一人一张牌」：
//   · 只有一件活 → 就一行，跟以前一样；
//   · 好几件活 → 默认只露最要紧的一行，点右上角「3 个活」展开成列表；
// 每行都写清楚这活走的哪条路（本地工具 / 模型 / 客户端），点哪行进哪行。
const cardWins = new Map(); // agentId -> BrowserWindow
const taskCards = new Map(); // taskId -> 最近一次推的卡（数据源）
const cardOwner = new Map(); // taskId -> agentId
const cardOpen = new Map(); // agentId -> 列表是否展开
const CARD_W = 300;
const CARD_HEAD = 30;
const CARD_ROW = 42;
const CARD_PAD = 8;
const CARD_MAXROWS = 5;
const ROUTE_TXT = { local: "本地工具", model: "模型", client: "客户端" };
// 牌上先显示谁：「等你动手」的最要紧（要你点客户端），其次「在干」，再排队，最后是收工的
const STATE_ORDER = { wait: 0, running: 1, queued: 2, done: 3, fail: 4 };

function cardsOfAgent(agentId) {
  const out = [];
  for (const [tid, c] of taskCards) {
    if (c && cardOwner.get(tid) === agentId) out.push(tid);
  }
  return out;
}

// 这个人的活，按「正在干 > 排队 > 等你 > 完成 > 没成」排，同档里新的在前
function cardListOf(agentId) {
  const list = cardsOfAgent(agentId).map((tid) => taskCards.get(tid)).filter(Boolean);
  list.sort((a, b) => {
    const sa = STATE_ORDER[a.state] == null ? 9 : STATE_ORDER[a.state];
    const sb = STATE_ORDER[b.state] == null ? 9 : STATE_ORDER[b.state];
    if (sa !== sb) return sa - sb;
    return (b.at || 0) - (a.at || 0);
  });
  return list;
}

function cardHeight(n, open) {
  const rows = open ? Math.min(Math.max(n, 1), CARD_MAXROWS) : 1;
  const extra = n > rows ? 18 : 0; // 底下多一行「还有 N 个」
  return CARD_PAD * 2 + CARD_HEAD + rows * CARD_ROW + extra + 6; // +6 给底部阴影留缝
}

// 自检用：这个人名下最要紧的那张卡 / 那扇牌子
function cardOfAgent(agentId) {
  const l = cardListOf(agentId);
  return l.length ? l[0] : null;
}
function winOfAgentCard(agentId) {
  const w = cardWins.get(agentId);
  return w && !w.isDestroyed() ? w : null;
}

// 牌子贴人的位置：先贴左边（人朝右站，左边空得多），左边不够贴右边，最后夹回工作区
function taskCardPos(agentId, h) {
  const tgt = winOfAgent(agentId);
  if (!tgt || !tgt.w || tgt.w.isDestroyed() || !tgt.w.isVisible()) return null;
  const b = tgt.w.getBounds();
  let area = null;
  try {
    area = screen.getDisplayMatching(b).workArea;
  } catch (_) {}
  if (!area) area = { x: 0, y: 0, width: 1920, height: 1080 };
  const H = Math.max(60, h || 96);
  let x = b.x - CARD_W - 8;
  if (x < area.x + 2) x = b.x + b.width + 8;
  if (x + CARD_W > area.x + area.width - 2) x = area.x + area.width - CARD_W - 2;
  if (x < area.x + 2) x = area.x + 2;
  let y = Math.round(b.y + b.height * 0.18);
  if (y + H > area.y + area.height - 2) y = area.y + area.height - H - 2;
  if (y < area.y + 2) y = area.y + 2;
  return { x: Math.round(x), y: Math.round(y) };
}

function ensureCardWin(agentId) {
  let w = cardWins.get(agentId);
  if (w && !w.isDestroyed()) return w;
  w = new BrowserWindow({
    width: CARD_W,
    height: cardHeight(1, false),
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    resizable: false,
    movable: false,
    skipTaskbar: true,
    focusable: false,
    hasShadow: false,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      // 必须开隔离：preload 用 contextBridge 才能把 window.electron 交出去，
      // 关掉隔离时 contextBridge 直接抛错，页面就收不到消息（第一次卡是空白的就这么来的）
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  try {
    w.setAlwaysOnTop(true, "screen-saver");
    // 这张牌整张都能点（点某一行进去、点右上角展开），所以不再穿透；
    // 牌子本身只有一小块，而且贴在人物旁边，不会挡住人物身上的点击。
    w.setIgnoreMouseEvents(false);
  } catch (_) {}
  w.loadFile(path.join(__dirname, "taskcard.html"), { query: { owner: agentId } });
  // 透明窗第一次 show 之前常常还没画出内容（截出来一片白），
  // 所以跟同伴窗一个规矩：等 ready-to-show 再露面，中间先记着「待显示」。
  w.once("ready-to-show", () => {
    if (!w || w.isDestroyed()) return;
    w.__ready = true;
    if (w.__wantShow) {
      try {
        w.showInactive();
      } catch (_) {
        try { w.show(); } catch (_e) {}
      }
    }
  });
  w.webContents.on("did-fail-load", (_e, code, desc) => logLine(`[taskcard] 加载失败 ${code} ${desc}`));
  w.webContents.on("render-process-gone", (_e, d) => logLine(`[taskcard] 渲染进程没了 ${JSON.stringify(d)}`));
  w.webContents.on("did-finish-load", () => {
    logLine(`[taskcard] ${agentId} 页面就绪`);
    sendCardList(agentId);
  });
  w.on("closed", () => {
    cardWins.delete(agentId);
  });
  cardWins.set(agentId, w);
  return w;
}

// 把这个人名下的活推给牌子（列表形态；不展开时只给一行）
function sendCardList(agentId) {
  const w = cardWins.get(agentId);
  if (!w || w.isDestroyed()) return;
  const list = cardListOf(agentId);
  const open = !!cardOpen.get(agentId) || list.length <= 1;
  const shown = list.slice(0, open ? CARD_MAXROWS : 1);
  const payload = {
    name: agentName(agentId) || agentId,
    total: list.length,
    open,
    rows: shown.map((c) => ({
      id: c.id,
      goal: c.goal || "",
      state: c.state || "running",
      stateLabel: c.stateLabel || "",
      note: c.note || "",
      route: c.route || "",
      routeTxt: ROUTE_TXT[c.route] || "—",
      client: c.client || "",
      at: c.at || 0,
    })),
    more: Math.max(0, list.length - shown.length),
  };
  try {
    w.webContents.send("card-list", payload);
  } catch (_) {}
}

// 重排这张牌：高度跟活的数量走，位置跟着人走
function renderAgentCard(agentId) {
  const list = cardListOf(agentId);
  if (!list.length) {
    hideCardWin(agentId);
    return;
  }
  if (settings.taskCard === false) {
    hideCardWin(agentId);
    return;
  }
  const tgt = winOfAgent(agentId);
  if (!tgt) return; // 人不在场就不挂牌子
  const open = !!cardOpen.get(agentId) || list.length <= 1;
  const h = cardHeight(list.length, open);
  const w = ensureCardWin(agentId);
  const p = taskCardPos(agentId, h);
  if (p) {
    try {
      w.setBounds({ x: p.x, y: p.y, width: CARD_W, height: h });
    } catch (_) {}
  }
  w.__wantShow = true;
  sendCardList(agentId);
  if (w.__ready && !w.isVisible()) {
    try {
      w.showInactive();
    } catch (_) {
      try { w.show(); } catch (_e) {}
    }
  }
  scheduleCardAutoHide(agentId, list);
}

// 这个人的活全都办完/没成、又没客户端可跳 → 牌子留 6 秒（让人看清结果）自己收走。
// 「等你」和「在干」永远不自动收，那是他要点的东西。
const cardHideTimers = new Map();
function scheduleCardAutoHide(agentId, list) {
  const old = cardHideTimers.get(agentId);
  if (old) {
    clearTimeout(old);
    cardHideTimers.delete(agentId);
  }
  const settled = list.length > 0 && list.every((c) => c.state === "done" || c.state === "fail");
  if (!settled) return;
  const t = setTimeout(() => {
    cardHideTimers.delete(agentId);
    hideCardWin(agentId);
  }, 6000);
  cardHideTimers.set(agentId, t);
}

// 收起这张牌，连同名下的活一起撤掉（人的活全结束、人下场、关掉任务卡开关时用）
function hideCardWin(agentId) {
  const ht = cardHideTimers.get(agentId);
  if (ht) {
    clearTimeout(ht);
    cardHideTimers.delete(agentId);
  }
  const w = cardWins.get(agentId);
  cardsOfAgent(agentId).forEach((tid) => {
    taskCards.delete(tid);
    cardOwner.delete(tid);
  });
  if (!w || w.isDestroyed()) return;
  logLine(`[taskcard] 收起 ${agentId} 的牌子`);
  w.__wantShow = false;
  try {
    w.webContents.send("card-list", null);
  } catch (_) {}
  try {
    w.hide();
  } catch (_) {}
}

// 这个人名下的牌全收（人下场、关掉任务卡开关时用）
function hideCardsOf(agentId) {
  hideCardWin(agentId);
}

// 角色旁边的牌：一人一张，里面一活一行
function sendTaskCard(agentId, card) {
  if (!card || !card.id) return;
  const tid = String(card.id);
  if (settings.taskCard === false) {
    hideCardWin(agentId);
    return;
  }
  taskCards.set(tid, Object.assign({}, card, { name: agentName(agentId) || agentId, owner: agentId }));
  cardOwner.set(tid, agentId);
  logLine(
    `[taskcard] ${agentId}/${tid} 推卡 state=${card.state || "-"} route=${card.route || "-"} client=${card.client || "-"}`
  );
  renderAgentCard(agentId);
}
// 人物被拖走 / 换大小 / 换人上场下场的时，牌子跟着走；人没了就收
setInterval(() => {
  if (!cardWins.size) return;
  for (const [agentId, w] of cardWins) {
    if (!w || w.isDestroyed()) {
      cardWins.delete(agentId);
      continue;
    }
    if (!w.isVisible()) continue;
    const list = cardListOf(agentId);
    if (!list.length) {
      hideCardWin(agentId);
      continue;
    }
    const open = !!cardOpen.get(agentId) || list.length <= 1;
    const h = cardHeight(list.length, open);
    const p = taskCardPos(agentId, h);
    if (!p) {
      hideCardWin(agentId);
      continue;
    }
    const cb = w.getBounds();
    if (Math.abs(cb.x - p.x) > 2 || Math.abs(cb.y - p.y) > 2 || Math.abs(cb.height - h) > 2) {
      try {
        w.setBounds({ x: p.x, y: p.y, width: CARD_W, height: h });
      } catch (_) {}
    }
  }
}, 500);

// 产物统一落在 userdata/products，完整面板「产物」栏会自动收进去
// 自动发送：off = 只复制 | paste = 自动 Ctrl+V | send = 再补回车
function setAutoSend(mode) {
  const m = mode === "paste" || mode === "send" ? mode : "off";
  settings.autoSend = m;
  saveSettings();
  const label = { off: "关（只复制）", paste: "只填入", send: "填入并发送" }[m];
  if (typeof petToast === "function") petToast("自动发送 · " + label);
  logLine(`[send] 自动发送=${m}`);
  return m;
}

// 真正按键：交给 sendkeys.ps1（它自己负责抢前台、核对前台进程、再发 Ctrl+V/回车）。
// 抢不到前台就退化成「只复制」，绝不往别的窗口里瞎按。
// 踩过的坑：这里以前直接拿 path.basename(路径) 当进程名，传进来的是 .lnk（比如桌面的 Codex.lnk）
// 就变成 Get-Process -Name "Codex.lnk"，永远找不到窗口 → 每次都报「没找到客户端窗口」，
// 用户看到的就是「明明装了客户端却老走网页」。现在先把 lnk 解析成真正的 exe 再取名字。
function procNameOf(p) {
  let exe = String(p || "");
  if (/\.lnk$/i.test(exe)) {
    const t = lnkTargetOf(exe);
    if (t) exe = t;
  }
  return path.basename(exe).replace(/\.exe$/i, "");
}

function runSendKeys(exePath, mode, delayMs) {
  const exe = procNameOf(exePath);
  if (!exe || /\.lnk$/i.test(exe)) {
    logLine("[send] 拿不到进程名（快捷方式没解析出 exe），跳过自动发送");
    return;
  }
  const ps1 = path.join(__dirname, "sendkeys.ps1");
  if (!fs.existsSync(ps1)) {
    logLine("[send] 找不到 sendkeys.ps1，跳过自动发送");
    return;
  }
  let p;
  try {
    p = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-File", ps1, "-Proc", exe, "-Mode", mode],
      { windowsHide: true }
    );
  } catch (e) {
    logLine(`[send] 起不来 powershell：${e && e.message}`);
    return;
  }
  let out = "";
  p.stdout.on("data", (d) => (out += d.toString()));
  p.stderr.on("data", (d) => (out += d.toString()));
  p.on("close", (code) => {
    const s = String(out).trim().replace(/\s+/g, " ").slice(0, 120);
    logLine(`[send] ${exe} ${mode} -> exit=${code} ${s}`);
    // 解压版 / 微软商店版的客户端冷启动要好几秒，第一下常常还没窗口。
    // 以前这里直接放弃（用户以为「自动发送坏了」），现在隔 3 秒补一次，最多补一次。
    if (code === 2 && !delayMs) {
      logLine(`[send] ${exe} 窗口还没起来，3 秒后补一次`);
      setTimeout(() => runSendKeys(exePath, mode, 3000), 3000);
      return;
    }
    if (typeof petToast !== "function") return;
    if (code === 0) petToast(mode === "send" ? "已填入并发送" : "已填入，按回车就发");
    else if (code === 3) petToast("客户端没抢到前台，内容在剪贴板，你粘一下");
    else if (code === 2) petToast("没找到客户端窗口，内容在剪贴板");
    else petToast("自动发送没成，内容还在剪贴板");
  });
}

function writeToProducts(name, text) {
  const dir = path.join(DATA_DIR, "products");
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
  const safe = String(name || "产物.md").replace(/[\\/:*?"<>|]/g, "_").slice(0, 120);
  const full = path.join(dir, safe);
  fs.writeFileSync(full, String(text == null ? "" : text), "utf8");
  return full;
}
// 桌面/客户端别的地方弹确认框：主窗在小、可能被挡，挂在最前面那个已有的窗上
function askWorkConfirm(o) {
  const opts = {
    type: "question",
    title: o && o.title ? o.title : "确认一下",
    message: (o && o.message) || "",
    detail: (o && o.detail) || "",
    buttons: (o && o.buttons) || ["继续", "算了"],
    defaultId: 1,
    cancelId: 1,
    noLink: true,
  };
  const parent = consoleWin && !consoleWin.isDestroyed() ? consoleWin : workWin && !workWin.isDestroyed() ? workWin : null;
  return parent
    ? dialog.showMessageBox(parent, opts).then((r) => r.response === 0)
    : dialog.showMessageBox(opts).then((r) => r.response === 0);
}
// 多选一：返回按钮下标（0/1/2…）。删除这种「留底 / 直接删 / 算了」三选一用它。
function askWorkPick(o) {
  const opts = {
    type: "question",
    title: (o && o.title) || "选一个",
    message: (o && o.message) || "",
    detail: (o && o.detail) || "",
    buttons: (o && o.buttons) || ["继续", "算了"],
    defaultId: 0,
    cancelId: (o && o.buttons ? o.buttons.length - 1 : 1),
    noLink: true,
  };
  const parent = consoleWin && !consoleWin.isDestroyed() ? consoleWin : workWin && !workWin.isDestroyed() ? workWin : null;
  const p = parent ? dialog.showMessageBox(parent, opts) : dialog.showMessageBox(opts);
  return p.then((r) => r.response).catch(() => opts.cancelId);
}
// 本地工具干不了的活：把任务包写出来、复制到剪贴板，并打开对应客户端
function openAppWithClipboard(id, text) {
  try {
    clipboard.writeText(String(text || ""));
  } catch (_) {}
  const ws = WORKSPACES[id];
  if (!ws) return "";
  let found = null;
  try {
    found = findDesktopApp(id);
  } catch (_) {}
  openWorkspace(id, { forceWeb: !found });
  logLine(`[task] 交接给 ${ws.label} · ${found ? "本机 " + shortText(found.path, 60) : "网页版"} · 任务包已复制`);
  // 用户开了「自动发送」，且确实唤起了本机客户端，才替他去按那两下。
  // 唤起是异步的，留出 1.6 秒等窗口到前台；窗口还没起来时 runSendKeys 会自己隔 3 秒补一次。
  if (found && (settings.autoSend === "paste" || settings.autoSend === "send")) {
    setTimeout(() => runSendKeys(found.path, settings.autoSend), 1600);
  }
  return (found ? "已唤起本机 " : "已打开网页版 ") + ws.label;
}

// 这句话是「活」吗？是就接过来，按规则派给该干的人。
// 规则（用户 2026-12-25 定）：①谁被点名谁负责到底；②只有星澜会派；
// ③指定者外派只有两种合法情形：用户明说外包/找人，或她先问一句；④被派者不再转派。
async function handleTaskIntent(t) {
  // 判「这是不是一件活」有两道门槛，任一过了就接：
  //   ① 关键词认得（isTaskText：有干活的动词 + 有具体对象）
  //   ② 本地工具里有现成的招（plan 认得出要动哪个工具）——「列一下 E 盘根目录有哪些文件夹」
  //      这种句子没有「帮我/把」也能落到 list，它就是件活，不该在聊天里答一句就算完。
  // 但「为什么/怎么办/是什么」这类是求解释求建议，工具再有招也先让模型说人话。
  let ruled0 = null;
  try {
    ruled0 = work.planFor(t);
  } catch (_) {}
  const askExplain = /(为什么|为啥|怎么回事|什么原因|是什么|什么意思|有啥区别|怎么办|能不能|可不可以)/.test(t);
  if (!work.isTaskText(t) && !(ruled0 && !askExplain)) return false;
  const ad = detectAddressee(t);
  const host = hostAgentId();
  const asked = ad && ad.act === "address" ? ad.id : "";
  const outsource = /(外包|找人|叫人|叫.{1,4}一起|转给|派给|让.{1,4}(帮我|来帮)|找人帮)/.test(t);
  const kind = work.pickKind(t);
  let owner = asked || host;
  let by = "";
  if (!asked) {
    // 没点名 = 星澜接。她按能力表决定派给谁，并当场播报
    const pick = work.agentFor(kind);
    if (kind !== "other" && pick && pick !== host) {
      owner = pick;
      by = host;
      if (getTroupe().indexOf(pick) < 0) {
        toggleTroupe(pick);
        logLine(`[task] 派活前先把 ${pick} 请上场`);
      }
    }
  } else if (outsource) {
    // 点名了又明说外包：允许她转手（只有这一种情况可以不问就转）
    const pick = work.agentFor(kind);
    if (pick && pick !== asked) {
      owner = pick;
      by = asked;
    }
  }
  if (by) sayToAgent(by, `这活我让 ${agentName(owner) || owner} 来。`);
  logLine(`[task] 接活 ${kind} → ${owner}${by ? "（" + by + " 派的）" : ""}：${shortText(t, 40)}`);
  if (!work.isTaskText(t) && ruled0) {
    logLine(`[task] 关键词没认出，但本地工具有招（${ruled0.tool}），照样当活接、照样挂卡`);
  }
  // 规则认得出的活 → 照老路直接干；规则认不出（plan=null）→ 先请模型挑工具。
  // 模型挑得出就本地真跑（这是「聪明的 API 终于有手」），挑不出再出任务包，人感觉不到差别。
  let ruled = ruled0;
  if (!ruled) {
    try {
      ruled = work.planFor(t);
    } catch (_) {}
  }
  const brainOn = settings.toolBrain !== false;
  // 工程级的量（管理系统 / 平台 / 网站 / 整套）：本地这个 7B 模型只会吐一个空壳 index.html，
  // 与其给你一张假的「工程写好了」，不如直接打包交客户端——卡片挂「等你」，你点一下就能看它干。
  const bigJob = work.isBigProject(t);
  if (bigJob) {
    sayToAgent(owner, "这活是工程级的量，本地小模型写不出来，我直接打包交客户端。");
    logLine(`[task] 工程级，跳过本地模型，直接交客户端：${shortText(t, 30)}`);
  }
  const p = (async () => {
    if (bigJob) {
      return await work.run(t, owner, { by: by, forceClient: "工程级的活（" + shortText(t, 20) + "），本地小模型写出来也是空壳" });
    }
    if (!ruled && brainOn) {
      sayToAgent(owner, "本地工具里没现成的做法，我去问问模型怎么写（走模型，不是客户端）。");
      logLine(`[brain] 规则没招，问模型：${shortText(t, 30)}`);
      let r = null;
      try {
        r = await brain.drive(t, { owner: owner, by: by });
      } catch (e) {
        logLine(`[brain] 抛错 ${e && e.message}`);
      }
      if (r && r.acted && r.acted.length) {
        // 模型收尾那句优先；它没说完（第二跳挂了）就用工具自己报的结果，别只报「办了 N 件」
        const line = String(r.reply || r.acted.map((a) => a.note).filter(Boolean).join("；") || "办了 " + r.acted.length + " 件").trim();
        sayToAgent(owner, shortText(line, 90));
        logLine(`[brain] 模型接住了 ${r.acted.length} 件（${r.provider || "?"}/${r.model || "?"}）：${r.acted.map((a) => a.tool + ":" + a.state).join(",")}`);
        return {
          state: r.acted.every((a) => a.state === "done") ? "done" : "wait",
          note: line,
          byBrain: true,
          acted: r.acted,
        };
      }
      logLine(`[brain] 模型没接：${shortText((r && (r.why || r.reply)) || "没选工具", 70)} → 退回任务包`);
    }
    return await work.run(t, owner, {
      by: by,
      // 被派的人先自己说一句「接手」，免得用户以为还是星澜在答
      line: by ? "接手：" + shortText(t, 26) : "收到：" + shortText(t, 26) + "。我先看看怎么下手。",
    });
  })();
  p.then((res) => {
    if (by) {
      const st = res.state === "done" ? "搞定了" : res.state === "wait" ? "把任务包交出去了" : "没干成";
      sayToAgent(by, `汇报：${agentName(owner) || owner}${st}——${shortText(res.note, 38)}`);
    }
  }).catch((e) => logLine(`[task] 异常 ${e && e.message}`));
  return true;
}

// 客户端接力这条路上，回复是外部网页吐的：声音不会经过底座，桌宠也拿不到它的音频。
// 所以这段回复由桌宠自己念一遍，念完再让气泡开始计「气泡停留」。
// 出声顺序：本机 SAPI（Windows Huihui，离线、基本秒出）→ edge-tts（要联网，慢，常超时）→ 出不来就只出字
let ttsLiveAt = 0;
let speakingActive = false; // 正在「她说话」这一段里：打断判定只在它开着时才动手

function ttsPlayFile(file, stamp, tag) {
  if (!win || win.isDestroyed()) return true;
  let buf = null;
  try {
    buf = fs.readFileSync(file);
  } catch (_) {}
  if (!buf || buf.length < 1024) return false;
  if (stamp !== ttsLiveAt) return true; // 中途又来了新的一句，这条已经过时
  // 页面是 http://127.0.0.1:12393 的，file:// 会被 Chromium 直接拦掉
  // （Not allowed to load local resource），所以走 IPC 把音频字节送到页面用 Blob 播
  const mime = /\.mp3$/i.test(file) ? "audio/mpeg" : "audio/wav";
  const tgt = sayTargetWin();
  if (!tgt) return true;
  logLine(`[tts] 念 ${buf.length}B via ${tag} -> ${tgt.id}`);
  try {
    if (tgt.companion) tgt.w.webContents.send("companion-voice", { mime, data: buf });
    else tgt.w.webContents.send("db-voice", { mime, data: buf });
  } catch (_) {}
  // 粗估这句话念多久（16k/16bit 单声道 ≈ 32 字节/毫秒），念完就把「她正在说」放掉，
  // 免得一句话讲完十分钟了，你随口一响还被当成「插话」把她打断一次。
  const ms = Math.max(1200, Math.round(buf.length / 32) + 400);
  const myStamp = stamp;
  setTimeout(() => {
    if (myStamp === ttsLiveAt) speakingActive = false;
  }, ms);
  // 自检（--interrupt-test）：她刚开口，3 秒后假装用户插了一句，
  // 看这一句会不会立刻被掐掉、网页那边「停止生成」有没有按下去。
  if (global.__interruptTest) {
    global.__interruptTest = false;
    global.__itDone2 = true;
    setTimeout(() => {
      speakingActive = true; // 真实场景里这句一定是 true（正在念）
      logLine("[selftest] 模拟插话");
      interruptAll("你插话了");
    }, 3000);
  }
  return true;
}

function ttsEndNow() {
  speakingActive = false;
  sayCtl("end");
}

function speakText(text) {
  const clean = String(text || "").trim();
  if (!clean) return;
  if (settings.voiceOn === false) {
    logLine("[tts] 麦克风关着，只出字不出声");
    ttsEndNow();
    return;
  }
  speakingActive = true;
  ttsLiveAt = Date.now();
  const stamp = ttsLiveAt;
  const line = clean.slice(0, 300);
  // 告诉气泡「声音正在准备」：把 6 秒兜底撤掉，免得合成慢的时候气泡先自己开始计时
  // （缩口失败时回溯，下面的兜底会接住）
  sayCtl("start");

  // ① 本机语音：powershell + System.Speech，直接吐 wav，不联网
  const wav = path.join(DATA_DIR, "tts-live.wav");
  try {
    fs.unlinkSync(wav);
  } catch (_) {}
  const sapiRate = Math.max(-10, Math.min(10, Math.round(Number(settings.voiceSpeed || 0) * 4)));
  const b64 = Buffer.from(line, "utf8").toString("base64");
  const script =
    "Add-Type -AssemblyName System.Speech; " +
    "$s = New-Object System.Speech.Synthesis.SpeechSynthesizer; " +
    "try { $s.SelectVoice('Microsoft Huihui Desktop') } catch {}; " +
    `$s.Rate = ${sapiRate}; $s.Volume = 100; ` +
    `$s.SetOutputToWaveFile('${wav}'); ` +
    `$t = [Text.Encoding]::UTF8.GetString([Convert]::FromBase64String('${b64}')); ` +
    "$s.Speak($t); $s.Dispose()";
  const enc = Buffer.from(script, "utf16le").toString("base64");

  const goEdge = () => {
    // ② 兜底：edge-tts（在线音色，慢）
    const voiceId = petState.voice || "zh-CN-XiaoxiaoNeural";
    const speed = Number(settings.voiceSpeed || 0);
    const rate = (speed >= 0 ? "+" : "") + Math.max(-100, Math.min(200, Math.round(speed * 100))) + "%";
    const out = path.join(DATA_DIR, "tts-live.mp3");
    try {
      fs.unlinkSync(out);
    } catch (_) {}
    let ps2;
    try {
      ps2 = spawn(
        PY,
        ["-m", "edge_tts", "--text", line, "--voice", voiceId, "--rate", rate, "--write-media", out],
        { cwd: REPO, windowsHide: true }
      );
    } catch (e) {
      logLine(`[tts] spawn 失败 ${e && e.message}`);
      ttsEndNow();
      return;
    }
    let err = "";
    ps2.stderr.on("data", (d) => (err += d.toString("utf8")));
    const killAt = setTimeout(() => {
      try {
        ps2.kill();
      } catch (_) {}
    }, tune("ttsEdgeMs"));
    ps2.on("error", () => clearTimeout(killAt));
    ps2.on("close", (code) => {
      clearTimeout(killAt);
      if (stamp !== ttsLiveAt) return;
      if (!ttsPlayFile(out, stamp, "edge-tts")) {
        logLine(`[tts] 合成失败 code=${code} ${err.slice(-160)}`);
        ttsEndNow();
      }
    });
  };

  let ps1;
  try {
    ps1 = spawn(
      "powershell.exe",
      ["-NoProfile", "-NonInteractive", "-WindowStyle", "Hidden", "-EncodedCommand", enc],
      { windowsHide: true }
    );
  } catch (e) {
    logLine(`[tts] sapi spawn 失败 ${e && e.message}`);
    goEdge();
    return;
  }
  let sapiDone = false;
  const sapiKill = setTimeout(() => {
    if (sapiDone) return;
    try {
      ps1.kill();
    } catch (_) {}
    logLine("[tts] sapi 超时，改走 edge-tts");
    if (stamp === ttsLiveAt) goEdge();
  }, tune("ttsSapiMs"));
  ps1.on("error", (e) => {
    clearTimeout(sapiKill);
    sapiDone = true;
    logLine(`[tts] sapi 失败 ${e && e.message}`);
    if (stamp === ttsLiveAt) goEdge();
  });
  ps1.on("close", () => {
    clearTimeout(sapiKill);
    if (sapiDone) return;
    sapiDone = true;
    if (stamp !== ttsLiveAt) return;
    if (ttsPlayFile(wav, stamp, "sapi")) return;
    goEdge();
  });
}

// 用户又开口了：正在说的那半句让位给新问题。
// 不做「等她说完再听新问题」——那样插话得等十几秒，等于打断不了；
// 也不做「先听完再重新想」——用户要的就是插话即刻转向。
// 三件事同时做：掐语音 / 让旧的 relay 轮询自己收工 / 通知底座后端停掉当前生成。
let interruptAt = 0;
function interruptAll(reason) {
  const now = Date.now();
  if (now - interruptAt < tune("interruptGap")) return; // 同一次开口别重复打三遍
  interruptAt = now;
  speakingActive = false;
  ttsLiveAt = Date.now(); // 正在合成的那句已经过期，回来也不播
  try {
    if (win && !win.isDestroyed()) {
      win.webContents
        .executeJavaScript("window.__dbStopVoice && window.__dbStopVoice(), true", true)
        .catch(() => {});
    }
  } catch (_) {}
  for (const [, c] of companions) {
    if (c && !c.isDestroyed()) {
      try {
        c.webContents.send("companion-voice-stop");
      } catch (_) {}
    }
  }
  relayGenNow += 1;
  if (relayTimer) {
    clearInterval(relayTimer);
    relayTimer = null;
  }
  sendInterrupt();
  stopWorkspaceGenerating();
  if (win && !win.isDestroyed()) {
    try {
      win.webContents.send("db-voice-stop");
    } catch (_) {}
  }
  logLine(`[interrupt] ${reason}`);
}

// 网页那边可能还在吐字：只停我们自己的轮询不够，
// 页面上那个「停止生成」不按下去，新问题会被排在旧答案后面。
function stopWorkspaceGenerating() {
  if (!workWin || workWin.isDestroyed()) return;
  const js =
    "(function(){var bs=document.querySelectorAll('button,[role=\"button\"]');" +
    "for(var i=0;i<bs.length;i++){var b=bs[i];" +
    "var s=((b.innerText||'')+' '+(b.getAttribute('aria-label')||'')+' '+(b.title||''));" +
    "if(/停止生成|停止回答|Stop generating|停止输出/i.test(s)){b.click();return 'stopped';}}" +
    "return 'none';})()";
  workWin.webContents
    .executeJavaScript(js, true)
    .then((r) => {
      if (r && r !== "none") logLine(`[interrupt] 网页停止生成=${r}`);
    })
    .catch(() => {});
}

// 人物旁边的亲密度小徽章：等级名 + 进度点，一眼能看到「跟你多熟」
// 亲密度按人记账，得先知道这轮话算谁的：正在聊的那位优先，没有就主窗那位
// 这句话算谁的：点名了就记在被点名那位名下，没点名才算默认那位。
// 以前这里只看 settings.chatWith / girlVer，于是「豆包豆包」之后她答的话、
// 攒的亲密度全记到星澜头上 —— 五个人各记各的账就废了一半。
function affinityWho() {
  const sp = currentSpeakerId();
  if (sp) return sp;
  const c = String(settings.chatWith || "");
  return GIRL_IDS.indexOf(c) >= 0 ? c : settings.girlVer;
}

// 控制台右上「当前查看」的是谁：只影响控制台里看谁/改谁，不动桌面上谁在说话
function consoleWhoId() {
  const w = String(settings.consoleWho || "");
  return GIRL_IDS.indexOf(w) >= 0 ? w : String(settings.girlVer || "xinglan");
}

function applyAffinityBadge() {
  if (!win || win.isDestroyed()) return;
  // 徽章跟着主窗那位走：亲密度是各记各的，星澜的 60 分不会贴在 gpt 身上
  const a = memory.affinity(settings.girlVer);
  const show = settings.affinityBadge !== false && girlOnStage();
  win.webContents
    .executeJavaScript(
      `(function(){
        var el = document.getElementById('db-aff');
        if (!el) {
          el = document.createElement('div');
          el.id = 'db-aff';
          (document.body || document.documentElement).appendChild(el);
        }
        el.dataset.show = ${show ? "1" : "0"};
        el.innerHTML = '<span class="n">' + ${JSON.stringify(a.levelName)} + '</span>'
          + '<span class="p">' + ${JSON.stringify(String(a.points))} + '</span>';
        // 位置不在这里算：交给页面里每 420ms 一拍的心跳统一按人物包围盒定位，
        // 这样拖动、换档、切模式都不会出现「徽章自己跑到别处」。
        return 'ok';
      })()`,
      true
    )
    .catch(() => {});
  // 站着的同伴也各自挂自己那份：以前同伴窗那个位置一直空着，
  // 现在每人都能看见"我跟这个人到哪一步了"，且跟主窗这个开关联动
  for (const [gid, c] of companions) {
    if (!c || c.isDestroyed()) continue;
    const ga = memory.affinity(gid);
    try {
      c.webContents.send("companion-aff", {
        levelName: ga.levelName,
        points: ga.points,
        show,
      });
    } catch (_) {}
  }
}

// ---------------------------------------------------------------- HTTP 小工具（走后端 /pet/*）
function httpJson(method, urlPath, body) {
  return new Promise((resolve, reject) => {
    const data = body ? Buffer.from(JSON.stringify(body), "utf8") : null;
    const req = http.request(
      {
        host: "127.0.0.1",
        port: PORT,
        path: urlPath,
        method,
        timeout: 4000,
        headers: data
          ? { "Content-Type": "application/json", "Content-Length": data.length }
          : {},
      },
      (res) => {
        let raw = "";
        res.setEncoding("utf8");
        res.on("data", (c) => (raw += c));
        res.on("end", () => {
          try {
            resolve(JSON.parse(raw || "{}"));
          } catch (_) {
            resolve({ ok: false, error: raw.slice(0, 200) });
          }
        });
      }
    );
    req.on("error", reject);
    req.on("timeout", () => {
      req.destroy();
      reject(new Error("timeout"));
    });
    if (data) req.write(data);
    req.end();
  });
}

let petState = { voice: null, active: null, volc_ready: false, engine: null };

async function refreshPetState() {
  try {
    const s = await httpJson("GET", "/pet/state");
    petState = { ...petState, ...s };
  } catch (_) {}
  return petState;
}

// edge 中文音色（与后端 routes_pet.EDGE_VOICES 对应）
const EDGE_VOICES = [
  { id: "zh-CN-XiaoxiaoNeural", label: "晓晓 · 温柔标准女声" },
  { id: "zh-CN-XiaoyiNeural", label: "晓伊 · 甜美女声" },
  { id: "zh-CN-XiaochenNeural", label: "晓辰 · 活泼女声" },
  { id: "zh-CN-XiaoshuangNeural", label: "晓双 · 少女童声" },
  { id: "zh-CN-liaoning-XiaobeiNeural", label: "晓北 · 东北口音" },
  { id: "zh-CN-shaanxi-XiaoniNeural", label: "晓妮 · 陕西口音" },
  { id: "zh-CN-YunxiNeural", label: "云希 · 少年男声" },
  { id: "zh-CN-YunyangNeural", label: "云扬 · 新闻男声" },
];

// 火山（豆包）音色：只有填了 appid/token 才会真正生效
const VOLC_VOICES = [
  { id: "zh_female_shuangkuaisisi_moon_bigtts", label: "豆包 · 爽快思思" },
  { id: "zh_female_cancan_mars_bigtts", label: "豆包 · 灿灿" },
  { id: "zh_male_M392_conversation_wvae_bigtts", label: "豆包 · 男声" },
];

const MOTION_LABELS = {
  Idle: "待机",
  Tap: "点一下",
  TapBody: "戳身体",
  FlickUp: "向上划",
  Flick3: "甩一下",
  "": "动作",
};

function motionLabel(name) {
  return MOTION_LABELS[name] || name || "动作";
}

function petToast(text) {
  sendToRenderer("pet-toast", text);
  logLine(`toast: ${text}`);
}

async function setVoice(voice) {
  try {
    const r = await httpJson("POST", "/pet/voice", { voice });
    if (r.ok) {
      petState.voice = r.voice || voice;
      petToast(`音色已切换：${(EDGE_VOICES.concat(VOLC_VOICES).find((v) => v.id === (r.voice || voice)) || {}).label || voice}`);
    } else {
      petToast(`切换失败：${r.error || "未知错误"}`);
    }
    logLine(`setVoice ${voice} -> ${JSON.stringify(r)}`);
  } catch (e) {
    petToast("切换音色失败：后端没响应");
    logLine(`setVoice 失败：${e}`);
  }
}

// 每个人自己的嗓子：谁开口就把后端音色换成她那一份。
// 后端目前只有一个 TTS 实例，所以"同时各说各的"做不到，
// 但"轮到她说话就是她的声音"这件事是成立的 —— 这才是五人平级的常态。
async function applyPersonaVoice(who) {
  const id = GIRL_IDS.indexOf(String(who || "")) >= 0 ? String(who) : "";
  if (!id) return false;
  const pc = (settings.personaCfg || {})[id] || {};
  const want = String(pc.voice || "").trim();
  if (!want) return false; // 没单独配 → 沿用当前全局音色，不折腾
  if (String(petState.voice || "") === want) return false;
  logLine(`[voice] ${id} 的专属音色 → ${want}`);
  await setVoice(want);
  return true;
}

// 后端此刻真正装着谁的大脑（最近一次 applyPersonaBrain 的结果）
let lastPersonaLive = null;
// 后端缓存里现存谁的大脑 —— 上场几个就有几条，回屋就删
let personaPool = {};

// 这套大脑是不是「本机跑的小模型」—— 只有它才吃人设
function isOllamaCfg(cfg) {
  const p = (cfg && cfg.provider) || (settings.modelCfg && settings.modelCfg.provider) || "ollama_llm";
  return p === "ollama_llm";
}

// 换上某个人的「大脑 + 人设 + 她自己的那段记忆」。
// 后端只有一个 agent 进程，但 BasicMemoryAgent 每轮都是从 _llm / _system 现读的，
// 所以「换实例 + 换人设 + 灌回她自己的历史」= 换了个人，不用重启、不用多开。
// opts.preload = true：只是上场了，先把实例备好，不抢当前发言人的位置。
async function applyPersonaBrain(who, opts) {
  const o = opts || {};
  const id = GIRL_IDS.indexOf(String(who || "")) >= 0 ? String(who) : "";
  if (!id) return null;
  const pc = (settings.personaCfg || {})[id] || {};
  // 没单独配过 → 用全局那份（也就是主窗正在跑的），这样"没配"不等于"没大脑"
  const cfg = pc.modelCfg || settings.modelCfg || null;
  const hist = o.preload
    ? []
    : memory
        .recentTurns(20, id)
        .map((t) => ({ role: t.role === "ai" ? "ai" : "me", text: t.text }));
  const body = {
    who: id,
    model: cfg
      ? {
          provider: cfg.provider,
          model: cfg.model,
          base_url: cfg.base_url,
          api_key: cfg.api_key,
        }
      : null,
    // 人设只喂给本机模型：云端 API 本来就聪明，多塞一段手写性格只是白花 token、还会把它压笨
    system: o.preload || !isOllamaCfg(cfg) ? "" : String(pc.system || ""),
    history: hist,
  };
  if (o.preload) body.preload = true;
  try {
    const r = await httpJson("POST", "/pet/persona", body);
    if (r && r.ok) {
      if (r.preload) {
        personaPool[id] = { provider: r.provider, model: r.model };
        logLine(`[persona] ${id} 上场预备 → ${r.provider} / ${r.model || "?"}（缓存 ${r.count} 份）`);
      } else {
        lastPersonaLive = { who: id, provider: r.provider, model: r.model, at: Date.now() };
        if (!r.shared) personaPool[id] = { provider: r.provider, model: r.model };
        logLine(
          `[persona] ${id} 上场 → ${r.provider} / ${r.model || "?"}｜人设 ${r.system_len} 字｜记忆 ${r.memory} 条` +
            (r.shared ? "（还没单独配，用的是共用那份）" : "")
        );
      }
      pushConsoleState();
      // 换人成功了：之前想放但没放掉的（当时那份还在跑），这会儿补放
      flushPendingPersona().catch(() => {});
    } else {
      logLine(`[persona] ${id} 没换成：${(r && (r.error || r.detail)) || "后端没应"}`);
    }
    return r;
  } catch (e) {
    logLine(`[persona] ${id} 推送失败：${e && e.message}`);
    return null;
  }
}

// 回屋了：把他那份实例从后端放掉，别一直占着
// 如果他正好还是"当前装着的那份"，后端会先留着（不然当下就没大脑了），
// 这里记一笔，等下一次换人成功后补着放。
let personaPendingRelease = new Set();
async function flushPendingPersona() {
  if (!personaPendingRelease.size) return;
  for (const id of Array.from(personaPendingRelease)) {
    try {
      const r = await httpJson("POST", "/pet/persona/release", { who: id });
      if (r && r.ok && (r.released || []).length) {
        personaPendingRelease.delete(id);
        delete personaPool[id];
        logLine(`[persona] ${id} 补放成功（剩 ${r.count} 份）`);
      }
    } catch (_) {}
  }
}

async function releasePersonaBrain(who) {
  const id = String(who || "");
  if (!id) return;
  if (!personaPool[id]) {
    delete personaPool[id];
    return;
  }
  try {
    const r = await httpJson("POST", "/pet/persona/release", { who: id });
    if (r && r.ok) {
      if (!(r.released || []).length) {
        // 他正好还在跑，后端会先留着；等他换下去再补放
        personaPendingRelease.add(id);
        logLine(`[persona] ${id} 正在跑，实例等换人后再放`);
      } else {
        delete personaPool[id];
        personaPendingRelease.delete(id);
        logLine(`[persona] ${id} 回屋，实例已放掉（剩 ${r.count} 份）`);
      }
    }
  } catch (_) {}
  pushConsoleState();
}

// 场上几个人就备几份大脑：多一个不建，少一个就放
async function syncPersonaPool() {
  const on = getTroupe();
  for (const id of Object.keys(personaPool)) {
    if (on.indexOf(id) < 0) await releasePersonaBrain(id);
  }
  for (const id of on) {
    if (personaPool[id]) continue;
    await applyPersonaBrain(id, { preload: true });
  }
}

// 改 conf.yaml 里的 live2d_model_name，然后重启后端刷新形象
function isRegisteredModel(name) {
  try {
    const dict = JSON.parse(
      fs.readFileSync(path.join(REPO, "model_dict.json"), "utf8")
    );
    return dict.some((m) => String(m.name) === String(name));
  } catch (e) {
    logLine(`读 model_dict.json 失败：${e}`);
    return false;
  }
}

async function setLive2DModel(name) {
  const conf = path.join(REPO, "conf.yaml");
  // 未登记的模型会让后端 Live2D 初始化失败、整个服务起不来（启动 2 分钟白等）
  if (!isRegisteredModel(name)) {
    petToast(`模型 ${name} 还没登记到 model_dict.json，先不加，免得后端起不来`);
    logLine(`拒绝切换未登记模型：${name}`);
    return;
  }
  try {
    const text = fs.readFileSync(conf, "utf8");
    const next = text.replace(
      /^(\s*live2d_model_name\s*:\s*).*$/m,
      `$1'${name}'`
    );
    if (next === text) {
      petToast("没找到 live2d_model_name 配置项");
      return;
    }
    fs.writeFileSync(conf, next, "utf8");
    petToast(`形象切换到 ${name}，正在重启后端（约 1 分钟）…`);
    tray && tray.setToolTip("AI桌宠 · 正在重启后端…");
    killBackend();
    await ensureBackend();
    if (win && !win.isDestroyed()) win.reload();
    petToast(`形象已切换：${name}`);
  } catch (e) {
    petToast(`切换形象失败：${e.message || e}`);
    logLine(`setLive2DModel 失败：${e}`);
  }
}

function listLive2DModels() {
  try {
    return fs
      .readdirSync(path.join(REPO, "live2d-models"), { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (_) {
    return ["mao_pro"];
  }
}

function playMotion(group, index) {
  // 直接走 pixi-live2d-display 的 Live2DModel.startMotion，比 Live2DDebug 更可靠；
  // group 传空则随机播一个
  const g = group ? JSON.stringify(group) : "undefined";
  const i = index === null || index === undefined ? "undefined" : String(index);
  const js = `(() => {
    try {
      const a = window.getLAppAdapter && window.getLAppAdapter();
      const m = a && a.getModel && a.getModel();
      if (!m) return 'no model';
      if (typeof m.startMotion !== 'function') return 'no startMotion';
      const r = m.startMotion(${g}, ${i}, 3);
      return 'ok:' + r;
    } catch (e) { return 'ERR ' + e; }
  })()`;
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript(js, true)
    .then((r) => {
      if (typeof r === "string" && r.startsWith("ERR")) petToast("这个动作播不出来");
    })
    .catch(() => {});
}

function playExpression(name) {
  const js = `(() => {
    try {
      const a = window.getLAppAdapter && window.getLAppAdapter();
      const m = a && a.getModel && a.getModel();
      if (!m) return 'no model';
      if (typeof m.expression !== 'function') return 'no expression api';
      m.expression(${JSON.stringify(name)});
      return 'ok';
    } catch (e) { return 'ERR ' + e; }
  })()`;
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript(js, true)
    .then((r) => {
      if (r !== "ok") petToast("这个形象不支持该表情");
    })
    .catch(() => {});
}

// 直接读模型的 model3.json，列出动作组与表情（不依赖前端运行时状态）
function readModelCaps(name) {
  const dir = path.join(REPO, "live2d-models", name || "");
  if (!fs.existsSync(dir)) return { motions: [], expressions: [] };
  let jsonPath = null;
  const guess = [
    path.join(dir, `${name}.model3.json`),
    path.join(dir, "runtime", `${name}.model3.json`),
  ];
  for (const g of guess) {
    if (fs.existsSync(g)) {
      jsonPath = g;
      break;
    }
  }
  if (!jsonPath) {
    const stack = [dir];
    while (stack.length && !jsonPath) {
      const d = stack.pop();
      let entries = [];
      try {
        entries = fs.readdirSync(d, { withFileTypes: true });
      } catch (_) {
        continue;
      }
      for (const e of entries) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) stack.push(p);
        else if (e.name.endsWith(".model3.json")) {
          jsonPath = p;
          break;
        }
      }
    }
  }
  if (!jsonPath) return { motions: [], expressions: [] };
  try {
    const j = JSON.parse(fs.readFileSync(jsonPath, "utf8"));
    const refs = j.FileReferences || {};
    const motions = Object.entries(refs.Motions || {}).map(([k, v]) => ({
      name: k,
      count: Array.isArray(v) ? v.length : 0,
    }));
    const expressions = (refs.Expressions || []).map((e) => e.Name || "");
    return { motions, expressions };
  } catch (e) {
    logLine(`读取模型能力失败：${e}`);
    return { motions: [], expressions: [] };
  }
}

// 右键菜单
async function showPetContextMenu(info) {
  if (!win || win.isDestroyed()) return;
  await refreshPetState();

  const modelName = petState.model || "mao_pro";
  const fileCaps = readModelCaps(modelName);
  const motions = fileCaps.motions.length ? fileCaps.motions : (info && info.motions) || [];
  const expressions = fileCaps.expressions.length
    ? fileCaps.expressions
    : (info && info.expressions) || [];
  const models = listLive2DModels();
  const currentModel = (petState.model || "").toLowerCase() || "mao_pro";

  const motionItems = [];
  for (const g of motions) {
    if (!g || !g.count) continue;
    const sub = [{ label: "随机来一个", click: () => playMotion(g.name, null) }];
    for (let i = 0; i < Math.min(g.count, 12); i++) {
      sub.push({ label: `动作 ${i + 1}`, click: () => playMotion(g.name, i) });
    }
    motionItems.push({ label: motionLabel(g.name), submenu: sub });
  }
  if (!motionItems.length) {
    motionItems.push({ label: "（这个形象没有可播动作）", enabled: false });
  }

  const exprItems = expressions.length
    ? expressions.map((n, i) => ({
        label: n || `表情 ${i + 1}`,
        click: () => playExpression(n),
      }))
    : [{ label: "（这个形象没有表情）", enabled: false }];

  const voiceItems = EDGE_VOICES.map((v) => ({
    label: v.label,
    type: "radio",
    checked: petState.active !== "volc" && petState.voice === v.id,
    click: () => setVoice(v.id),
  }));
  if (petState.volc_ready) {
    voiceItems.push({ type: "separator" });
    for (const v of VOLC_VOICES) {
      voiceItems.push({
        label: v.label,
        type: "radio",
        checked: petState.active === "volc" && petState.voice === v.id,
        click: () => setVoice(v.id),
      });
    }
  } else {
    voiceItems.push(
      { type: "separator" },
      { label: "豆包音色：填火山 AppID/Token 后可用", enabled: false }
    );
  }

  const modelItems = models.map((m) => ({
    label: m === "mao_pro" ? `${m}（示例·魔女）` : m,
    type: "radio",
    checked: settings.avatar === "live2d" && currentModel === m.toLowerCase(),
    click: () => {
      applyAvatar("live2d");
      if (currentModel !== m.toLowerCase()) setLive2DModel(m);
      else petToast(`已切到 Live2D · ${m}`);
    },
  }));

  const isGirl = settings.avatar === "girl";

  // AI 桌宠（自绘）的动作：直接驱动差分帧 + CSS 动画
  const girlMotions = [
    { label: "挥挥手", click: () => girlAnim("wave") },
    { label: "跳一下", click: () => girlAnim("jump") },
    { label: "点点头", click: () => girlAnim("nod") },
    { label: "歪歪头", click: () => girlAnim("tilt") },
    { label: "转个圈", click: () => girlAnim("spin") },
    { label: "害羞一下", click: () => girlAnim("shy") },
    { label: "轻轻弹一下", click: () => girlAnim("bounce") },
  ];

  const girlExpressions = [
    { label: "闭眼撒娇", click: () => girlBlinkHold() },
    { label: "眨个眼（随机）", click: () => girlAnim("bounce") },
  ];

  const motionMenu = [];
  if (isGirl) {
    motionMenu.push(...girlMotions);
    motionMenu.push({ type: "separator" }, {
      label: "（自绘形象下 Live2D 动作不可用）",
      enabled: false,
    });
  } else {
    motionMenu.push(...motionItems);
  }

  const exprMenu = [];
  if (isGirl) {
    exprMenu.push(...girlExpressions);
  } else {
    exprMenu.push(...exprItems);
  }

  logLine(
    `[menu] avatar=${settings.avatar} isGirl=${isGirl} girlMotions=${girlMotions.length} 动作项=${motionMenu.length} 表情项=${exprMenu.length}`
  );

  const avatarMenu = [
    {
      label: "AI 桌宠（自绘·漫剧风）",
      type: "radio",
      checked: isGirl,
      click: () => {
        applyAvatar("girl");
        petToast("已切到 AI 桌宠形象");
      },
    },
    { type: "separator" },
    ...(modelItems.length
      ? modelItems
      : [{ label: "（没有别的 Live2D 模型）", enabled: false }]),
  ];

  const tpl = [
    {
      label: voiceLive ? "语音：开（正在听你说）" : "语音：关",
      type: "checkbox",
      checked: voiceLive,
      click: () => toggleVoice(),
    },
    { label: "打断她", click: () => sendInterrupt() },
    { type: "separator" },
    { label: "动作", submenu: motionMenu },
    { label: "表情", submenu: exprMenu },
    { label: "音色", submenu: voiceItems },
    { label: "形象", submenu: avatarMenu },
    { type: "separator" },
    {
      label: "鼠标穿透（点不到桌宠）",
      type: "checkbox",
      checked: settings.clickThrough,
      click: () => applyClickThrough(!settings.clickThrough),
    },
    {
      label: `模式：${settings.mode === "pet" ? "桌宠" : "完整面板"}`,
      click: () => switchMode(settings.mode === "pet" ? "window" : "pet"),
    },
    {
      label: "回到右下角",
      click: () => {
        if (!win) return;
        const area = screen.getDisplayNearestPoint(
          screen.getCursorScreenPoint()
        ).workArea;
        const b = win.getBounds();
        win.setPosition(area.x + area.width - b.width - 24, area.y + area.height - b.height - 40);
      },
    },
    { label: "重新加载形象", click: () => win && win.reload() },
    { type: "separator" },
    { label: "打开日志目录", click: () => shell.openPath(LOG_DIR) },
    { label: "退出 AI桌宠", click: () => quitApp() },
  ];

  const x = Math.round((info && info.x) || 0);
  const y = Math.round((info && info.y) || 0);
  // 等右键松开再弹，否则这次释放会被菜单当成“点了光标下的那一项”
  await new Promise((r) => setTimeout(r, 220));
  Menu.buildFromTemplate(tpl).popup({ window: win, x, y });
}

// ---------------------------------------------------------------- 自绘右键菜单（数据在渲染进程渲染）
// info.who 有值时，是为「站在桌面上的某一位」出的菜单：同一套 UI、同一套数据，
// 只把人称和可开的客户端按她那一套裁（gpt 只能开 ChatGPT，通用五个都能叫）。
async function buildPetMenuData(info) {
  await refreshPetState();
  const who = GIRL_IDS.indexOf(String((info && info.who) || "")) >= 0 ? info.who : "";
  const isGirl = who ? true : settings.avatar === "girl";
  const girlVer = who || (GIRL_IDS.indexOf(settings.girlVer) >= 0 ? settings.girlVer : "xinglan");
  const persona = PERSONA[girlVer] || PERSONA.xinglan;
  const modelName = petState.model || "mao_pro";
  const caps = readModelCaps(modelName);
  const models = listLive2DModels();
  const currentModel = String(modelName || "").toLowerCase();
  const voiceLabel =
    (EDGE_VOICES.concat(VOLC_VOICES).find((v) => v.id === petState.voice) || {}).label ||
    (petState.active === "volc" ? "豆包音色" : "edge 音色");

  const girlMotions = [
    { id: "act:wave", icon: "hand", label: "挥挥手" },
    { id: "act:jump", icon: "move", label: "跳一下" },
    { id: "act:nod", icon: "nod", label: "点点头" },
    { id: "act:spin", icon: "refresh", label: "转个圈" },
    { id: "act:shy", icon: "heart", label: "害羞一下" },
    { id: "act:bounce", icon: "pop", label: "轻轻弹一下" },
  ];

  const voiceKids = EDGE_VOICES.map((v) => ({
    id: "voice:" + v.id,
    icon: "mic",
    label: v.label,
    checked: petState.active !== "volc" && petState.voice === v.id,
  }));
  if (petState.volc_ready) {
    voiceKids.push({ type: "sep" });
    for (const v of VOLC_VOICES) {
      voiceKids.push({
        id: "voice:" + v.id,
        icon: "mic",
        label: v.label,
        checked: petState.active === "volc" && petState.voice === v.id,
      });
    }
  } else {
    voiceKids.push({ type: "sep" });
    voiceKids.push({
      label: "豆包音色：填火山 AppID/Token 后可用",
      disabled: true,
      icon: "mic",
    });
  }

  const interact = [];
  if (isGirl) {
    interact.push({ type: "grid", items: girlMotions });
  } else {
    if (caps.motions.length) {
      for (const g of caps.motions) {
        if (!g || !g.count) continue;
        const kids = [
          { id: "l2d:" + g.name + ":", label: "随机来一个", icon: "refresh" },
        ];
        for (let i = 0; i < Math.min(g.count, 8); i++) {
          kids.push({ id: "l2d:" + g.name + ":" + i, label: "第 " + (i + 1) + " 个", icon: "wave" });
        }
        interact.push({ label: motionLabel(g.name), icon: "wave", children: kids });
      }
    } else {
      interact.push({ label: "（当前形象没有可播动作）", icon: "dot", disabled: true });
    }
    if (caps.expressions.length) {
      interact.push({
        label: "表情",
        icon: "smile",
        children: caps.expressions.map((n, i) => ({
          id: "l2dexp:" + n,
          label: n || "表情 " + (i + 1),
          icon: "smile",
        })),
      });
    }
  }

  interact.push({ type: "sep" });
  // 临时翻译：不建词表、不存产物，纯「发一句给一句译文」，见 runMenuAction 的 tr:open
  interact.push({ id: "tr:open", icon: "log", label: "翻译…（发一句就翻）" });
  interact.push({
    label: "表情",
    icon: "smile",
    children: isGirl
      ? [
          { id: "exp:hold", label: "闭眼撒娇", icon: "heart" },
          { id: "exp:wink", label: "眨个眼", icon: "smile" },
        ]
      : caps.expressions.map((n, i) => ({
          id: "l2dexp:" + n,
          label: n || "表情 " + (i + 1),
          icon: "smile",
        })),
  });
  // 2026-12-28：「打电话 / 通话中·挂断」从菜单撤掉——它和右上角那枚麦克风按钮
  // 是同一个开关，两个入口反而让人对着「到底哪个才算通话」猜。
  // 通话状态在菜单头部还有显示（voiceOn），打断仍留在下面一行。
  interact.push({ id: "act:interrupt", icon: "chat", label: "打断她（别说了）" });

  const avatarItems = GIRL_IDS.map(function (id) {
    return {
      id: "avatar:girl:" + id,
      icon: "heart",
      label: GIRL_LABELS[id],
      checked: isGirl && girlVer === id,
    };
  });
  avatarItems.push({ type: "sep" });
  for (const m of models) {
    avatarItems.push({
      id: "avatar:live2d:" + m,
      icon: "dress",
      label: m === "mao_pro" ? m + " · 示例魔女" : m,
      checked: !isGirl && currentModel === m.toLowerCase(),
    });
  }

  // 五套菜单共用的分组池，按 persona.order 挑着拼
  // 菜单头上的亲密度显示的是「这个菜单是谁的」那一位（who 优先），各记各的
  const aff = memory.affinity(who || settings.girlVer);
  const relayOn = settings.relayToClient !== false;
  // 菜单里得说清楚「现在到底是谁在答话、用的哪颗脑子」：
  // 原来只写「本机模型」四个字，控制台里换了 API / 换了模型，菜单上看不出变化。
  const LLM_PROV_NAME = {
    ollama_llm: "本地 Ollama",
    openai_compatible_llm: "云端 API · OpenAI 兼容",
    deepseek_llm: "DeepSeek API",
    lmstudio_llm: "LM Studio",
    gemini_llm: "Gemini API",
    zhipu_llm: "智谱 GLM",
  };
  const llmNow = () => {
    const cfg = settings.modelCfg || {};
    const prov = String(cfg.provider || "ollama_llm");
    const model = String(cfg.model || "").trim();
    const base = String(cfg.base_url || "").trim();
    let host = "";
    try {
      host = base ? new URL(base).host : "";
    } catch (_) {
      host = base;
    }
    const local = prov === "ollama_llm" || prov === "lmstudio_llm";
    const name = LLM_PROV_NAME[prov] || prov;
    return {
      prov,
      name,
      model: model || "未选模型",
      host,
      local,
      short: model.length > 18 ? model.slice(0, 17) + "…" : model || "未选模型",
    };
  };
  const LLM = llmNow();
  const relayLabel = (WORKSPACES[settings.workspaceId] || {}).label || "未选客户端";
  const GROUP_MAP = {
    interact: { title: "互动", items: interact },
    // 双线对话的总闸。原来这条只挂在「工作台」组里、只有通用形象有，
    // 结果换到别的形象就找不到开关——现在单独成组，五套形象全都有。
    // 2026-12-24：原来这一组把两套东西混在一张清单里——「选客户端」「会话：接着上次」
    // 「钉成常聊」「转述方式」全是客户端接力这条路专用的（它们靠网页会话 URL、靠抓页面回复），
    // 而「云端 API / 本地 ollama」只有本机模型这条路才用得上（本机模型没有网页会话，
    // 回答由底座自己念，也不经过转述）。混在一起看的人会以为随便哪条路线都生效。
    // 现在按路线拆成 A / B 两条二级菜单，只有顶部那条「回答通道」是两条路线共用的总闸。
    relay: {
      title: "对话路线",
      items: [
        {
          id: "toggle:relay",
          icon: "window",
          label: relayOn
            ? "回答通道：客户端接力 · " + relayLabel
            : "回答通道：本机模型 · " + LLM.name,
          checked: relayOn,
        },
        {
          icon: "log",
          label: relayOn
            ? "现在答话：本机已装的 " + relayLabel + " 客户端（网页版会话）"
            : "现在答话：" + LLM.name + " · " + LLM.model + (LLM.host ? " · " + LLM.host : ""),
          disabled: true,
        },
        // 2026-12-25：只摆「当前这条路线」的功能。切到本机模型时，客户端接力那几项
        // （选客户端 / 会话 / 转述方式）整块收起来——它们在本机模型下点了也不会生效，
        // 摆着只会让人以为两条路线都通用。
        ...(relayOn
          ? [
              {
                label:
                  "A · 客户端接力（当前）· " +
                  ((WORKSPACES[who && who !== "xinglan" ? who : settings.workspaceId] || {}).label || "未选"),
                icon: "window",
                children: [
                  {
                    label:
                      "选客户端 · " +
                      ((WORKSPACES[who && who !== "xinglan" ? who : settings.workspaceId] || {}).label || "未选"),
                    icon: "window",
                    // 谁上场就用谁那一路：通用五个客户端都能叫，gpt 只列 ChatGPT，claude 只列 Claude……
                    children: (who && who !== "xinglan" ? [who] : WORKSPACE_IDS).map(function (id) {
                      return {
                        id: "ws:open:" + id,
                        icon: "window",
                        label: WORKSPACES[id].label,
                        checked: (who && who !== "xinglan" ? who : settings.workspaceId) === id,
                      };
                    }),
                  },
                  { type: "sep" },
                  {
                    id: "toggle:session",
                    icon: "window",
                    // 网页版每开一次就是一个新会话，聊十次十条孤立记录。默认接着上次那条聊。
                    label:
                      settings.sessionReuse === false
                        ? "会话：每次新开一条"
                        : "会话：接着上次那条聊",
                    checked: settings.sessionReuse !== false,
                  },
                  { id: "act:newsession", icon: "window", label: "换一条新会话（下次生效）" },
                  // 豆包左边是「新对话」(聊天) 和「新工作任务」(工作) 两条入口：
                  // relay 只能在聊天会话里发，一旦落在任务/项目页，看起来就像又开了一个新东西。
                  { id: "ws:chat", icon: "window", label: "回到聊天会话（不在任务里）" },
                  { id: "ws:keephere", icon: "window", label: "把当前这条钉成常聊" },
                  { type: "sep" },
                  {
                    id: "toggle:trans",
                    icon: "chat",
                    label: settings.transMode === "full" ? "转述方式：全文照念" : "转述方式：长话摘要·短话原样",
                    checked: settings.transMode === "full",
                  },
                ],
              },
            ]
          : [
              {
                icon: "window",
                label: "（客户端接力的选客户端 / 会话 / 转述：切回去才出现）",
                disabled: true,
              },
            ]),
        {
          label:
            (LLM.local ? "C · " : "B · ") +
            LLM.name +
            " · " +
            LLM.model +
            (relayOn ? "（备用）" : "（当前）"),
          icon: "window",
          children: [
            {
              id: "llm:api",
              icon: "window",
              label: "云端 API（B）· " + (LLM.local ? "控制台里换过去" : LLM.model),
              checked: !LLM.local,
            },
            {
              id: "llm:ollama",
              icon: "window",
              label: "本地 Ollama（C · 不花钱）· " + (LLM.local ? LLM.model : "控制台里换过去"),
              checked: LLM.local,
            },
            {
              icon: "log",
              label:
                "当前配置：" +
                LLM.name +
                " · " +
                LLM.model +
                (LLM.host ? " · " + LLM.host : "") +
                (LLM.local ? " · 不需要 Key" : LLM.key ? " · Key 已填" : " · 还没填 Key"),
              disabled: true,
            },
            { id: "llm:console", icon: "log", label: "去控制台填 API 地址 / Key…" },
          ],
        },
      ],
    },
    // 权限：给她们多大手脚，就在这儿拧。三档故意跟豆包客户端自己的三档授权对齐
    // （始终询问 / 按需确认 / 全部允许），用户在两边来回切时不用换算。
    // 硬红线不在这三档里：C 盘只读、系统目录不写、删除进 _backup、密钥文件不读。
    perm: {
      title: "权限 · " + (PERM_LABEL[work.permLevel()] || "写"),
      items: [
        {
          label: "手脚多大 · 当前「" + (PERM_LABEL[work.permLevel()] || "写") + "」",
          icon: "gear",
          children: [
            { id: "perm:read", icon: "log", label: "读 · 只查不改（≙ 豆包「始终询问」）", checked: work.permLevel() === "read" },
            { id: "perm:write", icon: "gear", label: "写 · 可改，删除/覆盖单独确认（≙「按需确认」）", checked: work.permLevel() === "write" },
            { id: "perm:all", icon: "gear", label: "全部 · 可删可批量可跑脚本（≙「全部允许」）", checked: work.permLevel() === "all" },
            { type: "sep" },
            {
              icon: "log",
              label: "红线不随档位变：C 盘只读 · 系统目录不写 · 删除进 _backup · 密钥不读",
              disabled: true,
            },
          ],
        },
        {
          id: "toggle:taskcard",
          icon: "chat",
          label: settings.taskCard !== false ? "任务小卡：挂在角色旁边" : "任务小卡：不显示",
          checked: settings.taskCard !== false,
        },
        { id: "pet:console:#work", icon: "window", label: "派活表 / 启动默认 / 任务记录…" },
      ],
    },
    // 2026-12-28：「熟络（亲密度/记忆/调参/打开控制台）」整组撤出菜单。
    // 亲密度在菜单头部那枚徽标上还能看，详情/记忆/调参本来就只有控制台有内容；
    // 「打开控制台」改到底部图标栏（见 DOCK_MAP.console），不用再占一行。
    // 语音开关只留右上角那个麦克风图标（图标点完会有提示），
    // 这里不再重复放一条「语音已开启/已关闭」，免得两个入口打架。
    sound: {
      title: "音色",
      items: [
        { label: "音色 · " + String(voiceLabel).split("·")[0].trim(), icon: "mic", children: voiceKids },
      ],
    },
    // 2026-12-28：「工作台」整组撤出菜单——里面的三件事（开客户端时顺带换脸、
    // 重新扫描本机、手动指定程序）全部搬进控制台「本机客户端（扫描自动填）」那张卡，
    // 菜单不再为了一个开关多占一整组。
    // 「谁上场」和「换形象」本来是两套入口，现在合成一个多选：
    // 勾上就上场、取消就回屋，主窗那位由阵容里第一个人担任。
    avatar: {
      title: "形象",
      items: [
        {
          label: "谁上场 · " + getTroupe().length + " 个",
          icon: "dress",
          children: [
            ...GIRL_IDS.map(function (id) {
              return {
                id: "troupe:" + id,
                icon: "heart",
                label: troupeShort(id),
                checked: getTroupe().indexOf(id) >= 0,
              };
            }),
            { type: "sep" },
            { id: "troupe:all", icon: "dress", label: "全都请上场" },
            { id: "troupe:none", icon: "move", label: "全都先回屋" },
            { type: "sep" },
            ...models.map(function (m) {
              return {
                id: "avatar:live2d:" + m,
                icon: "dress",
                label: m === "mao_pro" ? m + " · 示例魔女" : m,
                checked: !isGirl && currentModel === m.toLowerCase(),
              };
            }),
          ],
        },
      ],
    },
    ui: {
      title: "界面",
      items: [
        {
          id: "ui:chatbar",
          icon: "chat",
          label: settings.chatBar !== false ? "收起文字输入框" : "打开文字输入框",
          checked: settings.chatBar !== false,
        },
        {
          id: "ui:bubble",
          icon: "chat",
          label: settings.statusBubble !== false ? "状态气泡：跟随人物" : "状态气泡：固定在底部",
          checked: settings.statusBubble !== false,
        },
        {
          id: "ui:say",
          icon: "chat",
          label: settings.sayBubble !== false ? "对话字幕：显示" : "对话字幕：隐藏",
          checked: settings.sayBubble !== false,
        },
        {
          id: "ui:mictag",
          icon: "mic",
          // 这一项管的是「允不允许亮」，单看它分不清麦开没开——麦关着小标本来就不出来，
          // 只写「显示」会让人以为自己在听。所以把当前麦状态直接挂在后面。
          label: micTagLabel(),
          checked: settings.micTag !== false,
        },
        {
          label:
            "自动发送 · " +
            ({ off: "关（只复制）", paste: "只填入", send: "填入并发送" }[settings.autoSend] || "关（只复制）"),
          icon: "chat",
          children: [
            {
              id: "ui:autosend:off",
              icon: "chat",
              label: "关：只复制，你自己粘",
              checked: settings.autoSend !== "paste" && settings.autoSend !== "send",
            },
            {
              id: "ui:autosend:paste",
              icon: "chat",
              label: "只填入：自己按回车",
              checked: settings.autoSend === "paste",
            },
            {
              id: "ui:autosend:send",
              icon: "chat",
              label: "填入并发送（抢不到前台会退回只复制）",
              checked: settings.autoSend === "send",
            },
          ],
        },
        {
          label: "气泡停留 · " + (Number(settings.bubbleSec) > 0 ? settings.bubbleSec + " 秒" : "一直显示"),
          icon: "clock",
          children: [
            { id: "ui:bubblesec:6", icon: "clock", label: "6 秒", checked: Number(settings.bubbleSec) === 6 },
            { id: "ui:bubblesec:10", icon: "clock", label: "10 秒", checked: Number(settings.bubbleSec) === 10 },
            { id: "ui:bubblesec:12", icon: "clock", label: "12 秒（默认）", checked: Number(settings.bubbleSec) === 12 },
            { id: "ui:bubblesec:20", icon: "clock", label: "20 秒", checked: Number(settings.bubbleSec) === 20 },
            { id: "ui:bubblesec:40", icon: "clock", label: "40 秒", checked: Number(settings.bubbleSec) === 40 },
            { id: "ui:bubblesec:0", icon: "clock", label: "一直显示（不自动消失）", checked: Number(settings.bubbleSec) === 0 },
          ],
        },
      ],
    },
    size: {
      title: "大小",
      items: ownSizeItems(),
    },
  };

  // 体型权限：只有星澜（通用）的菜单能左右全场——总档位 + 每个人各调各的。
  // 别人的菜单里只留"我这一档"，管不着其他人（各人是独立个体）。
  function ownSizeItems() {
    const selfOnly = who && who !== "xinglan" ? who : "";
    if (!selfOnly) {
      return [
        {
          label: "总档位 · " + Math.round(currentScale() * 100) + "%（一键统一全场）",
          icon: "window",
          children: scalePresets().map((v) => ({
            id: "scale:" + v,
            icon: "move",
            label: Math.round(v * 100) + "%",
            checked: Math.abs(currentScale() - v) < 0.011,
          })),
        },
        {
          label: "每人大小 · 各调各的",
          icon: "move",
          children: GIRL_IDS.map((id) => ({
            label: troupeShort(id) + (getTroupe().indexOf(id) >= 0 ? "" : "（已回屋）") + " · " + Math.round(scaleOf(id) * 100) + "%",
            icon: "move",
            children: scalePresets().map((v) => ({
              id: "scale:" + id + ":" + v,
              icon: "move",
              label: Math.round(v * 100) + "%",
              checked: Math.abs(scaleOf(id) - v) < 0.011,
            })),
          })),
        },
      ];
    }
    return [
      {
        label: "我的大小 · " + Math.round(scaleOf(selfOnly) * 100) + "%",
        icon: "move",
        children: scalePresets().map((v) => ({
          id: "scale:" + selfOnly + ":" + v,
          icon: "move",
          label: Math.round(v * 100) + "%",
          checked: Math.abs(scaleOf(selfOnly) - v) < 0.011,
        })),
      },
    ];
  }

  // 按形象的 order 决定分组顺序与取舍：通用是全集，其它四套只留自己那几摊，
  // 所以切形象时不只是颜色变，条目数量、顺序、分组标题都会变。
  // 权限是全场通用的事（谁的菜单都得能拧），所以每个 order 里都补一档，位置紧跟「对话路线」。
  const groups = [];
  const baseOrder = isGirl ? persona.order.slice() : ["interact", "sound", "avatar", "ui", "size"];
  const order = baseOrder.slice();
  if (order.indexOf("perm") < 0) {
    const at = order.indexOf("relay");
    if (at >= 0) order.splice(at + 1, 0, "perm");
    else order.unshift("perm");
  }
  for (const key of order) {
    if (key === "persona") {
      if (isGirl) groups.push({ title: persona.group, items: persona.items() });
      continue;
    }
    if (GROUP_MAP[key]) groups.push(GROUP_MAP[key]);
  }

  const DOCK_MAP = {
    passthrough: {
      id: "toggle:passthrough",
      icon: "move",
      title: settings.clickThrough ? "鼠标穿透：开（点不到她）" : "鼠标穿透：关",
      checked: !!settings.clickThrough,
    },
    mode: {
      id: "win:mode",
      icon: "window",
      title: settings.mode === "pet" ? "切到完整面板" : "切回桌宠模式",
    },
    home: { id: "win:home", icon: "move", title: "回到屏幕右下角" },
    reload: { id: "win:reload", icon: "refresh", title: "重新加载形象" },
    // 2026-12-28：底部原来那枚「打开日志目录」换成控制台——日志在控制台里就能看，
    // 目录只在排障时才需要，那件事留在关于页。菜单本身也要有个一按就到控制台的口。
    console: { id: "pet:console", icon: "gear", title: "打开控制台" },
    logs: { id: "app:logs", icon: "log", title: "打开日志目录" },
    project: { id: "app:project", icon: "log", title: "打开项目根目录" },
    dshpick: { id: "app:dshpick", icon: "window", title: "指定 DSH 程序" },
    quit: { id: "app:quit", icon: "power", title: "退出 AI桌宠", danger: true },
  };
  const dockKeys = isGirl ? persona.dock : ["passthrough", "mode", "home", "reload", "console", "quit"];
  // 右下角那个电源键是「这一位」的事，不是整个程序的事：
  // 只有星澜（通用）按下去才是退出 AI桌宠，其他形象按下去就是她自己下场回屋。
  // 想彻底关掉程序：右键星澜，或者用托盘菜单。
  const selfId = who || (isGirl ? girlVer : "");
  const dock = dockKeys
    .map((k) => {
      const it = DOCK_MAP[k];
      if (!it) return null;
      if (it.id === "app:quit" && selfId && selfId !== "xinglan") {
        return {
          id: "troupe:" + selfId,
          icon: "power",
          title: "让 " + troupeShort(selfId) + " 下场（回屋）",
          danger: false,
        };
      }
      return it;
    })
    .filter(Boolean);

  return {
    who,
    title: isGirl ? persona.title : String(petState.model || "Live2D 模型"),
    isGirl,
    // 面板/气泡左上角那个小头像：跟着当前形象走，别再固定用最初版的 /pet-assets/base.png
    girlDir: isGirl ? girlVer + "/" : "",
    skin: isGirl ? persona.skin : "glass",
    accent: isGirl ? persona.accent : "#a68cff",
    subtitle: isGirl ? persona.subtitle : "Live2D · " + String(voiceLabel).split("·")[0].trim(),
    voiceOn: voiceLive,
    // 亲密度顺手带出去，菜单头部和气泡都用这一份，免得两处算法不一致
    affinity: {
      name: aff.levelName,
      points: aff.points,
      level: aff.level,
      progress: aff.progress,
      next: aff.next,
    },
    relay: settings.relayToClient !== false,
    groups,
    dock,
    footer: isGirl
      ? persona.footer
      : voiceLive
      ? "语音已开，直接说话就行"
      : "语音已关，点右上角开麦",
  };
}

let lastMenuPos = null;
let lastMenuAt = 0;

async function openPetMenu(info) {
  if (!win || win.isDestroyed()) return;
  // 右键同时会走低级钩子和页面 contextmenu 两条路，之前一次右键发两次 open，
  // 菜单看起来就会「开一下又重开」。这里 260ms 内只认第一次。
  const now = Date.now();
  const isTest = !!(info && info.src === "selftest");
  if (!isTest && now - lastMenuAt < 260) return;
  lastMenuAt = now;
  const pos = { x: Math.round(Number(info && info.x) || 40), y: Math.round(Number(info && info.y) || 40) };
  lastMenuPos = pos;
  // 记一下是谁把菜单点出来的：之前出现「没操作菜单自己挂在屏上」，靠这条定位来源
  logLine(
    `[menu] open src=${(info && info.src) || "?"} x=${pos.x} y=${pos.y} ver=${settings.girlVer}`
  );
  const data = await buildPetMenuData(info || {});
  if (!win || win.isDestroyed()) return;
  // 菜单现在是一扇独立窗口：不再把桌宠窗口撑高，也就从根上没有
  // 「拖菜单时人和气泡跟着走」这回事了。锚点换成屏幕坐标交给菜单窗自己摆。
  const sb = win.getBounds();
  await showMenuWindow({ x: Math.round(sb.x + pos.x), y: Math.round(sb.y + pos.y) }, data);
  // 菜单打开瞬间鼠标若在窗口外，失焦会自动关；这里补一次置顶
  win.setAlwaysOnTop(true, "screen-saver");
}

// 主窗的菜单是页面里的一层浮层，窗口就只有人物那么大，菜单比窗口高。
// 用户报的现象是"菜单跟着体型变"：其实是体型小 → 窗口矮 → 菜单被 max-height 压矮。
// 这里只在桌宠模式下把窗口往上撑高（脚底不动），关菜单再收回去，
// 菜单尺寸就恒定，跟档位无关了。宽度不动：360 打底本来放得下 264 宽的菜单。
const MENU_HOST_H = 620;
function growHostForMenu() {
  if (!win || win.isDestroyed()) return;
  if (settings.mode !== "pet") return;
  if (win.__menuBounds) return;
  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;
  const needH = Math.min(MENU_HOST_H, wa.height - 8);
  win.__menuBounds = b;
  if (b.height >= needH) return;
  const y = Math.max(wa.y + 4, b.y + b.height - needH);
  try {
    win.setBounds({ x: b.x, y, width: b.width, height: needH });
  } catch (_) {}
  logLine(`[menu] 主窗撑高 ${b.height} -> ${needH} @${b.x},${y}`);
}

function shrinkHostAfterMenu() {
  if (!win || win.isDestroyed()) return;
  const b = win.__menuBounds;
  win.__menuBounds = null;
  if (!b) return;
  try {
    win.setBounds(b);
  } catch (_) {}
}

// 菜单开着时改了状态（比如点了顶上的麦克风），原地重发一份数据，
// 标题/图标/footer 立刻对齐，不用让用户重开菜单。
// 只认主窗自己的菜单：同伴窗的菜单开着时 menuOpenFlag 也是 true，
// 这里不拦住的话，在同伴菜单里点一下开关就会把主窗菜单一起弹出来。
function repushMenu() {
  if (!menuOpenFlag) return;
  // 同伴窗的菜单是同一个构建器出的数据，但以前这里遇到 menuOwnerWin 直接 return，
  // 于是「星澜菜单显示语音已开、豆包菜单还写着关」——切了档、开了麦，同伴那份不刷新。
  if (menuOwnerWin) {
    if (!menuOwnerWin.isDestroyed()) {
      try { menuOwnerWin.webContents.send("companion-menu-refresh"); } catch (_) {}
    }
    return;
  }
  if (!lastMenuPos || !win || win.isDestroyed()) return;
  const pos = lastMenuPos;
  buildPetMenuData(pos)
    .then((data) => {
      if (!menuOpenFlag || !menuWin || menuWin.isDestroyed()) return;
      menuWin.webContents.send("menu-data", { anchor: menuAnchor, data });
    })
    .catch(() => {});
}

// 让某个同伴自己做动作（她自己的窗里播）。菜单是从谁的窗里打开的，动作就落在谁身上。
function companionAnim(id, name) {
  const c = companions.get(id);
  if (!c || c.isDestroyed()) return false;
  try {
    c.webContents.send("companion-anim", String(name || "bounce"));
    return true;
  } catch (_) {
    return false;
  }
}

// 菜单里点了「翻译…」之后，下一句按翻译处理的时间戳（120 秒内有效）
let trPending = 0;
function runMenuAction(id, ctx) {
  const raw = String(id || "");
  const who = GIRL_IDS.indexOf(String((ctx && ctx.who) || "")) >= 0 ? ctx.who : "";
  logLine(`[menu] 动作 ${raw}${who ? " @" + who : ""}`);
  // 临时翻译：菜单里点一下进入「待翻」状态，接下来发的一句话直接出译文，不挂卡、不落产物
  if (raw === "tr:open") {
    trPending = Date.now();
    sayToPet("把要翻的句子发我就行（中文→英文，别的→中文），随手翻完就留着不消失。", -1);
    logLine("[tr] 菜单：等一句要翻的话");
    return;
  }
  if (raw === "toggle:voice") {
    toggleVoice();
    return;
  }
  if (raw.indexOf("perm:") === 0) {
    // 权限三档：菜单里直接切。只影响「动手」的范围，聊天/唤人一概不受限。
    const lv = raw.slice(5);
    if (["read", "write", "all"].indexOf(lv) < 0) return;
    settings.permLevel = lv;
    saveSettings();
    pushConsoleState();
    petToast("权限切成「" + (PERM_LABEL[lv] || lv) + "」" + (lv === "all" ? "：能删能跑脚本，我每一步都会留痕" : ""));
    logLine(`[perm] -> ${lv}`);
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "toggle:taskcard") {
    settings.taskCard = settings.taskCard === false;
    saveSettings();
    pushConsoleState();
    petToast(settings.taskCard ? "任务小卡：开" : "任务小卡：关");
    if (!settings.taskCard) {
      // 关掉就把已经挂着的小卡都撤掉，别留一张不动的旧卡在屏幕上
      GIRL_IDS.forEach((gid) => hideCardsOf(gid));
    }
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "toggle:relay") {
    setRelay(settings.relayToClient === false);
    petToast(settings.relayToClient ? "已切到客户端执行" : "已切到本机模型");
    // 切路线会整块换掉「对话路线」里的功能项（本机模型下不摆客户端专用项），
    // 原地重发一份数据，菜单不用关掉重开就能看到变化
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "toggle:session") {
    settings.sessionReuse = settings.sessionReuse === false;
    saveSettings();
    petToast(settings.sessionReuse ? "会话：接着上次那条聊" : "会话：每次新开一条");
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "act:newsession") {
    // 把记住的那条清掉，下次打开就是干净的首页（当前这条会话不会被动，历史还在）
    settings.workspaceUrl = settings.workspaceUrl || {};
    const sid = settings.workspaceId || "doubao";
    delete settings.workspaceUrl[sid];
    saveSettings();
    petToast("已忘掉上次那条会话，下次打开是新的一条");
    logLine(`[ws] 清掉记住的会话 ${sid}`);
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "ws:chat") {
    if (!workWin || workWin.isDestroyed()) {
      petToast("先把工作台打开");
      return;
    }
    const sid = settings.workspaceId || "doubao";
    let href = "";
    try {
      href = workWin.webContents.getURL();
    } catch (_) {}
    if (sessionUrlOf(sid, href)) {
      petToast("现在就在聊天会话里");
      return;
    }
    const kept = (settings.workspaceUrl || {})[sid] || "";
    if (kept && sessionUrlOf(sid, kept)) {
      workWin.loadURL(kept);
      petToast("已回到上次那条聊天会话");
      logLine(`[ws] 手动回聊天会话 -> ${kept.slice(0, 90)}`);
    } else {
      if (WORKSPACES[sid]) workWin.loadURL(WORKSPACES[sid].url);
      petToast("已回到新对话页");
      logLine(`[ws] 手动回新对话页 ${sid}`);
    }
    return;
  }
  if (raw === "ws:keephere") {
    const sid = settings.workspaceId || "doubao";
    let href = "";
    try {
      href = workWin && !workWin.isDestroyed() ? workWin.webContents.getURL() : "";
    } catch (_) {}
    const s = sessionUrlOf(sid, href);
    if (!s) {
      petToast("当前这页还不是一条会话，先聊一句再钉");
      return;
    }
    settings.sessionReuse = true;
    settings.workspaceUrl = settings.workspaceUrl || {};
    settings.workspaceUrl[sid] = s;
    saveSettings();
    petToast("钉住了，以后就在这条里接着聊");
    logLine(`[ws] 钉住会话 ${sid} -> ${s.slice(0, 90)}`);
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "act:call") {
    setCallMode(true);
    return;
  }
  if (raw === "act:hangup") {
    setCallMode(false);
    return;
  }
  if (raw === "act:interrupt") {
    interruptAll("手动点了打断");
    petToast("好，我不说了");
    return;
  }
  if (raw.startsWith("act:")) {
    const n = raw.slice(4);
    // 从她自己的窗里点的，就让她自己动（主窗那位不跟着动）
    if (who && companionAnim(who, n)) return;
    girlAnim(n);
    return;
  }
  if (raw === "exp:hold") {
    if (who && companionAnim(who, "shy")) return;
    girlBlinkHold();
    return;
  }
  if (raw === "exp:wink") {
    if (who && companionAnim(who, "bounce")) return;
    girlAnim("bounce");
    return;
  }
  if (raw.startsWith("l2d:")) {
    const rest = raw.slice(4);
    const idx = rest.lastIndexOf(":");
    const group = rest.slice(0, idx);
    const i = rest.slice(idx + 1);
    playMotion(group, i === "" ? null : Number(i));
    return;
  }
  if (raw.startsWith("l2dexp:")) {
    playExpression(raw.slice(7));
    return;
  }
  if (raw.startsWith("voice:")) {
    setVoice(raw.slice(6));
    return;
  }
  if (raw === "avatar:girl") {
    applyAvatar("girl");
    petToast("已切到 AI 桌宠");
    return;
  }
  if (raw === "ws:rescan") {
    // 把「手动指定/上次扫到」的缓存清掉重扫：后装了客户端不用改代码也不用重启
    settings.apps = settings.apps || {};
    delete settings.apps[settings.workspaceId || ""];
    saveSettings();
    const wid = settings.workspaceId || "doubao";
    const f = findDesktopApp(wid);
    const label = (WORKSPACES[wid] || {}).label || wid;
    petToast(
      f
        ? "找到本机 " + label + "：" + path.basename(f.path)
        : "本机没有 " + label + " 桌面版，会走网页"
    );
    logLine(`[ws] rescan ${wid} -> ${f ? f.path : "none"}`);
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "ws:pick") {
    chooseAppFor(settings.workspaceId || "doubao");
    return;
  }
  if (raw === "ws:toggle") {
    if (workWin && !workWin.isDestroyed() && workWin.isVisible()) hideWorkspace();
    else openWorkspace(settings.workspaceId || "doubao");
    return;
  }
  if (raw.startsWith("pet:console")) {
    const page = raw.indexOf(":") > 0 && raw.split(":").length > 2 ? raw.split(":").pop() : "";
    const c = openConsole();
    if (page) {
      // 控制台刚创建时页面还没加载完，稍等一下再切页
      const send = () => {
        try {
          c.webContents.executeJavaScript(`window.__goPage && window.__goPage(${JSON.stringify(page)}), true`).catch(() => {});
        } catch (_) {}
      };
      setTimeout(send, 900);
      setTimeout(send, 2000);
    }
    return;
  }
  if (raw === "toggle:trans") {
    settings.transMode = settings.transMode === "full" ? "auto" : "full";
    saveSettings();
    petToast(settings.transMode === "full" ? "以后客户端回答会整段念" : "以后长话只念摘要");
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "toggle:badge") {
    settings.affinityBadge = settings.affinityBadge === false;
    saveSettings();
    applyAffinityBadge();
    petToast(settings.affinityBadge ? "亲密度徽章显示" : "亲密度徽章收起");
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "ws:new") {
    newConversation();
    return;
  }
  if (raw === "ws:copy") {
    copyLastReply();
    return;
  }
  if (raw === "app:project") {
    shell.openPath(ROOT);
    return;
  }
  if (raw === "app:dshpick") {
    chooseAppFor("dsh");
    return;
  }
  if (raw === "toggle:follow") {
    settings.followAvatar = !settings.followAvatar;
    saveSettings();
    petToast(settings.followAvatar ? "以后开客户端会连脸一起换" : "换客户端不动脸");
    return;
  }
  if (raw.startsWith("ws:open:")) {
    const wid = raw.slice("ws:open:".length);
    if (!WORKSPACES[wid]) return;
    // 形象与工作台一一对应：只有开了「顺带换脸」才连脸一起换，通用形象默认保持不动
    if (settings.followAvatar && GIRL_IDS.indexOf(wid) >= 0 && settings.avatar === "girl") {
      settings.girlVer = wid;
      saveSettings();
      applyAvatar("girl");
      refreshTray();
    }
    openWorkspace(wid);
    return;
  }
  if (raw.startsWith("avatar:girl:")) {
    const v = raw.slice("avatar:girl:".length);
    if (GIRL_IDS.indexOf(v) < 0) return;
    settings.girlVer = v;
    // 换形象 = 让她坐到正位；不在阵容里就先请上场，免得下一秒被阵容拉回去
    const tr = getTroupe().slice();
    if (tr.indexOf(v) < 0) {
      tr.push(v);
      settings.troupe = tr;
    }
    saveSettings();
    applyAvatar("girl");
    applyStageToPage();
    if (win && !win.isDestroyed()) {
      win.webContents
        .executeJavaScript(`(window.__dbGirl && window.__dbGirl.setVersion(${JSON.stringify(v)}), true)`)
        .catch(() => {});
    }
    refreshTray();
    petToast("形象已切换：" + (GIRL_LABELS[v] || v));
    // 形象与工作台联动：工作台开着就跟过去
    if (WORKSPACES[v] && WORKSPACES[v].kind === "web" && workWin && !workWin.isDestroyed() && workWin.isVisible()) {
      workWin.loadURL(WORKSPACES[v].url);
      workWin.setTitle(WORKSPACES[v].label);
      settings.workspaceId = v;
      saveSettings();
      logLine(`[ws] follow avatar ${v}`);
    }
    return;
  }
  if (raw.startsWith("avatar:live2d:")) {
    const m = raw.slice(14);
    applyAvatar("live2d");
    if (String(petState.model || "").toLowerCase() !== m.toLowerCase()) setLive2DModel(m);
    else petToast("已切到 " + m);
    return;
  }
  if (raw.startsWith("scale:")) {
    const rest = raw.slice(6);
    const parts = rest.split(":");
    if (parts.length === 2) {
      // scale:<形象id>:<倍率> —— 只动这一个人
      // 权限收口：非星澜只能调自己，改别人的请求直接拒掉（菜单里也不给他这条）
      if (who && who !== "xinglan" && parts[0] !== who) {
        logLine(`[scale] 拒绝 ${who} 改 ${parts[0]}`);
        petToast("只能调自己的大小");
        return;
      }
      setScaleOf(parts[0], Number(parts[1]));
      if (menuOpenFlag) repushMenu();
      return;
    }
    // 总档位是全场开关，只留给星澜
    if (who && who !== "xinglan") {
      petToast("总档位归星澜管");
      return;
    }
    setPetScale(Number(rest));
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "ui:chatbar") {
    setChatBar(settings.chatBar === false);
    return;
  }
  if (raw === "ui:bubble") {
    setStatusBubble(!(settings.statusBubble !== false));
    return;
  }
  if (raw === "ui:say") {
    setSayBubble(!(settings.sayBubble !== false));
    return;
  }
  if (raw === "ui:mictag") {
    setMicTag(!(settings.micTag !== false));
    return;
  }
  if (raw.indexOf("ui:autosend:") === 0) {
    setAutoSend(raw.slice("ui:autosend:".length));
    return;
  }
  if (raw.indexOf("ui:bubblesec:") === 0) {
    settings.bubbleSec = Math.max(0, Math.min(600, Number(raw.slice("ui:bubblesec:".length)) || 0));
    saveSettings();
    applyBubbleSec();
    petToast(settings.bubbleSec > 0 ? "气泡停留 " + settings.bubbleSec + " 秒" : "气泡一直显示");
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "llm:api" || raw === "llm:ollama") {
    const provider = raw === "llm:api" ? "openai_compatible_llm" : "ollama_llm";
    settings.modelCfg = settings.modelCfg || {};
    settings.modelCfg.provider = provider;
    saveSettings();
    writeLlmConf(settings.modelCfg);
    petToast(provider === "openai_compatible_llm" ? "已切云端 API，正在重启后端…" : "已切本地 ollama，正在重启后端…");
    restartBackendSoft();
    if (menuOpenFlag) repushMenu();
    return;
  }
  if (raw === "llm:console") {
    const c = openConsole();
    setTimeout(() => {
      try {
        c.webContents.executeJavaScript(`window.__goPage && window.__goPage('model'), true`).catch(() => {});
      } catch (_) {}
    }, 900);
    return;
  }
  if (raw === "troupe:all") {
    settings.troupe = GIRL_IDS.slice();
    saveSettings();
    syncCompanions();
    petToast("五个都上场了");
    return;
  }
  if (raw === "troupe:none") {
    settings.troupe = [];
    saveSettings();
    syncCompanions();
    petToast("都先回屋了，右键或托盘能叫回来");
    return;
  }
  if (raw.indexOf("troupe:") === 0) {
    toggleTroupe(raw.slice(7));
    return;
  }
  if (raw === "toggle:passthrough") {
    applyClickThrough(!settings.clickThrough);
    petToast(settings.clickThrough ? "鼠标穿透已开（点不到她）" : "鼠标穿透已关");
    return;
  }
  if (raw === "win:mode") {
    // 一定要走 switchMode：只改标记不搬窗口，就会出现「说是桌宠、窗口还是整块面板」
    switchMode(settings.mode === "pet" ? "window" : "pet");
    return;
  }
  if (raw === "win:home") {
    if (!win) return;
    const area = screen.getDisplayNearestPoint(screen.getCursorScreenPoint()).workArea;
    const b = win.getBounds();
    const nx = area.x + area.width - b.width - 24;
    const ny = area.y + area.height - b.height - 40;
    win.setBounds({ x: nx, y: ny, width: b.width, height: b.height });
    settings.x = nx;
    settings.y = ny;
    saveSettings();
    petToast("回到右下角了");
    return;
  }
  if (raw === "win:reload") {
    if (win) win.reload();
    return;
  }
  if (raw === "app:devtools") {
    openDevWindow();
    return;
  }
  if (raw === "app:logs") {
    shell.openPath(LOG_DIR);
    return;
  }
  if (raw === "app:quit") {
    quitApp();
    return;
  }
}

// ---------------------------------------------------------------- 与前端通信
function sendToRenderer(channel, ...args) {
  if (win && !win.isDestroyed()) win.webContents.send(channel, ...args);
}

function sendMode(mode) {
  settings.mode = mode;
  saveSettings();
  // 握手：先 pre-mode-changed，渲染进程准备好后回 renderer-ready-for-mode-change，
  // 我们收到后再发 mode-changed 让它真正切换（避免死循环回执）。
  sendToRenderer("pre-mode-changed", mode);
  applyModeClass(mode);
  // 完整面板里她该铺满右侧大区；只有桌宠模式才按档位定身高
  if (mode === "pet") applyBodyHeight(hostScale());
  else if (win && !win.isDestroyed()) {
    win.webContents
      .executeJavaScript(
        `(function(){try{document.documentElement.style.removeProperty('--db-body-h')}catch(e){}})()`,
        true
      )
      .catch(() => {});
  }
  refreshTray();
}

// 麦克风指令必须带命令字：底座前端收到的是 window.electron.ipcRenderer.on("mic-toggle", cmd)，
// 它把这个参数当 switch 的键 —— "start-mic" / "stop-mic" / "conversation-chain-start" / "conversation-chain-end"。
// 以前这里空发一条（不带参数），前端拿到 undefined 直接走 default「Unknown control command」，
// 于是「点了开麦、界面亮着在听、却一辈子收不到声音」—— 主窗和影子耳朵一起栽在这上面（2026-12-25 定位）。
function sendMicToggle(cmd) {
  if (!cmd) {
    logLine("[mic] sendMicToggle 缺命令字，已拦下（会变成 Unknown control command）");
    return;
  }
  sendToRenderer("mic-toggle", cmd);
  refreshTray();
}

// 页面侧 VAD 的启停只记账，绝不改「用户到底想不想要麦」。
// 老写法直接调 setVoiceFlag(true/false)，后果是三套状态各说各话：
//   启动默认关麦 → 底座前端从 localStorage 读回上次的 micOn=true → 控制台冒出
//   "Starting microphone / Initializing VAD" → 我们以为用户想开 → voiceLive 变 true
//   → 菜单亮「语音开」、状态气泡显示「正在听」、耳朵也开；
//   紧接着补刀脚本把麦关掉 → voiceLive 又变 false → 菜单变「语音关」。
// 于是用户看到的就是「菜单说关、气泡说在听、点一下却提示已开」。
// 现在：意图只由用户点击 / 通话开关 / 启动默认决定；页面自己开麦时，我们按回去一次。
var pageMicOn = false;
var lastPageMicFix = 0;
function onPageMic(running) {
  pageMicOn = !!running;
  logLine(`[mic] 页面侧 VAD=${running ? "起" : "停"}（用户意图=${voiceLive ? "开" : "关"}）`);
  if (running && !voiceLive && !settings.startVoice) {
    const now = Date.now();
    if (now - lastPageMicFix > 2500) {
      lastPageMicFix = now;
      micApply(false);
      logLine("[mic] 页面自己把麦拉起来了，按一下关掉（不动用户意图）");
      confirmMicState(false);
    }
  }
}

// 投一条假的后端消息给前端的 message 处理器（等价于后端自己推的那条）。
function micMsg(type, wanted) {
  if (!win || win.isDestroyed()) return Promise.resolve("no-win");
  const js = `(function(){
    try { window.__dbMicWanted = ${wanted ? "true" : "false"}; } catch (e) {}
    var h = window.__dbWsMsg;
    if (typeof h !== 'function') return 'no-handler';
    try {
      h({ data: JSON.stringify({ type: '${type}' }) });
      return 'ok';
    } catch (e) { return 'err:' + (e && e.message); }
  })()`;
  return win.webContents
    .executeJavaScript(js, true)
    .then((r) => {
      logLine(`[mic] 投 ${type} -> ${r}`);
      return r;
    })
    .catch(() => "exec-err");
}

// 硬开关已废弃：前端 mic-toggle 是纯切换语义（读 state 决定 start/stop，不认命令字），
// 「先 stop 再 start」等于连点两次切回原状。留一个空壳只为兼容旧调用点。
function micHard() {
  return Promise.resolve(false);
}

// 前端把「麦开没开」这本账存在 localStorage.micOn 里，而且是 useLocalStorage ——
// state 与 localStorage 双向同步，所以 localStorage 就是它的真实记账值。
// 绝对不要在外部去改这个键：改了就变成「账说开、state 说关」，之后每次切换都反着来。
// （旧代码为了「纠账」故意写反，正是把状态机彻底搅乱的那一刀。）
function micRead() {
  if (!win || win.isDestroyed()) return Promise.resolve(null);
  return win.webContents
    .executeJavaScript(
      `JSON.stringify({on:(function(){try{return localStorage.getItem('micOn')}catch(e){return null}})(),vad:!!window.__dbVadOn})`,
      true
    )
    .then((r) => JSON.parse(r))
    .catch(() => null);
}

// 直接把麦摆成想要的样子。前端那条 mic-toggle 是**切换**语义（handleMicToggle 里
// `micOn ? stopMic() : startMic()`），不认命令字，所以只能「读账 → 方向不对就切一次 → 再看」。
// 只有一种情况要切两次：账上是「开」但 VAD 根本没起（页面刷新后从 localStorage 读回 true，
// 采集却没启动的哑巴状态）——那时先切到关、再切回开，才能把采集真正拉起来。
function micSet(want, force) {
  if (!win || win.isDestroyed()) return Promise.resolve(false);
  const target = !!want;
  return micRead().then((st) => {
    const on = !!(st && st.on === "true");
    if (on === target && !force) {
      logLine(`[mic] 已经是${target ? "开" : "关"}（账=${st && st.on} vad=${st && st.vad}），不再动`);
      return true;
    }
    if (on === target && force) {
      // 强制重建：先切走再切回来，专门治「账上说开着、采集却没跑」的哑巴状态
      sendMicToggle(target ? "stop-mic" : "start-mic");
      logLine(`[mic] 强制重建：先从${target ? "开" : "关"}切走`);
      return new Promise((res) => setTimeout(res, 800)).then(() => {
        sendMicToggle(target ? "start-mic" : "stop-mic");
        return true;
      });
    }
    sendMicToggle(target ? "start-mic" : "stop-mic");
    logLine(`[mic] 账=${st && st.on} → 切到${target ? "开" : "关"}`);
    return true;
  });
}

// 麦现在是不是真在收：只看底座的 VAD 有没有在跑。
// 不要拿 localStorage.micOn 当判据 —— 它只是「上一次设置」的记账，
// 我们纠账时还会故意把它写反，用它判断会出现「明明关了却说仍在收」。
function micIsLive() {
  if (!win || win.isDestroyed()) return Promise.resolve(false);
  return win.webContents
    .executeJavaScript(`!!window.__dbVadOn`, true)
    .catch(() => false);
}

// 统一的「把麦弄成想要的样子」。
// 时间必须给宽：VAD 模型首次加载实测 3~5 秒（Loading VAD → finished → initializing worklet）。
// 2.2 秒就下结论，会把「正在加载的麦」当成没起来再切一次，反而把它关掉 —— 15:13 那轮就翻在这里。
//   第 0 轮：方向不对才切 → 等 4.5s → 看；开麦再补看一次（+3.5s）
//   第 1、2 轮：强制重建（先切走再切回）→ 再等
function micApply(want) {
  const step = (ms) => new Promise((r) => setTimeout(r, ms));
  const target = !!want;
  const check = () =>
    micRead().then((st) => {
      const on = !!(st && st.on === "true");
      const vad = !!(st && st.vad);
      if (on !== target) return { ok: false, why: `账=${st && st.on}` };
      if (target && !vad) return { ok: false, why: "账已开但 VAD 没起" };
      return { ok: true };
    });
  const cycle = async (n) => {
    await micSet(want, n > 0);
    await step(target ? 4500 : 2500);
    let r = await check();
    if (!r.ok && target) {
      await step(3500);
      r = await check();
    }
    if (r.ok) {
      logLine(`[mic] ${target ? "开" : "关"}麦完成（第 ${n + 1} 轮）`);
      return true;
    }
    if (n >= 2) {
      logLine(`[mic] ${target ? "开" : "关"}麦三轮都没成：${r.why}`);
      return false;
    }
    logLine(`[mic] ${r.why}，再来一轮`);
    return cycle(n + 1);
  };
  return cycle(0).catch(() => false);
}

// 用户点麦克风。
// 顺序有讲究：先把「用户要不要麦」推到页面（__dbMicWanted / __dbVoiceOn / __dbMicReal），
// 再让页面执行开麦/关麦。反过来的话，页面收到切换那一刻闸还是旧值——
// 开麦时 __dbMicWanted 还是 false，会被我们自己的 WS 钩子当场拦掉，
// 表现就是「点了开麦、八秒都没反应，再点一次才开」「点了关麦其实还开着」。
function toggleVoice() {
  const next = !voiceLive;
  setVoiceFlag(next, true);
  micApply(next);
  // 菜单开着的时候点顶上那个麦克风，得当场给个回话，不然看不出按到没有
  // 开麦要等底座把 VAD 拉起来（1～6 秒），先把话说清楚，别让人以为没反应
  petToast(next ? "麦克风已开 · 正在接麦克风…" : "麦克风已关");
  confirmMicState(next, 0, (ok) => {
    if (ok && next) petToast("麦克风已开 · 直接说话就行");
    if (!ok) petToast(next ? "麦克风没接上 · 再点一下试试" : "麦克风没关掉 · 再点一下试试");
  });
  if (menuOpenFlag) repushMenu();
}

// 对账：mic-toggle 是「切换」，页面吞掉一次就会奇偶错位（要求开其实关、要求关其实开）。
// 但底座启动 VAD 实测要 5～9 秒（要重建采集 + worklet），中间乱按反而把刚起来的麦按掉，
// 所以这里不催：每秒看一眼，开麦最多等 20 秒、关麦最多等 6 秒，真的超时了才补按一次，
// 补按后再给一轮。宁慢不乱。
let micSeq = 0;
function confirmMicState(want, tries, onDone, seq) {
  const n = tries || 0;
  // 只让最后一次对账干活：关麦时页面会连着报几次 VAD 启停，不去抖就会出现
  // 三四条对账并行、重复补按（日志里同一秒三条「超时 想要=关」）。
  const my = seq || ++micSeq;
  if (!seq) micSeq = my;
  const t0 = Date.now();
  const deadline = t0 + (want ? 14000 : 6000);
  const js = `JSON.stringify({vad:!!window.__dbVadOn,mic:(function(){try{return localStorage.getItem('micOn')}catch(e){return ''}})()})`;
  const step = async () => {
    if (my !== micSeq) return; // 已经有更新的一次对账接手了
    if (!win || win.isDestroyed()) return;
    if (!!voiceLive !== !!want) return; // 中途用户又切了，别跟人抢
    let s = {};
    try {
      s = JSON.parse(await win.webContents.executeJavaScript(js, true));
    } catch (_) {}
    // 开麦：VAD 起来或底座那本账写着开都算（hook 可能漏抓 VAD 标记）。
    // 关麦：只认 VAD 停 —— 账上的 micOn 我们刚故意改写过去纠账，拿它判断会自我欺骗。
    const live = want ? !!(s.vad || s.mic === "true") : !!s.vad;
    const ok = want ? live : !live;
    if (ok) {
      logLine(
        `[mic] 对账 想要=${want ? "开" : "关"} vad=${!!s.vad} micOn=${s.mic || "空"} 结果=对（${(
          (Date.now() - t0) / 1000
        ).toFixed(1)}s）`
      );
      if (!want) {
        // 关干净了顺手把底座那条「上次开着」的记忆抹掉，否则下次启动它又自己读回来
        try {
          win.webContents
            .executeJavaScript(`try{localStorage.setItem('micOn','false')}catch(e){}`, true)
            .catch(() => {});
        } catch (_) {}
      }
      if (onDone) onDone(true);
      return;
    }
    if (Date.now() < deadline) {
      setTimeout(step, 1200);
      return;
    }
    logLine(`[mic] 对账超时 想要=${want ? "开" : "关"} vad=${!!s.vad} micOn=${s.mic || "空"} → 补按一次`);
    if (n < 2) {
      micApply(want);
      confirmMicState(want, n + 1, onDone, my);
    } else if (onDone) {
      onDone(false);
    }
  };
  setTimeout(step, 1200);
}

// persist 只在用户亲手点麦克风时为 true。
// 后端日志里的 VAD 启停也会调到这里，那只是运行时状态，绝不能反写 settings，
// 否则「默认关麦」会被自己污染成「每次启动都自动开麦」。
function setVoiceFlag(on, persist) {
  const next = !!on;
  if (persist) {
    settings.voiceOn = next;
    saveSettings();
  }
  voiceLive = next;
  // 页面里两道闸都用它：__dbVoiceOn 决定出不出声，__dbMicWanted 决定放不放行后端的 start-mic。
  // 两个必须一起改，只改一个就会出现「开关亮着、麦不收音」这种哑巴状态。
  if (win && !win.isDestroyed()) {
    win.webContents
      .executeJavaScript(
        `window.__dbVoiceOn = ${next ? "true" : "false"}; window.__dbMicWanted = ${next ? "true" : "false"}; window.__dbMicReal = ${next ? "true" : "false"}; true`,
        true
      )
      .catch(() => {});
    // 光靠页面里拦 blob 音频不保险（底座的 TTS 有时是 http 音频流），
    // 这里直接在 Chromium 层静音：麦克风关 = 她一个音都不出。
    try {
      win.webContents.setAudioMuted(!next);
    } catch (_) {}
    logLine(`[mic] 意图=${next ? "开" : "关"}（放行 start-mic=${next ? "是" : "否"}）`);
  }
  for (const [, c] of companions) {
    if (c && !c.isDestroyed()) {
      try {
        c.webContents.setAudioMuted(!next);
      } catch (_) {}
    }
  }
  applyEar();
  refreshTray();
  pushConsoleState();
  // 麦克风状态一变，菜单里那几行（在听小标 / 通话中·挂断 / 语音）都得跟着换文案。
  // 这里统一补一次，别只指望 toggleVoice 那条路：托盘、控制台、通话挂断都会改这个状态。
  if (menuOpenFlag) repushMenu();
}

// 耳朵跟着麦克风走：麦克风关着就没有「通话」可言，也没必要占一路采集。
// 开着的意义只有一个——她在念的时候你插话，能立刻打住（底座自己的 VAD 在
// TTS 播放期间经常不再收声，只靠它插话永远打不断）。
let earOn = false;
function applyEar() {
  const want = !!voiceLive;
  if (want === earOn) return;
  earOn = want;
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript(want ? "window.__dbEarStart && window.__dbEarStart(), true" : "window.__dbEarStop && window.__dbEarStop(), true", true)
    .catch(() => {});
  logLine(`[ear] ${want ? "开" : "关"}`);
}

// 页面报「有人在说话」。只有她正在说、或正在等客户端回答时才值得打断；
// 她本来就在听的时候，交给底座自己的 VAD，别抢它的轮。
let earSaidAt = 0;
ipcMain.on("db-ear", (_e, level) => {
  const busy = speakingActive || !!relayTimer;
  if (!busy) return;
  if (Date.now() - earSaidAt < tune("earCool") * 0.6) return;
  earSaidAt = Date.now();
  const lv = Number(level);
  logLine(`[ear] 听到你插话 lvl=${Number.isFinite(lv) ? lv.toFixed(3) : "?"}`);
  interruptAll("你插话了");
});

// 通话：和「麦克风开关」是同一件事，只是给了一个明确的「打 / 挂」入口。
// 打 = 开麦 + 开耳朵（她念的时候你插话能立刻打住）；挂 = 关麦 + 关耳朵。
// 确保「真的在收声」。
// voiceOn / micOn 都只是记账，页面刷新后 micOn 会从 localStorage 读回 true，
// 可底座的 VAD 可能压根没启动 —— 那就是开关亮着、说话没反应、一点日志都没有。
// 只有 VAD 自己在跑才算数（__dbVadOn 由注入脚本 hook console.log 得到）。
async function ensureMic(tag) {
  if (!voiceLive || !win || win.isDestroyed()) return false;
  let st = {};
  try {
    const r = await win.webContents.executeJavaScript(
      `JSON.stringify({vad:!!window.__dbVadOn, mic:(function(){try{return localStorage.getItem('micOn')||''}catch(e){return ''}})()})`,
      true
    );
    st = JSON.parse(r || "{}");
  } catch (_) {}
  if (st.vad) {
    logLine(`[mic] ${tag}：VAD 在跑，麦是活的`);
    return true;
  }
  // VAD 标记会漏：hook 是 dom-ready 才装的，而后端 start-mic 那条路在更早就把 VAD 拉起来了。
  // 所以只要 micOn 明确是开，就先信它 —— 别自己再按一下，那会把正常的麦关掉再开，白闪一下。
  if (st.mic === "true") {
    logLine(`[mic] ${tag}：没抓到 VAD 标记，但 micOn=开，先按开处理`);
    return true;
  }
  logLine(`[mic] ${tag}：麦确实没开（micOn=${st.mic || "空"}），替用户按一下`);
  sendMicToggle("start-mic");
  return false;
}

// 启动默认关麦的「补刀」：页面自己启动完再看一眼，真开了就按一下关掉。
// 只在 settings.startVoice === false 时调用；这一刀不写 settings（persist=false）。
function forceMicOffAtBoot() {
  if (!win || win.isDestroyed()) return;
  // 不要再往 localStorage 里塞 micOn=false：那是前端的账，改了会造成「账说关、state 说开」，
  // 之后每次切换都反着来（这条坑吃了整整两轮）。
  // 正路：读账，账上是开就切一次关掉；页面上如果 VAD 自己起来了也切一次。
  micRead()
    .then((st) => {
      const on = !!(st && st.on === "true");
      logLine(`[mic] 启动默认关：账=${st && st.on} vad=${st && st.vad}`);
      if (on || (st && st.vad)) {
        sendMicToggle("stop-mic");
        setVoiceFlag(false);
        logLine("[mic] 启动默认关：已切一次关麦");
      }
      try {
        win.webContents.executeJavaScript(`try{window.__dbEarStop&&window.__dbEarStop()}catch(e){}true`, true);
      } catch (_) {}
    })
    .catch((e) => logLine(`[mic] 启动关麦失败 ${e && e.message}`));
}

function setCallMode(on) {
  const want = !!on;
  if (!!voiceLive !== want) {
    toggleVoice(); // 它自己会 toast、也会刷菜单
    petToast(want ? "通话中 · 随时插话打断我" : "通话结束");
  } else if (want) {
    // 开关本来就是开的：但不能假设麦真在收声，补一次检查，
    // 否则「通话中」就成了摆设 —— 点了之后说话没反应，谁都不知道发生了什么。
    petToast("通话中 · 随时插话打断我");
    ensureMic("通话").then((ok) => {
      if (!ok) petToast("刚才麦克风没在收声，帮你按了一下");
    });
  } else {
    petToast("现在没在通话");
  }
  if (menuOpenFlag) repushMenu();
}

function sendInterrupt() {
  sendToRenderer("interrupt");
}

let hoverIgnore = null;
let menuOpenFlag = false;
let hotRects = [];
let hotPollTimer = null;

function applyClickThrough(on) {
  if (!win || win.isDestroyed()) return;
  // forward 必须恒开：穿透时前端要靠转发的 mousemove 判断指针有没有压到人物身上
  win.setIgnoreMouseEvents(on, { forward: true });
  settings.clickThrough = on;
  hoverIgnore = on ? null : false;
  saveSettings();
  sendToRenderer("force-ignore-mouse-changed", on);
  refreshTray();
}

// ---------------------------------------------------------------- 桌宠缩放
// 桌宠模式下按 baseW/baseH × petScale 定尺寸，底边对齐、水平居中扩展，
// 并夹在屏幕工作区内，避免放大后跑到屏幕外点不到。
const SCALE_MIN = 0.25;
const SCALE_MAX = 2.0;

function currentScale() {
  const s = Number(settings.petScale);
  return Number.isFinite(s) && s > 0 ? s : 1;
}

// 每个形象自己的体型：设过就用她自己的，没设过跟随总档位。
// 老版本只有一份 petScale，所以「把星澜拉大，别人也跟着大」——这里是那个 bug 的补丁。
function scaleOf(id) {
  // 星澜的「总档位」优先级最高：统一锁开着的时候，谁的个人值都不算
  if (settings.scaleUnified !== false) return currentScale();
  const own = (settings.companionScale || {})[String(id || "")];
  const v = Number(own);
  if (Number.isFinite(v) && v >= SCALE_MIN && v <= SCALE_MAX) return v;
  return currentScale();
}

function setScaleOf(id, v) {
  const n = Number(v);
  if (!Number.isFinite(n) || n < SCALE_MIN || n > SCALE_MAX) return;
  // 她要有自己那份了：解除"全场统一"，不然被总档位压着，调了看不出变化
  settings.scaleUnified = false;
  settings.companionScale = settings.companionScale || {};
  settings.companionScale[String(id)] = Math.round(n * 100) / 100;
  saveSettings();
  if (String(id) === String(settings.girlVer) && settings.mode === "pet") {
    // 主窗那位：她自己那份一变，窗口立刻跟着换（其余没单独设的不受影响）
    restorePetBounds();
    applyPetZoom(petWindowSize(scaleOf(id)).zoom);
    applyBodyHeight(scaleOf(id));
  }
  syncCompanions();
  reboxOpenMenus();
  refreshTray();
  petToast(troupeShort(id) + " · " + Math.round(n * 100) + "%（脱离统一）");
}

// 主窗那位的实际档位：她有自己的就用自己的，没有才跟总档位
function hostScale() {
  return scaleOf(settings.girlVer);
}

// 当前屏幕能完整放下的最大倍率（留 16px 边距），避免放大后底部被屏幕切掉
function fitScaleLimit() {
  try {
    const b = win && !win.isDestroyed() ? win.getBounds() : { x: 0, y: 0, width: 10, height: 10 };
    const wa = screen.getDisplayMatching(b).workArea;
    const baseW = settings.baseW || 578;
    const baseH = settings.baseH || 758;
    return Math.min(SCALE_MAX, Math.max(SCALE_MIN, Math.min((wa.width - 16) / baseW, (wa.height - 16) / baseH)));
  } catch (_) {
    return SCALE_MAX;
  }
}

function scalePresets() {
  const limit = fitScaleLimit();
  return [0.25, 0.5, 0.75, 1].filter((v) => v <= limit + 0.001);
}

// 档位只缩「人物」，菜单/气泡/输入条一律不跟着缩。
// 窗口先给 UI 留一个下限（UI_MIN_*），人物不足的部分靠 #canvas 的 --db-pet-zoom 补缩，
// 否则窗口一缩，固定 px 的菜单会被窗口裁掉，看起来就像「菜单也变小了」。
const UI_MIN_W = 360;
const UI_MIN_H = 470;

function petWindowSize(scale) {
  const baseW = settings.baseW || 572;
  const baseH = settings.baseH || 752;
  const s = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : currentScale();
  const natW = baseW * s;
  const natH = baseH * s;
  let w = Math.round(Math.max(UI_MIN_W, natW));
  let h = Math.round(Math.max(UI_MIN_H, natH));
  // 窗口被 UI 下限撑大时，人物再按真实档位缩回去
  let zoom = Math.min(1, natW / w);
  // 多她同屏时主窗尺寸不变，其余形象是独立窗口
  return { w, h, zoom };
}

function applyPetZoom(zoom) {
  if (!win || win.isDestroyed()) return;
  const z = Math.max(0.2, Math.min(2, Number(zoom) || 1));
  win.webContents
    .executeJavaScript(
      `(function(){try{document.documentElement.style.setProperty('--db-pet-zoom','${z.toFixed(3)}')}catch(e){}})()`,
      true
    )
    .catch(() => {});
}

// 她的身高只有一把尺子：baseH × 档位。主窗和每个同伴都按它算，谁都别自带系数。
function bodyHeight(scale) {
  const s = Number.isFinite(Number(scale)) && Number(scale) > 0 ? Number(scale) : currentScale();
  return Math.max(120, Math.round((settings.baseH || 752) * s));
}

function applyBodyHeight(scale) {
  if (!win || win.isDestroyed()) return;
  // 只缩人物不缩 UI：--db-pet-zoom 仅作用在 #canvas（Live2D）上，
  // 自绘立绘靠 --db-body-h 的绝对像素定高，所以这里必须是整值，不除 zoom。
  const h = bodyHeight(scale);
  win.webContents
    .executeJavaScript(
      `(function(){try{document.documentElement.style.setProperty('--db-body-h','${h}px')}catch(e){}})()`,
      true
    )
    .catch(() => {});
}

// ---------- 多她同屏：每个形象一个独立窗口，真站在桌面上 ----------
// 立绘原图高 1014px，窗口直接按原比例给高度，不再塞进小卡片（塞进去会缩糊、会变形）。
const COMPANION_RATIO = {
  xinglan: 301 / 1014,
  doubao: 503 / 1014,
  gpt: 593 / 1014,
  claude: 576 / 1014,
  dsh: 416 / 1014,
};
let companions = new Map(); // id -> BrowserWindow
let companionDragUntil = 0; // 正在拖同伴时不要重排

// 她多高，跟主窗里那位是同一把尺子（bodyHeight），没有"专属系数"；
// 但"尺子上的刻度"归各自：谁调过自己那档就按自己的，没调过才跟总档位。
function companionHeight(id) {
  return Math.min(1100, Math.max(160, bodyHeight(scaleOf(id))));
}

function companionWidth(id, h) {
  return Math.max(70, Math.round(h * (COMPANION_RATIO[id] || 0.45)));
}

// 阵容一变就同步：主窗该不该显人、谁该有独立窗口、要不要挂"都回屋了"的提示
function syncCompanions() {
  if (typeof applyAvatar === "function") applyAvatar("girl");
  if (typeof applyAffinityBadge === "function") applyAffinityBadge();
  applyEmptyHint();
  if (!win || win.isDestroyed()) return;
  if (settings.mode !== "pet") {
    closeCompanions();
    return;
  }
  openCompanions();
  // 阵容刚变过，把「这轮台词归谁」重新摊一遍（新上场的那个也得知道）
  applySpeaker();
}

function applyEmptyHint() {
  if (!win || win.isDestroyed()) return;
  // 全员回屋时，主窗上留一句兜底提示（点它能叫出菜单）
  // 曾经的坑：这里额外要求 settings.avatar==='girl'，avatar 一切换提示就整个不显示了，
  // 用户那边看到的就是「桌宠没了、只剩一点气泡」，还以为是程序坏了。现在只看阵容。
  const show = settings.mode === "pet" && getTroupe().length === 0;  win.webContents
    .executeJavaScript(
      `(function(){
        var el = document.getElementById('db-empty');
        if (!el) {
          el = document.createElement('div');
          el.id = 'db-empty';
          el.style.cssText = 'position:fixed;left:50%;bottom:12%;transform:translateX(-50%);padding:14px 22px;border-radius:16px;background:rgba(19,21,31,.86);color:#efeaff;border:1px solid rgba(166,140,255,.55);font:14px/1.6 "Microsoft YaHei","PingFang SC",sans-serif;z-index:2147483000;cursor:pointer;backdrop-filter:blur(10px);white-space:nowrap;box-shadow:0 10px 30px rgba(0,0,0,.45),0 0 0 4px rgba(166,140,255,.10);animation:db-empty-pulse 2.4s ease-in-out infinite';
          el.innerHTML = '<b style="font-weight:600">全员都回屋了</b>　点这里把她们叫出来';
          el.addEventListener('click', function () {
            try { window.electron.ipcRenderer.send('db-empty-open-menu'); } catch (e) {}
          });
          var st = document.createElement('style');
          st.textContent = '@keyframes db-empty-pulse{0%,100%{box-shadow:0 10px 30px rgba(0,0,0,.45),0 0 0 4px rgba(166,140,255,.10)}50%{box-shadow:0 10px 30px rgba(0,0,0,.45),0 0 0 8px rgba(166,140,255,.22)}}';
          document.head.appendChild(st);
          document.body.appendChild(el);
        }
        el.style.display = ${show ? "'block'" : "'none'"};
        return true;
      })()`,
      true
    )
    .catch(() => {});
}

function closeCompanion(id) {
  const w = companions.get(id);
  companions.delete(id);
  if (w && !w.isDestroyed()) {
    try {
      w.close();
    } catch (_) {}
  }
}

function closeCompanions() {
  Array.from(companions.keys()).forEach(closeCompanion);
  companions.clear();
  logLine("[stage] 同伴全部收回");
}

function openCompanions() {
  if (!win || win.isDestroyed()) return;
  const troupe = getTroupe();
  // 主窗那个"身体"目前归 girlVer 用；她不在场上，主窗就空着，谁都不多占
  const host = girlOnStage() ? settings.girlVer : null;
  const others = troupe.filter((id) => id !== host);

  // 不在场上的窗口收掉
  Array.from(companions.keys()).forEach((id) => {
    if (others.indexOf(id) < 0) closeCompanion(id);
  });
  if (!others.length) {
    logLine("[stage] 没有独立同伴窗口");
    return;
  }

  const b = win.getBounds();
  const wa = screen.getDisplayMatching(b).workArea;

  // 她上场站哪儿，不归谁分配：屏幕里找一块空地方随机站，站不下再挤一挤。
  // 已经站着的窗口原地不动，位置只在这个进程里记着，重启就重新随机。
  const rects = [{ x: b.x - 8, y: b.y - 8, w: b.width + 16, h: b.height + 16 }];
  for (const [, c] of companions) {
    if (c && !c.isDestroyed()) {
      const cb = c.getBounds();
      rects.push({ x: cb.x - 8, y: cb.y - 8, w: cb.width + 16, h: cb.height + 16 });
    }
  }
  const overlaps = (x, y, w, h) =>
    rects.some((r) => x < r.x + r.w && x + w > r.x && y < r.y + r.h && y + h > r.y);
  const randomSpot = (w, h) => {
    for (let k = 0; k < 40; k++) {
      const x = wa.x + 8 + Math.floor(Math.random() * Math.max(1, wa.width - w - 16));
      const y = wa.y + 8 + Math.floor(Math.random() * Math.max(1, wa.height - h - 16));
      if (!overlaps(x, y, w, h)) return { x, y };
    }
    // 40 次都撞上：沿屏幕找第一个不撞的点
    for (let y = wa.y + 8; y < wa.y + wa.height - h - 8; y += 36) {
      for (let x = wa.x + 8; x < wa.x + wa.width - w - 8; x += 36) {
        if (!overlaps(x, y, w, h)) return { x, y };
      }
    }
    // 实在挤满：随便塞屏内（可能压到别人，但一定看得见）
    return {
      x: wa.x + Math.floor(Math.random() * Math.max(1, wa.width - w - 16)) + 8,
      y: wa.y + Math.floor(Math.random() * Math.max(1, wa.height - h - 16)) + 8,
    };
  };

  others.forEach((id) => {
    const h = companionHeight(id);
    const cw = companionWidth(id, h);
    let c = companions.get(id);
    const existed = !!c && !c.isDestroyed();
    let x, y;
    if (existed) {
      const cb = c.getBounds();
      // 菜单正撑着的窗口别碰：它的 bounds 是「她 + 菜单」的临时尺寸，
      // 拿它当体型尺寸去缩，看起来就是"人忽然被挤到一边、还卡进一块黑窗"。
      // 等菜单关掉，reboxAfterMenuClose() 会补一次校正。
      if (c.__menuOpen) {
        rects.push({ x: cb.x - 8, y: cb.y - 8, w: cb.width + 16, h: cb.height + 16 });
        logLine(`[stage]   ${id} 菜单开着，跳过尺寸校正`);
        return;
      }
      const onScreen = screen.getAllDisplays().some((d) => {
        const a = d.workArea;
        return cb.x + cb.width > a.x + 4 && cb.x < a.x + a.width - 4 &&
               cb.y + cb.height > a.y + 4 && cb.y < a.y + a.height - 4;
      });
      if (onScreen) {
        x = cb.x;
        y = cb.y;
      } else {
        // 旧位置飘到屏幕外了（换过显示器/分辨率/以前的排布），钳回最近的屏幕里
        const fixed = clampToNearestDisplay({ x: cb.x, y: cb.y, width: cw, height: h }, 0.94, 1.0);
        x = fixed.x;
        y = fixed.y;
        logLine(`[stage]   ${id} 位置越界 ${cb.x},${cb.y} -> ${x},${y}`);
      }
      // 体型改过、或者别人的档位变了：窗口跟着换尺寸，脚底保持原地
      if (Math.abs(cb.width - cw) > 1 || Math.abs(cb.height - h) > 1) {
        const grow = clampToNearestDisplay(
          { x: cb.x, y: cb.y + (cb.height - h), width: cw, height: h },
          0.94,
          1.0
        );
        x = grow.x;
        y = grow.y;
        try {
          c.setBounds({ x: x, y: y, width: cw, height: h });
        } catch (_) {}
        logLine(`[stage]   ${id} 换尺寸 ${cb.width}x${cb.height} -> ${cw}x${h}`);
      }
    } else {
      const spot = randomSpot(cw, h);
      x = spot.x;
      y = spot.y;
    }
    rects.push({ x: x - 8, y: y - 8, w: cw + 16, h: h + 16 });

    logLine(`[stage]   ${id} -> x=${x} y=${y} w=${cw} h=${h} reused=${existed}`);
    if (!existed) {
      c = new BrowserWindow({
        x: x,
        y: y,
        width: cw,
        height: h,
        frame: false,
        transparent: true,
        backgroundColor: "#00000000",
        hasShadow: false,
        resizable: false,
        minimizable: false,
        maximizable: false,
        skipTaskbar: true,
        alwaysOnTop: true,
        show: false,
        focusable: true,
        webPreferences: {
          preload: path.join(__dirname, "preload.js"),
          contextIsolation: true,
          nodeIntegration: false,
          backgroundThrottling: false,
          autoplayPolicy: "no-user-gesture-required",
        },
      });
      c.__girlId = id;
      c.setAlwaysOnTop(true, "screen-saver");
      c.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true });
      // 先透明再淡入：透明窗第一次 show 时，Windows 常会先给一帧黑底/白底，
      // 那一帧盖在别人身上，看着就像"人卡进一块黑窗里"，然后才正常。
      try { c.setOpacity(0); } catch (_) {}
      // 同伴窗口也用同一个声音开关：麦克风没开就不许出声
      try {
        c.webContents.setAudioMuted(!voiceLive);
      } catch (_) {}
      // 等「画出来 + 立绘拿到」两件事都齐了再露面：
      // 早先一到 ready-to-show 就 show，页面还是空白，立绘 2.5s 后又重下一遍，看起来就是闪几下
      let shown = false;
      c.__paintReady = false;
      c.__imgReady = false;
      const showOnce = () => {
        if (shown || !c || c.isDestroyed()) return;
        if (!c.__paintReady || !c.__imgReady) return;
        shown = true;
        c.showInactive();
        try { c.moveTop(); } catch (_) {}
        // 淡入：内容已经就位，再把不透明度推上去，避免露脸那一帧是黑框
        try { c.setOpacity(0.35); } catch (_) {}
        setTimeout(() => { try { if (c && !c.isDestroyed()) c.setOpacity(1); } catch (_) {} }, 90);
        logLine(`[stage] show ${id} (paint+img ready)`);
      };
      c.__showOnce = showOnce;
      c.once("ready-to-show", () => {
        if (!c || c.isDestroyed()) return;
        c.__paintReady = true;
        showOnce();
      });
      c.loadFile(path.join(__dirname, "companion.html"), { query: { id } });
      // 同伴窗也要知道「气泡停多久」「面板原生工具条显不显」
      c.webContents.on("did-finish-load", () => {
        if (!c || c.isDestroyed()) return;
        const sec = Number.isFinite(Number(settings.bubbleSec)) && Number(settings.bubbleSec) >= 0 ? Number(settings.bubbleSec) : 12;
        c.webContents
          .executeJavaScript(
            `(function(){try{window.__dbBubbleSec=${sec};}catch(e){}return true})()`,
            true
          )
          .catch(() => {});
      });
      // 兜底：三秒半还没齐就强制露脸，别让人一直等着
      setTimeout(() => {
        if (!c || c.isDestroyed()) return;
        c.__paintReady = true;
        c.__imgReady = true;
        showOnce();
      }, 3500);
      c.on("closed", () => {
        if (companions.get(id) === c) companions.delete(id);
      });
      companions.set(id, c);
    } else {
      c.__girlId = id;
      const cb = c.getBounds();
      // 体型跟着大家变，但位置是她自己的，别动
      if (cb.width !== cw || cb.height !== h) {
        c.setBounds({ x: cb.x, y: cb.y, width: cw, height: h });
      }
      // 这里不 show：还没到「画好了且立绘到手」就继续藏着，免得半成品窗口闪一下
    }
  });
  logLine(`[stage] 独立同伴 ${others.join(",")}`);
  if (process.argv.includes("--wins")) {
    try {
      const all = BrowserWindow.getAllWindows().map((w) => [
        w.webContents.getURL().split("/").pop().slice(0, 28),
        w.getBounds(),
        w.isVisible(),
        w.isAlwaysOnTop(),
      ]);
      logLine(`[wins] ${JSON.stringify(all)}`);
    } catch (_) {}
  }
}

// 主窗被拖走/切档后，只有"还没自己站过位置"的同伴需要重新找位置
function relayoutCompanionsSoon() {
  if (!companions.size) return;
  if (Date.now() < companionDragUntil) return;
  if (relayoutCompanionsSoon.timer) clearTimeout(relayoutCompanionsSoon.timer);
  relayoutCompanionsSoon.timer = setTimeout(() => {
    openCompanions();
  }, 450);
}

function applyStageToPage() {
  syncCompanions();
}

function setPetScale(scale) {
  const raw = Number(scale);
  const limit = fitScaleLimit();
  const target = Math.min(limit, Math.max(SCALE_MIN, Number.isFinite(raw) ? raw : 1));
  settings.petScale = Math.round(target * 100) / 100;
  // 总档位 = 一键统一全场，而且优先级压过所有人的个人值：
  // 清掉各人那份，并把统一锁打开（scaleUnified 开着时 scaleOf 直接返回总档位）
  settings.companionScale = {};
  settings.scaleUnified = true;
  saveSettings();
  if (settings.mode === "pet" && win && !win.isDestroyed()) {
    const { w, h, zoom } = petWindowSize(settings.petScale);
    const b = win.getBounds();
    let x = b.x + Math.round((b.width - w) / 2);
    let y = b.y + (b.height - h);
    const disp = screen.getDisplayMatching({ x, y, width: w, height: h });
    const wa = disp.workArea;
    x = Math.min(Math.max(x, wa.x), wa.x + Math.max(0, wa.width - w));
    y = Math.min(Math.max(y, wa.y), wa.y + Math.max(0, wa.height - h));
    win.setBounds({ x, y, width: w, height: h });
    settings.x = x;
    settings.y = y;
    settings.width = w;
    settings.height = h;
    saveSettings();
    writeRectFile();
    applyPetZoom(zoom);
    applyBodyHeight(settings.petScale);
    if (typeof petToast === "function") petToast(`桌宠大小 ${Math.round(settings.petScale * 100)}%`);
  }
  refreshTray();
  // 大家一起长个：同伴窗口按同一个身高重排；菜单开着的也要重算，不然人超出窗口
  syncCompanions();
  reboxOpenMenus();
  return settings.petScale;
}

// 文字输入条开/关：改设置并立即作用到页面（不用重启）
function setChatBar(on) {
  settings.chatBar = !!on;
  saveSettings();
  if (win && !win.isDestroyed()) {
    win.webContents
      .executeJavaScript(`(window.__dbChatBar && window.__dbChatBar(${!!on}))`, true)
      .catch(() => {});
  }
  if (typeof petToast === "function") petToast(on ? "输入框已打开（Alt+I 收起）" : "输入框已收起（Alt+I 打开）");
  refreshTray();
  return settings.chatBar;
}

// 状态气泡：贴人物旁边（true）或维持底部固定（false）
function setStatusBubble(on) {
  settings.statusBubble = !!on;
  saveSettings();
  if (win && !win.isDestroyed()) {
    win.webContents
      .executeJavaScript(`document.body.classList.toggle('db-bubble-off', ${!on})`, true)
      .catch(() => {});
  }
  if (typeof petToast === "function") petToast(on ? "状态气泡跟随人物" : "状态气泡固定在底部");
  return settings.statusBubble;
}

// 对话气泡停留时长：0 = 一直显示。改了立刻对现开的窗口生效。
function applyBubbleSec() {
  const sec = Number(settings.bubbleSec);
  const n = Number.isFinite(sec) && sec >= 0 ? sec : 12;
  const js = `(function(){try{window.__dbBubbleSec=${n};}catch(e){}return true})()`;
  if (win && !win.isDestroyed()) win.webContents.executeJavaScript(js, true).catch(() => {});
  for (const [, c] of companions) {
    if (c && !c.isDestroyed()) c.webContents.executeJavaScript(js, true).catch(() => {});
  }
  return n;
}

// 对话字幕气泡：显示「我说的」和「她回的」
function setSayBubble(on) {
  settings.sayBubble = !!on;
  saveSettings();
  if (win && !win.isDestroyed()) {
    win.webContents
      .executeJavaScript(
        `document.body.classList.toggle('db-say-off', ${!settings.sayBubble})`,
        true
      )
      .catch(() => {});
  }
  if (typeof petToast === "function") petToast(settings.sayBubble ? "对话字幕已开" : "对话字幕已关");
  return settings.sayBubble;
}

// 「在听」小标那一行写的是「允不允许亮」：麦关着的时候小标本来就不出来，
// 菜单还只写「显示」，人会以为自己在被听。这里把当前麦状态一起写进去，
// 每次重发菜单（开/关麦、拖菜单重开）都会重算。
function micTagLabel() {
  if (settings.micTag === false) return "「在听」小标：隐藏";
  return voiceLive
    ? "「在听」小标：显示 · 麦开着，说话时会亮"
    : "「在听」小标：显示 · 麦关着，先开麦才亮";
}

// 「在听」小标：只影响主窗页面里那行提示，不动底座
function setMicTag(on) {
  settings.micTag = !!on;
  saveSettings();
  if (win && !win.isDestroyed()) {
    win.webContents
      .executeJavaScript(`window.__dbMicTag ? window.__dbMicTag(${settings.micTag}) : false`, true)
      .catch(() => {});
  }
  if (typeof petToast === "function")
    petToast(
      settings.micTag
        ? "「在听」小标已开" + (voiceLive ? "" : " · 开了麦克风才会亮")
        : "「在听」小标已关"
    );
  return settings.micTag;
}

// 前端上报人物热区（窗口内 CSS 像素），主进程据此轮询光标决定是否穿透
ipcMain.on("pet-hot-rect", (_e, rects) => {
  hotRects = Array.isArray(rects)
    ? rects.filter((r) => Array.isArray(r) && r.length === 4 && r[2] > r[0] && r[3] > r[1])
    : [];
});

// ---------------------------------------------------------------- 穿透下的右键接管
// 整窗穿透时右键会漏到桌面，菜单就点不开。这里起一个低级鼠标钩子：
// 只在「穿透开着 + 右键落在桌宠窗口内」时吞掉这次右键，交给外壳自己弹菜单；
// 左键不受影响，照旧穿透到桌面。
const RECT_FILE = path.join(__dirname, "userdata", "pet-rect.txt");
const HOOK_PID_FILE = path.join(__dirname, "userdata", "right-hook.pid");
let hookProc = null;
let rectTimer = null;

// 上次异常退出可能留下钩子进程，按 pid 文件核对命令行后再清理，避免误杀
function killStaleHook() {
  try {
    if (!fs.existsSync(HOOK_PID_FILE)) return;
    const pid = parseInt(String(fs.readFileSync(HOOK_PID_FILE, "utf8")).trim(), 10);
    if (!Number.isFinite(pid) || pid <= 0) return;
    const cmdline = require("child_process").execSync(
      `powershell.exe -NoProfile -Command "(Get-CimInstance Win32_Process -Filter 'ProcessId=${pid}').CommandLine"`,
      { encoding: "utf8", windowsHide: true, timeout: 6000 }
    );
    if (/right-hook\.ps1/i.test(cmdline)) {
      require("child_process").execSync(`taskkill /PID ${pid} /F`, { windowsHide: true, timeout: 6000 });
      logLine(`清理残留右键钩子 ${pid}`);
    }
  } catch (_) {}
}

// 第 1~4 段是窗口物理像素矩形，第 5 段是「吞不吞右键」，第 6 段是「菜单开着没」——
// 钩子只在菜单开着时才上报左键，平时不多事。
function writeRectFile() {
  if (!win || win.isDestroyed()) return;
  try {
    const b = win.getBounds();
    const dpr = (screen.getDisplayMatching(b) || {}).scaleFactor || 1.5;
    const x = Math.round(b.x * dpr);
    const y = Math.round(b.y * dpr);
    const w = Math.round(b.width * dpr);
    const h = Math.round(b.height * dpr);
    const menuFlag = menuOpenFlag ? 1 : 0;
    fs.writeFileSync(
      RECT_FILE,
      `${x} ${y} ${w} ${h} ${settings.clickThrough ? 1 : 0} ${menuFlag}`,
      "utf8"
    );
  } catch (_) {}
}

function onHookRightClick(px, py) {
  if (!win || win.isDestroyed()) return;
  const b = win.getBounds();
  const dpr = (screen.getDisplayMatching(b) || {}).scaleFactor || 1.5;
  const lx = Math.max(2, Math.round(px / dpr - b.x));
  const ly = Math.max(2, Math.round(py / dpr - b.y));
  openPetMenu({ x: lx, y: ly, src: "hook" }).catch((err) => logLine(`钩子右键打开菜单失败：${err}`));
}

// 钩子脚本优先用 exe 旁边自带的（打包版可脱离源码树独立跑），没有再回落 ROOT
function hookScriptPath() {
  try {
    const exeSide = path.join(path.dirname(process.execPath), "scripts", "right-hook.ps1");
    if (fs.existsSync(exeSide)) return exeSide;
  } catch (_) {}
  return path.join(ROOT, "scripts", "right-hook.ps1");
}

function killHookScriptPath() {
  try {
    const exeSide = path.join(path.dirname(process.execPath), "scripts", "kill-right-hook.ps1");
    if (fs.existsSync(exeSide)) return exeSide;
  } catch (_) {}
  return path.join(ROOT, "scripts", "kill-right-hook.ps1");
}

function startRightHook() {
  if (hookProc) return;
  killStaleHook();
  const script = hookScriptPath();
  if (!fs.existsSync(script)) {
    logLine(`右键钩子脚本不存在：${script}`);
    return;
  }
  // 旧钩子会抢事件且没人接收，先清场再起新的
  const cleaner = killHookScriptPath();
  if (fs.existsSync(cleaner)) {
    try {
      require("child_process")
        .execFile("powershell.exe", ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", cleaner], { windowsHide: true }, () => {
          setTimeout(spawnRightHook, 700);
        });
    } catch (_) {
      spawnRightHook();
    }
  } else {
    spawnRightHook();
  }
}

function spawnRightHook() {
  if (hookProc) return;
  const script = hookScriptPath();
  if (!fs.existsSync(script)) {
    logLine(`右键钩子脚本不存在：${script}`);
    return;
  }
  try {
    hookProc = spawn(
      "powershell.exe",
      ["-NoProfile", "-ExecutionPolicy", "Bypass", "-WindowStyle", "Hidden", "-File", script, "-RectFile", RECT_FILE],
      { windowsHide: true }
    );
  } catch (err) {
    logLine(`右键钩子启动失败：${err}`);
    hookProc = null;
    return;
  }
  hookProc.stdout.setEncoding("utf8");
  hookProc.stdout.on("data", (text) => {
    String(text)
      .split(/\r?\n/)
      .forEach((line) => {
        if (line.startsWith("RCLICK ")) {
          const parts = line.slice(7).trim().split(/\s+/);
          const px = Number(parts[0]);
          const py = Number(parts[1]);
          if (Number.isFinite(px) && Number.isFinite(py)) onHookRightClick(px, py);
        } else if (line.startsWith("LCLICK ")) {
          // 菜单开着时的每一次左键：点在菜单框外就关掉它
          const parts = line.slice(7).trim().split(/\s+/);
          const px = Number(parts[0]);
          const py = Number(parts[1]);
          if (!Number.isFinite(px) || !Number.isFinite(py)) return;
          if (!menuOpenFlag) return;
          const b = win && !win.isDestroyed() ? win.getBounds() : null;
          const dpr = b ? (screen.getDisplayMatching(b) || {}).scaleFactor || 1.5 : 1.5;
          const dipX = px / dpr;
          const dipY = py / dpr;
          const r = menuScreenRect;
          let inside;
          if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) {
            // 主窗菜单独立成窗口：窗口边界就是菜单边界（外面留一圈内边距）
            const mb = menuWin.getBounds();
            inside = dipX >= mb.x - 4 && dipX <= mb.x + mb.width + 4 && dipY >= mb.y - 4 && dipY <= mb.y + mb.height + 4;
          } else if (menuOwnerWin && !menuOwnerWin.isDestroyed()) {
            // 同伴窗菜单：优先用页面报上来的矩形，没报到就按整个窗口算
            const cr = companionRect;
            const ob = menuOwnerWin.getBounds();
            inside = cr && cr.w > 0 && cr.h > 0
              ? dipX >= cr.x - 6 && dipX <= cr.x + cr.w + 6 && dipY >= cr.y - 6 && dipY <= cr.y + cr.h + 6
              : dipX >= ob.x && dipX <= ob.x + ob.width && dipY >= ob.y && dipY <= ob.y + ob.height;
          } else {
            // 拿不到菜单矩形（页面还没报）就按「窗口内算菜单」兜底，宁可少关也不要乱关
            inside = r && r.w > 0 && r.h > 0
              ? dipX >= r.x - 6 && dipX <= r.x + r.w + 6 && dipY >= r.y - 6 && dipY <= r.y + r.h + 6
              : !!b && dipX >= b.x && dipX <= b.x + b.width && dipY >= b.y && dipY <= b.y + b.height;
          }
          if (!inside) closeMenuByOutsideClick();
        } else if (line.startsWith("HOOK")) {
          logLine(`[hook] ${line}`);
        }
      });
  });
  hookProc.stderr.on("data", (b) => logLine(`[hook-err] ${String(b).slice(0, 240)}`));
  try {
    fs.writeFileSync(HOOK_PID_FILE, String(hookProc.pid), "utf8");
  } catch (_) {}
  hookProc.on("exit", (code) => {
    logLine(`[hook] 退出 ${code}`);
    hookProc = null;
    try {
      fs.unlinkSync(HOOK_PID_FILE);
    } catch (_) {}
  });
  if (!rectTimer) rectTimer = setInterval(writeRectFile, 1000);
  writeRectFile();
}

function stopRightHook() {
  if (rectTimer) {
    clearInterval(rectTimer);
    rectTimer = null;
  }
  if (hookProc) {
    try {
      hookProc.kill();
    } catch (_) {}
    hookProc = null;
  }
}

function startHotPoll() {
  if (hotPollTimer) return;
  hotPollTimer = setInterval(() => {
    if (!win || win.isDestroyed()) return;
    if (!settings.clickThrough || menuOpenFlag) return;
    if (!hotRects.length) return;
    let b, p;
    try {
      b = win.getBounds();
      p = screen.getCursorScreenPoint();
    } catch (_) {
      return;
    }
    const x = p.x - b.x;
    const y = p.y - b.y;
    const hit = hotRects.some((r) => x >= r[0] && x <= r[2] && y >= r[1] && y <= r[3]);
    const ignore = !hit;
    if (hoverIgnore === ignore) return;
    hoverIgnore = ignore;
    win.setIgnoreMouseEvents(ignore, { forward: true });
  }, 40);
}

// 哪个窗口的菜单正开着：null = 主窗，否则是某个同伴窗
let menuOwnerWin = null;
// 同伴窗菜单自己的屏幕矩形（DIP）
let companionRect = null;

ipcMain.on("pet-menu-visible", (_e, visible) => {
  menuOpenFlag = !!visible;
  menuOwnerWin = null;
  companionRect = null;
  // 菜单收了，把她那个临时撑高的窗口收回原样（脚底一直没动，收回去看不出跳）
  if (!menuOpenFlag) shrinkHostAfterMenu();
  if (!win || win.isDestroyed()) return;
  // 立刻把「菜单开着」写进矩形文件，钩子才能开始盯左键（它 250ms 轮询一次）
  writeRectFile();
  if (!settings.clickThrough) return;
  hoverIgnore = !menuOpenFlag;
  win.setIgnoreMouseEvents(!menuOpenFlag, { forward: true });
});

// 同伴窗的菜单：报自己的屏幕矩形，点框外就关
ipcMain.on("companion-menu-visible", (e, visible) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  if (!c || c.isDestroyed()) return;
  menuOpenFlag = !!visible;
  menuOwnerWin = visible ? c : null;
  companionRect = null;
  writeRectFile();
});

ipcMain.on("companion-menu-rect", (e, r) => {
  if (!r) return;
  const c = BrowserWindow.fromWebContents(e.sender);
  if (!c || c.isDestroyed() || c !== menuOwnerWin) return;
  companionRect = {
    x: Number(r.x) || 0,
    y: Number(r.y) || 0,
    w: Number(r.w) || 0,
    h: Number(r.h) || 0,
  };
});

// ---------- 主窗菜单：独立一扇窗口（2026-12-25） ----------
// 以前菜单画在桌宠那扇窗口里，为放得下还得把窗口撑高；于是「拖菜单」实际拖的是整扇窗，
// 人物和气泡又都在同一扇窗里，看起来就是整体一起走。现在菜单单独一扇透明窗：
// 拖它只动它自己，人物和气泡待在原来的窗口里一动不动。
let menuWin = null;
let menuAnchor = null;      // 菜单锚点：右键点的那个屏幕坐标（DIP）
let menuDragBase = null;
let menuMeasured = false;   // 这一次打开是否已经按锚点摆过位（摆过就不再跟着重排）

function ensureMenuWin() {
  if (menuWin && !menuWin.isDestroyed()) return menuWin;
  // 先开成「整屏那么高」：菜单自己按 100vh 判高度，窗口太小会把菜单裁成一小条。
  // 页面量完真实尺寸后，再缩成正好装得下菜单的大小。
  const wa0 = screen.getPrimaryDisplay().workArea;
  menuWin = new BrowserWindow({
    x: wa0.x,
    y: wa0.y,
    width: 340,
    height: wa0.height,
    frame: false,
    transparent: true,
    backgroundColor: "#00000000",
    hasShadow: false,
    resizable: false,
    minimizable: false,
    maximizable: false,
    skipTaskbar: true,
    alwaysOnTop: true,
    fullscreenable: false,
    show: false,
    focusable: true,
    webPreferences: {
      preload: path.join(__dirname, "preload.js"),
      contextIsolation: true,
      nodeIntegration: false,
      backgroundThrottling: false,
    },
  });
  try { menuWin.setAlwaysOnTop(true, "screen-saver"); } catch (_) {}
  try { menuWin.setVisibleOnAllWorkspaces(true, { visibleOnFullScreen: true }); } catch (_) {}
  // 先全透明：窗口第一次 show 时 Windows 常先给一帧黑底，等页面量好尺寸再露面
  try { menuWin.setOpacity(0); } catch (_) {}
  menuWin.__ready = false;
  menuWin.webContents.on("did-finish-load", () => {
    if (menuWin && !menuWin.isDestroyed()) menuWin.__ready = true;
  });
  menuWin.loadFile(path.join(__dirname, "menu.html"));
  menuWin.on("closed", () => {
    menuWin = null;
    menuOpenFlag = false;
  });
  return menuWin;
}

// 按右键那一点摆菜单：默认摊在点外侧，右边放不下翻左边，下面放不下往上顶
function placeMenuWindow(w, h) {
  if (!menuWin || menuWin.isDestroyed()) return;
  const pad = 8;
  const gap = 16;
  const a = menuAnchor || { x: 100, y: 100 };
  const wa = screen.getDisplayNearestPoint({ x: Math.round(a.x), y: Math.round(a.y) }).workArea;
  const ww = Math.min(Math.round(w), wa.width - pad * 2);
  const hh = Math.min(Math.round(h), wa.height - pad * 2);
  let x = a.x + gap;
  if (x + ww > wa.x + wa.width - pad) x = a.x - ww - gap;
  x = Math.max(wa.x + pad, Math.min(x, wa.x + wa.width - ww - pad));
  let y = Math.round(a.y - hh * 0.12);
  y = Math.max(wa.y + pad, Math.min(y, wa.y + wa.height - hh - pad));
  try {
    menuWin.setBounds({ x: Math.round(x), y: Math.round(y), width: ww, height: hh });
  } catch (_) {}
}

async function showMenuWindow(anchor, data) {
  const mw = ensureMenuWin();
  menuAnchor = { x: Number(anchor && anchor.x) || 100, y: Number(anchor && anchor.y) || 100 };
  menuOpenFlag = true;
  menuOwnerWin = null;
  menuScreenRect = null;
  menuDragBase = null;
  menuMeasured = false;
  // 钩子靠这个文件决定什么时候开始盯左键（它 250ms 轮询一次）
  writeRectFile();
  try { mw.setOpacity(0); } catch (_) {}
  const sendData = () => {
    try { mw.webContents.send("menu-data", { anchor: menuAnchor, data }); } catch (_) {}
    if (!mw.isVisible()) {
      try { mw.showInactive(); } catch (_) {}
    }
    try { mw.moveTop(); } catch (_) {}
  };
  // 第一次开菜单时页面可能还没加载完，等它 ready 再发，不然这份数据就丢了
  if (mw.__ready) sendData();
  else {
    try { mw.webContents.once("did-finish-load", sendData); } catch (_) {}
  }
}

function hideMenuWindow() {
  const mw = menuWin && !menuWin.isDestroyed() ? menuWin : null;
  if (mw) {
    try { mw.webContents.send("menu-close"); } catch (_) {}
    try { mw.hide(); } catch (_) {}
  }
  const was = menuOpenFlag;
  menuOpenFlag = false;
  menuOwnerWin = null;
  menuScreenRect = null;
  menuDragBase = null;
  writeRectFile();
  if (settings.clickThrough && win && !win.isDestroyed()) {
    hoverIgnore = true;
    try { win.setIgnoreMouseEvents(true, { forward: true }); } catch (_) {}
  }
  if (was) logLine("[menu] 关闭（独立菜单窗）");
}

ipcMain.on("menu-request-close", () => hideMenuWindow());

// 页面量好菜单多大 → 摆窗口、定尺寸，然后才让它露出来
ipcMain.on("menu-measure", (e, s) => {
  const mw = BrowserWindow.fromWebContents(e.sender);
  if (!mw || mw.isDestroyed() || mw !== menuWin) return;
  const w = Number(s && s.w) || 300;
  const h = Number(s && s.h) || 260;
  if (!menuMeasured) {
    // 第一次：按右键那一点摆位
    placeMenuWindow(w, h);
    menuMeasured = true;
  } else {
    // 后面（点了开关原地重发数据、展开了子菜单）：只改大小，别把菜单拽回原点
    const cur = mw.getBounds();
    const wa = screen.getDisplayMatching(cur).workArea;
    const ww = Math.min(Math.round(w), wa.width - 16);
    const hh = Math.min(Math.round(h), wa.height - 16);
    const nx = Math.max(wa.x, Math.min(cur.x, wa.x + wa.width - ww));
    const ny = Math.max(wa.y, Math.min(cur.y, wa.y + wa.height - hh));
    try { mw.setBounds({ x: nx, y: ny, width: ww, height: hh }); } catch (_) {}
  }
  menuDragBase = mw.getBounds();
  try { mw.setOpacity(1); } catch (_) {}
  if (!mw.isVisible()) {
    try { mw.show(); } catch (_) {}
  }
  try { mw.moveTop(); } catch (_) {}
  try { mw.focus(); } catch (_) {}
  try { mw.webContents.send("menu-shown"); } catch (_) {}
  writeRectFile();
});

ipcMain.on("menu-drag-begin", (e) => {
  const mw = BrowserWindow.fromWebContents(e.sender);
  if (!mw || mw.isDestroyed() || mw !== menuWin) return;
  menuDragBase = mw.getBounds();
});

ipcMain.on("menu-drag", (e, p) => {
  const mw = BrowserWindow.fromWebContents(e.sender);
  if (!mw || mw.isDestroyed() || mw !== menuWin) return;
  if (!menuDragBase) menuDragBase = mw.getBounds();
  const base = menuDragBase;
  const wa = screen.getDisplayMatching(base).workArea;
  const nx = Math.max(wa.x, Math.min(base.x + (Number(p && p.dx) || 0), wa.x + wa.width - base.width));
  const ny = Math.max(wa.y, Math.min(base.y + (Number(p && p.dy) || 0), wa.y + wa.height - base.height));
  if (nx === base.x && ny === base.y) return;
  menuDragBase = { x: nx, y: ny, width: base.width, height: base.height };
  try { mw.setBounds(menuDragBase); } catch (_) {}
  writeRectFile();
});

// 页面报上来的菜单矩形（屏幕 DIP），用来区分「点在菜单里」和「点在菜单外」
let menuScreenRect = null;
ipcMain.on("pet-menu-rect", (_e, r) => {
  if (!r) return;
  menuScreenRect = {
    x: Number(r.x) || 0,
    y: Number(r.y) || 0,
    w: Number(r.w) || 0,
    h: Number(r.h) || 0,
  };
});

// 点菜单外面就把菜单关掉。以前只有「页面内 mousedown」和「窗口失焦」两条路，
// 点桌面、点别的程序时经常不触发，用户就以为菜单关不掉。
function closeMenuByOutsideClick() {
  if (!menuOpenFlag) return;
  // 主窗菜单现在是独立窗口：直接收掉它，桌宠窗口根本不用管
  if (menuWin && !menuWin.isDestroyed() && menuWin.isVisible()) {
    hideMenuWindow();
    return;
  }
  const owner = menuOwnerWin && !menuOwnerWin.isDestroyed() ? menuOwnerWin : null;
  menuOpenFlag = false;
  menuOwnerWin = null;
  menuScreenRect = null;
  companionRect = null;
  writeRectFile();
  if (owner) {
    try {
      owner.webContents.send("companion-menu-close");
    } catch (_) {}
  } else if (win && !win.isDestroyed()) {
    try {
      win.webContents.send("pet-menu-close");
    } catch (_) {}
    // 页面万一没回 pet-menu-visible(false)，窗口也不能一直撑着
    shrinkHostAfterMenu();
  }
  logLine(`[menu] 点外面关闭(${owner ? "同伴" : "主窗"})`);
}

// 前端 → 主进程
// 前端（Open-LLM-VTuber）是固定宽度的桌面布局，内部按 ≥1280px 设计，
// 窗口小一点也不自适应，只会被裁掉。所以完整面板一律平铺整个工作区。
function fillWorkArea() {
  if (!win || win.isDestroyed()) return;
  const wa = screen.getDisplayMatching(win.getBounds()).workArea;
  try {
    win.setMinimumSize(900, 620);
  } catch (_) {}
  win.setResizable(true);
  win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
  // 视口尺寸和页面缩放都记下来：面板"内容被放大裁掉"就是这两者不一致造成的
  setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    win.webContents
      .executeJavaScript(
        `JSON.stringify({iw:window.innerWidth,ih:window.innerHeight,dpr:devicePixelRatio})`,
        true
      )
      .then((vp) => {
        try {
          logLine(
            `[fill] bounds=${JSON.stringify(win.getBounds())} vp=${vp} zoom=${win.webContents.getZoomFactor()}`
          );
        } catch (_) {}
      })
      .catch(() => {});
  }, 400);
}

// 切回桌宠：窗口按 petWindowSize 复位（含 UI 下限），人物按 zoom 补缩
function restorePetBounds() {
  if (!win || win.isDestroyed()) return;
  const { w, h, zoom } = petWindowSize(hostScale());
  const wa = screen.getDisplayMatching(win.getBounds()).workArea;
  const x = Math.max(wa.x, Math.min(wa.x + wa.width - w - 24, settings.x != null ? settings.x : wa.x + wa.width - w - 24));
  const y = Math.max(wa.y, Math.min(wa.y + wa.height - h - 8, settings.y != null ? settings.y : wa.y + wa.height - h - 8));
  try {
    win.setMinimumSize(200, 200);
  } catch (_) {}
  win.setBounds({ x, y, width: w, height: h });
  applyPetZoom(zoom);
  applyBodyHeight(hostScale());
}

// 完整面板 / 桌宠 两套版式靠 body class 分流，注入脚本与模式切换都要改它
function applyModeClass(mode) {
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript(
      `document.body && document.body.classList.toggle('db-mode-window', ${
        mode === "window" ? "true" : "false"
      })`,
      true
    )
    .catch(() => {});
}

// 主窗那位换了状态（说话中/思考中/聆听中/闲着），在场的同伴跟着动：
// 台词归谁由「点名」决定（见 GIRL_NAMES / applySpeaker），
// 这里只负责把真实状态转发下去，谁张嘴谁听着由各窗口自己按 speaker 判断。
// 「这轮她真的开口说话了」——决定离开 speaking 时要不要开始收气泡
let saySawSpeaking = false;

ipcMain.on("db-girl-state", (_e, s) => {
  const st = ["idle", "listening", "thinking", "speaking"].indexOf(String(s)) >= 0 ? String(s) : "idle";
  // 字幕气泡的计时锚点是「语音说完」，不是「字出现」：
  // 进 speaking 就暂停兜底计时，离开 speaking 才开始按「气泡停留」倒秒。
  // 只在真的说过话之后才算数，免得思考中/聆听中把气泡提前收走。
  if (st === "speaking") {
    saySawSpeaking = true;
    if (win && !win.isDestroyed()) {
      win.webContents
        .executeJavaScript("window.__dbSpeakStart && window.__dbSpeakStart(), true", true)
        .catch(() => {});
    }
  } else if (saySawSpeaking) {
    saySawSpeaking = false;
    if (win && !win.isDestroyed()) {
      win.webContents
        .executeJavaScript("window.__dbSpeakEnd && window.__dbSpeakEnd(), true", true)
        .catch(() => {});
    }
  }
  for (const [, c] of companions) {
    if (!c || c.isDestroyed()) continue;
    try {
      c.webContents.send("companion-state", st);
    } catch (err) {}
  }
});

// 同伴窗刚起来时问一句「这轮台词归不归我」——窗口可能是在点名之后才上场的
ipcMain.on("companion-whoami", (e) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  const id = c && c.__girlId;
  const who = currentSpeakerId();
  try {
    e.sender.send("companion-speaker", !!id && !!who && who === id);
  } catch (_) {}
});

// 同伴窗把立绘真正拿到手了，可以露面
ipcMain.on("companion-image-ready", (e) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  if (!c || c.isDestroyed()) return;
  c.__imgReady = true;
  if (typeof c.__showOnce === "function") c.__showOnce();
});

// 同伴窗拖动：不信任页面报的坐标，直接读系统光标位置跟着走
// （页面报增量时窗口追不上鼠标、页面报累计又会因窗口移动产生反馈环，两种都会抖）
ipcMain.on("companion-drag-start", (e) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  if (!c || c.isDestroyed()) return;
  companionDragUntil = Date.now() + 1000;
  const b = c.getBounds();
  const p = screen.getCursorScreenPoint();
  c.__dragFrom = b;
  c.__grabDx = p.x - b.x; // 光标在窗口内的偏移，拖动全程保持不变
  c.__grabDy = p.y - b.y;
  // 拖动期间每帧都按「该有的尺寸」重设，别让系统取整把窗口越拖越胖
  const hh = companionHeight(c.__girlId);
  c.__dragW = companionWidth(c.__girlId, hh);
  c.__dragH = hh;
});
ipcMain.on("companion-drag", (e) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  if (!c || c.isDestroyed() || !c.__dragFrom) return;
  const f = c.__dragFrom;
  const p = screen.getCursorScreenPoint();
  const w = c.__dragW || f.width;
  const h = c.__dragH || f.height;
  let x = Math.round(p.x - (c.__grabDx || 0));
  let y = Math.round(p.y - (c.__grabDy || 0));
  // 同样不许甩出屏（副形象窗口窄，要求露出的比例更高一点）
  const nb = clampToNearestDisplay({ x, y, width: w, height: h }, 0.94, 1.0);
  x = nb.x;
  y = nb.y;
  if (x === f.x && y === f.y) return;
  f.x = x;
  f.y = y;
  c.setBounds({ x: x, y: y, width: w, height: h });
  companionDragUntil = Date.now() + 1200;
});
ipcMain.on("companion-drag-end", (e) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  if (c && !c.isDestroyed()) {
    // 收尾再校一次尺寸，位置按最后一次算出来的来
    const b = c.getBounds();
    const w = c.__dragW || b.width;
    const h = c.__dragH || b.height;
    if (b.width !== w || b.height !== h) {
      c.setBounds({ x: b.x, y: b.y, width: w, height: h });
      logLine(`[drag] fix size ${b.width}x${b.height} -> ${w}x${h}`);
    }
    c.__dragFrom = null;
    logLine(`[drag] end ${c.__girlId || "?"} ${JSON.stringify(c.getBounds())}`);
  }
  companionDragUntil = 0;
});

// 点一下同伴 = 和她说话：把对话框切到她，并记住这次是和谁在说
function openChatWith(id) {
  if (GIRL_IDS.indexOf(id) < 0) id = "xinglan";
  settings.chatWith = id;
  saveSettings();
  if (WORKSPACES[id]) {
    settings.workspaceId = id;
    saveSettings();
  }
  // 面板背景人物必须就是正在对话的那位，否则用户分不清在跟谁说话
  if (settings.girlVer !== id && settings.avatar === "girl") {
    settings.girlVer = id;
    saveSettings();
    applyAvatar("girl");
    if (win && !win.isDestroyed()) {
      win.webContents
        .executeJavaScript(`(window.__dbGirl && window.__dbGirl.setVersion(${JSON.stringify(id)}), true)`)
        .catch(() => {});
    }
    refreshTray();
  }
  // 完整面板里说话，右侧那块才是对话框
  if (settings.mode !== "window") {
    switchMode("window");
  }
  setTimeout(() => {
    if (!win || win.isDestroyed()) return;
    win.webContents
      .executeJavaScript(
        // 圆钮下线了，这里不再"点一下展开输入条"，直接找面板里那个可见的输入框聚焦
        `(function(){
          var cand = document.querySelectorAll('textarea, input[type="text"]');
          for (var i = 0; i < cand.length; i++) {
            var c = cand[i];
            if (c.offsetParent && c.offsetWidth > 40) { try { c.focus(); } catch (e) {} break; }
          }
          return true;
        })()`,
        true
      )
      .catch(() => {});
  }, 900);
  petToast("在跟 " + troupeShort(id) + " 说话");
  logLine(`[chatWith] ${id}`);
}

ipcMain.on("db-say-to", (_e, id) => openChatWith(String(id || "")));

// 面板里用户发的一句话：记进 memory，顺带推一下亲密度（+1），并刷新控制台
ipcMain.on("db-note-turn", (_e, role, text) => {
  const t = String(text || "").trim();
  if (!t) return;
  try {
    memory.addTurn(role === "ai" ? "ai" : "me", t, affinityWho());
    if (role !== "ai") memory.bump(affinityWho(), "对话", 1);
    pushConsoleState();
  } catch (err) {
    logLine(`[mem] 记账失败 ${err && err.message}`);
  }
});
ipcMain.on("db-empty-open-menu", () => {
  openPetMenu({ x: 8, y: 8, src: "empty" });
});

ipcMain.on("db-pick-girl", (_e, id) => {
  if (GIRL_IDS.indexOf(id) < 0) return;
  if (settings.girlVer === id) {
    applyStageToPage();
    return;
  }
  settings.girlVer = id;
  saveSettings();
  applyAvatar("girl");
  applyStageToPage();
  petToast("换到 " + (GIRL_LABELS[id] || id).split("·")[0].trim());
  logLine(`[stage] pick ${id}`);
});

// 同伴窗那面小牌子要显示她自己的亲密度：五个人各记各的，别拿别人的数字充数
ipcMain.handle("companion-affinity", (_e, gid) => {
  const id = GIRL_IDS.indexOf(String(gid || "")) >= 0 ? String(gid) : "xinglan";
  const a = memory.affinity(id);
  return {
    levelName: a.levelName,
    points: a.points,
    show: settings.affinityBadge !== false,
  };
});

// 同伴窗口的菜单：不再自己长一套，直接借主窗那份数据（同一套 UI、按她的形象裁内容）
ipcMain.handle("companion-menu", async (_e, id) => {
  const gid = GIRL_IDS.indexOf(id) >= 0 ? id : "xinglan";
  const data = await buildPetMenuData({ who: gid, x: 8, y: 8 });
  data.girlId = gid;
  return data;
});

// 右键她 → 先把窗口朝一侧撑开，菜单摆在她旁边那半，最后才让页面摊开
// 两条硬要求（用户定的）：菜单区尺寸固定，不随体型缩水；菜单不压在人身上，放旁边。
const COMPANION_MENU_W = 300; // 菜单区固定宽度
const COMPANION_MENU_H = 520; // 菜单区固定高度：按最大体型留够，人小也不缩
// 把她那个窗朝一侧撑开、算出「她钉在哪」「菜单放哪」。
// 抽成函数：菜单开着的时候体型又被改了，要按新窗口重算一遍推给她（rebox），
// 否则页面还钉着撑开时的旧矩形，立绘就超出窗口、只露一部分。
function openCompanionMenu(c, baseOverride) {
  if (!c || c.isDestroyed()) return null;
  let id = "";
  for (const [k, w] of companions) {
    if (w === c) {
      id = k;
      break;
    }
  }
  if (!id) return null;
  // baseOverride：菜单已经开着、只是体型变了要重算时，用她"本来的"那个矩形当底，
  // 不然会拿已经撑开的大窗再往外加一层菜单
  const b = baseOverride || c.getBounds();
  // 只在第一次撑开时记住原样，后来重算不能覆盖（那是关菜单要还原的位置）
  if (!c.__menuOpen) c.__menuBounds = b;
  c.__menuOpen = true;
  const wa = screen.getDisplayMatching(b).workArea;
  const GAP = 8; // 她和菜单之间留一道缝，别贴在一起
  // 右边放得下就摆右边，放不下摆左边，两边都挤（贴着屏边）才叠到她窗里
  let side = "right";
  if (b.x + b.width + GAP + COMPANION_MENU_W > wa.x + wa.width - 4) {
    side = b.x - GAP - COMPANION_MENU_W >= wa.x + 4 ? "left" : "overlay";
  }
  // 窗口高度 = 她那个窗和菜单区里更高的那个；她始终贴底，所以往上长
  const H = Math.min(Math.max(b.height, COMPANION_MENU_H), wa.height - 8);
  let W, x, y, panel;
  if (side === "overlay") {
    W = Math.max(b.width, COMPANION_MENU_W + 8);
    x = b.x;
    y = b.y + b.height - H;
    panel = { x: 4, y: 4, w: W - 8, h: H - 8 };
  } else if (side === "right") {
    W = b.width + GAP + COMPANION_MENU_W;
    x = b.x;
    y = b.y + b.height - H;
    panel = { x: b.width + GAP, y: 0, w: COMPANION_MENU_W, h: H };
  } else {
    W = b.width + GAP + COMPANION_MENU_W;
    x = b.x - GAP - COMPANION_MENU_W;
    y = b.y + b.height - H;
    panel = { x: 0, y: 0, w: COMPANION_MENU_W, h: H };
  }
  x = Math.max(wa.x + 4, Math.min(x, wa.x + wa.width - W - 4));
  y = Math.max(wa.y + 4, Math.min(y, wa.y + wa.height - H - 4));
  if (W !== b.width || H !== b.height || x !== b.x || y !== b.y) {
    try {
      c.setBounds({ x, y, width: W, height: H });
    } catch (_) {}
  }
  logLine(`[companion-menu] ${id} 摊开 ${W}x${H} @${x},${y} side=${side}`);
  // 两层矩形都换算成新窗口内的坐标交回去：
  // avatar 让她钉在原地（不然窗口一撑大，object-fit 会把她整个放大），panel 是菜单该待的地方
  return {
    id,
    side,
    width: W,
    height: H,
    avatar: { x: b.x - x, y: b.y - y, w: b.width, h: b.height },
    panel,
  };
}

ipcMain.handle("companion-menu-open", (e) => openCompanionMenu(BrowserWindow.fromWebContents(e.sender)));

// 菜单开着的时候体型被改了：先按新档位重算"她自己该占的矩形"（脚底和横向中心不动），
// 再基于它重算撑开后的窗口 + 面板位置，推回页面重新钉。
// 不做这一步的话，页面还钉着撑开时那个大矩形，人就会超出窗口只露一部分，点一下才恢复。
function reboxOpenMenus() {
  for (const [, c] of companions) {
    if (!c || c.isDestroyed() || !c.__menuOpen || !c.__menuBounds) continue;
    const id = c.__girlId;
    const h = companionHeight(id);
    const cw = companionWidth(id, h);
    const old = c.__menuBounds;
    const cx = old.x + old.width / 2;
    const foot = old.y + old.height;
    const fixed = clampToNearestDisplay(
      { x: Math.round(cx - cw / 2), y: foot - h, width: cw, height: h },
      0.94,
      1.0
    );
    // 关菜单要还原到"新档位"的自己，不是旧档位
    c.__menuBounds = { x: fixed.x, y: fixed.y, width: cw, height: h };
    const box = openCompanionMenu(c, c.__menuBounds);
    if (box) {
      try {
        c.webContents.send("companion-menu-rebox", box);
      } catch (_) {}
    }
  }
}

// 拖菜单：只挪窗口，人留在屏幕上原位（页面会把立绘反向补偿）。
// 所以"把菜单拖开看看她"是可行的，关掉菜单窗口还会回到她脚下。
ipcMain.on("companion-menu-drag-begin", (e) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  if (!c || c.isDestroyed()) return;
  c.__dragBase = c.getBounds();
});
ipcMain.on("companion-menu-drag", (e, p) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  if (!c || c.isDestroyed()) return;
  const d = p || {};
  if (!c.__dragBase) c.__dragBase = c.getBounds();
  const base = c.__dragBase;
  const wa = screen.getDisplayMatching(base).workArea;
  const nx = Math.max(wa.x, Math.min(base.x + (Number(d.dx) || 0), wa.x + wa.width - base.width));
  const ny = Math.max(wa.y, Math.min(base.y + (Number(d.dy) || 0), wa.y + wa.height - base.height));
  if (nx === base.x && ny === base.y) return;
  try {
    c.setBounds({ x: nx, y: ny, width: base.width, height: base.height });
  } catch (_) {}
});

// 菜单收起：窗口回原尺寸原位置
function restoreCompanionBox(c) {
  if (!c || c.isDestroyed() || !c.__menuBounds) return;
  c.__dragBase = null;
  c.__menuOpen = false;
  const b = c.__menuBounds;
  c.__menuBounds = null;
  try {
    c.setBounds(b);
  } catch (_) {}
}

// 菜单关掉之后补一次校正：撑窗期间可能改过体型、或者阵容变过，
// 现在窗口回到她自己的尺寸，得让它跟当前档位对齐
function reboxAfterMenuClose(c) {
  setTimeout(() => {
    if (!c || c.isDestroyed() || c.__menuOpen) return;
    openCompanions();
  }, 80);
}
ipcMain.handle("companion-menu-close", (e) => {
  const c = BrowserWindow.fromWebContents(e.sender);
  restoreCompanionBox(c);
  reboxAfterMenuClose(c);
  return { ok: true };
});

// 菜单里点了一项：走主窗同一个执行器，只是把「谁」带上
ipcMain.on("companion-menu-act", (e, payload) => {
  const p = payload || {};
  const who = GIRL_IDS.indexOf(String(p.who || "")) >= 0 ? p.who : "";
  if (!who) return;
  runMenuAction(String(p.act || ""), { who });
});

// 同伴窗自己播了个互动动作（挥手/点头…）：shell 这边只留个痕，方便排查"点了没反应"
ipcMain.on("companion-anim-played", (_e, p) => {
  const d = p || {};
  logLine(`[companion] ${d.id || "?"} anim=${d.anim || "?"}`);
});

// 任务卡被点：交给客户端的活跳去那家客户端；本地工具 / 模型的活跳控制台的「任务频道」，
// 点进去就是这一件活的实时流水（不再只是把人丢到任务列表顶部）
ipcMain.on("card-act", (_e, payload) => {
  const p = payload || {};
  const client = String(p.client || "");
  const route = String(p.route || "");
  const owner = String(p.id || "");
  const task = String(p.task || "");
  logLine(`[taskcard] 点击 owner=${owner} task=${task} route=${route || "-"} client=${client || "-"}`);
  // 只有「在客户端干」这个路线才把人送到那家客户端；ego / 本地 / 模型都去控制台看这一条的流水
  if (client && WORKSPACES[client] && (!route || route === "client")) {
    openWorkspace(client);
    return;
  }
  openConsole();
  setTimeout(() => {
    if (consoleWin && !consoleWin.isDestroyed()) {
      try {
        consoleWin.webContents.executeJavaScript(
          `window.__goTask ? window.__goTask(${JSON.stringify(task)}) : (window.__goPage && window.__goPage('work'))`,
          true
        );
      } catch (_) {}
    }
  }, 900);
});

// 多人多活的时候牌子默认只露一行，点右上角「N 个活」展开成列表；再点收起
ipcMain.on("card-expand", (_e, payload) => {
  const p = payload || {};
  const owner = String(p.owner || "");
  if (!owner) return;
  cardOpen.set(owner, !!p.open);
  logLine(`[taskcard] ${owner} ${p.open ? "展开" : "收起"}列表`);
  renderAgentCard(owner);
});

ipcMain.on("companion-act", (_e, payload) => {
  const p = payload || {};
  const id = GIRL_IDS.indexOf(p.id) >= 0 ? p.id : "xinglan";
  const act = String(p.act || "");
  logLine(`[companion] ${id} act=${act}`);
  if (act === "chat") return openChatWith(id);
  if (act === "client" && WORKSPACES[id]) return openWorkspace(id);
  if (act === "back") return toggleTroupe(id);
  if (act === "allback") {
    settings.troupe = [];
    saveSettings();
    syncCompanions();
    return petToast("都先回屋了，右键或托盘能叫回来");
  }
  if (act === "console") return openConsole();
  // 体型：她自己的那一份，只动她自己（以前点一下所有人都跟着变）
  if (act.indexOf("scale:") === 0) {
    const rest = act.slice(6);
    const parts = rest.split(":");
    if (parts.length === 2) {
      setScaleOf(parts[0], Number(parts[1]));
      return;
    }
    const v = Number(rest);
    if (Number.isFinite(v) && v > 0) {
      setScaleOf(id, v);
      return petToast(troupeShort(id) + " " + Math.round(scaleOf(id) * 100) + "%");
    }
    return;
  }
  // 回答通道：客户端接力 ↔ 本机模型（跟主窗那个开关是同一个）
  if (act === "answer") {
    setRelay(settings.relayToClient === false);
    return petToast(settings.relayToClient ? "回答走客户端" : "回答走本机模型");
  }
  // 谁上场：每个同伴窗都能请别人上场/回屋
  if (act.indexOf("troupe:") === 0) {
    const tid = act.slice(7);
    if (tid === "all") {
      settings.troupe = GIRL_IDS.slice();
      saveSettings();
      syncCompanions();
      return;
    }
    if (tid === "none") {
      settings.troupe = [];
      saveSettings();
      syncCompanions();
      return;
    }
    toggleTroupe(tid);
    return;
  }
  // 气泡停留：同伴窗也能改（全局一份，改完对所有人生效）
  if (act.indexOf("bubblesec:") === 0) {
    settings.bubbleSec = Math.max(0, Math.min(600, Number(act.slice(10)) || 0));
    saveSettings();
    applyBubbleSec();
    return petToast(settings.bubbleSec > 0 ? "气泡停留 " + settings.bubbleSec + " 秒" : "气泡一直显示");
  }
  if (act === "reshuffle") {
    closeCompanion(id);
    setTimeout(() => openCompanions(), 120);
    return petToast(troupeShort(id) + " 换了个地方站");
  }
});

// 切模式的唯一入口：托盘、快捷键、面板里的按钮都走这里，
// 否则只改 settings.mode 不搬窗口，就会出现「说是桌宠了，窗口还是整块面板」。
function switchMode(m) {
  const mode = m === "pet" ? "pet" : "window";
  sendMode(mode);
  if (!win || win.isDestroyed()) return;
  // 换模式会自己重排窗口尺寸，菜单撑高记录就此作废，别再拿它去还原
  win.__menuBounds = null;
  applyClickThrough(false);
  if (mode === "window") {
    fillWorkArea();
    closeCompanions();
  } else {
    restorePetBounds();
    win.setAlwaysOnTop(true, "screen-saver");
    setTimeout(syncCompanions, 300);
  }
  // 窗口尺寸变了，人物旁那些按坐标定位的小件要重算一遍
  setTimeout(() => {
    if (typeof applyAffinityBadge === "function") applyAffinityBadge();
    if (typeof applyBubbleSec === "function") applyBubbleSec();
  }, 420);
}

ipcMain.on("db-set-mode", (_e, mode) => {
  switchMode(mode);
});

ipcMain.on("renderer-ready-for-mode-change", () => {
  sendToRenderer("mode-changed", settings.mode);
  // 兜底：万一渲染进程没收到，1 秒后再发一次（幂等）
  setTimeout(() => sendToRenderer("mode-changed", settings.mode), 1000);
  refreshTray();
});

ipcMain.on("mode-change-rendered", () => {});

// ---------------------------------------------------------------- 客户端接力
// 桌宠不再自己回答：把话递进官方客户端页面，由客户端本体去干活，
// 回复再从页面抓回来贴到字幕气泡上。
let relayTimer = null;
// 每轮 relay 的代次：只有最新那一轮的轮询才许抓回复、才许改 relayTimer
let relayGenNow = 0;

function setRelay(on) {
  settings.relayToClient = !!on;
  saveSettings();
  if (win && !win.isDestroyed()) {
    win.webContents
      .executeJavaScript(`window.__dbRelay = ${on ? "true" : "false"}`, true)
      .catch(() => {});
  }
  refreshTray();
}

// 从客户端页面里挑「她刚说的那句话」。
// 以前是「全页最长文本」，结果抓到的是侧栏（新工作任务/下载电脑版/Ctrl J 这种），
// 字幕就变成一串导航噪音。现在按「回答正文容器」优先，且明确排除导航词。
// ---------------------------------------------------------------- 双线对话路由
// 一句话进来，先看桌宠自己能不能办（动作/记事/开客户端），不能办再决定去哪：
//   客户端路线 → 递给官方客户端，她只负责转述
//   本地路线   → 交回后端模型（本机 ollama 或控制台里配的 API）
const pickOne = (a) => a[Math.floor(Math.random() * a.length)];

const INTENT_ACTIONS = [
  { re: /(挥挥手|挥个手|挥一下手|打个招呼|招招手)/, act: "wave", say: ["来啦，看你一眼～", "喏，手在这儿。", "嗨。"] },
  { re: /(点个头|点点头|点头|点下头)/, act: "nod", say: ["嗯，我点头了。", "行，听你的。"] },
  { re: /(跳一下|蹦一下|跳跳|原地跳)/, act: "jump", say: ["看我跳——", "蹦一下。"] },
  { re: /(转个圈|转圈|转一下身)/, act: "spin", say: ["转给你看。", "一圈，看到裙摆了没。"] },
  { re: /(害羞|不好意思|脸红了)/, act: "shy", say: ["……别这么看我。", "哎，有点不好意思。"] },
  { re: /(轻轻弹|弹一下|晃一下|晃晃)/, act: "bounce", say: ["晃一下。"] },
];

const INTENT_WS = [
  { re: /(打开|唤起|开|叫出来).{0,4}(豆包)/, id: "doubao" },
  { re: /(打开|唤起|开|叫出来).{0,4}(chatgpt|gpt)/i, id: "gpt" },
  { re: /(打开|唤起|开|叫出来).{0,4}(claude)/i, id: "claude" },
  { re: /(打开|唤起|开|叫出来).{0,4}(dsh|deepseek\s*harness)/i, id: "dsh" },
];

// 需要审批的活：动文件、写程序这类，不能她说动就动
// 三条并列都算：①动词+产物词 ②消息里带文件后缀 ③"帮我 <动词>"开头
const NEED_APPROVAL = new RegExp(
  "(写|改|修改|编辑|生成|创建|做|开发|重构|删|修|整理|导出|转换|爬|跑|部署|安装|替换|加|加个|实现)" +
    "[\\s\\S]{0,14}?" +
    "(文件|代码|程序|脚本|页面|网页|项目|ppt|表格|文档|excel|word|pdf|目录|文件夹|仓库|数据库|接口|爬虫|游戏|工具|插件|网站|app|exe|记录|配置)" +
    "|\\.(js|py|json|md|html|css|bat|ps1|txt|docx?|xlsx?|pptx?|csv)\\b" +
    "|^帮我[\\s]*(把|改|写|做|弄|搞|生成|删|修|整理|加)",
  "i"
);

function affPreface() {
  const lv = memory.affinity(affinityWho()).level;
  if (lv >= 5) return "听我说，";
  if (lv >= 4) return "重点是这个：";
  if (lv >= 3) return "嗯，我看了一眼——";
  return "";
}

// 转述：短话原样，长话只念前一两句重点，别把一段 markdown 全念给耳朵。
// 转述 = 摘要，不是复读：auto 模式下超过 70 字就开始收，收在 80 字以内。
function rephrase(text) {
  let s = String(text || "").replace(/\r/g, "");
  s = s.replace(/```[\s\S]*?```/g, "（代码我放工作台里了）");
  s = s.replace(/[#*`>|]/g, "").replace(/\[(.*?)\]\(.*?\)/g, "$1").replace(/\s+/g, " ").trim();
  if (settings.transMode === "full") return s;
  if (s.length <= tune("reSoft")) return s;
  const parts = s.split(/(?<=[。！？!?；;])/);
  let out = "";
  for (const p of parts) {
    if ((out + p).length > tune("reHard")) break;
    out += p;
  }
  if (!out.trim()) out = s.slice(0, tune("reSoft"));
  return affPreface() + out.trim() + "（细节在工作台里，我念个重点）";
}

async function petIntent(text, opt) {
  const t = String(text || "").trim();
  const dry = !!(opt && opt.dry); // 自检时只看识别结果，不真动窗口/记忆
  if (!t) return { handled: false };

  // 记事：记住 xxx / 我叫 xxx
  let m = t.match(/^(?:记住|记一下|记着|帮我记着)[:：,，\s]*(.+)$/);
  if (m && m[1]) {
    if (!dry) {
      memory.addFact(m[1], "偏好");
      logLine(`[mem] 从对话记下：${m[1]}`);
    }
    return { handled: true, reply: pickOne(["记下了：" + m[1], "这个我记着了，以后不重复问。"]) };
  }
  m = t.match(/^我叫(.{1,12})$/);
  if (m) {
    if (!dry) memory.addFact("用户叫" + m[1], "称呼", affinityWho());
    return { handled: true, reply: "好，那我叫你" + m[1] + "。" };
  }
  // 问你记得什么
  if (/(你还记得|你记得什么|记忆里有什么)/.test(t)) {
    const fs2 = memory.listFacts(affinityWho()).slice(0, 5).map((f) => f.text);
    return {
      handled: true,
      reply: fs2.length ? "我记得这些：" + fs2.join("；") + "。" : "我这儿还是空的，你多跟我说点。",
    };
  }
  // 亲密度
  if (/(亲密度|多熟|关系怎么样)/.test(t)) {
    const a = memory.affinity(affinityWho());
    return {
      handled: true,
      reply: "现在是「" + a.levelName + "」" + a.points + " 点" + (a.next ? "，再 " + (a.next.at - a.points) + " 点到" + a.next.name : "") + "。",
    };
  }
  // 动作
  for (const a of INTENT_ACTIONS) {
    if (a.re.test(t)) {
      if (!dry) girlAnim(a.act);
      return { handled: true, reply: pickOne(a.say) };
    }
  }
  // 开客户端
  for (const w of INTENT_WS) {
    if (w.re.test(t)) {
      if (!dry) openWorkspace(w.id);
      return { handled: true, reply: (WORKSPACES[w.id] || {}).label + " 开了，你直接在那儿说。" };
    }
  }
  if (/(开个?新对话|新开一段|重开对话)/.test(t)) {
    if (!dry) newConversation();
    return { handled: true, reply: "新对话开好了。" };
  }
  if (/(别说了|停一下|闭嘴|安静)/.test(t)) {
    if (!dry) sendInterrupt();
    return { handled: true, reply: "好，我停。" };
  }
  // 动文件 → 要审批，交给上层
  if (NEED_APPROVAL.test(t)) return { handled: false, escalate: true };

  return { handled: false };
}

async function askApproval(text) {
  if (!win || win.isDestroyed()) return false;
  try {
    const r = await dialog.showMessageBox(win, {
      type: "question",
      buttons: ["让她去办", "先不动"],
      defaultId: 0,
      cancelId: 1,
      title: "需要你点头",
      message: "这件事会动到文件或代码",
      detail: "「" + String(text).slice(0, 120) + "」\n\n确认后我把它交给客户端执行，我不自己乱改。",
    });
    return r.response === 0;
  } catch (_) {
    return false;
  }
}

// 「在等她答」的标记：页面据此把底座的「准备中」显示成「思考中」，
// 无论是走本机模型还是走网页客户端接力，等答案这段时间都能一眼看出在跑。
function setWaitHint(on) {
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript(`(function(){window.__dbWait=${on ? "Date.now()" : "0"};})()`, true)
    .catch(() => {});
}

// 回退给后端模型：借前端那条已经连上的 ws 原样再发一次
function forwardToBackend(text) {
  if (!win || win.isDestroyed()) return;
  win.webContents
    .executeJavaScript(
      `(function(){
        var w = window.__dbLastWs;
        if (!w || w.readyState !== 1) return 'no-ws';
        w.send(JSON.stringify({ type: 'text-input', text: ${JSON.stringify(String(text))} }));
        return 'sent';
      })()`,
      true
    )
    .then((r) => {
      logLine(`[route] 后端模型 ← ${String(text).slice(0, 20)} (${r})`);
      // 发出去了就记一笔「在等回答」，免得本机小模型算几十秒时，
      // 人只看到一句不动的「准备中」。
      if (r === "sent") setWaitHint(true);
    })
    .catch(() => {});
}

// 一句话里的「喊名字」处理：上下场指令就地执行并吞掉，点名只是改发言人。
// 返回 true = 这句话已经办完了，不要再送去模型。
function handleAddressee(t) {
  const ad = detectAddressee(t);
  if (!ad) {
    // 没点名 = 对着全场说，回到默认发言人（主窗那位），其余在场的一起听
    setSpeaker("");
    return false;
  }
  const call = GIRL_CALL[ad.id] || troupeShort(ad.id);
  if (ad.act === "summon") {
    if (getTroupe().indexOf(ad.id) < 0) toggleTroupe(ad.id);
    setSpeaker(ad.id);
    // 喊的是主窗这位、而人正待在完整面板里 → 语音直接把她召回到桌面
    if (settings.mode !== "pet" && ad.id === settings.girlVer) {
      switchMode("pet");
      if (win && !win.isDestroyed()) {
        win.show();
        win.setAlwaysOnTop(true, "screen-saver");
      }
      logLine("[name] 面板模式 → 切回桌宠");
    }
    const line = call + " 来了。";
    memory.addTurn("ai", line, affinityWho());
    try { sayToPet(line); } catch (_) {}
    logLine(`[name] 语音唤出 ${ad.id}`);
    return true;
  }
  if (ad.act === "dismiss") {
    if (getTroupe().indexOf(ad.id) >= 0) toggleTroupe(ad.id);
    setSpeaker("");
    const line = call + " 先回屋了。";
    memory.addTurn("ai", line, affinityWho());
    try { sayToPet(line); } catch (_) {}
    logLine(`[name] 语音回屋 ${ad.id}`);
    return true;
  }
  // 纯点名：她还没上场就请上来 —— 点谁的名，就得谁站得出来答话
  if (getTroupe().indexOf(ad.id) < 0) toggleTroupe(ad.id);
  setSpeaker(ad.id);
  return false;
}

async function routeUserText(text, opt) {
  const t = String(text || "").trim();
  if (!t) return;
  if (speakingActive || relayTimer) interruptAll("新问题插进来");

  // 零、先看这句话喊了谁的名字。
  //    喊了 → 这一轮她接话；喊「出来一下」直接请上场，不用手点菜单。
  //    返回 true 表示这句已经被上下场消费掉了（是句指令，不该再进模型）。
  const consumed = handleAddressee(t);
  // 记账放在点名之后：这句话算谁的，得先知道喊的是谁（"豆包豆包"就该记在豆包名下）。
  const whoNow = currentSpeakerId() || affinityWho();
  memory.addTurn("me", t, whoNow);
  memory.bump(whoNow, "对话");
  pushConsoleState();
  // 喊了谁，就把活推给谁的客户端：跟豆包说话别拿去烦 ChatGPT
  const sp = currentSpeakerId();
  if (sp && WORKSPACES[sp] && settings.workspaceId !== sp) {
    settings.workspaceId = sp;
    saveSettings();
    logLine(`[relay] 目标客户端切到 ${sp}`);
  }
  if (consumed) return;

  // 零点二五、菜单里点过「翻译…」：接下来这句按临时翻译处理。
  //    不挂任务卡、不写产物、译文留在气泡上不消失——就是随手翻一句不知道的东西。
  if (trPending && Date.now() - trPending < 120000) {
    trPending = 0;
    const looksZh = /[\u4e00-\u9fa5]/.test(t);
    const to = looksZh ? "en" : "zh-CN";
    sayToPet("翻一下…", -1);
    const r = await work.translate(t, to);
    const out = r && r.out ? r.out : "翻不出来：" + ((r && r.error) || "翻译服务没回话");
    memory.addTurn("ai", out, affinityWho());
    sayToPet(out, -1);
    logLine(`[tr] 菜单翻 ${to}（${(r && r.via) || "?"}）：${shortText(t, 20)} → ${shortText(out, 30)}`);
    return;
  }

  // 零点五、这句话是不是一件活？
  //    是 → 接下、按能力表派人、真干（本地工具）或出任务包，不再往模型/客户端当聊天发。
  //    放在客户端接力之前判：不然「帮我把 E 盘那个表改名」会被当成一句闲聊发过去。
  if (await handleTaskIntent(t)) return;

  // 语音这条路（文字输入不摆气泡：打字的人自己能看见输入框）：
  // 先把「我这句话」摆出来，等回答来了再换掉，一问一答凑成一轮。
  // 位置要在 handleAddressee 之后：喊了豆包，我这句话就得先落在豆包脚下。
  if (opt && opt.fromVoice) showSay("me", t, tune("sayMeMs"));

  // 一、客户端路线
  if (settings.relayToClient !== false) {
    logLine(`[route] 客户端 ← ${t.slice(0, 24)}`);
    // 客户端要开页面、打字、等它吐完，几十秒是常事。
    // 这段时间把气泡从「准备中」改成「思考中」，让等的人知道还在跑。
    setWaitHint(true);
    await pushToWorkspace(t);
    return;
  }

  // 二、桌宠自己办
  const it = await petIntent(t);
  if (it.handled) {
    memory.addTurn("ai", it.reply, affinityWho());
    sayToPet(it.reply);
    logLine(`[intent] 本地办：${it.reply.slice(0, 30)}`);
    return;
  }
  if (it.escalate) {
    const ok = await askApproval(t);
    if (ok) {
      sayToPet("行，那我把它交给客户端，你盯着点。");
      await pushToWorkspace(t);
    } else {
      const no = "那我不动，你说了算。";
      memory.addTurn("ai", no, affinityWho());
      sayToPet(no);
    }
    return;
  }

  // 二点五、聊天里问的是「事实」就先查本地，而不是让模型去猜
  //    「列一下 E 盘根目录有哪些文件夹」「README 在哪」这类：本地工具一秒出结果，
  //    走模型要等半分钟还可能编。只放只读的招，写和删绝不在这里偷偷干（work.askLocal 里把关）。
  try {
    const loc = await work.askLocal(t);
    if (loc && loc.ok) {
      memory.addTurn("ai", loc.reply, affinityWho());
      sayToPet(loc.reply);
      logLine(`[chat-tool] 本地工具直接答（${loc.tool}）：${shortText(loc.reply, 40)}`);
      return;
    }
    if (loc && !loc.ok) logLine(`[chat-tool] ${loc.tool} 没跑成：${shortText(loc.error, 60)}`);
  } catch (e) {
    logLine(`[chat-tool] 抛错 ${e && e.message}`);
  }

  // 三、回退后端模型
  logLine(`[route] 本机模型 ← ${t.slice(0, 24)}`);
  forwardToBackend(t);
}
// 抓回来的文案里常粘着客户端自己的「推荐追问」——一串问句，
// 比如「今天是星期四。 免费 今天的日期是多少？ 明天是星期几？ 这个月有几个星期四？」。
// 判断依据：内容里问句有两个以上、且第一句已经是完整句子 → 就切在第一句。
function cleanRelayAnswer(t) {
  let s = String(t == null ? "" : t).replace(/\s+/g, " ").trim();
  if (!s) return "";
  const qs = (s.match(/[？?]/g) || []).length;
  const firstEnd = s.search(/[。！!？?]/);
  const noise = /(免费|复制|重新生成|换个说法|你可能还想|相关问题|继续追问)/;
  if (qs >= 2 && firstEnd > 3) {
    const head = s.slice(0, firstEnd + 1);
    if (noise.test(s) || head.length < 120) s = head;
  }
  return s.trim();
}

// 从客户端页面里挑「她刚说的那句话」
function replyPickerJs() {
  return `(function(){
    var BAD = ['新工作任务','下载电脑版','关于豆包','Ctrl J','Ctrl Shift K','AI 创作','我的智能体','探索智能体',
      '为你推荐','有什么我能帮你的','新对话','更多技能','醒来的一分钟','醒来的第一分钟','一边充电','现在多少钱一克',
      '对话 工作','更多技能','项目 PPT'];
    function clean(el){
      var t = (el.innerText || '').trim();
      if (t.length < 6) return '';
      for (var i = 0; i < BAD.length; i++) if (t.indexOf(BAD[i]) >= 0) return '';
      var r = el.getBoundingClientRect();
      if (!(r.width > 120 && r.height > 8)) return '';
      return t;
    }
    // 只认「真正的回答正文容器」。以前最后还有一层 [class*="message"] 的兜底，
    // 结果把欢迎页的推荐卡（class 里也带 message）当成回答抓走了，直接删掉兜底：
    // 宁可返回空，让字幕老实说没抓到，也不要胡诌一句给用户。
    var pools = [
      '.flow-markdown-body',
      '[class*="markdown"]',
      '[data-testid*="message-content"]',
      '[class*="message-content"]',
      '[class*="msg-content"]'
    ];
    var got = [];
    for (var p = 0; p < pools.length; p++) {
      var list = document.querySelectorAll(pools[p]);
      for (var i = 0; i < list.length; i++) {
        var t = clean(list[i]);
        if (t) got.push(t);
      }
      if (got.length) break;
    }
    if (!got.length) return '';
    return got[got.length - 1].replace(/\\s+/g, ' ').slice(-400);
  })()`;
}

// 还在生成中？页面上有「停止生成」类按钮就别急着把半句话当答案
function replyBusyJs() {
  return `(function(){
    var bs = document.querySelectorAll('button,[role="button"]');
    for (var i = 0; i < bs.length; i++) {
      var s = ((bs[i].innerText || '') + ' ' + (bs[i].getAttribute('aria-label') || '') + ' ' + (bs[i].title || ''));
      if (/停止生成|停止回答|Stop generating|停止输出/i.test(s)) return true;
    }
    return false;
  })()`;
}

async function pushToWorkspace(text) {
  const clean = String(text == null ? "" : text).trim();
  if (!clean) return;
  // 文字发进来的也是同一件事：先让上一句让位（routeUserText 已经打过的话，
  // interruptAll 里 400ms 去重会接住，不会打两遍）
  if (speakingActive || relayTimer) interruptAll("新问题插进来");
  const id = settings.workspaceId || "doubao";
  // 必须是「桌宠自己那个内嵌网页窗」：本机 App 是另一个进程，
  // 既填不进字也读不到回复。早先这里不带 forceWeb，装过 Codex 的人
  // 一定走 launchFound，workWin 永远不存在 → 日志「工作台不可用」，对话就哑了。
  const host = WORKSPACES[id] ? WORKSPACES[id].url.replace(/^https?:\/\//, "").split("/")[0] : "";
  const curUrl = workWin && !workWin.isDestroyed() ? workWin.webContents.getURL() : "";
  if (!curUrl || (host && curUrl.indexOf(host) < 0)) {
    logLine(`[relay] 打开工作台 ${id}（当前 ${curUrl ? curUrl.slice(0, 48) : "无"}）`);
    await openWorkspace(id, { forceWeb: true });
  }
  await new Promise((r) => setTimeout(r, 2600));
  if (!workWin || workWin.isDestroyed()) {
    logLine("[relay] 工作台不可用");
    return;
  }
  const w = workWin;
  // —— 别在首页上发消息 ——
  // 网页停在首页（没有会话 id）时直接发，就是一条新会话：上一句说过的、你让她记的，
  // 全都断在上一页，用起来就是「每次都新开」。记忆里有会话就先回去，再发。
  if (settings.sessionReuse !== false) {
    const kept = (settings.workspaceUrl || {})[id] || "";
    let cur = "";
    try {
      cur = w.webContents.getURL();
    } catch (_) {}
    if (kept && sessionUrlOf(id, kept) && !sessionUrlOf(id, cur)) {
      logLine(`[ws] 还停在首页，先回上次的会话再发`);
      try {
        w.loadURL(kept);
      } catch (_) {}
      await new Promise((r) => setTimeout(r, 6500));
    }
  }
  // 发之前在哪个页面发的，事后拿这条日志对：变了就是又开了一条
  let urlBefore = "";
  try {
    urlBefore = w.webContents.getURL();
  } catch (_) {}
  logLine(`[relay] 发送位置 ${String(urlBefore).slice(0, 90)}`);
  // 页面刚 did-finish-load 时 React 还没把输入框渲染出来，先等它出现再填
  const boxReadyJs = `(function(){
    var b = document.querySelector('textarea, [contenteditable="true"]');
    if (!b) return 'no';
    var r = b.getBoundingClientRect();
    return r.width > 40 && r.height > 10 ? 'ok' : 'hidden';
  })()`;
  let ready = "no";
  for (let i = 0; i < 26; i++) {
    try {
      ready = await w.webContents.executeJavaScript(boxReadyJs, true);
    } catch (_) {}
    if (ready === "ok") break;
    await new Promise((r) => setTimeout(r, 800));
  }
  logLine(`[relay] box=${ready}`);
  const fillJs =
    `(function(){
      var box = document.querySelector('textarea, [contenteditable="true"]');
      if (!box) return 'no-box';
      var txt = ${JSON.stringify(clean)};
      try { box.focus(); box.click(); } catch (_) {}
      if (box.tagName === 'TEXTAREA' || box.tagName === 'INPUT') {
        var proto = box.tagName === 'TEXTAREA' ? window.HTMLTextAreaElement.prototype : window.HTMLInputElement.prototype;
        var desc = Object.getOwnPropertyDescriptor(proto, 'value');
        if (desc && desc.set) desc.set.call(box, txt);
        else box.value = txt;
        box.dispatchEvent(new Event('input', { bubbles: true }));
        return 'filled-input';
      }
      // contenteditable：React 不认 textContent 赋值，必须走原生 insertText
      try {
        var sel = window.getSelection();
        var range = document.createRange();
        range.selectNodeContents(box);
        sel.removeAllRanges();
        sel.addRange(range);
        document.execCommand('delete', false, null);
        box.focus();
        document.execCommand('insertText', false, txt);
      } catch (_) {}
      if (((box.innerText || '') + (box.textContent || '')).indexOf(txt.slice(0, 4)) < 0) {
        box.textContent = txt;
        box.dispatchEvent(new InputEvent('input', { bubbles: true, data: txt, inputType: 'insertText' }));
      }
      return 'filled-editable';
    })()`;
  let r = "fail";
  try {
    r = await w.webContents.executeJavaScript(fillJs, true);
  } catch (e) {
    logLine(`[relay] 填入异常 ${e}`);
  }
  logLine(`[relay] fill=${r} text=${clean.slice(0, 20)}`);
  if (r.indexOf("filled") < 0) {
    if (win && !win.isDestroyed()) {
      win.webContents
        .executeJavaScript(
          `window.__dbSay && window.__dbSay('ai','客户端窗口里没找到输入框，先点开工作台看看是不是要登录')`,
          true
        )
        .catch(() => {});
    }
    return;
  }
  await new Promise((res) => setTimeout(res, 420));
  // ①最可靠的是真实键盘事件：Electron 的 sendInputEvent 会走完整输入管线，
  //   网页里的 React 完全没法分辨真假。前提是窗口真的在前台。
  // ②其次点「发送」按钮。③最后才是合成 KeyboardEvent（基本没用，留着兜底）。
  if (!w.isVisible()) w.show();
  w.focus();
  let sent = "none";
  try {
    w.webContents.sendInputEvent({ type: "keyDown", keyCode: "Return" });
    w.webContents.sendInputEvent({ type: "char", keyCode: "\r" });
    w.webContents.sendInputEvent({ type: "keyUp", keyCode: "Return" });
    sent = "key-return";
  } catch (e) {
    logLine(`[relay] 发送键异常 ${e && e.message}`);
  }
  await new Promise((res) => setTimeout(res, 1400));
  // 回车没把字发出去（输入框里还有内容）才去点按钮
  let stillThere = "";
  try {
    stillThere = await w.webContents.executeJavaScript(
      `(function(){
        var b = document.querySelector('textarea, [contenteditable="true"]');
        if (!b) return '';
        return ((b.value || '') + (b.innerText || '')).trim().slice(0, 20);
      })()`,
      true
    );
  } catch (_) {}
  if (stillThere) {
    try {
      const clicked = await w.webContents.executeJavaScript(
        `(function(){
          var box = document.querySelector('textarea, [contenteditable="true"]');
          if (!box) return 'no-box';
          var br = box.getBoundingClientRect();
          var all = document.querySelectorAll('button,[role="button"]');
          var near = null;
          for (var i = 0; i < all.length; i++) {
            var b = all[i];
            var r = b.getBoundingClientRect();
            if (!(r.width > 8 && r.height > 8)) continue;
            var lab = ((b.getAttribute('aria-label') || '') + ' ' + (b.title || '') + ' ' + (b.innerText || '')).toLowerCase();
            if (/发送|send/.test(lab)) { b.click(); return 'click-label'; }
            var sameRow = Math.abs((r.top + r.height / 2) - (br.top + br.height / 2)) < 110;
            if (sameRow && r.left > br.left + 40) near = b;
          }
          if (near) { near.click(); return 'click-near'; }
          return 'none';
        })()`,
        true
      );
      logLine(`[relay] 输入框仍有字=${stillThere} 改点按钮=${clicked}`);
      if (clicked !== "none" && clicked !== "no-box") sent = clicked;
    } catch (e) {
      logLine(`[relay] 点发送异常 ${e && e.message}`);
    }
  }
  logLine(`[relay] send=${sent}`);
  if (sent === "none") {
    try {
      await w.webContents.executeJavaScript(
        `(function(){
          var box = document.querySelector('textarea, [contenteditable="true"]');
          if (!box) return 'no-box';
          var o = { key: 'Enter', code: 'Enter', keyCode: 13, which: 13, bubbles: true, cancelable: true };
          box.dispatchEvent(new KeyboardEvent('keydown', o));
          box.dispatchEvent(new KeyboardEvent('keypress', o));
          box.dispatchEvent(new KeyboardEvent('keyup', o));
          return 'sent';
        })()`,
        true
      );
    } catch (e) {
      logLine(`[relay] 回车异常 ${e}`);
    }
  }

  // 轮询页面，取到一段连续两次不变的长文本就当成客户端回复。
  // 附加一代令牌：两次 push 并发时（比如自检 + 手动各来一句）各自的 interval 会互相覆盖，
  // 变成两三个轮询同时抓同一页，日志里 tick 重复、回复也可能串台。
  // 注意每个 interval 只许清自己（self）——用全局 relayTimer 去清，清掉的是别人的，
  // 自己反而会一直跑下去。
  if (relayTimer) {
    clearInterval(relayTimer);
    relayTimer = null;
  }
  relayGenNow += 1;
  const gen = relayGenNow;
  logLine(`[relay] 轮询开始 gen=${gen}`);
  let prev = "";
  let stable = 0;
  let ticks = 0;
  let self = null;
  const stop = () => {
    clearInterval(self);
    if (relayTimer === self) relayTimer = null;
  };
  self = setInterval(async () => {
    if (gen !== relayGenNow) {
      stop();
      return;
    }
    ticks += 1;
    if (!workWin || workWin.isDestroyed() || ticks > tune("relayMax")) {
      stop();
      if (ticks > tune("relayMax") && !prev) {
        logLine("[relay] 超时没抓到回复");
        // 别让用户干等：明确说一句没等到，并指出最可能的原因
        if (win && !win.isDestroyed()) {
          win.webContents
            .executeJavaScript(
              `window.__dbSay && window.__dbSay('ai','客户端窗口没有返回内容，可能还没登录，先在工作台里登录一次')`,
              true
            )
            .catch(() => {});
        }
      }
      return;
    }
    let t = "";
    let busy = false;
    try {
      t = await workWin.webContents.executeJavaScript(replyPickerJs(), true);
    } catch (_) {}
    try {
      busy = await workWin.webContents.executeJavaScript(replyBusyJs(), true);
    } catch (_) {}
    if (!t || t === prev) stable += 1;
    else {
      prev = t;
      stable = 0;
    }
    // 前几拍打个诊断：页面到底有没有内容、抓取器有没有抓到
    if (ticks <= 5) {
      try {
        const bl = await workWin.webContents.executeJavaScript(
          `(document.body.innerText||'').replace(/\\s+/g,' ').length`,
          true
        );
        logLine(`[relay] tick${ticks} gen=${gen} pick=${t.length} body=${bl} busy=${busy}`);
      } catch (_) {}
    }
    // 还在吐字就不算完成；连续两次不变 + 不在生成 + 有点内容，才认
    if (gen !== relayGenNow) {
      stop();
      return;
    }
    if (prev && stable >= 2 && !busy && prev.length > 10) {
      stop();
      logLine(`[relay] 回复=${prev.slice(0, 90)}`);
      // 客户端把活干完了，桌宠负责「转述」：短话原样、长话只念重点
      const spoken = rephrase(cleanRelayAnswer(prev));
      logLine(`[relay] 转述=${spoken.slice(0, 90)}`);
      setWaitHint(false);
      // 这一轮到底在原来那条会话里答的，还是又开了一条新的？
      try {
        const after = workWin && !workWin.isDestroyed() ? workWin.webContents.getURL() : "";
        if (after && after !== urlBefore) {
          logLine(`[relay] 会话变了 ${String(urlBefore).slice(-44)} -> ${String(after).slice(-44)}`);
        }
      } catch (_) {}
      // 这时候页面一定停在会话页，正是记「上次聊到哪里」的最佳时机
      rememberWorkUrl();
      memory.addTurn("ai", spoken, affinityWho());
      memory.bump(affinityWho(), "回答");
      // 字落在「这轮说话那位」的脚下（喊豆包就落豆包），再让桌宠自己念；念完才开始计「气泡停留」
      showSay("ai", spoken, -1);
      speakText(spoken);
      // 自证：1.5 秒后回读那个窗里的气泡文字，确认真的落在被问那位身上
      setTimeout(() => {
        const tgt = sayTargetWin();
        if (!tgt) return;
        const sel = tgt.companion ? "say" : "db-say";
        tgt.w.webContents
          .executeJavaScript(
            `(function(){var e=document.getElementById(${JSON.stringify(sel)});return e?((e.textContent||'').slice(0,40)+(e.classList&&e.classList.contains('show')?' [显示]':' [未显示]')):'no-el';})()`,
            true
          )
          .then((r) => logLine(`[say] 落位=${tgt.id} ${r}`))
          .catch(() => {});
      }, 1500);
      pushConsoleState();
    }
  }, tune("relayTick"));
  relayTimer = self;
}

ipcMain.on("db-to-workspace", (_e, text) => {
  pushToWorkspace(text).catch((e) => logLine(`[relay] 失败 ${e}`));
});

ipcMain.on("db-route", (_e, text, fromVoice) => {
  routeUserText(text, { fromVoice: !!fromVoice }).catch((e) => logLine(`[route] 失败 ${e && e.message}`));
});

// 语音这条路：后端自己转写、自己跑模型，前端不会发 text-input，主进程原本完全不知道我说了什么。
// 现在页面（preload 与 dom-ready 两层钩子）把 ASR 文本报过来，这里只管「摆出来 + 记一笔」，
// 绝不再往模型发一遍（会重复回答）。
// 两层钩子可能同时报同一条，这里按「1.6 秒内同文本只算一次」去重。
let lastHeardText = "";
let lastHeardAt = 0;
ipcMain.on("db-heard", (_e, text) => {
  const t = String(text || "").trim();
  if (!t) return;
  if (t === lastHeardText && Date.now() - lastHeardAt < 1600) return;
  lastHeardText = t;
  lastHeardAt = Date.now();
  logLine(`[heard] 我说的：${t.slice(0, 80)}`);
  // 我已经开口说下一句了，上一条不管说完没说完都算收尾 —— 否则状态条会一直挂在「说话中」
  try {
    if (win && !win.isDestroyed()) {
      win.webContents.executeJavaScript("try{window.__dbSpeakEnd&&window.__dbSpeakEnd()}catch(e){}true", true).catch(() => {});
    }
  } catch (_) {}
  try {
    showSay("me", t, tune("sayMeMs"));
  } catch (_) {}
  try {
    memory.addTurn("me", t, affinityWho());
    memory.bump(affinityWho(), "对话");
    pushConsoleState();
  } catch (_) {}
  // 模型兜底：这句话摆出去之后 150 秒还没等到任何回答，就把气泡换成提示，
  // 否则界面会一直挂在「思考中」，让人以为她还在想（实际上是本地模型根本没回）。
  // 后端现在自带超时/重试/熔断，正常会在 45～120 秒内自己说一句话出来，这里是最后一道保险。
  waitForReply(tune("waitHard"));
});

// 等回答：分两段给反馈，别让人对着一个「思考中」干等
//   45 秒还没出字 → 先说明「还在算，本地模型慢」，状态不动
//   150 秒还没出字 → 判定没回，清等待点（后端自己的超时/熔断会更早出话，这里只是最后保险）
var replyWaitTimer = null;
var replySlowTimer = null;
var replyWaitAt = 0;
function waitForReply(sec) {
  if (replyWaitTimer) clearTimeout(replyWaitTimer);
  if (replySlowTimer) clearTimeout(replySlowTimer);
  replyWaitAt = Date.now();
  const answered = () => (Number(global.__lastAiAt) || 0) > replyWaitAt;
  try { if (win && !win.isDestroyed()) win.webContents.executeJavaScript("window.__dbWait=" + replyWaitAt, true).catch(() => {}); } catch (_) {}
  const softSec = Math.max(3, tune("waitSoft"));
  const hardSec = Math.max(softSec + 3, Number(sec) || tune("waitHard"));

  replySlowTimer = setTimeout(() => {
    replySlowTimer = null;
    if (answered()) return;
    logLine(`[heard] ${softSec}s 还没出字，先给个「还在算」的提示`);
    try { showSay("notice", "（还在算…本地模型慢，稍等一下）", 6000); } catch (_) {}
  }, softSec * 1000);

  replyWaitTimer = setTimeout(() => {
    replyWaitTimer = null;
    if (answered()) return;
    logLine(`[heard] ${hardSec}s 没等到回答，判定模型没回`);
    try { showSay("notice", "（模型那边没回话，检查一下本地模型或客户端）", 8000); } catch (_) {}
    try {
      if (win && !win.isDestroyed()) {
        win.webContents.executeJavaScript("try{window.__dbWait=0}catch(e){}true", true).catch(() => {});
      }
    } catch (_) {}
  }, hardSec * 1000);
}

// 完整面板左栏要的数据：一次给全，前端不做二次请求
function sidePayload() {
  const a = memory.affinity(affinityWho());
  // 「产物」只认真成品：给她一个专门放产出的目录，没有就空着。
  // 千万别扫 logs/ 或 pet-shell/——那里面全是调试截图和脚本，摆出来只会显得脏。
  const files = [];
  const prodDir = path.join(DATA_DIR, "products");
  try {
    fs.mkdirSync(prodDir, { recursive: true });
  } catch (_) {}
  const scanDirs = [prodDir];
  const keep = /\.(png|jpe?g|webp|gif|svg|md|html?|pdf|docx?|xlsx?|pptx?|zip|mp4|mp3|wav)$/i;
  for (const dir of scanDirs) {
    let names = [];
    try {
      names = fs.readdirSync(dir);
    } catch (_) {
      continue;
    }
    for (const n of names) {
      if (n.charAt(0) === "_") continue;
      if (!keep.test(n)) continue;
      const full = path.join(dir, n);
      try {
        const st = fs.statSync(full);
        if (!st.isFile()) continue;
        if (st.size < 800) continue;
        files.push({ name: n, path: full, at: st.mtimeMs });
      } catch (_) {}
    }
  }
  files.sort((x, y) => y.at - x.at);
  return {
    persona: (GIRL_LABELS[settings.girlVer] || "通用").split("·")[0].trim(),
    affinity: {
      level: a.level,
      levelName: a.levelName,
      points: a.points,
      progress: a.progress,
      next: a.next,
    },
    files: files.slice(0, 6),
    turns: memory.recentTurns(12),
    facts: memory.listFacts().slice(0, 8),
  };
}

ipcMain.on("db-side:req", () => {
  if (!win || win.isDestroyed()) return;
  try {
    win.webContents.send("db-side:data", sidePayload());
  } catch (_) {}
});

// ---------------------------------------------------------------- 控制台 IPC
// ---------------------------------------------------------------- 控制台口令门
// 控制台里装着记忆、偏好和模型/API 配置，电脑被别人摸到时不能白看。
// 口令只存 sha256(salt:pin)，明文绝不落盘；解锁 15 分钟内免输，关窗即失效。
const CTL_UNLOCK_MS = 15 * 60 * 1000;
let ctlUnlockedUntil = 0;
let ctlFails = 0;
let ctlLockUntil = 0;

function pinHash(pin, salt) {
  return crypto.createHash("sha256").update(String(salt) + ":" + String(pin)).digest("hex");
}

// 恢复码：6 组 4 位，去掉 0/O/1/I 这类看着一样的字符，方便抄
function makeRecoveryCode() {
  const abc = "ABCDEFGHJKMNPQRSTUVWXYZ23456789";
  const g = () => {
    let s = "";
    for (let i = 0; i < 4; i++) s += abc[crypto.randomInt(abc.length)];
    return s;
  };
  return [g(), g(), g(), g(), g(), g()].join("-");
}
function normRecovery(code) {
  return String(code || "").replace(/[^A-Za-z0-9]/g, "").toUpperCase();
}
function writeRecoveryFile(code) {
  try {
    const p = path.join(__dirname, "userdata", "console-recovery.txt");
    const txt = [
      "AI 桌宠控制台 · 恢复码",
      "生成时间：" + new Date().toLocaleString(),
      "",
      "恢复码：" + code,
      "",
      "忘了控制台口令时：打开控制台 → 点「忘了口令」→ 输入这串恢复码，就能清空口令重设。",
      "这串码相当于备用钥匙，只存在本机这个文件里，别随手发给别人。",
    ].join("\r\n");
    fs.writeFileSync(p, txt, "utf8");
  } catch (e) {
    logLine("[ctl] 恢复码写入失败 " + e.message);
  }
}
function ctlAuthed() {
  return Date.now() < ctlUnlockedUntil;
}
function ctlGuard() {
  if (!ctlAuthed()) {
    const err = new Error("控制台已锁定，先输口令");
    err.code = "CTL_LOCKED";
    throw err;
  }
}
// 除 ctl:auth* 之外的控制台通道，一律先过口令门
function ctlH(channel, fn) {
  ipcMain.handle(channel, (...args) => {
    ctlGuard();
    return fn(...args);
  });
}

ipcMain.handle("ctl:auth:state", () => {
  if (!settings.consolePin) return { need: "set" };
  if (ctlAuthed()) return { need: "ok", until: ctlUnlockedUntil };
  return {
    need: "enter",
    locked: Date.now() < ctlLockUntil,
    lockLeft: Math.max(0, Math.ceil((ctlLockUntil - Date.now()) / 1000)),
  };
});

ipcMain.handle("ctl:auth", (_e, pin) => {
  const p = String(pin == null ? "" : pin).trim();
  if (Date.now() < ctlLockUntil) {
    return { ok: false, need: "enter", msg: `输错太多次，等 ${Math.ceil((ctlLockUntil - Date.now()) / 1000)} 秒` };
  }
  if (!settings.consolePin) {
    if (p.length < 4) return { ok: false, need: "set", msg: "口令至少 4 位" };
    const salt = crypto.randomBytes(8).toString("hex");
    settings.consolePin = { salt, hash: pinHash(p, salt) };
    // 同时发一把备用钥匙：明文只写进 userdata\console-recovery.txt，settings 里只留哈希
    const code = makeRecoveryCode();
    const rsalt = crypto.randomBytes(8).toString("hex");
    settings.consoleRecovery = { salt: rsalt, hash: pinHash(normRecovery(code), rsalt) };
    writeRecoveryFile(code);
    saveSettings();
    ctlUnlockedUntil = Date.now() + CTL_UNLOCK_MS;
    ctlFails = 0;
    logLine("[ctl] 口令已设置，恢复码已写入 userdata\\console-recovery.txt");
    return { ok: true, need: "ok", recovery: code };
  }
  if (pinHash(p, settings.consolePin.salt) !== settings.consolePin.hash) {
    ctlFails += 1;
    if (ctlFails >= 5) {
      ctlLockUntil = Date.now() + 60000;
      ctlFails = 0;
      return { ok: false, need: "enter", msg: "连错 5 次，锁 60 秒" };
    }
    return { ok: false, need: "enter", msg: `口令不对（还能试 ${5 - ctlFails} 次）` };
  }
  ctlFails = 0;
  ctlUnlockedUntil = Date.now() + CTL_UNLOCK_MS;
  return { ok: true, need: "ok" };
});

ipcMain.handle("ctl:auth:off", (_e, pin) => {
  // 拆门也得有原口令，免得别人顺手把保护关掉
  if (!settings.consolePin) return { ok: true };
  if (pinHash(String(pin || ""), settings.consolePin.salt) !== settings.consolePin.hash) {
    return { ok: false, msg: "口令不对" };
  }
  delete settings.consolePin;
  saveSettings();
  ctlUnlockedUntil = Date.now() + CTL_UNLOCK_MS;
  logLine("[ctl] 口令保护已关闭");
  return { ok: true };
});

ipcMain.handle("ctl:recover", (_e, code) => {
  if (!settings.consolePin) return { ok: true, need: "set", msg: "现在没有口令，直接设一个就行" };
  if (!settings.consoleRecovery) {
    return {
      ok: false,
      need: "enter",
      msg: "这台机器没记恢复码（口令是旧版本设的）。可以手动删掉 userdata\\settings.json 里的 consolePin 两行再打开控制台",
    };
  }
  if (pinHash(normRecovery(code), settings.consoleRecovery.salt) !== settings.consoleRecovery.hash) {
    return { ok: false, need: "enter", msg: "恢复码不对" };
  }
  delete settings.consolePin;
  delete settings.consoleRecovery;
  saveSettings();
  ctlFails = 0;
  ctlLockUntil = 0;
  ctlUnlockedUntil = 0;
  logLine("[ctl] 用恢复码清空了口令");
  return { ok: true, need: "set", msg: "口令已清空，重新设一个" };
});

ipcMain.handle("ctl:lock", () => {
  ctlUnlockedUntil = 0;
  return { ok: true };
});

ctlH("ctl:state", async () => {
  // 每次拉状态顺手同步一下后端的引擎/音色，看板上那格才是活的
  await refreshPetState();
  return buildConsoleState();
});

ctlH("ctl:fact:add", (_e, p) => {
  // scope: "shared" = 五个人都记得；否则记给控制台当前查看的那位
  const who = p && p.scope === "shared" ? "" : consoleWhoId();
  const item = memory.addFact(p && p.text, p && p.tag, who);
  logLine(`[mem] + ${item ? item.text : "(空)"} ${who ? "→ " + who : "→ 共享"}`);
  pushConsoleState();
  return item;
});

ctlH("ctl:fact:del", (_e, id) => {
  const ok = memory.delFact(id);
  logLine(`[mem] - ${id} ${ok}`);
  pushConsoleState();
  return ok;
});

ctlH("ctl:turns:clear", () => {
  memory.db().turns = [];
  memory.save();
  logLine("[mem] 对话记录已清空");
  pushConsoleState();
  return true;
});

ctlH("ctl:model:set", async (_e, cfg) => {
  try {
    const who = GIRL_IDS.indexOf(String((cfg && cfg.who) || "")) >= 0 ? String(cfg.who) : consoleWhoId();
    const one = {
      provider: cfg.provider,
      model: cfg.model,
      base_url: cfg.base_url,
      api_key: cfg.api_key,
    };
    settings.personaCfg = settings.personaCfg || {};
    settings.personaCfg[who] = { ...(settings.personaCfg[who] || {}), modelCfg: one, model: one.model };

    // 主窗那位额外写进 conf.yaml —— 这样下次冷启动还是这套，不用靠缓存
    const isHost = who === String(settings.girlVer || "xinglan");
    if (isHost) {
      settings.modelCfg = one;
      writeLlmConf(one);
    }
    saveSettings();

    // 真正生效：后端只有一个 agent，但换实例不用重启。
    // 她正在说话 / 是主窗 / 场上只有她 → 立刻把这套装上去。
    const onStage = getTroupe().indexOf(who) >= 0;
    const live = speakerId === who || isHost || (onStage && !speakerId);
    let applied = false;
    if (live) {
      const r = await applyPersonaBrain(who);
      applied = !!(r && r.ok);
    }
    logLine(`[ctl] 模型 ${one.provider}/${one.model} → ${who}${applied ? "（已生效）" : "（存着，等她上场）"}`);
    pushConsoleState();
    return {
      ok: true,
      who,
      applied,
      note: applied
        ? `已切到「${GIRL_LABELS[who] || who}」这套，下一句就用它`
        : `已存到「${GIRL_LABELS[who] || who}」名下，轮到她说话时会自动切`,
    };
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
});

ctlH("ctl:model:list", async () => {
  try {
    const body = await new Promise((resolve, reject) => {
      const req = http.get("http://127.0.0.1:11434/api/tags", (res) => {
        let buf = "";
        res.on("data", (c) => (buf += c));
        res.on("end", () => resolve(buf));
      });
      req.on("error", reject);
      req.setTimeout(4000, () => req.destroy(new Error("timeout")));
    });
    const data = JSON.parse(body);
    return { ok: true, models: (data.models || []).map((m) => m.name) };
  } catch (e) {
    return { ok: false, error: "Ollama 没开或没装（" + (e && e.message) + "）" };
  }
});

ctlH("ctl:model:test", async (_e, cfg) => {
  try {
    const base = String((cfg && cfg.base_url) || "").replace(/\/+$/, "");
    if (!base) return { ok: false, error: "接口地址空着" };
    const body = await new Promise((resolve, reject) => {
      const u = new URL(base + "/models");
      const req = http.get(
        { hostname: u.hostname, port: u.port || 80, path: u.pathname, headers: cfg.api_key ? { Authorization: "Bearer " + cfg.api_key } : {} },
        (res) => {
          let buf = "";
          res.on("data", (c) => (buf += c));
          res.on("end", () => resolve({ code: res.statusCode, buf }));
        }
      );
      req.on("error", reject);
      req.setTimeout(5000, () => req.destroy(new Error("timeout")));
    });
    if (body.code >= 200 && body.code < 300) return { ok: true };
    return { ok: false, error: "HTTP " + body.code };
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
});

ctlH("ctl:voice:set", async (_e, cfg) => {
  try {
    // 角色页可以直接指定改谁；不指定就是控制台当前查看的那位
    const who = GIRL_IDS.indexOf(String((cfg && cfg.who) || "")) >= 0 ? String(cfg.who) : consoleWhoId();
    settings.personaCfg = settings.personaCfg || {};
    settings.personaCfg[who] = settings.personaCfg[who] || {};
    if (cfg && cfg.id) {
      settings.personaCfg[who].voice = cfg.id;
      // 只有"她就是现在说话的这位 / 她是主窗"才立刻把后端嗓子换过去；
      // 给别人存音色时不该把正在说话的这位嗓子给改了。
      const live = speakerId === who || who === String(settings.girlVer || "xinglan");
      if (live) await setVoice(cfg.id);
    }
    if (cfg && typeof cfg.speed === "number") {
      settings.voiceSpeed = cfg.speed;
      settings.personaCfg[who].speed = cfg.speed;
    }
    saveSettings();
    logLine(`[voice] ${who} 音色设为 ${(cfg && cfg.id) || "?"}，语速 ${settings.voiceSpeed || 0}`);
    pushConsoleState();
    return { ok: true, who, live: speakerId === who || who === String(settings.girlVer || "xinglan") };
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
});

ctlH("ctl:relay", (_e, on) => {
  setRelay(!!on);
  pushConsoleState();
  return { ok: true, relay: settings.relayToClient !== false };
});

// ---------------------------------------------------------------- 形象：加一位 / 删一位
// 加进来就是一个正常个体：模型页、音色页、记忆页、上下场、点名、亲密度全都各有一份，
// 配置项留空 = 跟随全局那套（跟内置那五位一样的规矩）。
// 给"新加一位"挑一张立绘。控制台是普通窗口，拿不到路径，只能由主进程弹框。
ctlH("ctl:girl:pickImage", async () => {
  try {
    const r = await dialog.showOpenDialog(consoleWin || win, {
      title: "挑一张立绘（有人物的整张图，透明底 PNG 最好）",
      properties: ["openFile"],
      filters: [{ name: "图片", extensions: ["png", "jpg", "jpeg", "webp"] }],
    });
    if (r.canceled || !r.filePaths || !r.filePaths.length) return { ok: false, canceled: true };
    return { ok: true, path: r.filePaths[0] };
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
});

async function girlAdd(cfg) {
  try {
    const name = String((cfg && cfg.name) || "").trim();
    if (!name) return { ok: false, error: "总得先给个名字" };
    let id = String((cfg && cfg.id) || "").trim().replace(/[^a-zA-Z0-9_-]/g, "");
    if (!id) {
      let n = 1;
      while (GIRL_IDS.indexOf("cg" + n) >= 0) n += 1;
      id = "cg" + n;
    }
    if (GIRL_IDS.indexOf(id) >= 0) return { ok: false, error: "这个 id 已经有人了：" + id };

    const note = String((cfg && cfg.note) || "").trim();
    const label = name + (note ? " · " + note : "");
    let dir = "xinglan";
    let art = "";
    const img = String((cfg && cfg.image) || "").trim();
    if (img && fs.existsSync(img)) {
      // 给了图：落一套到 frames/<id>/，桌宠和控制台都按 /pet-assets/<id>/base.png 取，
      // blink/talk 先跟 base 同图（不动嘴不动眼，但人是在的），以后有差分直接覆盖同名文件。
      const destDir = path.join(FRAMES_DIR, id);
      fs.mkdirSync(destDir, { recursive: true });
      const im = nativeImage.createFromPath(img);
      if (im.isEmpty()) return { ok: false, error: "这张图读不出来：" + img };
      const png = im.toPNG();
      ["base.png", "blink.png", "talk.png"].forEach((f) => {
        try {
          fs.writeFileSync(path.join(destDir, f), png);
        } catch (_) {}
      });
      dir = id;
      art = destDir;
    }

    settings.customGirls = Array.isArray(settings.customGirls) ? settings.customGirls : [];
    settings.customGirls.push({ id, name, label, dir, at: Date.now() });
    if (GIRL_IDS.indexOf(id) < 0) GIRL_IDS.push(id);
    GIRL_LABELS[id] = label;
    if (dir !== id) GIRL_DIR[id] = dir + "/";
    settings.personaCfg = settings.personaCfg || {};
    settings.personaCfg[id] = settings.personaCfg[id] || {};
    // 喊名字要认他（「小夏，出来一下」）
    GIRL_CALL[id] = name;
    GIRL_NAMES[id] = [name];
    rebuildNameEntries();
    try {
      memory.useGirls(GIRL_IDS);
    } catch (_) {}
    saveSettings();
    logLine(`[girl] 新加形象 ${id}（${label}）立绘 ${art || "先借 " + dir + " 那套帧"}`);
    pushConsoleState();
    return { ok: true, id, label, dir, art, note: `「${name}」已经进名册了，模型/音色/记忆页都会多出一栏` };
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
}
ctlH("ctl:girl:add", (_e, cfg) => girlAdd(cfg));

async function girlDel(cfg) {
  const id = String((cfg && cfg.id) || "");
  try {
    if (GIRL_IDS.slice(0, 5).indexOf(id) >= 0) return { ok: false, error: "内置那五位不能删" };
    if (GIRL_IDS.indexOf(id) < 0) return { ok: false, error: "没有这个人：" + id };
    // 先在场上收回来，再摘名册，免得留一个没有主人的窗
    if (getTroupe().indexOf(id) >= 0) {
      try {
        await toggleTroupe(id);
      } catch (_) {}
    }
    if (speakerId === id) {
      try {
        setSpeaker("");
      } catch (_) {}
    }
    if (String(settings.girlVer || "") === id) settings.girlVer = "xinglan";
    settings.customGirls = (settings.customGirls || []).filter((g) => g && g.id !== id);
    const at = GIRL_IDS.indexOf(id);
    if (at >= 0) GIRL_IDS.splice(at, 1);
    delete GIRL_LABELS[id];
    delete GIRL_CALL[id];
    delete GIRL_NAMES[id];
    rebuildNameEntries();
    const dirWas = GIRL_DIR[id];
    delete GIRL_DIR[id];
    // 立绘不跟着删：那张图可能是人自己挑的，留着让他看过再定
    const art = dirWas && dirWas === id + "/" ? path.join(FRAMES_DIR, id) : "";
    saveSettings();
    logLine(`[girl] 移出形象 ${id}${art ? "（立绘还留着：" + art + "）" : ""}`);
    pushConsoleState();
    return { ok: true, id, art, note: art ? `已移出名册；立绘目录还在 ${art}，要清自己删` : "已移出名册" };
  } catch (e) {
    return { ok: false, error: e && e.message };
  }
}
ctlH("ctl:girl:del", (_e, cfg) => girlDel(cfg));

// 控制台的通用偏好写入（白名单，不乱收键）：
// bubbleSec 气泡停留秒数（0=常驻）、scale:<id> 某个人的体型、statusBubble/sayBubble 显隐
ctlH("ctl:pref", async (_e, key, value) => {
  const k = String(key || "");
  try {
    if (k === "bubbleSec") {
      settings.bubbleSec = Math.max(0, Math.min(600, Number(value) || 0));
      saveSettings();
      applyBubbleSec();
    } else if (k === "statusBubble" || k === "sayBubble" || k === "affinityBadge" || k === "micTag") {
      settings[k] = !!value;
      saveSettings();
      if (k === "statusBubble" && win && !win.isDestroyed()) {
        win.webContents
          .executeJavaScript(`document.body.classList.toggle('db-bubble-off', ${!value}), true`)
          .catch(() => {});
      }
      if (k === "sayBubble" && win && !win.isDestroyed()) {
        win.webContents
          .executeJavaScript(`document.body.classList.toggle('db-say-off', ${!value}), true`)
          .catch(() => {});
      }
      if (k === "affinityBadge") applyAffinityBadge();
      if (k === "micTag" && win && !win.isDestroyed()) {
        win.webContents
          .executeJavaScript(`window.__dbMicTag ? window.__dbMicTag(${!!value}) : false`, true)
          .catch(() => {});
      }
    } else if (k === "autoSend") {
      setAutoSend(value);
    } else if (k === "followAvatar") {
      // 开客户端时顺带把桌宠形象切到这一位。2026-12-28 从菜单「工作台」搬进控制台。
      settings.followAvatar = !!value;
      saveSettings();
      if (menuOpenFlag) repushMenu();
    } else if (k === "figureSource") {
      // 形象来源：立绘 / 3D（2D 建模那档已下线）。存在 settings 里，同时推给所有已开的桌宠窗口，立刻换。
      const raw = String(value);
      const v = raw === "vrm" ? raw : "sprite";
      settings.figureSource = v;
      saveSettings();
      let pushed = 0;
      BrowserWindow.getAllWindows().forEach((w) => {
        if (w.isDestroyed()) return;
        w.webContents
          .executeJavaScript(`(window.__dbGirl && window.__dbGirl.setFigureSource ? (window.__dbGirl.setFigureSource(${JSON.stringify(v)}), true) : false)`)
          .then((hit) => { if (hit) pushed += 1; })
          .catch(() => {});
      });
      return { ok: true, key: k, value: v, pushed };
    } else if (k === "vrm" || k.indexOf("vrm:") === 0) {
      // 给某一位配 3D 模型：vrm:<形象id> → .vrm 文件名（不含后缀，空串 = 取消）
      const who = k === "vrm" ? settings.girlVer : k.slice(4);
      if (GIRL_IDS.indexOf(who) < 0) return { ok: false, error: "没有这位形象：" + who };
      const v = String(value || "").replace(/[^A-Za-z0-9_-]/g, "");
      if (v && !vrmReady(v)) return { ok: false, error: "3D 模型目录里没有这个模型：" + v };
      settings.vrmModels = settings.vrmModels || {};
      if (v) settings.vrmModels[who] = v;
      else delete settings.vrmModels[who];
      saveSettings();
      const isHost = who === (settings.girlVer || "xinglan");
      let pushed = 0;
      if (isHost && win && !win.isDestroyed()) {
        win.webContents
          .executeJavaScript(`(window.__dbGirl && window.__dbGirl.vrmReload ? (window.__dbGirl.vrmReload(${JSON.stringify(v)}), true) : false)`)
          .then((hit) => { if (hit) pushed += 1; })
          .catch(() => {});
      }
      pushConsoleState();
      return { ok: true, key: k, value: v, pushed };
    } else if (k.indexOf("vrmname:") === 0) {
      // 给某个建模起个显示名：vrmname:<文件名> → 自定义名字（空串 = 恢复成文件名）
      // 文件名是磁盘上的标识，用户看不懂也记不住，下拉里改用这个。
      const model = String(k.slice(8) || "").replace(/\.vrm$/i, "").trim();
      if (!model) return { ok: false, error: "没说是哪个建模" };
      if (!vrmReady(model)) return { ok: false, error: "3D 模型目录里没有这个模型：" + model };
      const alias = String(value == null ? "" : value).replace(/[\r\n\t]/g, " ").trim().slice(0, 40);
      settings.vrmAlias = settings.vrmAlias || {};
      if (alias) settings.vrmAlias[model] = alias;
      else delete settings.vrmAlias[model];
      saveSettings();
      pushConsoleState();
      return { ok: true, key: k, value: alias };
    } else if (k === "live2dModel" || k.indexOf("l2d:") === 0) {
      // 给某一位配建模：l2d:<形象id> → 模型目录名（空串 = 取消这位的建模）
      // 老键 live2dModel 当成「配当前主窗这位」，兼容旧调用
      const who = k === "live2dModel" ? settings.girlVer : k.slice(4);
      if (GIRL_IDS.indexOf(who) < 0) return { ok: false, error: "没有这位形象：" + who };
      const v = String(value || "").replace(/[^A-Za-z0-9_-]/g, "");
      if (v && !l2dReady(v)) return { ok: false, error: "目录里没有这个建模：" + v };
      settings.l2dModels = settings.l2dModels || {};
      if (v) settings.l2dModels[who] = v;
      else delete settings.l2dModels[who];
      saveSettings();
      // 只有「正在用建模的那位」被改了才需要当场换模型，别人改了不打扰页面
      const isHost = who === (settings.girlVer || "xinglan");
      let pushed = 0;
      if (isHost) {
        const next = l2dModelOf(who);
        BrowserWindow.getAllWindows().forEach((w) => {
          if (w.isDestroyed()) return;
          w.webContents
            .executeJavaScript(`(window.__dbGirl && window.__dbGirl.live2dReload ? (window.__dbGirl.live2dReload(${JSON.stringify(next)}), true) : false)`)
            .then((hit) => { if (hit) pushed += 1; })
            .catch(() => {});
        });
      }
      return { ok: true, key: k, value: v, who, pushed };
    } else if (k.indexOf("scale:") === 0) {
      setScaleOf(k.slice(6), Number(value));
    } else if (k.indexOf("tune:") === 0) {
      // 调参：键必须在表里，值必须落在范围内，否则宁可拒绝也不写坏配置
      const tk = k.slice(5);
      const d = TUNE_DEFS[tk];
      if (!d) return { ok: false, error: "未知参数：" + tk };
      const n = Number(value);
      if (!Number.isFinite(n)) return { ok: false, error: "不是数字" };
      if (n < d.min || n > d.max) return { ok: false, error: `超范围 ${d.min}~${d.max}` };
      settings.tuning = settings.tuning || {};
      settings.tuning[tk] = n;
      saveSettings();
      // 立刻生效：读的地方都是现读 tune()，只有耳朵在页面里跑，得推一份过去
      applyTuneLive();
      // 大脑守卫这六个数真生效在后端 Python 里，改完顺手热推过去（不重启后端）
      if (d.g === "brain") {
        const push = await pushLlmGuard(true);
        if (!push.ok) {
          pushConsoleState();
          return { ok: true, key: k, value, note: "已存本地，但没推给后端（" + push.error + "），后端起来后会再同步" };
        }
      }
    } else if (k.indexOf("work:") === 0 || k === "permLevel" || k === "startChatBar") {
      // 权限 / 派活 / 启动默认：统一交给 work 模块校验并落盘，避免两处各写一套
      const r = work.setPref(k.indexOf("work:") === 0 ? k.slice(5) : k, value);
      if (!r || !r.ok) return { ok: false, error: (r && r.error) || "没写进去" };
      if (k === "startChatBar") {
        settings.chatBar = !!value;
        saveSettings();
        if (win && !win.isDestroyed()) {
          win.webContents
            .executeJavaScript(`window.__dbChatBar && window.__dbChatBar(${!!value})`, true)
            .catch(() => {});
        }
      }
      if (menuOpenFlag) repushMenu();
    } else {
      return { ok: false, error: "未知设置：" + k };
    }
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
  pushConsoleState();
  return { ok: true, key: k, value };
});

// 干活模块的开关：权限、派活、启动默认、工作锁、任务小卡
// 一次可以传一组 { key: value }，也可以单传一条；校验全在 work.setPref 里。
ctlH("ctl:work:set", (_e, patch) => {
  const p = patch && typeof patch === "object" ? patch : {};
  const done = [];
  for (const k of Object.keys(p)) {
    const r = work.setPref(k, p[k]);
    if (!r || !r.ok) return { ok: false, error: (r && r.error) || "没写进去：" + k, key: k };
    done.push(k);
  }
  if (menuOpenFlag) repushMenu();
  pushConsoleState();
  return { ok: true, keys: done, state: work.state() };
});

ctlH("ctl:work:state", () => ({ ok: true, state: Object.assign({}, work.state(), { clients: clientTable() }) }));

// 本机客户端现状：控制台要一眼看出「这台机器上到底扫到了什么、为什么有时候还走网页版」。
// 扫盘有成本，默认缓存 20 秒，点了「重新扫描」才强制重来。
let __clientCache = { at: 0, list: [] };
function clientTable(force) {
  const now = Date.now();
  if (!force && __clientCache.list.length && now - __clientCache.at < 20000) return __clientCache.list;
  const list = WORKSPACE_IDS.map((id) => {
    const ws = WORKSPACES[id] || {};
    let found = null;
    try {
      found = findDesktopApp(id);
    } catch (_) {}
    const saved = (settings.apps || {})[id] || "";
    const p = found ? found.path : saved;
    let kind = found ? found.kind : "";
    if (found && /\.lnk$/i.test(p)) kind = "lnk";
    let proc = "";
    try {
      proc = p ? procNameOf(p) : "";
    } catch (_) {}
    return { id, label: ws.label || id, path: p, has: !!found, kind, proc };
  });
  __clientCache = { at: now, list };
  return list;
}

// 打开客户端统一走 ctl:open（下面有），这里不再另开一个入口。


// ---------------------------------------------------------------- 模型接工具（brain.js）
// 控制台要有「先看它会怎么选，再决定跑不跑」的入口：只问不动手（try），和真跑（run）。
ctlH("ctl:brain:state", () => ({ ok: true, brain: brain.status(), tools: brain.schema().map((x) => x.function.name) }));

ctlH("ctl:brain:try", async (_e, text) => {
  const s = String(text || "").trim();
  if (!s) return { ok: false, error: "先说一句要干什么" };
  const r = await brain.decide(s);
  const pl = r.ok && r.calls && r.calls.length ? work.planFromTool(r.calls[0].name, r.calls[0].args) : null;
  return { ok: !!r.ok, decision: r, plan: pl };
});

ctlH("ctl:brain:run", async (_e, text) => {
  const s = String(text || "").trim();
  if (!s) return { ok: false, error: "先说一句要干什么" };
  const r = await brain.drive(s, { owner: hostAgentId(), by: "console" });
  return { ok: !!r.ok, result: r };
});

// ---------------------------------------------------------------- 本地工具（控制台「本地工具」页）
// 清单、只看不跑的解析、真跑、自定义工具增删。清单与统计全在 work.js 里算。
ctlH("ctl:tools:list", () => {
  const tools = work.catalog();
  // 能力台另外两类不在 TOOL_META 里：
  //   别人的手 = 整包交出去让它自己干（ego 浏览器、各家客户端）
  //   说明书   = 自己不干活，只教怎么把上面那些手拼起来（Skill / MCP / 插件）
  const hands = [];
  let egoPath = "";
  try {
    egoPath = egoExe() || "";
  } catch (_) {}
  hands.push({
    id: "ego",
    cat: "hand",
    name: "ego 浏览器",
    used: "干活",
    src: "系统",
    state: egoPath ? "通" : "没装",
    risk: "read",
    args: "要上网点东西的活：搜索、点进去、登录、抓页面",
    how: egoPath || "这台机器没找到 ego-browser.exe",
    params: { q: { t: "text", need: true, d: "要查什么" } },
    bounds: { where: "ego 自己的 TaskSpace，不碰本地文件", io: "read", need: "chat", timeout: 90, out: "页面快照 + 产物 md" },
  });
  for (const id of WORKSPACE_IDS) {
    let f = null;
    try {
      f = findDesktopApp(id);
    } catch (_) {}
    const label = (WORKSPACES[id] || {}).label || id;
    hands.push({
      id: "client:" + id,
      cat: "hand",
      name: label + " 客户端",
      used: "对话 · 干活",
      src: "第三方",
      state: f ? "通" : "没装",
      risk: "read",
      args: "整包交出去的活；对话接力也走它",
      how: f ? f.path : "本机没找到桌面版",
      params: {},
      bounds: { where: "它自己的窗口里，桌宠只投喂和收结果", io: "read", need: "chat", timeout: 300, out: "抓它吐出来的回答" },
    });
  }
  const docs = [];
  const SKILL_ROOTS = [
    path.join(process.env.LOCALAPPDATA || "", "Doubao", "User Data", "Default", ".doubao", "agent_mode", "workspace", ".user_skills"),
    path.join(process.env.LOCALAPPDATA || "", "Doubao", "User Data", "Default", ".doubao", "agent_mode", "workspace", ".skills"),
  ];
  for (const root of SKILL_ROOTS) {
    try {
      for (const d of fs.readdirSync(root, { withFileTypes: true })) {
        if (!d.isDirectory()) continue;
        const f = path.join(root, d.name, "SKILL.md");
        if (!fs.existsSync(f)) continue;
        if (docs.some((x) => x.name === d.name)) continue;
        if (docs.length >= 60) break;
        docs.push({
          id: "skill:" + d.name,
          cat: "doc",
          name: d.name,
          used: "干活",
          src: "第三方",
          state: "装了",
          risk: "read",
          args: "操作手册：教怎么把上面的手拼起来，自己不干活",
          how: f,
          params: {},
        });
      }
    } catch (_) {}
  }
  docs.push({
    id: "doc:mcp",
    cat: "doc",
    name: "MCP server",
    used: "干活",
    src: "还没接",
    state: "空",
    risk: "read",
    args: "插座：插上一个会吐出一批工具（不是工具本身）",
    how: "现在一个都没插",
    params: {},
  });
  docs.push({
    id: "doc:plugin",
    cat: "doc",
    name: "插件",
    used: "对话 · 干活",
    src: "还没接",
    state: "空",
    risk: "read",
    args: "打包好的小应用、自带界面；多数时候整包走客户端更合适",
    how: "现在没接",
    params: {},
  });
  // 这两类不是「自己加的工具」：标上 builtin，免得被算进自建清单/自建计数里
  for (const x of hands.concat(docs)) x.builtin = true;
  return {
    ok: true,
    tools,
    hands,
    docs,
    custom: work.customList(),
    perm: work.permLevel(),
    permText: work.permText(),
    roots: work.roots ? work.roots() : [],
  };
});

// 只看不跑：这句话会被认成哪个工具、抽出什么参数、权限够不够
ctlH("ctl:tool:plan", (_e, text) => {
  const s = String(text || "").trim();
  if (!s) return { ok: false, error: "先说一句要干什么" };
  let pl = null;
  try {
    pl = work.planFor(s);
  } catch (_) {
    pl = null;
  }
  const key = pl ? (pl.tool === "custom" ? "custom:" + pl.cid : pl.tool) : "";
  const meta = work.catalog().find((x) => x.id === key) || null;
  const perm = work.permLevel();
  const needDanger = !!(meta && meta.risk === "danger");
  const permOk = pl ? (needDanger ? perm === "all" : perm !== "read") : false;
  return { ok: true, isTask: work.isTaskText(s), plan: pl, meta, perm, permOk, needDanger };
});

// 真跑：走和对话完全同一条接活链路（work.run），控制台只是换了个入口
ctlH("ctl:tool:run", async (_e, text) => {
  const s = String(text || "").trim();
  if (!s) return { ok: false, error: "先说一句要干什么" };
  try {
    const t = await work.run(s, hostAgentId(), { by: "console" });
    return { ok: true, task: { id: t.id, state: t.state, note: t.note, artifacts: t.artifacts || [] } };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

ctlH("ctl:tools:save", (_e, tool) => {
  const r = work.customSave(tool);
  if (r && r.ok) logLine(`[tool] 控制台存下自定义工具 ${r.id}`);
  return r;
});

ctlH("ctl:tools:del", (_e, id) => work.customDel(id));

// ---------------------------------------------------------------- 任务频道（监工）
// 一件活一个频道：能看它从头到尾每一步（接活/认活/动手/扫描进度/结果/卡住），
// 能叫停（下一步开始前收手），能插一句（记在任务上，还能改方向的活会带着它重来）。
ctlH("ctl:task:get", (_e, id) => {
  const t = work.taskSteps(String(id || ""));
  return t ? { ok: true, task: t } : { ok: false, error: "没这个任务" };
});
ctlH("ctl:task:cancel", (_e, id) => {
  const r = work.cancelTask(String(id || ""), "控制台");
  if (r && r.ok) logLine(`[task] 控制台叫停 ${id}`);
  pushConsoleState();
  return r;
});
ctlH("ctl:task:nudge", (_e, payload) => {
  const p = payload || {};
  const r = work.nudgeTask(String(p.id || ""), String(p.text || ""), "控制台");
  if (r && r.ok) logLine(`[task] 控制台插话 ${p.id}：${String(p.text || "").slice(0, 40)}`);
  pushConsoleState();
  return r;
});

// ---------------------------------------------------------------- 人机同屏：我接手 / 交回她 / 丢给 ego
// 「接手」= 你先在窗口里动手，她停手等你；「交回」= 她接着干；
// 「丢给 ego」= 在 ego 浏览器里开一个任务空间（一个活一个空间），你在里面能直接操作，ego 那边也能接着跑。
ctlH("ctl:task:hold", (_e, id) => {
  const r = work.holdTask(String(id || ""), "控制台");
  if (r && r.ok) logLine(`[task] 你接手 ${id}，她停手等`);
  pushConsoleState();
  return r;
});
ctlH("ctl:task:release", (_e, id) => {
  const r = work.releaseTask(String(id || ""), "控制台");
  if (r && r.ok) logLine(`[task] 交回给 agent ${id}`);
  pushConsoleState();
  return r;
});
ctlH("ctl:task:ego", async (_e, id) => {
  const r = await sendTaskToEgo(String(id || ""), false);
  if (r && r.ok) logLine(`[task] 交给 ego ${id}：第 ${r.round} 轮 ${shortText(r.dir || "", 60)}`);
  pushConsoleState();
  return r;
});
// 「再叫一次」：同一空间再跑一轮，把她叫回现场看一眼你现在在哪儿（也把 ego 的当前快照收进 log.txt）
ctlH("ctl:task:egoagain", async (_e, id) => {
  const r = await sendTaskToEgo(String(id || ""), true);
  if (r && r.ok) logLine(`[task] 叫她回现场 ${id}：第 ${r.round} 轮`);
  pushConsoleState();
  return r;
});
// ego 那边跑到哪了：把 log.txt 尾巴拿回控制台看（不必切窗口）
ctlH("ctl:task:egolog", (_e, id) => {
  const t = work.taskById(String(id || ""));
  if (!t) return { ok: false, error: "没这个任务" };
  if (!t.ego) return { ok: false, error: "这件活还没挪到 ego" };
  const f = path.join(String(t.ego), "log.txt");
  try {
    const s = fs.readFileSync(f, "utf8");
    return { ok: true, text: s.slice(-8000), file: f };
  } catch (e) {
    return { ok: false, error: "ego 还没吐东西：" + e.message, file: f };
  }
});

// ---------------------------------------------------------------- 交给 ego（人机同屏的另一半）
// ego 的模型是「一个目标一个任务空间（TaskSpace）+ 若干 Page」，正好对上这边的「一件活一个频道」。
// 这一版只做「开个地方、把目标摆进去」：在 ego 里建/复用同名空间，有网址就直接打开，然后打一张快照。
// 之后你在 ego 窗口里直接点（人工接管），要她继续就在频道里点「交回」——真正让她在 ego 里连续操作
// 得靠模型一轮轮写脚本，本地 7B 撑不住，别装。
function egoExe() {
  const home = process.env.USERPROFILE || "";
  const la = process.env.LOCALAPPDATA || "";
  const cands = [
    path.join(home, ".local", "share", "ego", "active_version_dir", "ego-browser.exe"),
    path.join(la, "ego", "bin", "ego-browser.exe"),
    path.join(home, ".local", "share", "ego", "ego-browser.exe"),
  ];
  for (const c of cands) {
    try {
      if (c && fs.existsSync(c)) return c;
    } catch (_) {}
  }
  return "";
}
async function sendTaskToEgo(id, again) {
  const t = work.taskById(id);
  if (!t) return { ok: false, error: "没这个任务" };
  const exe = egoExe();
  if (!exe) return { ok: false, error: "没找到 ego-browser（这台机器还没装 ego lite？）" };
  const slug = ("task-" + t.id).replace(/[^\w\-]/g, "");
  const dir = path.join(ROOT, "logs", "ego", slug);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
  // 第几轮：之前跑过几份 round-NN.mjs，就接着编号（同一空间、同一件活，只是"再回一趟现场"）
  let round = 1;
  try {
    round = fs.readdirSync(dir).filter((f) => /^round-\d+\.mjs$/.test(f)).length + 1;
  } catch (_) {}
  const goal = String(t.goal || "");
  const url = (goal.match(/https?:\/\/[^\s，。；、"'）)]+/) || [])[0] || "";
  const name = (t.id + " " + goal.slice(0, 30)).replace(/["`\\\r\n]/g, " ").trim();
  // 用 ego 的标准写法：同名空间就复用，没有就建；p1 是空间自带的那个 Page
  const body = [
    "const NAME = " + JSON.stringify(name) + ";",
    "const list = await listTaskSpaces();",
    "const hit = list.find((s) => s.name === NAME);",
    "const task = hit ? await useTaskSpace(NAME) : await createTaskSpace(NAME);",
    'const page = task.page("p1");',
    url && round === 1 ? "await page.goto(" + JSON.stringify(url) + ");" : "",
    "console.log(await page.snapshot());",
  ]
    .filter(Boolean)
    .join("\n");
  const file = path.join(dir, "round-" + String(round).padStart(2, "0") + ".mjs");
  try {
    fs.writeFileSync(file, body, "utf8");
  } catch (e) {
    return { ok: false, error: "写脚本失败：" + e.message };
  }
  const fwd = file.replace(/\\/g, "/");
  // ego 那边吐什么（快照、报错）都收进 dir\log.txt，控制台能看，出问题也有据可查
  const logf = path.join(dir, "log.txt");
  let fd = "ignore";
  try {
    fd = fs.openSync(logf, "a");
  } catch (_) {}
  try {
    const p = spawn(exe, ["nodejs", "-e", `await import('file:///${fwd}')`], { detached: true, stdio: ["ignore", fd, fd], cwd: dir });
    p.unref();
  } catch (e) {
    return { ok: false, error: "ego 起不来：" + e.message };
  }
  if (typeof fd === "number") {
    try { fs.closeSync(fd); } catch (_) {}
  }
  const r = work.markEgo(id, dir, round);
  try {
    petToast(again || round > 1 ? `回现场了（第 ${round} 轮），你在页面上动到哪儿她都看得到` : "在 ego 里开好了，你去点；要她再看一遍就点「再叫一次」");
  } catch (_) {}
  return { ok: true, id, dir, log: logf, round, name, url, script: file, marked: r };
}

// ---------------------------------------------------------------- ego 真的去查（要上网的活）
// 本地工具没有浏览器的手。要查最新歌、新闻、价格、天气这类，就借 ego 的浏览器：
// 一个活一个 TaskSpace → 打开搜索 → 抓快照 → 挑第一条真结果自己点进去 → 再抓快照 → 解析成产物。
// 这里只用 ego 的浏览器 API（page.goto / page.snapshot），不依赖 ego 的 agent 大脑；
// 要"它自己连续点下一步"得让模型读快照写 round-02，那是下一步的事。
function egoRunQ(q, t) {
  let s = String(q || "").replace(/["`\\\r\n]/g, " ").trim();
  // 「最新」这类相对词，补上今年，搜出来的才不是几年前的旧页面
  if (/最新|今天|最近/.test(s) && !/20\d\d/.test(s)) s += " " + new Date().getFullYear();
  return s;
}
async function waitForFile(file, marker, ms) {
  const t0 = Date.now();
  let last = -1, stable = 0;
  while (Date.now() - t0 < ms) {
    await new Promise((r) => setTimeout(r, 700));
    let st = null, txt = "";
    try {
      st = fs.statSync(file);
      txt = fs.readFileSync(file, "utf8");
    } catch (_) {}
    if (txt && txt.indexOf(marker) >= 0) return txt;
    // 没等到收尾标记，但内容已经七八秒没变（脚本挂了 / 卡住）也先拿回来，别干等
    if (st && st.size === last) {
      stable += 1;
      if (stable >= 12 && txt) return txt;
    } else {
      stable = 0;
      last = st ? st.size : -1;
    }
  }
  try {
    return fs.readFileSync(file, "utf8");
  } catch (_) {
    return "";
  }
}
function egoParseResults(s) {
  // bing 结果一条一个 list_item：
  //   list_item
  //     anchor "站点名" [ref=20, url=https://...]      ← 站点名 + 链接
  //     heading
  //       anchor [ref=22, url=https://...]
  //         text "2026最新周杰伦"                       ← 标题被切成好几段
  //     paragraph
  //       text "2026年6月16日 · 作为华语乐坛的…"        ← 摘要（常常一句话就把答案说了）
  const lines = String(s).split(/\r?\n/);
  const out = [];
  const skip = /bing\.com|microsoft|msn\.com|baidu\.com\/s|go\.microsoft|javascript:/i;
  let cur = null;
  let inDesc = false;
  const push = () => {
    if (!cur) return;
    const title = cur.title.join("").trim();
    const desc = cur.desc.join(" ").trim();
    if (cur.url && (title || desc) && !skip.test(cur.url) && !out.some((x) => x.url === cur.url)) {
      out.push({ title: title || cur.site || cur.url, desc, url: cur.url, site: cur.site });
    }
    cur = null;
  };
  for (const line of lines) {
    if (/^\s*list_item\s*$/.test(line)) {
      push();
      cur = { title: [], desc: [], url: "", site: "" };
      inDesc = false;
      continue;
    }
    if (!cur) continue;
    if (/^\s*paragraph\b/.test(line)) {
      inDesc = true;
      continue;
    }
    if (/^\s*heading\b/.test(line)) {
      inDesc = false;
      continue;
    }
    const a = line.match(/^\s*anchor\s*(?:"([^"]{2,60})")?.*?url=(https?:\/\/[^\s\]]+)/);
    if (a) {
      if (!cur.url) {
        cur.url = String(a[2] || "").trim();
        cur.site = String(a[1] || "").trim();
      }
      continue;
    }
    const t = line.match(/^\s*text\s+"([^"]{1,300})"/);
    if (t) {
      if (inDesc) cur.desc.push(t[1].trim());
      else cur.title.push(t[1].trim());
    }
  }
  push();
  return out.slice(0, 12);
}
function egoPageTitle(s) {
  const txt = String(s || "").split("=== DONE")[0];
  const p1 = txt.match(/^\[p1 "([^"]{1,160})"/m);
  if (p1) return p1[1];
  const all = [...txt.matchAll(/\[\d+ "([^"]{1,160})" ready:/g)];
  return all.length ? all[all.length - 1][1] : "";
}
function egoBodyLines(s, n) {
  const out = [];
  for (const line of String(s).split(/\r?\n/)) {
    const m = line.match(/^\s*(?:text|paragraph|heading|line)\s+"(.{18,})"$/);
    if (m && out.indexOf(m[1]) < 0) out.push(m[1].trim());
    if (out.length >= n) break;
  }
  return out;
}
// ---------------------------------------------------------------- 翻译
// 不自己造词表：现成翻译服务挨个试，全不通才退回本机模型。加服务只在 TR_PROVIDERS 里加一行。
const TR_NAME = {
  "zh-CN": "中文", "zh-TW": "繁体中文", yue: "粤语", en: "英文", ja: "日文", ko: "韩文",
  fr: "法文", de: "德文", es: "西班牙文", ru: "俄文", it: "意大利文", pt: "葡萄牙文",
  th: "泰文", vi: "越南文", ar: "阿拉伯文",
};
async function trFetch(url, ms, opt) {
  const ctl = new AbortController();
  const tm = setTimeout(() => ctl.abort(), ms || 9000);
  try {
    const r = await fetch(url, Object.assign({ signal: ctl.signal, headers: { "user-agent": "Mozilla/5.0 (Windows NT 10.0; Win64; x64)" } }, opt || {}));
    if (!r.ok) throw new Error("HTTP " + r.status);
    return await r.text();
  } finally {
    clearTimeout(tm);
  }
}
async function trGoogle(src, to) {
  const u =
    "https://translate.googleapis.com/translate_a/single?client=gtx&sl=auto&tl=" +
    encodeURIComponent(to) +
    "&dt=t&q=" +
    encodeURIComponent(src);
  const j = JSON.parse(await trFetch(u, 8000));
  const out = ((j && j[0]) || []).map((x) => (x && x[0]) || "").join("").trim();
  if (!out) throw new Error("空译文");
  return out;
}
async function trMyMemory(src, to) {
  const u =
    "https://api.mymemory.translated.net/get?q=" + encodeURIComponent(src) + "&langpair=" + encodeURIComponent("Autodetect|" + to);
  const j = JSON.parse(await trFetch(u, 9000));
  const out = String((j && j.responseData && j.responseData.translatedText) || "").trim();
  if (!out || /MYMEMORY WARNING|QUERY LENGTH/i.test(out)) throw new Error("空译文");
  return out;
}
async function trYoudao(src, to) {
  // 有道老网页接口：type=AUTO 自动识别源语言；返回 translateResult[0][0].tgt
  const u = "https://fanyi.youdao.com/translate?&doctype=json&type=AUTO&i=" + encodeURIComponent(src);
  const j = JSON.parse(await trFetch(u, 9000));
  const row = (j && j.translateResult && j.translateResult[0]) || [];
  const out = row.map((x) => (x && x.tgt) || "").join("").trim();
  if (!out) throw new Error("空译文");
  return out;
}
// 三个在线服务都不通（断网/被墙）时，用本机那台模型硬翻——质量一般，但总比没有强
async function trOllama(src, toName) {
  const cfg = settings.modelCfg || {};
  const base = String(cfg.base_url || "http://localhost:11434/v1").replace(/\/v1\/?$/, "");
  const model = cfg.model || "qwen2.5:7b-instruct-q4_K_M";
  const body = JSON.stringify({
    model,
    prompt: "把下面这段翻译成" + toName + "。只输出译文本身，不要解释、不要加引号、不要重复原文。\n\n" + src,
    stream: false,
    options: { temperature: 0 },
  });
  const txt = await trFetch(base + "/api/generate", 60000, { method: "POST", headers: { "content-type": "application/json" }, body });
  const j = JSON.parse(txt);
  const out = String((j && j.response) || "").trim();
  if (!out) throw new Error("模型没吐出译文");
  return out.replace(/^["“「]|["”」]$/g, "").trim();
}
// 只留实测能通的：MyMemory（国内直连可用，首选）、Google（外网可用）、有道旧接口已废（返回 HTML，删掉）
// 顺序就是尝试顺序，加服务在这里加一行即可
const TR_PROVIDERS = [
  ["MyMemory", trMyMemory],
  ["Google", trGoogle],
];
work.setTrRunner(async (src, to) => {
  const s = String(src || "").trim();
  if (!s) return { error: "没给原文" };
  const toName = TR_NAME[to] || to;
  const errs = [];
  for (const pair of TR_PROVIDERS) {
    try {
      const out = await pair[1](s, to);
      if (out) {
        logLine(`[tr] ${pair[0]} ${to}：${shortText(s, 24)} → ${shortText(out, 30)}`);
        return { out, via: pair[0] };
      }
    } catch (e) {
      errs.push(pair[0] + " " + ((e && e.message) || e));
    }
  }
  try {
    const out = await trOllama(s, toName);
    if (out) {
      logLine(`[tr] 本机模型 ${to}：${shortText(s, 24)} → ${shortText(out, 30)}`);
      return { out, via: "本机模型" };
    }
  } catch (e) {
    errs.push("模型 " + ((e && e.message) || e));
  }
  logLine(`[tr] 全都不通 ${to}：${errs.join(" / ")}`);
  return { error: "能用的翻译路子都断了（" + errs.join("；") + "）" };
});

work.setEgoRunner(async (q, task) => {
  const exe = egoExe();
  if (!exe) throw new Error("没找到 ego-browser（这台机器还没装 ego lite？）");
  const dir = path.join(ROOT, "logs", "ego", "task-" + task.id);
  try {
    fs.mkdirSync(dir, { recursive: true });
  } catch (_) {}
  const name = (task.id + " " + String(task.goal || "").slice(0, 30)).replace(/["`\\\r\n]/g, " ").trim();
  const Q = egoRunQ(q);
  // 搜索 → 快照 → 从结果里挑第一条真站外结果自己点进去 → 再快照
  const body = [
    "const NAME = " + JSON.stringify(name) + ";",
    "const Q = " + JSON.stringify(Q) + ";",
    "const list = await listTaskSpaces();",
    // 空间是「开一次用一次」的：旧的常常已经 task ended，进不去就换下一个，全不行再新建。
    // 新建那一步某些机器会弹「允许本机网络访问」，那属于权限门，只能由你点一下。
    "let task = null;",
    "for (const s of list) {",
    "  try { task = await useTaskSpace(s.id); console.log('=== SPACE reuse ' + s.id); break; }",
    "  catch (e) { console.log('=== SPACEFAIL ' + s.id + ' ' + (e && String(e.message).slice(0, 120))); }",
    "}",
    "if (!task) { task = await createTaskSpace(NAME); console.log('=== SPACE new'); }",
    'const page = task.page("p1");',
    "let ok = false;",
    'for (const base of ["https://cn.bing.com/search?q=", "https://www.baidu.com/s?wd="]) {',
    "  try {",
    "    await page.goto(base + encodeURIComponent(Q));",
    "    ok = true;",
    '    console.log("=== ENGINE " + base);',
    "    break;",
    "  } catch (e) {",
    '    console.log("=== GOTOFAIL " + base + " " + (e && e.message));',
    "  }",
    "}",
    'if (!ok) { console.log("=== DONE"); throw new Error("两个搜索引擎都打不开"); }',
    'await new Promise((r) => setTimeout(r, 1200));',
    // 整页抓（视口外的搜索结果也在下面，不整页只抓一屏就什么都看不到）
    'const s1 = await page.snapshot({ scope: "full_page" });',
    'console.log("=== SNAP-1\\n" + s1);',
    // 从搜索页里挑一条真结果点进去：跳过登录墙/反爬的站（头条、知乎、小红书、抖音），优先能读正文的
    'const hits = [...s1.matchAll(/^\\s*anchor\\s*(?:"([^"]{2,60})")?.*?url=(https?:\\/\\/[^\\s\\]]+)/gm)]',
    '  .filter((x) => !/bing\\.com|microsoft|msn\\.com|baidu\\.com\\/s|go\\.microsoft|javascript:/i.test(x[2]));',
    'const bad = /toutiao\\.com|zhihu\\.com|xiaohongshu\\.com|douyin\\.com|weibo\\.com|weixin\\./i;',
    'const pick = hits.find((x) => !bad.test(x[2])) || hits[0];',
    "if (pick) {",
    '  console.log("=== CLICK " + (pick[1] || pick[2]) + " -> " + pick[2]);',
    "  try {",
    "    await page.goto(pick[2]);",
    '    await new Promise((r) => setTimeout(r, 3200));',
    '    let s2 = await page.snapshot({ scope: "full_page" });',
    // 有些站（头条/知乎）DOM 出得慢，抓空了就再等一会儿重抓一次
    "    if (!s2 || s2.length < 60) {",
    '      await new Promise((r) => setTimeout(r, 2600));',
    '      s2 = await page.snapshot({ scope: "full_page" });',
    "    }",
    '    console.log("=== SNAP-2\\n" + s2);',
    "  } catch (e) {",
    '    console.log("=== CLICKFAIL " + (e && e.message));',
    "  }",
    "} else {",
    '  console.log("=== NOCLICK 没从搜索结果里挑到可点的结果");',
    "}",
    'console.log("=== DONE");',
  ].join("\n");
  const file = path.join(dir, "round-01.mjs");
  fs.writeFileSync(file, body, "utf8");
  const logf = path.join(dir, "log.txt");
  try { fs.unlinkSync(logf); } catch (_) {}
  let fd = "ignore";
  try {
    fd = fs.openSync(logf, "a");
  } catch (_) {}
  const p = spawn(exe, ["nodejs", "-e", `await import('file:///${file.replace(/\\/g, "/")}')`], {
    detached: true,
    stdio: ["ignore", fd, fd],
    cwd: dir,
  });
  p.unref();
  if (typeof fd === "number") {
    try { fs.closeSync(fd); } catch (_) {}
  }
  work.markEgo(task.id, dir, 1);
  try { petToast("在 ego 里开页面查了：你要看就点「看 ego 那边」"); } catch (_) {}
  const raw = await waitForFile(logf, "=== DONE", 90000);
  if (!raw) throw new Error("ego 那边没吐东西（" + logf + "）");
  const snap1 = (raw.split("=== SNAP-1")[1] || "").split("=== SNAP-2")[0] || "";
  const snap2 = (raw.split("=== SNAP-2")[1] || "").split("=== DONE")[0] || "";
  const clickLine = (raw.match(/=== CLICK ([^\r\n]+)/) || [])[1] || "";
  const anchors = egoParseResults(snap1);
  const title2 = egoPageTitle(snap2);
  const body2 = egoBodyLines(snap2, 6);
  const engine = (raw.match(/=== ENGINE ([^\r\n]+)/) || [])[1] || "";
  if (!anchors.length && !title2) {
    throw new Error("打开是打开了，但没从页面里读到结果（看 log：" + logf + "）");
  }
  const lines = [
    "# 查：" + task.goal,
    "",
    "- 搜的词：" + Q,
    "- 走的引擎：" + (engine || "?"),
    "- 在 ego 里点进去的：" + (clickLine || "没点（没挑到可点的结果）"),
    "- 点进去那页的标题：" + (title2 || "?"),
    "",
    "## 搜索到什么（前 " + Math.min(anchors.length, 6) + " 条，标题 + 摘要）",
    "",
  ];
  anchors.slice(0, 6).forEach((a, i) => {
    lines.push(i + 1 + ". **" + a.title + "**");
    if (a.desc) lines.push("   " + a.desc);
    lines.push("   " + a.url);
    lines.push("");
  });
  if (body2.length) {
    lines.push("## 点进去那一页上抓到的字", "");
    body2.forEach((b) => lines.push("- " + b));
    lines.push("");
  }
  lines.push("> 这是 ego 浏览器里现场读回来的页面内容，不是模型编的。");
  const out = writeToProducts("查_" + Date.now() + ".md", lines.join("\r\n"));
  // 汇报里直接带上第一条的摘要——摘要常有一句话答案（比如「《爱琴海》…2026年3月25日发行」）
  const first = anchors[0] || null;
  const note =
    "在 ego 里搜「" + Q + "」，读到 " + anchors.length + " 条" +
    (first ? "。最靠前的一条：" + shortText(first.title, 34) + (first.desc ? "——" + shortText(first.desc, 60) : "") : "") +
    (title2 ? "。点进去那页是「" + shortText(title2, 26) + "」" : "");
  return { note, artifacts: [out], md: lines.join("\r\n") };
});


// 从本机扫客户端：跟菜单里「重新扫描」同一套逻辑，扫到的路径直接写进 settings.apps，
// 控制台那张表就能看到「哪台机器上装了什么、路径是什么」，不用手抄。
ctlH("ctl:apps:scan", () => {
  const found = {};
  for (const id of WORKSPACE_IDS) {
    let f = null;
    try {
      f = findDesktopApp(id);
    } catch (e) {
      logLine(`[scan] ${id} 失败 ${e && e.message}`);
    }
    found[id] = f ? f.path : "";
  }
  saveSettings();
  __clientCache = { at: 0, list: [] };
  pushConsoleState();
  logLine(`[scan] 控制台扫描：${WORKSPACE_IDS.map((id) => id + "=" + (found[id] ? "有" : "无")).join(" ")}`);
  return { ok: true, apps: settings.apps || {}, found, clients: clientTable(true) };
});

// 手动指定本机程序：跟菜单里「手动指定本机程序…」同一个对话框。
// 2026-12-28 菜单「工作台」整组搬进控制台后，这里得有个对应入口。
ctlH("ctl:apps:pick", async () => {
  return await chooseAppFor(settings.workspaceId || "doubao");
});

// 清空任务记录（只清这张表，不动产物、不动日志）
ctlH("ctl:tasks:clear", () => {
  try {
    const arr = work.tasks();
    arr.length = 0;
    const f = path.join(DATA_DIR, "tasks.json");
    if (fs.existsSync(f)) fs.unlinkSync(f);
  } catch (e) {
    return { ok: false, error: String(e && e.message) };
  }
  GIRL_IDS.forEach((id) => hideCardsOf(id));
  pushConsoleState();
  return { ok: true };
});

// 调参表：控制台照着这张表渲染表单，加参数只改 TUNE_DEFS 一处
// 大脑守卫那组以「后端实际生效值」为准：打开调参页顺便把本地存的值推过去对齐，
// 免得 conf.yaml 和界面上显示的数字各说各话。
ctlH("ctl:tune:list", async () => {
  let live = null;
  try {
    const r = await httpJson("GET", "/pet/llm-guard");
    if (r && r.ok) live = r;
  } catch (_) {}
  if (live) {
    let drift = false;
    for (const k of Object.keys(LLM_TUNE_MAP)) {
      const back = Number(live[LLM_TUNE_MAP[k]]);
      if (Number.isFinite(back) && Math.abs(back - tune(k)) > 1e-9) drift = true;
    }
    if (drift) {
      const p = await pushLlmGuard(true);
      logLine(`[tune] 打开调参页：本地值与后端不一致，已按本地配置对齐 → ${p.ok ? "成功" : "失败:" + p.error}`);
      if (p.ok) {
        try {
          const again = await httpJson("GET", "/pet/llm-guard");
          if (again && again.ok) live = again;
        } catch (_) {}
      }
    }
  }
  const defs = Object.keys(TUNE_DEFS).map((k) => {
    const d = TUNE_DEFS[k];
    const back = live ? Number(live[LLM_TUNE_MAP[k]]) : NaN;
    const useBack = d.g === "brain" && Number.isFinite(back);
    return {
      key: k,
      label: d.label,
      unit: d.unit || "",
      hint: d.hint || "",
      g: d.g || "other",
      min: d.min,
      max: d.max,
      step: d.step || 1,
      def: d.v,
      cur: useBack ? back : tune(k),
      live: useBack ? back : null,
    };
  });
  return {
    ok: true,
    defs,
    groups: TUNE_GROUPS,
    values: settings.tuning || {},
    brain: live ? { provider: live.provider, model: live.model, ok: true } : { ok: false },
  };
});

// 全部恢复默认（只清调参，不动别的设置）
ctlH("ctl:tune:reset", async () => {
  settings.tuning = {};
  saveSettings();
  applyTuneLive();
  const p = await pushLlmGuard(true);
  pushConsoleState();
  return { ok: true, brainPushed: p.ok, note: p.ok ? "" : "本地已恢复默认，但没推给后端：" + p.error };
});

ctlH("ctl:persona", (_e, id) => {
  runMenuAction("avatar:girl:" + id);
  pushConsoleState();
  return { ok: true };
});

// 控制台「当前查看」切人：只改控制台里看谁的数据、改谁的配置
ctlH("ctl:who:pick", (_e, id) => {
  const w = String(id || "");
  if (GIRL_IDS.indexOf(w) < 0) return { ok: false, error: "没这个人：" + w };
  settings.consoleWho = w;
  saveSettings();
  logLine(`[ctl] 控制台当前查看 → ${w}（${GIRL_LABELS[w] || w}）`);
  pushConsoleState();
  return { ok: true, who: w };
});

// 每个角色自己的人设提示词：存下来，轮到她上场时推给后端
ctlH("ctl:persona:system", (_e, p) => {
  const who = GIRL_IDS.indexOf(String((p && p.who) || "")) >= 0 ? String(p.who) : consoleWhoId();
  const text = String((p && p.text) || "");
  settings.personaCfg = settings.personaCfg || {};
  settings.personaCfg[who] = { ...(settings.personaCfg[who] || {}), system: text };
  saveSettings();
  logLine(`[ctl] ${who} 的人设 ${text.length} 字`);
  // 她此刻在说 / 是主窗 → 立即推给后端（换人设不用重启）
  if (speakerId === who || who === String(settings.girlVer || "xinglan")) {
    applyPersonaBrain(who).catch(() => {});
  }
  pushConsoleState();
  return { ok: true, who, len: text.length };
});

// 角色页「现在就让她用这套」：不等她开口，立刻把体验换过去
ctlH("ctl:persona:use", async (_e, id) => {
  const who = GIRL_IDS.indexOf(String(id || "")) >= 0 ? String(id) : consoleWhoId();
  const r = await applyPersonaBrain(who);
  pushConsoleState();
  return r && r.ok
    ? { ok: true, who, note: `已切到「${GIRL_LABELS[who] || who}」这套` }
    : { ok: false, error: (r && (r.error || r.detail)) || "没换成" };
});

// 角色页「按上场人数对齐实例」：上场几个就留几份
ctlH("ctl:persona:sync", async () => {
  await syncPersonaPool();
  pushConsoleState();
  return { ok: true, pool: Object.keys(personaPool) };
});

// 角色页：把某个人这一整套原样取出来（模型 / 人设全文 / 嗓子 / 状态）
ctlH("ctl:persona:get", async (_e, raw) => {
  const who = GIRL_IDS.indexOf(String(raw || "")) >= 0 ? String(raw) : consoleWhoId();
  const pc = (settings.personaCfg || {})[who] || {};
  const m = pc.modelCfg || settings.modelCfg || {};
  return {
    ok: true,
    who,
    name: GIRL_LABELS[who] || who,
    note: GIRL_LABELS[who] && GIRL_LABELS[who].split("·")[1] ? GIRL_LABELS[who].split("·")[1].trim() : "",
    model: {
      provider: m.provider || "ollama_llm",
      model: m.model || "",
      base_url: m.base_url || "",
      api_key: m.api_key || "",
      own: !!pc.modelCfg,
    },
    system: String(pc.system || ""),
    voice: {
      id: pc.voice || settings.voice || "",
      speed: pc.speed != null ? pc.speed : settings.voiceSpeed || 0,
      own: !!pc.voice,
    },
    scale: (settings.personaScale || {})[who] != null ? (settings.personaScale || {})[who] : 0.75,
    onStage: getTroupe().indexOf(who) >= 0,
    host: who === String(settings.girlVer || "xinglan"),
    pooled: !!personaPool[who],
    live: !!(lastPersonaLive && lastPersonaLive.who === who),
    liveLlm: lastPersonaLive,
    pool: Object.keys(personaPool),
  };
});
// 控制台里挑「桌面上有谁」：和她上场/下场是同一套逻辑
ctlH("ctl:troupe", (_e, id) => {
  toggleTroupe(String(id || ""));
  pushConsoleState();
  return { ok: true, troupe: getTroupe() };
});

ctlH("ctl:open", (_e, id) => {
  openWorkspace(id);
  return { ok: true };
});

ctlH("ctl:act", (_e, name) => {
  const n = String(name || "");
  if (n.startsWith("bump:")) {
    const a = memory.bump(affinityWho(), "手动", Number(n.slice(5)) || 1);
    logLine(`[aff] 手动 ${n} → ${a.points} ${a.levelName}`);
    pushConsoleState();
    return a;
  }
  if (n === "say") {
    sayToPet("我在这儿呢，音色听着还行吗？");
    return { ok: true };
  }
  girlAnim(n);
  return { ok: true };
});

// 监控看板右下角那条实时日志：读 shell.log 的尾巴，给控制台自己滚
// ---------------------------------------------------------------- 结构化日志
// 用户要「日志放在控制台方便查看」。以前只读 shell.log 最后 110 行、一刀切纯文本，
// 真要排故障（LLM 超时/熔断、VAD 起没起、ASR 转没转）还得自己去翻文件。
// 这里统一解析成 {src, t, ts, mod, lv, text} 条目，shell 和 backend 两边都能看。
const ANSI_RE = /\x1b\[[0-9;]*m/g;
function hhmmss(d) {
  const p = (n) => String(n).padStart(2, "0");
  return p(d.getHours()) + ":" + p(d.getMinutes()) + ":" + p(d.getSeconds());
}

function tailLinesSync(file, want, maxBytes) {
  try {
    const stat = fs.statSync(file);
    if (!stat.size) return [];
    const readLen = Math.min(stat.size, maxBytes || 320 * 1024);
    const fd = fs.openSync(file, "r");
    const buf = Buffer.alloc(readLen);
    fs.readSync(fd, buf, 0, readLen, stat.size - readLen);
    fs.closeSync(fd);
    return buf
      .toString("utf8")
      .split(/\r?\n/)
      .filter(Boolean)
      .slice(-want);
  } catch (_) {
    return [];
  }
}

// shell.log 行：[2026-12-25T16:12:27.005Z] console[2] [db] 麦=没开 · 语音关着
// 注意里面那个时间是 UTC，直接显示会比本地少 8 小时，必须转。
function parseShellLine(s) {
  const m = s.match(/^\[([^\]]+)\]\s?([\s\S]*)$/);
  const iso = m ? m[1] : "";
  const raw = String(m ? m[2] : s).trim();
  let t = "";
  let ts = 0;
  try {
    const d = new Date(iso);
    if (!isNaN(d.getTime())) {
      t = hhmmss(d);
      ts = d.getTime();
    }
  } catch (_) {}
  // 模块名单独成一列了，正文里那个 [mic] [ear] 前缀就去掉，不然一行里重复两遍很吵
  const mm = raw.match(/^\[([a-zA-Z0-9_-]+)\]\s?/);
  const mod = mm ? mm[1] : "";
  const text = mm ? raw.slice(mm[0].length) : raw;
  let lv = "info";
  if (/Uncaught |TypeError|ReferenceError|\[girl-err\]|失败|出错|error|fail/i.test(text)) lv = "err";
  else if (/超时|警告|重试|熔断|没回|没开|warn/i.test(text)) lv = "warn";
  return { src: "shell", t, ts, mod, lv, text };
}

// backend.log 行（loguru）：
// 2026-12-26 00:12:21 | INFO | src.x.y.module:func:162 | [llm-guard] 超时=90s ...
// 带 ANSI 颜色码，先剥掉。
function parseBackendLine(s) {
  const clean = s.replace(ANSI_RE, "").trim();
  const m = clean.match(
    /^(\d{4}-\d\d-\d\d \d\d:\d\d:\d\d)(?:\.\d+)?\s*\|\s*([A-Z]+)\s*\|\s*([^|]*)\|\s*([\s\S]*)$/
  );
  if (m) {
    const lvl = m[2].toUpperCase();
    const where = m[3].trim();
    const seg = where.split(":");
    const mod = String(seg[0] || "").split(".").pop() || where;
    const lv = /ERROR|CRITICAL/.test(lvl) ? "err" : /WARNING/.test(lvl) ? "warn" : "info";
    let ts = 0;
    try {
      ts = new Date(m[1].replace(" ", "T")).getTime();
    } catch (_) {}
    return { src: "backend", t: m[1].slice(11), ts, mod, lv, text: m[4].trim() };
  }
  const um = clean.match(/^(INFO|WARNING|ERROR):\s+([\s\S]*)$/);
  if (um) {
    const lv = um[1] === "ERROR" ? "err" : um[1] === "WARNING" ? "warn" : "info";
    return { src: "backend", t: "", ts: 0, mod: "uvicorn", lv, text: um[2].trim() };
  }
  return {
    src: "backend",
    t: "",
    ts: 0,
    mod: "",
    lv: /error|Error|Traceback|Exception/.test(clean) ? "err" : "info",
    text: clean,
  };
}

ctlH("ctl:logs", (_e, opts) => {
  const want = Math.max(20, Math.min(400, Number((opts && opts.lines) || 160)));
  const src = String((opts && opts.src) || "all");
  const items = [];
  if (src === "all" || src === "shell") {
    for (const s of tailLinesSync(path.join(LOG_DIR, "shell.log"), want)) items.push(parseShellLine(s));
  }
  if (src === "all" || src === "backend") {
    for (const s of tailLinesSync(path.join(LOG_DIR, "backend.log"), want)) items.push(parseBackendLine(s));
  }
  // 两边时间轴合到一起：shell 是 UTC ISO、backend 是本地字符串，都换成 ms 再排
  items.sort((a, b) => (a.ts || 0) - (b.ts || 0));
  const keep = items.slice(-want);
  return {
    ok: true,
    src,
    items: keep,
    // 老字段保留，别把还在读 lines 的地方弄挂
    lines: keep.map((x) => ({ at: x.t, text: x.text })),
    size: fs.existsSync(path.join(LOG_DIR, "shell.log"))
      ? fs.statSync(path.join(LOG_DIR, "shell.log")).size
      : 0,
  };
});

// 打开日志目录 / 复制当前日志路径：排查时少点几下
ctlH("ctl:logs:open", () => {
  try {
    shell.showItemInFolder(path.join(LOG_DIR, "shell.log"));
    return { ok: true };
  } catch (e) {
    try {
      shell.openPath(LOG_DIR);
      return { ok: true };
    } catch (e2) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  }
});

// 「关于」页那几个路径点一下直接打开（目录用资源管理器，文件定位到所在文件夹）
ctlH("ctl:path:open", (_e, key) => {
  try {
    const p = {
      memory: memory.file,
      settings: SETTINGS_FILE,
      logs: LOG_DIR,
      conf: path.join(REPO, "conf.yaml"),
      frames: FRAMES_DIR,
      assets: path.join(ROOT, "assets"),
      vrm: vrmDir(),
      "3d": vrmDir(),
      root: ROOT,
    }[String(key || "")];
    if (!p) return { ok: false, error: "这个路径不认识" };
    if (!fs.existsSync(p)) return { ok: false, error: "还没生成：" + p, path: p };
    const st = fs.statSync(p);
    if (st.isDirectory()) shell.openPath(p);
    else shell.showItemInFolder(p);
    logLine("[console] 打开路径 " + p);
    return { ok: true, path: p };
  } catch (e) {
    return { ok: false, error: String((e && e.message) || e) };
  }
});

// 音色试音：壳自己调 edge-tts 合成一段 mp3，交给控制台窗口播放
// （原来只弹了个气泡，压根没合成，所以「有字没声」）
let voiceTryBusy = false;
ctlH("ctl:voice:try", async (_e, payload) => {
  if (voiceTryBusy) return { ok: false, error: "上一句还在合成" };
  const text = String((payload && payload.text) || "我在这儿呢，音色听着还行吗？").slice(0, 120);
  const voiceId = String((payload && payload.id) || petState.voice || "zh-CN-XiaoxiaoNeural");
  const speed = Number((payload && payload.speed) || settings.voiceSpeed || 0);
  const rate = `${speed >= 0 ? "+" : ""}${Math.round(speed)}%`;
  const outFile = path.join(DATA_DIR, "tts-try.mp3");
  voiceTryBusy = true;
  try {
    await new Promise((resolve, reject) => {
      let err = "";
      const ps = spawn(
        PY,
        ["-m", "edge_tts", "--text", text, "--voice", voiceId, "--rate", rate, "--write-media", outFile],
        { cwd: REPO, windowsHide: true }
      );
      ps.stderr.on("data", (d) => {
        err += d.toString("utf8");
      });
      ps.on("error", reject);
      ps.on("close", (code) => {
        if (code === 0 && fs.existsSync(outFile) && fs.statSync(outFile).size > 1024) resolve();
        else reject(new Error(err.slice(-300) || `edge-tts exit ${code}`));
      });
      setTimeout(() => {
        try {
          ps.kill();
        } catch (_) {}
        reject(new Error("合成超时（检查网络能否连 edge）"));
      }, 20000);
    });
    const url = "file:///" + outFile.replace(/\\/g, "/") + "?t=" + Date.now();
    // 再给一份 data URL：file:// 在某些机器上会被安全策略拦，data: 一定播得出来
    let dataUrl = "";
    try {
      const buf = fs.readFileSync(outFile);
      if (buf.length < 2 * 1024 * 1024) dataUrl = "data:audio/mpeg;base64," + buf.toString("base64");
    } catch (_) {}
    logLine(`[voice] try voice=${voiceId} rate=${rate} bytes=${fs.statSync(outFile).size}`);
    sayToPet(text);
    return { ok: true, url, dataUrl, voice: voiceId, rate };
  } catch (e) {
    logLine(`[voice] try failed ${(e && e.message) || e}`);
    return { ok: false, error: String((e && e.message) || e) };
  } finally {
    voiceTryBusy = false;
  }
});

ctlH("ctl:backend:restart", async () => {
  restartBackendSoft();
  return { ok: true };
});

ipcMain.on("db-ignore-mouse-event", (_e, ignore) => {
  if (win && !win.isDestroyed()) win.setIgnoreMouseEvents(!!ignore, { forward: true });
});

ipcMain.on("db-toggle-force-ignore", () => {
  applyClickThrough(!settings.clickThrough);
});

ipcMain.on("toggle-scroll-to-resize", () => sendToRenderer("toggle-scroll-to-resize"));

// 全屏拖动：渲染端提供鼠标屏幕坐标增量，主进程负责挪窗口
ipcMain.on("pet-drag-start", () => {
  if (win && !win.isDestroyed()) win.setAlwaysOnTop(true, "screen-saver");
});
ipcMain.on("pet-drag-move", (_e, dx, dy) => {
  if (!win || win.isDestroyed()) return;
  const ddx = Math.round(Number(dx) || 0);
  const ddy = Math.round(Number(dy) || 0);
  if (!ddx && !ddy) return;
  const b = win.getBounds();
  // 拖不出屏：保证人物主体一直留在可见区域里
  const nb = clampToNearestDisplay(
    { x: b.x + ddx, y: b.y + ddy, width: b.width, height: b.height },
    0.94,
    1.0
  );
  if (nb.x === b.x && nb.y === b.y) return;
  win.setBounds(nb);
  // 菜单开着时窗口可能被撑高过，拖完要跟着平移，否则关菜单会跳回旧位置
  if (win.__menuBounds) {
    win.__menuBounds = {
      x: win.__menuBounds.x + (nb.x - b.x),
      y: win.__menuBounds.y + (nb.y - b.y),
      width: win.__menuBounds.width,
      height: win.__menuBounds.height,
    };
  }
});

// 右键桌宠：交给渲染进程画自绘菜单（原生菜单太素）
ipcMain.on("pet-open-menu", (_e, info) => {
  openPetMenu({ ...(info || {}), src: "ctxmenu" }).catch((err) => logLine(`右键菜单失败：${err}`));
});
ipcMain.on("pet-menu-action", (_e, id) => {
  try {
    runMenuAction(id);
  } catch (err) {
    logLine(`菜单动作失败 ${id}：${err}`);
  }
  // 菜单点一项不再自动收起，所以动作改完要把最新状态重发一次：
  // 勾没勾上、几个在场、当前档位，都得当场对上，不用关掉菜单重开。
  if (menuOpenFlag) setTimeout(() => repushMenu(), 90);
});
ipcMain.on("switch-character", (_e, uid) => sendToRenderer("switch-character", uid));
ipcMain.on("update-component-hover", () => {});

ipcMain.on("window-close", () => win && win.hide());
ipcMain.on("window-minimize", () => win && win.minimize());
ipcMain.on("window-maximize", () => {
  if (!win) return;
  win.isMaximized() ? win.unmaximize() : win.maximize();
});
ipcMain.on("window-unfullscreen", () => win && win.setFullScreen(false));

// 前端「屏幕分享 / 视觉」功能需要主进程给一个屏幕源 id
ipcMain.handle("get-screen-capture", async () => {
  try {
    const sources = await desktopCapturer.getSources({
      types: ["screen"],
      thumbnailSize: { width: 0, height: 0 },
    });
    return sources.length ? sources[0].id : null;
  } catch (e) {
    logLine(`get-screen-capture 失败：${e}`);
    return null;
  }
});

// ---------------------------------------------------------------- 托盘
function trayImage() {
  try {
    const img = nativeImage.createFromPath(
      path.join(__dirname, "assets", "tray.png")
    );
    if (!img.isEmpty()) return img.resize({ width: 18, height: 18 });
  } catch (_) {}
  return nativeImage.createEmpty();
}

function refreshTray() {
  if (!tray) return;
  const menu = Menu.buildFromTemplate([
    {
      label: `语音：${settings.voiceOn ? "开（直接说话）" : "关"}`,
      type: "checkbox",
      checked: settings.voiceOn,
      click: () => toggleVoice(),
    },
    { label: "打断她", click: () => sendInterrupt() },
    { type: "separator" },
    {
      label: "鼠标穿透（点不到桌宠）",
      type: "checkbox",
      checked: settings.clickThrough,
      click: () => applyClickThrough(!settings.clickThrough),
    },
    {
      label: `模式：${settings.mode === "pet" ? "桌宠" : "完整面板"}`,
      click: () => switchMode(settings.mode === "pet" ? "window" : "pet"),
    },
    { label: "重新加载形象", click: () => win && win.reload() },
    {
      label: `桌面上有谁：${getTroupe().length} 个`,
      submenu: [
        ...GIRL_IDS.map((id) => ({
          label: `${troupeShort(id)}${getTroupe().indexOf(id) >= 0 ? "（在场）" : ""}`,
          type: "checkbox",
          checked: getTroupe().indexOf(id) >= 0,
          click: () => toggleTroupe(id),
        })),
        { type: "separator" },
        {
          label: "全都请上场",
          click: () => {
            settings.troupe = GIRL_IDS.slice();
            saveSettings();
            syncCompanions();
            refreshTray();
          },
        },
        {
          label: "全都先回屋",
          click: () => {
            settings.troupe = [];
            saveSettings();
            syncCompanions();
            refreshTray();
          },
        },
      ],
    },
    {
      label: `桌宠大小：${Math.round(currentScale() * 100)}%`,
      submenu: scalePresets().map((v) => ({
        label: `${Math.round(v * 100)}%`,
        type: "radio",
        checked: Math.abs(currentScale() - v) < 0.011,
        click: () => setPetScale(v),
      })),
    },
    {
      label: "把桌宠叫回来（右下角）",
      click: () => {
        if (!win) return;
        // 面板模式下光挪窗口是没用的——先切成桌宠，再摆位置
        if (settings.mode !== "pet") switchMode("pet");
        const area = screen.getPrimaryDisplay().workArea;
        const b = win.getBounds();
        const nx = area.x + area.width - b.width - 24;
        const ny = area.y + area.height - b.height - 40;
        win.setBounds({ x: nx, y: ny, width: b.width, height: b.height });
        win.show();
        win.setAlwaysOnTop(true, "screen-saver");
        settings.x = nx;
        settings.y = ny;
        saveSettings();
      },
    },
    { type: "separator" },
    {
      label: "开机自启",
      type: "checkbox",
      checked: app.getLoginItemSettings().openAtLogin,
      click: (mi) => {
        app.setLoginItemSettings({
          openAtLogin: mi.checked,
          path: process.execPath,
          args: [__dirname],
        });
      },
    },
    {
      label: "重启后端",
      click: async () => {
        killBackend();
        tray && tray.setToolTip("AI桌宠 · 正在重启后端…");
        await ensureBackend();
        if (win) win.reload();
      },
    },
    { label: "打开日志目录", click: () => shell.openPath(LOG_DIR) },
    { type: "separator" },
    { label: "退出 AI桌宠", click: () => quitApp() },
  ]);
  tray.setContextMenu(menu);
  tray.setToolTip(`AI桌宠 · 语音${settings.voiceOn ? "已开" : "已关"}`);
}

// ---------------------------------------------------------------- 生命周期
function quitApp() {
  killBackend();
  app.exit(0);
}

// 程序对外就叫「AI桌宠」：任务栏分组名、托盘提示、开始菜单条目都认这个名字
try {
  app.setName("AI桌宠");
  app.setAppUserModelId("com.aizhuochong.desktop");
} catch (_) {}

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on("second-instance", () => {
    if (win) {
      win.show();
      win.focus();
    }
  });

  app.whenReady().then(async () => {
    // 自检：只验边界钳制，不起后端、不开窗
    if (process.argv.includes("--clamp-selftest")) {
      const probes = [
        { x: 9000, y: 9000, width: 286, height: 376 },
        { x: -1500, y: 300, width: 286, height: 376 },
        { x: 1200, y: 700, width: 286, height: 376 },
        { x: 40, y: 40, width: 286, height: 376 },
      ];
      const areas = screen.getAllDisplays().map((d) => d.workArea);
      logLine(`[clamp] workAreas=${JSON.stringify(areas)}`);
      for (const p of probes) {
        const o = clampToNearestDisplay(p, 0.94, 1.0);
        logLine(`[clamp] in=${p.x},${p.y} out=${o.x},${o.y} size=${o.width}x${o.height}`);
      }
      app.exit(0);
      return;
    }
    const ok = await ensureBackend();
    if (!ok) logLine("后端启动失败，仍打开窗口以便查看报错");
    // 每次启动都从星澜一个人开始：上次退出时场上是谁，不带到这一轮
    resetTroupeOnBoot();
    logLine(`[boot] 阵容重置为 ${settings.troupe.join(",")}，主窗 ${settings.girlVer}`);
    createWindow();
    startHotPoll();
    startRightHook();

    // 自检：不依赖网页是否加载成功，按固定节拍跑
    if (process.argv.includes("--console-selftest") && !global.__ctDone) {
      global.__ctDone = true;
      const shot = async (w, name) => {
        try {
          fs.writeFileSync(path.join(LOG_DIR, name), (await w.webContents.capturePage()).toPNG());
        } catch (e) {
          logLine(`[ctl] 截图失败 ${name} ${e && e.message}`);
        }
      };
      setTimeout(async () => {
        try {
          // 自检跳过口令门：只在内存里临时放行 150 秒，用完在 finally 里落回
          ctlUnlockedUntil = Date.now() + 150 * 1000;
          const c = openConsole();
          await new Promise((r) => setTimeout(r, 4000));
          // 自检跳过口令门，只看排版（正式入口仍要口令）
          await c.webContents
            .executeJavaScript(
              "try{document.getElementById('gate').classList.remove('on');window.startLive&&window.startLive();}catch(e){}",
              true
            )
            .catch(() => {});
          await new Promise((r) => setTimeout(r, 1600));
          await shot(c, "console.png");
          for (const [p, n] of [["mem", "console-mem.png"], ["model", "console-model.png"], ["aff", "console-aff.png"], ["look", "console-look.png"]]) {
            await c.webContents.executeJavaScript(`window.__goPage && window.__goPage('${p}')`, true);
            await new Promise((r) => setTimeout(r, 900));
            await shot(c, n);
          }
          logLine("[ctl] 控制台截图完成");
          // 顺带验一遍音色试音的合成链路（不出声也不弹窗，只看文件有没有出来）
          try {
            const r = await c.webContents.executeJavaScript(
              "window.petCtl.tryVoice({id:'zh-CN-XiaoxiaoNeural',speed:0,text:'试音链路自检'})",
              true
            );
            logLine("[ctl] 试音自检 " + JSON.stringify(r || {}).slice(0, 220));
          } catch (e) {
            logLine("[ctl] 试音自检失败 " + (e && e.message));
          }
        } catch (e) {
          logLine(`[ctl] 自检异常 ${e && e.message}`);
        } finally {
          ctlUnlockedUntil = 0;
          logLine("[ctl] 自检收工，口令门已落回");
        }
      }, 5000);
    }

    // 自检：把客户端网页的「会话地址 / 模式入口」抓一份出来（logs/ws-probe.json）。
    // 网页版的会话 id 和「聊天 / 工作」这类模式开关藏在哪儿，只能靠现场看到的东西判断，
    // 不能靠猜——猜错就是一通乱点。等 46 秒再抓：豆包首屏要 28 秒左右才渲染完，
    // 抓早了 executeJavaScript 会挂在导航上，既不返回也不报错。
    if (process.argv.includes("--ws-probe-web") && !global.__wpDone) {
      global.__wpDone = true;
      const i = process.argv.indexOf("--ws-probe-web");
      const wid = String(process.argv[i + 1] || "doubao");
      setTimeout(() => {
        openWorkspace(wid, { forceWeb: true });
        setTimeout(async () => {
          if (!workWin || workWin.isDestroyed()) {
            logLine("[ws] probe 没有工作台窗口");
            return;
          }
          const js =
            "(function(){function q(sel){var a=[];var n=document.querySelectorAll(sel);" +
            "for(var i=0;i<n.length&&i<50;i++){var e=n[i];var r=e.getBoundingClientRect();" +
            "if(r.width<8||r.height<8)continue;" +
            "a.push({t:(e.innerText||'').replace(/\\s+/g,' ').slice(0,26),aria:e.getAttribute('aria-label')||''," +
            "cls:String(e.className||'').slice(0,70),x:Math.round(r.x),y:Math.round(r.y)});}return a;}" +
            "return {url:location.href,title:document.title," +
            "btns:q('button,[role=\"button\"]'),tabs:q('[role=\"tab\"],[class*=\"tab\"],[class*=\"mode\"],[class*=\"Mode\"],[class*=\"switch\"]')," +
            "ls:Object.keys(localStorage).slice(0,50)};})()";
          try {
            const info = await workWin.webContents.executeJavaScript(js, true);
            fs.writeFileSync(path.join(LOG_DIR, "ws-probe.json"), JSON.stringify(info, null, 1), "utf8");
            logLine(`[ws] probe -> logs/ws-probe.json url=${String(info && info.url).slice(0, 90)}`);
          } catch (e) {
            logLine(`[ws] probe 失败 ${e && e.message}`);
          }
        }, 46000);
      }, 6000);
    }

    // 自检：把客户端网页顶部的可点元素（模式切换 / 标签页）连正文一起 dump 出来。
    // 豆包的「聊天 / 工作」这类切换没有稳定选择器，先看清真实 DOM 再决定点哪个，
    // 不靠猜 class 名。参数名刻意跟上面那个 --ws-probe 分开，免得互相吃掉。
    if (process.argv.includes("--ws-dom-probe") && !global.__probeDone) {
      global.__probeDone = true;
      const pi = process.argv.indexOf("--ws-dom-probe");
      const pid = String(process.argv[pi + 1] || "doubao");
      setTimeout(async () => {
        try {
          settings.workspaceId = pid;
          openWorkspace(pid, { forceWeb: true });
          await new Promise((r) => setTimeout(r, 28000));
          if (!workWin || workWin.isDestroyed()) return;
          const js =
            "(function(){var out={url:location.href,title:document.title,top:[],text:''};" +
            "try{out.text=(document.body?document.body.innerText:'').replace(/\\s+/g,' ').slice(0,4000);}catch(e){}" +
            "var els=document.querySelectorAll('button,[role=\"tab\"],[role=\"button\"],[role=\"radio\"],a,li,span,div');" +
            "var seen={};" +
            "for(var i=0;i<els.length;i++){var e=els[i];var t=(e.innerText||'').replace(/\\s+/g,' ').trim();" +
            "if(!t||t.length>24)continue;var r=e.getBoundingClientRect();" +
            "if(!(r.width>4&&r.height>4))continue;if(r.top>400)continue;" +
            "if(seen[t])continue;seen[t]=1;" +
            "out.top.push({t:t,tag:e.tagName,role:e.getAttribute('role')||'',sel:e.getAttribute('aria-selected')||''," +
            "cls:String(e.className||'').slice(0,44),x:Math.round(r.left),y:Math.round(r.top)});" +
            "if(out.top.length>120)break;}return JSON.stringify(out);})()";
          const r = await workWin.webContents.executeJavaScript(js, true);
          fs.writeFileSync(path.join(LOG_DIR, "ws-probe.txt"), r, "utf8");
          logLine("[selftest] 探测完成 logs/ws-probe.txt");
        } catch (e) {
          logLine(`[selftest] 探测失败 ${e && e.message}`);
        }
      }, 4000);
    }

    // 自检：插话打断。等后端就绪后往豆包网页发一句，回答开始念的时候
    // ttsPlayFile 会自己模拟一次「用户插话」，看能不能立刻打住 + 页面按下停止生成。
    if (process.argv.includes("--interrupt-test") && !global.__itDone) {
      global.__itDone = true;
      global.__interruptTest = true;
      setTimeout(() => {
        logLine("[selftest] 插话测试：往客户端发一句");
        settings.workspaceId = "doubao";
        pushToWorkspace("今天星期几？").catch((e) => logLine(`[selftest] 发送失败 ${e && e.message}`));
      }, 6000);
      // 兜底：50 秒内没走到「真的开始念」那条路（比如麦克风关着只出字、
      // 或者网页压根没答），就直接硬打一次，至少证明打断管道是通的
      setTimeout(() => {
        if (global.__itDone2) return;
        global.__itDone2 = true;
        speakingActive = true;
        logLine("[selftest] 模拟插话（兜底）");
        interruptAll("你插话了");
        setTimeout(() => logLine(`[selftest] 打断后 speaking=${speakingActive} relay=${!!relayTimer}`), 900);
      }, 50000);
    }

    // 自检：验证「菜单里点客户端」这条是不是真的唤起本机桌面版（不点界面也能验）
    if (process.argv.includes("--ws-open-test") && !global.__wotDone) {
      global.__wotDone = true;
      const i = process.argv.indexOf("--ws-open-test");
      const wid = String(process.argv[i + 1] || "doubao");
      setTimeout(() => {
        logLine(`[selftest] 打开客户端 ${wid}`);
        try {
          openWorkspace(wid);
        } catch (e) {
          logLine(`[selftest] 打开失败 ${e && e.message}`);
        }
      }, 8000);
    }

    // 自检：调参表能不能热更新（改一个值 → 页面有没有跟着收到），越界有没有被挡住
    if (process.argv.includes("--tune-check") && !global.__tcDone) {
      global.__tcDone = true;
      setTimeout(async () => {
        logLine(`[tune] 表 ${Object.keys(TUNE_DEFS).length} 项，earGain 默认=${tune("earGain")}`);
        settings.tuning = settings.tuning || {};
        const old = settings.tuning.earDuckMul;
        settings.tuning.earDuckMul = 3.4;
        logLine(`[tune] 改成 3.4 → tune()=${tune("earDuckMul")}`);
        applyTuneLive();
        setTimeout(async () => {
          try {
            const r = await win.webContents.executeJavaScript("JSON.stringify(window.__dbEarCfg||null)", true);
            logLine(`[tune] 页面收到 ${r}`);
          } catch (e) {
            logLine(`[tune] 回读失败 ${(e && e.message) || e}`);
          }
          settings.tuning.earDuckMul = 99;
          logLine(`[tune] 越界 99 → tune()=${tune("earDuckMul")}（应回默认 2.2）`);
          if (old === undefined) delete settings.tuning.earDuckMul;
          else settings.tuning.earDuckMul = old;
          saveSettings();
          applyTuneLive();
          logLine("[tune] 已还原");
        }, 1500);
      }, 12000);
    }

    // 自检：办公成稿链路 —— office.py 在 app 目录里能不能被叫起来，四种输出各来一份
    if (process.argv.includes("--office-check") && !global.__ocDone) {
      global.__ocDone = true;
      setTimeout(async () => {
        const py = settings.pyExe || "";
        const script = path.join(__dirname, "office.py");
        logLine(`[office] py=${py} py存在=${fs.existsSync(py)} office.py存在=${fs.existsSync(script)}`);
        const runs = [
          [
            "docx",
            {
              title: "自检文档",
              subtitle: "office-check",
              blocks: [
                { type: "h1", text: "一、能写" },
                { type: "p", text: "这段是自检写进去的，用来确认中文字体与段落间距。" },
                { type: "bullets", items: ["标题", "正文", "表格"] },
                { type: "table", header: ["项", "值"], rows: [["docx", "ok"], ["字体", "微软雅黑"]] },
              ],
            },
          ],
          [
            "xlsx",
            { sheets: [{ name: "自检", header: ["项", "值"], rows: [["xlsx", "ok"], ["列宽", "自适应"]] }] },
          ],
          [
            "pptx",
            { title: "自检", subtitle: "office-check", blocks: [{ type: "h1", text: "一、能写" }, { type: "bullets", items: ["封面", "分页"] }] },
          ],
        ];
        for (const [cmd, spec] of runs) {
          try {
            const r = await work.officeCheck(cmd, spec);
            logLine(`[office] ${cmd} -> ${r.out ? "OK " + r.out : "FAIL " + (r.e || "")}`);
          } catch (e) {
            logLine(`[office] ${cmd} -> 抛错 ${e && e.message}`);
          }
        }
        try {
          const seed = path.join(LOG_DIR, "office-check.pdf");
          if (!fs.existsSync(seed)) {
            logLine(`[office] pdf-text 跳过：没有 ${seed}`);
          } else {
            const r2 = await work.officeCheck("pdf-text", null, seed);
            logLine(`[office] pdf-text -> ${r2.out ? "OK " + r2.out : "FAIL " + (r2.e || "")}`);
          }
        } catch (e) {
          logLine(`[office] pdf-text -> 抛错 ${e && e.message}`);
        }
      }, 12000);
    }

    // 自检：第二个底座窗的代价（五角色平级的第一块地基）
    //   DoubaoPet.exe --multi-probe
    // 真正要回答三个问题，不靠猜：
    //   1) 后端会不会给第二个 client 再加载一份 ASR / TTS（VAD 很轻，重引擎才是内存炸弹）
    //   2) Electron 再渲一个底座页面要吃多少内存
    //   3) 两个窗是不是共享 localStorage（决定麦克风开关能不能按角色各存一份）
    if (process.argv.includes("--multi-probe") && !global.__mp2Done) {
      global.__mp2Done = true;
      const mpFile = path.join(LOG_DIR, "multi-probe.txt");
      try {
        fs.writeFileSync(mpFile, "", "utf8");
      } catch (_) {}
      const mpd = (s) => {
        try {
          fs.appendFileSync(mpFile, "[" + new Date().toISOString() + "] " + s + "\n", "utf8");
        } catch (_) {}
        logLine("[multi] " + s);
      };
      const mpw = (ms) => new Promise((r) => setTimeout(r, ms));
      const memSnap = () => {
        try {
          return app
            .getAppMetrics()
            .map((m) => {
              const mb = Math.round(((m.memory && m.memory.workingSetSize) || 0) / 1024);
              return m.type + "#" + m.pid + "=" + mb + "MB";
            })
            .join(" | ");
        } catch (e) {
          return "metrics-err " + e.message;
        }
      };
      const beCount = (word) => {
        try {
          const p = path.join(LOG_DIR, "backend.log");
          if (!fs.existsSync(p)) return -1;
          const txt = fs.readFileSync(p, "utf8");
          const m = txt.match(new RegExp(word, "g"));
          return m ? m.length : 0;
        } catch (_) {
          return -1;
        }
      };
      const beSum = (tag) =>
        mpd(
          tag +
            " 后端计数 ASR=" +
            beCount("Initializing ASR") +
            " TTS=" +
            beCount("Initializing TTS") +
            " Agent=" +
            beCount("Initializing Agent")
        );
      setTimeout(async () => {
        mpd("=== 单窗基线 ===");
        mpd("A 内存 " + memSnap());
        beSum("A");
        let w2 = null;
        try {
          w2 = new BrowserWindow({
            x: 24,
            y: 24,
            width: 380,
            height: 520,
            frame: false,
            transparent: true,
            backgroundColor: "#00000000",
            show: true,
            skipTaskbar: true,
            resizable: false,
            title: "probe2",
            webPreferences: {
              preload: path.join(__dirname, "preload.js"),
              contextIsolation: true,
              nodeIntegration: false,
              backgroundThrottling: false,
              autoplayPolicy: "no-user-gesture-required",
            },
          });
          w2.loadURL(APP_URL);
          mpd("B 第二窗已发起 loadURL");
        } catch (e) {
          mpd("B 第二窗创建失败 " + (e && e.message));
        }
        await mpw(22000);
        if (w2 && !w2.isDestroyed()) {
          mpd("=== 两窗并存 ===");
          mpd("C 内存 " + memSnap());
          beSum("C");
          try {
            const r = await w2.webContents.executeJavaScript(
              "JSON.stringify({title:document.title,lsMic:(function(){try{return localStorage.getItem('micOn')}catch(e){return 'ERR'}})(),vad:!!window.__dbVadOn,wsSent:(function(){try{return window.__dbWsSent?Object.keys(window.__dbWsSent).join(','):'none'}catch(e){return 'ERR'}})(),canvas:document.querySelectorAll('canvas').length})",
              true
            );
            mpd("C 第二窗页面 " + r);
          } catch (e) {
            mpd("C 第二窗采样失败 " + (e && e.message));
          }
          try {
            const r1 = await win.webContents.executeJavaScript(
              "JSON.stringify({lsMic:(function(){try{return localStorage.getItem('micOn')}catch(e){return 'ERR'}})(),vad:!!window.__dbVadOn})",
              true
            );
            mpd("C 主窗页面 " + r1);
          } catch (e) {
            mpd("C 主窗采样失败 " + (e && e.message));
          }
          w2.destroy();
          mpd("D 第二窗已销毁");
        }
        await mpw(8000);
        mpd("=== 回到单窗 ===");
        mpd("E 内存 " + memSnap());
        beSum("E");
        mpd("结束");
      }, 45000);
    }

    // 自检：麦克风原始电平（绕开底座 VAD 与我们的耳朵，直接量 getUserMedia 的流）
    //   DoubaoPet.exe --mic-raw
    // 目的只有一个：确定「麦里到底有没有人声」。
    //   总峰值 > 0.05 → 麦没问题，问题在 VAD 阈值/接线
    //   总峰值 < 0.02 → 设备选错 / 系统静音 / 被驱动或独占吃掉
    // 顺便把 enumerateDevices 的设备清单和实际用的那个标出来（戴了耳机却说没声，多半就是选错设备）。
    if (process.argv.includes("--mic-raw") && !global.__mrDone) {
      global.__mrDone = true;
      const mrFile = path.join(LOG_DIR, "mic-raw.txt");
      try { fs.writeFileSync(mrFile, "", "utf8"); } catch (_) {}
      const mrd = (s) => {
        try { fs.appendFileSync(mrFile, `[${new Date().toISOString()}] ${s}\n`, "utf8"); } catch (_) {}
        logLine("[micraw] " + s);
      };
      const mrw = (ms) => new Promise((r) => setTimeout(r, ms));
      setTimeout(async () => {
        try {
          await micApply(false);
          await mrw(1200);
          const devs = await win.webContents.executeJavaScript(
            `(async()=>{const ds=await navigator.mediaDevices.enumerateDevices();
              return JSON.stringify(ds.filter(d=>d.kind==='audioinput').map(d=>({id:(d.deviceId||'').slice(0,8),label:d.label})));})()`,
            true
          );
          mrd("A 输入设备清单 " + devs);
        } catch (e) {
          mrd("A 列设备失败 " + (e && e.message));
        }
        try {
          const r = await win.webContents.executeJavaScript(
            `(async()=>{
              const AC = window.AudioContext || window.webkitAudioContext;
              let st, ctx, an;
              try {
                st = await navigator.mediaDevices.getUserMedia({audio:{echoCancellation:false,noiseSuppression:false,autoGainControl:false}});
              } catch (e) { return 'gum-err:' + (e && e.message); }
              const tk = st.getAudioTracks()[0];
              const s = tk.getSettings ? tk.getSettings() : {};
              ctx = new AC();
              an = ctx.createAnalyser(); an.fftSize = 1024;
              ctx.createMediaStreamSource(st).connect(an);
              const buf = new Uint8Array(an.fftSize);
              let mx = 0, sum = 0, n = 0, hitAt = 0;
              const t0 = Date.now();
              while (Date.now() - t0 < 90000) {
                await new Promise(r=>setTimeout(r,120));
                an.getByteTimeDomainData(buf);
                let q = 0;
                for (let i=0;i<buf.length;i++){ const v=(buf[i]-128)/128; q += v*v; }
                const rms = Math.sqrt(q/buf.length);
                mx = Math.max(mx, rms); sum += rms; n++;
                if (rms > 0.02 && !hitAt) hitAt = Date.now() - t0;
              }
              st.getTracks().forEach(t=>{try{t.stop()}catch(e){}});
              try{ ctx.close(); }catch(e){}
              return JSON.stringify({label:(s.label||'').slice(0,48), deviceId:(s.deviceId||'').slice(0,8), rate:s.sampleRate, ch:s.channelCount, max:+mx.toFixed(4), avg:+(sum/Math.max(1,n)).toFixed(4), ctx:ctx.state, firstHitMs:hitAt});
            })()`,
            true
          );
          mrd("B 90 秒原始电平 " + r);
          mrd("判断：max>0.05 麦正常；<0.02 说明流里没有人声");
        } catch (e) {
          mrd("B 测量失败 " + (e && e.message));
        }
        mrd("结束");
      }, 8000);
    }

    // 自检：麦克风到底有没有声音进去
    //   DoubaoPet.exe --ear-level
    // 开麦后连续 20 秒采样实时电平，量出「最小/最大/平均」。
    // 这条专治「界面亮着在听、对着麦喊了半天状态不动」：
    //   峰值 < 0.02 → 麦里几乎没声音（设备选错 / 系统音量 0 / 被别的程序占着）
    //   峰值 > 0.05 但状态不动 → 有声音，问题在阈值或状态机接线
    if (process.argv.includes("--ear-level") && !global.__elDone) {
      global.__elDone = true;
      const elFile = path.join(LOG_DIR, "ear-level.txt");
      try { fs.writeFileSync(elFile, "", "utf8"); } catch (_) {}
      const eld = (s) => {
        try { fs.appendFileSync(elFile, `[${new Date().toISOString()}] ${s}\n`, "utf8"); } catch (_) {}
        logLine("[earlv] " + s);
      };
      const elw = (ms) => new Promise((r) => setTimeout(r, ms));
      setTimeout(async () => {
        eld("A 开麦前 " + JSON.stringify(await micRead()));
        // 必须走 toggleVoice（= 用户点麦克风那条路）：它会先把 voiceLive 立起来，
        // 否则 onPageMic 会把这颗「没人要、自己亮起来的麦」按回去（上一轮就是这么白测的）。
        if (!voiceLive) toggleVoice();
        await elw(1200);
        // 必须自己把「耳朵」（页面里的音量分析器）拉起来再采样：
        // 上一轮忘了这一步，读到的 lv 全是 0 —— 那不是麦没声音，是分析器根本没启动。
        try {
          await win.webContents.executeJavaScript(
            "try{window.__dbEarPeak=0;window.__dbEarLevel=0}catch(e){};window.__dbEarStart&&window.__dbEarStart(),true",
            true
          );
          eld("A2 耳朵分析器已启动");
        } catch (e) {
          eld("A2 分析器启动失败 " + (e && e.message));
        }
        await elw(2600);
        eld("B 已开麦 + 分析器就绪。现在请对着麦大声说「喂喂喂 一二三」，采样 60 秒");
        let mx = 0, mn = 9, sum = 0, n = 0, heard = 0;
        for (let i = 0; i < 120; i++) {
          await elw(500);
          try {
            const r = await win.webContents.executeJavaScript(
              `JSON.stringify({lv:window.__dbEarLevel||0,pk:window.__dbEarPeak||0,h:window.__dbHeardAt||0,vad:!!window.__dbVadOn})`,
              true
            );
            const d = JSON.parse(r);
            mx = Math.max(mx, d.lv);
            mn = Math.min(mn, d.lv);
            sum += d.lv;
            n += 1;
            if (d.h) heard = d.h;
            if (i % 4 === 0) eld(`采样 ${i} lv=${Number(d.lv).toFixed(4)} 峰=${Number(d.pk).toFixed(4)} vad=${d.vad}`);
          } catch (e) {
            eld("采样失败 " + (e && e.message));
            break;
          }
        }
        eld(`C 结果 最小=${mn.toFixed(4)} 最大=${mx.toFixed(4)} 平均=${(sum / Math.max(1, n)).toFixed(4)} 听到时刻=${heard ? "有" : "没有"}`);
        eld("判断：峰值 <0.02 = 麦里几乎没声音；>0.05 说明有声音，问题在阈值/接线");
        await micApply(false);
        eld("D 已关麦");
      }, 38000);
    }

    // 自检：影子耳朵到底有没有真在听
    //   DoubaoPet.exe --ear-probe
    // 只看三件事：底座页连上没（后端 connection 涨）、VAD 起没起（__dbVadOn）、
    // 页面有没有往后端发 mic-audio-*（说话时）。耳朵跑起来后不回收，方便当场对着麦说话试。
    if (process.argv.includes("--ear-probe") && !global.__epDone) {
      global.__epDone = true;
      const epFile = path.join(LOG_DIR, "ear-probe.txt");
      try {
        fs.writeFileSync(epFile, "", "utf8");
      } catch (_) {}
      const epd = (s) => {
        try {
          fs.appendFileSync(epFile, "[" + new Date().toISOString() + "] " + s + "\n", "utf8");
        } catch (_) {}
        logLine("[ear] " + s);
      };
      const epw = (ms) => new Promise((r) => setTimeout(r, ms));
      const epCount = () => {
        try {
          const p = path.join(LOG_DIR, "backend.log");
          if (!fs.existsSync(p)) return -1;
          const m = fs.readFileSync(p, "utf8").match(/Connection established/g);
          return m ? m.length : 0;
        } catch (_) {
          return -1;
        }
      };
      setTimeout(async () => {
        epd("A 开耳朵前 connection=" + epCount());
        // 先量主窗：如果主窗自己都没有 VAD / 没有 mic-audio-*，那就不是「耳朵特殊」的问题，
        // 而是底座 VAD 在这套壳里从来就没起过 —— 两条线要分开看。
        try {
          const m = await win.webContents.executeJavaScript(
            `JSON.stringify({vad:!!window.__dbVadOn, voiceOn:window.__dbVoiceOn===true, lsMic:(function(){try{return localStorage.getItem('micOn')}catch(e){return 'E'}})(), sent:(function(){try{return Object.keys(window.__dbWsSent||{}).join(',')}catch(e){return 'E'}})(), ear:(function(){try{return typeof window.__dbEarStart}catch(e){return 'E'}})()})`,
            true
          );
          epd("A1 主窗 " + m);
        } catch (e) {
          epd("A1 主窗 采样失败 " + (e && e.message));
        }
        createShadowEar("doubao", { mic: true });
        await epw(9000);
        epd("B 9s " + JSON.stringify(await earState("doubao")));
        await epw(8000);
        epd("C 17s " + JSON.stringify(await earState("doubao")));
        epd("C2 设备自检 " + JSON.stringify(await earDiag("doubao")));
        epd("D connection=" + epCount() + "（比 A 多 1 才说明真的连上了）");
        epd("结束：耳朵留着不回收，现在对它说话，看 shell.log 里 [ws] 的 mic-audio-data / mic-audio-end");
      }, 38000);
    }

    // 自检：一扇「完整角色窗」到底能不能立起来（多角色平级第 1 批）
    //   DoubaoPet.exe --persona-probe
    // 验四件事：① 后端多出一个 client ② 立绘是这个人 ③ 存储确实独立 ④ 状态条在
    if (process.argv.includes("--persona-probe") && !global.__ppDone) {
      global.__ppDone = true;
      const ppFile = path.join(LOG_DIR, "persona-probe.txt");
      try {
        fs.writeFileSync(ppFile, "", "utf8");
      } catch (_) {}
      const ppd = (s) => {
        try {
          fs.appendFileSync(ppFile, "[" + new Date().toISOString() + "] " + s + "\n", "utf8");
        } catch (_) {}
        logLine("[persona] " + s);
      };
      const ppw = (ms) => new Promise((r) => setTimeout(r, ms));
      const ppCount = (word) => {
        try {
          const p = path.join(LOG_DIR, "backend.log");
          if (!fs.existsSync(p)) return -1;
          const txt = fs.readFileSync(p, "utf8");
          const m = txt.match(new RegExp(word, "g"));
          return m ? m.length : 0;
        } catch (_) {
          return -1;
        }
      };
      setTimeout(async () => {
        const c0 = ppCount("Connection established");
        ppd("A 开窗前 后端 connection=" + c0);
        const w = createBasePersonaWindow("doubao");
        if (!w) {
          ppd("A 窗没建起来，中止");
          return;
        }
        await ppw(24000);
        ppd("B 后端 connection=" + ppCount("Connection established"));
        try {
          const r = await w.webContents.executeJavaScript(
            `JSON.stringify({
              title: document.title,
              body: (document.body.className || '').slice(0, 120),
              girl: window.__dbGirl ? window.__dbGirl.version() : 'none',
              girlBox: (function(){var e=document.getElementById('db-girl');if(!e)return null;var b=e.getBoundingClientRect();return [Math.round(b.left),Math.round(b.top),Math.round(b.width),Math.round(b.height)]})(),
              tag: (function(){var e=document.getElementById('db-mictag');return e?String(e.textContent||'')+'|'+(e.className||''):'none'})(),
              lsMic: (function(){try{return localStorage.getItem('micOn')}catch(e){return 'ERR'}})(),
              canvases: document.querySelectorAll('canvas').length,
              bodyBg: getComputedStyle(document.body).backgroundColor,
              sheets: document.styleSheets.length,
              petCss: !!document.getElementById('db-pet-css'),
              wsSent: (function(){try{return window.__dbWsSent?Object.keys(window.__dbWsSent).join(','):'none'}catch(e){return 'ERR'}})()
            })`,
            true
          );
          ppd("C 角色窗 " + r);
        } catch (e) {
          ppd("C 采样失败 " + (e && e.message));
        }
        // 存储隔离实证：在角色窗写一个键，回主窗读；读到值就说明 partition 没生效
        try {
          await w.webContents.executeJavaScript(
            "try{localStorage.setItem('__petProbe','doubao')}catch(e){} true",
            true
          );
          const iso = await win.webContents.executeJavaScript(
            "(function(){try{return String(localStorage.getItem('__petProbe'))}catch(e){return 'ERR'}})()",
            true
          );
          ppd("C2 隔离 主窗读角色窗的键=" + iso + "（null 才算隔离成功）");
        } catch (e) {
          ppd("C2 隔离测试失败 " + (e && e.message));
        }
        // 截一张，别只看 JSON：底座原生 UI 有没有露出来、立绘站位对不对，图上一眼就知道
        try {
          const img = await w.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "persona-doubao.png"), img.toPNG());
          ppd("C3 截图 logs\\persona-doubao.png");
        } catch (e) {
          ppd("C3 截图失败 " + (e && e.message));
        }
        // 主窗也截一张：两扇窗跑同一套注入，长什么样不一致，就是注入有差别
        try {
          const im2 = await win.webContents.capturePage();
          fs.writeFileSync(path.join(LOG_DIR, "persona-main.png"), im2.toPNG());
          ppd("C4 主窗截图 logs\\persona-main.png");
        } catch (e) {
          ppd("C4 主窗截图失败 " + (e && e.message));
        }
        // 角色窗里"还看得见的文字"全列出来：原生 UI 到底哪几块在露，一目了然
        try {
          const vis = await w.webContents.executeJavaScript(
            `(function(){
              var out=[];
              var all=document.querySelectorAll('body *');
              for(var i=0;i<all.length;i++){
                var e=all[i];
                if(e.children.length>0) continue;
                var r=e.getBoundingClientRect();
                if(r.width<8||r.height<8) continue;
                var cs=getComputedStyle(e);
                if(cs.display==='none'||cs.visibility==='hidden'||cs.opacity==='0') continue;
                var t=(e.textContent||'').replace(/\\s+/g,' ').trim().slice(0,20);
                if(!t) continue;
                out.push(e.tagName.toLowerCase()+'|'+(e.className||'').toString().slice(0,32)+'|'+Math.round(r.left)+','+Math.round(r.top)+' '+Math.round(r.width)+'x'+Math.round(r.height)+'|'+t);
                if(out.length>=30) break;
              }
              return JSON.stringify(out);
            })()`,
            true
          );
          ppd("C5 可见文字 " + vis);
        } catch (e) {
          ppd("C5 列可见元素失败 " + (e && e.message));
        }
        try {
          const r1 = await win.webContents.executeJavaScript(
            "JSON.stringify({girl:window.__dbGirl?window.__dbGirl.version():'none',lsMic:(function(){try{return localStorage.getItem('micOn')}catch(e){return 'ERR'}})(),body:(document.body.className||'').slice(0,200),rootKids:(function(){var r=document.getElementById('root');return r?r.children.length:-1})(),vis:(function(){var out=[];var all=document.querySelectorAll('body *');for(var i=0;i<all.length;i++){var e=all[i];if(e.children.length>0)continue;var b=e.getBoundingClientRect();if(b.width<8||b.height<8)continue;var cs=getComputedStyle(e);if(cs.display==='none'||cs.visibility==='hidden'||cs.opacity==='0')continue;var t=(e.textContent||'').replace(/\\s+/g,' ').trim().slice(0,18);if(!t)continue;out.push(e.tagName.toLowerCase()+'|'+(e.className||'').toString().slice(0,30)+'|'+t);if(out.length>=15)break;}return out})()})",
            true
          );
          ppd("C 主窗 " + r1);
        } catch (e) {
          ppd("C 主窗采样失败 " + (e && e.message));
        }
        w.destroy();
        ppd("D 已销毁角色窗");
        await ppw(4000);
        ppd("E 后端 connection=" + ppCount("Connection established") + " 结束");
      }, 42000);
    }

    // 自检：麦克风开关 ↔「在听」小标 ↔ 状态胶囊 三方一致性
    //   DoubaoPet.exe --mic-probe
    // 不点界面：直接调 toggleVoice()（跟点菜单麦克风完全同一条路，含 toast），
    // 开 8 秒再关，每步把页面里的真实状态记成 [micprobe] 行。
    if (process.argv.includes("--mic-probe") && !global.__mpDone) {
      global.__mpDone = true;
      const samp = async (tag) => {
        try {
          const js = `JSON.stringify({
            real: window.__dbMicReal === true,
            voiceOn: window.__dbVoiceOn === true,
            micOn: (function(){try{return localStorage.getItem('micOn')}catch(e){return 'ERR'}})(),
            vad: !!window.__dbVadOn,
            tagShow: (function(){var e=document.getElementById('db-mictag');return !!e&&e.classList.contains('show')})(),
            tagText: (function(){var e=document.getElementById('db-mictag');return e?String(e.textContent||''):''})(),
            state: window.__dbState || ''
          })`;
          const r = await win.webContents.executeJavaScript(js, true);
          logLine(`[micprobe] ${tag} 意图=${voiceLive ? "开" : "关"} ${r}`);
        } catch (e) {
          logLine(`[micprobe] ${tag} 采样失败 ${e && e.message}`);
        }
      };
      const mwait = (ms) => new Promise((r) => setTimeout(r, ms));
      setTimeout(async () => {
        await samp("A-开麦前");
        toggleVoice();
        await mwait(1600);
        await samp("B-刚开麦");
        await mwait(13000);
        await samp("C-开麦稳定后");
        toggleVoice();
        await mwait(2200);
        await samp("D-刚关麦");
        await mwait(4000);
        await samp("E-关麦稳定后");
        logLine("[micprobe] 结束（结束时麦克风=关）");
      }, 95000);
    }

    // 自检：状态气泡只有一层框 + 动效按状态切换
    //   DoubaoPet.exe --bubble-check
    // 量三件事：外层和内层的高度是否贴合（以前内层 36px 溢在外层 28px 外面 = 两个框）、
    // 内层背景是否被清掉、四个状态的 ::before 动画名是否各不相同。
    if (process.argv.includes("--bubble-check") && !global.__bcDone) {
      global.__bcDone = true;
      // 结果同时落 logs\bubble-check.txt：日志通道偶尔被文件句柄拖住，
      // 单靠 shell.log 会查不到自检结果（2026-12-25 就踩过一次）。
      const bcFile = path.join(LOG_DIR, "bubble-check.txt");
      try { fs.writeFileSync(bcFile, "", "utf8"); } catch (_) {}
      const bdump = (s) => {
        try { fs.appendFileSync(bcFile, `[${new Date().toISOString()}] ${s}\n`, "utf8"); } catch (_) {}
        logLine(`[bubble] ${s}`);
      };
      const bwait = (ms) => new Promise((r) => setTimeout(r, ms));
      // 2026-12-25 夜：状态点已并入脚下的状态条，这里改量 #db-mictag：
      // 四态各自的颜色/点动画是否不同、面板模式下是否真的不显示、旧节点有没有残留。
      const probeForced = async (tag, state) => {
        try {
          // 先锁状态，等过渡走完（color/border 有 0.25s 过渡）再读，
          // 否则读到的还是上一态的颜色，看着像样式没切。
          await win.webContents.executeJavaScript(
            `(function(){window.__dbDemoHold=${state ? `'${state}'` : `''`};window.__dbStatus&&window.__dbStatus();})()`
          );
          await new Promise((r) => setTimeout(r, 400));
          const js = `JSON.stringify((function(){
            var o = document.getElementById('db-mictag');
            if (!o) return { none: true };
            var cs = getComputedStyle(o);
            var dot = getComputedStyle(o, '::before');
            var b = o.getBoundingClientRect();
            var old = document.getElementById('db-state');
            return {
              text: String(o.textContent||''),
              show: o.classList.contains('show'),
              s: o.getAttribute('data-s') || '',
              rect: [Math.round(b.left),Math.round(b.top),Math.round(b.width),Math.round(b.height)],
              display: cs.display,
              color: cs.color,
              border: cs.borderTopColor,
              dotAnim: dot.animationName,
              dotBg: dot.backgroundColor,
              stateNode: old ? 'still-there' : 'gone',
              legacy: (function(){var l=document.querySelector('.css-1ft5twu');return l?getComputedStyle(l).display:'none';})(),
              mode: document.body.className
            };
          })())`;
          const r = await win.webContents.executeJavaScript(js, true);
          bdump(`${tag} ${r}`);
        } catch (e) {
          bdump(`${tag} 采样失败 ${e && e.message}`);
        }
      };
      setTimeout(async () => {
        await probeForced("A-原样", null);
        for (const s of ["link", "listen", "think", "speak", "heard"]) {
          await probeForced("B-" + s, s);
        }
        // 再抓照片：桌宠里四态各一张，切到完整面板再抓一张证明面板里没有这条
        try {
          for (const s of ["link", "listen", "think", "speak"]) {
            await win.webContents.executeJavaScript(
              `(function(){window.__dbDemoHold='${s}';window.__dbDemoText='';})()`
            );
            if (win.webContents.executeJavaScript) {
              await win.webContents.executeJavaScript(`window.__dbStatus && window.__dbStatus();`);
            }
            await new Promise((r) => setTimeout(r, 450));
            fs.writeFileSync(path.join(LOG_DIR, `status-${s}.png`), (await win.webContents.capturePage()).toPNG());
            bdump(`截图 status-${s}.png`);
          }
          await win.webContents.executeJavaScript(`(function(){window.__dbDemoHold='';window.__dbDemoText='';})()`);
          // 切完整面板：状态条应该整条不显示
          switchMode("window");
          await new Promise((r) => setTimeout(r, 900));
          await probeForced("C-面板", null);
          fs.writeFileSync(path.join(LOG_DIR, "status-panel.png"), (await win.webContents.capturePage()).toPNG());
          bdump("截图 status-panel.png");
          switchMode("pet");
          await new Promise((r) => setTimeout(r, 700));
          await probeForced("D-回桌宠", null);
        } catch (e) {
          bdump(`截图失败 ${e && e.message}`);
        }
        bdump("结束");
      }, 24000);
    }

    if (process.argv.includes("--stage-doubao") && !global.__sdDone) {
      global.__sdDone = true;
      try {
        if (getTroupe().indexOf("doubao") < 0) toggleTroupe("doubao");
        logLine("[selftest] 豆包已上场（气泡落位自检）");
      } catch (e) {
        logLine(`[selftest] 上场豆包失败 ${e && e.message}`);
      }
    }

    // 自检：完整对话链路走一遍 —— 走客户端 / 抓回复 / 气泡 / 本地念。
    //   DoubaoPet.exe --chat-selftest "星澜，今天星期几？|豆包，今天星期几？"
    // 用 | 分隔可连测几个人格；不点界面，结果全落 logs\chat-selftest.txt，无人值守也能验收。
    if (process.argv.includes("--chat-selftest") && !global.__csDone) {
      global.__csDone = true;
      const i = process.argv.indexOf("--chat-selftest");
      // 不带句子（或写 auto）就从 logs\chat-selftest-in.txt 读：绕开命令行传中文的编码坑
      let raw = String(process.argv[i + 1] || "").trim();
      if (!raw || raw === "auto") {
        try {
          raw = String(fs.readFileSync(path.join(LOG_DIR, "chat-selftest-in.txt"), "utf8") || "").trim();
        } catch (_) {}
      }
      if (!raw) raw = "豆包，今天星期几？";
      const lines = raw.split("|").map((s) => s.trim()).filter(Boolean);
      const outFile = path.join(LOG_DIR, "chat-selftest.txt");
      const dump = (tag, extra) => {
        try {
          fs.appendFileSync(
            outFile,
            `[${new Date().toISOString()}] ${tag} ${extra || ""}\n`,
            "utf8"
          );
        } catch (_) {}
      };
      try { fs.writeFileSync(outFile, "", "utf8"); } catch (_) {}
      // 边等边看状态：每 1.2 秒记一次 #db-state 的状态字与文案，
      // 用来回答「走慢模型时状态机是什么体验」——卡不卡、有没有一直在动。
      const sampleStates = async (n) => {
        for (let k = 0; k < n; k += 1) {
          try {
            const r = await win.webContents.executeJavaScript(
              `(function(){var o=document.getElementById('db-state');if(!o)return 'none';var t=o.querySelector('.t');var d=o.querySelector('.d');return (o.getAttribute('data-s')||'-')+'|'+(t?t.textContent:'')+'|'+(o.classList.contains('show')?'show':'hide')+'|'+(d?getComputedStyle(d).animationName:'-');})()`
            );
            dump("state+" + k * 1200 + "ms", r);
          } catch (_) {}
          await new Promise((r) => setTimeout(r, 1200));
        }
      };
      const askOne = async (line) => {
        dump("route", line + " workspace=" + (settings.workspaceId || "?") + " relay=" + (settings.relayToClient !== false));
        logLine(`[selftest] 对话自检：${line}`);
        const sampling = sampleStates(30);
        try {
          await routeUserText(line);
        } catch (e) {
          dump("route-fail", (e && e.message) || String(e));
        }
        try {
          fs.writeFileSync(path.join(LOG_DIR, "chat-state.png"), (await win.webContents.capturePage()).toPNG());
          dump("shot", "chat-state.png");
        } catch (_) {}
        await sampling;
      };
      setTimeout(async () => {
        for (let k = 0; k < lines.length; k += 1) {
          await askOne(lines[k]);
          if (k < lines.length - 1) await new Promise((r) => setTimeout(r, 32000));
        }
        // 留够时间抓回复，再把「这几轮记进了什么」写出来：有 ai 那一轮就说明整条链通了
        setTimeout(() => {
          let turns = [];
          try { turns = memory.recentTurns ? memory.recentTurns(8) : []; } catch (_) {}
          dump("turns", JSON.stringify(turns).slice(0, 900));
          logLine(`[selftest] 对话自检结束，见 logs/chat-selftest.txt`);
        }, 30000);
      }, 12000);
    }

    // 自检：本地意图识别逐条过一遍（不真执行，只看她认不认得出）
    if (process.argv.includes("--intent-selftest") && !global.__itDone) {
      global.__itDone = true;
      setTimeout(async () => {
        const cases = [
          "挥挥手",
          "点个头",
          "转个圈",
          "记住我喜欢深色主题",
          "我叫蒋锦涛",
          "你还记得我什么",
          "我们亲密度多少了",
          "帮我改一下 main.js",
          "帮我做个迷宫游戏",
          "打开豆包",
          "别说了",
          "今天星期几",
        ];
        const out = [];
        for (const c of cases) {
          try {
            const r = await petIntent(c, { dry: true });
            out.push(c + "  =>  " + JSON.stringify(r).slice(0, 160));
          } catch (e) {
            out.push(c + "  =>  ERR " + (e && e.message));
          }
        }
        logLine("[intent-test]\n" + out.join("\n"));
      }, 4000);
    }

    if (process.argv.includes("--panel-shot") && !global.__panelShot) {
      global.__panelShot = true;
      setTimeout(() => {
        try {
          // 完整面板是真全屏版式：先把窗口铺到工作区，再看版式才准
          if (win && !win.isDestroyed()) {
            const wa = screen.getPrimaryDisplay().workArea;
            win.setBounds({ x: wa.x, y: wa.y, width: wa.width, height: wa.height });
          }
          sendMode("window");
          logLine("[panel] 已切完整面板");
        } catch (e) {
          logLine(`[panel] 切失败 ${e && e.message}`);
        }
      }, 18000);
      setTimeout(async () => {
        try {
          if (!win || win.isDestroyed()) return;
          fs.writeFileSync(path.join(LOG_DIR, "panel-split.png"), (await win.webContents.capturePage()).toPNG());
          const info = await win.webContents.executeJavaScript(
            `(function(){
              var s = document.getElementById('db-side');
              var f = document.querySelector('.css-5ksl0p');
              var g = document.getElementById('db-girl');
              var inp = document.querySelector('.css-agdotf');
              var r = function(e){ if(!e) return '-'; var b=e.getBoundingClientRect();
                return [Math.round(b.left),Math.round(b.top),Math.round(b.width),Math.round(b.height)].join(','); };
              return 'side=' + r(s) + ' | chatCol=' + r(f) + ' | girl=' + r(g) + ' | input=' + r(inp) +
                ' | sideShown=' + (s ? getComputedStyle(s).display : '-') +
                ' | noticeGone=' + (document.documentElement.dataset.dbNoticeGone === '1' ? 1 : 0) +
                ' | body=' + (document.body.className || '').slice(0, 60);
            })()`,
            true
          );
          logLine("[panel] " + info);
          // 全页扫一遍：谁身上有背景图、占多大。用来定位"底部黑带"上面那张夜景到底挂在哪一层
          const bgScan = await win.webContents.executeJavaScript(
            `(function(){
              var out=[];
              document.querySelectorAll('body *').forEach(function(el){
                if (!el || el.id === 'db-side') return;
                var cs=getComputedStyle(el);
                var bi=cs.backgroundImage;
                if (!bi || bi==='none' || bi.indexOf('url(')<0) return;
                var b=el.getBoundingClientRect();
                if (b.width<300 || b.height<300) return;
                out.push((el.tagName+'.'+String(el.className||'').split(' ').slice(0,2).join('.'))+
                  ' rect='+[Math.round(b.left),Math.round(b.top),Math.round(b.width),Math.round(b.height)].join(',')+
                  ' size='+cs.backgroundSize+' pos='+cs.backgroundPosition+
                  ' url='+bi.slice(0,90));
              });
              return out.slice(0,8).join(' || ') || 'none';
            })()`,
            true
          );
          const imgScan = await win.webContents.executeJavaScript(
            `(function(){
              var out=[];
              document.querySelectorAll('img,canvas,video').forEach(function(el){
                var b=el.getBoundingClientRect();
                if (b.width<300 || b.height<250) return;
                out.push((el.tagName+'#'+(el.id||'')+'.'+String(el.className||'').split(' ').slice(0,2).join('.'))+
                  ' rect='+[Math.round(b.left),Math.round(b.top),Math.round(b.width),Math.round(b.height)].join(',')+
                  ' src='+String(el.currentSrc||el.src||'').slice(-70));
              });
              return out.slice(0,10).join(' || ') || 'none';
            })()`,
            true
          );
          logLine("[panel-bg] " + bgScan);
          logLine("[panel-img] " + imgScan);
          // 底部那条灰带的真身：从输入框往外爬祖先，把带底色的都点名
          const chain = await win.webContents.executeJavaScript(
            `(function(){
              var out=[];
              var el=document.querySelector('.css-agdotf');
              var d=0;
              while(el && d<9){
                var cs=getComputedStyle(el);
                var b=el.getBoundingClientRect();
                out.push(d+':'+(el.tagName+'.'+(el.className||'').toString().split(' ').slice(0,2).join('.'))+
                  ' bg='+cs.backgroundColor+' img='+cs.backgroundImage.slice(0,40)+
                  ' rect='+[Math.round(b.left),Math.round(b.top),Math.round(b.width),Math.round(b.height)].join(','));
                el=el.parentElement; d++;
              }
              return out.join(' || ');
            })()`,
            true
          );
          logLine("[panel-chain] " + chain);
          // 黑带到底藏在哪：是 shadow、iframe，还是被拆成多个 span
          const band = await win.webContents.executeJavaScript(
            `(function(){
              var RE=/新\\s*对\\s*话\\s*已\\s*开\\s*始/;
              var hits=[], frames=document.querySelectorAll('iframe').length;
              function walk(root, deep){
                var kids = root.querySelectorAll ? root.querySelectorAll('*') : [];
                for (var i=0;i<kids.length;i++){
                  var el=kids[i];
                  var t=(el.textContent||'');
                  if (t.length<=80 && RE.test(t)){
                    var b=el.getBoundingClientRect();
                    hits.push((deep?'shadow:':'dom:')+el.tagName+'.'+String(el.className||'').slice(0,40)+
                      ' rect='+[Math.round(b.left),Math.round(b.top),Math.round(b.width),Math.round(b.height)].join(',')+
                      ' bg='+getComputedStyle(el).backgroundColor);
                  }
                  if (el.shadowRoot) walk(el.shadowRoot, true);
                }
              }
              walk(document.body, false);
              return 'frames='+frames+' hits='+hits.length+' :: '+hits.slice(0,6).join(' || ');
            })()`,
            true
          );
          logLine("[panel-band] " + band);
        } catch (e) {
          logLine(`[panel] 失败 ${e && e.message}`);
        }
      }, 24000);
    }

    tray = new Tray(trayImage());
    refreshTray();
    // 托盘左键 = 召唤桌宠：隐藏就显示，还是完整面板就先切回桌宠，已经是桌宠才收起
    tray.on("click", () => {
      // 窗口万一被销毁过（以前点面板的 × 会真销毁），这里把它重新拉起来，
      // 不能什么都不做——那样托盘看着还在跑，怎么点都不出来。
      if (!win || win.isDestroyed()) {
        try {
          createWindow();
        } catch (e) {
          logLine(`[tray] 重建窗口失败 ${e && e.message}`);
          return;
        }
        if (settings.mode !== "pet") switchMode("pet");
        win.show();
        return;
      }
      if (!win.isVisible() || win.isMinimized()) {
        if (settings.mode !== "pet") switchMode("pet");
        else restorePetBounds();
        try {
          if (win.isMinimized()) win.restore();
        } catch (_) {}
        win.show();
        win.setAlwaysOnTop(true, "screen-saver");
        return;
      }
      if (settings.mode !== "pet") {
        switchMode("pet");
        win.show();
        return;
      }
      win.hide();
    });

    globalShortcut.register("Alt+Q", () => toggleVoice());
    globalShortcut.register("Alt+W", () => applyClickThrough(!settings.clickThrough));
    globalShortcut.register("Alt+S", () => win && win.show());
    globalShortcut.register("Alt+E", () => sendInterrupt());
    // 穿透模式下右键可能漏到桌面，给一个确定可用的开菜单入口
    globalShortcut.register("Alt+M", () => openPetMenu({ x: 46, y: 46, src: "hotkey" }));
    globalShortcut.register("Alt+=", () => setPetScale(currentScale() * 1.1));
    globalShortcut.register("Alt+-", () => setPetScale(currentScale() / 1.1));
    // Alt+I 开/关底部文字输入框
    globalShortcut.register("Alt+I", () => setChatBar(settings.chatBar === false));
    // Alt+1..4 直接切工作台（同时换形象）
    WORKSPACE_IDS.forEach((id, i) => {
      globalShortcut.register(`Alt+${i + 1}`, () => {
        if (GIRL_IDS.indexOf(id) >= 0) {
          settings.girlVer = id;
          saveSettings();
          applyAvatar("girl");
        }
        openWorkspace(id);
      });
    });
  });

  app.on("window-all-closed", () => {
    // 关窗不退出，常驻托盘
  });

  app.on("before-quit", () => {
    global.__petQuitting = true;
    workQuitting = true;
    if (workWin && !workWin.isDestroyed()) {
      try {
        persistWorkBounds();
        workWin.destroy();
      } catch (_) {}
    }
    stopRightHook();
    // 开发用：--keep-backend 时不杀后端，方便快速重启外壳调试
    if (process.argv.includes("--keep-backend")) {
      logLine("--keep-backend：保留后端进程");
      return;
    }
    killBackend();
  });
  app.on("will-quit", () => {
    globalShortcut.unregisterAll();
    try {
      fs.unlinkSync(PID_FILE);
    } catch (_) {}
  });
}

