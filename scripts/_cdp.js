// 临时：通过 CDP 在桌宠页面上执行一段 JS（用完即删）
const fs = require("fs");
const wsUrl = process.argv[2];
let expr = process.argv[3];
if (expr && expr[0] === "@") expr = fs.readFileSync(expr.slice(1), "utf8");
const ws = new WebSocket(wsUrl);
const done = (o) => {
  console.log(JSON.stringify(o));
  try { ws.close(); } catch (_) {}
  process.exit(0);
};
ws.onopen = () => {
  ws.send(JSON.stringify({ id: 1, method: "Runtime.evaluate", params: { expression: expr, returnByValue: true, awaitPromise: true } }));
};
ws.onmessage = (e) => {
  const d = JSON.parse(e.data);
  if (d.id === 1) done(d.result);
};
ws.onerror = (e) => done({ error: String(e && e.message) });
setTimeout(() => done({ error: "timeout" }), 15000);
