// 临时自检：把 html 里的 <script> 内联脚本抽出来编译，抓语法错误
const fs = require("fs");
const vm = require("vm");

const files = process.argv.slice(2);
for (const f of files) {
  const src = fs.readFileSync(f, "utf8");
  const re = /<script(?![^>]*\bsrc=)[^>]*>([\s\S]*?)<\/script>/gi;
  let m;
  let n = 0;
  while ((m = re.exec(src))) {
    n++;
    const code = m[1];
    if (!code.trim()) continue;
    try {
      new vm.Script(code, { filename: f + "#script" + n });
      console.log(`OK   ${f} script#${n} (${code.length} chars)`);
    } catch (e) {
      console.log(`FAIL ${f} script#${n}: ${e.message}`);
      process.exitCode = 1;
    }
  }
  if (n === 0) console.log(`---- ${f} 没有内联脚本`);
}
