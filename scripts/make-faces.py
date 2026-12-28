# -*- coding: utf-8 -*-
"""从五张全身立绘里裁出"脸"，给完整面板聊天消息当头像用。

用法（venv python）：
    E:\\project\\doubao-desktop-pet\\Open-LLM-VTuber\\.venv\\Scripts\\python.exe scripts\\make-faces.py

产物：assets/doubao-girl/frames/<id>/face.png（256x256，正方形，前端用 border-radius 裁圆）
规则：先用 alpha 通道求人物包围盒，再取包围盒顶部一小段（头肩以上）居中裁正方形。
人物若不满幅，也不会裁歪。
"""
import os

from PIL import Image

ROOT = r"E:\project\doubao-desktop-pet\assets\doubao-girl\frames"
SIDE = 256
# 头占身高的比例：约 7.5 头身，取 0.155 让"+肩膀一点"进画
HEAD_RATIO = 0.155
# 头顶留一点空，避免裁到头发尖
PAD_TOP = 0.012


def face_box(img):
    w, h = img.size
    alpha = img.getchannel("A") if img.mode in ("RGBA", "LA") else None
    if alpha is not None:
        bbox = alpha.getbbox()
    else:
        bbox = (0, 0, w, h)
    if not bbox:
        bbox = (0, 0, w, h)
    x0, y0, x1, y1 = bbox
    bw, bh = x1 - x0, y1 - y0
    side = int(bh * HEAD_RATIO)
    if side < 40:
        side = max(40, int(min(bw, bh) * 0.4))
    # 竖直：从包围盒顶部往下一点点
    top = max(y0 - int(bh * PAD_TOP), 0)
    if top + side > h:
        top = max(0, h - side)
    # 水平：以包围盒中心为准
    cx = (x0 + x1) // 2
    left = cx - side // 2
    left = max(0, min(left, w - side))
    return (left, top, left + side, top + side)


def main():
    for name in sorted(os.listdir(ROOT)):
        src = os.path.join(ROOT, name, "base.png")
        if not os.path.exists(src):
            continue
        img = Image.open(src).convert("RGBA")
        cut = img.crop(face_box(img))
        cut = cut.resize((SIDE, SIDE), Image.LANCZOS)
        dst = os.path.join(ROOT, name, "face.png")
        cut.save(dst, "PNG", optimize=True)
        print(f"{name}: {img.size} -> face {cut.size}  {os.path.getsize(dst) // 1024} KB")


if __name__ == "__main__":
    main()
