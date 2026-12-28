// 小脑袋：把「模型」和「本地工具」接起来。
//
// 以前的分工是死的：规则认得的活本地工具干，规则不认得的活出任务包让人去客户端。
// 模型只会聊天，插不上手 —— 用户的原话是「接入一个很聪明的 API，结果只多了一张会说话的嘴」。
//
// 这里补上那一环：给模型一份工具清单，模型说要调哪个、参数是什么，
// 外壳拿去真跑（work.runPlan），跑完把结果再喂回模型，让它说人话。
// 模型没招就说没招，绝不硬凑 —— 降级还是那条老路：出任务包，你去客户端干。
const SPEC = {
  find: {
    desc: "按文件名关键词找文件（只搜 E 盘和 D 盘的常用位置），给出最近改过的若干个",
    props: { q: { type: "string", description: "文件名关键词，不要带盘符，例如 简历 / 成绩单" } },
    req: ["q"],
  },
  read: {
    desc: "读一个文件并出一份摘要（txt/md/docx/xlsx/pptx/pdf 都支持），摘要会存进产物",
    props: { path: { type: "string", description: "完整路径" } },
    req: ["path"],
  },
  list: {
    desc: "列出一个目录里有什么（含大小、修改时间）",
    props: { path: { type: "string", description: "完整目录路径" } },
    req: ["path"],
  },
  diag: { desc: "只读体检电脑：磁盘、内存、进程、自启项、系统报错，出一份报告", props: {}, req: [] },
  pdftext: {
    desc: "把 PDF 抽成纯文字并存成产物",
    props: { path: { type: "string", description: "PDF 完整路径" } },
    req: ["path"],
  },
  write: {
    desc: "写一份纯文本文件落盘（txt/md/log/csv/json）",
    props: {
      file: { type: "string", description: "文件名，带扩展名，例如 自检.txt" },
      dir: { type: "string", description: "放在哪个目录，例如 E:\\project\\x\\logs" },
      title: { type: "string", description: "标题（可选）" },
      content: { type: "string", description: "正文内容，要给完整内容，不要写“见附件”" },
    },
    req: ["content"],
  },
  codebase: {
    desc: "把文件写到磁盘：给一个目录和文件清单（name + content），一次落盘。做网页、小工具、小后台系统时用它。文件宁可少而短：一次最多 3 个，单文件不超过 80 行。",
    props: {
      dir: { type: "string", description: "工程目录，例如 E:\\project\\demo，不存在会自动创建" },
      files: {
        type: "array",
        description: "文件清单，最多 20 个",
        items: {
          type: "object",
          properties: {
            name: { type: "string", description: "文件名，可带子目录，例如 src/app.js" },
            content: { type: "string", description: "这个文件的完整内容，不能写“省略”" },
          },
          required: ["name", "content"],
        },
      },
    },
    req: ["dir", "files"],
  },
  run: {
    desc: "跑一条命令做自检或构建（只准 node/python/pwsh 起头，只碰 E/D 盘；不要起常驻服务，跑完必须自己退出，超时 90 秒）",
    props: { command: { type: "string", description: "完整命令，例如 node E:\\project\\demo\\check.js" } },
    req: ["command"],
  },
  docx: {
    desc: "生成一份 Word 文档（.docx）",
    props: { goal: { type: "string", description: "把要写什么说清楚：标题、要点、篇幅" } },
    req: ["goal"],
  },
  xlsx: {
    desc: "生成一份 Excel 表格（.xlsx）",
    props: { goal: { type: "string", description: "表格要装什么：表头、几列、什么数据" } },
    req: ["goal"],
  },
  pptx: {
    desc: "生成一份 PPT（.pptx）",
    props: { goal: { type: "string", description: "演示主题和页数" } },
    req: ["goal"],
  },
  mkdir: { desc: "新建文件夹", props: { path: { type: "string" } }, req: ["path"] },
  rename: {
    desc: "改名（同一个目录内换名字）",
    props: { from: { type: "string" }, to: { type: "string", description: "新名字，不是路径" } },
    req: ["from", "to"],
  },
  move: { desc: "移动文件或目录", props: { from: { type: "string" }, to: { type: "string", description: "目标路径" } }, req: ["from", "to"] },
  copy: { desc: "复制文件或目录", props: { from: { type: "string" }, to: { type: "string", description: "目标路径" } }, req: ["from", "to"] },
  zip: { desc: "把一个文件/目录压成 zip", props: { path: { type: "string" } }, req: ["path"] },
  unzip: { desc: "解压一个 zip", props: { path: { type: "string" } }, req: ["path"] },
  delete: {
    desc: "删除文件或整个目录（会按控制台里的备份策略决定要不要留底，重要文件会先问你）",
    props: { path: { type: "string", description: "要删的完整路径" } },
    req: ["path"],
  },
  script: {
    desc: "跑一条 PowerShell 命令（高危，需要「全部」权限并弹确认；拿不准就别用）",
    props: { command: { type: "string", description: "完整命令" } },
    req: ["command"],
  },
};

const SYS = [
  "你是桌宠的「手脚调度」。你手上有下面这些本地工具：可以读写文件、建目录、压缩、删改、写 Word/Excel/PPT、写多文件小工程、跑自检命令。除此之外你什么也没有：不能联网抓数据、不能操作别人的客户端。",
  "判断规则：",
  "1) 这句需求能用工具直接办成 → 调工具，参数填真实的路径/关键词。",
  "2) 做网页、小工具、小后台系统：先用 codebase 落盘。文件宁可少而短：一次最多 3 个，单个文件不超过 80 行，能一个文件解决就不要拆，不要写注释、不要写多余样式。写完再用 run 跑一次自检（node --check，或跑一个一次性测试脚本），通过就一句话报告做完了、文件在哪个目录。别一上来就说干不了；整套系统一次写不完，就先写能跑的最小可用版，剩下的告诉用户下一步再加。",
  "3) 真的要联网（爬虫、调外部接口）、或必须在那家客户端里才办得成 → 不调工具，用一句中文说「这活本地工具干不了，得交给客户端」。",
  "4) 只在 E 盘、D 盘干活，永远不要碰 C 盘；不要起常驻服务（listen 之后不退出会超时），自检脚本要跑完就退出。",
  "5) 拿不准路径就别猜，宁可说办不了。",
  "6) 调用前不要解释，不要输出多余的话。",
].join("\n");

function safeJson(s) {
  if (!s) return {};
  if (typeof s === "object") return s;
  try {
    return JSON.parse(String(s));
  } catch (_) {
    return {};
  }
}

// 有的模型（尤其是本地小模型）不走 tool_calls 字段，而是把「list {"path":…}」当纯文本吐出来。
// 这里把它从正文里抠回来：认得出的工具名 + 紧随其后的 JSON 就算一次调用；参数不全的自然会被
// planFromTool 挡下，所以放宽解析不会让工具乱动。
function looseCalls(text, tools) {
  const t = String(text || "");
  if (!t) return [];
  const names = tools.map((x) => x.function.name);
  const out = [];
  const seen = {};
  for (const n of names) {
    const re = new RegExp("\\b" + n + "\\s*[\\(（]?\\s*(\\{[^{}]*\\})", "g");
    let m;
    while ((m = re.exec(t))) {
      const k = n + m[1];
      if (seen[k]) continue;
      seen[k] = 1;
      out.push({ id: "x" + out.length, name: n, args: safeJson(m[1]) });
      if (out.length >= 4) return out;
    }
  }
  if (out.length) return out;
  // 另一种写法：{"name":"list","arguments":{…}} 或 {"tool":"list",…}
  const j = safeJson(t.replace(/^[\s\S]*?\{/, "{").replace(/\}[^}]*$/, "}"));
  const nm = String((j && (j.name || j.tool || j.function)) || "");
  if (nm && names.indexOf(nm) >= 0) {
    const a = (j && (j.arguments || j.args)) || {};
    out.push({ id: "x0", name: nm, args: typeof a === "string" ? safeJson(a) : a });
  }
  return out;
}

module.exports = function createBrain(deps) {
  const { work, log, getSettings, hostAgentId } = deps;
  const S = () => getSettings();
  const st = { fails: 0, until: 0, lastErr: "" };

  function schema() {
    const out = [];
    for (const key of Object.keys(SPEC)) {
      const s = SPEC[key];
      out.push({
        type: "function",
        function: {
          name: key,
          description: s.desc,
          parameters: {
            type: "object",
            properties: s.props,
            required: s.req.slice(),
            additionalProperties: false,
          },
        },
      });
    }
    return out;
  }

  function cfgOf(override) {
    const s = S();
    const c = Object.assign({}, s.modelCfg || {}, override || {});
    const provider = String(c.provider || "ollama_llm");
    const isOllama = /ollama/i.test(provider);
    return {
      provider: isOllama ? "ollama" : "api",
      model: String(c.model || "").trim(),
      base_url: String(c.base_url || "").trim(),
      api_key: String(c.api_key || "").trim(),
    };
  }

  async function post(url, body, timeoutMs, headers) {
    const ac = new AbortController();
    const timer = setTimeout(() => ac.abort(), timeoutMs);
    try {
      const r = await fetch(url, {
        method: "POST",
        headers: Object.assign({ "content-type": "application/json" }, headers || {}),
        body: JSON.stringify(body),
        signal: ac.signal,
      });
      const text = await r.text();
      if (!r.ok) throw new Error("HTTP " + r.status + " " + text.replace(/\s+/g, " ").slice(0, 140));
      try {
        return JSON.parse(text);
      } catch (_) {
        throw new Error("回的不是 JSON：" + text.slice(0, 80));
      }
    } catch (e) {
      if (e && e.name === "AbortError") throw new Error("超时 " + Math.round(timeoutMs / 1000) + " 秒");
      throw e;
    } finally {
      clearTimeout(timer);
    }
  }

  async function chatOnce(cfg, messages, tools, timeoutMs) {
    if (!cfg.model) throw new Error("控制台里还没选模型");
    if (cfg.provider === "ollama") {
      const base = (cfg.base_url || "http://127.0.0.1:11434/v1").replace(/\/v1\/?$/, "").replace(/\/+$/, "");
      const j = await post(base + "/api/chat", { model: cfg.model, messages: messages, tools: tools, stream: false, options: { temperature: 0.2 } }, timeoutMs);
      const m = (j && j.message) || {};
      const calls = (m.tool_calls || []).map((c, i) => ({
        id: "c" + i,
        name: ((c && c.function) || {}).name || "",
        args: safeJson((c && c.function || {}).arguments),
      }));
      return { content: String(m.content || ""), calls };
    }
    if (!cfg.base_url) throw new Error("云端 API 还没填地址");
    if (!cfg.api_key) throw new Error("云端 API 还没填 Key");
    let base = cfg.base_url.replace(/\/+$/, "");
    if (!/\/v\d+$/.test(base)) base += "/v1";
    const j = await post(
      base + "/chat/completions",
      { model: cfg.model, messages: messages, tools: tools, tool_choice: "auto", temperature: 0.2 },
      timeoutMs,
      { authorization: "Bearer " + cfg.api_key }
    );
    const m = (((j || {}).choices || [])[0] || {}).message || {};
    const calls = (m.tool_calls || []).map((c, i) => ({
      id: c.id || "c" + i,
      name: ((c && c.function) || {}).name || "",
      args: safeJson((c && c.function || {}).arguments),
    }));
    return { content: String(m.content || ""), calls };
  }

  // 一次请求，失败重试一次；但「超时」不重试 —— 本机模型本来就慢，重发只会排更久的队。
  // 连续三次挂掉就歇 60 秒（熔断），别每句话都去撞墙。
  async function chatRetry(cfg, messages, tools, timeoutMs) {
    let last = null;
    for (let i = 0; i < 2; i++) {
      try {
        const r = await chatOnce(cfg, messages, tools, timeoutMs);
        st.fails = 0;
        return r;
      } catch (e) {
        last = e;
        const isTimeout = /超时|timeout|abort/i.test(String((e && e.message) || e));
        if (i === 0 && !isTimeout) await new Promise((ok) => setTimeout(ok, 1200));
        else break;
      }
    }
    st.fails++;
    st.lastErr = String((last && last.message) || last);
    if (st.fails >= 3) st.until = Date.now() + 60000;
    throw last || new Error("模型没回");
  }

  // 只问「你打算用哪个工具」，不执行 —— 控制台调试口用
  async function decide(goal, override) {
    const cfg = cfgOf(override);
    const timeoutMs = Math.max(15, Number(S().toolTimeout || 120)) * 1000;
    try {
      const r = await chatRetry(cfg, [{ role: "system", content: SYS }, { role: "user", content: String(goal || "") }], schema(), timeoutMs);
      return { ok: true, provider: cfg.provider, model: cfg.model, content: r.content, calls: r.calls };
    } catch (e) {
      return { ok: false, provider: cfg.provider, model: cfg.model, why: String(e.message || e) };
    }
  }

  // 完整跑一轮：模型选工具 → 真跑 → 结果回填 → 模型收尾
  async function drive(goal, opts) {
    const o = opts || {};
    const cfg = cfgOf(o.cfg);
    if (Date.now() < st.until) {
      return { ok: false, why: "模型刚连挂三次，先歇着（还剩 " + Math.ceil((st.until - Date.now()) / 1000) + " 秒）" };
    }
    const timeoutMs = Math.max(15, Number(S().toolTimeout || 120)) * 1000;
    // 本地小模型慢，跳数别给多（每一跳都是几十秒）；云端模型才敢放开到 8 跳
    const hops = cfg.provider === "ollama"
      ? Math.max(1, Math.min(5, Number(S().toolHops || 3)))
      : Math.max(1, Math.min(12, Number(S().toolHopsApi || 8)));
    const owner = o.owner || hostAgentId();
    const tools = schema();
    const messages = [
      { role: "system", content: SYS },
      { role: "user", content: String(goal || "") },
    ];
    const acted = [];
    for (let hop = 0; hop < hops; hop++) {
      let r;
      try {
        r = await chatRetry(cfg, messages, tools, timeoutMs);
      } catch (e) {
        log("[brain] 模型没连上 " + String((e && e.message) || e));
        return { ok: false, why: "模型没连上：" + String((e && e.message) || e), acted, provider: cfg.provider, model: cfg.model };
      }
      if (!r.calls.length) {
        // 模型把调用写在正文里了（本地小模型常见），先试着抠出来再决定
        const loose = looseCalls(r.content, tools);
        if (loose.length) {
          log("[brain] 正文本里抠出调用 " + loose.map((c) => c.name).join(","));
          r = { content: "", calls: loose };
        }
      }
      if (!r.calls.length) {
        return { ok: true, reply: String(r.content || "").trim(), acted, hop: hop + 1, provider: cfg.provider, model: cfg.model };
      }
      const isOllama = cfg.provider === "ollama";
      messages.push({
        role: "assistant",
        content: r.content || "",
        tool_calls: r.calls.map((c) => ({
          id: c.id,
          type: "function",
          // ollama 要的是对象，OpenAI 要的是 JSON 字符串；给错 ollama 会直接 400
          function: { name: c.name, arguments: isOllama ? c.args || {} : JSON.stringify(c.args || {}) },
        })),
      });
      for (const c of r.calls) {
        const pl = work.planFromTool(c.name, c.args);
        let out = "";
        if (!pl) {
          out = "没有这个工具，或者参数不全（缺路径/关键词），没动手。";
          log("[brain] 工具没用上 " + c.name + " args=" + JSON.stringify(c.args || {}).slice(0, 120));
        } else {
          log("[brain] 调工具 " + pl.tool + " ← " + JSON.stringify(c.args || {}).slice(0, 140));
          let t = null;
          try {
            t = await work.runPlan(goal, pl, owner, { by: o.by || "", quiet: true });
          } catch (e) {
            out = "工具执行报错：" + String((e && e.message) || e);
          }
          if (t) {
            out = (t.state === "done" ? "做成了：" : t.state === "wait" ? "本地工具办不了，已出任务包：" : "没成：") + String(t.note || "");
            acted.push({ tool: pl.tool, state: t.state, note: t.note, taskId: t.id });
          }
          log("[brain] 结果 " + (t ? t.state : "err") + " " + String(out).slice(0, 100));
        }
        const msg = { role: "tool", content: out };
        if (cfg.provider !== "ollama") msg.tool_call_id = c.id;
        messages.push(msg);
      }
      // 还有下一跳时点一句：办完了就用中文说人话，别只报工具名；没办完就接着调
      if (hop + 1 < hops && acted.length) {
        messages.push({ role: "user", content: "这件事现在什么结果？办完了就用一句中文告诉我结论，没办完就继续调工具。" });
      }
    }
    // 跳数用光了：不再问，直接把干过的事汇总成一句，别让用户干等
    const tail = acted.length
      ? "我动了几下手：" + acted.map((a) => a.note).slice(0, 4).join("；")
      : "这活我这边没法直接办，得交给客户端。";
    return { ok: true, reply: tail, acted, hop: hops, provider: cfg.provider, model: cfg.model, capped: true };
  }

  function status() {
    const cfg = cfgOf();
    return {
      provider: cfg.provider,
      model: cfg.model,
      on: S().toolBrain !== false,
      hops: Number(S().toolHops || 3),
      hopsApi: Number(S().toolHopsApi || 8),
      engineerFree: S().engineerFree === true,
      timeout: Number(S().toolTimeout || 120),
      fails: st.fails,
      until: st.until,
      lastErr: st.lastErr,
      tools: Object.keys(SPEC).length,
    };
  }

  return { schema, decide, drive, status, SPEC };
};
