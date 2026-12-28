Add-Type -AssemblyName System.Drawing

$root = "E:\project\doubao-desktop-pet"
$srcPath = Join-Path $root "assets\doubao-girl\frames\doubao\base.png"
$src = [System.Drawing.Bitmap]::FromFile($srcPath)

$W = 940
$H = 640
$bmp = New-Object System.Drawing.Bitmap $W, $H
$g = [System.Drawing.Graphics]::FromImage($bmp)
$g.InterpolationMode = [System.Drawing.Drawing2D.InterpolationMode]::HighQualityBicubic
$g.Clear([System.Drawing.Color]::FromArgb(255, 18, 20, 26))

# 左：桌宠实际显示大小（窗口 572x752，缩放 0.5，立绘按高度铺满）
$petH = 700
$petW = [int]($src.Width * $petH / $src.Height)
$g.DrawImage($src, (New-Object System.Drawing.Rectangle 30, 26, $petW, $petH))

# 右：脸部裁切放大（原图坐标）
$fx = 176; $fy = 6; $fw = 116; $fh = 92
$zoom = 5
$g.DrawImage($src, (New-Object System.Drawing.Rectangle ($petW + 90), 26, ($fw * $zoom), ($fh * $zoom)),
    (New-Object System.Drawing.Rectangle $fx, $fy, $fw, $fh), [System.Drawing.GraphicsUnit]::Pixel)

# 面部那块在原图里的真实像素尺寸 → 换算成桌宠尺寸
$faceDispW = [int]($fw * $petH / $src.Height)
$pen = New-Object System.Drawing.Pen ([System.Drawing.Color]::FromArgb(255, 255, 120, 140)), 2
$g.DrawRectangle($pen, (New-Object System.Drawing.Rectangle (30 + [int]($fx * $petH / $src.Height)), (26 + [int]($fy * $petH / $src.Height)), $faceDispW, [int]($fh * $petH / $src.Height)))

$font = New-Object System.Drawing.Font "Microsoft YaHei", 15
$small = New-Object System.Drawing.Font "Microsoft YaHei", 12
$brush = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 230, 238, 250))
$warn = New-Object System.Drawing.SolidBrush ([System.Drawing.Color]::FromArgb(255, 255, 140, 158))

$g.DrawString("桌宠里真实的样子（高 700px，和屏幕上一样）", $font, $brush, 30, 1)
$g.DrawString("红框 = 脸，实际只有 $faceDispW px 宽", $small, $warn, 30, ($H - 64))
$g.DrawString("放大 5 倍看：眼睛约 " + [int](10 * $petH / $src.Height) + " px，眨一下在这点像素上几乎看不见", $small, $brush, ($petW + 90), ($fh * $zoom + 40))

$out = Join-Path $root "logs\face-zoom.png"
$bmp.Save($out, [System.Drawing.Imaging.ImageFormat]::Png)
$g.Dispose(); $bmp.Dispose(); $src.Dispose()
"saved $out"
