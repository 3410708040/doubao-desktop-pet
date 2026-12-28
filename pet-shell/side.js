/*
 * 完整面板的左侧窄栏
 * ---------------------------------------------------------------
 * 用户的原话：右侧带人物背景的那一大块才是聊天框，左边窄栏该用来放别的东西。
 * 所以这块不碰聊天流，只挂四个信息区：
 *   亲密度 / 产物 / 历史对话 / 记忆摘要
 * 数据全部由主进程给（dbBridge.side），前端只负责画。
 * 只在 body.db-mode-window 下显示，桌宠模式完全不存在。
 */
(() => {
  if (window.__dbSide) return true;
  window.__dbSide = true;

  const box = () => {
    let el = document.getElementById("db-side");
    if (el) return el;
    el = document.createElement("div");
    el.id = "db-side";
    el.innerHTML =
      '<div class="side-h">' +
      '  <div class="ava">♥</div>' +
      '  <div class="who"><b id="db-side-name">她</b><span id="db-side-lv">—</span></div>' +
      "</div>" +
      '<div class="side-sec">' +
      '  <div class="t">亲密度 <em id="db-side-pts"></em></div>' +
      '  <div class="bar"><i id="db-side-bar"></i></div>' +
      '  <div class="n" id="db-side-next"></div>' +
      "</div>" +
      '<div class="side-sec">' +
      '  <div class="t">产物 <em>最近改动</em></div>' +
      '  <ul id="db-side-files"><li class="ph">她给你做的文件会落这儿</li></ul>' +
      "</div>" +
      '<div class="side-sec grow">' +
      '  <div class="t">历史对话 <em>近 12 条</em></div>' +
      '  <ul id="db-side-turns"><li class="ph">还没有聊天</li></ul>' +
      "</div>" +
      '<div class="side-sec">' +
      '  <div class="t">记忆摘要 <em id="db-side-factn"></em></div>' +
      '  <ul id="db-side-facts"><li class="ph">还没记东西</li></ul>' +
      "</div>";
    (document.body || document.documentElement).appendChild(el);
    return el;
  };

  const esc = (s) =>
    String(s == null ? "" : s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" }[c]));

  const clock = (ts) => {
    const d = new Date(ts);
    const p = (n) => String(n).padStart(2, "0");
    const today = new Date();
    const same = d.toDateString() === today.toDateString();
    return same ? p(d.getHours()) + ":" + p(d.getMinutes()) : p(d.getMonth() + 1) + "/" + p(d.getDate());
  };

  function render(d) {
    if (!d) return;
    box();
    document.getElementById("db-side-name").textContent = d.persona || "她";
    const a = d.affinity || {};
    document.getElementById("db-side-lv").textContent = (a.levelName || "陌生") + " · " + (a.points || 0);
    document.getElementById("db-side-lv").dataset.lv = String(a.level || 0);
    document.getElementById("db-side-pts").textContent = (a.points || 0) + " / " + (a.next ? a.next.at : "满");
    document.getElementById("db-side-bar").style.width = Math.round((a.progress || 0) * 100) + "%";
    document.getElementById("db-side-next").textContent = a.next
      ? "再 " + Math.max(0, a.next.at - a.points) + " 点升「" + a.next.name + "」"
      : "羁绊已满";

    const files = d.files || [];
    document.getElementById("db-side-files").innerHTML = files.length
      ? files
          .map(
            (f) =>
              '<li title="' + esc(f.path) + '"><span class="nm">' + esc(f.name) +
              '</span><span class="tm">' + clock(f.at) + "</span></li>"
          )
          .join("")
      : '<li class="ph">她给你做的文件会落这儿</li>';

    const turns = d.turns || [];
    document.getElementById("db-side-turns").innerHTML = turns.length
      ? turns
          .slice()
          .reverse()
          .map(
            (t) =>
              '<li class="' + (t.role === "ai" ? "ai" : "me") + '"><b>' +
              (t.role === "ai" ? "她" : "你") + "</b>" + esc(t.text.slice(0, 52)) +
              (t.text.length > 52 ? "…" : "") + "</li>"
          )
          .join("")
      : '<li class="ph">还没有聊天</li>';

    const facts = d.facts || [];
    document.getElementById("db-side-factn").textContent = facts.length + " 条";
    document.getElementById("db-side-facts").innerHTML = facts.length
      ? facts.slice(0, 6).map((f) => '<li><span class="tg">' + esc(f.tag) + "</span>" + esc(f.text) + "</li>").join("")
      : '<li class="ph">还没记东西</li>';
  }

  function pull() {
    try {
      if (window.dbBridge && window.dbBridge.side) window.dbBridge.side();
    } catch (_) {}
  }

  // ---------- 多形象舞台：五个 AI 娘同台摆出来，点谁谁上台 ----------
  // 形象图直接吃后端已经挂好的 /pet-assets/<dir>/base.png，不额外传图。
  const STAGE_GIRLS = [
    { id: "xinglan", label: "通用 · 星澜", dir: "xinglan/" },
    { id: "doubao", label: "豆包", dir: "doubao/" },
    { id: "gpt", label: "ChatGPT", dir: "gpt/" },
    { id: "claude", label: "Claude", dir: "claude/" },
    { id: "dsh", label: "DeepSeek", dir: "dsh/" },
  ];

  function markStage(cur) {
    const el = document.getElementById("db-stage");
    if (!el) return;
    el.querySelectorAll(".slot").forEach(function (s) {
      s.dataset.on = s.getAttribute("data-gid") === cur ? "1" : "0";
    });
  }

  function stageBox() {
    let el = document.getElementById("db-stage");
    if (el) return el;
    el = document.createElement("div");
    el.id = "db-stage";
    el.innerHTML = STAGE_GIRLS.map(function (g) {
      return (
        '<div class="slot" data-gid="' + g.id + '">' +
        '<img alt="" draggable="false" src="/pet-assets/' + g.dir + 'base.png">' +
        "<em>" + g.label + "</em>" +
        "</div>"
      );
    }).join("");
    el.addEventListener("click", function (ev) {
      const s = ev.target && ev.target.closest ? ev.target.closest(".slot") : null;
      if (!s) return;
      const gid = s.getAttribute("data-gid");
      markStage(gid);
      try {
        if (window.electron && window.electron.ipcRenderer) {
          window.electron.ipcRenderer.send("db-pick-girl", gid);
        }
      } catch (_) {}
    });
    (document.body || document.documentElement).appendChild(el);
    return el;
  }

  function stage(on, cur) {
    const el = stageBox();
    el.dataset.show = on ? "1" : "0";
    if (cur) markStage(cur);
    return true;
  }
  window.__dbStage = stage;

  if (window.dbBridge && window.dbBridge.onSide) window.dbBridge.onSide(render);

  // 左下角那坨原生小按钮（空闲/思考中 · 麦克风 · 抓手）在面板里纯属噪音：
  // 这些功能都收进右键菜单了，这里按「小方块 + 贴底 + 文案/形态」逐个收起来。
  // 不能按父容器整块藏——底栏和输入条在同一个 flex 里，藏父级会把输入框一起带走。
  // 聊天区顶部那排小图标（齿轮设置 / 成员 / 时钟 / + / 图层）**不能藏**：
  // 摄像头、屏幕共享、麦克风设备、TTS 都在齿轮里面的原生设置面板，
  // 之前整块 display:none 等于把这些功能彻底拿走了。
  // 现在改成「平时淡着、指上去就亮」，既挡不住人，也点得到。
  function hideTopBar() {
    const row = document.querySelector(".css-5ksl0p .css-1mx5na3");
    if (!row || row.dataset.dbDim) return;
    row.dataset.dbDim = "1";
    row.style.transition = "opacity .18s ease";
    row.style.opacity = "0.32";
    row.addEventListener("mouseenter", () => { row.style.opacity = "1"; });
    row.addEventListener("mouseleave", () => { row.style.opacity = "0.32"; });
  }

  const WORDS = ["空闲", "思考中", "说话中", "待机中", "收听中", "静音", "监听中"];
  function sweepClutter() {
    const H = window.innerHeight;
    let n = 0;
    document.querySelectorAll("body *").forEach((el) => {
      if (el.id && el.id.indexOf("db-") === 0) return;
      if (el.closest && el.closest("#db-side, #db-say, #db-chat, #db-aff, #db-stage")) return;
      const r = el.getBoundingClientRect();
      if (!r.width || !r.height) return;
      if (r.width > 140 || r.height > 92) return;
      const t = (el.innerText || "").trim();
      // 只收「空闲/思考中/说话中」这类纯文字状态胶囊；
      // 贴底的按钮（麦克风、抓手…）一律留着——那是原生的语音开关，藏了就开不了麦
      if (!t || t.length > 6 || WORDS.indexOf(t) < 0) return;
      if (r.bottom < H - 200) return;
      if (r.left > window.innerWidth - 120) return;
      el.style.display = "none";
      n++;
    });
    return n;
  }

  // 一次性把贴底的小元素打出来，方便以后调（只打一遍，不刷屏）
  if (!window.__dbDumped) {
    window.__dbDumped = 1;
    setTimeout(() => {
      try {
        const H = window.innerHeight;
        const out = [];
        document.querySelectorAll("body *").forEach((el) => {
          const r = el.getBoundingClientRect();
          if (!r.width || !r.height) return;
          if (r.bottom < H - 160 || r.width > 220 || r.height > 100) return;
          out.push(
            el.tagName + "." + String(el.className || "").slice(0, 34) +
              "|" + (el.innerText || "").trim().slice(0, 8) +
              "|" + Math.round(r.left) + "," + Math.round(r.bottom)
          );
        });
        console.log("[clutter] " + out.slice(0, 26).join(" // "));

        // 「新对话已开始」那条黑带的真实祖先链，修样式要靠它
        const nc = [];
        for (const el of document.querySelectorAll("body *")) {
          const t = (el.innerText || "").trim();
          if (t.indexOf("新对话已开始") < 0 || t.length > 20) continue;
          let chain = [];
          let n = el;
          for (let i = 0; i < 9 && n && n !== document.body; i++) {
            chain.push(n.tagName + "." + String(n.className || "").slice(0, 22));
            n = n.parentElement;
          }
          nc.push(chain.join(" < "));
          if (nc.length >= 2) break;
        }
        console.log("[notice] " + (nc.join("  ||  ") || "(none)"));
      } catch (e) {
        console.log("[clutter] dump fail " + e);
      }
    }, 6500);
  }

  // 底座把消息挂在 Shadow DOM 里，普通 querySelectorAll 抓不到，
  // 这里做一个能穿透 shadowRoot 的遍历器。
  function allEls(root, out) {
    out = out || [];
    const kids = root.querySelectorAll ? root.querySelectorAll("*") : [];
    for (const el of kids) {
      out.push(el);
      if (el.shadowRoot) allEls(el.shadowRoot, out);
    }
    return out;
  }

  // 底座会在消息区尾部塞一条「新对话已开始」的黑底提示，压在人物腿前很突兀；
  // 面板里把它刷成透明，只留字。（叶子节点过滤，避免整页 innerText 卡顿）
  function softenNotice() {
    const els = allEls(document.querySelector(".css-5ksl0p") || document.body);
    for (const el of els) {
      if (el.children && el.children.length) continue;
      const t = (el.textContent || "").trim();
      if (t.indexOf("新对话已开始") < 0 || t.length > 20) continue;
      let n = el;
      for (let i = 0; i < 7 && n && n !== document.body; i++) {
        if (n.style) {
          n.style.background = "transparent";
          n.style.backgroundColor = "transparent";
          n.style.backgroundImage = "none";
          n.style.boxShadow = "none";
          n.style.border = "0";
          n.style.borderRadius = "0";
        }
        n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
      }
      return;
    }
  }

  // 底座会在消息区尾部塞一条「新对话已开始」的黑底提示（实测 class .css-1ldkq4x，
  // 852×64、rgba(0,0,0,.7)），压在人物腿前很突兀。只在叶子节点上读 textContent，
  // 不碰 innerText（整页 innerText 会反复触发布局，页面大时直接把 tick 卡死）。
  function killNotice() {
    if (document.documentElement.dataset.dbNoticeGone === "1") return true;
    const RE = /新\s*对\s*话\s*已\s*开\s*始/;
    const list = allEls(document.body);
    for (const el of list) {
      if (el.children && el.children.length) continue;
      const raw = el.textContent || "";
      if (raw.length > 40 || !RE.test(raw)) continue;
      let n = el;
      for (let i = 0; i < 10 && n && n !== document.body; i++) {
        const r = n.getBoundingClientRect();
        if (r.width > 380 && r.height > 16 && r.height < 110) {
          n.style.setProperty("display", "none", "important");
          document.documentElement.dataset.dbNoticeGone = "1";
          return true;
        }
        n = n.parentElement || (n.getRootNode && n.getRootNode().host) || null;
      }
      return false;
    }
    return false;
  }

  // 旁听：面板里敲出的那句记进 memory，控制台「近 7 天 / 最近在聊什么」才有数
  // （只读旁听，绝不重发消息）
  function hookChat() {
    const ta = document.querySelector(".css-agdotf textarea");
    if (!ta || ta.dataset.dbHooked === "1") return;
    ta.dataset.dbHooked = "1";
    ta.addEventListener("keydown", (e) => {
      if (e.key !== "Enter" || e.shiftKey) return;
      const t = String(ta.value || "").trim();
      if (!t) return;
      try {
        if (window.dbBridge && window.dbBridge.noteTurn) window.dbBridge.noteTurn("me", t);
      } catch (_) {}
    });
  }

  let last = 0;
  const tick = () => {
    const on = document.body && document.body.classList.contains("db-mode-window");
    if (!on) {
      const el = document.getElementById("db-side");
      if (el) el.style.display = "none";
    } else {
      const el = box();
      el.style.display = "flex";
      if (Date.now() - last > 5000) {
        last = Date.now();
        pull();
      }
    }
    // 底座的噪音（黑带、系统提示）两种模式都要清，桌宠模式下她身后不该挂着一条黑带
    sweepClutter();
    hideTopBar();
    softenNotice();
    killNotice();
    hookChat();
  };
  setInterval(tick, 900);
  tick();

  return true;
})();
