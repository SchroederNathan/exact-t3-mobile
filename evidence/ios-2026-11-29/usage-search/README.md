# Usage windows and message search on iOS

Captured November 29, 2026 on a local iPhone 17 Pro simulator running iOS 27.2. Both Exact builds used the same synthetic environment, portrait orientation and light appearance. The original screenshots measure 1206 × 2622 pixels (402 × 874 pt at 3×). The videos are recordings of the simulator.

| Before · `bbfab4b` | After · `5055389` |
| --- | --- |
| ![Before on iOS](usage-before.png) | ![After on iOS](usage-reports.png) |

With Fixture Mac connected, the baseline Usage screen shows “0 agent minutes.” The feature build shows $1.00 and 15 tokens. Selecting 24h shows 7 tokens, and refreshing changes the cost to $1.50. The same Chats query, “deterministic”, changes from “No threads yet” to five matching message excerpts.

## Recordings

| Before | After |
| --- | --- |
| [Open Usage before](usage-before.mp4) | [Change the usage window](usage-windows.mp4) |

## Additional screenshots

- [24-hour report after refresh](usage-refreshed.png)
- [Message query before](search-before.png)
- [Same query with message results](search-after.png)
- [Settings before](settings-before.png)
- [Hardware Return choices](keyboard-layer.png)

## Reproduce

Start the synthetic server from integration revision `d2ac5ff` with `bun tools/test-fixture.ts --serve --usage --pulls --thread-time --thread-search`. Pair each build to the primary address it prints. Open Usage and change the reporting period. Then open Chats → Search and type “deterministic”. For keyboard settings use Settings → Keyboard.

## Verification scope

The Keyboard screenshot verifies the preference UI. Physical keyboard input was outside this simulator run.
