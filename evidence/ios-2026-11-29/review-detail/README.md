# PR overview, activity, discussion, and selected diff line on iOS

Captured November 29, 2026 on a local iPhone 17 Pro simulator running iOS 27.2. Both Exact builds used the same synthetic environment, portrait orientation and light appearance. The original screenshots measure 1206 × 2622 pixels (402 × 874 pt at 3×). The videos are recordings of the simulator.

| Before · `2c291d3` | After · `3156605` |
| --- | --- |
| ![Before on iOS](pr-overview-layer.png) | ![After on iOS](review-overview-before.png) |

The same draft PR changes from a single list of description, commits and comments to separate Overview and Activity screens. Enabling resolved discussions reveals example:8. Loading older replies adds river’s “First reply.” The two Diff options captures show the same added line selected, with Word wrap first checked and then unchecked.

## Recordings

| Before | After |
| --- | --- |
| [open the original overview](review-detail-before.mp4) | [Open a resolved discussion and page replies](activity-discussion.mp4) |

## Additional screenshots

- [Activity timeline](activity-layer.png)
- [Loaded discussion and older reply](discussion-layer.png)
- [Selected diff line and options](diff-options-layer.png)
- [Same selected line with Word wrap off](diff-wrap-off.png)

## Reproduce

Start the synthetic server from integration revision `d2ac5ff` with `bun tools/test-fixture.ts --serve --usage --pulls --thread-time --thread-search`. Pair each build to the primary address it prints. Tap PRs → Adjust safe-area spacing. In Activity enable resolved discussions, open example:8, then load more replies. For the diff, return to Overview, open example, select the added line and open Diff options.

## Verification scope

The selected line fits the screen in both wrap modes. Captures cover the setting and line selection. Clipboard contents, posting replies and long-line layout were outside this recording.
