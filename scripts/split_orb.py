"""把伴生团子从立绘帧里剥离，单独出一张 orb.png，前端用独立图层渲染。

原因：团子在四张动作差分帧里位置各不相同，整帧切换时会“闪跳”。
把它从帧里删掉、改成独立的 DOM 图层后，任何动作下团子都纹丝不动（还能自己飘）。

产出：
  frames/orb.png                 团子（透明底）
  frames/base|blink|talk.png     已抹除团子
  frames/wave/0..3.png           已抹除团子

用法：
  python scripts/split_orb.py --stat
  python scripts/split_orb.py
"""

import sys
from collections import deque
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

A = Path(r"E:\project\doubao-desktop-pet\assets\doubao-girl")
F = A / "frames"
W = F / "wave"
SCALE = 4  # 连通域分析的下采样倍数


def label_small(alpha_small: np.ndarray, thresh: int = 40):
    h, w = alpha_small.shape
    mask = alpha_small > thresh
    lab = np.zeros((h, w), dtype=np.int32)
    cur = 0
    comps = []
    for y in range(h):
        for x in range(w):
            if not mask[y, x] or lab[y, x]:
                continue
            cur += 1
            q = deque([(y, x)])
            lab[y, x] = cur
            x0 = x1 = x
            y0 = y1 = y
            n = 0
            while q:
                cy, cx = q.popleft()
                n += 1
                if cx < x0: x0 = cx
                if cx > x1: x1 = cx
                if cy < y0: y0 = cy
                if cy > y1: y1 = cy
                for dy, dx in ((1, 0), (-1, 0), (0, 1), (0, -1)):
                    ny, nx = cy + dy, cx + dx
                    if 0 <= ny < h and 0 <= nx < w and mask[ny, nx] and not lab[ny, nx]:
                        lab[ny, nx] = cur
                        q.append((ny, nx))
            comps.append((cur, n, (x0, y0, x1 + 1, y1 + 1)))
    comps.sort(key=lambda t: -t[1])
    return lab, comps


def find_orb(im: Image.Image):
    """返回 (orb_label_id, orb_bbox_fullres, main_label_id) 或 None。"""
    arr = np.asarray(im)
    a = arr[..., 3]
    small = Image.fromarray(a, "L").resize(
        (max(1, im.size[0] // SCALE), max(1, im.size[1] // SCALE)), Image.BILINEAR
    )
    lab, comps = label_small(np.asarray(small), 60)
    if len(comps) < 2:
        return None
    main = comps[0]
    # 团子：非主体块里面积最大、且中心在图的右上区域
    H, Wd = im.size[1], im.size[0]
    best = None
    for cid, n, bb in comps[1:]:
        if n < 120:
            continue
        cx = (bb[0] + bb[2]) / 2 * SCALE
        cy = (bb[1] + bb[3]) / 2 * SCALE
        if cx > Wd * 0.5 and cy < H * 0.45:
            if best is None or n > best[1]:
                best = (cid, n, bb, cx, cy)
    if not best:
        return None
    cid, n, bb, cx, cy = best
    full = (
        max(0, bb[0] * SCALE - 6),
        max(0, bb[1] * SCALE - 6),
        min(Wd, bb[2] * SCALE + 6),
        min(H, bb[3] * SCALE + 6),
    )
    return lab, cid, full, (cx, cy)


def erase(im: Image.Image, lab, cid) -> Image.Image:
    """把 label==cid 的像素 alpha 清零（放大回原尺寸，外扩 1px 羽化）。"""
    arr = np.asarray(im).copy()
    small = np.where(lab == cid, 255, 0).astype(np.uint8)
    up = Image.fromarray(small, "L").resize(im.size, Image.NEAREST)
    up = up.filter(ImageFilter.MaxFilter(3)).filter(ImageFilter.GaussianBlur(1.0))
    m = np.asarray(up).astype(np.float32) / 255.0
    arr[..., 3] = np.clip(arr[..., 3].astype(np.float32) * (1.0 - m), 0, 255).astype(np.uint8)
    return Image.fromarray(arr, "RGBA")


def main():
    stat = "--stat" in sys.argv

    base = Image.open(F / "base.png").convert("RGBA")
    r = find_orb(base)
    if not r:
        print("orb not found on base")
        return
    lab, cid, full, center = r
    print(f"orb label={cid} bbox={full} center=({center[0]:.0f},{center[1]:.0f}) size={base.size}")

    # 团子图像（用完整 alpha，含光晕）
    orb = base.crop(full)
    # 把该块里非团子的像素清掉（避免带上主体边缘）
    sm = np.where(lab == cid, 255, 0).astype(np.uint8)
    up = Image.fromarray(sm, "L").resize(base.size, Image.NEAREST)
    m = np.asarray(up.crop(full)).astype(np.float32) / 255.0
    oa = np.asarray(orb).copy()
    oa[..., 3] = (oa[..., 3].astype(np.float32) * np.clip(m * 1.15, 0, 1)).astype(np.uint8)
    orb = Image.fromarray(oa, "RGBA")
    bw, bh = orb.size
    print(f"orb.png {bw}x{bh}")

    # 相对位置（供前端 CSS 定位）
    left_pct = full[0] / base.size[0] * 100
    top_pct = full[1] / base.size[1] * 100
    wid_pct = bw / base.size[0] * 100
    print(f"orb css: left {left_pct:.2f}% top {top_pct:.2f}% width {wid_pct:.2f}%")

    if stat:
        return

    orb.save(F / "orb.png")
    info = f"left:{left_pct:.2f} top:{top_pct:.2f} width:{wid_pct:.2f}\n"
    (F / "orb.css.txt").write_text(info, encoding="utf-8")

    targets = [F / "base.png", F / "blink.png", F / "talk.png"] + [W / f"{n}.png" for n in "0123"]
    for p in targets:
        if not p.exists():
            continue
        im = Image.open(p).convert("RGBA")
        r2 = find_orb(im)
        if not r2:
            print(f"{p.name}: no orb detected, skip")
            continue
        lab2, cid2, full2, c2 = r2
        out = erase(im, lab2, cid2)
        out.save(p)
        print(f"{p.name}: orb erased at {full2}")

    print("done")


if __name__ == "__main__":
    main()
