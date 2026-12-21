import assert from "node:assert/strict";

// Compare negotiated API-12 against the pinned official Rex server, including
// the view, event order and response after each request. Run only on test stores.
async function trace(address: string) {
  const base = `http://${address}/`;
  const help = await (await fetch(new URL("api/help", base))).json();
  const methods = [
    "session.move_block",
    "session.swap_blocks",
    "session.zoom_block",
  ];
  const discovery = help.methods.filter((method: { name: string }) =>
    methods.includes(method.name),
  );
  assert.equal(discovery.length, methods.length);
  const ws = new WebSocket(`ws://${address}/api/control`, "rex.control.v1");
  const responses = new Map<string, (frame: any) => void>();
  let events: object[] = [];
  let counter = 0;
  const deadline = setTimeout(() => {
    ws.close();
    throw new Error(`Rex trace timed out: ${address}`);
  }, 20000);
  try {
    const welcome = await new Promise<any>((resolve, reject) => {
      ws.onopen = () =>
        ws.send(
          JSON.stringify({
            type: "hello",
            api_revision: 12,
            api_min_revision: 12,
          }),
        );
      ws.onerror = reject;
      ws.onmessage = (event) => {
        const frame = JSON.parse(event.data);
        if (frame.type === "welcome") resolve(frame);
        else if (frame.type === "response") responses.get(frame.id)?.(frame);
        else if (frame.payload?.type === "session_event") {
          const detail = frame.payload.payload.event;
          if (detail.type !== "block_event") events.push(detail);
        }
      };
    });
    assert.equal(welcome.api_revision, 12);
    async function rpc(method: string, payload: object) {
      const id = String(++counter);
      return await new Promise<any>((resolve) => {
        responses.set(id, (frame) => {
          responses.delete(id);
          resolve(frame);
        });
        ws.send(JSON.stringify({ type: "request", id, method, payload }));
      });
    }
    async function call(method: string, payload: object) {
      const reply = await rpc(`session.${method}`, payload);
      assert(!reply.error, `${method}: ${JSON.stringify(reply.error)}`);
      return reply.payload;
    }
    const shell = { block: { flavor: "com.superlogical.terminal.shell" } };
    const initial = await call("create", {
      label: "Pane layout differential test",
      initial_windows: [{ window_label: "Source", layout: shell }],
    });
    const args = { session_id: initial.session_id };
    try {
      await call("attach", args);
      const {
        window_id: source,
        block_ids: [a],
      } = initial.initial_windows[0];
      const split = async (anchor_id: string) =>
        (
          await call("new_split", {
            ...args,
            anchor_id,
            layout: shell,
            direction: "horizontal",
            side: "after",
            focus: false,
          })
        ).block_ids[0];
      const b = await split(a);
      const c = await split(b);
      const newTab = async (window_label: string) =>
        call("new_window", {
          ...args,
          window_label,
          layout: shell,
          focus: false,
        });
      const {
        window_id: second,
        block_ids: [d],
      } = await newTab("Destination");
      const {
        window_id: third,
        block_ids: [e],
      } = await newTab("Third");
      const names = new Map([
        [a, "a"],
        [b, "b"],
        [c, "c"],
        [d, "d"],
        [e, "e"],
        [source, "source"],
        [second, "second"],
        [third, "third"],
      ]);
      let splits = 0;
      function normalise(value: any): any {
        if (typeof value === "string") {
          if (value.startsWith("split:") && !names.has(value))
            names.set(value, "split-" + ++splits);
          return names.get(value) ?? value;
        }
        if (Array.isArray(value)) return value.map(normalise);
        if (value && typeof value === "object")
          return Object.fromEntries(
            Object.keys(value)
              .sort()
              .map((key) => [key, normalise(value[key])]),
          );
        return value;
      }
      const view = async () => {
        const state = await call("view", args);
        return normalise({
          revision: state.revision,
          active: state.active_window_id,
          windows: state.windows.map((win: any) => ({
            id: win.window_id,
            zoom: win.zoomed_block_id,
            focus: win.focused_block_id,
            layout: win.layers[0].layout,
          })),
        });
      };
      const snapshots: object[] = [await view()];
      const operations: [string, string, object][] = [
        ["zoom focused", "zoom_block", { block_id: a, zoom: true }],
        ["idempotent zoom", "zoom_block", { block_id: a, zoom: true }],
        [
          "zoom background window",
          "zoom_block",
          { window_id: second, zoom: true },
        ],
        ["exclusive targets", "zoom_block", { window_id: source, block_id: a }],
        [
          "move nonfocused pane above",
          "move_block",
          {
            block_id: c,
            anchor_block_id: b,
            direction: "vertical",
            side: "before",
            ratio: 0.25,
          },
        ],
        [
          "move nonfocused pane below",
          "move_block",
          {
            block_id: c,
            anchor_block_id: b,
            direction: "vertical",
            side: "after",
            ratio: 0.75,
          },
        ],
        [
          "move pane left",
          "move_block",
          { block_id: c, anchor_block_id: b, side: "before" },
        ],
        [
          "move pane right by default",
          "move_block",
          { block_id: c, anchor_block_id: b },
        ],
        ["move to self", "move_block", { block_id: b, anchor_block_id: b }],
        [
          "bad ratio",
          "move_block",
          { block_id: b, anchor_block_id: a, ratio: 1 },
        ],
        [
          "invalid enum",
          "move_block",
          { block_id: b, anchor_block_id: a, side: "outside" },
        ],
        ["missing source", "move_block", { anchor_block_id: a }],
        [
          "unknown target",
          "swap_blocks",
          {
            block_id: a,
            other_block_id: "block:ffffffff-ffff-4fff-8fff-ffffffffffff",
          },
        ],
        [
          "swap within zoomed tab",
          "swap_blocks",
          { block_id: a, other_block_id: b },
        ],
        [
          "move zoomed pane between tabs",
          "move_block",
          { block_id: a, anchor_block_id: d },
        ],
        ["zoom by focus change", "zoom_block", { block_id: c }],
        ["switch zoom target", "zoom_block", { block_id: b }],
        ["swap across tabs", "swap_blocks", { block_id: b, other_block_id: a }],
        [
          "remove a tab by moving its only block",
          "move_block",
          { block_id: e, anchor_block_id: b },
        ],
        ["zoom active tab and restore", "zoom_block", {}],
        ["explicit restore", "zoom_block", { zoom: false }],
      ];
      for (const [label, method, data] of operations) {
        await Bun.sleep(25);
        events = [];
        const result = await rpc(`session.${method}`, { ...args, ...data });
        const snapshot = await view();
        await Bun.sleep(75);
        snapshots.push({
          label,
          result: normalise(result.error ?? result.payload),
          snapshot,
          events: normalise(events),
        });
      }
      return { discovery, snapshots };
    } finally {
      await call("destroy", args);
    }
  } finally {
    clearTimeout(deadline);
    ws.close();
  }
}

const [reference, implementation] = Bun.argv.slice(2);
assert(
  reference && implementation,
  "Usage: bun tests/pane-layout-native.ts REFERENCE_HOST:PORT REXWEB_HOST:PORT",
);
const expected = await trace(reference);
const actual = await trace(implementation);
assert.deepEqual(actual.discovery, expected.discovery);
for (const [index, result] of expected.snapshots.entries()) {
  assert.deepEqual(
    actual.snapshots[index],
    result,
    `Reference mismatch: ${"label" in result ? result.label : "initial layout"}`,
  );
}
console.log(
  `API-12 layout discovery and ${expected.snapshots.length - 1} state/response/event transitions match the Rex reference.`,
);
