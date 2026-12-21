# Ironbooks brand kit

Everything needed to make Ironbooks look like one brand. Start with `brand-system.md`; it has the
palette, the look, the voice and the prompt prefix used for every image here.

![Overview](overview.jpg)

## What is in this folder

| Folder | What it holds |
|---|---|
| `logo/` | The logo: full lockup, icon alone and wordmark alone, each for light and for dark backgrounds, with and without a background |
| `palette/` | The five brand colours as one sheet |
| `social/` | Three starter posts, each as a square feed post and a tall story |
| `ads/` | A wide hero banner and a square display ad |
| `raw/` | The same visuals without the logo, for layouts where you place it yourself |
| `logo-concepts/` | The three concepts the logo was chosen from (B was chosen) |
| `tools/` | Two small scripts that rebuild `logo/`, `social/`, `ads/` and `palette/` |

## Using the logo

- **Light backgrounds:** `logo/ironbooks-logo-light.png` (or the `-transparent` file).
- **Navy and dark photos:** `logo/ironbooks-logo-dark-transparent.png`.
- **Small sizes** (favicons, avatars, app tiles): the icon alone.
- **One line of space only:** the wordmark alone.
- Keep clear space around it equal to the height of the "I". Do not stretch it, recolour it or
  put it on a busy part of a photo.

The desktop app icon (`site/assets/icon-256.png`) stays as it is: the logo here is its flat
counterpart for documents, the website and marketing.

To make the app's own icon again from a new picture, run `scripts/icon-from-image.ps1` from the
repository root on Windows:

```powershell
powershell -ExecutionPolicy Bypass -File scripts/icon-from-image.ps1 -SourceImage path\to\picture.png
```

It trims the plain background around the tile, crops it square, rounds the corners and writes
`build/icon.png` (1024 px, the icon electron-builder packages), `build/icon.ico` (16 to 256 px,
the Windows program and window icon) and `app/icon.png` (the favicon inside the app). Without
`-SourceImage` it reads `build/icon-source.png`, which is not in the repository: `build/` is
ignored apart from the two icons. Pass `-NoCrop` when the picture is already just the tile.

## The posts and ads

The images have room for a headline but no words baked in, so copy can change without a new image.

| Piece | File | Suggested line |
|---|---|---|
| Identity | `social/ironbooks-post-identity-*.png` | "Stop renting your own books." |
| Value | `social/ironbooks-post-value-*.png` | "The boring part, handled." |
| Promo | `social/ironbooks-post-promo-*.png` | "Your books. Your key. $0 forever." |
| Hero banner | `ads/ironbooks-ad-hero-banner.png` | "Desktop accounting you own outright." |
| Square ad | `ads/ironbooks-ad-square.png` | "QuickBooks Desktop power. No subscription." |

Call-to-action options: Download for Windows · Get Ironbooks free · See how it works.

Caption starters:

1. **Identity:** "Meet Ironbooks. Desktop accounting that lives on your computer, not someone
   else's server. Free and open source."
2. **Value:** "He doesn't take lunch. He doesn't make small talk. He categorizes receipts.
   Ironbooks runs AI on your own computer to do the dull part of bookkeeping, and you approve
   everything."
3. **Promo:** "No seats, no tiers, no renewal date. Bring your QuickBooks history with you and
   keep the keys."

## Making more

Paste the prompt prefix from `brand-system.md` in front of a new image prompt, ask for no text in
the image, save the result in `raw/`, add a line for it in `tools/compose_assets.py`, and run:

```bash
python tools/compose_assets.py
```

`generation-log.md` records the model, subject and job id of every image here.
