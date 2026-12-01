"""Build the final Ironbooks logo files from the chosen concept (logo-concepts/logo-b-organic.png).

Recolors the concept to the exact brand palette, adds margin, and writes light, dark and
transparent versions plus the icon and the wordmark on their own. Run from the branding folder:
    python tools/make_logo_variants.py
"""
from PIL import Image, ImageFilter, ImageChops
import os

NAVY, STEEL, SLATE, BLUE, WHITE = (8, 17, 34), (178, 196, 209), (99, 120, 138), (10, 132, 255), (245, 247, 250)
SRC = 'logo-concepts/logo-b-organic.png'
OUT = 'logo'
ICON_ROWS, WORD_ROWS = (204, 525), (539, 701)   # measured: the icon and the wordmark in the concept


def masks(im):
    """ink coverage (0-255), pages mask and blue-band mask for the concept image."""
    r, g, b = im.split()
    lum = im.convert('L')
    # the blue band: strongly blue, little red
    blue = Image.eval(ImageChops.subtract(b, r), lambda v: 255 if v > 110 else 0)
    blue = ImageChops.multiply(blue, Image.eval(b, lambda v: 255 if v > 170 else 0)).filter(ImageFilter.GaussianBlur(0.6))
    # pages: the mid-tone periwinkle, as large areas only (an opening removes the thin anti-aliased
    # rings around dark shapes, which have the same colour as a half-covered edge)
    mid = Image.eval(lum, lambda v: 255 if 110 <= v <= 175 else 0)
    pages = mid.filter(ImageFilter.MinFilter(5)).filter(ImageFilter.MaxFilter(7))
    pages = ImageChops.multiply(pages, Image.eval(lum, lambda v: 255 if v < 215 else 0)).filter(ImageFilter.GaussianBlur(0.7))
    # coverage of anything that is not background
    cover = Image.eval(lum, lambda v: max(0, min(255, int((250 - v) * 255 / (250 - 22)))))
    return cover, pages, blue


def compose(size, cover, pages, blue, ink, page_col, bg):
    """Paint the logo: ink by coverage, then pages, then the blue band. bg None = transparent."""
    base = Image.new('RGBA', size, (bg + (255,)) if bg else (0, 0, 0, 0))
    base.paste(Image.new('RGBA', size, ink + (255,)), mask=cover)
    base.paste(Image.new('RGBA', size, page_col + (255,)), mask=pages)
    base.paste(Image.new('RGBA', size, BLUE + (255,)), mask=blue)
    if not bg:
        alpha = ImageChops.lighter(ImageChops.lighter(cover, pages), blue)
        base.putalpha(alpha)
    return base


def pad(layer, canvas, bg):
    out = Image.new('RGBA', (canvas, canvas), (bg + (255,)) if bg else (0, 0, 0, 0))
    out.alpha_composite(layer, ((canvas - layer.width) // 2, (canvas - layer.height) // 2))
    return out


src = Image.open(SRC).convert('RGB')
cover, pages, blue = masks(src)
os.makedirs(OUT, exist_ok=True)

def variants(name, ink, page_col, bg):
    full = compose(src.size, cover, pages, blue, ink, page_col, None)
    bbox = full.getbbox()
    lock = full.crop(bbox)
    # full lockup with generous margin (logo fills about 62% of the width)
    canvas = int(lock.width / 0.62)
    pad(lock, canvas, bg).save(f'{OUT}/ironbooks-logo-{name}.png')
    pad(lock, canvas, None).save(f'{OUT}/ironbooks-logo-{name}-transparent.png')
    # icon alone
    icon = full.crop((0, ICON_ROWS[0], full.width, ICON_ROWS[1] + 1)); icon = icon.crop(icon.getbbox())
    pad(icon, int(max(icon.size) / 0.6), bg).save(f'{OUT}/ironbooks-icon-{name}.png')
    pad(icon, int(max(icon.size) / 0.6), None).save(f'{OUT}/ironbooks-icon-{name}-transparent.png')
    # wordmark alone
    word = full.crop((0, WORD_ROWS[0], full.width, WORD_ROWS[1] + 1)); word = word.crop(word.getbbox())
    w = Image.new('RGBA', (int(word.width / 0.8), int(word.height / 0.45)), (0, 0, 0, 0))
    w.alpha_composite(word, ((w.width - word.width) // 2, (w.height - word.height) // 2))
    w.save(f'{OUT}/ironbooks-wordmark-{name}-transparent.png')
    wb = Image.new('RGBA', w.size, bg + (255,))
    wb.alpha_composite(w)
    wb.save(f'{OUT}/ironbooks-wordmark-{name}.png')

variants('light', NAVY, SLATE, (255, 255, 255))   # for white and light backgrounds
variants('dark', WHITE, STEEL, NAVY)               # for navy and dark backgrounds
print('wrote', sorted(os.listdir(OUT)))
