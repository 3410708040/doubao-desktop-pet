// 临时：CDP 截页面（用完即删）
const fs = require("fs");
const wsUrl = process.argv[2];
const out = process.argv[3];
const ws = new WebSocket(wsUrl);
const done = (o) => {
  console.log(JSON.stringify(o));
  try { ws.close(); } catch (_) {}
  process.exit(0);
};
ws.onopen = () => {
  ws.send(JSON.stringify({ id: 1, method: "Page.enable" }));
  setTimeout(() => {
    ws.send(JSON.stringify({ id: 2, method: "Page.captureScreenshot", params: { format: "png", fromSurface: true, captureBeyondViewport: false } }));
  }, 400);
};
ws.onmessage = (e) => {
  const d = JSON.parse(e.data);
  if (d.id === 2) {
    if (d.result && d.result.data) {
      fs.writeFileSync(out, Buffer.from(d.result.data, "base64"));
      done({ ok: true, out, bytes: fs.statSync(out).size });
    } else done({ error: JSON.stringify(d).slice(0, 300) });
  }
};
ws.onerror = (e) => done({ error: String(e && e.message) });
setTimeout(() => done({ error: "timeout" }), 20000);
