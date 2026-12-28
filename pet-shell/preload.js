// 预加载脚本：把 Open-LLM-VTuber 前端期望的 window.api / window.electron 补齐，
// 这样它自己就会切到 pet 模式、响应 mic-toggle 等 IPC 指令。

const { contextBridge, ipcRenderer, webFrame } = require("electron");

// ---------------------------------------------------------------- WebSocket 早期钩子
// 为什么要在 preload 里就挂：底座的 ws 往往在页面脚本一开头就 new 出来，
// 而主进程那套完整的钩子要等 dom-ready 才注入 —— 那时候 ws 早就建好了，
// 我们永远拿不到它的 message 处理器，于是「直接给前端投一条 start-mic 来开麦」
// 这条路一直 no-handler，只能退回有状态的「切换」指令，表现就是开麦时快时慢、
// 偶尔点了没反应。
// 这里只做一件事：包一层 WebSocket 构造函数，把前端的 message 处理器存到
// window.__dbWsMsg（不拦截、不解析），剩下的解析/拦截仍由 dom-ready 那套管。
const WS_PRE_HOOK = `(function(){
  // 底座默认 autoStopMic=true：说完一句就把 VAD 销毁（日志里的「Stopping VAD」），
  // 于是「在听」亮一下就没了，第二句怎么说都没反应。桌宠要的是常开，
  // 这里在页面脚本起来之前把它按成 false（值本身是底座支持的开关，不是改它代码）。
  try {
    if (localStorage.getItem('autoStopMic') !== 'false') localStorage.setItem('autoStopMic', 'false');
  } catch (e) {}
  try {
    var W = window.WebSocket;
    if (!W || W.__dbPreHooked) return;
    function Wrapped(url, protocols) {
      var ws = protocols === undefined ? new W(url) : new W(url, protocols);
      // 先把「听得见」这一条挂上：底座的 ws 往往在本脚本执行完就建好了，
      // 等 dom-ready 那套钩子再挂已经晚了（消息早开始流了）。
      // 注意：这段是注入到**页面上下文**跑的，那里没有 ipcRenderer，
      // 只能走 contextBridge 暴露的 window.dbBridge（运行时才调用，那时已经就绪）。
      try {
        ws.addEventListener('message', function (ev) {
          try {
            if (typeof ev.data !== 'string') return;
            var head = ev.data.slice(0, 60);
            if (head.indexOf('user-input-transcription') < 0) return;
            var d = JSON.parse(ev.data);
            if (!d || typeof d.text !== 'string' || !d.text.trim()) return;
            if (d.type !== 'user-input-transcription') return;
            window.__dbLastAsr = d.text;
            window.__dbLastAsrAt = Date.now();
            if (window.dbBridge && window.dbBridge.heard) window.dbBridge.heard(d.text);
          } catch (e) {}
        });
      } catch (e) {}
      try {
        var om = null;
        Object.defineProperty(ws, 'onmessage', {
          configurable: true,
          get: function () { return om; },
          set: function (fn) {
            if (typeof fn !== 'function') { om = fn; return; }
            om = fn;
            try { window.__dbWsMsg = fn; } catch (e) {}
            try { window.__dbWsMsgPet = 'onmessage'; } catch (e) {}
          }
        });
      } catch (e) {}
      try {
        var add = ws.addEventListener.bind(ws);
        ws.addEventListener = function (t, fn, o) {
          if (t === 'message' && typeof fn === 'function') {
            try { window.__dbWsMsg = fn; } catch (e) {}
            try { window.__dbWsMsgPet = 'addEventListener'; } catch (e) {}
          }
          return add(t, fn, o);
        };
      } catch (e) {}
      // 发出方向也数一下类型：对着麦说话没反应时，靠它分得清是「音频根本没上去」
      // 还是「上去了但断句没触发」。只读开头一小段的 "type"，不解析大数组。
      try {
        var raw = ws.send.bind(ws);
        ws.send = function (d) {
          try {
            if (typeof d === 'string') {
              var k = d.indexOf('"type":"');
              if (k >= 0 && k < 220) {
                var e2 = d.indexOf('"', k + 8);
                var t2 = d.substring(k + 8, e2);
                var c = window.__dbWsSent || (window.__dbWsSent = {});
                c[t2] = (c[t2] || 0) + 1;
              }
            }
          } catch (e) {}
          return raw(d);
        };
      } catch (e) {}
      try { window.__dbLastWs = ws; } catch (e) {}
      return ws;
    }
    Wrapped.prototype = W.prototype;
    Wrapped.CONNECTING = 0; Wrapped.OPEN = 1; Wrapped.CLOSING = 2; Wrapped.CLOSED = 3;
    Wrapped.__dbPreHooked = true;
    window.WebSocket = Wrapped;
  } catch (e) {}
})();`;
try {
  webFrame.executeJavaScript(WS_PRE_HOOK);
} catch (_) {}

const subtitleSubscribers = new Set();

ipcRenderer.on("db-toggle-input-subtitle", () => {
  subtitleSubscribers.forEach((fn) => {
    try {
      fn();
    } catch (_) {}
  });
});

// 前端按 Electron 原生签名写回调（第一个参数是 event），但 event 对象无法跨
// contextBridge 传递，这里补一个只读占位对象，保证 (event, ...args) 的取值位置正确
const EVENT_STUB = Object.freeze({ senderId: 0 });
contextBridge.exposeInMainWorld("electron", {
  // 前端会读 window.electron.process.platform 判断是不是 macOS
  process: {
    platform: process.platform,
    versions: { node: process.versions.node, electron: process.versions.electron },
  },
  ipcRenderer: {
    on: (channel, listener) =>
      ipcRenderer.on(channel, (_event, ...args) => listener(EVENT_STUB, ...args)),
    once: (channel, listener) =>
      ipcRenderer.once(channel, (_event, ...args) => listener(EVENT_STUB, ...args)),
    removeListener: (channel, listener) =>
      ipcRenderer.removeListener(channel, listener),
    removeAllListeners: (channel) => ipcRenderer.removeAllListeners(channel),
    send: (channel, ...args) => ipcRenderer.send(channel, ...args),
    invoke: (channel, ...args) => ipcRenderer.invoke(channel, ...args),
  },
});

contextBridge.exposeInMainWorld("dbBridge", {
  // 把桌宠说的话转给当前绑定的 AI 客户端（豆包/ChatGPT/Claude 官网或本机 App）
  toWorkspace: (text) => ipcRenderer.send("db-to-workspace", String(text || "")),
  // 统一路由：主进程决定这句是走客户端、走本地动作，还是回退给后端模型
  route: (text, fromVoice) => ipcRenderer.send("db-route", String(text || ""), !!fromVoice),
  // 主进程抓到客户端的回复后，回填到桌宠字幕气泡
  onWorkspaceReply: (cb) => {
    ipcRenderer.on("db-workspace-reply", (_e, text) => {
      try {
        cb(String(text || ""));
      } catch (_) {}
    });
  },
  // 主进程合成好的语音（{mime,data}）：页面用 Blob 播，绕开 file:// 被拦的问题
  onVoice: (cb) => {
    ipcRenderer.on("db-voice", (_e, payload) => {
      try {
        cb(payload || null);
      } catch (_) {}
    });
  },
  // 掐掉正在播的这句（插话打断）
  onVoiceStop: (cb) => {
    ipcRenderer.on("db-voice-stop", () => {
      try {
        cb();
      } catch (_) {}
    });
  },
  // 自建「耳朵」：麦克风开着时在页面里量音量，判断用户是不是在说话。
  // 底座的 VAD 在它自己念到一半时经常不再收声，光靠它插话永远打不断，
  // 所以这一路只听「响不响」，真正停下来说话的判定放在主进程。
  ear: (level) => ipcRenderer.send("db-ear", Number(level) || 0),
  // 完整面板左侧窄栏的数据（亲密度/产物/历史/记忆）
  side: () => ipcRenderer.send("db-side:req"),
  onSide: (cb) => {
    ipcRenderer.on("db-side:data", (_e, data) => {
      try {
        cb(data || {});
      } catch (_) {}
    });
  },
  // 旁听：把用户在面板里发出的话记一笔（只读旁听，不会重发消息）
  noteTurn: (role, text) => ipcRenderer.send("db-note-turn", String(role || "me"), String(text || "")),
  // ASR 转写回来的「我说的」：语音这条路不走 text-input，所以主进程听不到，
  // 界面就会出现「一直在听、看不到自己说了什么」。这里单独报一条。
  heard: (text) => ipcRenderer.send("db-heard", String(text || "")),
});

contextBridge.exposeInMainWorld("api", {
  // 模式切换：window（完整面板）/ pet（桌宠）
  setMode: (mode) => ipcRenderer.send("db-set-mode", mode),
  // 鼠标穿透
  setIgnoreMouseEvent: (ignore) =>
    ipcRenderer.send("db-ignore-mouse-event", ignore),
  toggleForceIgnoreMouse: () => ipcRenderer.send("db-toggle-force-ignore"),
  // 前端用来做 hover 检测，桌宠模式下不需要，留空实现即可
  updateComponentHover: () => {},
  // 桌宠模式下显示/隐藏输入字幕条
  onToggleInputSubtitle: (cb) => {
    subtitleSubscribers.add(cb);
    return () => subtitleSubscribers.delete(cb);
  },
});
