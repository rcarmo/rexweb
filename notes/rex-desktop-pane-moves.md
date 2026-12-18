# Rex desktop pane moves

Rex desktop gives the same pane two ways to move: commands in the palette and drag gestures. The table records the published desktop behaviour, checked on 2026-12-18. Neither native desktop app was run in the Linux workspace.

| Task | Published desktop behaviour |
| --- | --- |
| Move to another tab | **Move Pane to Tab…** opens a destination picker (`pane.move_to_tab`). On Mac, drag from the pane header onto another tab in the same session. Hovering over the tab reveals its layout so you can drop into it. [Mac actions](https://www.superlogical.com/rex/docs/reference/mac-actions) · [Mac drag fix](https://www.superlogical.com/rex/changelog#mac-0.1.0-preview.39) · [Windows picker](https://www.superlogical.com/rex/changelog#windows-0.1.1-preview.38) |
| Give a pane its own tab | **Move Pane to New Tab** (`pane.move_to_new_tab`). On Mac, dropping the pane between tabs creates a new tab in that session. **Move Tab to New Window** is a separate action that moves a whole tab into a desktop window. [Mac actions](https://www.superlogical.com/rex/docs/reference/mac-actions) · [Mac drop targets](https://www.superlogical.com/rex/changelog#mac-0.1.0-preview.14) · [Windows new-tab command](https://www.superlogical.com/rex/changelog#windows-0.1.1-preview.55) |
| Rearrange within a tab | Drag by the pane header, or hold `⌘` and drag anywhere over the pane. **Move Pane Left/Right/Up/Down** swaps the focused tiled pane with its neighbour; the default Mac shortcuts are `⇧⌥⌘` plus an arrow. [Mac gestures](https://www.superlogical.com/rex/changelog#mac-0.1.0-preview.29) · [Mac shortcuts](https://www.superlogical.com/rex/docs/reference/mac-actions) · [Swap behaviour](https://www.superlogical.com/rex/changelog#mac-0.1.0-preview.14) |

## Wire contract

The public API documents two distinct layout mutations: [`session.move_block`](https://www.superlogical.com/rex/docs/reference/api#sessionmove_block) relocates the block beside an anchor, collapsing the old split and closing the source tab if emptied. [`session.swap_blocks`](https://www.superlogical.com/rex/docs/reference/api#sessionswap_blocks) exchanges block positions without changing split IDs or proportions. Both work across tabs in one session, and focus follows according to the method's rules. The CLI exposes them as `rex move [BLOCK] DIRECTION ANCHOR [--ratio PCT]` and `rex swap BLOCK OTHER`. On an isolated official Rex `0.1.0-preview.16` server, a cross-tab move, a swap and moving the last source pane kept all three original block IDs and removed the emptied source tab.

The published [`session.new_window`](https://www.superlogical.com/rex/docs/reference/api#sessionnew_window) schema starts new blocks; no published native method directly promotes an existing pane into an empty new tab. Do not equate the desktop action with that API or assume how the desktop implements it. The docs also do not specify which split or ratio a direct tab drop chooses when the destination already has several panes.

## Implications for rexweb

Use the desktop command names and offer header dragging with target previews. Keep palette actions usable without dragging. Reuse Rex's move and swap methods for native clients; keep new-tab promotion atomic on the rexweb server, with no throwaway shell. Preserve pane IDs, running PTYs, retained output and authoritative focus. Treat hover previews as local so a cancelled drag does not change another viewer's active tab. Floating panes, desktop window tear-off and moves between sessions are separate features.

## Pane zoom is part of Rex

[Zoom Pane](https://www.superlogical.com/rex/docs/reference/mac-actions) (`pane.zoom`, `⇧⌘` + Return on Mac) fills the tab with one pane and restores the same split layout on toggle. The [iOS action reference](https://www.superlogical.com/rex/docs/reference/ios-actions) also lists it. Mac [release notes](https://www.superlogical.com/rex/changelog#mac-0.1.0-preview.16) specify a visible restore button even when zoom buttons are hidden. **Toggle Full Screen** is a separate Mac window command.

[`session.zoom_block`](https://www.superlogical.com/rex/docs/reference/api#sessionzoom_block) is the native operation behind `rex zoom`; omitting `zoom` toggles, while an explicit boolean sets or restores it. The current public API reports tiled zoom as `tiled_zoomed_block_id`. Verify zoom transitions against the same pinned revision as move and swap. The current public move/swap notes retain zoom in cases where the older preview reference described clearing it. Mobile pane zoom should work without requiring browser full screen or disabling browser pinch zoom.

## Implementation verification and open desktop cases

The wire reference is official Rex 1.0.1 (`fd6318a2a8b1aeb29f554dc25d55aaaa8febbdb0`, server API 31), negotiated at rexweb's existing revision 12. The official Linux ARM64 archive had SHA-256 `8668f9a895c444e18c6df83094e290cdb920c5ae7cbc92eb4d3e12fc10d05cea`. The differential test compares discovery plus 21 wire response, layout and event transitions, including focus after a nested move and `zoomed_block_id` on revision 12. With both disposable servers running, use `bun tests/pane-layout-native.ts REFERENCE_HOST:PORT REXWEB_HOST:PORT`.

The official CLI can move, swap and zoom tiled panes on rexweb. The browser implements the published palette actions, split-edge drops, tab hover previews, tab-gap insertion and zoom. Where the published desktop sources are silent, rexweb uses a 50/50 split to the right of the destination tab’s focused pane for a direct move, and the largest shared edge (layout order on ties) for directional swaps. The new-tab operation preserves the existing PTY without changing the native wire API. Native desktop-app verification was waived; physical Mac shortcuts and iOS gestures were not tested.
