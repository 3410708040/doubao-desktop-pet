# -*- coding: utf-8 -*-
"""把桌宠立绘裁成头肩图，做一个多尺寸 .ico 当程序图标（快捷方式用）。
用法：python scripts/make-icon.py
输出：assets/doubao-pet.ico
"""
import os
from PIL import Image, ImageDraw

ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
SRC = os.path.join(ROOT, "assets", "doubao-girl", "frames", "doubao", "base_frill_v2.png")
OUT = os.path.join(ROOT, "assets", "doubao-pet.ico")

im = Image.open(SRC).convert("RGBA")
W, H = im.size

# 1) 找到人物实际的非透明范围，避免四周留白把头像挤偏
bbox = im.getbbox()
if bbox:
    im = im.crop(bbox)
W, H = im.size

# 1.5) 清掉半透明噪点（原图抠图边缘的碎线，缩到 32px 会变成一道脏边）
a = im.getchannel("A").point(lambda v: 0 if v < 60 else (255 if v > 235 else v))
im.putalpha(a)

# 2) 取头部：人物上方 0~26% 高度，水平居中，正方形
side = int(H * 0.26)
cx = W // 2
top = int(H * 0.005)
left = max(0, cx - side // 2)
right = min(W, left + side)
box = (left, top, right, min(H, top + side))
head = im.crop(box)

# 3) 正方形化 + 缩小到 512 做母版
s = max(head.size)
canvas = Image.new("RGBA", (s, s), (0, 0, 0, 0))
canvas.paste(head, ((s - head.size[0]) // 2, (s - head.size[1]) // 2), head)
base = canvas.resize((512, 512), Image.LANCZOS)

# 4) 圆角遮罩（半径 22%），边缘打个淡蓝描边更像图标
r = int(512 * 0.22)
mask = Image.new("L", (512, 512), 0)
ImageDraw.Draw(mask).rounded_rectangle([0, 0, 511, 511], radius=r, fill=255)
base.putalpha(Image.composite(base.getchannel("A"), Image.new("L", (512, 512), 0), mask))

ring = Image.new("RGBA", (512, 512), (0, 0, 0, 0))
ImageDraw.Draw(ring).rounded_rectangle(
    [1, 1, 510, 510], radius=r, outline=(150, 175, 255, 200), width=6
)
base = Image.alpha_composite(base, ring)

base.save(OUT, format="ICO", sizes=[(256, 256), (128, 128), (64, 64), (48, 48), (32, 32), (16, 16)])
print("ok", OUT, os.path.getsize(OUT), "bytes")
