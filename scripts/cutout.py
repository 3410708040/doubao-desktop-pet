"""绿幕抠图 + 自动裁边，供桌宠自绘形象层使用。

用法：
  python scripts/cutout.py 输入图 输出图
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image


def cutout(src: Path, dst: Path) -> None:
    img = Image.open(src).convert("RGB")
    arr = np.asarray(img).astype(np.float32)
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
    other = np.maximum(r, b)
    excess = g - other  # 绿幕的程度

    # 硬背景：绿明显大于其它通道
    bg = (excess > 55) & (g > 90)
    # 边缘过渡带：在 12..55 之间做羽化
    soft = np.clip((excess - 12) / 43.0, 0.0, 1.0)
    alpha = np.where(bg, 0.0, 1.0 - soft * 0.85)

    # 去掉极小噪点（细碎绿边）
    alpha[alpha < 0.12] = 0.0

    # despill：把绿色溢出压回其它通道
    spill = np.clip(g - other, 0, None)
    g2 = g - spill * 0.9
    out = np.stack([r, g2, b], axis=-1)

    rgba = np.concatenate([out, (alpha * 255.0)[..., None]], axis=-1)
    rgba = np.clip(rgba, 0, 255).astype(np.uint8)
    res = Image.fromarray(rgba, mode="RGBA")

    bbox = res.getbbox()
    if bbox:
        res = res.crop(bbox)
    dst.parent.mkdir(parents=True, exist_ok=True)
    res.save(dst)
    print(f"saved {dst} {res.size[0]}x{res.size[1]}")


if __name__ == "__main__":
    cutout(Path(sys.argv[1]), Path(sys.argv[2]))
