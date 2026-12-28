# -*- coding: utf-8 -*-
"""绿幕立绘归一：抠图 → 按「列高度」剔除脚下灰地面 → 统一画布尺寸。

模型总会在人物脚下画一块灰地面。直接按 alpha 取 bbox 会被这块灰撑到整幅
宽度，人物反而被缩得很小。所以这里按列统计前景高度：人物所在的列前景很高，
地面投影所在的列只有薄薄一层，低于人体高度 5% 的列直接不算进 bbox。
最后再清一次人物列范围内、贴底的低饱和灰。

python fix_ground.py <id> [<id> ...]
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image

sys.path.insert(0, str(Path(__file__).resolve().parent))
from build_one_avatar import RAW, FRAMES, cutout, CANVAS_W, CANVAS_H, TARGET_H, BOTTOM_PAD  # noqa: E402


def body_box(im: Image.Image):
    solid = np.array(im)[..., 3] > 24
    h, w = solid.shape
    col_h = solid.sum(axis=0)
    keep = np.where(col_h > max(6, int(h * 0.05)))[0]
    if keep.size == 0:
        return (0, 0, w, h)
    x0, x1 = int(keep.min()), int(keep.max())
    row_h = solid[:, x0:x1 + 1].sum(axis=1)
    rows = np.where(row_h > 0)[0]
    y0, y1 = int(rows.min()), int(rows.max())
    return (x0, y0, x1 + 1, y1 + 1)


def clear_bottom_gray(im: Image.Image, box) -> Image.Image:
    """底部高度带里，只保留「脚所在列 + 28px」的前景，其余全清。

    模型画的灰地面总是摊在人物两侧的脚边。脚踝那一行的前景列很窄，
    拿它当基准往外放宽 28px，就能把两侧灰面切干净，同时不碰鞋。
    """
    arr = np.array(im)
    a = arr[..., 3]
    x0, y0, x1, y1 = box
    h, w = a.shape
    band = max(8, int((y1 - y0) * 0.10))
    yb = y1 - band
    # 参考行取人物 78% 身高处（小腿/裙摆下缘），那一行一定还是干净的人物
    ry = y0 + int((y1 - y0) * 0.78)
    ref_cols = np.where(a[ry, :] > 24)[0]
    if ref_cols.size == 0:
        return im

    pad = 0  # 仅用于下面日志的边界参考，不再做列保留

    yy, xx = np.mgrid[0:h, 0:w]
    rgb = arr[..., :3].astype(np.int16)
    r, g, b = rgb[..., 0], rgb[..., 1], rgb[..., 2]
    mx = rgb.max(axis=2)
    mn = rgb.min(axis=2)
    low_sat = (mx - mn < 40) & (mx > 90) & (mx < 235)

    # 底部带里的低饱和灰 = 地面投影
    mask_gray = (yy >= yb) & (a > 24) & low_sat
    # 全图仍偏绿的像素 = 抠图没吃干净的绿幕残边（人物都没有这种亮绿）
    mask_green = (a > 24) & (g - r > 22) & (g - b > 22) & (g > 110)
    mask = mask_gray | mask_green

    out = arr.copy()
    out[..., 3] = np.where(mask, 0, a)
    print(f"  yb={yb} gray={int(mask_gray.sum())} green={int(mask_green.sum())} px")
    return Image.fromarray(out, "RGBA")


def fit_canvas(im: Image.Image) -> Image.Image:
    scale = TARGET_H / im.height
    im2 = im.resize((max(1, int(round(im.width * scale))), TARGET_H), Image.LANCZOS)
    if im2.width > CANVAS_W - 8:
        k = (CANVAS_W - 8) / im2.width
        im2 = im2.resize((CANVAS_W - 8, max(1, int(im2.height * k))), Image.LANCZOS)
    canvas = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    canvas.paste(im2, ((CANVAS_W - im2.width) // 2, CANVAS_H - BOTTOM_PAD - im2.height), im2)
    return canvas


def main() -> None:
    targets = sys.argv[1:]
    if not targets:
        raise SystemExit("用法: fix_ground.py <id> [<id> ...]")
    for aid in targets:
        src = RAW / f"{aid}.png"
        if not src.exists():
            print(f"{aid}: 缺原图 {src}")
            continue
        im = cutout(Image.open(src))
        box = body_box(im)
        print(f"{aid}: body_box={box} (src {im.size})")
        im = clear_bottom_gray(im, box).crop(box)
        canvas = fit_canvas(im)
        dest = FRAMES / aid / "base.png"
        dest.parent.mkdir(parents=True, exist_ok=True)
        canvas.save(dest, "PNG", optimize=True)
        a = np.array(canvas)[..., 3]
        print(f"{aid}: bbox={canvas.getbbox()} opaque={float((a > 16).mean()) * 100:.2f}% "
              f"file={dest.stat().st_size // 1024}KB")


if __name__ == "__main__":
    main()
