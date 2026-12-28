"""按「最长连续前景段」重新定主体 bbox 并归一，避免地面灰影/散点把 bbox 撑开。

用法: python crop_subject.py <id> [<id> ...]
读取 assets\\doubao-girl\\frames\\<id>\\base.png，处理后就地写回。
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageFilter

ROOT = Path(r"E:\project\doubao-desktop-pet")
FRAMES = ROOT / "assets" / "doubao-girl" / "frames"
CANVAS_W, CANVAS_H = 1067, 2263
TARGET_H = 2150
BOTTOM_PAD = 30


def longest_runs(arr2d, axis):
    """返回沿 axis 方向每个切片的最长连续 True 长度。"""
    a = arr2d if axis == 0 else arr2d.T
    out = np.zeros(a.shape[1], dtype=np.int32)
    for i in range(a.shape[1]):
        col = a[:, i]
        if not col.any():
            continue
        d = np.diff(np.concatenate(([0], col.astype(np.int8), [0])))
        starts = np.where(d == 1)[0]
        ends = np.where(d == -1)[0]
        out[i] = int((ends - starts).max())
    return out


def process(img_id):
    p = FRAMES / img_id / "base.png"
    im = Image.open(p).convert("RGBA")
    a = im.split()[3].filter(ImageFilter.MinFilter(3))
    mask = np.array(a) > 64
    h, w = mask.shape

    col_runs = longest_runs(mask, axis=0)
    keep_x = np.where(col_runs > 0.06 * h)[0]
    if keep_x.size == 0:
        print(f"{img_id}: 无有效列，跳过")
        return
    x0, x1 = int(keep_x.min()), int(keep_x.max()) + 1

    sub = mask[:, x0:x1]
    row_runs = longest_runs(sub, axis=1)
    keep_y = np.where(row_runs > 0.03 * (x1 - x0))[0]
    if keep_y.size == 0:
        print(f"{img_id}: 无有效行，跳过")
        return
    y0, y1 = int(keep_y.min()), int(keep_y.max()) + 1

    # 主体裁切（用原图 alpha，不用腐蚀后的）
    body = im.crop((x0, y0, x1, y1))
    bw, bh = body.size
    # 以高度为基准归一；长裙展开很宽时允许左右出血（最多 40%），保证四人等高
    scale = TARGET_H / bh
    if bw * scale > CANVAS_W * 1.4:
        scale = CANVAS_W * 1.4 / bw
    nw = max(1, int(round(bw * scale)))
    nh = max(1, int(round(bh * scale)))
    body = body.resize((nw, nh), Image.LANCZOS)

    out = Image.new("RGBA", (CANVAS_W, CANVAS_H), (0, 0, 0, 0))
    left = (CANVAS_W - nw) // 2
    top = CANVAS_H - BOTTOM_PAD - nh
    out.paste(body, (left, top), body)
    out.save(p, optimize=True)
    print(f"{img_id}: bbox=({x0},{y0},{x1},{y1}) 主体={bw}x{bh} -> 贴 ({left},{top}) {nw}x{nh}")


if __name__ == "__main__":
    ids = sys.argv[1:]
    if not ids:
        print("需要传入形象 id")
        sys.exit(1)
    for i in ids:
        process(i)
