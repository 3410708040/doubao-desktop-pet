// 控制台窗口的预加载：只暴露一组窄接口，不给控制台任何 fs / shell 能力
const { contextBridge, ipcRenderer } = require("electron");

contextBridge.exposeInMainWorld("petCtl", {
  authState: () => ipcRenderer.invoke("ctl:auth:state"),
  auth: (pin) => ipcRenderer.invoke("ctl:auth", pin),
  authOff: (pin) => ipcRenderer.invoke("ctl:auth:off", pin),
  recover: (code) => ipcRenderer.invoke("ctl:recover", code),
  lock: () => ipcRenderer.invoke("ctl:lock"),
  state: () => ipcRenderer.invoke("ctl:state"),
  addFact: (text, tag, scope) => ipcRenderer.invoke("ctl:fact:add", { text, tag, scope }),
  delFact: (id) => ipcRenderer.invoke("ctl:fact:del", { id }),
  setModel: (cfg) => ipcRenderer.invoke("ctl:model:set", cfg),
  listModels: () => ipcRenderer.invoke("ctl:model:list"),
  testModel: (cfg) => ipcRenderer.invoke("ctl:model:test", cfg),
  setVoice: (cfg) => ipcRenderer.invoke("ctl:voice:set", cfg),
  tryVoice: (payload) => ipcRenderer.invoke("ctl:voice:try", payload),
  logs: (opts) => ipcRenderer.invoke("ctl:logs", opts),
  logsOpen: () => ipcRenderer.invoke("ctl:logs:open"),
  // 关于页的路径：点一下就打开（目录进资源管理器，文件定位到所在文件夹）
  pathOpen: (key) => ipcRenderer.invoke("ctl:path:open", key),
  setRelay: (on) => ipcRenderer.invoke("ctl:relay", on),
  // 通用偏好：bubbleSec / statusBubble / sayBubble / affinityBadge / scale:<id> / tune:<key>
  setPref: (key, value) => ipcRenderer.invoke("ctl:pref", key, value),
  // 干活：权限档位 / 派活表 / 启动默认 / 工作锁 / 任务小卡 + 任务记录 + 本机客户端扫描
  workState: () => ipcRenderer.invoke("ctl:work:state"),
  workSet: (patch) => ipcRenderer.invoke("ctl:work:set", patch),
  appsScan: () => ipcRenderer.invoke("ctl:apps:scan"),
  appsPick: () => ipcRenderer.invoke("ctl:apps:pick"),
  tasksClear: () => ipcRenderer.invoke("ctl:tasks:clear"),
  // 本地工具：清单 / 只看不跑 / 真跑 / 自定义增删
  toolsList: () => ipcRenderer.invoke("ctl:tools:list"),
  toolPlan: (text) => ipcRenderer.invoke("ctl:tool:plan", text),
  toolRun: (text) => ipcRenderer.invoke("ctl:tool:run", text),
  toolSave: (tool) => ipcRenderer.invoke("ctl:tools:save", tool),
  toolDel: (id) => ipcRenderer.invoke("ctl:tools:del", id),
  // 任务频道：按号取全部流水 / 叫停 / 插一句话
  taskGet: (id) => ipcRenderer.invoke("ctl:task:get", id),
  taskCancel: (id) => ipcRenderer.invoke("ctl:task:cancel", id),
  taskNudge: (id, text) => ipcRenderer.invoke("ctl:task:nudge", { id, text }),
  // 接管 / 交回 / 丢给 ego：人机同屏干同一件活
  taskHold: (id) => ipcRenderer.invoke("ctl:task:hold", id),
  taskRelease: (id) => ipcRenderer.invoke("ctl:task:release", id),
  taskEgo: (id) => ipcRenderer.invoke("ctl:task:ego", id),
  taskEgoAgain: (id) => ipcRenderer.invoke("ctl:task:egoagain", id),
  taskEgoLog: (id) => ipcRenderer.invoke("ctl:task:egolog", id),
  // 模型接工具：现状 / 只看它会选哪个（不跑） / 真跑一轮
  brainState: () => ipcRenderer.invoke("ctl:brain:state"),
  brainTry: (text) => ipcRenderer.invoke("ctl:brain:try", text),
  brainRun: (text) => ipcRenderer.invoke("ctl:brain:run", text),
  // 调参：表由主进程给（加参数只改 main.js 的 TUNE_DEFS），控制台照着渲染
  tuneList: () => ipcRenderer.invoke("ctl:tune:list"),
  tuneReset: () => ipcRenderer.invoke("ctl:tune:reset"),
  setPersona: (id) => ipcRenderer.invoke("ctl:persona", id),
  // 控制台「当前查看」切人（看板/记忆/亲密度/音色/模型跟着切）
  whoPick: (id) => ipcRenderer.invoke("ctl:who:pick", id),
  // 角色页：给某个人单独存人设 / 让他现在就上场
  setSystem: (who, text) => ipcRenderer.invoke("ctl:persona:system", { who, text }),
  personaUse: (who) => ipcRenderer.invoke("ctl:persona:use", who),
  personaSync: () => ipcRenderer.invoke("ctl:persona:sync"),
  personaGet: (who) => ipcRenderer.invoke("ctl:persona:get", who),
  // 形象名册：加一位 / 删一位 / 挑立绘图
  girlAdd: (cfg) => ipcRenderer.invoke("ctl:girl:add", cfg),
  girlDel: (id) => ipcRenderer.invoke("ctl:girl:del", { id }),
  girlPickImage: () => ipcRenderer.invoke("ctl:girl:pickImage"),
  troupe: (id) => ipcRenderer.invoke("ctl:troupe", id),
  openClient: (id) => ipcRenderer.invoke("ctl:open", id),
  act: (name) => ipcRenderer.invoke("ctl:act", name),
  restartBackend: () => ipcRenderer.invoke("ctl:backend:restart"),
  clearTurns: () => ipcRenderer.invoke("ctl:turns:clear"),
  onState: (fn) => {
    ipcRenderer.on("ctl:push", (_e, data) => {
      try {
        fn(data);
      } catch (_) {}
    });
  },
});
