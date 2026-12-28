/* 3D 形象管线（VRM + three.js + three-vrm）
 *
 * 和立绘、2D 建模并列的第三档：真三维网格 + 人形骨骼。
 * 为什么单独一个文件：这段代码要能被 node --check 单独校验，
 * 塞进 main.js 的模板字符串里就没法查语法了。
 *
 * 约定：
 *   - 画布 #db-3d，fixed 铺满窗口，z-index 与 #db-l2d 同级，默认 display:none
 *   - 模型走 http://127.0.0.1:12393/vrm-models/<名字>.vrm
 *   - 依赖 /pet-lib/three-vrm.bundle.js（esbuild 打的 IIFE，导出 window.THREE / window.VRMKIT）
 *   - 正交相机：桌宠窗口是竖长条，正交没有边缘畸变，像素级摆位，人物不会被拉宽
 */
(function () {
  if (window.__db3D) return;

  const S = {
    canvas: null,
    renderer: null,
    scene: null,
    camera: null,
    vrm: null,
    ready: false,
    loading: null,
    err: "",
    name: "",
    clock: null,
    raf: 0,
    fit: null,
    shadow: null,
    gaze: null,
    gazeCur: null,
    // 动作：{ kind, t, dur }
    anim: null,
    blinkAt: 0,
    blinkUntil: 0,
    speakUntil: 0,
    mouth: 0,
    lookAt: 0,
  };
  window.__db3D = S;

  const VIEW_H = 2.2; // 正交视野高（世界单位），人物占 96%
  const MODEL_H = VIEW_H * 0.96;

  function canvasEl() {
    if (S.canvas && !S.canvas.isConnected) S.canvas = null;
    if (S.canvas) return S.canvas;
    const c = document.createElement("canvas");
    c.id = "db-3d";
    c.style.cssText =
      "position:fixed;left:0;top:0;width:100%;height:100%;z-index:1;pointer-events:none;display:none;";
    (document.body || document.documentElement).appendChild(c);
    S.canvas = c;
    return c;
  }

  function loadScript(src) {
    return new Promise(function (res, rej) {
      if (window.__dbLib && window.__dbLib[src]) return res(true);
      const s = document.createElement("script");
      s.src = "/pet-lib/" + src;
      s.onload = function () {
        window.__dbLib = window.__dbLib || {};
        window.__dbLib[src] = true;
        res(true);
      };
      s.onerror = function () {
        rej(new Error("库加载失败 " + src));
      };
      document.head.appendChild(s);
    });
  }

  function isVRM0(vrm) {
    try {
      // VRM 0.x 的 metaVersion 是 "0"，1.0 是 "1"
      return String((vrm.meta && vrm.meta.metaVersion) || "0").charAt(0) !== "1";
    } catch (e) {
      return true;
    }
  }

  // 按窗口摆位：身高铺满 96%，脚踩窗口底，左右居中。
  // 正交相机下世界单位直接线性映射像素，所以这里只需要算一次缩放和偏移。
  function fit() {
    if (!S.vrm || !S.camera) return;
    const THREE = window.THREE;
    const w = window.innerWidth || 362;
    const h = window.innerHeight || 472;
    const aspect = w / Math.max(1, h);
    S.camera.left = (-VIEW_H * aspect) / 2;
    S.camera.right = (VIEW_H * aspect) / 2;
    S.camera.top = VIEW_H / 2;
    S.camera.bottom = -VIEW_H / 2;
    S.camera.updateProjectionMatrix();

    const vrm = S.vrm;
    vrm.scene.position.set(0, 0, 0);
    vrm.scene.rotation.set(0, vrm.scene.rotation.y || 0, 0);
    vrm.scene.scale.setScalar(1);
    vrm.scene.updateMatrixWorld(true);

    const box = new THREE.Box3().setFromObject(vrm.scene);
    const size = box.getSize(new THREE.Vector3());
    if (!size.y) return;
    // Box3 量不到蒙皮网格的形变（头发、双马尾跟着骨骼走），实测按包围盒铺满会把
    // 头顶的头发/蝴蝶结顶出画面，所以这里留 6% 余量，按包围盒的 94% 铺高。
    const s = (MODEL_H / size.y) * 0.94;
    vrm.scene.scale.setScalar(s);
    vrm.scene.updateMatrixWorld(true);
    const box2 = new THREE.Box3().setFromObject(vrm.scene);
    // 脚底对齐视野底，水平以包围盒中心对齐 0
    const cx = (box2.min.x + box2.max.x) / 2;
    vrm.scene.position.x -= cx;
    vrm.scene.position.y -= box2.min.y + VIEW_H * 0.5 - VIEW_H * 0.02;
    S.fit = { s: s, viewH: VIEW_H };
    // 位置变了，站立基准跟着更新——否则动作结束会把人弹回上一次的对位
    const u = vrm.scene.userData;
    u.__dbBaseX = vrm.scene.position.x;
    u.__dbBaseY = vrm.scene.position.y;
    u.__dbBaseRY = vrm.scene.rotation.y;
    // 脚下的接触阴影跟着人物宽度走
    if (S.shadow) {
      const w = box2.max.x - box2.min.x;
      S.shadow.position.x = 0;
      S.shadow.position.y = -VIEW_H * 0.5 + 0.035;
      S.shadow.scale.x = Math.max(0.45, Math.min(1.1, w * 0.62));
    }
  }

  function bone(name) {
    try {
      if (!S.vrm || !S.vrm.humanoid) return null;
      return S.vrm.humanoid.getNormalizedBoneNode(name) || null;
    } catch (e) {
      return null;
    }
  }

  // 脚下一团径向渐变的软阴影，纯 canvas 画，不占素材。
  function makeContactShadow(THREE) {
    try {
      const c = document.createElement("canvas");
      c.width = c.height = 128;
      const g = c.getContext("2d");
      const grd = g.createRadialGradient(64, 64, 0, 64, 64, 62);
      grd.addColorStop(0, "rgba(26,32,52,0.40)");
      grd.addColorStop(0.5, "rgba(26,32,52,0.16)");
      grd.addColorStop(1, "rgba(26,32,52,0)");
      g.fillStyle = grd;
      g.beginPath();
      g.arc(64, 64, 62, 0, Math.PI * 2);
      g.fill();
      const tex = new THREE.CanvasTexture(c);
      const m = new THREE.Mesh(
        new THREE.PlaneGeometry(1, 1),
        new THREE.MeshBasicMaterial({
          map: tex,
          transparent: true,
          depthWrite: false,
          depthTest: false,
        })
      );
      m.scale.set(0.62, 0.2, 1);
      m.position.set(0, -VIEW_H * 0.5 + 0.035, 0.4);
      m.renderOrder = -1; // 先画，人物压在它上面
      return m;
    } catch (e) {
      return null;
    }
  }

  // 头发/裙摆的物理（spring bone）。
  //
  // 这段是「换模型到底要不要重调」的答案：**大部分不用，但必须按模型自适应**。
  // 物理参数是模型作者写在 .vrm 文件里的，各家差得极远（实测两个模型）：
  //   alicia：        3 组 18 关节，stiffness 1.00~2.00（中位 1.60）、dragForce 0.50~0.80
  //   victoria-rubin：16 组 25 关节，stiffness 0.40~0.91（中位 0.50）、dragForce 0.05~0.40
  // 以前只有一句「所有关节 dragForce 抬到 0.92」——那是照着 alicia 调的。
  // 对 victoria 这种「刚度只有一半、关节还多一倍」的模型，阻尼再大也救不了：
  // 头发本身没有骨头，动作一带就整片甩起来。
  //
  // 现在的策略是「软的上顶、硬的保留」：
  //   stiffness   低于下限才顶到下限（本来硬的模型一点不动，不会被搞成僵角）
  //   dragForce   低于下限才顶（同上）
  //   gravityPower 只往下压（往上加会让长发像泡在水里一直飘）
  // 个别模型要特殊手感时，用 settings.vrmTune[文件名] 给一条覆盖，不用改代码。
  //
  // 2026-12-28 再抬一档：1.15 时代 alicia 稳住，但 victoria 的宽袖 + 长马尾
  // 在动作里还是成片晃（作者给的原值 stiffness 0.4~0.9、drag 0.05~0.4）。
  // 抬到 stiffness 1.6 / drag 1.1 / gravity 0.02，观感从「布片甩动」接近「布料摆动」。
  // 想回到更飘的手感，就给该模型写 vrmTune 覆盖，不用改这里。
  const SPRING_FLOOR = { stiffness: 1.6, drag: 1.1, gravity: 0.02 };
  function tuneSpringBones(vrm, name) {
    try {
      const mgr = vrm.springBoneManager;
      if (!mgr || !mgr.joints) return;
      const map = window.__dbSpringTune && typeof window.__dbSpringTune === "object" ? window.__dbSpringTune : {};
      const tune = (name && map[name]) || {};
      const num = function (v, d) {
        const n = Number(v);
        return Number.isFinite(n) ? n : d;
      };
      const floor = {
        stiffness: num(tune.stiffness, SPRING_FLOOR.stiffness),
        drag: num(tune.drag, SPRING_FLOOR.drag),
        gravity: num(tune.gravity, SPRING_FLOOR.gravity),
      };
      let up = 0;
      let keep = 0;
      mgr.joints.forEach(function (j) {
        const s = j.settings;
        if (!s) return;
        if (typeof s.dragForce === "number") s.dragForce = Math.max(s.dragForce, floor.drag);
        if (typeof s.stiffness === "number" && s.stiffness > 0) {
          if (s.stiffness < floor.stiffness) {
            s.stiffness = floor.stiffness;
            up++;
          } else keep++;
        }
        if (typeof s.gravityPower === "number") s.gravityPower = Math.min(s.gravityPower, floor.gravity);
      });
      console.warn(
        "[db] spring " + (name || "?") + "：顶硬 " + up + " / 本来就够 " + keep + " / 阈值 " + JSON.stringify(floor)
      );
    } catch (e) {}
  }

  function expr(name, v) {
    try {
      if (!S.vrm || !S.vrm.expressionManager) return;
      S.vrm.expressionManager.setValue(name, v);
    } catch (e) {}
  }

  // VRM 出厂是 T-pose（两臂平伸），桌宠得是自然站姿：手臂放下、略内收、小臂微屈。
  // 必须赶在 resetAnimPose() 之前做，这样这套姿态才是动作的「基准」，做完动作会回到站姿。
  function idlePose() {
    const set = function (n, ry, rz) {
      const b = bone(n);
      if (!b) return;
      if (ry !== null) b.rotation.y = ry;
      if (rz !== null) b.rotation.z = rz;
    };
    set("leftUpperArm", 0, 1.3);
    set("rightUpperArm", 0, -1.3);
    set("leftLowerArm", 0, 0.02);
    set("rightLowerArm", 0, -0.02);
    set("leftHand", 0, 0.06);
    set("rightHand", 0, -0.06);
    // 小臂再往前略带一点弯，垂手才不会像两根棍子
    const lla = bone("leftLowerArm");
    const rla = bone("rightLowerArm");
    if (lla) lla.rotation.x = 0.14;
    if (rla) rla.rotation.x = 0.14;
  }

  // 某根骨骼的「站立基准姿态」：第一次摸到它就记下来，之后所有动作偏移都在这上面叠加。
  // 以前只有动作结束才 restore，中途每帧 += 会一路累加——这就是「点一下人飞起来」的根源。
  const BASE_BONES = [
    "head",
    "neck",
    "spine",
    "chest",
    "leftUpperArm",
    "rightUpperArm",
    "leftLowerArm",
    "rightLowerArm",
    "leftHand",
    "rightHand",
  ];
  function baseOf(b) {
    if (!b) return null;
    if (b.userData.__dbBaseRot === undefined) {
      b.userData.__dbBaseRot = { x: b.rotation.x, y: b.rotation.y, z: b.rotation.z };
    }
    return b.userData.__dbBaseRot;
  }

  function resetAnimPose() {
    BASE_BONES.forEach(function (n) {
      const b = bone(n);
      if (!b) return;
      const r = baseOf(b);
      b.rotation.set(r.x, r.y, r.z);
    });
    if (S.vrm && S.vrm.scene) {
      const u = S.vrm.scene.userData;
      if (u.__dbBaseY === undefined) u.__dbBaseY = S.vrm.scene.position.y;
      if (u.__dbBaseX === undefined) u.__dbBaseX = S.vrm.scene.position.x;
      if (u.__dbBaseRY === undefined) u.__dbBaseRY = S.vrm.scene.rotation.y;
      S.vrm.scene.position.y = u.__dbBaseY;
      S.vrm.scene.position.x = u.__dbBaseX;
      S.vrm.scene.rotation.y = u.__dbBaseRY;
    }
  }

  // 「活着」的细节：呼吸、重心左右轻移、视线时不时换一个落点。
  // 全是绝对赋值（不是累加），所以永远不会漂；木讷感主要死在这三样上。
  function idleTick(now) {
    const t = now / 1000;
    const head = bone("head");
    const chest = bone("chest");
    const spine = bone("spine");

    // 视线每 1.8~4.4 秒换一个小偏移，眼睛一直钉在正前方才像假人
    if (!S.gaze || now > S.gaze.at) {
      S.gaze = {
        at: now + 1800 + Math.random() * 2600,
        y: (Math.random() - 0.5) * 0.26,
        x: (Math.random() - 0.5) * 0.1,
      };
    }
    if (!S.gazeCur) S.gazeCur = { y: 0, x: 0 };
    S.gazeCur.y += ((S.gaze.y || 0) - S.gazeCur.y) * 0.05;
    S.gazeCur.x += ((S.gaze.x || 0) - S.gazeCur.x) * 0.05;

    if (head) {
      const b = baseOf(head);
      head.rotation.y = b.y + S.gazeCur.y + Math.sin(t * 0.37) * 0.02;
      head.rotation.x = b.x + S.gazeCur.x + Math.sin(t * 0.61) * 0.011;
      head.rotation.z = b.z + Math.sin(t * 0.23) * 0.016;
    }
    if (chest) {
      const b = baseOf(chest);
      chest.rotation.x = b.x + Math.sin(t * 1.5) * 0.013;
    }
    if (spine) {
      const b = baseOf(spine);
      spine.rotation.x = b.x + Math.sin(t * 1.5) * 0.006;
      spine.rotation.z = b.z + Math.sin(t * 0.5) * 0.011;
    }
    // 手臂跟着呼吸轻轻晃一点点：手像两根焊死的棍子，是「木」的第二个来源
    const armL = bone("leftUpperArm");
    const armR = bone("rightUpperArm");
    const sway = Math.sin(t * 1.5) * 0.014 + Math.sin(t * 0.43) * 0.006;
    if (armL) {
      const b = baseOf(armL);
      armL.rotation.z = b.z + sway;
    }
    if (armR) {
      const b = baseOf(armR);
      armR.rotation.z = b.z - sway;
    }
    // 重心不再靠「整身位移」偷懒：那等于每帧抖一下地板，头发会跟着一直飘。
    // 左右轻重交给 spine 的 z 轴，视觉一样，spring bone 也不受罪。
    if (S.vrm && S.vrm.scene) {
      const u = S.vrm.scene.userData;
      if (u.__dbBaseY !== undefined) S.vrm.scene.position.y = u.__dbBaseY;
      if (u.__dbBaseX !== undefined) S.vrm.scene.position.x = u.__dbBaseX;
    }
    // 说话时跟着句子节拍轻轻点头，不至于「嘴在动、身体是雕塑」
    if (now < S.speakUntil && head) {
      head.rotation.x += Math.sin(t * 5.4) * 0.032;
      head.rotation.y += Math.sin(t * 2.7) * 0.018;
    }
  }

  // 程序化动作：只有骨骼才能这么玩（2D 那张图做不到）
  function applyAnim(t) {
    const a = S.anim;
    if (!a) return;
    const p = Math.min(1, t / a.dur);
    // 进出都用柔和曲线，别硬起硬停
    const ease = Math.sin(Math.PI * p);
    const head = bone("head");
    const spine = bone("spine");
    const arm = bone("rightUpperArm");
    const arm2 = bone("rightLowerArm");
    if (a.kind === "nod") {
      // 两下点头：第一下点头、第二下更轻，像真的在应声
      const n = Math.sin(p * Math.PI * 2) * 0.26 + Math.sin(p * Math.PI * 4) * 0.09;
      if (head) head.rotation.x += ease * n;
      if (spine) spine.rotation.x += ease * 0.045;
    } else if (a.kind === "tilt") {
      if (head) head.rotation.z += ease * 0.26;
      if (head) head.rotation.x += ease * 0.08;
      if (head) head.rotation.y += ease * -0.06;
    } else if (a.kind === "shy") {
      // 缩肩 + 低头 + 两只手收到身前（这组角度是实拍对比选出来的：手收到裙前，掌心相对）
      if (head) head.rotation.x += ease * 0.2;
      if (head) head.rotation.y += ease * 0.06;
      if (spine) spine.rotation.x += ease * 0.08;
      if (spine) spine.rotation.y += ease * 0.1;
      const armL = bone("leftUpperArm");
      const armR = bone("rightUpperArm");
      if (armL) {
        armL.rotation.z -= ease * 0.12;
        armL.rotation.x += ease * 0.2;
      }
      if (armR) {
        armR.rotation.z += ease * 0.12;
        armR.rotation.x += ease * 0.2;
      }
      const ll = bone("leftLowerArm");
      const rl = bone("rightLowerArm");
      if (ll) ll.rotation.x += ease * 0.95;
      if (rl) rl.rotation.x += ease * 0.95;
      expr("happy", 0.1 + ease * 0.3);
    } else if (a.kind === "wave") {
      // 举手打招呼：上臂斜上抬、小臂竖起来、手掌左右摇。
      // 角度是拿 hold 接口在运行窗口里逐组拍图比出来的（w9~w12 四组），w10 这组最像"喂～"。
      const lift = 1 - Math.pow(1 - Math.min(1, p / 0.3), 3);
      if (arm) arm.rotation.z += lift * 1.6;
      if (arm) arm.rotation.x += lift * -0.15;
      if (arm2) arm2.rotation.z += lift * 1.15;
      const swing = Math.sin((p - 0.3) * Math.PI * 5) * (p > 0.3 ? 1 : 0);
      const hand = bone("rightHand");
      if (hand) hand.rotation.y += ease * (0.34 * swing);
      if (hand) hand.rotation.z += ease * (0.22 + 0.1 * swing);
      expr("happy", 0.1 + ease * 0.4);
    } else if (a.kind === "hold") {
      // 调试用：按 S.holdPose 里的 {骨骼: {x,y,z}} 直接摆姿势，不参与正式动作。
      // 目的是能在运行中的窗口上「调一次角度、截一张图」，不用改代码重启。
      const hp = S.holdPose || {};
      Object.keys(hp).forEach(function (n) {
        const b = bone(n);
        if (!b) return;
        const v = hp[n] || {};
        if (typeof v.x === "number") b.rotation.x += v.x;
        if (typeof v.y === "number") b.rotation.y += v.y;
        if (typeof v.z === "number") b.rotation.z += v.z;
      });
    } else if (a.kind === "bounce" || a.kind === "jump") {
      // 之前 0.16 的抬升配合逐帧累加，直接把人送出画面；现在幅度收小、且是叠在基准上
      const amp = a.kind === "jump" ? 0.075 : 0.028;
      if (S.vrm && S.vrm.scene) {
        const u = S.vrm.scene.userData;
        const base = u.__dbBaseY === undefined ? 0 : u.__dbBaseY;
        S.vrm.scene.position.y = base + Math.abs(Math.sin(p * Math.PI)) * amp;
      }
      if (head) head.rotation.x += Math.sin(p * Math.PI) * 0.08;
      if (spine) spine.rotation.x += Math.sin(p * Math.PI) * 0.05;
    } else if (a.kind === "spin") {
      if (S.vrm && S.vrm.scene) S.vrm.scene.rotation.y += p * Math.PI * 2;
    }
    if (p >= 1) {
      S.anim = null;
      resetAnimPose();
    }
  }

  function loop() {
    S.raf = requestAnimationFrame(loop);
    const now = performance.now();
    const dt = Math.min(0.05, S.clock ? S.clock.getDelta() : 0.016);
    if (!S.vrm) return;

    // 眨眼：3~7 秒一次，闭合 120ms；偶尔来一次慢眨（180ms），频率一致就假
    if (!S.blinkUntil && now > S.blinkAt) {
      S.blinkSlow = Math.random() < 0.18;
      S.blinkUntil = now + (S.blinkSlow ? 190 : 110);
      S.blinkAt = now + 3000 + Math.random() * 4200;
    }
    if (S.blinkUntil && now > S.blinkUntil) {
      S.blinkUntil = 0;
      expr("blink", 0);
      expr("Blink", 0);
    } else if (S.blinkUntil) {
      expr("blink", 1);
      expr("Blink", 1);
    }

    // 口型：说话时按 8Hz 抖，不然嘴是死的
    if (now < S.speakUntil) {
      if (!S.mouth || now - S.mouth > 90) {
        S.mouth = now;
        const v = 0.12 + Math.random() * 0.55;
        expr("aa", v);
        expr("Aa", v);
      }
    } else {
      S.mouth = 0;
      expr("aa", 0);
      expr("Aa", 0);
    }
    // 说话时笑意重一点，安静时回到那点底笑（后面的动作会再往上叠）
    if (now < S.speakUntil) expr("happy", 0.26);
    else if (!S.anim) expr("happy", 0.1);

    if (S.anim) {
      // 关键：每帧先回站姿，再叠加这一帧的偏移。少了这一句，偏移会逐帧累加，
      // 「蹦一下」就会变成「飞上天」。
      resetAnimPose();
      applyAnim(now - S.anim.at);
    } else {
      idleTick(now);
    }

    try {
      S.vrm.update(dt);
    } catch (e) {}
    try {
      S.renderer.render(S.scene, S.camera);
    } catch (e) {}
  }

  function init(name) {
    if (S.ready && S.name === name) return Promise.resolve(true);
    if (S.loading) return S.loading;
    const job = (async function () {
      try {
        if (!name) throw new Error("这位形象还没有 3D 模型");
        const cv = canvasEl();
        await loadScript("three-vrm.bundle.js");
        const THREE = window.THREE;
        const K = window.VRMKIT;
        if (!THREE || !K) throw new Error("three-vrm 没就绪");

        if (S.renderer) {
          try {
            S.renderer.dispose();
          } catch (e) {}
        }
        const w = Math.max(64, window.innerWidth);
        const h = Math.max(64, window.innerHeight);
        const renderer = new THREE.WebGLRenderer({
          canvas: cv,
          alpha: true,
          antialias: true,
          premultipliedAlpha: false,
        });
        renderer.setPixelRatio(Math.min(1.5, window.devicePixelRatio || 1));
        renderer.setSize(w, h, false);
        renderer.setClearColor(0x000000, 0);
        if (THREE.SRGBColorSpace) renderer.outputColorSpace = THREE.SRGBColorSpace;

        const scene = new THREE.Scene();
        const aspect = w / h;
        const camera = new THREE.OrthographicCamera(
          (-VIEW_H * aspect) / 2,
          (VIEW_H * aspect) / 2,
          VIEW_H / 2,
          -VIEW_H / 2,
          0.01,
          60
        );
        camera.position.set(0, 0, 12);
        camera.lookAt(0, 0, 0);

        // 光的总和要压在 1.0 出头：three r155 之后光强是物理单位，
        // 以前四盏叠到 5.75（hemi 2.55 + key 1.75 + rim 0.9 + fill 0.55），
        // MToon 的浅色布料直接被推到 1.0 以上爆白，上机就是「曝光过度、闪眼睛」。
        // 现在 hemi 1.0 + key 0.85 + rim 0.35 + fill 0.25 ≈ 2.45，浅粉/白裙回到正常明度。
        scene.add(new THREE.HemisphereLight(0xffffff, 0x9aa4c0, 1.0));
        const key = new THREE.DirectionalLight(0xffffff, 0.85);
        key.position.set(1.6, 2.4, 3.2);
        scene.add(key);
        const rim = new THREE.DirectionalLight(0xbfd4ff, 0.35);
        rim.position.set(-2, 1.2, -2.5);
        scene.add(rim);
        // 正面偏下的补光：没有它，眼睛和脸颊是一片平的，人就显得木
        const fill = new THREE.DirectionalLight(0xfff3e6, 0.25);
        fill.position.set(-0.6, 0.2, 2.6);
        scene.add(fill);

        const loader = new K.GLTFLoader();
        loader.register(function (parser) {
          return new K.VRMLoaderPlugin(parser);
        });
        const gltf = await loader.loadAsync(
          "http://127.0.0.1:12393/vrm-models/" + encodeURIComponent(name) + ".vrm"
        );
        const vrm = gltf.userData.vrm;
        if (!vrm) throw new Error("这个文件里没有 VRM 数据");
        // 这里什么都不合并。以前调过 removeUnnecessaryJoints 或 combineSkeletons，
        // 两种都会动到 joint 的父子链/蒙皮，Alicia 这种长马尾就会整条飞起来。
        // 性能那点收益不值得拿头发换。
        // VRM0 朝 -Z，转到朝 +Z（相机在 +Z 一侧看它）
        if (isVRM0(vrm)) {
          try {
            K.VRMUtils.rotateVRM0(vrm);
          } catch (e) {}
        }
        vrm.scene.traverse(function (o) {
          o.frustumCulled = false;
          if (o.isMesh) o.material && (o.material.side = THREE.FrontSide);
        });
        scene.add(vrm.scene);
        // 阻尼/刚度：按模型自适应（软的顶到下限、硬的保持），见 tuneSpringBones
        tuneSpringBones(vrm, name);
        // 脚下一圈很淡的接触阴影：没有它，人物像浮在空气里（这也是「假」的一大来源）
        S.shadow = makeContactShadow(THREE);
        if (S.shadow) scene.add(S.shadow);

        S.renderer = renderer;
        S.scene = scene;
        S.camera = camera;
        S.vrm = vrm;
        S.name = name;
        S.err = "";
        S.ready = true;
        S.clock = new THREE.Clock();
        idlePose();
        // normalized 骨骼的旋转要过一次 vrm.update() 才会同步到真骨骼上，
        // 不然下面 fit() 量的还是 T-pose 的包围盒（人物会顶出画面）
        try {
          vrm.update(0.0001);
        } catch (e) {}
        fit();
        resetAnimPose();
        if (!S.raf) loop();
        // 面无表情的 VRM 是最「木」的；给一点点笑意当底色，说话/害羞时会再叠
        try {
          expr("happy", 0.1);
        } catch (e) {}
        console.warn("[db] 3D 就绪 " + name + " " + w + "x" + h);
        return true;
      } catch (e) {
        S.err = String((e && e.message) || e);
        S.ready = false;
        console.warn("[db] 3D 没起来：" + S.err + "（回落到立绘）");
      }
      return S.ready;
    })();
    // 注意：不能写在外层 finally 里——async 同步段先跑完才轮到赋值，
    // 那样 S.loading 会被赋成一个已经结束的 promise，永远卡住后续调用。
    S.loading = job;
    job.then(
      function () {
        if (S.loading === job) S.loading = null;
      },
      function () {
        if (S.loading === job) S.loading = null;
      }
    );
    return job;
  }

  window.addEventListener("resize", function () {
    if (!S.renderer) return;
    const w = window.innerWidth;
    const h = window.innerHeight;
    S.renderer.setSize(w, h, false);
    fit();
  });

  window.__db3Dapi = {
    state: function () {
      const c = S.canvas;
      return {
        source: "vrm",
        model: S.name,
        kind: "vrm",
        ready: !!S.ready,
        loading: !!S.loading,
        err: S.err,
        w: c ? c.width : 0,
        h: c ? c.height : 0,
        shown: c ? c.style.display : "-",
        fit: S.fit,
      };
    },
    // on=true 显示并（首次）加载；on=false 只藏起来，不销毁，切回来立刻能用
    setVisible: function (on, name) {
      const cv = canvasEl();
      if (!on) {
        cv.style.display = "none";
        return false;
      }
      cv.style.display = "block";
      const want = name || S.name;
      if (S.ready && S.name === want) {
        fit();
        return true;
      }
      init(want).then(function (ok) {
        if (!ok && S.canvas) S.canvas.style.display = "none";
      });
      return true;
    },
    // 调试：把某个姿势钉住（pose 形如 {rightUpperArm:{z:1.05}}），配合截图调参数用
    hold: function (pose) {
      S.holdPose = pose || {};
      S.anim = { kind: "hold", at: performance.now(), dur: 1e9 };
      return true;
    },
    release: function () {
      S.holdPose = null;
      S.anim = null;
      resetAnimPose();
      return true;
    },
    reload: function (name) {
      S.ready = false;
      S.name = "";
      S.vrm = null;
      return init(name);
    },
    fit: function () {
      fit();
      return true;
    },
    // 骨骼动作：nod / tilt / shy / wave / bounce / jump / spin
    play: function (name) {
      const kinds = ["nod", "tilt", "shy", "wave", "bounce", "jump", "spin"];
      if (kinds.indexOf(name) < 0) return false;
      if (!S.ready) return false;
      resetAnimPose();
      // 动作放慢：长马尾是弹簧，甩得越快飞得越夸张
      const dur = name === "spin" ? 1400 : name === "wave" ? 2000 : name === "shy" ? 1800 : 1700;
      S.anim = { kind: name, at: performance.now(), dur: dur };
      return true;
    },
    speak: function (ms) {
      S.speakUntil = performance.now() + (ms || 1200);
      return true;
    },
    stopSpeak: function () {
      S.speakUntil = 0;
      expr("aa", 0);
      expr("Aa", 0);
      return true;
    },
  };
})();
