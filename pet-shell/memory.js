/*
 * 桌宠的记忆与亲密度内核
 * ---------------------------------------------------------------
 * 记忆（memory）分三类，全部落 userdata/memory.json，不碰 C 盘：
 *   facts   用户偏好/长期事实   —— 控制台里可增删，答话时会挑相关的塞进提示
 *   turns   近段对话摘要       —— 只留最近 200 条，控制台可看
 *   events  里程碑事件         —— 首次见面、升级、每天第一次打招呼
 * 亲密度（affinity）：
 *   五个人各记各的，别共用一个数字——星澜熟了不代表 ChatGPT 也熟。
 *   每个人一份 { points, lastDay, days, lastBump }：
 *   points 累积分（每轮对话 +1，夸她 +5，每天首次 +3，被打断 -1，最低 0）
 *   level  0~5 六级：陌生 / 眼熟 / 熟络 / 亲近 / 默契 / 羁绊
 * 这个文件不依赖 electron，方便单独跑测试。
 */
const fs = require("fs");
const path = require("path");

// 默认的五个人；main.js 会把它自己的 GIRL_IDS 传进来，保持一致
const DEFAULT_GIRLS = ["xinglan", "doubao", "gpt", "claude", "dsh"];
const DEFAULT_WHO = "xinglan";

const LEVELS = [
  { lv: 0, name: "陌生", min: 0, note: "刚见面，客气得很" },
  { lv: 1, name: "眼熟", min: 20, note: "记得你说话的样子了" },
  { lv: 2, name: "熟络", min: 60, note: "会主动搭话了" },
  { lv: 3, name: "亲近", min: 150, note: "开始跟你贫嘴" },
  { lv: 4, name: "默契", min: 300, note: "半句话就懂" },
  { lv: 5, name: "羁绊", min: 600, note: "她认你这个人" },
];

function levelOf(points) {
  let hit = LEVELS[0];
  for (const l of LEVELS) if (points >= l.min) hit = l;
  return hit;
}

function nextOf(points) {
  for (const l of LEVELS) if (points < l.min) return l;
  return null;
}

function today() {
  const d = new Date();
  const p = (n) => String(n).padStart(2, "0");
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

function createMemory(dataDir, opts) {
  const girls = Array.isArray(opts && opts.girls) && opts.girls.length ? opts.girls.slice() : DEFAULT_GIRLS.slice();
  const defWho = (opts && opts.defaultGirl) || DEFAULT_WHO;
  const file = path.join(dataDir, "memory.json");
  const blankAff = () => ({ points: 0, lastDay: "", days: 0, lastBump: 0 });
  let db = {
    facts: [], // { id, text, tag, at, hit }
    turns: [], // { role:'me'|'ai', text, at }
    events: [], // { text, at }
    affinity: {}, // { <girlId>: {points,lastDay,days,lastBump} }，一人一份
    createdAt: Date.now(),
  };

  // 老版本只有一份全局亲密度（{points,lastDay,...}）。第一次见到就把这份
  // 历史原样记到默认那位（星澜）名下，别让用户攒的点数凭空消失。
  function normalizeAffinity(raw) {
    const out = {};
    for (const id of girls) out[id] = blankAff();
    if (!raw || typeof raw !== "object") return out;
    const looksLegacy = typeof raw.points === "number" && !girls.some((id) => raw[id]);
    if (looksLegacy) {
      out[defWho] = Object.assign(blankAff(), raw);
      return out;
    }
    for (const id of girls) {
      const v = raw[id];
      if (v && typeof v === "object") out[id] = Object.assign(blankAff(), v);
    }
    // 之后可能加过别人：别丢
    for (const k of Object.keys(raw)) {
      if (out[k] === undefined && raw[k] && typeof raw[k] === "object") {
        out[k] = Object.assign(blankAff(), raw[k]);
      }
    }
    return out;
  }

  function load() {
    try {
      const raw = JSON.parse(fs.readFileSync(file, "utf8"));
      if (raw && typeof raw === "object") {
        db = Object.assign(db, raw);
        db.affinity = normalizeAffinity(raw.affinity);
      }
    } catch (_) {}
    return db;
  }

  function save() {
    try {
      fs.mkdirSync(path.dirname(file), { recursive: true });
      fs.writeFileSync(file, JSON.stringify(db, null, 2), "utf8");
    } catch (_) {}
  }

  // who：这条事是谁的。不传 = 整机的事（后端起了、程序退了），所有人都看得到
  function pushEvent(text, who) {
    const w = String(who || "");
    const item = { text, at: Date.now() };
    if (w && girls.indexOf(w) >= 0) item.who = w;
    db.events.push(item);
    if (db.events.length > 300) db.events.splice(0, db.events.length - 300);
  }

  // ---- 记忆偏好 ----
  // who：记给谁。不传 = 共享（五个人都看得见）。传了就只给那一位用。
  function addFact(text, tag, who) {
    const t = String(text || "").trim();
    if (!t) return null;
    const w = girls.indexOf(String(who || "")) >= 0 ? String(who) : "";
    const same = db.facts.find((f) => f.text === t && (f.who || "") === w);
    if (same) return same;
    const item = {
      id: "f" + Date.now().toString(36) + Math.random().toString(36).slice(2, 6),
      text: t,
      tag: String(tag || "偏好").slice(0, 12),
      at: Date.now(),
      hit: 0,
    };
    if (w) item.who = w;
    db.facts.unshift(item);
    if (db.facts.length > 400) db.facts.length = 400;
    save();
    return item;
  }

  function delFact(id) {
    const i = db.facts.findIndex((f) => f.id === id);
    if (i < 0) return false;
    db.facts.splice(i, 1);
    save();
    return true;
  }

  // 答话时挑几条可能相关的：简单按字面重合度打分，够用且不用外部依赖
  // who 给了就只在这位自己的 + 共享的里面挑（别人的私事不往她脑子里塞）
  function recall(text, limit = 4, who) {
    const q = String(text || "");
    const w = girls.indexOf(String(who || "")) >= 0 ? String(who) : "";
    const pool = w ? db.facts.filter((f) => !f.who || f.who === w) : db.facts;
    const scored = pool
      .map((f) => {
        let s = 0;
        for (const ch of new Set(q)) if (f.text.includes(ch)) s += 1;
        if (q && f.text && q.includes(f.text.slice(0, 4))) s += 3;
        return { f, s };
      })
      .filter((x) => x.s > 0)
      .sort((a, b) => b.s - a.s)
      .slice(0, limit);
    for (const x of scored) x.f.hit = (x.f.hit || 0) + 1;
    if (scored.length) save();
    return scored.map((x) => x.f.text);
  }

  // ---- 对话 ----
  // who：这轮算谁的（五个角色各记各的账）。不传 = 老调用点，记成共享，
  // 这样以前没标人的记录不会凭空消失，也不会被算到某一个角色头上。
  function addTurn(role, text, who) {
    const t = String(text || "").replace(/\s+/g, " ").trim();
    if (!t) return;
    const w = girls.indexOf(String(who || "")) >= 0 ? String(who) : "";
    const rec = { role: role === "ai" ? "ai" : "me", text: t.slice(0, 600), at: Date.now() };
    if (w) rec.who = w;
    db.turns.push(rec);
    if (db.turns.length > 200) db.turns.splice(0, db.turns.length - 200);
    save();
  }

  // who 给了就只取这位的（共享记录也算进来，老数据不至于看不到）
  function recentTurns(n = 20, who) {
    const w = girls.indexOf(String(who || "")) >= 0 ? String(who) : "";
    const list = w ? db.turns.filter((t) => !t.who || t.who === w) : db.turns;
    return list.slice(-Math.max(1, n));
  }

  // ---- 亲密度（按人记账） ----
  // who 传某个人；不传就记默认那位，老调用点不会因为漏参而崩
  function slot(who) {
    const id = girls.indexOf(String(who || "")) >= 0 ? String(who) : defWho;
    if (!db.affinity[id]) db.affinity[id] = blankAff();
    return { id, a: db.affinity[id] };
  }

  function bump(who, reason, delta) {
    const { id, a } = slot(who);
    const now = Date.now();
    // 防刷：同一个人半秒内最多计一次
    if (now - (a.lastBump || 0) < 600) return affinity(id);
    a.lastBump = now;
    const d = typeof delta === "number" ? delta : 1;
    const before = a.points || 0;
    a.points = Math.max(0, before + d);
    const lb = levelOf(before);
    const la = levelOf(a.points);
    if (la.lv > lb.lv) pushEvent(`${id} 的亲密度升到「${la.name}」`, id);
    const day = today();
    if (a.lastDay !== day) {
      if (a.lastDay) {
        a.days = (a.days || 0) + 1;
        pushEvent(`${id} 第 ${a.days + 1} 天见面`, id);
      }
      a.lastDay = day;
      a.points += 3;
    }
    save();
    return affinity(id);
  }

  function affinity(who) {
    const { id, a } = slot(who);
    const p = a.points || 0;
    const l = levelOf(p);
    const n = nextOf(p);
    return {
      who: id,
      points: p,
      level: l.lv,
      levelName: l.name,
      levelNote: l.note,
      next: n ? { name: n.name, need: n.min, at: n.min } : null,
      progress: n ? Math.min(1, (p - l.min) / Math.max(1, n.min - l.min)) : 1,
      days: a.days || 0,
      today: a.lastDay === today(),
    };
  }

  // 五个人一起看（控制台/菜单要摆一排的时候用）
  function affinityAll() {
    const out = {};
    for (const id of girls) out[id] = affinity(id);
    return out;
  }

  // 统计：控制台按角色看时传 who，只算这位的（共享记录仍计入，见 addTurn 注释）
  function stats(who) {
    const day = today();
    const w = girls.indexOf(String(who || "")) >= 0 ? String(who) : "";
    const mine = (t) => !w || !t.who || t.who === w;
    const turns = db.turns.filter(mine);
    const todayTurns = turns.filter((t) => {
      const d = new Date(t.at);
      const p = (x) => String(x).padStart(2, "0");
      return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}` === day;
    });
    return {
      facts: w ? db.facts.filter((f) => !f.who || f.who === w).length : db.facts.length,
      turns: turns.length,
      todayTurns: todayTurns.length,
      events: db.events.length,
      createdAt: db.createdAt,
      who: w || null,
      affinity: affinity(w),
      affinityAll: affinityAll(),
      lastTurns: turns.slice(-8),
      lastEvents: recentEvents(w, 8),
    };
  }

  // 最近发生的事：带着人的只给她自己看，没带人的（后端起了、程序退了）大家都看
  function recentEvents(who, n) {
    const w = String(who || "");
    const want = Number(n) > 0 ? Number(n) : 8;
    const list = [];
    for (let i = db.events.length - 1; i >= 0 && list.length < want; i--) {
      const e = db.events[i];
      if (e && e.who && w && e.who !== w) continue;
      list.push(e);
    }
    return list.reverse();
  }

  load();
  return {
    file,
    db: () => db,
    save,
    // 名册变了（控制台新加/移出形象）就把它同步过来，新人的记忆和亲密度容器跟着建好
    useGirls: (list) => {
      (list || []).forEach((id) => {
        const k = String(id || "");
        if (k && girls.indexOf(k) < 0) girls.push(k);
      });
      const a = normalizeAffinity(db.affinity);
      db.affinity = a;
      try {
        save();
      } catch (_) {}
    },
    addFact,
    delFact,
    recall,
    // 给 who 就只出这位的 + 共享的
    listFacts: (who) => {
      const w = girls.indexOf(String(who || "")) >= 0 ? String(who) : "";
      return w ? db.facts.filter((f) => !f.who || f.who === w) : db.facts.slice();
    },
    addTurn,
    recentTurns,
    bump,
    affinity,
    affinityAll,
    stats,
    pushEvent,
    recentEvents,
    LEVELS,
  };
}

module.exports = { createMemory, LEVELS, levelOf };
