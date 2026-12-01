# Generation log

Images in this folder were generated with Pixio on 2026-11-19. Content ids let a job be found again
in the Pixio app. Every prompt was the prefix in `brand-system.md` followed by the instruction
below. All jobs were included in the plan: 0 credits charged.

The generated images carry no text on purpose. The logo on the finished pieces is added from the
real logo files by `tools/compose_assets.py`, so the name is always spelled and drawn the same way.

## Logo concepts

Model `pixio/recraft/v4/text-to-image`, 1024 x 1024. Concept B was chosen.

Instruction: Logo design for Ironbooks. Combination logo - an icon paired with the wordmark
"Ironbooks". Icon to the left of or above the text. The icon is a simplified flat open hardcover
book with a banded spine, seen front-on, in deep navy #081122 and steel grey-blue #B2C4D1 with one
small electric blue #0A84FF detail. Wordmark in a clean geometric sans-serif, deep navy. Single
logo centered on a clean white background. Vector-style, high contrast, scalable. No mockup, no
shadows, no 3D rendering - flat logo presentation only.

| File | Variant line | Content id |
|---|---|---|
| `logo-concepts/logo-a-geometric.png` | Geometric, structured, grid-based. | 8441c44d-ebdf-4c87-9039-9f750d091151 |
| `logo-concepts/logo-b-organic.png` (chosen) | Organic, hand-shaped, custom letterforms. | 7247e93c-8534-45bf-8331-474e6248a51a |
| `logo-concepts/logo-c-signature.png` | Distinctive, unexpected, signature element. | baeed81c-90a6-4d1e-adf1-aa9f130e3b50 |

The files in `logo/` are built from concept B by `tools/make_logo_variants.py`: recoloured to the
exact palette, with margin, in light, dark and transparent versions.

## Social posts and ads

Model `pixio/flux-2-pro` unless noted. Feed and square: 1024 x 1024. Story: 576 x 1024.
Banner: 1024 x 576.

| File in `raw/` | Subject | Content id |
|---|---|---|
| `post-identity-feed.png` | Brushed-steel ledger standing open, blue light between the pages | 6f72c1c8-0c50-47e9-a44a-57d94000d8cd |
| `post-identity-story.png` | The same subject, tall | 386099d8-21a4-41cd-953f-9dd85040d844 |
| `post-value-feed.png` | Small steel desk robot squaring a stack of receipts, empty chair behind | 456b1fc0-5cc0-47b3-9e00-67da462d2674 |
| `post-value-story.png` | The feed image extended to 9:16 with `pixio/nano-banana-2/edit` (768 x 1376) | 53dfdb8c-2cfe-449d-8d78-dfc075540e38 |
| `post-promo-feed.png` | A steel key on a closed steel ledger, blue edge light | da75e6b2-b4be-407b-b512-1a1d51df3943 |
| `post-promo-story.png` | The same subject, tall | 65be5d7d-5d20-4699-9fc9-8595a5f10413 |
| `ad-hero-banner.png` | Open steel ledger on the right third, clean navy space on the left | ad6a6d9f-29aa-4768-9ec9-4b2d14a20bb0 |
| `ad-square.png` | Close-up of the banded spine with one glowing blue band | 88c7361b-bf9e-4569-a9d4-eba6cc643972 |

Two first attempts at the identity images were discarded because the model wrote its own words
into them. Lesson for future prompts: do not include labels such as "Theme: IDENTITY" or the word
"post", and end with an explicit "no text" sentence.
