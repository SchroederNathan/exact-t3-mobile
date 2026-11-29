# Thread rows, actions and Undo on iOS

Captured November 29, 2026 on a local iPhone 17 Pro simulator running iOS 27.2. Both Exact builds used the same synthetic environment, portrait orientation and light appearance. The original screenshots measure 1206 × 2622 pixels (402 × 874 pt at 3×). The videos are recordings of the simulator.

| Before · `5055389` | After · `dd9950c` |
| --- | --- |
| ![Before on iOS](threads-before.png) | ![After on iOS](threads-after.png) |

On the baseline, long-pressing Alpha thread opens the conversation. The feature build shows Pinned build at the top of Chats and opens a native action menu on long-press. Settle removes Alpha from the active list. Undo restores it. Usage → Limits shows 65% session and 48% weekly capacity remaining.

## Recordings

| Before | After |
| --- | --- |
| [long-press opens Alpha thread](threads-baseline.mp4) | [Settle and Undo on the list](thread-actions-layer.mp4) |

## Additional screenshots

- [Native row actions](actions-layer.png)
- [Settled notice and Undo](settled-layer.png)
- [Custom Snooze with status-bar overlap](snooze-layer.png)
- [Opened fixture conversation](thread-detail-layer.png)
- [Pooled limit cards](limits-layer.png)

## Reproduce

Start the synthetic server from integration revision `d2ac5ff` with `bun tools/test-fixture.ts --serve --usage --pulls --thread-time --thread-search`. Pair each build to the primary address it prints. Open Chats, long-press Alpha thread → Settle → Undo. Use the same row menu for Snooze → Custom… or More. Open Usage → Limits to inspect the pooled fixture accounts.

## Verification scope

Custom Snooze opens against the upper-left edge with its header under the status bar. Reopening and waiting for the presentation to settle reproduced the overlap. This run covers one environment and one Settle/Undo cycle.
