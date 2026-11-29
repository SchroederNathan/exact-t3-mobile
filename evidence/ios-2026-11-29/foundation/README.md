# Load and filter pull requests on iOS

Captured November 29, 2026 on a local iPhone 17 Pro simulator running iOS 27.2. Both Exact builds used the same synthetic environment, portrait orientation and light appearance. The original screenshots measure 1206 × 2622 pixels (402 × 874 pt at 3×). The videos are recordings of the simulator.

| Before · `dd9950c` | After · `e765293` |
| --- | --- |
| ![Before on iOS](pr-before-foundation.png) | ![After on iOS](pr-foundation.png) |

The previous screen only displayed “No pull requests yet.” On the foundation build the same environment returns two PRs numbered 9, with distinct titles, Draft/Review Requested states, and change counts. Selecting Closed produces the empty result, and returning to Open restores both rows. The inline offline warning is an intentional partial failure from the fixture.

## Recordings

| Before | After |
| --- | --- |
| [open the empty PR tab](foundation-before.mp4) | [Switch from Closed back to Open](pr-state-change.mp4) |

## Additional screenshots

- [State menu](pr-state-filter.png)
- [Closed filter result](pr-closed.png)

## Reproduce

Start the synthetic server from integration revision `d2ac5ff` with `bun tools/test-fixture.ts --serve --usage --pulls --thread-time --thread-search`. Pair each build to the primary address it prints. Tap PRs, open the state filter, select Closed, then restore Open.

## Verification scope

The Closed empty state leaves a large gap between its heading and supporting text. This run covers one paired environment.
