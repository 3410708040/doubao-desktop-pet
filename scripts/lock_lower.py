"""锁定挥手序列帧的下半身：腿、裙下摆一律用静止帧像素，消除 AI 重绘带来的形变抖动。

挥手只动手臂，躯干以下不该有任何变化。AI 差分帧虽然姿势对，但下半身整体
偏瘦、发尾长度也不同，逐帧切换时会有轻微“呼吸式抖动”。这里对 y 做一段
渐变过渡，把 y > y1 的区域完全换回静止帧。

用法：
  python scripts/lock_lower.py        # v2（frames\\）
  python scripts/lock_lower.py v1     # v1（frames\\v1\\）
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

F = Path(r"E:\project\doubao-desktop-pet\assets\doubao-girl\frames")
if len(sys.argv) > 1 and sys.argv[1] == "v1":
    F = F / "v1"
W = F / "wave"

Y0 = 0.55  # 从此往下开始混合
Y1 = 0.67  # 到此完全用静止帧


def main():
    base = np.asarray(Image.open(F / "base.png").convert("RGBA")).astype(np.float32)
    h = base.shape[0]
    y0, y1 = int(h * Y0), int(h * Y1)

    ramp = np.ones((h, 1), dtype=np.float32)
    if y1 > y0:
        seg = np.linspace(1.0, 0.0, y1 - y0, dtype=np.float32).reshape(-1, 1)
        ramp[y0:y1] = seg
        ramp[y1:] = 0.0
    else:
        ramp[y0:] = 0.0
    w = ramp[:, :, None]  # AI 帧权重

    for name in ["1", "2", "3"]:
        p = W / f"{name}.png"
        ai = np.asarray(Image.open(p).convert("RGBA")).astype(np.float32)
        comp = ai * w + base * (1.0 - w)
        Image.fromarray(np.clip(comp, 0, 255).astype(np.uint8), "RGBA").save(p)
        print(f"{name}.png lower body locked (y0={y0}, y1={y1})")


if __name__ == "__main__":
    main()
