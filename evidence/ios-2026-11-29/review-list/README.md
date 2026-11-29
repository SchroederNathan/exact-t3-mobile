# Filter controls on a populated iOS review list

Captured November 29, 2026 on a local iPhone 17 Pro simulator running iOS 27.2. Both Exact builds used the same synthetic environment, portrait orientation and light appearance. The original screenshots measure 1206 × 2622 pixels (402 × 874 pt at 3×). The videos are recordings of the simulator.

| Before · `e765293` | After · `2c291d3` |
| --- | --- |
| ![Before on iOS](pr-foundation.png) | ![After on iOS](pr-list-advanced.png) |

Compare the same two rows on the foundation build and the review-list build. The new Filters menu groups Drafts, Reviews, Checks, Project, and sort order. Opening Labels → Search labels… presents an iOS sheet with local and host-returned choices.

## Recordings

| Before | After |
| --- | --- |
| [open the involvement filter](review-list-before.mp4) | [Open the label menu and picker](pr-filters.mp4) |

## Additional screenshots

- [Grouped filter menu](pr-filter-menu-layer.png)
- [Label picker sheet](facet-picker.png)
- [Overview opened from the draft row](pr-overview-layer.png)

## Reproduce

Start the synthetic server from integration revision `d2ac5ff` with `bun tools/test-fixture.ts --serve --usage --pulls --thread-time --thread-search`. Pair each build to the primary address it prints. Tap PRs → Filters. Dismiss the menu, then use Labels → Search labels… to open the sheet.

## Verification scope

The captures cover menu presentation, label choices and opening the draft overview. Persistence, pagination, sheet detents and Dynamic Type were outside this recording.
