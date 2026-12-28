"""重建豆包娘 v2 全部帧，并按「同框裁切 + 色彩对齐」输出挥手序列帧。

产出：
  assets/doubao-girl/frames/base.png|blink.png|talk.png   （静止/眨眼/说话，统一新框）
  assets/doubao-girl/frames/wave/0.png|1.png|2.png|3.png （挥手序列，与静止帧同框同色）

为什么这样做：
  - 之前整图只换 src 会“闪”，因为 AI 差分帧整体色调/位置与 master 有漂移。
  - 这里先把每帧按「底部脚位」对齐（不是按 bbox 中点，手臂伸展会拉偏中点），
    再把非透明区域的颜色均值/方差线性拉回 master，最后统一用并集裁切框输出。
  - 身体像素在静止帧里保持 master 原样，不做任何贴回/混合，避免糊。

用法：
  python scripts/make_wave.py           # 输出全部帧
  python scripts/make_wave.py --stat    # 只打印诊断
"""

import sys
from pathlib import Path

import numpy as np
from PIL import Image

ASSETS = Path(r"E:\project\doubao-desktop-pet\assets\doubao-girl")
RAW = ASSETS / "raw2"
WAVESRC = ASSETS / "raw_wave"
OUT = ASSETS / "frames"
OUTW = OUT / "wave"


def key(im: Image.Image):
    """绿幕抠图。返回 float rgb(0-255) 与 alpha(0-1)。"""
    arr = np.asarray(im.convert("RGB")).astype(np.float32)
    r, g, b = arr[..., 0], arr[..., 1], arr[..., 2]
    other = np.maximum(r, b)
    excess = g - other
    bg = (excess > 55) & (g > 90)
    soft = np.clip((excess - 12) / 43.0, 0.0, 1.0)
    alpha = np.where(bg, 0.0, 1.0 - soft * 0.85)
    alpha[alpha < 0.12] = 0.0
    spill = np.clip(excess, 0, None)
    g2 = g - spill * 0.9
    rgb = np.clip(np.stack([r, g2, b], axis=-1), 0, 255)
    return rgb, alpha


def load_rgba(p: Path) -> Image.Image:
    rgb, a = key(Image.open(p))
    rgba = np.concatenate([rgb, (a * 255.0)[..., None]], axis=-1).astype(np.uint8)
    return Image.fromarray(rgba, "RGBA")


def foot_anchor(im: Image.Image):
    """底部 70 行的 alpha 质心 x + bbox bottom。"""
    a = np.asarray(im)[..., 3].astype(np.float32)
    bb = im.getbbox()
    y0 = max(bb[1], bb[3] - 70)
    band = a[y0 : bb[3], :]
    xs = np.arange(a.shape[1])[None, :]
    w = band.sum()
    cx = float((band * xs).sum() / w) if w > 0 else (bb[0] + bb[2]) / 2.0
    return cx, bb[3]


def align(im: Image.Image, target_cx: float, target_bottom: int) -> Image.Image:
    cx, bot = foot_anchor(im)
    dx = int(round(target_cx - cx))
    dy = int(target_bottom - bot)
    out = Image.new("RGBA", im.size, (0, 0, 0, 0))
    out.paste(im, (dx, dy))
    return out


def color_match(src: np.ndarray, ref: np.ndarray) -> np.ndarray:
    """把 src 的非透明像素颜色线性拉回 ref 的统计量（逐通道）。"""
    sm = src[..., 3] > 128
    rm = ref[..., 3] > 128
    out = src.astype(np.float32).copy()
    for c in range(3):
        s = src[..., c][sm].astype(np.float32)
        r = ref[..., c][rm].astype(np.float32)
        if s.size < 100 or s.std() < 1e-3:
            continue
        a = r.std() / s.std()
        a = float(np.clip(a, 0.75, 1.35))
        b = r.mean() - a * s.mean()
        out[..., c] = np.clip(out[..., c] * a + b, 0, 255)
    return out.astype(np.uint8)


def main():
    stat_only = "--stat" in sys.argv

    master = load_rgba(RAW / "master.png")
    blink = load_rgba(RAW / "blink.png")
    talk = load_rgba(RAW / "talk.png")

    tcx, tbot = foot_anchor(master)
    print(f"master foot anchor cx={tcx:.1f} bottom={tbot}")
    blink = align(blink, tcx, tbot)
    talk = align(talk, tcx, tbot)

    waves = []
    for name in ["1.png", "2.png", "3.png"]:
        p = WAVESRC / name
        if not p.exists():
            print(f"missing {p}")
            continue
        im = align(load_rgba(p), tcx, tbot)
        waves.append((p.stem, im))
        print(f"{name} aligned bbox={im.getbbox()}")

    m_arr = np.asarray(master)
    # 统一裁切框 = master / blink / talk / waves 的 bbox 并集
    L, T, R, B = master.getbbox()
    for im in [blink, talk] + [w[1] for w in waves]:
        bb = im.getbbox()
        L, T = min(L, bb[0]), min(T, bb[1])
        R, B = max(R, bb[2]), max(B, bb[3])
    pad = 3
    box = (max(0, L - pad), max(0, T - pad), min(master.size[0], R + pad), min(master.size[1], B + pad))
    print(f"union box {box} -> {box[2]-box[0]}x{box[3]-box[1]}")

    if stat_only:
        return

    OUT.mkdir(parents=True, exist_ok=True)
    OUTW.mkdir(parents=True, exist_ok=True)

    master.crop(box).save(OUT / "base.png")
    blink.crop(box).save(OUT / "blink.png")
    talk.crop(box).save(OUT / "talk.png")
    master.crop(box).save(OUTW / "0.png")
    print("saved base/blink/talk + wave/0")

    for name, im in waves:
        matched = color_match(np.asarray(im), m_arr)
        img = Image.fromarray(matched, "RGBA")
        p = OUTW / f"{name}.png"
        img.crop(box).save(p)
        print(f"saved {p.name} {img.crop(box).size}")

    # 兼容旧的 v2 目录
    v2 = OUT / "v2"
    if v2.exists():
        for f in ["base.png", "blink.png", "talk.png"]:
            (Image.open(OUT / f)).save(v2 / f)
        print("synced frames/v2")


if __name__ == "__main__":
    main()
