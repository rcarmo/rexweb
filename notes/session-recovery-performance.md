# Session recovery performance

These measurements compare the first working v0.3.0 implementation with the allocation pass, on Linux ARM64. They are local benchmarks, not production throughput estimates. The Go figures are medians of three runs at 250 ms per benchmark. The Chromium allocation figures are sampled and approximate.

| Workstream | Allocation or lifecycle result |
| --- | --- |
| Session selection and layout | A three-pane snapshot fell from 5,728 B and 68 allocations to 968 B and 9 allocations per poll. A 32-pane snapshot fell from 51,853 B and 537 allocations to 2,594 B and 11. The server reuses the encoded layout and pane list until the session revision changes. |
| Instance and live metadata | A complete 32-pane JSON snapshot fell from 80,524 B and 2,328 allocations to 3,151 B and 38. Typed metadata avoids sorting a map for each pane. An unchanged pane still allocates nothing during the metadata lookup. |
| Truncated replay and redraw | A non-WebSocket request no longer copies the retained output before rejection: 527,003 B and 27 allocations fell to 1,921 B and 19 allocations. A successful full replay still takes a 512 KiB snapshot of the ring so a slow viewer does not hold the PTY lock. |
| Viewer reconnect | A closed viewer has at most one retry timer; a new connection has at most one pre-ready timer. Handoff, hide, exit and disposal cancel timers that no longer serve the active viewer. Browser tests verify that a real 45-second stale peer and an open socket stuck before `ready` both recover. |
| Shared focus | Server polls reuse the layout when the revision is unchanged. The browser also reuses the previous-tab button while its target is unchanged, so polls do not replace a focused control. |
| Request reconciliation | Chromium sampled about 2,313 B before and 2,106 B after per validation of a 32-pane snapshot over 60,000 iterations. Validation reuses the block set across windows and avoids temporary arrays for optional metadata. Unchanged banners do not rewrite the DOM. Reads use one bounded deadline and superseded reads are cancelled; an uncertain POST is not replayed. |

Reproduce the server profiles from the repository root:

```sh
profile=$(mktemp -d)
go test ./internal/workspace -run '^$' \
  -bench 'BrowserWorkspace|RejectedTerminal|Metadata|Attach' \
  -benchmem -benchtime=250ms -count=3 \
  -o "$profile/workspace.test" -cpuprofile "$profile/cpu" -memprofile "$profile/heap"
go tool pprof -top "$profile/workspace.test" "$profile/cpu"
go tool pprof -top -alloc_space "$profile/workspace.test" "$profile/heap"
```

The allocation profile before the pass was dominated by replay copies and rebuilding layout maps. After the pass the largest replay allocation is the required copy for a successful attachment. The browser sample used Chromium's CPU and allocation profilers with a fixed synthetic layout of four windows and eight panes per window. It measures the validator, not WebSocket or rendering costs. Run `make browser-smoke` and `bun tests/session-lifecycle-browser.ts webkit` to verify the behavior under the same scenarios.

## Browser title (v0.3.1)

In headless Chromium on Linux ARM64, an isolated loop ran the title update on a fixed snapshot 100,000 times, with and without an unread bell. After the first update, `document.title` reads fell from one per iteration in v0.3.0 to zero; writes stayed at zero. Chromium's allocation sampler showed no change at whole-byte resolution (about 3 B per iteration without a bell and 1 B with a bell). The browser formats the plain and bell-prefixed titles only when a name changes. This measures the title path alone, not the full workspace poll.

## Cross-browser handoff

Compared with v0.3.2 on Linux ARM64, cached pane metadata still allocates nothing. A 32-pane workspace snapshot stayed at about 2,594 B and 11 allocations per poll. Reusing the parsed terminal query reduced rejected non-upgrade requests from 1,921 B and 19 allocations to 1,489 B and 15. These are medians of three 250 ms Go benchmark runs (`MetadataSummaryCached`, `BrowserWorkspaceSnapshot`, and `RejectedTerminalUpgrade`).

## Tiled pane layout changes

Against v0.3.3 on Linux ARM64, unchanged 32-pane workspace snapshots remained at about 2,594 B and 11 allocations per poll, and cached pane metadata remained at 0 B and 0 allocations (medians of three 250 ms Go runs). Browser zoom keeps all mounted panes and their viewers; the layout is repositioned only on a revision change. Pointer previews coalesce work to a single animation frame and cache pane geometry per visited tab. In Chromium, Firefox and WebKit, a MutationObserver recorded zero highlight attribute writes while the pointer moved within an unchanged drop target.

## Terminal colour replies

The browser syncs its full foreground, background and 16-colour palette once per terminal stream, and again only when the colour scheme changes. On Linux ARM64, this rare operation measured about 5.1–6.5 µs, 608 B and 24 allocations (three 500 ms runs). It does not add work to steady-state poll or output feeds. The server answers OSC 10, 11 and 4 colour queries from the same palette used by the browser, so Pi-style true-colour message panels retain distinct backgrounds. Default pane state is configured at creation so an agent that starts before the browser attaches can still query a usable dark palette.
