# -*- coding: utf-8 -*-
"""单张绿幕立绘抠图：python build_one_avatar.py <id> <url>"""
import sys
import urllib.request
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter

ROOT = Path(r"E:\project\doubao-desktop-pet")
BASE = ROOT / "assets" / "doubao-girl"
RAW = BASE / "raw_multi"
FRAMES = BASE / "frames"

CANVAS_W, CANVAS_H = 1067, 2263
TARGET_H = 2150
BOTTOM_PAD = 30
MAGIC = (255, 0, 255)


def fetch(url: str, dest: Path) -> None:
    if dest.exists() and dest.stat().st_size > 20000:
        return
    req = urllib.request.Request(url, headers={"User-Agent": "Mozilla/5.0"})
    with urllib.request.urlopen(req, timeout=90) as resp:
        dest.write_bytes(resp.read())


def cutout(im: Image.Image) -> Image.Image:
    im = im.convert("RGBA")
    w, h = im.size

    sw, sh = max(1, w // 4), max(1, h // 4)
    small = im.convert("RGB").resize((sw, sh), Image.NEAREST)
    for seed in [(0, 0), (sw - 1, 0), (0, sh - 1), (sw - 1, sh - 1)]:
        try:
            ImageDraw.floodfill(small, seed, MAGIC, thresh=95)
        except Exception:
            pass
    sm = np.array(small)
    outer_small = (sm[..., 0] == 255) & (sm[..., 1] == 0) & (sm[..., 2] == 255)
    outer = np.array(
        Image.fromarray((outer_small * 255).astype(np.uint8), "L").resize((w, h), Image.NEAREST)
    ) > 127

    arr = np.array(im.convert("RGB"))
    r = arr[..., 0].astype(np.int16)
    g = arr[..., 1].astype(np.int16)
    b = arr[..., 2].astype(np.int16)
    gm = (g - r > 30) & (g - b > 30)
    strong_green = (g > 140) & (g - r > 70) & (g - b > 70)
    final_green = (outer & gm) | strong_green

    alpha = np.where(final_green, 0, 255).astype(np.uint8)
    alpha_img = Image.fromarray(alpha, "L").filter(ImageFilter.MinFilter(3))
    alpha_img = alpha_img.filter(ImageFilter.GaussianBlur(0.6))

    out = np.array(im).astype(np.float32)
    rr, gg, bb = out[..., 0], out[..., 1], out[..., 2]
    neutral = (rr + bb) * 0.5
    spill = gg - neutral
    gg = np.where(spill > 0, gg - spill * 0.95, gg)
    out[..., 1] = gg
    out[..., 3] = np.array(alpha_img).astype(np.float32)
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "RGBA")


def place(im: Image.Image) -> Image.Image:
    bbox = im.getbbox()
    if bbox is None:
        raise ValueError("抠图后为空")
    im = im.crop(bbox)
    scale = TARGET_H / im.height
    im2 = im.resize((max(1, int(round(im.width * scale))), TARGET_H), Image.LANCZOS)
    if im2.width > CANVAS_W - 8:
        k = (CANVAS_W - 8) / im2.width
        im2 = im2.resize((CANVAS_W - 8, max(1, int(im2.height * k))), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    canvas.paste(im2, ((CANVAS_W - im2.width) // 2, CANVAS_H - BOTTOM_PAD - im2.height), im2)
    return canvas


def main() -> None:
    if len(sys.argv) < 3:
        raise SystemExit("用法: build_one_avatar.py <id> <url>")
    name, url = sys.argv[1], sys.argv[2]
    RAW.mkdir(parents=True, exist_ok=True)
    src = RAW / f"{name}.png"
    fetch(url, src)
    im = Image.open(src)
    canvas = place(cutout(im))
    outdir = FRAMES / name
    outdir.mkdir(parents=True, exist_ok=True)
    out = outdir / "base.png"
    canvas.save(out, "PNG", optimize=True)
    a = np.array(canvas)[..., 3]
    print(f"{name}: src={im.size} bbox={canvas.getbbox()} opaque={float((a > 16).mean()) * 100:.2f}% file={out.stat().st_size // 1024}KB")


if __name__ == "__main__":
    main()
