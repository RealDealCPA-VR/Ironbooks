"""Place the approved logo on the generated visuals and draw the palette sheet.

The generated images in raw/ carry no text on purpose (image models misspell it). This script adds
the real logo files from logo/ and writes the finished pieces to social/, ads/ and palette/.
Run from the branding folder:  python tools/compose_assets.py
"""
from PIL import Image, ImageDraw, ImageFont
import os

LOCKUP = Image.open('logo/ironbooks-logo-dark-transparent.png')
LOCKUP = LOCKUP.crop(LOCKUP.getbbox())
WORD = Image.open('logo/ironbooks-wordmark-dark-transparent.png')
WORD = WORD.crop(WORD.getbbox())

# name: (folder, mark, width as a share of the image width, x anchor, y anchor) - anchors are the
# centre of the mark as a share of the image. Stories keep the mark inside the middle 70%.
PLACE = {
    'post-identity-feed':  ('social', LOCKUP, 0.26, 0.50, 0.16),
    'post-identity-story': ('social', WORD,   0.34, 0.50, 0.125),
    'post-value-feed':     ('social', LOCKUP, 0.20, 0.15, 0.15),
    'post-value-story':    ('social', WORD,   0.40, 0.50, 0.19),
    'post-promo-feed':     ('social', LOCKUP, 0.20, 0.15, 0.84),
    'post-promo-story':    ('social', WORD,   0.40, 0.50, 0.82),
    'ad-hero-banner':      ('ads',    LOCKUP, 0.13, 0.10, 0.17),
    'ad-square':           ('ads',    LOCKUP, 0.22, 0.17, 0.84),
}

for name, (folder, mark, share, ax, ay) in PLACE.items():
    im = Image.open(f'raw/{name}.png').convert('RGBA')
    w = int(im.width * share)
    m = mark.resize((w, int(mark.height * w / mark.width)), Image.LANCZOS)
    x = int(im.width * ax - m.width / 2)
    y = int(im.height * ay - m.height / 2)
    im.alpha_composite(m, (max(0, x), max(0, y)))
    os.makedirs(folder, exist_ok=True)
    im.convert('RGB').save(f'{folder}/ironbooks-{name}.png')

# Palette sheet
SW = [('Deep navy', '#081122', 'Foundation'), ('Brushed steel', '#B2C4D1', 'Signature material'),
      ('Slate', '#63788A', 'Supporting'), ('Electric blue', '#0A84FF', 'Accent'),
      ('Soft white', '#F5F7FA', 'Light ground')]
def font(size, bold=False):
    for f in (['segoeuib.ttf', 'arialbd.ttf'] if bold else ['segoeui.ttf', 'arial.ttf']):
        try:
            return ImageFont.truetype(os.path.join(os.environ.get('WINDIR', 'C:/Windows'), 'Fonts', f), size)
        except OSError:
            continue
    return ImageFont.load_default()
W, H, PAD = 2000, 900, 80
sheet = Image.new('RGB', (W, H), '#F5F7FA')
d = ImageDraw.Draw(sheet)
d.text((PAD, 60), 'Ironbooks palette', font=font(54, True), fill='#081122')
cw = (W - PAD * 2 - 40 * 4) // 5
for i, (nm, hx, role) in enumerate(SW):
    x = PAD + i * (cw + 40)
    d.rounded_rectangle((x, 180, x + cw, 620), radius=28, fill=hx, outline='#B2C4D1', width=2)
    d.text((x, 650), nm, font=font(40, True), fill='#081122')
    d.text((x, 708), hx, font=font(34), fill='#63788A')
    d.text((x, 760), role, font=font(30), fill='#63788A')
os.makedirs('palette', exist_ok=True)
sheet.save('palette/ironbooks-palette.png')
print('done')
