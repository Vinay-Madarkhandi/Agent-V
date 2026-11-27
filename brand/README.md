# Agent V brand

A small, deliberate identity for Agent V: a supervised, evidence-gated software engineering system.
It should read as engineering precision and accountability, not as "AI magic".

> **No trademark clearance has been performed.** No trademark, company-name or domain search has been done for
> "Agent V" or for the mark. Do not rely on these assets as cleared for commercial use; a proper search by a
> qualified person is required before any such use.

## Files

| File | Use |
|---|---|
| `agent-v-mark.svg` | The mark on light backgrounds (square, 64 × 64 viewBox). |
| `agent-v-mark-dark.svg` | The mark on dark backgrounds. |
| `agent-v-logo.svg` | Mark + wordmark lockup on light backgrounds (212 × 64 viewBox). |
| `agent-v-logo-dark.svg` | Mark + wordmark lockup on dark backgrounds. |
| `favicon.svg` | Browser icon: the mark on a solid ink tile, with wider gaps so it holds at 16 px on light and dark browser chrome. |
| `social-preview.svg` / `social-preview.png` | Open Graph / social card, 1200 × 630. The PNG is rendered from the SVG. |

All files are hand-written SVG: no embedded raster images, no external references. The mark, the lockups and the
favicon are pure paths and need no fonts. Only the tagline of the social card uses system-font text; the PNG is the
version to publish.

## The mark

Two precise strokes converge on a single node.

- **The strokes** are independent lines of work (planning, implementation, verification, review) cut square at the
  top, like ruled lines on a drawing.
- **They never touch the node.** The point of the V is not drawn; in its place is a checkpoint. Nothing reaches the
  apex without passing it: work converges on *verified evidence*, and that is where the engineer decides.
- **The node is the only colour.** The accent marks the decision point and nothing else.

The wordmark "Agent V" is drawn as monoline paths on the same construction: flat, square-cut terminals for the
diagonals of the A and V, geometric round letters, a ∩-shaped n. It is not a font and should not be re-typeset.

## Clear space and minimum size

- **Clear space:** keep at least the node's diameter (11 units of the 64-unit grid, about a quarter of the mark's height)
  free on every side of the mark and of the lockup. Nothing else, text or edges, enters that space.
- **Minimum size:** mark 16 px tall on screen (use `favicon.svg` below 24 px); lockup 96 px wide on screen, 25 mm in
  print. Below that, use the mark alone.

## Colour

One accent, warm neutrals, and semantic colours that are only used for meaning (status, evidence, failure).
All text pairings below meet WCAG 2.1 AA (4.5:1) on their backgrounds; ratios were computed with the WCAG formula.

### Light theme

| Role | Hex | Notes |
|---|---|---|
| Paper (background) | `#f7f6f3` | |
| Surface | `#ffffff` | Cards, diagram boxes |
| Surface 2 | `#efede8` | Code, quiet fills |
| Ink | `#17191c` | Text, the mark's strokes (16.3:1 on paper) |
| Ink 2 | `#393e44` | Body copy |
| Graphite (muted) | `#595f67` | Secondary text (6.0:1 on paper) |
| Line | `#dcd9d2` | Hairlines |
| Line strong | `#a9a49a` | Diagram edges (non-text) |
| **Accent: Signal Teal** | **`#0b6a77`** | Links, the node, primary buttons (5.8:1 on paper; white on accent 6.3:1) |
| Accent soft | `#dcefef` | Highlighted fills (accent text on it 5.3:1) |
| Pass | `#2f6b22` on `#e6efdc` | 5.5:1 |
| Fail | `#ab2a1f` on `#f7e2df` | 5.5:1 |
| Warn | `#855600` on `#f6ead2` | 5.3:1 |

### Dark theme

| Role | Hex | Notes |
|---|---|---|
| Night (background) | `#0f1113` | |
| Surface | `#161a1d` | |
| Surface 2 | `#1d2226` | |
| Ink | `#ece9e4` | Text, the mark's strokes (15.6:1) |
| Ink 2 | `#cdcac4` | Body copy |
| Muted | `#a1a7ae` | Secondary text (7.8:1) |
| Line | `#2c3237` | |
| Line strong | `#59616a` | Diagram edges (non-text) |
| **Accent: Signal Teal (light)** | **`#5fc4d2`** | Links, the node (9.3:1; night text on accent 9.3:1) |
| Accent soft | `#12292d` | (accent text on it 7.5:1) |
| Pass | `#93c97a` on `#1a2615` | 8.2:1 |
| Fail | `#f2948a` on `#311917` | 7.3:1 |
| Warn | `#e3b75e` on `#2c2413` | 8.2:1 |

Pass is a leaf green, deliberately away from the teal accent, so "accent" and "passed" are never confused. Colour is
never the only signal: status tags always carry a text label.

## Typography

No web fonts. Everything uses the platform's own fonts:

- **Sans (UI and body):** `ui-sans-serif, -apple-system, BlinkMacSystemFont, "Segoe UI", system-ui, Roboto, "Helvetica Neue", Arial, sans-serif`
- **Serif (headings, quotations):** `"Iowan Old Style", "Charter", "Bitstream Charter", "Sitka Text", Cambria, Georgia, ui-serif, serif`
- **Mono (commands, labels, kickers):** `ui-monospace, "SF Mono", SFMono-Regular, Menlo, Consolas, "Liberation Mono", monospace`

Write the name as **Agent V**: capital A, a space, capital V. Not "AgentV", "Agent-V" or "AGENT V" in running text.
The command is `agent-v` and the data directory `~/.agent-v`, always in code style.

## Do

- Use the mark and lockups as supplied, scaled proportionally.
- Use the light files on light backgrounds and the `-dark` files on dark backgrounds.
- Keep the node in the accent colour, or render the whole mark in a single colour (ink or white) where only one
  colour is possible.
- Keep the clear space.

## Don't

- Don't join the strokes to the node, close the V, or move the node off the axis.
- Don't recolour the strokes with the accent, add gradients, glows, shadows, outlines or 3D effects.
- Don't put the mark inside a robot, brain, chat bubble or spark motif.
- Don't re-typeset the wordmark in a font, stretch it, or change the spacing between mark and wordmark.
- Don't use the pass/fail/warn colours as decoration.
- Don't place the light mark on a busy photo or a mid-tone background where it falls below 3:1.
- Don't use the identity to imply affiliation with or endorsement by any other project or company.
