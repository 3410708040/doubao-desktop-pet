# -*- coding: utf-8 -*-
"""清掉抠图后与人物不连通的地面投影残块：python cleanup_alpha.py <png> [<png2> ...]"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image

SCALE = 2


def label_components(mask: np.ndarray) -> np.ndarray:
    """8 邻域连通域标记，返回 labels（0 为背景）。"""
    h, w = mask.shape
    labels = np.zeros((h, w), dtype=np.int32)
    cur = 0
    stack = []
    for y0 in range(h):
        for x0 in range(w):
            if not mask[y0, x0] or labels[y0, x0]:
                continue
            cur += 1
            labels[y0, x0] = cur
            stack.append((y0, x0))
            while stack:
                y, x = stack.pop()
                for dy in (-1, 0, 1):
                    ny = y + dy
                    if ny < 0 or ny >= h:
                        continue
                    for dx in (-1, 0, 1):
                        nx = x + dx
                        if nx < 0 or nx >= w:
                            continue
                        if mask[ny, nx] and not labels[ny, nx]:
                            labels[ny, nx] = cur
                            stack.append((ny, nx))
    return labels


def clean(path: Path) -> None:
    im = Image.open(path).convert("RGBA")
    a = np.array(im)[..., 3]
    h, w = a.shape
    small = a[::SCALE, ::SCALE] > 8
    sh, sw = small.shape
    labels = label_components(small)

    # 人物种子：画面水平中线两侧、身体区域
    seeds = [(int(sh * fy), int(sw * fx)) for fy in (0.15, 0.3, 0.45) for fx in (0.45, 0.5, 0.55)]
    keep = set()
    for y, x in seeds:
        for dy in range(-6, 7):
            for dx in range(-6, 7):
                ny, nx = y + dy, x + dx
                if 0 <= ny < sh and 0 <= nx < sw and labels[ny, nx]:
                    keep.add(int(labels[ny, nx]))
    if not keep:
        ids, counts = np.unique(labels[labels > 0], return_counts=True)
        keep = {int(ids[counts.argmax()])}

    # 另把面积占比 >=1% 的大块一并保留（避免切掉分离的发梢/拖尾）
    ids, counts = np.unique(labels[labels > 0], return_counts=True)
    total = sh * sw
    for i, c in zip(ids, counts):
        if c >= total * 0.01:
            keep.add(int(i))

    mask_small = np.isin(labels, list(keep)).astype(np.uint8) * 255
    mask = np.array(Image.fromarray(mask_small, "L").resize((w, h), Image.NEAREST)) > 16
    out = np.array(im)
    out[..., 3] = np.where(mask, out[..., 3], 0)
    img = Image.fromarray(out, "RGBA")
    img.save(path, "PNG", optimize=True)
    print(f"{path.name}: kept={sorted(keep)} removed_ratio={(1 - mask.mean() / max(1e-6, (a > 8).mean())) * 100:.1f}%")


if __name__ == "__main__":
    for p in sys.argv[1:]:
        clean(Path(p))
