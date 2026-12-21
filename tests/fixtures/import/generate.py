"""
票 02 图片入口夹具生成器（真实编码样本 + 独立 Pillow 解码 golden）。

用法（仓库根目录）：
  <python-with-Pillow-and-numpy> tests/fixtures/import/generate.py

说明：
- 所有“有效”样本都是真实编码字节（Pillow 编码 JPEG/PNG/WebP；带 EXIF Orientation 的 JP/PNG/WebP
  用真实 EXIF（APP1 / eXIf / EXIF chunk）写入）。
- 每个有效样本旁生成 `golden/<name>.rgba`：用 Pillow 独立解码 + ImageOps.exif_transpose 归一方向后的
  完整 8-bit RGBA（oracle 的像素输入，不复用生产 sharp 解码）。
- `manifest.json` 记录每个夹具的预期维度/方向/格式/错误码/描述（由本脚本独立生成）。
- 拒绝样本：真实动态 WebP（Pillow 动画编码）、真实 APNG（Pillow APNG）、真实 AVIF（Pillow AVIF）、
  真实 GIF/BMP/TIFF/ICO/PDF；截断/坏 CRC/坏结构由真实字节截断/改字节/构造合法容器头得到。
- HEIC：本机无 HEVC 编码器（sharp 报 Unsupported compression），用真实 ISO-BMFF `ftyp` box
  （majorBrand=heic, compatible=mif1）构造容器头样本（只检验容器识别层面的拒绝，不声称是可解码 HEIC 图片）。

依赖：Pillow 12.3.0、numpy 2.3.5（用于独立生成和核对真实编码样本）。
"""
import hashlib
import io
import json
import os
import re
import struct
import sys
import zlib

import numpy as np
from PIL import Image, ImageDraw, ImageOps, features

HERE = os.path.dirname(os.path.abspath(__file__))
ROOT = os.path.abspath(os.path.join(HERE, '..', '..', '..'))
VALID = os.path.join(HERE, 'valid')
REJECT = os.path.join(HERE, 'reject')
GOLDEN = os.path.join(HERE, 'golden')

for d in (VALID, REJECT, GOLDEN):
    os.makedirs(d, exist_ok=True)
    for f in os.listdir(d):
        fp = os.path.join(d, f)
        if os.path.isfile(fp):
            os.remove(fp)

manifest = {'generator': 'tests/fixtures/import/generate.py', 'pillow': Image.__version__, 'numpy': np.__version__, 'valid': [], 'reject': []}
_entries = []


def sha256(data: bytes) -> str:
    return hashlib.sha256(data).hexdigest()


def write_bytes(path: str, data: bytes) -> None:
    with open(path, 'wb') as f:
        f.write(data)


def load_palette():
    """读取 shared/palette-data.ts（纯数据）里的 221 条色卡：code -> hex。"""
    text = open(os.path.join(ROOT, 'shared', 'palette-data.ts'), encoding='utf-8').read()
    entries = re.findall(r"\{ index: (\d+), code: '([^']+)', hex: '#([0-9A-Fa-f]{6})', series: '([^']+)', isSolid: (true|false), isTransparent: (true|false) \}", text)
    palette = []
    for idx, code, hexv, series, solid, transparent in entries:
        palette.append({'index': int(idx), 'code': code, 'hex': '#' + hexv.upper(), 'series': series, 'isSolid': solid == 'true', 'isTransparent': transparent == 'true'})
    solids = [p for p in palette if p['isSolid'] and not p['isTransparent'] and p['code'] != 'H1']
    assert len(palette) == 221 and len(solids) == 220, (len(palette), len(solids))
    return palette, solids


PALETTE, SOLIDS = load_palette()
HEX = {p['code']: p['hex'] for p in PALETTE}


def rgb_of(code):
    h = HEX[code]
    return (int(h[1:3], 16), int(h[3:5], 16), int(h[5:7], 16))


def add_valid(name, description, data, format, width, height, orientation=1, has_alpha=False, golden=None):
    """登记有效样本；golden 为 Pillow 独立解码并归一方向后的 RGBA bytes。"""
    path = os.path.join(VALID, name)
    write_bytes(path, data)
    gpath = None
    if golden is not None:
        # 用完整文件名 + .rgba 避免同名不同扩展名样本（如 icc_srgb.png/.jpg/.webp）互相覆盖
        gname = name + '.rgba'
        gpath = 'golden/' + gname
        write_bytes(os.path.join(GOLDEN, gname), golden)
    swapped = orientation in (5, 6, 7, 8)
    nw, nh = (height, width) if swapped else (width, height)
    manifest['valid'].append({
        'name': name,
        'path': 'valid/' + name,
        'description': description,
        'format': format,
        'width': nw,
        'height': nh,
        'storedWidth': width,
        'storedHeight': height,
        'orientation': orientation,
        'hasAlpha': has_alpha,
        'byteSize': len(data),
        'sha256': sha256(data),
        'golden': gpath,
    })


def add_reject(name, description, data, code, format_hint=None):
    path = os.path.join(REJECT, name)
    write_bytes(path, data)
    manifest['reject'].append({
        'name': name,
        'path': 'reject/' + name,
        'description': description,
        'expectedCode': code,
        'byteSize': len(data),
        'sha256': sha256(data),
        'formatHint': format_hint,
    })


# ---------------------------------------------------------------------------
# PNG 工具
# ---------------------------------------------------------------------------
def png_chunk(ctype: bytes, data: bytes) -> bytes:
    return struct.pack('>I', len(data)) + ctype + data + struct.pack('>I', zlib.crc32(ctype + data) & 0xFFFFFFFF)


def build_png(width, height, bit_depth, color_type, idat_raw, extra_chunks_before_idat=(), interlace=0, idat_split=None, raw_idat_bytes=None):
    sig = b'\x89PNG\r\n\x1a\n'
    ihdr = struct.pack('>IIBBBBB', width, height, bit_depth, color_type, 0, 0, interlace)
    out = sig + png_chunk(b'IHDR', ihdr)
    for ct, cd in extra_chunks_before_idat:
        out += png_chunk(ct, cd)
    if raw_idat_bytes is not None:
        out += raw_idat_bytes
    else:
        if idat_split:
            for part in idat_split:
                out += png_chunk(b'IDAT', part)
        else:
            out += png_chunk(b'IDAT', idat_raw)
    out += png_chunk(b'IEND', b'')
    return out


def encode_rgba_png(arr: np.ndarray) -> bytes:
    """用 Pillow 编码 RGBA PNG（真实编码器）。"""
    buf = io.BytesIO()
    Image.fromarray(arr, 'RGBA').save(buf, 'PNG')
    return buf.getvalue()


def pillow_rgba(data: bytes, transpose: bool = True) -> bytes:
    im = Image.open(io.BytesIO(data))
    if transpose:
        im = ImageOps.exif_transpose(im)
    return im.convert('RGBA').tobytes()


def make_landscape_base(w=240, h=120, seed=3):
    """非对称图案：渐变 + 四角不同色块 + 斜线（方向/镜像可辨）。"""
    yy, xx = np.mgrid[0:h, 0:w]
    arr = np.zeros((h, w, 3), dtype=np.uint8)
    arr[:, :, 0] = (xx * 255 // max(1, w - 1)).astype(np.uint8)
    arr[:, :, 1] = (yy * 255 // max(1, h - 1)).astype(np.uint8)
    arr[:, :, 2] = (((xx * 3 + yy * 5) // 2) % 256).astype(np.uint8)
    arr[0:14, 0:24] = (250, 20, 20)       # 左上红块
    arr[0:10, w - 26:w] = (20, 230, 30)   # 右上绿块
    arr[h - 14:h, 0:14] = (30, 50, 245)   # 左下蓝块
    arr[h - 10:h, w - 20:w] = (250, 230, 20)  # 右下黄块
    arr[h // 2:h // 2 + 3, 40:w - 40] = (10, 10, 10)  # 中间横线
    arr[20:60, w // 2:w // 2 + 2] = (240, 240, 240)  # 竖线
    return Image.fromarray(arr, 'RGB')


def exif_bytes(orientation: int) -> bytes:
    e = Image.Exif()
    e[274] = orientation
    return e.tobytes()


# ---------------------------------------------------------------------------
# 1. 不透明 PNG 基线（含渐变/色块/白边/细线/多色）
# ---------------------------------------------------------------------------
def make_opaque_baseline(w=260, h=130):
    yy, xx = np.mgrid[0:h, 0:w]
    arr = np.zeros((h, w, 4), dtype=np.uint8)
    arr[:, :, 0] = (30 + (xx * 200 // max(1, w - 1))).astype(np.uint8)
    arr[:, :, 1] = (40 + (yy * 180 // max(1, h - 1))).astype(np.uint8)
    arr[:, :, 2] = (90 + ((xx + yy) * 7) % 140).astype(np.uint8)
    arr[:, :, 3] = 255
    arr[0:10, :, :3] = 250  # 白边（应照常成豆，不裁剪）
    arr[0:10, 0:16, :3] = (120, 60, 30)
    arr[h - 12:h, w - 30:w, :3] = (15, 20, 25)
    arr[h // 2:h // 2 + 2, 30:w - 30, :3] = (245, 245, 245)  # 2px 细线
    arr[20:70, w // 2:w // 2 + 1, :3] = (0, 0, 0)  # 1px 竖线
    # 一段硬边界纯色块（非色卡中间色）
    arr[20:50, 20:70, :3] = (128, 96, 64)
    return arr


opaque_arr = make_opaque_baseline()
opaque_png = encode_rgba_png(opaque_arr)
opaque_golden = pillow_rgba(opaque_png)
add_valid('opaque_baseline.png', '不透明 260×130 PNG：渐变+白边+色块+1/2px 细线（01 基线回归型）', opaque_png, 'png', 260, 130, golden=opaque_golden)

# 宽/窄条
strip_arr = np.zeros((10, 1000, 4), dtype=np.uint8)
strip_arr[:, :, 0] = (np.arange(1000) * 255 // 999).astype(np.uint8)[None, :]
strip_arr[:, :, 1] = 120
strip_arr[:, :, 2] = (np.arange(1000) * 3 % 256).astype(np.uint8)[None, :]
strip_arr[:, :, 3] = 255
strip_png = encode_rgba_png(strip_arr)
add_valid('wide_strip_1000x10.png', '1000×10 不透明宽条：长边 52 → 52×1 格', strip_png, 'png', 1000, 10, golden=pillow_rgba(strip_png))

# ---------------------------------------------------------------------------
# 2. 真实 JPEG（有损 4:2:0 / 4:4:4）、渐进式、EXIF 方向 1..8、带合法辅助结构
# ---------------------------------------------------------------------------
def encode_jpeg(img: Image.Image, quality=90, subsampling=None, exif=None, progressive=False) -> bytes:
    buf = io.BytesIO()
    kw = dict(format='JPEG', quality=quality, progressive=progressive)
    if subsampling is not None:
        kw['subsampling'] = subsampling
    if exif is not None:
        kw['exif'] = exif
    img.save(buf, **kw)
    return buf.getvalue()


land = make_landscape_base(240, 120)
land_lossy = encode_jpeg(land, quality=90)  # 默认 4:2:0
add_valid('photo_landscape.jpg', '真实 JPEG 240×120（4:2:0 有损，非对称图案）', land_lossy, 'jpeg', 240, 120, golden=pillow_rgba(land_lossy))

square = make_landscape_base(180, 180, seed=5)
sq_jpg = encode_jpeg(square, quality=88)
add_valid('photo_square.jpg', '真实 JPEG 180×180（4:2:0 有损）', sq_jpg, 'jpeg', 180, 180, golden=pillow_rgba(sq_jpg))

tall_img = make_landscape_base(120, 240, seed=9)
tall_jpg = encode_jpeg(tall_img, quality=88)
add_valid('photo_tall.jpg', '真实 JPEG 120×240 竖图（4:2:0）', tall_jpg, 'jpeg', 120, 240, golden=pillow_rgba(tall_jpg))

for o in range(1, 9):
    data = encode_jpeg(land, quality=92, subsampling=0, exif=exif_bytes(o))
    add_valid(f'exif_o{o}.jpg', f'真实 JPEG 240×120 + 真实 EXIF APP1 Orientation={o}（4:4:4）', data, 'jpeg', 240, 120, orientation=o, golden=pillow_rgba(data))

prog = encode_jpeg(land, quality=85, exif=exif_bytes(6), progressive=True)
add_valid('progressive_o6.jpg', '真实渐进式 JPEG 240×120 + EXIF Orientation=6（应归一为 120×240）', prog, 'jpeg', 240, 120, orientation=6, golden=pillow_rgba(prog))

# 非标准 orientation（9）→ 按 1
inv_exif = encode_jpeg(land, quality=88, exif=exif_bytes(9))
add_valid('exif_invalid_o9.jpg', '真实 JPEG + EXIF Orientation=9（无效值，按 1 处理）', inv_exif, 'jpeg', 240, 120, orientation=1, golden=pillow_rgba(inv_exif))

# 合法带尾随数据（EOI 之后）
trailing_jpg = land_lossy + b'PIND0U-TRAILING-DATA-AFTER-EOI-0123456789abcdef' * 2
add_valid('jpeg_trailing.jpg', '真实 JPEG + EOI 之后尾随 78 字节合法元数据（应正常接收，像素同 photo_landscape）', trailing_jpg, 'jpeg', 240, 120, golden=pillow_rgba(trailing_jpg))

# 合法 COM 段中含 FF D9 / FF D8 字节（不能误判为 EOI/SOI）
com_payload = b'comment ' + b'\xff\xd9\xff\xd8' + b' more-comment'
com_seg = b'\xff\xfe' + struct.pack('>H', len(com_payload) + 2) + com_payload
comment_jpg = land_lossy[:2] + com_seg + land_lossy[2:]
add_valid('jpeg_comment_eoi.jpg', '真实 JPEG，COM 注释段内含 FF D9/FF D8 字节（EOI 不能按字节搜索误判）', comment_jpg, 'jpeg', 240, 120, golden=pillow_rgba(comment_jpg))

# 4:4:4 有损（用于截断+EOI 判别）
land444 = encode_jpeg(land, quality=92, subsampling=0)

# ---------------------------------------------------------------------------
# 3. 真实透明 PNG 夹具（D-009 判别矩阵 / 形状 / 细线 / 全透明 / 不对称透明边）
# ---------------------------------------------------------------------------
MATRIX_W, MATRIX_H = 208, 104  # → 52×26 格，每格 4×4 像素（精确对齐）
matrix = np.zeros((MATRIX_H, MATRIX_W, 4), dtype=np.uint8)
rng = np.random.RandomState(20261221)
solids_codes = [p['code'] for p in SOLIDS]


def row_slice(r):
    return slice(r * 4, r * 4 + 4)


def fill_cell(r, c, rgba):
    matrix[r * 4:(r + 1) * 4, c * 4:(c + 1) * 4] = rgba


# r0 全透明
matrix[row_slice(0)] = (0, 0, 0, 0)
# r1 alpha=0 但 RGB 非零（不得贡献颜色/覆盖）
matrix[row_slice(1)] = (250, 10, 10, 0)
# r2 不透明、每格一个 MARD 实色（色卡原值）
for c in range(52):
    code = solids_codes[(c * 7) % len(solids_codes)]
    rgb = rgb_of(code)
    fill_cell(2, c, (rgb[0], rgb[1], rgb[2], 255))
# r3 均匀半透明 128，色=非色卡绿 (68,221,85)
matrix[row_slice(3)] = (68, 221, 85, 128)
# r4 均匀半透明 32，蓝 (30, 90, 220)
matrix[row_slice(4)] = (30, 90, 220, 32)
# r5 极小 alpha=1，红 (255,0,0)
matrix[row_slice(5)] = (255, 0, 0, 1)
# r6 每格左半不透明黑 + 右半 A=0（D-009：H7 黑；overwhite_area 会变灰）
for c in range(52):
    fill_cell(6, c, (0, 0, 0, 0))
    matrix[row_slice(6), c * 4:c * 4 + 2] = (0, 0, 0, 255)
# r7 半格不透明黑 + 半格 A=0 但 RGB=白
for c in range(52):
    matrix[row_slice(7), c * 4:c * 4 + 2] = (0, 0, 0, 255)
    matrix[row_slice(7), c * 4 + 2:c * 4 + 4] = (255, 255, 255, 0)
# r8 半格不透明黑 + 半格不透明白（不透明面积平均 → 中灰）
for c in range(52):
    matrix[row_slice(8), c * 4:c * 4 + 2] = (0, 0, 0, 255)
    matrix[row_slice(8), c * 4 + 2:c * 4 + 4] = (255, 255, 255, 255)
# r9 半格 alpha=128 黑 + 半格不透明白（D-009 加权：0.5*0.5 黑over + 1.0*1 白）
for c in range(52):
    matrix[row_slice(9), c * 4:c * 4 + 2] = (0, 0, 0, 128)
    matrix[row_slice(9), c * 4 + 2:c * 4 + 4] = (255, 255, 255, 255)
# r10 半格不透明红 + 半格 alpha=128 白
for c in range(52):
    matrix[row_slice(10), c * 4:c * 4 + 2] = (255, 0, 0, 255)
    matrix[row_slice(10), c * 4 + 2:c * 4 + 4] = (255, 255, 255, 128)
# r11 每格仅 1 个不透明像素（蓝）在左上角，其余透明
for c in range(52):
    fill_cell(11, c, (0, 0, 0, 0))
    matrix[11 * 4, c * 4] = (20, 40, 220, 255)
# r12 每格仅 1 个 alpha=1 像素（深色），其余透明
for c in range(52):
    fill_cell(12, c, (0, 0, 0, 0))
    matrix[12 * 4 + 3, c * 4 + 3] = (10, 10, 10, 1)
# r13 每格 2px 不透明 + 2px 全透明（棋盘式，左列两px + 右下 px），半覆盖
for c in range(52):
    fill_cell(13, c, (255, 0, 0, 0))
    matrix[row_slice(13), c * 4:c * 4 + 2] = (200, 30, 40, 255)
# r14 alpha 斜坡：(col*5)%256，固定蓝 (20,120,200)
for c in range(52):
    a = (c * 5) % 256
    fill_cell(14, c, (20, 120, 200, a))
# r15 每格 checkerboard：2 个不透明红 + 2 个透明（透明像素 RGB=绿）
for c in range(52):
    fill_cell(15, c, (0, 255, 0, 0))
    matrix[15 * 4, c * 4] = (255, 0, 0, 255)
    matrix[15 * 4 + 1, c * 4 + 1] = (255, 0, 0, 255)
    matrix[15 * 4 + 2, c * 4 + 2] = (255, 0, 0, 255)
    matrix[15 * 4 + 3, c * 4 + 3] = (255, 0, 0, 255)
# r16 半格 A=0（RGB 黄）+ 半格 alpha=128 蓝
for c in range(52):
    matrix[row_slice(16), c * 4:c * 4 + 2] = (255, 255, 0, 0)
    matrix[row_slice(16), c * 4 + 2:c * 4 + 4] = (30, 80, 220, 128)
# r17 每像素随机 RGBA（固定种子）
matrix[row_slice(17)] = rng.randint(0, 256, (4, MATRIX_W, 4), dtype=np.uint8)
# r18 白底 + 每格第 2 行 1px 黑横线（area: 4/16 黑 → 灰）
matrix[row_slice(18)] = (255, 255, 255, 255)
for c in range(52):
    matrix[18 * 4 + 1, c * 4:(c + 1) * 4] = (0, 0, 0, 255)
# r19 白底 + 每格左缘 1px 黑竖线（4/16 黑 → 灰）
matrix[row_slice(19)] = (255, 255, 255, 255)
for c in range(52):
    matrix[row_slice(19), c * 4] = (0, 0, 0, 255)
# r20 均匀半透明 (200,100,50,200)
matrix[row_slice(20)] = (200, 100, 50, 200)
# r21 不透明近白/近黑交替
for c in range(52):
    fill_cell(21, c, (250, 250, 250, 255) if c % 2 == 0 else (6, 6, 6, 255))
# r22 全透明 + 每格第 2 行 1px 半透明紫横线（所有格都有覆盖 → 每格有豆）
matrix[row_slice(22)] = (0, 0, 0, 0)
for c in range(52):
    matrix[22 * 4 + 1, c * 4:(c + 1) * 4] = (160, 40, 200, 140)
# r23 每格 alpha 序列（255,254,200,128,64,16,8,4,2,1,0...），颜色 (40,160,120)
seq = [255, 254, 200, 128, 64, 16, 8, 4, 2, 1, 0]
for c in range(52):
    fill_cell(23, c, (40, 160, 120, seq[c % len(seq)]))
# r24 每格仅 1 个 alpha=1 的纯黑像素，其余透明
for c in range(52):
    fill_cell(24, c, (0, 0, 0, 0))
    matrix[24 * 4 + 2, c * 4 + 2] = (0, 0, 0, 1)
# r25 不透明整行渐变（x 方向 + 轻微 y）
for c in range(52):
    for x in range(c * 4, c * 4 + 4):
        for y in range(25 * 4, 25 * 4 + 4):
            matrix[y, x] = ((x * 5) % 256, (200 - x * 2) % 256, (y * 4 + x) % 256, 255)

matrix_png = encode_rgba_png(matrix)
add_valid('alpha_matrix.png', '208×104 RGBA 透明/半透明矩阵（26 行 × 52 列，4×4 精确对齐格；覆盖 D-009 判别行）', matrix_png, 'png', MATRIX_W, MATRIX_H, has_alpha=True, golden=matrix.tobytes())


# alpha_shapes.png：200×100（52×26 非整数格 3.846px）4× 超采样
def make_alpha_shapes(w=200, h=100, ss=4):
    W, H = w * ss, h * ss
    canvas = np.zeros((H, W, 4), dtype=np.float64)  # premultiplied linear? 用 straight RGBA 合成（float）
    # 顺序合成：straight-alpha over 运算，在 sRGB 值空间做几何抗锯齿权重（仅用于构造 alpha/边缘）
    def over(dst, color, mask):
        # dst: HxWx4 float (straight), color: (r,g,b), mask: HxW [0,1] coverage
        a_s = mask
        a_d = dst[:, :, 3]
        out_a = a_s + a_d * (1 - a_s)
        for k in range(3):
            out_c = np.where(out_a > 0, (color[k] * a_s + dst[:, :, k] * a_d * (1 - a_s)) / np.maximum(out_a, 1e-9), 0)
            dst[:, :, k] = out_c
        dst[:, :, 3] = out_a
        return dst

    yy, xx = np.mgrid[0:H, 0:W].astype(np.float64)
    # 透明底 (0,0,0,0)
    # 1) AA 圆：中心 (60,50) 半径 30，不透明绿 (68,221,85)
    dist = np.sqrt((xx + 0.5 - 60 * ss) ** 2 + (yy + 0.5 - 50 * ss) ** 2)
    cover = np.clip(30 * ss - dist + 0.5, 0, 1)
    over(canvas, (68, 221, 85), cover)
    # 2) 半透明蓝矩形 x[110,170) y[10,45) alpha=128
    m = ((xx >= 110 * ss) & (xx < 170 * ss) & (yy >= 10 * ss) & (yy < 45 * ss)).astype(np.float64) * (128 / 255)
    over(canvas, (30, 80, 220), m)
    # 3) 不透明深蓝 AA 矩形 x[20,90) y[65,92)
    m = ((xx >= 20 * ss) & (xx < 90 * ss) & (yy >= 65 * ss) & (yy < 92 * ss)).astype(np.float64)
    over(canvas, (20, 40, 120), m)
    # 4) 半透明洋红 AA 细线：从 (10,10) 到 (190,90)，宽 1.6px，alpha≈96
    x0, y0, x1, y1 = 10 * ss, 10 * ss, 190 * ss, 90 * ss
    dx, dy = x1 - x0, y1 - y0
    L = np.hypot(dx, dy)
    t = np.clip(((xx - x0) * dx + (yy - y0) * dy) / (L * L), 0, 1)
    px, py = x0 + t * dx, y0 + t * dy
    d = np.hypot(xx - px, yy - py)
    m = np.clip(1.6 * ss / 2 - d + 0.5, 0, 1) * (96 / 255)
    over(canvas, (230, 30, 200), m)
    # 5) 不透明白块 x[150,190) y[60,88)（未清理背景，照常成豆）
    m = ((xx >= 150 * ss) & (xx < 190 * ss) & (yy >= 60 * ss) & (yy < 88 * ss)).astype(np.float64)
    over(canvas, (250, 250, 250), m)
    # 6) 左上角小不透明红块 + 右下 alpha=1 暗点
    m = ((xx >= 2 * ss) & (xx < 14 * ss) & (yy >= 2 * ss) & (yy < 12 * ss)).astype(np.float64)
    over(canvas, (240, 20, 20), m)
    m = ((xx >= 196 * ss) & (xx < 197 * ss) & (yy >= 96 * ss) & (yy < 97 * ss)).astype(np.float64) * (1 / 255)
    over(canvas, (10, 10, 10), m)
    # 缩小：对预乘颜色做平均再还原 straight
    a = canvas[:, :, 3]
    prem = np.stack([canvas[:, :, k] * a for k in range(3)] + [a], axis=-1)
    shrink = prem.reshape(h, ss, w, ss, 4).mean(axis=(1, 3))
    out = np.zeros((h, w, 4), dtype=np.float64)
    a2 = shrink[:, :, 3]
    for k in range(3):
        out[:, :, k] = np.where(a2 > 1e-12, shrink[:, :, k] / np.maximum(a2, 1e-12), 0)
    out[:, :, 3] = a2
    # 颜色通道已是 0..255 浮点；alpha 为 0..1 覆盖率 → 量化到 8-bit
    out[:, :, :3] = np.clip(np.rint(out[:, :, :3]), 0, 255)
    out[:, :, 3] = np.clip(np.rint(out[:, :, 3] * 255.0), 0, 255)
    return out.astype(np.uint8)


shapes = make_alpha_shapes()
shapes_png = encode_rgba_png(shapes)
add_valid('alpha_shapes.png', '200×100 透明底 + AA 圆/半透明矩形/不透明 AA 矩形/半透明 AA 细线/白块（非整数格 3.846px）', shapes_png, 'png', 200, 100, has_alpha=True, golden=pillow_rgba(shapes_png))

# 全透明图（RGB 非零但不贡献）
all_t = np.zeros((104, 208, 4), dtype=np.uint8)
all_t[:, :, 0] = 255
all_t[:, :, 1] = 128
all_t[:, :, 2] = 7
all_t[:, :, 3] = 0
all_t_png = encode_rgba_png(all_t)
add_valid('all_transparent.png', '208×104 全透明 PNG（A=0 但 RGB 非零）→ 52×26 全无豆/图例空/颗数 0', all_t_png, 'png', 208, 104, has_alpha=True, golden=all_t.tobytes())

# 不对称透明边 + 白底 + 杂色块：透明边参与比例、白底/杂色块照常成豆
asym = np.zeros((100, 200, 4), dtype=np.uint8)
asym[25:75, 80:140] = (250, 244, 200, 255)  # A1 浅色块（只在 x[80,140) y[25,75)）
asym[40:60, 95:125] = (40, 60, 160, 255)    # 内部深蓝块
asym[10:20, 10:40] = (250, 250, 250, 255)   # 左上白块（不透明，不应被当背景清理）
asym[70:90, 150:190] = (120, 30, 200, 255)  # 右下紫块（杂色）
asym_png = encode_rgba_png(asym)
add_valid('asymmetric_transparent_border.png', '200×100 不对称透明边 + 不透明浅色块/白块/紫块（不得裁透明边/去背景）', asym_png, 'png', 200, 100, has_alpha=True, golden=asym.tobytes())

# 细线（不透明白底）：1px 半透明/不透明线、跨格/落格内 1px 线
thin = np.full((104, 208, 4), 255, dtype=np.uint8)
thin[:, :, 0] = 248; thin[:, :, 1] = 248; thin[:, :, 2] = 250
thin[52:54, :, :3] = (0, 0, 0)                  # 2px 黑横线（y=52,53 → 格行 13 的 2/4 行）
thin[:, 103, :3] = (220, 20, 20)                # 1px 红竖线（x=103 → 列 25 的第 4 列像素）
thin[30:34, 50, :] = (20, 60, 220, 128)         # 半透明蓝 1px 段（x=50，格列 12）
thin[:, 207, :3] = (20, 180, 40)                # 最后列最右 1px 绿线
thin[80, 180:183, :3] = (0, 0, 0)               # 小段 1px 黑横线（不跨整格）
thin_png = encode_rgba_png(thin)
add_valid('thin_line_opaque.png', '208×104 不透明白底 + 1/2px 细线（黑横线、红/绿竖线、半透明蓝段 → 整体 hasAlpha=true）', thin_png, 'png', 208, 104, has_alpha=True, golden=thin.tobytes())

# 细线（透明底）：透明背景上 1px 不透明/半透明线（中心采样会漏；面积覆盖 > 0 必须有豆）
thin_a = np.zeros((104, 208, 4), dtype=np.uint8)
thin_a[53, :, :] = (240, 30, 30, 255)           # 1px 红横线 y=53（格行 13 内非中心行）
thin_a[:, 102, :] = (20, 60, 220, 255)          # 1px 蓝竖线 x=102（格列 25 内非中心列）
for i in range(104):                             # 1px 半透明紫斜线（Bresenham）
    x = i * 2
    if x < 208:
        thin_a[i, x] = (160, 40, 200, 96)
# 单点 alpha=1 + 孤立 1px 点
thin_a[7, 7] = (0, 0, 0, 1)
thin_a[90, 200] = (255, 255, 255, 255)
thin_a_png = encode_rgba_png(thin_a)
add_valid('thin_line_transparent.png', '208×104 透明底 + 1px 红横线/蓝竖线/半透明紫斜线（细线覆盖格必须有豆）', thin_a_png, 'png', 208, 104, has_alpha=True, golden=thin_a.tobytes())

# ---------------------------------------------------------------------------
# 4. PNG 合法变体：隔行、调色板+tRNS、灰度/灰+alpha/16bit、PNG eXIf 方向、ICC、1×1
# ---------------------------------------------------------------------------
inter_arr = np.zeros((40, 80, 4), dtype=np.uint8)
yy, xx = np.mgrid[0:40, 0:80]
inter_arr[:, :, 0] = (xx * 3) % 256; inter_arr[:, :, 1] = (yy * 6) % 256; inter_arr[:, :, 2] = (xx + yy) % 256; inter_arr[:, :, 3] = 255
inter_arr[0:6, 0:10] = (250, 10, 10, 255)
inter_arr[30:38, 70:80] = (20, 40, 220, 255)
inter_img = Image.fromarray(inter_arr, 'RGBA').convert('RGB')
buf = io.BytesIO(); inter_img.save(buf, 'PNG', interlace=True) if False else inter_img.save(buf, 'PNG')
inter_pngo = inter_img  # 注：Pillow 不写 Adam7；隔行样本用自写 zlib 无法轻易编码 → 单独见下
# 用 Pillow 写 Adam7 不可用；改为用 png 数据块手动构造隔行：不值得；先确认 Pillow 是否有 interlace 参数
try:
    buf2 = io.BytesIO(); inter_img.save(buf2, 'PNG', interlace=True)
    interlace_png = buf2.getvalue()
    # 检查 IHDR 第 13 字节（interlace）
    ihdr_interlace = interlace_png[8 + 8 + 12]
except Exception:
    interlace_png = None
    ihdr_interlace = None
if interlace_png is not None and ihdr_interlace == 1:
    add_valid('interlaced.png', 'Adam7 隔行 PNG 80×40（合法，应正常解码）', interlace_png, 'png', 80, 40, golden=pillow_rgba(interlace_png))
else:
    # Pillow 写不出 Adam7：用 zlib+struct 构造真实 Adam7 隔行 PNG（灰度/RGB 8-bit 简单生成器）
    # 这里用第三方小实现生成：逐 pass 行过滤(0) + zlib。
    def adam7_pass_dims(w, h, p):
        xs = [0, 4, 0, 2, 0, 1, 0][p]; ys = [0, 0, 4, 0, 2, 0, 1][p]
        dx = [8, 8, 4, 4, 2, 2, 1][p]; dy = [8, 8, 8, 4, 4, 2, 2][p]
        pw = (w - xs + dx - 1) // dx if w > xs else 0
        ph = (h - ys + dy - 1) // dy if h > ys else 0
        return xs, ys, dx, dy, pw, ph
    def make_adam7_png(rgb_arr):
        h, w, _ = rgb_arr.shape
        raw = bytearray()
        for p in range(7):
            xs, ys, dx, dy, pw, ph = adam7_pass_dims(w, h, p)
            if pw == 0 or ph == 0:
                continue
            for j in range(ph):
                raw.append(0)
                for i in range(pw):
                    y = ys + j * dy; x = xs + i * dx
                    raw.extend(rgb_arr[y, x])
        return build_png(w, h, 8, 2, zlib.compress(bytes(raw)), interlace=1)
    inter_rgb = inter_arr[:, :, :3].copy()
    il = make_adam7_png(inter_rgb)
    add_valid('interlaced.png', 'Adam7 隔行 PNG 80×40（合法，应正常解码）', il, 'png', 80, 40, golden=pillow_rgba(il))

# 调色板 + tRNS：56×28
pal_arr = np.zeros((28, 56, 3), dtype=np.uint8)
pal_arr[:, :] = (200, 30, 40)
pal_arr[0:14, 0:14] = (20, 140, 60)
pal_arr[14:28, 20:42] = (30, 40, 200)
pal_arr[10:20, 30:50] = (240, 220, 40)
pimg = Image.fromarray(pal_arr, 'RGB').quantize(colors=4, method=Image.Quantize.MEDIANCUT)
tbuf = io.BytesIO()
pimg.save(tbuf, 'PNG', transparency=bytes([255, 255, 128, 0]))
pal_png = tbuf.getvalue()
add_valid('palette_trns.png', '调色板 PNG + tRNS（4 色：255/255/128/0 alpha）56×28', pal_png, 'png', 56, 28, has_alpha=True, golden=pillow_rgba(pal_png))

# 灰度 / 灰度+alpha / 16-bit 灰度
g_arr = np.zeros((32, 64), dtype=np.uint8)
g_arr[:, :] = np.linspace(0, 255, 64, dtype=np.uint8)[None, :]
g_arr[5:15, 10:30] = 200
gb = io.BytesIO(); Image.fromarray(g_arr, 'L').save(gb, 'PNG'); g_png = gb.getvalue()
add_valid('gray.png', '8-bit 灰度 PNG 64×32', g_png, 'png', 64, 32, golden=pillow_rgba(g_png))

la_arr = np.zeros((32, 64, 2), dtype=np.uint8)
la_arr[:, :, 0] = np.linspace(0, 255, 64, dtype=np.uint8)[None, :]
la_arr[:, :, 1] = 255
la_arr[0:8, 0:16, 1] = 0
la_arr[8:16, 0:16, 1] = 128
la_arr[16:24, 8:24, 1] = 1
lb = io.BytesIO(); Image.fromarray(la_arr, 'LA').save(lb, 'PNG'); la_png = lb.getvalue()
add_valid('gray_alpha.png', '8-bit 灰度+alpha PNG 64×32（含 A=0/128/1）', la_png, 'png', 64, 32, has_alpha=True, golden=pillow_rgba(la_png))

g16 = (np.arange(16 * 16, dtype=np.uint32).reshape(16, 16) * 251) & 0xFFFF
g16b = io.BytesIO(); Image.fromarray(g16.astype(np.uint16), 'I;16').save(g16b, 'PNG'); g16_png = g16b.getvalue()
# 16-bit 灰度：Pillow 的 convert('RGBA') 对 I;16 的量化与 libvips 不同（Pillow 结果不可作 golden），
# 因此只要求“合法不误杀 + 尺寸/不透明正确”；像素按 libvips uchar 取高字节（v >> 8）在单测中独立核对。
add_valid('gray16.png', '16-bit 灰度 PNG 16×16（合法不误杀；8-bit 转换取高字节，无 Pillow golden）', g16_png, 'png', 16, 16, golden=None)

# PNG eXIf Orientation=6
png_exif = encode_jpeg(land, quality=92, subsampling=0)
buf = io.BytesIO(); land.save(buf, 'PNG', exif=exif_bytes(6)); png_exif = buf.getvalue()
add_valid('png_exif_o6.png', '真实 PNG 240×120 + eXIf Orientation=6（→ 120×240）', png_exif, 'png', 240, 120, orientation=6, golden=pillow_rgba(png_exif))

# ICC：PNG / JPEG / WebP 嵌入合法 sRGB ICC profile（按 sRGB 原值，不因 ICC 改写）
from PIL import ImageCms
icc = ImageCms.ImageCmsProfile(ImageCms.createProfile('sRGB')).tobytes()
icc_base = Image.new('RGB', (64, 32), rgb_of('B20'))
b = io.BytesIO(); icc_base.save(b, 'PNG', icc_profile=icc); icc_png = b.getvalue()
add_valid('icc_srgb.png', '带合法 sRGB ICC profile 的 PNG 64×32', icc_png, 'png', 64, 32, golden=pillow_rgba(icc_png))
b = io.BytesIO(); icc_base.save(b, 'JPEG', quality=95, subsampling=0, icc_profile=icc); icc_jpg = b.getvalue()
add_valid('icc_srgb.jpg', '带合法 sRGB ICC profile 的 JPEG 64×32', icc_jpg, 'jpeg', 64, 32, golden=pillow_rgba(icc_jpg))
b = io.BytesIO(); icc_base.save(b, 'WEBP', lossless=True, icc_profile=icc); icc_webp = b.getvalue()
add_valid('icc_srgb.webp', '带合法 sRGB ICC profile 的无损 WebP 64×32', icc_webp, 'webp', 64, 32, golden=pillow_rgba(icc_webp))

# 1×1（半透明）
one = np.array([[[12, 34, 56, 128]]], dtype=np.uint8)
one_png = encode_rgba_png(one)
add_valid('one_by_one.png', '1×1 半透明 PNG → 初始建议 52×52 格（每格都覆盖）', one_png, 'png', 1, 1, has_alpha=True, golden=pillow_rgba(one_png))

# 合法 PNG 尾随数据
png_trailing = opaque_png + b'PNGTRAIL' * 3
add_valid('png_trailing.png', '合法 PNG + IEND 之后 24 字节尾随数据（应正常接收，像素同 opaque_baseline）', png_trailing, 'png', 260, 130, golden=pillow_rgba(png_trailing))

# ---------------------------------------------------------------------------
# 5. 真实 WebP（有损/无损/透明 lossless/透明 lossy/EXIF 方向/尾随数据）
# ---------------------------------------------------------------------------
def encode_webp(img: Image.Image, **kw) -> bytes:
    b = io.BytesIO()
    img.save(b, 'WEBP', **kw)
    return b.getvalue()


webp_lossy = encode_webp(land, quality=85)
add_valid('webp_lossy.webp', '真实有损 WebP 240×120（q85）', webp_lossy, 'webp', 240, 120, golden=pillow_rgba(webp_lossy))

wloss_base = make_landscape_base(80, 60, seed=21)
webp_lossless = encode_webp(wloss_base, lossless=True)
add_valid('webp_lossless.webp', '真实无损 WebP 80×60', webp_lossless, 'webp', 80, 60, golden=pillow_rgba(webp_lossless))

w_alpha = np.zeros((32, 64, 4), dtype=np.uint8)
w_alpha[:, :, :3] = rng.randint(0, 256, (32, 64, 3), dtype=np.uint8)
w_alpha[:, :, 3] = rng.randint(0, 256, (32, 64), dtype=np.uint8)
w_alpha[0:8, 0:16] = (10, 20, 30, 0)
w_alpha[8:16, 0:16] = (10, 20, 30, 1)
w_alpha[16:24, 0:16] = (200, 40, 60, 128)
wa_img = Image.fromarray(w_alpha, 'RGBA')
webp_alpha_lossless = encode_webp(wa_img, lossless=True, exact=True)
add_valid('webp_alpha_lossless.webp', '真实无损透明 WebP 64×32（RGBA 随机 alpha，exact）', webp_alpha_lossless, 'webp', 64, 32, has_alpha=True, golden=pillow_rgba(webp_alpha_lossless))

webp_alpha_lossy = encode_webp(wa_img, quality=80)
add_valid('webp_alpha_lossy.webp', '真实有损透明 WebP 64×32（q80）', webp_alpha_lossy, 'webp', 64, 32, has_alpha=True, golden=pillow_rgba(webp_alpha_lossy))

webp_exif6 = encode_webp(make_landscape_base(80, 40, seed=31), lossless=True, exif=exif_bytes(6))
add_valid('webp_exif_o6.webp', '真实无损 WebP 80×40 + EXIF Orientation=6（→ 40×80）', webp_exif6, 'webp', 80, 40, orientation=6, golden=pillow_rgba(webp_exif6))
webp_exif8 = encode_webp(make_landscape_base(80, 40, seed=32), lossless=True, exif=exif_bytes(8))
add_valid('webp_exif_o8.webp', '真实无损 WebP 80×40 + EXIF Orientation=8（→ 40×80，镜像旋转）', webp_exif8, 'webp', 80, 40, orientation=8, golden=pillow_rgba(webp_exif8))
webp_exif3 = encode_webp(make_landscape_base(80, 40, seed=33), lossless=True, exif=exif_bytes(3))
add_valid('webp_exif_o3.webp', '真实无损 WebP 80×40 + EXIF Orientation=3（180° 旋转）', webp_exif3, 'webp', 80, 40, orientation=3, golden=pillow_rgba(webp_exif3))

webp_trailing = webp_lossless + b'WEBPTRAIL' * 2
add_valid('webp_trailing.webp', '合法 WebP + RIFF 声明范围之后 18 字节尾随数据（应正常接收，像素同 webp_lossless）', webp_trailing, 'webp', 80, 60, golden=pillow_rgba(webp_trailing))

# ---------------------------------------------------------------------------
# 6. 拒绝样本：真实格式（GIF/BMP/TIFF/ICO/PDF/SVG/HTML/文本/AVIF/APNG/动态 WebP）
# ---------------------------------------------------------------------------
def encode_bytes(img, fmt, **kw):
    b = io.BytesIO(); img.save(b, fmt, **kw); return b.getvalue()


gif_base = Image.new('RGB', (80, 40), (30, 180, 90))
gif_base.save(REJECT + '/_tmp.gif')
gif_static = encode_bytes(gif_base, 'GIF')
add_reject('gif_static.gif', '真实静态 GIF 80×40', gif_static, 'FORMAT_NOT_SUPPORTED', 'GIF')
f1 = Image.new('RGB', (80, 40), (250, 30, 30)); f2 = Image.new('RGB', (80, 40), (30, 30, 250)); f3 = Image.new('RGB', (80, 40), (30, 250, 30))
gif_anim = encode_bytes(f1, 'GIF', save_all=True, append_images=[f2, f3], duration=100, loop=0)
add_reject('gif_anim.gif', '真实 3 帧动态 GIF（不取第一帧）', gif_anim, 'ANIMATED_IMAGE_UNSUPPORTED', 'GIF')
add_reject('bmp.bmp', '真实 BMP 80×40', encode_bytes(gif_base, 'BMP'), 'FORMAT_NOT_SUPPORTED', 'BMP')
add_reject('tiff.tiff', '真实 TIFF 80×40', encode_bytes(gif_base, 'TIFF'), 'FORMAT_NOT_SUPPORTED', 'TIFF')
add_reject('ico.ico', '真实 ICO 32×32', encode_bytes(Image.new('RGBA', (32, 32), (100, 150, 200, 255)), 'ICO'), 'FORMAT_NOT_SUPPORTED', 'ICO')
add_reject('pdf.pdf', '真实 PDF 文档', encode_bytes(gif_base, 'PDF'), 'FORMAT_NOT_SUPPORTED', 'PDF')
svg = b'''<?xml version="1.0" encoding="UTF-8"?>\n<svg xmlns="http://www.w3.org/2000/svg" width="64" height="32" viewBox="0 0 64 32"><rect width="64" height="32" fill="#e03040"/><circle cx="32" cy="16" r="10" fill="#20a060"/></svg>\n'''
add_reject('svg.svg', 'SVG 矢量文本（含 XML 声明）', svg, 'FORMAT_NOT_SUPPORTED', 'SVG')
svg_plain = b'<svg xmlns="http://www.w3.org/2000/svg" width="8" height="8"><rect width="8" height="8" fill="red"/></svg>'
add_reject('svg_plain.svg', 'SVG 矢量文本（无 XML 声明）', svg_plain, 'FORMAT_NOT_SUPPORTED', 'SVG')
html = b'<!doctype html>\n<html><head><meta charset="utf-8"><title>not an image</title></head><body><h1>hello</h1></body></html>\n'
add_reject('html.html', 'HTML 文档改名伪装', html, 'FORMAT_NOT_SUPPORTED', 'HTML')
add_reject('text.txt', '纯文本', b'this is not an image, just some plain text 12345\n' * 4, 'NOT_A_SUPPORTED_IMAGE', 'text')
add_reject('json.json', 'JSON 文本', b'{"hello":"world","items":[1,2,3]}', 'NOT_A_SUPPORTED_IMAGE', 'json')

# AVIF（Pillow 真实编码）
avif_bytes = encode_bytes(make_landscape_base(240, 120), 'AVIF', quality=60)
add_reject('avif_pillow.avif', '真实 AVIF（Pillow/libavif 编码）', avif_bytes, 'FORMAT_NOT_SUPPORTED', 'AVIF')

# HEIC：真实 ftyp box（majorBrand heic + mif1），无 HEVC payload
def box(t, payload):
    return struct.pack('>I', len(payload) + 8) + t + payload
ftyp = box(b'ftyp', b'heic' + struct.pack('>I', 0) + b'mif1' + b'heic')
heic_header = ftyp + box(b'meta', b'\x00' * 16) + box(b'mdat', b'\x00' * 32)
add_reject('heic_ftyp.heic', 'HEIC 容器头（真实 ISO-BMFF ftyp: heic/mif1；无 HEVC 编码器，仅容器识别层面）', heic_header, 'FORMAT_NOT_SUPPORTED', 'HEIC')

# 动态 WebP（Pillow 动画编码：VP8X + ANIM + ANMF）
aw = encode_bytes(f1, 'WEBP', save_all=True, append_images=[f2, f3], duration=100, loop=0)
assert b'ANIM' in aw and b'VP8X' in aw, 'Pillow 应生成 VP8X+ANIM 动态 WebP'
add_reject('animated_webp.webp', '真实 3 帧动态 WebP（VP8X animation + ANIM + ANMF；不取第一帧）', aw, 'ANIMATED_IMAGE_UNSUPPORTED', 'WebP')
# 4 帧版
aw4 = encode_bytes(f1, 'WEBP', save_all=True, append_images=[f1, f2, f3], duration=80, loop=0)
add_reject('animated_webp_4f.webp', '真实 4 帧动态 WebP（不取第一帧）', aw4, 'ANIMATED_IMAGE_UNSUPPORTED', 'WebP')

# 动态 WebP 标志位：只把静态 VP8X 的 animation flag 置 1（没有 ANIM 块也要按动画拒绝）
def set_vp8x_anim_flag(data: bytes) -> bytes:
    b = bytearray(data)
    assert b[12:16] == b'VP8X'
    b[20] |= 0x02
    return bytes(b)

# 找一个带 VP8X 的静态 WebP：带 EXIF 的无损 WebP 就是 VP8X
assert webp_exif3[12:16] == b'VP8X'
add_reject('webp_anim_flag_only.webp', '静态 WebP 的 VP8X animation 标志被置 1（无 ANIM 块；仍按动态拒绝）', set_vp8x_anim_flag(webp_exif3), 'ANIMATED_IMAGE_UNSUPPORTED', 'WebP')

# APNG（真实 Pillow APNG：acTL + fcTL + fdAT）
apng = encode_bytes(f1, 'PNG', save_all=True, append_images=[f2, f3], duration=100, loop=0)
assert b'acTL' in apng
add_reject('apng.png', '真实 APNG（acTL/fcTL/fdAT；不取第一帧）', apng, 'ANIMATED_IMAGE_UNSUPPORTED', 'APNG')

# ---------------------------------------------------------------------------
# 7. 拒绝样本：PNG 截断 / 坏 CRC / 坏结构 / 超限 / 解压炸弹头
# ---------------------------------------------------------------------------
def chunks_of(png: bytes):
    out = []
    pos = 8
    while pos < len(png):
        ln = struct.unpack('>I', png[pos:pos + 4])[0]
        ct = png[pos + 4:pos + 8]
        out.append((ct, pos, pos + 12 + ln, ln))
        pos += 12 + ln
    return out


oc = chunks_of(opaque_png)
idat_chunks = [c for c in oc if c[0] == b'IDAT']
iend_chunk = oc[-1]
ihdr_chunk = oc[0]


def flip_byte(data: bytes, idx: int) -> bytes:
    b = bytearray(data); b[idx] ^= 0x01; return bytes(b)


# 坏 CRC：改 IDAT 数据体一个字节（不改 CRC）→ CRC 不匹配
bad_crc_idat = flip_byte(opaque_png, idat_chunks[0][1] + 8 + 5)
add_reject('png_bad_crc_idat.png', 'PNG IDAT 数据体 1 字节被改、CRC 不匹配', bad_crc_idat, 'PNG_BAD_CRC', 'PNG')
# 坏 CRC：改 IHDR 数据体（宽）一个字节
bad_crc_ihdr = flip_byte(opaque_png, ihdr_chunk[1] + 8 + 3)
add_reject('png_bad_crc_ihdr.png', 'PNG IHDR 数据体被改、CRC 不匹配', bad_crc_ihdr, 'PNG_BAD_CRC', 'PNG')
# 截断：IHDR 中（前 24 字节）
add_reject('png_trunc_ihdr.png', 'PNG 在 IHDR 中途截断（前 24 字节）', opaque_png[:24], 'PNG_TRUNCATED', 'PNG')
# 截断：IDAT 中途
cut_pos = idat_chunks[0][1] + 8 + max(1, idat_chunks[0][3] // 2)
add_reject('png_trunc_idat.png', 'PNG 在 IDAT 数据中途截断', opaque_png[:cut_pos], 'PNG_TRUNCATED', 'PNG')
# 截断：IEND 中途
add_reject('png_trunc_iend.png', 'PNG 在 IEND 中途截断（缺末尾字节）', opaque_png[:-2], 'PNG_TRUNCATED', 'PNG')
# 缺 IEND
add_reject('png_no_iend.png', 'PNG 缺 IEND 结束块（IEND 前截断）', opaque_png[:iend_chunk[1]], 'PNG_TRUNCATED', 'PNG')
# 尾随数据（合法）之外：PNG 签名损坏
add_reject('png_bad_signature.png', 'PNG 签名 1 字节损坏', flip_byte(opaque_png, 1), 'NOT_A_SUPPORTED_IMAGE', 'PNG-bad-sig')
# 0 尺寸 IHDR（自制合法 CRC）
zero_ihdr_png = build_png(0, 10, 8, 6, zlib.compress(b'\x00' * 10))
add_reject('png_zero_width.png', 'PNG IHDR 声明 width=0', zero_ihdr_png, 'PNG_BAD_IHDR', 'PNG')
# 未知关键块（首字母大写）
unk_png = build_png(8, 8, 8, 2, zlib.compress(b'\x00' * (8 * 8 * 3 + 8)), extra_chunks_before_idat=[(b'ABCD', b'1234')])
add_reject('png_unknown_critical.png', 'PNG 含未知关键块 ABCD', unk_png, 'PNG_UNKNOWN_CRITICAL_CHUNK', 'PNG')
# 缺少 IDAT
no_idat = build_png(8, 8, 8, 2, b'', raw_idat_bytes=b'')
add_reject('png_no_idat.png', 'PNG 缺少 IDAT', no_idat, 'PNG_NO_IDAT', 'PNG')
# 损坏 zlib 数据（CRC 合法）：IDAT 解压失败
def make_bad_zlib_png():
    ihdr = struct.pack('>IIBBBBB', 16, 16, 8, 6, 0, 0, 0)
    bad = b'\x78\x9c\xff\xff\xff\xff\x00\x00'
    return b'\x89PNG\r\n\x1a\n' + png_chunk(b'IHDR', ihdr) + png_chunk(b'IDAT', bad) + png_chunk(b'IEND', b'')
add_reject('png_bad_zlib.png', 'PNG IDAT zlib 数据损坏（CRC 合法，解压/解码失败）', make_bad_zlib_png(), 'IMAGE_DECODE_FAILED', 'PNG')
# IDAT 数据不足（合法 zlib 但行数不足）
short_raw = zlib.compress(b'\x00' + b'\x00' * (16 * 4))
bad_short = build_png(16, 16, 8, 6, short_raw)
add_reject('png_short_pixels.png', 'PNG IDAT 解压后像素数据不足（16×16 只给 1 行）→ 解码器报错', bad_short, 'IMAGE_DECODE_FAILED', 'PNG')

# 解压炸弹头：IHDR 声明 5000×6000（30 MP > 25 MP 上限，单边未超）→ 解码前拒绝
bomb_ihdr = struct.pack('>IIBBBBB', 5000, 6000, 8, 6, 0, 0, 0)
bomb_png = b'\x89PNG\r\n\x1a\n' + png_chunk(b'IHDR', bomb_ihdr) + png_chunk(b'IDAT', zlib.compress(b'\x00' * 64)) + png_chunk(b'IEND', b'')
add_reject('bomb_5000x6000.png', '解压炸弹头：IHDR 声明 5000×6000（30MP，实际仅几十字节 IDAT）', bomb_png, 'SOURCE_PIXELS_TOO_LARGE', 'PNG-bomb')

# 真实超像素：6000×5000 纯色 PNG（30 MP > 25 MP）——小压缩大尺寸
over_px = Image.new('RGB', (6000, 5000), (30, 120, 200))
ob = io.BytesIO(); over_px.save(ob, 'PNG', optimize=True); over_px_png = ob.getvalue()
add_reject('over_pixels_6000x5000.png', f'真实 6000×5000 纯色 PNG（30 MP > 25 MP 上限；{len(over_px_png)} 字节）', over_px_png, 'SOURCE_PIXELS_TOO_LARGE', 'PNG')

# 真实超单边：17000×2 纯色 PNG（单边 > 16384）
over_side = Image.new('RGB', (17000, 2), (30, 120, 200))
sb = io.BytesIO(); over_side.save(sb, 'PNG', optimize=True); over_side_png = sb.getvalue()
add_reject('over_side_17000x2.png', f'真实 17000×2 纯色 PNG（单边 17000 > 16384 上限；{len(over_side_png)} 字节）', over_side_png, 'SOURCE_SIDE_TOO_LARGE', 'PNG')

# 空文件
add_reject('empty.bin', '0 字节空文件', b'', 'EMPTY_FILE', 'empty')

# ---------------------------------------------------------------------------
# 8. 拒绝样本：JPEG 截断 / 截断+补 EOI / 坏结构 / 超限（小像素大尺寸头）
# ---------------------------------------------------------------------------
# 无 EOI：末尾截 2 / 20 / 一半
add_reject('jpg_no_eoi_last2.jpg', 'JPEG 去掉末尾 FFD9（缺 EOI）', land_lossy[:-2], 'JPEG_TRUNCATED', 'JPEG')
add_reject('jpg_no_eoi_last20.jpg', 'JPEG 截掉最后 20 字节（缺 EOI）', land_lossy[:-20], 'JPEG_TRUNCATED', 'JPEG')
add_reject('jpg_trunc_half.jpg', 'JPEG 截断到一半', land_lossy[:len(land_lossy) // 2], 'JPEG_TRUNCATED', 'JPEG')
# 截断+补 EOI：基线 4:2:0（sharp failOn error/truncated/warning 都会误收 → 由熵流校验拒绝）
add_reject('jpg_trunc_plus_eoi_420_last20.jpg', '4:2:0 JPEG 截掉最后 20 字节后补 FFD9 EOI（libjpeg 会灰填缺失 MCU；须由熵流完整性校验拒绝）', land_lossy[:-20] + b'\xff\xd9', 'JPEG_TRUNCATED', 'JPEG')
add_reject('jpg_trunc_plus_eoi_420_last5.jpg', '4:2:0 JPEG 截掉最后 5 字节后补 FFD9', land_lossy[:-5] + b'\xff\xd9', 'JPEG_TRUNCATED', 'JPEG')
# 截断+补 EOI：4:4:4
add_reject('jpg_trunc_plus_eoi_444_last20.jpg', '4:4:4 JPEG 截掉最后 20 字节后补 FFD9', land444[:-20] + b'\xff\xd9', 'JPEG_TRUNCATED', 'JPEG')
# 截断+补 EOI：渐进式（由 sharp failOn:warning 拒绝 → IMAGE_TRUNCATED）
add_reject('jpg_prog_trunc_plus_eoi.jpg', '渐进式 JPEG 截掉最后 20 字节后补 FFD9（须由严格解码警告拒绝）', prog[:-20] + b'\xff\xd9', 'IMAGE_TRUNCATED', 'JPEG')
# 截断到 SOS 段内
sos_pos = land_lossy.find(b'\xff\xda')
add_reject('jpg_trunc_in_sos.jpg', 'JPEG 在 SOS 段头内截断', land_lossy[:sos_pos + 5], 'JPEG_TRUNCATED', 'JPEG')
# 损坏熵数据（改一个字节，不截断）—— 可能仍可解；这里改 SOS 后熵数据中间为 FF C0（非法 marker）
def corrupt_entropy(data: bytes) -> bytes:
    b = bytearray(data)
    i = data.find(b'\xff\xda')
    mid = i + 300
    b[mid:mid + 2] = b'\xff\xc0'
    return bytes(b)
add_reject('jpg_bad_entropy_marker.jpg', 'JPEG 熵数据中插入非法 marker（FF C0）→ 结构解析判为截断/损坏', corrupt_entropy(land_lossy), 'JPEG_TRUNCATED', 'JPEG')

# 超像素：JPEG SOF 声明超大尺寸：改 SOF 宽高并保持后续结构？SOF 尺寸被改后解码会失败；但容器检查在解码前先报超限。
def patch_jpeg_sof(data: bytes, width: int, height: int) -> bytes:
    b = bytearray(data)
    i = 2
    while i < len(b) - 1:
        if b[i] != 0xff:
            break
        m = b[i + 1]
        if m in (0xd8, 0x01) or 0xd0 <= m <= 0xd7:
            i += 2; continue
        if m == 0xda:
            break
        seglen = (b[i + 2] << 8) | b[i + 3]
        if m in (0xc0, 0xc1, 0xc2):
            struct.pack_into('>HH', b, i + 5, height, width)  # SOF: len(2) prec(1) H(2) W(2)
            return bytes(b)
        i += 2 + seglen
    raise RuntimeError('SOF not found')
add_reject('jpg_sof_too_large.jpg', 'JPEG SOF 声明 5000×6000（30MP 解压炸弹；容器检查在解码前拒绝）', patch_jpeg_sof(land_lossy, 5000, 6000), 'SOURCE_PIXELS_TOO_LARGE', 'JPEG')
add_reject('jpg_sof_side_too_large.jpg', 'JPEG SOF 声明 17000×120（单边 > 16384）', patch_jpeg_sof(land_lossy, 17000, 120), 'SOURCE_SIDE_TOO_LARGE', 'JPEG')

# ---------------------------------------------------------------------------
# 9. 拒绝样本：WebP 截断 / 损坏 / 超限 / 声明长度不一致
# ---------------------------------------------------------------------------
wl = webp_alpha_lossless
add_reject('webp_trunc_last10.webp', 'WebP 截掉最后 10 字节（RIFF 声明长度 > 实际长度）', wl[:-10], 'WEBP_TRUNCATED', 'WebP')
add_reject('webp_trunc_half.webp', 'WebP 截断到一半（RIFF 声明长度 > 实际长度）', wl[:len(wl) // 2], 'WEBP_TRUNCATED', 'WebP')

# RIFF 声明长度自洽但 VP8L 数据体被清零 → 解码器失败
def zero_webp_payload(data: bytes) -> bytes:
    b = bytearray(data)
    i = data.find(b'VP8L')
    # chunk: 'VP8L' + size(4) + payload
    start = i + 8
    for k in range(start + 8, min(len(b), start + 24)):
        b[k] = 0
    return bytes(b)
add_reject('webp_corrupt_vp8l.webp', 'WebP RIFF/块长度自洽但 VP8L 像素数据被破坏 → 解码失败', zero_webp_payload(webp_lossless), 'IMAGE_DECODE_FAILED', 'WebP')

# 静态 WebP 带 VP8X 但尺寸被改大 → 与解码器输出不一致
def patch_webp_canvas(data: bytes, w: int, h: int) -> bytes:
    b = bytearray(data)
    i = data.find(b'VP8X')
    assert i > 0
    d = i + 8
    b[d + 4:d + 7] = struct.pack('<I', w - 1)[:3]
    b[d + 7:d + 10] = struct.pack('<I', h - 1)[:3]
    # 同时改 VP8L 的尺寸位，使解码器输出被改后的尺寸（保持 VP8L 签名）
    j = data.find(b'VP8L')
    if j > 0:
        bits = struct.unpack('<I', data[j + 8 + 1:j + 8 + 5])[0]
        bits = (bits & 0x3FFF0000) | (w - 1) | ((h - 1) << 14)
        struct.pack_into('<I', b, j + 8 + 1, bits)
    return bytes(b)
add_reject('webp_anim_flag_only.webp.dup', '', b'', 'X') if False else None
# 超限静态 WebP：用 VP8X 画布放宽到 30000×2（不满足实际编码；容器先按画布尺寸报超限）
def make_oversize_webp():
    d = bytearray(webp_exif3)
    i = d.find(b'VP8X')
    dd = i + 8
    d[dd + 4:dd + 7] = struct.pack('<I', 29999)[:3]
    d[dd + 7:dd + 10] = struct.pack('<I', 1)[:3]
    return bytes(d)
add_reject('webp_canvas_too_large.webp', 'WebP VP8X 画布声明 30000×2（单边超限；容器检查在解码前拒绝）', make_oversize_webp(), 'SOURCE_SIDE_TOO_LARGE', 'WebP')

# 动态 WebP 的 ANMF 单帧（VP8X + ANIM + 1×ANMF）也要拒绝（即使只有 1 帧）
one_frame_anim = encode_bytes(f1, 'WEBP', save_all=True, append_images=[], duration=100, loop=0)
if b'ANIM' in one_frame_anim:
    add_reject('animated_webp_1frame.webp', '单帧动画 WebP（VP8X animation + ANIM + ANMF，静态外衣的动态容器）', one_frame_anim, 'ANIMATED_IMAGE_UNSUPPORTED', 'WebP')
else:
    print('note: Pillow 未生成单帧 ANIM webp; skip animated_webp_1frame')

# 清理临时文件
try:
    os.remove(REJECT + '/_tmp.gif')
except OSError:
    pass

manifest['counts'] = {'valid': len(manifest['valid']), 'reject': len(manifest['reject'])}
manifest['generatedAt'] = '2026-12-21'
write_bytes(os.path.join(HERE, 'manifest.json'), json.dumps(manifest, ensure_ascii=False, indent=2).encode('utf-8'))

print('valid:', len(manifest['valid']), 'reject:', len(manifest['reject']))
tot = 0
for d in (VALID, REJECT, GOLDEN):
    s = sum(os.path.getsize(os.path.join(d, f)) for f in os.listdir(d))
    tot += s
    print(d, len(os.listdir(d)), 'files', round(s / 1024), 'KiB')
print('total', round(tot / 1024), 'KiB')
