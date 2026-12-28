// ================================================================
// 干活模块（2026-12-25）
// 这里放三样东西：
//   1) 任务模型：谁接了活、干到哪一步、结果是什么，全程有据可查
//   2) 本地工具：找文件、读并摘要、改名、移动、复制、压缩、解压、写文档、
//      只读体检、跑脚本（带确认与黑名单）
//   3) 权限与工作锁：读/写/全部三档 + 同一时刻只允许一个人动文件
// 原则：
//   · 拿不准就不动，宁可出一份「任务包」交给人/客户端，也不硬猜
//   · 破坏性动作按备份策略走：重要的先留底（<盘>\_backup\<时间戳>\），不重要的直接删；策略可换
//   · C 盘永远只读；系统目录、程序目录永远不写
//   · 每一步都写日志，任务卡上实时能看到「在干嘛」
// ================================================================
const fs = require("fs");
const fsp = fs.promises;
const path = require("path");
const os = require("os");
const { spawn } = require("child_process");
const { clipboard, shell } = require("electron");

const STATE_LABEL = { queued: "排队", running: "在干", wait: "等你", done: "完成", fail: "没成" };
const PERM_LABEL = { read: "读", write: "写", all: "全部" };

// 本地工具清单：控制台「本地工具」页就是照这张表画的。
// id 必须与 plan() 返回的 tool 对齐，改工具名/触发说法只改这里。
// 每个工具都写清楚三件事：干什么、要什么入参、边界在哪。
// 入参（params）是给人看也是给模型看的：键 = 句子里的意思，need = 必须给，否则不猜。
// 边界（bounds）是这工具的硬边：能碰哪些目录、会不会写/删、多久超时、输出留多少。
const TOOL_META = [
  { id: "find", name: "找文件", group: "查找", risk: "read", args: "关键词（可带盘符）",
    params: { q: { t: "text", need: true, d: "关键词，空格分开算「都要包含」" } },
    bounds: { where: "只在工作根（E:/D:）里翻，跳过系统目录与 node_modules", io: "read", timeout: 9, out: "最多 12 条命中" },
    how: "「找/搜 + 文件/表格/照片…」" },
  { id: "read", name: "读并摘要", group: "查找", risk: "read", args: "文件路径",
    params: { path: { t: "path", need: true, d: "要读的文件" } },
    bounds: { where: "工作根内；C 盘与密钥文件不读", io: "read", timeout: 30, out: "摘要 8000 字内，原文进 products" },
    how: "「读一下 / 总结 + 一个路径」" },
  { id: "list", name: "列目录", group: "查找", risk: "read", args: "目录路径",
    params: { path: { t: "path", need: true, d: "要列哪一层" } },
    bounds: { where: "工作根内，不递归", io: "read", timeout: 10, out: "按改动时间前 80 项" },
    how: "「列一下 E:\\某目录 里有什么」" },
  { id: "diag", name: "只读体检", group: "查找", risk: "read", args: "无",
    params: {},
    bounds: { where: "只读系统信息（磁盘/内存/进程/自启/事件）", io: "read", timeout: 25, out: "一段体检报告" },
    how: "「体检 / 电脑卡 / 磁盘满 / 排障」" },
  { id: "pdftext", name: "抽 PDF 文字", group: "读取", risk: "read", args: "PDF 路径",
    params: { path: { t: "path", need: true, d: "PDF 文件" } },
    bounds: { where: "工作根内", io: "read", timeout: 40, out: "文字 4 万字内" },
    how: "「读这份 pdf / 抽成文字」" },
  { id: "write", name: "写一份文本", group: "写入", risk: "write", args: "文件名、目录（可选）",
    params: { name: { t: "text", need: true, d: "文件名（可不带后缀）" }, dir: { t: "path", need: false, d: "写到哪个目录，默认 products" } },
    bounds: { where: "工作根内（默认落 products）", io: "write", timeout: 10, out: "单文件，不覆盖已有同名（自动加序号）" },
    how: "「写一份 txt/说明/自检」" },
  { id: "codebase", name: "写多文件工程", group: "写入", risk: "write", args: "目录 + 文件清单（一次最多 20 个）",
    params: { dir: { t: "path", need: true, d: "工程目录" }, files: { t: "list", need: true, d: "[{name,content}]，≤20 个" } },
    bounds: { where: "工作根内，新建目录才写", io: "write", timeout: 60, out: "一次 ≤20 个文件，单文件 ≤80 行（模型侧约束）" },
    how: "模型调：一次把一个小工程整套落盘" },
  { id: "docx", name: "写成 Word", group: "写入", risk: "write", args: "—",
    params: { goal: { t: "text", need: true, d: "要写什么内容" } },
    bounds: { where: "成稿落 products", io: "write", timeout: 90, out: "一份 .docx" },
    how: "「写个 word / docx」" },
  { id: "xlsx", name: "写成 Excel", group: "写入", risk: "write", args: "—",
    params: { goal: { t: "text", need: true, d: "表格要放什么" } },
    bounds: { where: "成稿落 products", io: "write", timeout: 90, out: "一份 .xlsx" },
    how: "「做个 excel / xlsx」" },
  { id: "pptx", name: "写成 PPT", group: "写入", risk: "write", args: "—",
    params: { goal: { t: "text", need: true, d: "讲什么、几页" } },
    bounds: { where: "成稿落 products", io: "write", timeout: 120, out: "一份 .pptx" },
    how: "「做个 ppt / 幻灯片」" },
  { id: "mkdir", name: "新建文件夹", group: "整理", risk: "write", args: "目录路径",
    params: { path: { t: "path", need: true, d: "要建的目录" } },
    bounds: { where: "工作根内，不建在系统目录", io: "write", timeout: 8, out: "空目录" },
    how: "「新建文件夹 E:\\xxx」" },
  { id: "rename", name: "改名", group: "整理", risk: "write", args: "原路径、新名",
    params: { from: { t: "path", need: true, d: "原文件" }, to: { t: "text", need: true, d: "新名字" } },
    bounds: { where: "工作根内，C 盘不可改", io: "write", timeout: 8, out: "一次一个" },
    how: "「把 A 改成 B」" },
  { id: "move", name: "移动", group: "整理", risk: "write", args: "源、目标",
    params: { from: { t: "path", need: true, d: "源" }, to: { t: "path", need: true, d: "目标位置" } },
    bounds: { where: "源与目标都得在工作根内", io: "write", timeout: 20, out: "一次一个" },
    how: "「把 A 移到 B」" },
  { id: "copy", name: "复制", group: "整理", risk: "write", args: "源、目标",
    params: { from: { t: "path", need: true, d: "源" }, to: { t: "path", need: true, d: "目标位置" } },
    bounds: { where: "源与目标都得在工作根内", io: "write", timeout: 20, out: "一次一个" },
    how: "「把 A 复制到 B」" },
  { id: "zip", name: "压缩", group: "整理", risk: "write", args: "路径",
    params: { path: { t: "path", need: true, d: "要压的目录或文件" } },
    bounds: { where: "工作根内，包落在同层", io: "write", timeout: 120, out: "一个 .zip" },
    how: "「压缩 / 打包成 zip」" },
  { id: "unzip", name: "解压", group: "整理", risk: "write", args: "压缩包路径",
    params: { path: { t: "path", need: true, d: ".zip 文件" } },
    bounds: { where: "工作根内，解到同名目录", io: "write", timeout: 120, out: "一个目录" },
    how: "「解压 E:\\x.zip」" },
  { id: "delete", name: "删除", group: "危险", risk: "danger", args: "路径",
    params: { path: { t: "path", need: true, d: "要删的文件或目录" } },
    bounds: { where: "工作根内；C 盘只读；系统/程序目录一律不碰", io: "del", need: "all", timeout: 30, out: "按备份策略留底后才删" },
    how: "「删掉 / 清理掉 + 路径」（按备份策略留底）" },
  { id: "script", name: "跑命令", group: "危险", risk: "danger", args: "反引号里的命令",
    params: { cmd: { t: "text", need: true, d: "完整命令（PowerShell）" } },
    bounds: { where: "工作目录限定在工作根；format/diskpart/reg delete 等 16 条黑名单直接拒", io: "del", need: "all", timeout: 120, out: "stdout 6000 字内，超时杀掉" },
    how: "「跑一下 `命令`」（要「全部」档 + 弹确认）" },
  { id: "run", name: "跑自检命令", group: "危险", risk: "danger", args: "命令（node/python/pwsh 起头，只碰 E/D 盘）",
    params: { cmd: { t: "text", need: true, d: "以 node/python/pwsh 起头" } },
    bounds: { where: "只碰工作根；起头程序白名单（node/python/pwsh）", io: "del", need: "all", timeout: 180, out: "stdout 4000 字内；工程模式不逐条问" },
    how: "模型调：写完工程自己跑一遍看通不通" },
  // 翻译不自己造词表：译文来自现成翻译服务（本机代理 Google / MyMemory / 有道），都不通才退回本机模型
  { id: "tr", name: "翻译", group: "查资料", risk: "read", args: "原文 + 目标语种（中英日韩法德西俄…）",
    params: { src: { t: "text", need: true, d: "要翻的原文，一两句" }, to: { t: "text", need: true, d: "目标语种码：zh-CN / en / ja / ko / fr / de / es / ru…" } },
    bounds: { where: "只读：把原文发到翻译服务，不碰本地文件", io: "read", need: "chat", timeout: 30, out: "只回译文，最多 1200 字" },
    how: "「翻译 thank you 为中文」／「把这段话翻成英文」／菜单里点「翻译…」" },
];

// 派活的默认分工（可在控制台覆盖 settings.delegateTable）
const KIND_DEF = {
  office: { label: "办公文件（表格/文档/PPT/PDF/资料）", def: "doubao" },
  code: { label: "代码与工程", def: "gpt" },
  longrun: { label: "长跑 / 排障 / 高风险", def: "claude" },
  batch: { label: "批量文件与脚本跑腿", def: "dsh" },
  other: { label: "其它", def: "host" },
};

const KIND_RES = [
  ["office", /(excel|xlsx|xls|csv|表格|ppt|pptx|演示|幻灯|word|docx?|文档|pdf|报告|资料|归档|整理|排版|简历|合同|邮件|翻译|会议记录|纪要)/i],
  ["code", /(代码|仓库|项目|git|提交|合并|编译|构建|依赖|报错|bug|单元测试|接口|重构|函数|脚本文件|\.py|\.js|\.ts|\.java|\.go)/i],
  ["longrun", /(修|修复|排查|诊断|蓝屏|卡死|卡顿|开不了机|开机慢|驱动|注册表|服务|系统盘|崩溃|还原|补丁|清理垃圾|卸载|安装)/i],
  ["batch", /(批量|重命名|改名|移动|挪|复制|拷贝|压缩|解压|打包|备份|清空|转换格式|归类)/i],
];

const STOP = new Set(["的", "了", "是", "在", "和", "与", "我", "你", "他", "她", "它", "把", "给", "帮", "这", "那", "有", "就", "也", "都", "很", "个", "一", "不", "要", "上", "下", "里", "中", "对", "从", "到", "为", "吗", "呢", "吧", "啊", "着", "过", "地", "得", "而", "并", "或"]);

// 危险命令黑名单：命中就直接拒，不给「解释一下就能跑」的空间
const SCRIPT_BLACK = [
  /format\s+"?[a-z]:/i,
  /diskpart/i,
  /bcdedit/i,
  /reg\s+delete/i,
  /rd\s+\/s\s+\/q\s+(c:|c:\\)/i,
  /remove-item[^\n]*-recurse[^\n]*c:\\/i,
  /del\s+\/f\s+\/s\s+\/q/i,
  /cipher\s+\/w/i,
  /net\s+user\s+\S+\s+\/delete/i,
  /shutdown/i,
  /vssadmin\s+delete/i,
  /wbadmin\s+delete/i,
  /takeown\s+\/f\s+c:\\/i,
  /icacls\s+c:\\/i,
  /schtasks[^\n]*\/delete/i,
  /rm\s+-rf\s+\/(?!\/)/i,
];

function short(s, n) {
  const t = String(s == null ? "" : s).replace(/\s+/g, " ").trim();
  return t.length > (n || 42) ? t.slice(0, n || 42) + "…" : t;
}

module.exports = function createWork(deps) {
  // ego 的执行体由 main 注入（work 只管"这是件活、要挂卡"，浏览器的手在 main 那边）
  let egoRun = null;
  let trRun = null;
  const {
    getSettings,
    saveSettings,
    log,
    DATA_DIR,
    sayToAgent,
    pushTaskToAgent,
    hostAgentId,
    agentName,
    onStage,
    notify,
    confirm,
    openAppWithClipboard,
    writeToProducts,
    pullToStage,
  } = deps;

  const S = () => getSettings();
  let tasks = [];
  let lock = null; // { owner, taskId, at }
  let lockWait = [];

  // 任务记录落盘：重启后还能看到「昨天谁办了什么、产物在哪」。
  // 上次退出时正在跑的，标成「上次没跑完」，别让界面永远停在「在干」。
  const TASKS_FILE = path.join(DATA_DIR, "tasks.json");
  try {
    const arr = JSON.parse(fs.readFileSync(TASKS_FILE, "utf8"));
    if (Array.isArray(arr)) {
      tasks = arr.slice(0, 200).map((t) => {
        const x = Object.assign({}, t);
        if (x.state === "running" || x.state === "queued") {
          x.state = "fail";
          x.note = "上次退出时没跑完";
          x.ended = x.ended || Date.now();
        }
        return x;
      });
    }
  } catch (_) {}
  let saveTimer = null;
  function persist() {
    clearTimeout(saveTimer);
    saveTimer = setTimeout(() => {
      try {
        fs.writeFileSync(TASKS_FILE, JSON.stringify(tasks.slice(0, 60), null, 2), "utf8");
      } catch (_) {}
    }, 400);
  }

  // ---------------------------------------------------------------- 权限
  function permLevel() {
    const v = S().permLevel;
    return v === "read" || v === "all" ? v : "write";
  }
  function allow(kind) {
    const l = permLevel();
    if (kind === "read") return true;
    if (kind === "write") return l !== "read";
    return l === "all";
  }
  function permText() {
    return PERM_LABEL[permLevel()];
  }

  // ---------------------------------------------------------------- 工作锁
  // 同一时刻只允许一个角色动文件。别人要动就排队，任务卡上写「排队：等 X」。
  async function withLock(owner, task, fn) {
    if (!S().workLock) return fn();
    if (lock && lock.owner !== owner) {
      set(task, { state: "queued", note: "排队：等 " + agentName(lock.owner) + " 收工" });
      await new Promise((res) => lockWait.push(res));
    }
    lock = { owner, taskId: task.id, at: Date.now() };
    set(task, { note: "拿到工作锁" });
    try {
      return await fn();
    } finally {
      const next = lockWait.shift();
      lock = null;
      if (next) setTimeout(next, 120);
    }
  }

  // ---------------------------------------------------------------- 任务
  function trim() {
    const keep = Math.max(10, Math.min(200, Number(S().taskKeep) || 40));
    if (tasks.length > keep) tasks = tasks.slice(0, keep);
  }
  // 任务号 = 接活的时间（本地时间，形如 20261227-115530）；同一秒再接一件就补 -2、-3
  function taskStamp() {
    const d = new Date();
    const p = (n) => String(n).padStart(2, "0");
    const base =
      `${d.getFullYear()}${p(d.getMonth() + 1)}${p(d.getDate())}-` +
      `${p(d.getHours())}${p(d.getMinutes())}${p(d.getSeconds())}`;
    let id = base;
    let i = 1;
    while (tasks.some((x) => x.id === id)) id = base + "-" + ++i;
    return id;
  }

  function newTask(goal, owner, extra) {
    const t = {
      // 任务号直接用时间：20261227-115530，看着就知道是什么时候接的活（同秒再接一件就加 -2）
      id: taskStamp(),
      goal: String(goal || "").trim(),
      owner,
      by: extra && extra.by ? extra.by : "",
      parent: extra && extra.parent ? extra.parent : "",
      // 这活走的哪条路：local=本地工具 / model=模型 / client=交给客户端（任务包）
      route: extra && extra.route ? extra.route : "",
      state: "queued",
      note: "刚接活",
      at: Date.now(),
      ended: 0,
      artifacts: [],
      // 流水：这个活从头到尾干了什么。任务频道靠它做「监工」那条时间线
      steps: [],
      // 你插的话：留在任务上，下一次接手时带上
      inbox: [],
      // 叫停标记：这一小步做完就停
      cancel: false,
    };
    tasks.unshift(t);
    trim();
    persist();
    pushCard(t);
    refresh();
    return t;
  }
  function set(t, patch) {
    if (!t) return t;
    const before = t.state;
    Object.assign(t, patch || {});
    if (t.state === "done" || t.state === "fail") t.ended = t.ended || Date.now();
    // 状态一变就进流水，「监工」看到的就是这条线
    if (patch && patch.state && patch.state !== before) {
      pushStep(t, "状态", (STATE_LABEL[patch.state] || patch.state) + (patch.note ? "：" + short(patch.note, 100) : ""));
    }
    pushCard(t);
    persist();
    refresh();
    return t;
  }

  // 流水只增不改：一条 = 什么时候、哪一类、干了什么
  function pushStep(t, kind, text) {
    if (!t) return;
    t.steps = Array.isArray(t.steps) ? t.steps : [];
    t.steps.push({ at: Date.now(), kind: String(kind || "记"), text: String(text || "").slice(0, 600) });
    if (t.steps.length > 200) t.steps = t.steps.slice(-200);
  }
  function step(t, kind, text) {
    pushStep(t, kind, text);
    persist();
    refresh();
  }
  // 叫停检查：工具之间的空档里看一眼，置了标记就中止
  function checkCancel(t) {
    if (t && t.cancel) throw new Error("你叫停了");
  }
  function taskById(id) {
    const k = String(id || "");
    return tasks.find((x) => x.id === k) || null;
  }
  // 叫停：不硬杀进程，只在下一步开始前收手（正在跑的扫描会先扫完）
  function cancelTask(id, by) {
    const t = taskById(id);
    if (!t) return { ok: false, error: "没这个任务" };
    if (t.state === "done" || t.state === "fail") return { ok: false, error: "这活已经收工了" };
    t.cancel = true;
    step(t, "插手", (by || "你") + " 按了叫停，这一步做完就停");
    set(t, { note: "你叫停了，正在停…" });
    return { ok: true, id: t.id };
  }
  // 插一句话：记在任务上，并进流水；还能改方向的活会带着它重来
  function nudgeTask(id, text, by) {
    const s = String(text || "").trim();
    if (!s) return { ok: false, error: "先说一句" };
    const t = taskById(id);
    if (!t) return { ok: false, error: "没这个任务" };
    t.inbox = Array.isArray(t.inbox) ? t.inbox : [];
    t.inbox.push({ at: Date.now(), text: s.slice(0, 300) });
    if (t.inbox.length > 20) t.inbox = t.inbox.slice(-20);
    step(t, "插手", (by || "你") + "：" + s);
    return { ok: true, inbox: t.inbox.length };
  }
  // 人机同屏：一块屏幕上谁动手得说清楚。hold=true 表示「人正在弄，我停手」。
  function holdTask(id, by) {
    const t = taskById(id);
    if (!t) return { ok: false, error: "没这个任务" };
    if (t.state === "done" || t.state === "fail") return { ok: false, error: "这活已经收工了" };
    t.hold = true;
    step(t, "接管", (by || "你") + " 接手了，我先停手");
    set(t, { note: "你正在接手，我停手等你" });
    return { ok: true, id: t.id, hold: true };
  }
  function releaseTask(id, by) {
    const t = taskById(id);
    if (!t) return { ok: false, error: "没这个任务" };
    if (!t.hold) return { ok: false, error: "本来就是我在干" };
    t.hold = false;
    step(t, "接管", (by || "你") + " 交回来了，我接着干");
    set(t, { note: "你交回来了，我接着干" });
    return { ok: true, id: t.id, hold: false };
  }
  // 交给 ego：一个活在 ego 里占一个任务空间（TaskSpace），你在窗口里能直接点，
  // 她这边只记「已经交出去、地方在哪」，不假装自己还在干。
  function markEgo(id, dir, round) {
    const t = taskById(id);
    if (!t) return { ok: false, error: "没这个任务" };
    const n = Number(round || 1);
    t.ego = String(dir || "");
    t.egoRound = n;
    // 第一轮是"刚把场子摆好"，之后每轮都是"她回到现场看你现在在哪儿"
    step(t, "交接", n > 1 ? `叫她回现场（第 ${n} 轮）` : "在 ego 里开好了任务空间：" + String(dir || ""));
    set(t, {
      state: "wait",
      note:
        n > 1
          ? `第 ${n} 轮：她回到现场了（你在页面上动到哪儿她都看得到）`
          : "已在 ego 里开着，你去操作；要我接着干就点「再叫一次」",
      route: "ego",
      ego: t.ego,
    });
    return { ok: true, id: t.id, dir: t.ego, round: n };
  }
  // 干到一半被叫去等人：每 0.4 秒看一眼有没有被放行，最多等 5 分钟
  async function checkHold(t) {
    if (!t || !t.hold) return;
    step(t, "接管", "你在弄，我等着");
    const t0 = Date.now();
    while (t && t.hold && !t.cancel && Date.now() - t0 < 300000) {
      await new Promise((r) => setTimeout(r, 400));
    }
    if (t && t.hold) throw new Error("你一直在接手，我先收手");
  }
  function pushCard(t) {
    try {
      pushTaskToAgent(t.owner, {
        id: t.id,
        goal: short(t.goal, 40),
        state: t.state,
        stateLabel: STATE_LABEL[t.state] || t.state,
        note: short(t.note || "", 60),
        at: t.at,
        // 这活走的哪条路：local=本地工具 / model=模型 / client=交给客户端
        route: t.route || "",
        // 交给客户端去办的活，卡片上带上「去哪个客户端」，点那行能直接跳过去看进度
        client: t.client || "",
      });
    } catch (e) {
      log("[task] 推任务卡失败 " + (e && e.message));
    }
  }
  function refresh() {
    try {
      deps.onTasksChanged && deps.onTasksChanged();
    } catch (_) {}
  }
  function waitCard(t, why) {
    set(t, { state: "wait", note: why });
  }

  // ---------------------------------------------------------------- 路径与安全
  function roots() {
    const r = S().workRoots || ["E:\\", "D:\\"];
    return r
      .filter((p) => /^[A-Za-z]:[\\/]/.test(String(p)))
      .map((p) => path.resolve(p))
      .filter((p, i, a) => a.indexOf(p) === i);
  }
  function norm(p) {
    return path.resolve(String(p || "").replace(/^["“”']|["“”']$/g, "").trim());
  }
  function isC(p) {
    return /^c:/i.test(norm(p));
  }
  function inRoots(p) {
    const a = norm(p);
    return roots().some((r) => a === r || a.toLowerCase().startsWith(r.toLowerCase().replace(/[\\/]$/, "") + "\\"));
  }
  // 系统/程序目录：连读都尽量少碰，写一律拒绝
  const SYSTEM_HINT = /[\\/](windows|system32|syswow64|program files|program files \(x86\)|programdata|winsxs|drivers|system volume information|$recycle\.bin)([\\/]|$)/i;
  function guard(p, mode) {
    const a = norm(p);
    if (!a || a === ".") throw new Error("没给路径");
    if (isC(a)) throw new Error("C 盘只读：这条红线不受权限档位影响");
    if (!fs.existsSync(a)) throw new Error("路径不存在：" + a);
    if (!inRoots(a)) throw new Error("不在允许目录（" + roots().join("、") + "）里：" + a);
    if (SYSTEM_HINT.test(a)) throw new Error("系统/程序目录不碰：" + a);
    if (mode === "write" && !allow("write")) throw new Error("当前权限是「读」，只能查不能改");
    if (mode === "danger" && !allow("danger")) throw new Error("当前权限不够：删除/跑脚本要「全部」档");
    return a;
  }
  // 新建东西（工程目录、要落盘的文件）用：红线同 guard，但不要求路径已经存在
  function guardNew(p, mode) {
    const a = norm(p);
    if (!a || a === ".") throw new Error("没给路径");
    if (isC(a)) throw new Error("C 盘只读：这条红线不受权限档位影响");
    if (!inRoots(a)) throw new Error("不在允许目录（" + roots().join("、") + "）里：" + a);
    if (SYSTEM_HINT.test(a)) throw new Error("系统/程序目录不碰：" + a);
    if (mode === "write" && !allow("write")) throw new Error("当前权限是「读」，只能查不能改");
    if (mode === "danger" && !allow("danger")) throw new Error("当前权限不够：删除/跑脚本要「全部」档");
    return a;
  }
  // 备份策略：always 一律留底 / smart 重要的才留底（默认） / never 删了就删
  function backupMode() {
    const m = String(S().backupMode || "smart");
    return ["always", "smart", "never"].indexOf(m) >= 0 ? m : "smart";
  }
  const IMPORTANT_EXT = /\.(docx?|xlsx?|pptx?|pdf|md|txt|csv|psd|ai|zip|rar|7z|py|js|ts|json|html|css|vue|java|go|cpp|c|h|sql|db|sqlite|bak|ps1|bat|sh)$/i;
  // 什么算「重要」：整个目录、2MB 以上、文档/代码类。空文件和小杂鱼不算。
  function importantOf(a, st) {
    try {
      if (st.isDirectory()) return "整个目录";
      if (st.size >= 2 * 1024 * 1024) return "体积 " + (st.size / 1048576).toFixed(1) + " MB";
      if (IMPORTANT_EXT.test(a)) return path.extname(a) + " 文档/代码";
      return "";
    } catch (_) {
      return "";
    }
  }
  function backupOf(p) {
    const root = roots().find((r) => norm(p).toLowerCase().startsWith(r.toLowerCase())) || roots()[0];
    const dir = path.join(root, "_backup", new Date().toISOString().replace(/[:.]/g, "-").slice(0, 19));
    fs.mkdirSync(dir, { recursive: true });
    return { dir, dst: path.join(dir, path.basename(p)) };
  }

  // ---------------------------------------------------------------- PowerShell
  function psRun(cmd, timeoutMs) {
    const full = "$ProgressPreference='SilentlyContinue';[Console]::OutputEncoding=[Text.Encoding]::UTF8;$OutputEncoding=[Text.Encoding]::UTF8;" + cmd;
    return new Promise((res) => {
      let out = "";
      let err = "";
      let done = false;
      let p;
      try {
        p = spawn("powershell.exe", ["-NoProfile", "-NonInteractive", "-ExecutionPolicy", "Bypass", "-Command", full], {
          windowsHide: true,
        });
      } catch (e) {
        return res({ ok: false, out: "", err: String(e && e.message), code: -1 });
      }
      const timer = setTimeout(() => {
        if (done) return;
        done = true;
        try {
          p.kill();
        } catch (_) {}
        res({ ok: false, out: out, err: "超时（" + Math.round(timeoutMs / 1000) + "秒）", code: -2 });
      }, timeoutMs || 20000);
      p.stdout.on("data", (b) => (out += b.toString("utf8")));
      p.stderr.on("data", (b) => (err += b.toString("utf8")));
      p.on("close", (code) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        res({ ok: code === 0, out: out.trim(), err: err.trim(), code });
      });
      p.on("error", (e) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        res({ ok: false, out: out.trim(), err: String(e && e.message), code: -1 });
      });
    });
  }

  // ---------------------------------------------------------------- 找文件
  const SKIP_DIR = /^(node_modules|\.git|\.venv|venv|__pycache__|$recycle\.bin|system volume information|windows|winsxs|driverstore|program files|program files \(x86\)|appdata)$/i;
  async function findFiles(q, opts) {
    const words = String(q || "")
      .toLowerCase()
      .split(/[\s,，、]+/)
      .filter((w) => w.length >= 1 && w.length < 40);
    if (!words.length) throw new Error("没说找什么");
    const maxDepth = (opts && opts.depth) || 4;
    const limit = (opts && opts.limit) || 12;
    const deadline = Date.now() + ((opts && opts.ms) || 9000);
    const found = [];
    let scanned = 0;
    let lastTick = 0;
    const stack = roots().map((r) => ({ dir: r, d: 0 }));
    while (stack.length && found.length < limit * 3 && Date.now() < deadline) {
      // 长时间扫盘时：每 1.5 秒报一次进度，顺便看一眼要不要停
      if (opts && Date.now() - lastTick > 1500) {
        lastTick = Date.now();
        try {
          opts.onTick && opts.onTick(scanned, found.length);
        } catch (_) {}
        try {
          opts.cancelCheck && opts.cancelCheck();
        } catch (e) {
          throw e;
        }
      }
      const cur = stack.shift();
      let ents = [];
      try {
        ents = await fsp.readdir(cur.dir, { withFileTypes: true });
      } catch (_) {
        continue;
      }
      for (const e of ents) {
        if (Date.now() > deadline) break;
        const full = path.join(cur.dir, e.name);
        if (e.isDirectory()) {
          if (cur.d + 1 <= maxDepth && !SKIP_DIR.test(e.name) && !e.name.startsWith(".")) stack.push({ dir: full, d: cur.d + 1 });
          continue;
        }
        if (!e.isFile()) continue;
        scanned++;
        const low = e.name.toLowerCase();
        if (!words.every((w) => low.includes(w))) continue;
        try {
          const st = await fsp.stat(full);
          found.push({ path: full, name: e.name, size: st.size, mtime: st.mtimeMs });
        } catch (_) {}
      }
    }
    found.sort((a, b) => b.mtime - a.mtime);
    return { hits: found.slice(0, limit), scanned, words };
  }

  // ---------------------------------------------------------------- 读文本 / 摘要
  function extOf(p) {
    return String(path.extname(p || "")).toLowerCase();
  }
  async function readDocText(p) {
    const a = guard(p, "read");
    const st = await fsp.stat(a);
    if (!st.isFile()) throw new Error("不是文件：" + a);
    if (st.size > 40 * 1024 * 1024) throw new Error("文件太大（" + Math.round(st.size / 1048576) + "MB），先挑一份小的");
    const ext = extOf(a);
    if ([".txt", ".md", ".json", ".csv", ".log", ".ini", ".yml", ".yaml", ".xml", ".html", ".js", ".ts", ".py", ".java", ".go", ".c", ".cpp", ".h", ".ps1", ".bat", ".sh"].indexOf(ext) >= 0) {
      const buf = await fsp.readFile(a);
      return { text: buf.toString("utf8"), kind: "text", size: st.size };
    }
    if (ext === ".docx" || ext === ".xlsx" || ext === ".pptx") {
      const r = await psRun(
        `Add-Type -AssemblyName System.IO.Compression.FileSystem
$z=[IO.Compression.ZipFile]::OpenRead(${JSON.stringify(a)})
$names=@('word/document.xml','xl/sharedStrings.xml','xl/worksheets/sheet1.xml','ppt/slides/slide1.xml')
$all=''
foreach($n in $names){ $e=$z.Entries | Where-Object { $_.FullName -eq $n }; if($e){ $sr=New-Object IO.StreamReader($e.Open()); $all += $sr.ReadToEnd() + "\`n"; $sr.Close() } }
$z.Dispose()
$all -replace '<a:t>',' ' -replace '</a:t>',' ' -replace '<[^>]+>',' ' -replace '&amp;','&' -replace '\s+',' '`,
        25000
      );
      if (!r.ok) throw new Error("读 Office 文件失败：" + short(r.err, 80));
      return { text: r.out, kind: ext.slice(1), size: st.size };
    }
    if (ext === ".pdf") {
      throw new Error("PDF 先不硬读：交给豆包客户端（它自带 PDF 阅读），我只负责把文件递过去");
    }
    throw new Error("这个格式我暂时读不了（" + ext + "），可以交任务包给客户端");
  }
  function keywords(text, n) {
    const m = new Map();
    const clean = String(text || "").replace(/```[\s\S]*?```/g, " ");
    const words = clean.match(/[\u4e00-\u9fa5]{2,6}|[A-Za-z][A-Za-z0-9_-]{2,}/g) || [];
    for (const w of words) {
      if (STOP.has(w)) continue;
      m.set(w, (m.get(w) || 0) + 1);
    }
    return [...m.entries()].sort((a, b) => b[1] - a[1]).slice(0, n || 10);
  }
  function outline(text) {
    const lines = String(text || "").split(/\r?\n/);
    const heads = [];
    for (const l of lines) {
      const t = l.trim();
      if (!t) continue;
      if (/^#{1,6}\s+/.test(t) || (/^[一二三四五六七八九十0-9]+[、.）)]/.test(t) && t.length < 46) || (/^第[一二三四五六七八九十0-9]+[章节]/).test(t)) {
        heads.push(t.replace(/\s+/g, " ").slice(0, 80));
      }
      if (heads.length >= 14) break;
    }
    return heads;
  }
  async function summarize(p, goalText) {
    const doc = await readDocText(p);
    const text = doc.text || "";
    const lines = text.split(/\r?\n/).length;
    const heads = outline(text);
    const kws = keywords(text, 10);
    const body = text.replace(/\s+/g, " ").trim();
    const pick = [];
    if (heads.length) {
      pick.push("**结构（自动识别）**");
      heads.forEach((h) => pick.push("- " + h));
      pick.push("");
    }
    pick.push("**开头节选**");
    pick.push("> " + body.slice(0, 420) + (body.length > 420 ? "…" : ""));
    pick.push("");
    pick.push("**关键词**");
    pick.push(kws.map((k) => k[0] + "(" + k[1] + ")").join("、") || "（没提取到）");
    const md = [
      "# 摘要 · " + path.basename(p),
      "",
      "**文件**：" + p,
      "**大小**：" + (doc.size / 1024).toFixed(1) + " KB · **行数**：" + lines + " · **字数**：" + body.length,
      "**格式**：" + doc.kind,
      goalText ? "**你让我看的重点**：" + goalText : "",
      "",
      pick.join("\n"),
      "",
      "_由本地工具生成，只做了结构与关键词，语义总结请让对应客户端接手_",
    ].join("\r\n");
    const out = writeToProducts("摘要_" + path.basename(p, path.extname(p)) + ".md", md);
    return { md, out, meta: { lines, chars: body.length, size: doc.size } };
  }

  // ---------------------------------------------------------------- 文件动作
  async function doRename(from, to) {
    const a = guard(from, "write");
    let b;
    if (/^[A-Za-z]:[\\/]/.test(to) || to.indexOf("\\") >= 0) b = guard(to, "write");
    else b = path.join(path.dirname(a), path.basename(String(to).trim()));
    if (fs.existsSync(b)) throw new Error("新名字已经存在：" + b);
    fs.mkdirSync(path.dirname(b), { recursive: true });
    try {
      await fsp.rename(a, b);
    } catch (e) {
      if (e.code !== "EXDEV") throw e;
      await fsp.copyFile(a, b);
      await fsp.unlink(a);
    }
    return b;
  }
  async function doMove(from, to) {
    const a = guard(from, "write");
    const b = guard(to, "write");
    if (b.toLowerCase().startsWith(a.toLowerCase() + "\\")) throw new Error("不能移动到自己里面");
    fs.mkdirSync(path.dirname(b), { recursive: true });
    try {
      await fsp.rename(a, b);
    } catch (e) {
      if (e.code !== "EXDEV") throw e;
      await fsp.copyFile(a, b);
      await fsp.unlink(a);
    }
    return b;
  }
  async function doCopy(from, to) {
    const a = guard(from, "write");
    const b = guard(to, "write");
    fs.mkdirSync(path.dirname(b), { recursive: true });
    const st = await fsp.stat(a);
    if (st.isDirectory()) await fsp.cp(a, b, { recursive: true });
    else await fsp.copyFile(a, b);
    return b;
  }
  async function doDelete(p, hard) {
    const a = guard(p, "danger");
    const st = await fsp.stat(a);
    // 永久删除只给「全部」档 + 二次确认的人用
    if (hard) {
      await fsp.rm(a, { recursive: true, force: true });
      return { hard: true, why: "按你的选择直接删" };
    }
    const mode = backupMode();
    const imp = importantOf(a, st);
    // 「删了又备份等于没删」——所以备份本身要分档：
    // never 从不留底；smart 只给重要的留底，不重要的直接删；always 全都留底。
    if (mode === "never") {
      await fsp.rm(a, { recursive: true, force: true });
      return { hard: true, why: "备份策略是「从不备份」" };
    }
    if (mode === "smart" && !imp) {
      await fsp.rm(a, { recursive: true, force: true });
      return { hard: true, why: "判断为不重要，直接删（没留底）" };
    }
    const b = backupOf(a);
    try {
      await fsp.rename(a, b.dst);
    } catch (e) {
      if (e.code !== "EXDEV") throw e;
      await fsp.cp(a, b.dst, { recursive: true });
      await fsp.rm(a, { recursive: true, force: true });
    }
    return { hard: false, backup: b.dir, why: mode === "always" ? "策略是「总是备份」" : "重要：" + imp };
  }
  async function doZip(p) {
    const a = guard(p, "write");
    const st = await fsp.stat(a);
    if (!st.isDirectory()) throw new Error("压缩只支持文件夹（单文件用复制就行）");
    const out = path.join(path.dirname(a), path.basename(a) + "_" + new Date().toISOString().slice(0, 10) + ".zip");
    const r = await psRun(`Compress-Archive -Path ${JSON.stringify(a + "\\*")} -DestinationPath ${JSON.stringify(out)} -Force`, 120000);
    if (!r.ok || !fs.existsSync(out)) throw new Error("压缩失败：" + short(r.err, 120));
    return out;
  }
  async function doUnzip(p) {
    const a = guard(p, "write");
    if (extOf(a) !== ".zip") throw new Error("只解 .zip");
    const dir = path.join(path.dirname(a), path.basename(a, ".zip"));
    fs.mkdirSync(dir, { recursive: true });
    const r = await psRun(`Expand-Archive -Path ${JSON.stringify(a)} -DestinationPath ${JSON.stringify(dir)} -Force`, 120000);
    if (!r.ok) throw new Error("解压失败：" + short(r.err, 120));
    return dir;
  }
  async function doMkdir(p) {
    const a = guard(p, "write");
    fs.mkdirSync(a, { recursive: true });
    return a;
  }
  async function doList(p) {
    const a = guard(p, "read");
    const st = await fsp.stat(a);
    if (!st.isDirectory()) throw new Error("不是文件夹");
    const ents = await fsp.readdir(a, { withFileTypes: true });
    const rows = [];
    for (const e of ents.slice(0, 80)) {
      try {
        const s = await fsp.stat(path.join(a, e.name));
        rows.push({ name: e.name, dir: e.isDirectory(), size: s.size, mtime: s.mtimeMs });
      } catch (_) {}
    }
    rows.sort((x, y) => y.mtime - x.mtime);
    return { dir: a, rows, total: ents.length };
  }

  // ---------------------------------------------------------------- 只读体检
  async function diskRow(drive) {
    try {
      const s = await fsp.statfs(drive + "\\");
      const total = Number(s.blocks) * Number(s.bsize);
      const free = Number(s.bfree) * Number(s.bsize);
      return { drive, total, free, used: total - free };
    } catch (_) {
      return null;
    }
  }
  async function diag() {
    const drives = [];
    for (const d of ["C", "D", "E"]) {
      const r = await diskRow(d);
      if (r) drives.push(r);
    }
    const memTotal = os.totalmem();
    const memFree = os.freemem();
    const top = await psRun(`Get-Process | Sort-Object -Property CPU -Descending | Select-Object -First 6 Name,CPU,@{n='MB';e={[math]::Round($_.WorkingSet64/1MB)}} | ConvertTo-Csv -NoTypeInformation`, 25000);
    const start = await psRun(`(Get-CimInstance Win32_StartupCommand | Measure-Object).Count`, 20000);
    const errs = await psRun(
      `try { Get-WinEvent -FilterHashtable @{LogName='System';Level=1,2} -MaxEvents 4 | Select-Object TimeCreated,Id,ProviderName,@{n='Msg';e={($_.Message -split "\`n")[0]}} | ConvertTo-Csv -NoTypeInformation } catch { 'NO-EVENT' }`,
      30000
    );
    const lines = [];
    lines.push("# 体检报告 · " + new Date().toLocaleString());
    lines.push("");
    lines.push("## 磁盘");
    for (const d of drives) {
      const gb = (n) => (n / 1073741824).toFixed(1) + " GB";
      const pct = Math.round((d.used / d.total) * 100);
      lines.push("- " + d.drive + "盘：" + gb(d.free) + " 可用 / 共 " + gb(d.total) + "（已用 " + pct + "%）");
    }
    lines.push("");
    lines.push("## 内存");
    lines.push("- 共 " + (memTotal / 1073741824).toFixed(1) + " GB，可用 " + (memFree / 1073741824).toFixed(1) + " GB（已用 " + Math.round((1 - memFree / memTotal) * 100) + "%）");
    lines.push("- 开机已 " + (os.uptime() / 3600).toFixed(1) + " 小时 · CPU " + os.cpus().length + " 核 · " + os.type() + " " + os.release());
    lines.push("");
    lines.push("## 吃资源最多的 6 个进程");
    if (top.ok && top.out) {
      String(top.out)
        .split(/\r?\n/)
        .slice(1)
        .forEach((l) => {
          const c = l.split(",").map((x) => x.replace(/"/g, ""));
          if (c.length >= 3 && c[0]) lines.push("- " + c[0] + " · CPU " + c[1] + " · 内存 " + c[2] + " MB");
        });
    } else lines.push("- （没取到：" + short(top.err, 80) + "）");
    lines.push("");
    lines.push("## 开机自启");
    lines.push("- 自启项 " + (start.ok ? String(start.out).replace(/\D/g, "") || "?" : "?") + " 条（多了会拖慢开机，控制台/任务管理器里能关）");
    lines.push("");
    lines.push("## 最近的系统报错（最多 4 条）");
    if (errs.ok && errs.out && errs.out.indexOf("NO-EVENT") < 0) {
      String(errs.out)
        .split(/\r?\n/)
        .slice(1)
        .forEach((l) => {
          const c = l.split(",").map((x) => x.replace(/"/g, ""));
          if (c.length >= 3) lines.push("- " + c[0] + " · 事件 " + c[1] + " · " + c[2] + " · " + short(c[3] || "", 60));
        });
    } else lines.push("- 没读到（可能权限不够，或系统日志被清过）");
    lines.push("");
    lines.push("_以上全是只读查询，没有改动任何东西。真要动手修，我会先给方案、留还原点，再逐条给你看命令。_");
    const md = lines.join("\r\n");
    const out = writeToProducts("体检_" + new Date().toISOString().slice(0, 10) + ".md", md);
    return { md, out, drives };
  }

  // ---------------------------------------------------------------- 跑脚本
  async function runScript(cmd, task) {
    if (!allow("danger")) throw new Error("权限不够：跑脚本要「全部」档（当前「" + permText() + "」）");
    const c = String(cmd || "").trim();
    if (!c) throw new Error("没给命令");
    for (const re of SCRIPT_BLACK) {
      if (re.test(c)) throw new Error("这条命令在黑名单里（" + re + "），我不跑");
    }
    const ok = await confirm({
      title: "要在这台电脑上跑命令",
      message: short(c, 300),
      detail: "权限档位：全部\n命中的黑名单检查：通过\n跑完会把输出贴回任务卡，并留一份日志。",
      buttons: ["跑吧", "算了"],
    });
    if (!ok) throw new Error("你按了「算了」，我不跑");
    set(task, { note: "跑命令：" + short(c, 40) });
    const r = await psRun(c, 120000);
    const txt = ["# 命令执行 · " + new Date().toLocaleString(), "", "```powershell", c, "```", "", "**退出码**：" + r.code, "", "## 输出", "```", short(r.out, 3000) || "(空)", "```", r.err ? "\n## 错误\n```\n" + short(r.err, 1200) + "\n```" : ""].join("\r\n");
    const out = writeToProducts("命令_" + Date.now() + ".md", txt);
    if (!r.ok) throw new Error("命令失败（退出码 " + r.code + "）：" + short(r.err || r.out, 200) + "\n日志：" + out);
    return { out, text: short(r.out, 600) };
  }

  // ---------------------------------------------------------------- 工程模式：写多文件 + 跑自检
  // 这是给「聪明的模型」真正开发小东西用的手：一次落盘一整个小工程，然后允许它跑自检命令。
  // 红线一条没松：C 盘不碰、只准 E/D 盘、危险命令黑名单照过、权限档照查。
  function safeName(n) {
    const b = path.basename(String(n || "").replace(/\\/g, "/"));
    if (!b || b === "." || b === ".." || /[<>:"|?*]/.test(b)) throw new Error("文件名不合法：" + n);
    return b;
  }
  async function doCodebase(dir, files) {
    const d = guardNew(dir, "write");
    fs.mkdirSync(d, { recursive: true });
    const rows = [];
    let total = 0;
    for (const f of files) {
      const name = safeName(f.name);
      const body = String(f.content == null ? "" : f.content);
      const bytes = Buffer.byteLength(body, "utf8");
      if (bytes > 300 * 1024) throw new Error(name + " 太大了（" + Math.round(bytes / 1024) + " KB），单个文件上限 300 KB");
      const target = path.join(d, name);
      guardNew(target, "write");
      fs.writeFileSync(target, body, "utf8");
      rows.push({ name, bytes });
      total += bytes;
    }
    return { dir: d, rows, total };
  }
  // 工程自检命令：白名单内的解释器 + 只碰 E/D 盘 → 控制台开了工程模式就不再逐条问
  const RUN_ALLOW = ["node", "python", "python3", "py", "pwsh", "powershell", "dir", "ls", "where", "where.exe", "get-childitem", "test-path", "type", "cat", "node.exe", "python.exe"];
  async function runCommand(cmd, task) {
    if (!allow("danger")) throw new Error("权限不够：跑命令要「全部」档（当前「" + permText() + "」）");
    const c = String(cmd || "").trim();
    if (!c) throw new Error("没给命令");
    for (const re of SCRIPT_BLACK) {
      if (re.test(c)) throw new Error("这条命令在黑名单里（" + re + "），我不跑");
    }
    const first = (c.split(/\s+/)[0] || "").replace(/^["']|["']$/g, "").toLowerCase();
    const allowed = RUN_ALLOW.indexOf(first) >= 0;
    const onlyED = !/[A-Ca-c]:[\\/]/.test(c);
    const free = S().engineerFree === true;
    if (!(allowed && onlyED) || !free) {
      const ok = await confirm({
        title: allowed && onlyED ? "跑一条工程自检命令" : "要在这台电脑上跑命令",
        message: short(c, 300),
        detail: allowed && onlyED
          ? "白名单内的解释器、只碰 E/D 盘。控制台「模型接工具」里打开工程模式后，这类命令不再逐条问。"
          : "不在工程模式白名单里（或碰了 C 盘），需要你点一下。",
        buttons: ["跑吧", "算了"],
      });
      if (!ok) throw new Error("你按了「算了」，我不跑");
    }
    set(task, { note: "跑命令：" + short(c, 40) });
    const r = await psRun(c, 90000);
    const txt = ["# 工程自检 · " + new Date().toLocaleString(), "", "```", c, "```", "", "**退出码**：" + r.code, "", "## 输出", "```", short(r.out, 4000) || "(空)", "```", r.err ? "\n## 错误\n```\n" + short(r.err, 1500) + "\n```" : ""].join("\r\n");
    const out = writeToProducts("自检_" + Date.now() + ".md", txt);
    const tail = short((r.out || "") + (r.err ? " / " + r.err : ""), 300);
    return { out, ok: r.ok, code: r.code, text: tail || "(没有输出)" };
  }

  // ---------------------------------------------------------------- 任务包（本地干不了 → 交客户端）
  function packageFor(goal, owner) {
    const lines = [
      "# 任务包 · " + agentName(owner),
      "",
      "**原话**：" + goal,
      "",
      "**背景**：这是从 AI 桌宠派出来的活。桌宠已经判断：这件事需要你（" + agentName(owner) + "）上手，本地工具只能做文件层面的粗活。",
      "",
      "**请你这样做**：",
      "1. 先确认理解目标，用一句话复述；",
      "2. 需要动文件/跑命令的，把每一步写出来再执行；",
      "3. 做完给我一份结论 + 产物路径（或直接给出可复制的成品）；",
      "4. 如果这件事其实该别人干（比如要长跑/要动注册表），直接说，不要硬来。",
      "",
      "**边界**：C 盘只读；删除按备份策略留底；系统目录不写；一次只动一个目录。",
      "",
      "_由桌宠生成于 " + new Date().toLocaleString() + "_",
    ];
    return lines.join("\r\n");
  }
  function handoff(t) {
    const pkg = packageFor(t.goal, t.owner);
    const out = writeToProducts("任务包_" + t.id + ".md", pkg);
    let opened = "";
    try {
      clipboard.writeText(pkg);
      opened = openAppWithClipboard(t.owner, pkg) || "";
    } catch (e) {
      log("[task] 交接失败 " + (e && e.message));
    }
    return { pkg, out, opened };
  }

  // 把活交出去（两条路共用）：本地工具办不了的、以及规模超出本地模型的，都走这里。
  // 结果就是：任务包落盘 + 复制到剪贴板 + 唤起客户端，卡片挂「等你」，route=client。
  function toClient(t, owner, opts) {
    const o = opts || {};
    set(t, { state: "running", note: "准备交给客户端", route: "client" });
    const h = handoff(t);
    step(t, "交接", "任务包写好了：" + h.out);
    set(t, {
      state: "wait",
      note: "任务包已生成、已复制到剪贴板（" + (h.opened || "打开对应客户端") + "）",
      route: "client",
      artifacts: [h.out],
      client: t.owner,
    });
    if (!o.quiet) sayToAgent(owner, o.line || "这活超出我手上的工具，我把任务包写好了，已经复制到剪贴板——粘到客户端里就能开工。");
    return t;
  }

  // ---------------------------------------------------------------- 规划：这句话该用哪把工具
  // 中文句子没空格，「D:\Linux作业目录删除掉」会被整串吞成一个路径。
  // 尾部这些词一层层剥掉；剥完若反而不存在、原串存在，就退回原串
  // —— 真有个目录就叫「xxx目录」也不冤，交给存在性说了算。
  const TAIL_WORDS = [
    "里面的", "里面", "里边", "里的", "下的", "下边", "这个目录", "那个目录",
    "文件夹", "目录", "文件", "删除掉", "删掉", "删除", "移走", "移到", "复制到", "复制",
    "改名", "重命名", "压缩", "解压", "清理掉", "清理", "清干净", "清空", "全部", "一下", "都", "吧", "呢", "了",
  ];
  function trimTail(p) {
    let cur = String(p || "");
    for (let i = 0; i < 6; i++) {
      let hit = "";
      for (const w of TAIL_WORDS) {
        if (cur.length > w.length + 2 && cur.endsWith(w)) {
          hit = w;
          break;
        }
      }
      if (!hit) break;
      cur = cur.slice(0, cur.length - hit.length);
    }
    return cur;
  }
  function pathsIn(text) {
    const out = [];
    const push = (s) => {
      const v = String(s || "").trim();
      if (v && out.indexOf(v) < 0) out.push(v);
    };
    const t = String(text || "");
    let m;
    const reQ = /[“"']([^”"']{2,240})[”"']/g;
    while ((m = reQ.exec(t))) push(m[1]);
    const reP = /([A-Za-z]:\\[^\s，。；、"'“”]+)/g;
    while ((m = reP.exec(t))) {
      const raw = m[1];
      const cut = trimTail(raw);
      let useCut = false;
      try {
        useCut = !!cut && (fs.existsSync(cut) || !fs.existsSync(raw));
      } catch (_) {
        useCut = !!cut;
      }
      push(useCut ? cut : raw);
    }
    return out;
  }
  // 「E盘根目录」「D 盘里」这种口语不是路径，得翻译成 E:\ 才有东西可查。
  // 单独一个函数：不能塞进 pathsIn，否则「在E盘找简历」会把 E:\ 当成要搜的文件名。
  function driveRootOf(text) {
    const t = String(text || "");
    const m = t.match(/(?:^|[^A-Za-z])([A-Za-z])\s*盘/);
    if (!m) return "";
    const d = m[1].toUpperCase() + ":\\";
    try {
      if (fs.existsSync(d)) return d;
    } catch (_) {}
    return "";
  }
  // 目标语种表：口语说法 → BCP-47。加语种只加一行
  const TR_LANG = [
    ["中文", "zh-CN"], ["汉语", "zh-CN"], ["简体", "zh-CN"], ["chinese", "zh-CN"], ["mandarin", "zh-CN"],
    ["繁体", "zh-TW"], ["粤语", "yue"],
    ["英文", "en"], ["英语", "en"], ["english", "en"],
    ["日文", "ja"], ["日语", "ja"], ["japanese", "ja"],
    ["韩文", "ko"], ["韩语", "ko"], ["korean", "ko"],
    ["法文", "fr"], ["法语", "fr"], ["french", "fr"],
    ["德文", "de"], ["德语", "de"], ["german", "de"],
    ["西班牙语", "es"], ["spanish", "es"],
    ["俄文", "ru"], ["俄语", "ru"], ["russian", "ru"],
    ["意大利语", "it"], ["italian", "it"],
    ["葡萄牙语", "pt"], ["portuguese", "pt"],
    ["泰语", "th"], ["thai", "th"],
    ["越南语", "vi"], ["vietnamese", "vi"],
    ["阿拉伯语", "ar"], ["arabic", "ar"],
  ];
  function trTarget(g) {
    const low = String(g || "").toLowerCase();
    for (const pair of TR_LANG) if (low.indexOf(pair[0]) >= 0) return { code: pair[1], name: pair[0] };
    return null;
  }
  // 「翻译 thank you 为中文」「把这段翻成英文」「translate X to Japanese」「X 中文怎么说」
  function parseTranslate(g) {
    const s0 = String(g || "").trim();
    if (!s0 || s0.length > 400) return null;
    // 必须像「翻译」这件事，光有语种词（「中文文件名」）不算
    if (!/(翻译|translate|译\s*成|翻\s*成|译一下|翻一下|怎么说|怎么讲)/i.test(s0)) return null;
    const lang = trTarget(s0);
    if (!lang) return null;
    const quoted = s0.match(/[「“"'‘]([^」”"'’]{1,300})[」”"'’]/);
    if (quoted && quoted[1].trim()) return { src: quoted[1].trim(), to: lang.code, name: lang.name };
    let s = s0
      .replace(/^(请|帮我|帮忙|麻烦|请你|你|给我|替我|把|将)\s*/g, "")
      .replace(/^(翻译一下|翻译下|翻译|译一下|翻一下|translate)\s*/i, "")
      .replace(/^(一下|下)\s*/, "");
    try {
      const cut = new RegExp(
        "(?:翻译)?\\s*(?:成|为|到|至|into|to)?\\s*" + lang.name + "\\s*(?:怎么说|怎么讲|说什么|吗|呢)?\\s*[。.!！?？]*\\s*$",
        "i"
      );
      s = s.replace(cut, " ");
    } catch (_) {}
    s = s
      .replace(/(翻译|译成|翻成|translate)/gi, " ")
      .replace(/^[\s，,、:：]+|[\s，,、:：]+$/g, "")
      .replace(/\s+/g, " ")
      .trim();
    // 剩下得是真内容：不能只剩标点。日文假名、韩文、俄文也算内容，别只认汉字和英文字母
    if (!/[^\s，,、。.!！?？:：;；"'“”‘’()（）\[\]【】]/.test(s)) return null;
    return { src: s, to: lang.code, name: lang.name };
  }

  function plan(goal) {
    const g = String(goal || "");
    const ps = pathsIn(g);
    // 0-) 翻译：语言识别 + 原文抽取。译文不归本地规则引擎管，交给注入的 trRun（本机代理现成翻译服务）
    const trq = parseTranslate(g);
    if (trq) return { tool: "tr", src: trq.src, to: trq.to, label: "翻译 → " + trq.name + "：" + short(trq.src, 24) };
    // 0) 要上网查的活：本地工具没有浏览器的手，交给 ego 去点（它有一条真浏览器）
    //    注意只认「网络对象词」，别把「查一下 E 盘」这种本地活抢走
    const webObj = /(网上|网页|链接|官网|新歌|歌曲|专辑|新闻|头条|天气|气温|股价|汇率|比分|赛程|票房|热搜|电影|排片|招聘|职位|维基|百度|谷歌|bing|google|淘宝|京东|小红书|抖音|微博)/i;
    if (webObj.test(g) && /(查|搜|找|看|了解|多少|什么|哪|最新|今天|明天|现在)/.test(g)) {
      const q = g
        .replace(/^(星澜|豆包|GPT|ChatGPT|Claude|DSH|小深)[，,、 ]*/i, "")
        .replace(/(帮我|给我|替我|帮忙|麻烦|请你|你)/g, " ")
        .replace(/(查一下|查查|查找|查询|搜一下|搜搜|搜索|找一下|找找|看一下|看看|了解一下|了解)/g, " ")
        .replace(/[？?。！!，,、]+/g, " ")
        .replace(/\s+/g, " ")
        .trim();
      return { tool: "ego", q: q || g.trim(), label: "ego 上网查：" + (q || g).slice(0, 30) };
    }
    // 1) 体检/排障
    if (/(体检|检查一下电脑|看看电脑|电脑.*(卡|慢|满)|磁盘.*(满|空间)|清理垃圾|诊断|排查|修一下电脑|修复)/.test(g)) {
      return { tool: "diag", label: "只读体检（磁盘/内存/进程/自启/系统报错）" };
    }
    // 2) 跑命令（句子里真给了命令，才算「跑命令」）
    // 只写「跑一下」但没给命令的，多半是「做完自己跑一遍」这种附带要求，不能当成命令活判死
    if (/(跑一下|执行一下|运行一下|跑个脚本|执行脚本|命令)/.test(g)) {
      const cmd = (g.match(/`([^`]{3,600})`/) || [])[1] || "";
      if (cmd) return { tool: "script", cmd, label: "跑命令" };
    }
    // 2.5) 直接要一份真文件（Word / Excel / PPT），而不是 md 骨架。
    // 放在「找文件」前面：说「读这份 pdf」时不该被当成找文件。
    if (/pdf/i.test(g) && /(读|抽|提|解析|转成文字|转文本|逐页)/.test(g)) {
      return { tool: "pdftext", target: ps[0] || "", label: "抽 PDF 文字" };
    }
    if (/(word|docx)/i.test(g) && /(写|做|生成|出|整|弄|来一份)/.test(g)) {
      return { tool: "docx", goal: g, label: "写成 Word" };
    }
    if (/(excel|xlsx)/i.test(g) && /(写|做|生成|出|整|弄|来一份)/.test(g)) {
      return { tool: "xlsx", goal: g, label: "写成 Excel" };
    }
    if (/(ppt|pptx|幻灯片|演示文稿)/i.test(g) && /(写|做|生成|出|整|弄|来一份)/.test(g)) {
      return { tool: "pptx", goal: g, label: "写成 PPT" };
    }
    // 3) 找文件
    if (/(找|搜|在哪|有没有)/.test(g) && /(文件|文件夹|目录|文档|表格|照片|图片|日志|脚本|简历|xlsx|docx|pptx|pdf|txt|csv|zip)/i.test(g)) {
      let q = ps[0] || "";
      // 「名字带 简历」「叫 xxx」「文件名含 xx」这类说法，真正要找的是后面那个词，
      // 不能把整句当文件名去搜（第一次就是这么搜了 51 万个文件还说没找到）
      const named = g.match(/(?:名字|文件名|名称|关键词|名为|名叫)?(?:带|含|有|叫|是)\s*[「“"'《]?([^」”"'》，。；的]{1,40})/);
      const quoted = g.match(/[「“"《]([^」”"》]{1,60})[」”"》]/);
      if (named && named[1].trim()) q = named[1].trim();
      else if (quoted && quoted[1].trim()) q = quoted[1].trim();
      if (!q) {
        q = g
          .replace(/^(星澜|豆包|GPT|ChatGPT|Claude|DSH|小深|.*?帮我|.*?给我|.*?帮忙|找一下|找找|搜一下|搜搜|查一下)[，,、 ]*/g, " ")
          .replace(/(帮我|给我|替我|帮忙|麻烦|文件|文件夹|目录|在哪里|在哪|有没有|找|搜|一下|名字带|名字叫|名字含|盘里|名字|一个|一份|几个|这个|那个|哪些|这些|那些|什么样|的|吧|吗|呢)/g, " ")
          // 单字母（盘符 E、C）和「E盘」这种都不是文件名的一部分，留着会让搜索永远搜不到
          .replace(/(^|\s)[a-zA-Z](?=\s|$)/g, " ")
          .replace(/[a-zA-Z]\s*盘/g, " ")
          .replace(/\s+/g, " ")
          .trim();
      }
      return { tool: "find", q, label: "找文件：" + (q || "?") };
    }
    // 4) 读并摘要
    // 指到目录上就不算「读文件」：目录要走列目录，不然只会回一句「不是文件：…」
    // 路径还不存在也不算：那是「做个东西、做完看看效果」，交给后面的分支或模型，别在这里判死
    if (/(读一下|看一下|看看|总结|摘要|汇总|提炼|讲了什么|内容是啥|内容是什么)/.test(g) && ps.length) {
      let st = null;
      try {
        st = fs.statSync(ps[0]);
      } catch (_) {
        st = null;
      }
      if (st && st.isDirectory()) return { tool: "list", target: ps[0], label: "列目录：" + ps[0] };
      if (st) return { tool: "read", target: ps[0], label: "读并出摘要：" + path.basename(ps[0]) };
    }
    // 5) 列目录（同样：路径得真存在，不然交给模型去建）
    //    「列一下 E 盘根目录有哪些文件夹」这种口语里没有真路径，拿盘符补一个 X:\
    if (/(有哪些|列一下|列个?清单|里面有什么|都有什么|有什么|几个|看看.*(文件夹|目录))/.test(g)) {
      const cand = ps[0] || driveRootOf(g);
      let st = null;
      try {
        st = cand ? fs.statSync(cand) : null;
      } catch (_) {
        st = null;
      }
      if (st && st.isDirectory()) return { tool: "list", target: cand, label: "列目录：" + cand };
    }
    // 6) 改名（把 A 改成 B）
    if (/(改名|重命名|名字改成|改成)/.test(g) && ps.length) {
      const to = (g.match(/(?:改成|改为|重命名为|改名成)\s*[“"']?([^”"'，。；]{1,120})/) || [])[1] || "";
      return { tool: "rename", from: ps[0], to: to.trim(), label: "改名" };
    }
    // 7) 移动 / 复制
    if (/(移|挪|搬)/.test(g) && ps.length >= 2) return { tool: "move", from: ps[0], to: ps[1], label: "移动" };
    if (/(复制|拷贝)/.test(g) && ps.length >= 2) return { tool: "copy", from: ps[0], to: ps[1], label: "复制" };
    // 8) 压缩 / 解压
    if (/(压缩|打包成 zip|打个包)/.test(g) && ps.length) return { tool: "zip", target: ps[0], label: "压缩" };
    if (/(解压|解开)/.test(g) && ps.length) return { tool: "unzip", target: ps[0], label: "解压" };
    // 9) 删除（危险档）
    if (/(删除|删掉|删了|清理掉)/.test(g) && ps.length) return { tool: "delete", target: ps[0], label: "删除（进 _backup）" };
    // 10) 写一份纯文本 / md（本地就能落盘：路径、文件名、扩展名照用户说的来）
    if (
      /(写一份|写一个|写个|生成一份|生成一个|生成个|做一份|做一个|做个|写一下|生成)/.test(g) &&
      /(说明|清单|方案|笔记|纪要|大纲|报告|总结|readme|文档|txt|文本|日志|自检|备忘|记录)/i.test(g)
    ) {
      // 文件名：认「文件名就叫 xxx.txt」「叫 xxx.txt」或句子里的 xxx.txt
      const fn =
        (g.match(/文件名?(?:就叫|叫做|叫|是|为)\s*[「“"']?([^\s，。；，。"'」]{2,80}?\.[A-Za-z0-9]{1,6})/) || [])[1] ||
        (g.match(/([^\s，。；\\/「」“”"'：:]{2,80}\.(?:txt|md|log|csv|json|ini))/i) || [])[1] ||
        "";
      // 目录：句子里出现的第一个「不像文件」的路径（以 \ 或 / 结尾，或没有扩展名）
      const dirHint = ps.find((p) => /[\\/]$/.test(p) || !/\.[A-Za-z0-9]{1,6}$/.test(p)) || "";
      const ttl = fn
        ? fn.replace(/\.[A-Za-z0-9]{1,6}$/, "")
        : (g.match(/(?:写一份|写一个|写个|生成一份|生成一个|生成个|做一份|做一个|做个)([^，。；]{2,40})/) || [])[1] || "说明";
      return { tool: "write", title: String(ttl).trim(), goal: g, file: fn, dir: dirHint, label: "写一份文本" };
    }
    // 11) 新建文件夹
    if (/(新建|创建).*(文件夹|目录)/.test(g) && ps.length) return { tool: "mkdir", target: ps[0], label: "新建文件夹" };
    // 12) 自定义工具：命中的关键词就走你自己写的命令模板（放在最后，不许抢内置的活）
    const ct = matchCustom(g);
    if (ct) return { tool: "custom", cid: ct.id, cmd: fillTpl(ct.cmd, g), label: "自定义：" + (ct.name || ct.id) };
    return null;
  }

  // ---------------------------------------------------------------- 执行
  async function execPlan(t, pl) {
    const owner = t.owner;
    if (!allow(pl.tool === "delete" || pl.tool === "script" || pl.tool === "custom" || pl.tool === "run" ? "danger" : "write")) {
      throw new Error("当前权限「" + permText() + "」不够干这活");
    }
    switch (pl.tool) {
      case "find": {
        const r = await findFiles(pl.q, {
          onTick: (n, f) => step(t, "扫描", "已翻 " + n + " 个文件，命中 " + f + " 个"),
          cancelCheck: () => checkCancel(t),
        });
        if (!r.hits.length) return { note: "翻了 " + r.scanned + " 个文件，没找到「" + (r.words || []).join(" ") + "」", artifacts: [] };
        const lines = ["# 找到 " + r.hits.length + " 个（按最近改过排序）", ""];
        r.hits.forEach((h, i) => {
          const kb = (h.size / 1024).toFixed(1);
          lines.push(i + 1 + ". " + h.path + "  ·  " + kb + " KB · " + new Date(h.mtime).toLocaleString());
        });
        const out = writeToProducts("找到_" + Date.now() + ".md", lines.join("\r\n"));
        try {
          shell.showItemInFolder(r.hits[0].path);
        } catch (_) {}
        return { note: "找到 " + r.hits.length + " 个，最近的是 " + r.hits[0].name + "（已在资源管理器里定位）", artifacts: [out] };
      }
      case "read": {
        const r = await summarize(pl.target, t.goal);
        return { note: "摘要好了：" + r.meta.chars + " 字 / " + r.meta.lines + " 行，已存进产物", artifacts: [r.out] };
      }
      case "list": {
        const r = await doList(pl.target);
        const lines = ["# 目录：" + r.dir, "", "共 " + r.total + " 项，按最近改过排前 80：", ""];
        r.rows.forEach((x) => lines.push("- " + (x.dir ? "[文件夹] " : "") + x.name + " · " + (x.dir ? "" : (x.size / 1024).toFixed(1) + " KB · ") + new Date(x.mtime).toLocaleString()));
        const out = writeToProducts("目录_" + Date.now() + ".md", lines.join("\r\n"));
        return { note: "列完了：共 " + r.total + " 项", artifacts: [out] };
      }
      case "ego": {
        if (!egoRun) throw new Error("ego 没接上（这台机器上没找到 ego-browser？）");
        step(t, "动手", "在 ego 浏览器里查：" + pl.q);
        return await egoRun(pl.q, t);
      }
      case "tr": {
        if (!trRun) throw new Error("翻译服务没接上（现成翻译都用不了？）");
        step(t, "动手", "翻译成 " + pl.to + "：" + short(pl.src, 30));
        const rr = await trRun(pl.src, pl.to);
        if (!rr || !rr.out) throw new Error((rr && rr.error) || "翻译没出结果");
        return { note: "译好了（走 " + (rr.via || "?") + "）：" + short(rr.out, 60), artifacts: [] };
      }
      case "rename": {
        if (!pl.to) throw new Error("没说改成什么名字");
        const b = await doRename(pl.from, pl.to);
        return { note: "已改名 → " + b, artifacts: [] };
      }
      case "move": {
        const b = await doMove(pl.from, pl.to);
        return { note: "已移动 → " + b, artifacts: [] };
      }
      case "copy": {
        const b = await doCopy(pl.from, pl.to);
        return { note: "已复制 → " + b, artifacts: [] };
      }
      case "delete": {
        const hard = /永久删除|彻底删/.test(t.goal);
        if (hard) {
          const ok = await confirm({
            title: "永久删除？",
            message: pl.target,
            detail: "这条不会留底，删了就真没了。只有「全部」权限能走到这一步。",
            buttons: ["确认永久删", "改成留底"],
          });
          if (!ok) {
            const r = await doDelete(pl.target, false);
            return { note: "没硬删，留底在：" + r.backup, artifacts: [] };
          }
        }
        // smart 模式碰上「重要的」才问他；不重要的一句话都不问，直接删
        if (!hard && backupMode() === "smart") {
          let st0 = null;
          try {
            st0 = await fsp.stat(pl.target);
          } catch (_) {
            st0 = null;
          }
          const imp = st0 ? importantOf(pl.target, st0) : "";
          if (imp) {
            let pick = 0;
            if (deps.pick) {
              pick = await deps.pick({
                title: "这个删了要留底吗？",
                message: pl.target + "（" + imp + "）",
                detail: "留底 = 挪进同盘的 _backup，能捡回来；直接删 = 真没了。",
                buttons: ["留底后删", "直接删", "算了"],
              });
            } else {
              pick = (await confirm({ title: "留底后删？", message: pl.target, detail: imp })) ? 0 : 2;
            }
            if (pick === 2) throw new Error("你选了「算了」，没动它");
            if (pick === 1) {
              const r1 = await doDelete(pl.target, true);
              return { note: "直接删了（没留底）：" + pl.target, artifacts: [] };
            }
          }
        }
        const r = await doDelete(pl.target, !!hard);
        return {
          note: r.hard ? "已删除：" + pl.target + "（" + r.why + "）" : "已删除，原件在备份：" + r.backup + "（" + r.why + "）",
          artifacts: [],
        };
      }
      case "zip": {
        const out = await doZip(pl.target);
        return { note: "压缩好了：" + path.basename(out), artifacts: [out] };
      }
      case "unzip": {
        const dir = await doUnzip(pl.target);
        return { note: "解压好了：" + dir, artifacts: [dir] };
      }
      case "mkdir": {
        const a = await doMkdir(pl.target);
        return { note: "文件夹建好：" + a, artifacts: [] };
      }
      case "write": {
        const body = buildDoc(pl.title, t.goal, t, pl.dir);
        let out = "";
        if (pl.file) {
          // 用户点名了文件名 → 就写到那儿；没给目录就落到产物目录
          const dir = pl.dir ? pl.dir : path.join(DATA_DIR, "products");
          if (/^c:/i.test(dir)) throw new Error("C 盘只读，换个盘（E:/D:）");
          const target = path.join(dir, pl.file);
          fs.mkdirSync(path.dirname(target), { recursive: true });
          fs.writeFileSync(target, body, "utf8");
          out = target;
        } else {
          out = writeToProducts(pl.title.replace(/[\\/:*?"<>|]/g, "_") + ".md", body);
        }
        return { note: "写好了：" + path.basename(out), artifacts: [out] };
      }
      case "codebase": {
        const r = await doCodebase(pl.dir, pl.files || []);
        // 一个 27 字节的脚本按 KB 取整会显示成 0 KB，看着像没写进去；小的按 B、大的按 KB 保留一位
        const sz = (n) => (n < 1024 ? n + " B" : (n / 1024).toFixed(1) + " KB");
        const list = r.rows.map((x) => x.name + "(" + sz(x.bytes) + ")").slice(0, 8).join("、");
        return {
          note: "工程写好了：" + r.dir + " 共 " + r.rows.length + " 个文件 / " + sz(r.total) + "（" + list + "）",
          artifacts: [],
        };
      }
      case "run": {
        const r = await runCommand(pl.cmd, t);
        return {
          note: (r.ok ? "自检通过（退出码 0）：" : "自检没通过（退出码 " + r.code + "）：") + r.text,
          artifacts: [r.out],
        };
      }
      case "docx":
      case "xlsx":
      case "pptx": {
        const spec = pl.tool === "docx" ? docxSpec(pl.goal) : pl.tool === "xlsx" ? xlsxSpec(pl.goal) : pptxSpec(pl.goal);
        const r = await runOffice(pl.tool, spec);
        if (!r.out) throw new Error("office.py " + pl.tool + " 没成：" + short(r.e, 150));
        return { note: "成稿好了：" + path.basename(r.out), artifacts: [r.out] };
      }
      case "pdftext": {
        if (!pl.target) throw new Error("要说清是哪一份 PDF（把路径带上）");
        const r = await runOffice("pdf-text", null, pl.target);
        if (!r.out) throw new Error("PDF 抽不出来：" + short(r.e, 150));
        return { note: "PDF 文字抽出来了：" + path.basename(r.out), artifacts: [r.out] };
      }
      case "diag": {
        const r = await diag();
        sayToAgent(owner, "体检完了，主要的几条我念给你听。");
        return { note: "体检完成，报告已存档", artifacts: [r.out], md: r.md };
      }
      case "custom": {
        if (!pl.cmd) throw new Error("命令模板算出来是空的（%1 没对上路径？）");
        const r = await runScript(pl.cmd, t);
        return { note: "自定义工具跑完，输出存成 " + path.basename(r.out), artifacts: [r.out] };
      }
      case "script": {
        const r = await runScript(pl.cmd || t.goal, t);
        return { note: "命令跑完了，输出已存档", artifacts: [r.out] };
      }
      default:
        throw new Error("不认识的工具：" + pl.tool);
    }
  }

  // ---------------------------------------------------------------- 聊天里顺口问的事，本地能答就直接答
  // 「列一下 E 盘根目录有哪些文件夹」这种：本地工具一秒能答的事实，扔给模型要等半分钟，还可能编。
  // 只放只读的招（列目录 / 找文件 / 体检），写和删绝不在这里偷偷干。
  async function askLocal(text) {
    const g = String(text || "").trim();
    if (!g || g.length > 240) return null;
    if (/(删|改名|重命名|移动|挪|复制|拷贝|压缩|解压|新建|创建|写|生成|导出|打包|执行|运行|跑|安装|卸载)/.test(g)) return null;
    let pl = null;
    try {
      pl = plan(g);
    } catch (_) {
      pl = null;
    }
    if (!pl) return null;
    // TOOL_META 是数组，按 id 找
    const meta = TOOL_META.find((x) => x.id === pl.tool);
    if (!meta || !meta.bounds || meta.bounds.io !== "read") return null;
    try {
      if (pl.tool === "list") {
        const r = await doList(pl.target);
        const dirs = r.rows.filter((x) => x.dir).map((x) => x.name);
        const files = r.rows.filter((x) => !x.dir).map((x) => x.name);
        const bits = [];
        if (dirs.length) bits.push(dirs.length + " 个文件夹——" + dirs.slice(0, 12).join("、") + (dirs.length > 12 ? "…" : ""));
        if (files.length) bits.push(files.length + " 个文件——" + files.slice(0, 8).join("、") + (files.length > 8 ? "…" : ""));
        return { ok: true, tool: "list", reply: short(pl.target + " 一共 " + r.total + " 项：" + (bits.join("；") || "里面是空的。"), 260) };
      }
      if (pl.tool === "find") {
        const r = await findFiles(pl.q, { ms: 6000 });
        if (!r.hits.length) return { ok: true, tool: "find", reply: "翻了 " + r.scanned + " 个文件，没找到「" + (r.words || []).join(" ") + "」" };
        return { ok: true, tool: "find", reply: "找到 " + r.hits.length + " 个，最近的几个：" + r.hits.slice(0, 4).map((h) => h.name).join("、") };
      }
      if (pl.tool === "tr") {
        if (!trRun) return { ok: false, tool: "tr", error: "翻译服务没接上" };
        const r = await trRun(pl.src, pl.to);
        if (!r || !r.out) return { ok: false, tool: "tr", error: (r && r.error) || "翻译服务没给出结果" };
        return { ok: true, tool: "tr", reply: r.out, via: r.via || "" };
      }
      if (pl.tool === "diag") {
        const r = await diag();
        const head = String(r.md || "")
          .split(/\r?\n/)
          .filter((l) => l.startsWith("- "))
          .slice(0, 4)
          .join("；");
        return { ok: true, tool: "diag", reply: short(head || "体检完了，报告在 " + r.out, 240) };
      }
      return null;
    } catch (e) {
      return { ok: false, tool: pl.tool, error: String((e && e.message) || e) };
    }
  }

  // 这活到底多大？7B 本地模型写得出「能用的系统」才怪——这种量直接交客户端，别拿一个 346 字节的页面糊弄人。
  function isBigProject(text) {
    const g = String(text || "");
    if (!g) return false;
    if (/(单页|一个页面|一个html|一个 html|一页|小工具|小脚本|小网页|示意|demo|示例)/i.test(g)) return false;
    const big = /(管理系统|管理后台|后台管理|后台系统|商城|电商|erp|crm|oa|小程序|app|前端|后端|全栈|微服务|数据库|多页面|整套|完整项目|项目|平台|系统|官网|网站|博客|论坛|脚手架|重构|部署|接口)/i;
    const make = /(做|开发|搭|建|写|搞|弄|实现|生成|设计|重构|部署)/;
    return big.test(g) && make.test(g);
  }

  // ------------------------------------------------ 真成稿：docx / xlsx / pptx / pdf
  // 走 office.py（python-docx / openpyxl / python-pptx / PyMuPDF）。
  // 内容还是「目标原话 + 骨架」：本地规则引擎不会编内容，真正的正文要模型或客户端补。
  // 但文件本身是真的——字体、表格边框、列宽、分页都是对的，能直接改、直接交。
  const PY_DEFAULT = "D:\\NewPython\\anzhaungbao\\Environment\\python.exe";

  function runOffice(cmd, spec, src) {
    return new Promise((res) => {
      const cfg = (S && S()) || {};
      const py = cfg.pyExe || PY_DEFAULT;
      const script = path.join(__dirname, "office.py");
      if (!fs.existsSync(script)) return res({ code: -1, e: "缺 office.py（应跟 main.js 放在一起）", out: "" });
      if (!fs.existsSync(py)) return res({ code: -1, e: "找不到 Python：" + py + "（控制台可改 pyExe）", out: "" });
      const outDir = path.join(DATA_DIR, "products");
      try {
        fs.mkdirSync(outDir, { recursive: true });
      } catch (_) {}
      const stamp = new Date().toISOString().replace(/[-:T]/g, "").slice(0, 14);
      const ext = { docx: ".docx", xlsx: ".xlsx", pptx: ".pptx", "pdf-text": ".md" }[cmd] || ".out";
      const out = path.join(outDir, (cmd === "pdf-text" ? "PDF文字_" : "成稿_") + stamp + ext);
      const args = [script, cmd, "--out", out];
      let tmp = "";
      if (spec) {
        tmp = path.join(DATA_DIR, "_spec_" + Date.now() + ".json");
        try {
          fs.writeFileSync(tmp, JSON.stringify(spec, null, 2), "utf8");
          args.push("--spec", tmp);
        } catch (e) {
          return res({ code: -1, e: "spec 写不进去：" + e.message, out: "" });
        }
      }
      if (src) args.push("--src", src);
      let o = "";
      let e = "";
      let p;
      try {
        p = spawn(py, args, {
          windowsHide: true,
          env: Object.assign({}, process.env, { PYTHONIOENCODING: "utf-8" }),
        });
      } catch (err) {
        if (tmp) try { fs.unlinkSync(tmp); } catch (_) {}
        return res({ code: -1, e: String(err && err.message), out: "" });
      }
      p.stdout.on("data", (d) => (o += d));
      p.stderr.on("data", (d) => (e += d));
      p.on("error", (err) => res({ code: -1, e: String(err && err.message), out: "" }));
      p.on("close", (code) => {
        if (tmp) try { fs.unlinkSync(tmp); } catch (_) {}
        if (code !== 0) return res({ code, e: e || o, out: "" });
        if (!fs.existsSync(out)) return res({ code: -1, e: "office.py 说成功但没看到文件", out: "" });
        log("[office] " + cmd + " -> " + out);
        res({ code: 0, e: "", out });
      });
    });
  }

  // 把一句话拆成能进文档的条目：按中文句号/分号/换行切，去掉太短的碎片
  function splitLines(goal, max) {
    return String(goal || "")
      .split(/[。；;\n]+/)
      .map((s) => s.replace(/^[\s\-·]+/, "").trim())
      .filter((s) => s.length >= 4)
      .slice(0, max || 8);
  }

  function pickTitle(goal) {
    const g = String(goal || "");
    const m = g.match(/(?:写一份|做一份|生成一份|写个|生成个|做个|来一份)([^，。；]{2,30})/);
    return (m && m[1].trim()) || "文档";
  }

  function docxSpec(goal) {
    const items = splitLines(goal, 8);
    return {
      title: pickTitle(goal),
      subtitle: "由 AI 桌宠生成 · " + new Date().toLocaleDateString("zh-CN"),
      blocks: [
        { type: "h1", text: "一、要做的这件事" },
        { type: "p", text: String(goal || "") },
        { type: "h1", text: "二、要点" },
        { type: "bullets", items: items.length ? items : ["（正文待补：把任务包交给客户端，或配 B 路 API）"] },
        {
          type: "quote",
          text: "文件本身是机器写出的真 .docx（中文字体、字号、表格边框都对）；正文骨架用你的原话铺底，成稿内容仍需模型或客户端补。",
        },
      ],
    };
  }

  function xlsxSpec(goal) {
    const items = splitLines(goal, 20);
    return {
      sheets: [
        {
          name: "清单",
          header: ["序号", "内容"],
          rows: (items.length ? items : ["（待填）"]).map((s, i) => [i + 1, s]),
        },
      ],
    };
  }

  function pptxSpec(goal) {
    const items = splitLines(goal, 12);
    return {
      title: pickTitle(goal),
      subtitle: "AI 桌宠生成 · " + new Date().toLocaleDateString("zh-CN"),
      blocks: [
        { type: "h1", text: "要做的这件事" },
        { type: "p", text: String(goal || "") },
        { type: "h1", text: "要点" },
        { type: "bullets", items: items.length ? items : ["（待补）"] },
      ],
    };
  }

  // 现场快照：自检/体检这类文档不能只有空槽，把此刻的真数据摆出来。
  // 全是这一秒读到的值（设置、名册、任务簿、磁盘、目录），不猜、不编。
  function snapLines(dir) {
    const s = S() || {};
    const out = [];
    const mc = s.modelCfg || {};
    out.push("- 大脑：" + (mc.provider || "未设") + " / " + (mc.model || "未设") + (mc.base_url ? "（" + mc.base_url + "）" : ""));
    out.push("- 路线：" + (s.relayToClient === false ? "本机模型" : "官方客户端接力"));
    const tr = Array.isArray(s.troupe) ? s.troupe : [];
    const nm = (id) => {
      try {
        const n = agentName(id);
        return n && n !== id ? n : id;
      } catch (_) {
        return id;
      }
    };
    out.push("- 在场：" + (tr.length ? tr.map(nm).join("、") : "都回屋了"));
    const extra = Array.isArray(s.customGirls) ? s.customGirls.length : 0;
    out.push("- 名册：内置 5 位" + (extra ? " + 自建 " + extra + " 位" : "") + "；当前对谁说话：" + nm(s.chatWith || "xinglan"));
    out.push("- 权限档：" + permText());
    const by = {};
    tasks.forEach((x) => {
      by[x.state] = (by[x.state] || 0) + 1;
    });
    out.push(
      "- 任务簿：" +
        tasks.length +
        " 条" +
        (tasks.length ? "（" + Object.keys(by).map((k) => (STATE_LABEL[k] || k) + " " + by[k]).join(" / ") + "）" : "")
    );
    try {
      const prod = path.join(DATA_DIR, "products");
      const n = fs.existsSync(prod) ? fs.readdirSync(prod).length : 0;
      out.push("- 产物目录：里面有 " + n + " 份");
    } catch (_) {}
    try {
      const st = fs.statfsSync("E:\\");
      const gb = ((st.bfree * st.bsize) / 1073741824).toFixed(1);
      out.push("- E 盘剩余：" + gb + " GB");
    } catch (_) {}
    const d = dir || path.join(DATA_DIR, "products");
    try {
      const n = fs.existsSync(d) ? fs.readdirSync(d).length : 0;
      out.push("- 落点：" + d + "（" + (fs.existsSync(d) ? "存在，" + n + " 个文件" : "还没建，写的时候建") + "）");
    } catch (_) {}
    return out;
  }

  // 写一份纯文本：头三行是「谁写的、什么时候、哪个任务」，剩下的才是结构。
  // 不是模型写的（本地不花钱），所以把「谁写的」写清楚，别让人以为是 AI 编的。
  function buildDoc(title, goal, t, dir) {
    const when = new Date().toLocaleString("zh-CN", { hour12: false });
    const who = t ? agentName(t.owner) || t.owner : "本地工具";
    const head = [
      "# " + title,
      "",
      "- 生成时间：" + when,
      "- 生成者：" + who + "（本地工具直接落盘，没走模型、没外包）",
      t ? "- 任务号：" + t.id + "　原话：" + String(goal || "") : "- 原话：" + String(goal || ""),
      "",
    ];
    // 自检 / 体检 / 巡检 / 状态这几种，正文先把现场的真数据铺上，不留空槽
    const isSnap = /自检|体检|巡检|状态快照|健康/i.test(String(title || "") + " " + String(goal || ""));
    if (isSnap) {
      const body = ["## 一、现场", ""].concat(snapLines(dir), [
        "",
        "## 二、结论",
        "- 以上数字都是写这份文件那一刻读到的；要一段人话结论，喊对应的客户端来读这份文件。",
        "",
        "## 三、下一步",
        "- ",
        "",
        "_数据由本地工具现读现写，没走模型、没编造。_",
      ]);
      return head.concat(body).join("\r\n");
    }
    const lines = head.concat([
      "## 一、结论",
      "- （这里给结论，先一句话说清）",
      "",
      "## 二、要点",
      "1. ",
      "2. ",
      "3. ",
      "",
      "## 三、下一步",
      "- ",
      "",
      "_骨架由本地工具生成。要成稿（Word/PPT/PDF）或要模型写正文，就喊对应的客户端。_",
    ]);
    return lines.join("\r\n");
  }

  // ---------------------------------------------------------------- 对外：接活
  async function run(goal, owner, opts) {
    const o = opts || {};
    const t = newTask(goal, owner, { by: o.by || "", parent: o.parent || "", route: o.route || "" });
    step(t, "接活", agentName(owner) + " 接了：" + short(goal, 120));
    if (!o.quiet) sayToAgent(owner, o.line || "收到：" + short(goal, 30) + "。我先看看怎么下手。");
    let pl = null;
    try {
      // o.plan：外面（模型那条路）已经把工具选好了，直接照着干，不再走规则
      pl = o.plan || plan(goal);
    } catch (e) {
      log("[task] 规划失败 " + e.message);
      step(t, "卡住", "挑工具时出错：" + e.message);
    }
    if (o.plan) step(t, "认活", "模型挑的工具：" + (pl ? pl.label || pl.tool : "没挑出来"));
    else step(t, "认活", pl ? "本地规则认出：" + (pl.label || pl.tool) : "本地规则没认出来");
    // 规模红线：管理系统/平台/网站/整套这种量，本地 7B 写出来就是个空壳 index.html。
    // 与其糊弄一张「工程写好了」，不如老实打包交客户端（route=client，卡片挂「等你」）。
    if (o.forceClient || (!o.plan && isBigProject(goal))) {
      const why = o.forceClient || "这活是「" + short(goal, 24) + "」这个量级的工程，本地小模型顶不住";
      step(t, "交接", why + "；直接交客户端");
      return toClient(t, owner, { line: "这活不是本地小工具的量，我打包交客户端了，粘进去就能开工。" });
    }
    // 本地工具能办 → 真干；办不了 → 出任务包（不装样子）
    if (!pl || (pl.tool === "script" && !pl.cmd)) {
      step(t, "交接", "本地这摊活干不了，准备交客户端");
      return toClient(t, owner);
    }
    // 走到这儿是本地真干；如果这份 plan 是模型挑的（o.route=model），卡片上标「模型」
    set(t, { state: "running", note: pl.label, route: o.route || (pl.tool === "ego" ? "ego" : "local") });
    step(t, "动手", pl.label);
    if (!o.quiet) sayToAgent(owner, "开工：" + short(pl.label, 40));
    try {
      const r = await withLock(owner, t, async () => {
        checkCancel(t);
        await checkHold(t);
        const rr = await execPlan(t, pl);
        checkCancel(t);
        return rr;
      });
      set(t, { state: "done", note: r.note || "做完了", artifacts: (r.artifacts || []).concat(t.artifacts || []) });
      step(t, "结果", r.note || "做完了");
      (r.artifacts || []).forEach((a) => step(t, "产物", String(a)));
      if (!o.quiet) {
        sayToAgent(owner, "好了。" + (r.note || "做完了"));
        if (r.md) sayToAgent(owner, short(r.md.split(/\r?\n/).find((l) => l.startsWith("- ")) || "", 60));
      }
      log("[task] 完成 " + t.id + " " + short(goal, 30) + " → " + short(r.note, 60));
      deps.onTaskDone && deps.onTaskDone(t);
      return t;
    } catch (e) {
      const msg = String((e && e.message) || e);
      set(t, { state: "fail", note: msg });
      step(t, "卡住", msg);
      if (!o.quiet) sayToAgent(owner, "没干成：" + short(msg, 80));
      log("[task] 失败 " + t.id + " " + short(goal, 30) + " → " + short(msg, 80));
      return t;
    }
  }

  // ---------------------------------------------------------------- 模型这条路的入口
  // 规则（plan）是「手写的判断」，兜不住所有说法；模型能听懂人话，但模型只会「说要调哪个工具」。
  // 这里把模型的工具调用翻成内部 plan —— 认得的工具才放行，参数缺了就不出手。
  // 安全底线不动：真正动手还是走 execPlan（权限档 + 危险命令黑名单 + 备份策略）。
  function planFromTool(name, args) {
    const a = args && typeof args === "object" ? args : {};
    const s = (k) => String(a[k] == null ? "" : a[k]).trim();
    const n = String(name || "").replace(/^tools?[._]/, "");
    switch (n) {
      case "find": {
        const q = s("q") || s("keyword") || s("keywords") || s("name");
        return q ? { tool: "find", q, label: "找文件：" + q } : null;
      }
      case "read": {
        const p = s("path") || s("target");
        return p ? { tool: "read", target: p, label: "读并出摘要：" + path.basename(p) } : null;
      }
      case "list": {
        const p = s("path") || s("target");
        return p ? { tool: "list", target: p, label: "列目录：" + p } : null;
      }
      case "diag":
        return { tool: "diag", label: "只读体检（磁盘/内存/进程/自启/系统报错）" };
      case "pdftext": {
        const p = s("path") || s("target");
        return p ? { tool: "pdftext", target: p, label: "抽 PDF 文字" } : null;
      }
      case "write": {
        const file = s("file") || s("filename");
        const body = s("content") || s("text") || s("goal");
        if (!file && !body) return null;
        return {
          tool: "write",
          title: s("title") || (file ? file.replace(/\.[^.]+$/, "") : "说明"),
          goal: body || "写 " + file,
          file,
          dir: s("dir") || s("directory") || "",
          label: "写一份文本",
        };
      }
      case "docx":
      case "xlsx":
      case "pptx": {
        const g2 = s("goal") || s("content") || s("title");
        return g2 ? { tool: n, goal: g2, label: "写成 " + n.toUpperCase() } : null;
      }
      case "mkdir": {
        const p = s("path") || s("target");
        return p ? { tool: "mkdir", target: p, label: "新建文件夹" } : null;
      }
      case "rename": {
        const f = s("from") || s("path") || s("src");
        const to = s("to") || s("new_name") || s("name");
        return f && to ? { tool: "rename", from: f, to, label: "改名" } : null;
      }
      case "move":
      case "copy": {
        const f = s("from") || s("src") || s("path");
        const to = s("to") || s("dst") || s("dest") || s("target");
        return f && to ? { tool: n, from: f, to, label: n === "move" ? "移动" : "复制" } : null;
      }
      case "zip":
      case "unzip": {
        const p = s("path") || s("target");
        return p ? { tool: n, target: p, label: n === "zip" ? "压缩" : "解压" } : null;
      }
      case "delete": {
        const p = s("path") || s("target");
        return p ? { tool: "delete", target: p, label: "删除（按备份策略）" } : null;
      }
      case "script": {
        const c = s("command") || s("cmd");
        return c ? { tool: "script", cmd: c, label: "跑命令" } : null;
      }
      case "codebase": {
        const dir = s("dir") || s("directory") || s("path");
        let files = a.files || a.list;
        if (typeof files === "string") {
          try {
            files = JSON.parse(files);
          } catch (_) {
            files = null;
          }
        }
        if (!dir || !Array.isArray(files) || !files.length) return null;
        const clean = files
          .filter((f) => f && (f.name || f.path) && f.content != null)
          .map((f) => ({ name: String(f.name || f.path), content: String(f.content) }))
          .slice(0, 20);
        if (!clean.length) return null;
        return { tool: "codebase", dir, files: clean, label: "写工程：" + path.basename(dir) + "（" + clean.length + " 个文件）" };
      }
      case "run": {
        const c = s("command") || s("cmd");
        return c ? { tool: "run", cmd: c, label: "跑自检命令" } : null;
      }
      default: {
        if (/^custom:/.test(n)) {
          const id = n.slice(7);
          const ct = customList().find((c) => c.id === id);
          if (ct) return { tool: "custom", cid: ct.id, cmd: fillTpl(ct.cmd, s("text") || s("goal") || ""), label: "自定义：" + ct.name };
        }
        return null;
      }
    }
  }

  // 按外部给定的 plan 直接干（模型那条路用；卡片、任务记录、锁、通知全复用 run）
  function runPlan(goal, pl, owner, opts) {
    // 这份 plan 是模型挑出来的（不是本地规则认出来的），卡片上就标「模型」
    const o = Object.assign({ route: "model" }, opts || {}, { plan: pl });
    return run(goal, owner, o);
  }

  // ---------------------------------------------------------------- 派活
  function pickKind(goal) {
    const g = String(goal || "");
    for (const [k, re] of KIND_RES) {
      if (re.test(g)) return k;
    }
    return "other";
  }
  function defaultAgentFor(kind) {
    const tbl = S().delegateTable || {};
    const v = tbl[kind];
    if (v === "host") return hostAgentId();
    if (v && agentName(v)) return v;
    return KIND_DEF[kind] ? KIND_DEF[kind].def : hostAgentId();
  }
  function agentFor(kind) {
    const a = defaultAgentFor(kind);
    return a === "host" ? hostAgentId() : a;
  }

  // 判断一句话是不是「活」。宁严勿松：闲聊、问能力、让我记事都不算。
  function isTaskText(text) {
    const t = String(text || "").trim();
    if (!t || t.length > 600) return false;
    if (/[？?]$/.test(t) || /(吗|嘛)$/.test(t) || /(能不能|可不可以|会不会|能做|你会|你能|你可以|怎么办)/.test(t)) return false;
    if (/(记住|记一下|别忘|提醒我|叫我|你叫|你记得|亲密度|喜欢你|陪我聊|讲个|说个|唱)/.test(t)) return false;
    // 「列一下 / 数一下 / 看一下 / 查一下」这类也是活：它会真的去翻盘、有产出、能点开看流水，
    // 不该在聊天里答一句就完（小活也要挂卡、也要能监工）
    const hasVerb = /(帮我|给我|替我|帮忙|把|找|搜|整理|归档|改名|重命名|移动|挪|复制|拷贝|删除|删掉|清理|压缩|解压|打包|转换|导出|生成|写一份|做一份|做一个|做个|搭一个|搭个|搞一个|搞个|弄一个|开发|设计|读一下|看看|总结|汇总|统计|修复|修|排查|诊断|跑一下|执行|备份|新建|创建|列一下|列个|列出|列清单|罗列|数一下|数数|查一下|看一下|扫一下|盘一下|清点|体检|检查)/.test(t);
    const hasObj = /(文件|文件夹|目录|文档|表格|excel|xlsx|word|docx|ppt|pdf|图片|照片|日志|脚本|代码|电脑|磁盘|系统|桌面|路径|批量|简历|报告|邮件|合同|说明|清单|方案|纪要|readme|网站|网页|页面|后台|平台|程序|应用|接口|api|E盘|D盘|[A-Za-z]:\\)/i.test(t);
    if (!hasVerb || !hasObj) return false;
    // 「打开豆包」「把豆包喊上来」是唤客户端/唤人，不是干活
    if (/(打开|启动|唤起|叫|喊|请).{0,6}(豆包|gpt|chatgpt|claude|deepseek|dsh|客户端|工作台|浏览器)/i.test(t) && !/(文件|文件夹|目录|路径)/.test(t)) return false;
    return true;
  }

  // ---------------------------------------------------------------- 控制台
  function state() {
    return {
      permLevel: permLevel(),
      permText: permText(),
      autoDelegate: S().autoDelegate === "auto" ? "auto" : "ask",
      allowChain: !!S().allowChain,
      workLock: S().workLock !== false,
      taskCard: S().taskCard !== false,
      startChatBar: !!S().startChatBar,
      startVoice: !!S().startVoice,
      roots: roots(),
      backupMode: backupMode(),
      toolBrain: S().toolBrain !== false,
      toolHops: Number(S().toolHops || 3),
      toolHopsApi: Number(S().toolHopsApi || 8),
      toolTimeout: Number(S().toolTimeout || 120),
      engineerFree: S().engineerFree === true,
      delegateTable: Object.assign({}, KIND_DEF && Object.fromEntries(Object.keys(KIND_DEF).map((k) => [k, agentFor(k)])), S().delegateTable || {}),
      kinds: Object.keys(KIND_DEF).map((k) => ({ key: k, label: KIND_DEF[k].label, def: KIND_DEF[k].def, cur: agentFor(k) })),
      lock: lock ? { owner: lock.owner, name: agentName(lock.owner), at: lock.at } : null,
      tasks: tasks.slice(0, 20).map((t) => ({
        id: t.id, goal: short(t.goal, 60), owner: t.owner, ownerName: agentName(t.owner),
        state: t.state, stateLabel: STATE_LABEL[t.state] || t.state, note: short(t.note, 80), at: t.at, ended: t.ended,
        route: t.route || "", client: t.client || "",
        artifacts: t.artifacts || [],
        // 频道里那条时间线：最近 60 步够看了，翻更早的走 ctl:task:get
        steps: (t.steps || []).slice(-60),
        cancel: !!t.cancel,
        // 人机同屏：hold=你正在接手；ego=这件事已经挪到 ego 的任务空间里
        hold: !!t.hold,
        ego: t.ego || "",
        egoRound: Number(t.egoRound || 1),
        inbox: (t.inbox || []).slice(-5),
      })),
    };
  }

  // ---------------------------------------------------------------- 工具清单（给控制台看）
  // 内置 17 个在 TOOL_META 里；自定义的存 settings.customTools。
  // 次数/成功/失败不是另存一份计数，而是拿历史任务的原话重跑 plan() 反推出来的
  // —— 这样接控制台之前的老任务也能统计进来，不用重建账本。
  function toolKey(pl) {
    if (!pl) return "";
    return pl.tool === "custom" ? "custom:" + (pl.cid || "") : pl.tool;
  }
  function toolStats() {
    const m = {};
    tasks.forEach((t) => {
      let pl = null;
      try {
        pl = plan(t.goal);
      } catch (_) {
        return;
      }
      const k = toolKey(pl);
      if (!k) return;
      const o = m[k] || (m[k] = { count: 0, ok: 0, fail: 0, last: 0, lastGoal: "" });
      o.count++;
      if (t.state === "done") o.ok++;
      else if (t.state === "fail") o.fail++;
      const at = t.ended || t.at || 0;
      if (at > o.last) {
        o.last = at;
        o.lastGoal = short(t.goal, 46);
      }
    });
    return m;
  }

  const CUSTOM_MAX = 20;
  function customList() {
    const a = S().customTools;
    return Array.isArray(a) ? a.filter((x) => x && x.id && x.cmd) : [];
  }
  function customSave(tool) {
    const o = tool && typeof tool === "object" ? tool : {};
    const name = String(o.name || "").trim();
    const cmd = String(o.cmd || "").trim();
    const words = (Array.isArray(o.words) ? o.words : String(o.words || "").split(/[,，、\s]+/))
      .map((s) => String(s).trim())
      .filter(Boolean)
      .slice(0, 8);
    if (!name) return { ok: false, error: "给它起个名字" };
    if (name.length > 24) return { ok: false, error: "名字别超过 24 字" };
    if (!cmd) return { ok: false, error: "命令模板不能空" };
    if (cmd.length > 400) return { ok: false, error: "命令模板太长（400 字以内）" };
    // 黑名单要看两遍：模板原文一遍，把 %1 填成 C:\x 再看一遍
    // —— 不然存一个 `format %1` 当时看着人畜无害，跑起来就是格盘
    const probe = cmd.replace(/%[1-9]/g, 'C:\\x').replace(/%\*/g, 'C:\\x');
    for (const re of SCRIPT_BLACK) {
      if (re.test(cmd) || re.test(probe)) return { ok: false, error: "这条命令碰到黑名单（" + re + "），存不了" };
    }
    if (!words.length) return { ok: false, error: "至少给一个触发词，不然她认不出来" };
    const s = S();
    const arr = (Array.isArray(s.customTools) ? s.customTools : []).slice();
    const rawId = String(o.cid || o.id || "").replace(/^custom:/, "");
    const id = rawId || "ct" + Date.now().toString(36);
    // 入参说明：允许写成 "键:说明" 一行一条，或直接给对象；给的是人看的口径，模板里用 %1 %* 取值
    let params = o.params && typeof o.params === "object" ? o.params : {};
    if (typeof o.params === "string") {
      params = {};
      o.params.split(/\r?\n/).forEach((line) => {
        const m = String(line).match(/^\s*([%A-Za-z0-9_\u4e00-\u9fa5]{1,20})\s*[:：=]\s*(.{0,60})$/);
        if (m) params[m[1]] = { t: "text", need: true, d: m[2] || "说明" };
      });
    }
    const pn = Object.keys(params).length;
    const bt = Math.max(10, Math.min(300, Number(o.timeout) || 120));
    const rec = {
      id,
      name,
      words,
      cmd,
      args: String(o.args || "%1（路径）").slice(0, 40),
      params,
      bounds: {
        where: String(o.where || "工作根内（E:/D:），C 盘只读").slice(0, 120),
        io: o.readonly ? "read" : "del",
        need: "all",
        timeout: bt,
        out: "stdout 6000 字内，超时杀掉",
      },
      at: Date.now(),
    };
    log(`[tool] 自建工具入参 ${pn} 个、超时 ${bt}s`);
    const i = arr.findIndex((x) => x && x.id === id);
    if (i >= 0) arr[i] = rec;
    else {
      if (arr.length >= CUSTOM_MAX) return { ok: false, error: "最多 " + CUSTOM_MAX + " 个，先删一个" };
      arr.push(rec);
    }
    s.customTools = arr;
    saveSettings();
    log("[tool] 存下自定义工具 " + id + " " + name + " → " + short(cmd, 60));
    return { ok: true, id, list: customList() };
  }
  function customDel(id) {
    const key = String(id || "").replace(/^custom:/, "");
    const s = S();
    s.customTools = (Array.isArray(s.customTools) ? s.customTools : []).filter((x) => x && x.id !== key);
    saveSettings();
    log("[tool] 删掉自定义工具 " + key);
    return { ok: true, list: customList() };
  }
  // 命中判定：触发词只要出现一个就算。宁可按字面匹配，也别让模型猜。
  function matchCustom(g) {
    const list = customList();
    for (const c of list) {
      const ws = Array.isArray(c.words) ? c.words : [];
      for (const w of ws) if (w && String(g).indexOf(w) >= 0) return c;
    }
    return null;
  }
  // 命令模板：%1 %2 %3 = 句子里的第几个路径（自动加引号），%* = 整句原话
  function fillTpl(tpl, g) {
    const ps = pathsIn(g);
    let out = String(tpl || "");
    out = out.replace(/%([1-9])/g, (_m, n) => {
      const p = ps[Number(n) - 1];
      return p ? '"' + String(p).replace(/"/g, "") + '"' : "";
    });
    out = out.replace(/%\*/g, '"' + String(g).replace(/"/g, "'") + '"');
    return out.trim();
  }

  // 能力台分组：本机（动这台电脑）/ 外网（出网取数）/ 别人的手 / 说明书
  // 「用在哪」不靠人拍脑袋，直接按边界推：只读的招在对话里也能用，要写要删的只能干活时用
  function catOf(x) {
    return x.id === "tr" ? "net" : "local";
  }
  function usedOf(x) {
    const b = x.bounds || {};
    return b.io === "read" ? "对话 · 干活" : "干活";
  }
  function catalog() {
    const st = toolStats();
    const out = TOOL_META.map((x) => {
      const o = st[x.id] || {};
      return Object.assign({}, x, {
        count: o.count || 0, ok: o.ok || 0, fail: o.fail || 0,
        last: o.last || 0, lastGoal: o.lastGoal || "", builtin: true,
        cat: catOf(x), used: usedOf(x), src: "自建", state: "通",
      });
    });
    customList().forEach((c) => {
      const o = st["custom:" + c.id] || {};
      out.push({
        id: "custom:" + c.id,
        cid: c.id,
        name: c.name || c.id,
        group: "自定义",
        risk: "danger",
        args: c.args || "%1（路径）",
        params: c.params || {},
        bounds: c.bounds || { where: "工作根内", io: "del", need: "all", timeout: 120, out: "stdout 6000 字内" },
        how: (c.words || []).join(" / "),
        cmd: c.cmd || "",
        count: o.count || 0, ok: o.ok || 0, fail: o.fail || 0,
        last: o.last || 0, lastGoal: o.lastGoal || "", builtin: false,
        cat: "local", used: "干活", src: "自建", state: "通",
      });
    });
    return out;
  }

  function setPref(k, v) {
    const s = S();
    if (k === "permLevel") {
      if (["read", "write", "all"].indexOf(String(v)) < 0) return { ok: false, error: "只能 read/write/all" };
      s.permLevel = String(v);
    } else if (k === "autoDelegate") {
      s.autoDelegate = v === "auto" ? "auto" : "ask";
    } else if (k === "allowChain") s.allowChain = !!v;
    else if (k === "workLock") s.workLock = !!v;
    else if (k === "backupMode") {
      if (["always", "smart", "never"].indexOf(String(v)) < 0) return { ok: false, error: "只能 always/smart/never" };
      s.backupMode = String(v);
    }
    else if (k === "taskCard") s.taskCard = !!v;
    else if (k === "toolBrain") s.toolBrain = !!v;
    else if (k === "toolHops") s.toolHops = Math.max(1, Math.min(5, Number(v) || 3));
    else if (k === "toolTimeout") s.toolTimeout = Math.max(15, Math.min(300, Number(v) || 120));
    else if (k === "engineerFree") s.engineerFree = !!v;
    else if (k === "toolHopsApi") s.toolHopsApi = Math.max(1, Math.min(12, Number(v) || 8));
    else if (k === "startChatBar") s.startChatBar = !!v;
    else if (k === "startVoice") s.startVoice = !!v;
    else if (k === "delegate") {
      const d = v || {};
      s.delegateTable = s.delegateTable || {};
      for (const key of Object.keys(d)) {
        if (!KIND_DEF[key]) continue;
        const who = String(d[key] || "");
        if (who === "host" || agentName(who)) s.delegateTable[key] = who;
      }
    } else return { ok: false, error: "未知设置：" + k };
    saveSettings();
    refresh();
    return { ok: true, key: k, value: v };
  }

  return {
    run,
    runPlan,
    planFromTool,
    plan,
    isTaskText,
    pickKind,
    agentFor,
    defaultAgentFor,
    state,
    setPref,
    tasks: () => tasks,
    // 任务频道：按号取一件活的全部流水 / 叫停 / 插一句话
    taskById,
    taskSteps: (id) => {
      const t = taskById(id);
      return t ? { id: t.id, goal: t.goal, state: t.state, note: t.note, route: t.route || "", client: t.client || "", owner: t.owner, ownerName: agentName(t.owner), at: t.at, ended: t.ended, artifacts: t.artifacts || [], steps: t.steps || [], inbox: t.inbox || [], cancel: !!t.cancel, hold: !!t.hold, ego: t.ego || "", egoRound: Number(t.egoRound || 1) } : null;
    },
    step,
    cancelTask,
    nudgeTask,
    holdTask,
    releaseTask,
    markEgo,
    // ego 那条路：main 把「在 ego 浏览器里跑一轮」的执行体塞进来（work 不认识 ego 的 API）
    setEgoRunner: (fn) => {
      egoRun = typeof fn === "function" ? fn : null;
    },
    // 翻译那条路：main 把「调现成翻译服务」的执行体塞进来（work 不认识外网地址）
    setTrRunner: (fn) => {
      trRun = typeof fn === "function" ? fn : null;
    },
    // 菜单/对话里随手翻一句：直接借注入的执行体，不落产物、不挂卡
    translate: async (src, to) => {
      if (!trRun) return { error: "翻译服务没接上" };
      try {
        return await trRun(String(src || ""), String(to || "zh-CN"));
      } catch (e) {
        return { error: String((e && e.message) || e) };
      }
    },
    permLevel,
    permText,
    allow,
    backupMode,
    roots,
    // 控制台「本地工具」页用：清单 + 增删自定义工具 + 只看不跑的解析
    catalog,
    customList,
    customSave,
    customDel,
    planFor: (text) => plan(String(text || "")),
    // 聊天那条路用：只读的活本地能答就答（列目录 / 找文件 / 体检），答不了返回 null 再走模型
    askLocal,
    // 规模判断：管理系统/平台/网站这种量，别让本地小模型拿空壳页面糊弄
    isBigProject,
    // 自检用：不经过自然语言，直接拿一句话跑一遍
    _test: { findFiles, summarize, diag, plan, doList },
    // 自检用：直接生成一份文件，验证 office.py + python 这条路通不通
    officeCheck: (cmd, spec, src) => runOffice(cmd, spec, src),
  };
};
