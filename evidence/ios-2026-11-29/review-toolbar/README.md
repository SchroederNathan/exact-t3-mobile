# Matched iOS review toolbars

Captured November 29, 2026 on a local iPhone 17 Pro simulator running iOS 27.2. Both Exact builds used the same synthetic environment, portrait orientation and light appearance. The original screenshots measure 1206 × 2622 pixels (402 × 874 pt at 3×). The videos are recordings of the simulator.

| Before · `3156605` | After · `197adb1` |
| --- | --- |
| ![Before on iOS](pre-toolbar-diff.png) | ![After on iOS](post-toolbar-diff.png) |

Both builds show the same file (`example`) in fixture/client #9. The file count moves from its own content row into the Changes navigation bar. The overview also goes from two back buttons to one and adds the repository subtitle. At x=702 in the original PNGs, the first deletion background (RGB 255,230,231) begins at y=685 before and y=592 after. Its 70 px height stays constant, and its top moves up 93 device pixels (31 pt at 3×).

## Recordings

| Before | After |
| --- | --- |
| [Open Changes before](review-before.mp4) | [Open Changes after](review-after.mp4) |

## Additional screenshots

- [Overview before](review-overview-before.png)
- [Overview after](review-overview-after.png)

## Reproduce

Start the synthetic server from integration revision `d2ac5ff` with `bun tools/test-fixture.ts --serve --usage --pulls --thread-time --thread-search`. Pair each build to the primary address it prints. Tap PRs → Adjust safe-area spacing → example. Compare the resting overview and Changes screens without scrolling.

## Verification scope

This measures the two Exact revisions on the same simulator. Frame timing and pixel parity against the Expo reference remain unverified.
