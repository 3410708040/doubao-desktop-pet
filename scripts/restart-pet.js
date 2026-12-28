// 重启桌宠：只杀 DoubaoPet 自己的进程，再拉起新实例。
// 用法：node scripts\restart-pet.js [额外参数...]，例如 --ws-probe doubao
const { execSync, spawn } = require("child_process");
const EXE = "E:\\project\\doubao-desktop-pet\\DoubaoPet\\DoubaoPet.exe";
const out = "E:\\project\\doubao-desktop-pet\\logs\\_restart.txt";
const fs = require("fs");
const path = require("path");
const log = (s) => fs.appendFileSync(out, s + "\r\n");
const extra = process.argv.slice(2);

let list = [];
try {
  const raw = execSync('tasklist /FI "IMAGENAME eq DoubaoPet.exe" /FO CSV /NH', { encoding: "utf8" });
  list = raw
    .split(/\r?\n/)
    .map((l) => (l.match(/^"DoubaoPet\.exe","(\d+)"/) || [])[1])
    .filter(Boolean);
} catch (e) {
  log("tasklist 失败 " + e.message);
}
log("pids=" + list.join(","));
for (const pid of list) {
  try {
    process.kill(Number(pid));
    log("killed " + pid);
  } catch (e) {
    log("kill " + pid + " 失败 " + e.message);
  }
}
setTimeout(() => {
  const child = spawn(EXE, extra, { detached: true, stdio: "ignore", cwd: path.dirname(EXE) });
  child.unref();
  log("started " + child.pid + " args=" + extra.join(" "));
}, 4000);
