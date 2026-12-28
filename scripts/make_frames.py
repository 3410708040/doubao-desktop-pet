"""生成桌宠形象差分帧：只把差分图中「脸部变化区」贴回主图，保证身体完全一致，
并统一裁成相同尺寸的透明 PNG。

用法：
  python scripts/make_frames.py [输入目录] [输出目录]
  例：python scripts/make_frames.py assets/doubao-girl/raw2 assets/doubao-girl/frames/v2
输入（默认）：
  assets/doubao-girl/raw/master.png / blink.png / talk.png
输出（默认）：
  assets/doubao-girl/frames/base.png / blink.png / talk.png
"""

import sys

from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(r"E:\project\doubao-desktop-pet\assets\doubao-girl")
RAW = Path(sys.argv[1]) if len(sys.argv) > 1 else ROOT / "raw"
OUT = Path(sys.argv[2]) if len(sys.argv) > 2 else ROOT / "frames"


def alpha_of(rgb: np.ndarray) -> np.ndarray:
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    other = np.maximum(r, b)
    excess = g - other
    bg = (excess > 55) & (g > 90)
    soft = np.clip((excess - 12) / 43.0, 0.0, 1.0)
    alpha = np.where(bg, 0.0, 1.0 - soft * 0.85)
    alpha[alpha < 0.12] = 0.0
    return alpha


def despill(rgb: np.ndarray) -> np.ndarray:
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    other = np.maximum(r, b)
    spill = np.clip(g - other, 0, None)
    g2 = g - spill * 0.9
    return np.stack([r, g2, b], axis=-1)


def face_mask(base: np.ndarray, other: np.ndarray) -> np.ndarray:
    diff = np.abs(base - other).sum(axis=-1)
    mask = diff > 36
    h, w = mask.shape
    # 只允许头部区域（上 30%，横向中间 60%）
    allow = np.zeros_like(mask)
    allow[int(h * 0.02) : int(h * 0.30), int(w * 0.20) : int(w * 0.80)] = True
    mask &= allow
    m = Image.fromarray((mask * 255).astype(np.uint8))
    m = m.filter(ImageFilter.MaxFilter(9)).filter(ImageFilter.GaussianBlur(4))
    return np.asarray(m).astype(np.float32) / 255.0


def main() -> None:
    base_img = Image.open(RAW / "master.png").convert("RGB")
    W, H = base_img.size
    b_arr = np.asarray(base_img).astype(np.float32)

    blend = {}
    for name in ("blink", "talk"):
        p = RAW / f"{name}.png"
        im = Image.open(p).convert("RGB")
        if im.size != (W, H):
            im = im.resize((W, H), Image.LANCZOS)
        o = np.asarray(im).astype(np.float32)
        m = face_mask(b_arr, o)[..., None]
        blend[name] = b_arr * (1 - m) + o * m

    # 统一 bbox：以主图为准
    a_base = alpha_of(b_arr)
    ys, xs = np.where(a_base > 0.05)
    if len(ys) == 0:
        raise SystemExit("主图抠不出主体")
    pad = 12
    y0, y1 = max(ys.min() - pad, 0), min(ys.max() + pad + 1, H)
    x0, x1 = max(xs.min() - pad, 0), min(xs.max() + pad + 1, W)
    OUT.mkdir(parents=True, exist_ok=True)

    frames = {"base": b_arr, **blend}
    for name, arr in frames.items():
        a = alpha_of(arr)
        rgb = despill(arr)
        rgba = np.concatenate([rgb, (a * 255)[..., None]], axis=-1)
        rgba = np.clip(rgba, 0, 255).astype(np.uint8)[y0:y1, x0:x1]
        img = Image.fromarray(rgba, mode="RGBA")
        img.save(OUT / f"{name}.png")
        print(f"{name}: {img.size[0]}x{img.size[1]}")


if __name__ == "__main__":
    main()
