# -*- coding: utf-8 -*-
"""把五套立绘从绿幕原图重新归一，改成「宽画布 + 强制水平居中 + 脚底对齐」。

旧口径是画布只有 1067 宽、按高度 2150 缩放，人物一宽（GPT 长纱、Claude 拖纱）
横向就顶到画布边缘被切，缩到不越界又变矮，五个形象大小还不一致。
新口径：画布 1600×2263，人物高 2150、脚底 y=2233、水平以画布中线对称，
裙摆有地方铺开，前端 img 是 height:100%/width:auto，所以画布变宽不会让人变小。

用法:
  python refit_avatar.py doubao gpt claude dsh xinglan
"""
import sys
from pathlib import Path

import numpy as np
from PIL import Image, ImageDraw, ImageFilter
from scipy.ndimage import label

ROOT = Path(__file__).resolve().parent.parent
BASE = ROOT / "assets" / "doubao-girl"
RAW = BASE / "raw_multi"
FRAMES = BASE / "frames"
BACKUP = ROOT / "logs" / "avatar-backup-wide"

CANVAS_W, CANVAS_H = 1760, 2263
# 人物高固定 1000：用户在「桌宠大小」里常用 75% / 100% 两档。
#   75%  → 窗口 396×504，人物高约 490 CSS ≈ 735 物理像素（缩 1.36 倍）
#   100% → 窗口 520×666，人物高约 652 CSS ≈ 978 物理像素（放 1.02 倍）
# 两档都贴着 1:1，肉眼最锐。早先 2150 高在 75% 档要缩 2.9 倍，糊得最狠。
TARGET_H = 1000
BOTTOM_PAD = 14
MAGIC = (255, 0, 255)


def cutout(im: Image.Image, aid: str = "") -> Image.Image:
    im = im.convert("RGBA")
    w, h = im.size

    sw, sh = max(1, w // 4), max(1, h // 4)
    small = im.convert("RGB").resize((sw, sh), Image.NEAREST)
    for seed in [(0, 0), (sw - 1, 0), (0, sh - 1), (sw - 1, sh - 1)]:
        try:
            ImageDraw.floodfill(small, seed, MAGIC, thresh=50)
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
    # 绿幕判定完全靠「绿度 + 与画面边界连通」，不再依赖 floodfill 的阈值：
    # 阈值松一颗像素就会灌进薄纱里挖洞，紧一点就留下一圈灰。绿幕自身（含暗部投影）
    # 绿度恒定，连通法既不会漏阴影，也不会啃穿浅色薄纱。
    green = ((g - r > 22) & (g - b > 22)) | ((g > 140) & (g - r > 70) & (g - b > 70))
    lab_g, _ = label(green, structure=np.ones((3, 3), dtype=int))
    # 被四肢/裙摆围住的背景（腿间、腋下）与画面边界不连通，必须一起判掉，
    # 否则会在腿缝里留一条实心绿。人物身上没有纯绿，绿度判据本身足够安全。
    sizes_g = np.bincount(lab_g.ravel())
    sizes_g[0] = 0
    green_big = np.isin(lab_g, np.where(sizes_g >= 400)[0])
    if aid == "gpt":
        # GPT 的墨绿长裙与绿幕同色系，只能靠「绿得有多纯」区分：背景 g-r 常在 60 以上，
        # 裙纱最亮处也只有 30 上下。
        ggreen = ((g - r > 50) & (g - b > 35) & (g > 105)) | (
            (g > 140) & (g - r > 70) & (g - b > 70)
        )
        lgg, _ = label(ggreen, structure=np.ones((3, 3), dtype=int))
        sg = np.bincount(lgg.ravel())
        sg[0] = 0
        final_green = np.isin(lgg, np.where(sg >= 400)[0])
    else:
        final_green = green_big

    alpha = np.where(final_green, 0, 255).astype(np.uint8)
    alpha_img = Image.fromarray(alpha, "L").filter(ImageFilter.MinFilter(3))
    alpha_img = alpha_img.filter(ImageFilter.GaussianBlur(0.6))

    out = np.array(im).astype(np.float32)
    rr, gg, bb = out[..., 0], out[..., 1], out[..., 2]
    neutral = (rr + bb) * 0.5
    spill = gg - neutral
    soft = (np.array(alpha_img).astype(np.float32) > 0) & (
        np.array(alpha_img).astype(np.float32) < 250
    )
    # 半透明像素里凡是偏绿的，都是"绿幕透过薄纱"。压绿会压成死灰，
    # 抬蓝又会发紫；薄纱本来就该是白的，直接换成亮白，叠到桌面上才通透。
    haze = soft & (spill > 5)
    out[..., 0] = np.where(haze, 249, rr)
    out[..., 1] = np.where(haze, 249, gg)
    out[..., 2] = np.where(haze, 252, bb)
    # 边缘残留的绿色溢出只做轻微压制，不再动红蓝。
    gg2 = np.where((spill > 0) & ~haze, gg - spill * 0.6, out[..., 1])
    out[..., 1] = gg2
    out[..., 3] = np.array(alpha_img).astype(np.float32)
    return Image.fromarray(np.clip(out, 0, 255).astype(np.uint8), "RGBA")


def purify(im: Image.Image) -> Image.Image:
    """只删孤立的微小碎屑（绿幕噪点、发丝级灰点），绝不碰大面积半透明薄纱。"""
    from scipy.ndimage import label

    arr = np.array(im)
    a = arr[..., 3]
    lab, n = label(a > 8, structure=np.ones((3, 3), dtype=int))
    if n == 0:
        return im
    sizes = np.bincount(lab.ravel())
    sizes[0] = 0
    tiny = np.isin(lab, np.where(sizes < 60)[0])
    arr[..., 3] = np.where(tiny, 0, a)
    return Image.fromarray(arr, "RGBA")


def deshadow(im: Image.Image) -> Image.Image:
    """清掉脚边的地面投影。

    只清同时满足四条的连通域：低饱和偏暗、扁平（高 < 10% 画面）、贴画面底部、
    且不与人物主体连通。长裙深纱是竖长条或与主体相连，因此不会被误伤。
    """
    from scipy.ndimage import binary_dilation, label

    arr = np.array(im)
    rgb = arr[..., :3].astype(np.float32)
    a = arr[..., 3]
    h, w = a.shape
    sat = rgb.max(axis=2) - rgb.min(axis=2)
    lum = rgb[..., 0] * 0.299 + rgb[..., 1] * 0.587 + rgb[..., 2] * 0.114

    lab0, n0 = label(a > 60, structure=np.ones((3, 3), dtype=int))
    if n0 == 0:
        return im
    sizes0 = np.bincount(lab0.ravel())
    sizes0[0] = 0
    body = binary_dilation(lab0 == int(np.argmax(sizes0)), np.ones((3, 3), dtype=bool))

    cand = (a > 40) & (sat < 44) & (lum < 155)
    lab, n = label(cand, structure=np.ones((3, 3), dtype=int))
    sizes = np.bincount(lab.ravel())
    kill = np.zeros_like(a, dtype=bool)
    for i in range(1, n + 1):
        if sizes[i] < 800:
            continue
        m = lab == i
        if (m & body).any():
            continue
        ys = np.where(m.any(axis=1))[0]
        y0, y1 = int(ys.min()), int(ys.max())
        if (y1 - y0) > 0.10 * h or y0 < 0.84 * h:
            continue
        kill |= m
    if kill.any():
        arr[..., 3] = np.where(kill, 0, a)
    return Image.fromarray(arr, "RGBA")


def place(im: Image.Image) -> Image.Image:
    """人物高归一 2150，画布紧贴人物，只留 3% 侧边和脚底 30px。

    旧版画布固定 1760 宽：人物只占画布一半宽，前端按 height:100% 定尺度后，
    人物在窗口里只剩约一半宽度，两侧一大片透明留白——上机看着就是「人被压窄、
    也不清晰」。改成按人物自身包围盒定画布，窗口多宽人物就顶多宽。
    """
    bbox = im.getbbox()
    if bbox is None:
        raise ValueError("抠图后为空")
    im = im.crop(bbox)
    scale = TARGET_H / im.height
    w = max(1, int(round(im.width * scale)))
    h = TARGET_H
    im2 = im.resize((w, h), Image.LANCZOS)
    side = max(12, int(round(w * 0.05)))
    canvas = Image.new("RGBA", (w + side * 2, h + BOTTOM_PAD), (0, 0, 0, 0))
    canvas.paste(im2, (side, 0), im2)
    return canvas


def main() -> None:
    args = [a for a in sys.argv[1:] if not a.startswith("--")]
    if "--all" in sys.argv or not args:
        args = [p.stem for p in sorted(RAW.glob("*.png")) if p.stem in
                {"doubao", "gpt", "claude", "dsh", "xinglan", "hunyuan"}]
    BACKUP.mkdir(parents=True, exist_ok=True)
    lines = []
    for aid in args:
        src = RAW / f"{aid}.png"
        if not src.exists():
            lines.append(f"{aid}: 缺原图 {src}")
            continue
        dst = FRAMES / aid / "base.png"
        if dst.exists():
            bak = BACKUP / f"{aid}-base.png"
            bak.write_bytes(dst.read_bytes())
        canvas = place(purify(cutout(Image.open(src), aid)))
        dst.parent.mkdir(parents=True, exist_ok=True)
        canvas.save(dst, "PNG", optimize=True)
        bb = canvas.getbbox()
        lines.append(f"{aid}: bbox x{bb[0]}-{bb[2]} y{bb[1]}-{bb[3]} w{bb[2]-bb[0]} h{bb[3]-bb[1]}")
    out = ROOT / "logs" / "refit.log"
    out.write_text("\n".join(lines), encoding="utf-8")
    print("done")


if __name__ == "__main__":
    main()






