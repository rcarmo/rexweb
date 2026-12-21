import assert from "node:assert/strict";
import type { Browser, Locator } from "../web/node_modules/playwright";
import type { View } from "../web/src/workspace-state";

export async function checkPaneMoves(browser: Browser, origin: string) {
  const headers = { Origin: origin, "Content-Type": "application/json" };
  async function action(payload: object) {
    const response = await fetch(origin + "/api/action", {
      method: "POST",
      headers,
      body: JSON.stringify(payload),
    });
    if (!response.ok) throw Error(await response.text());
    return response.json();
  }
  const {
    session_id: session,
    initial_windows: [first],
  } = await action({
    op: "create",
    label: "Move check",
    window_label: "Source",
  });
  const source = first.window_id,
    a = first.block_ids[0];
  const {
    block_ids: [b],
  } = await action({ op: "split", session, block: a, direction: "horizontal" });
  const {
    window_id: dest,
    block_ids: [d],
  } = await action({
    op: "new-window",
    session,
    window_label: "Destination",
    focus: false,
  });
  const main = await browser.newContext({
    viewport: { width: 1100, height: 680 },
  });
  const watch = await browser.newContext();
  try {
    const page = await main.newPage(),
      other = await watch.newPage();
    const url = origin + "/?" + new URLSearchParams({ session });
    const view = async (): Promise<View> =>
      (
        await (
          await fetch(
            origin + "/api/sessions?" + new URLSearchParams({ session }),
          )
        ).json()
      ).view;
    const order = (v: View, tab: string) =>
      v.windows
        .find((w) => w.window_id === tab)
        ?.layers[0].blocks.map((block) => block.block_id);
    let posts = 0,
      sockets = 0;
    const stdin: unknown[] = [];
    page.on("request", (request) => {
      if (request.method() === "POST" && request.url().endsWith("/api/action"))
        posts++;
    });
    page.on("websocket", (ws) => {
      sockets++;
      ws.on("framesent", (event) => {
        if (
          typeof event.payload === "string" &&
          event.payload.startsWith('["stdin",')
        )
          stdin.push(event.payload);
      });
    });
    const pane = (id: string) => page.locator(`[data-block="${id}"]`);
    const tab = (id: string) => page.locator(`[data-window="${id}"]`);
    const choice = (name: string) =>
      page.locator("#chooser").getByRole("button", { name, exact: true });
    const palette = () =>
      page.getByRole("button", { name: "Command palette" }).click();
    const point = async (target: Locator, x = 0.5, y = 0.5) => {
      const box = await target.boundingBox();
      assert(box);
      return [box.x + box.width * x, box.y + box.height * y] as const;
    };
    const start = async (target: Locator) => {
      await page.mouse.move(...(await point(target)));
      await page.mouse.down();
    };
    const header = (id: string) => pane(id).locator(".pane-title");
    async function move(target: Locator, x?: number, y?: number) {
      await page.mouse.move(...(await point(target, x, y)), { steps: 8 });
    }
    const left = (id: string) =>
      page.waitForFunction(
        (id) =>
          document.querySelector<HTMLElement>(`[data-block="${id}"]`)?.style
            .left === "0%",
        id,
      );
    await page.goto(url);
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".webterm-terminal.-connected").length === 2,
    );
    await other.goto(url);
    await other.locator(".window-tab").last().waitFor();
    await pane(b).locator(".webterm-terminal").click();
    await page.keyboard.insertText(
      "move_state=ALIVE; printf '\\033]0;MOVE-%s\\007\\033[?1002h\\033[?1006h' \"$move_state\"",
    );
    await page.keyboard.press("Enter");
    await pane(b)
      .locator(".pane-label")
      .filter({ hasText: "MOVE-ALIVE" })
      .waitFor();
    stdin.length = 0;

    assert.equal(
      await pane(b)
        .getByRole("button", { name: "Zoom Pane", exact: true })
        .getAttribute("title"),
      "Zoom Pane (⇧⌘↵)",
    );
    await palette();
    assert(await choice("Move Pane Right").isDisabled());
    assert.equal(
      await choice("Move Pane Left").getAttribute("aria-keyshortcuts"),
      "Alt+Shift+Meta+ArrowLeft",
    );
    assert.equal(
      await choice("Move Pane Left").locator("small").textContent(),
      "⌥⇧⌘←",
    );
    await choice("Move Pane Left").click();
    await left(b);
    await page.keyboard.press("Meta+Alt+Shift+ArrowRight");
    await left(a);
    assert.deepEqual(order(await view(), source), [a, b]);

    // Command-drag starts inside a terminal with mouse reporting enabled.
    let previous = posts;
    await page.keyboard.down("Meta");
    await start(pane(b).locator(".webterm-terminal"));
    await move(pane(a), 0.5, 0.95);
    await page.locator(".pane-drag-highlight").waitFor();
    await page.keyboard.press("Escape");
    await page.mouse.up();
    await page.keyboard.up("Meta");
    assert.equal(posts, previous, "cancelled drag sent a mutation");
    assert.deepEqual(stdin, [], "Command drag sent terminal mouse input");

    await start(header(b));
    await move(pane(a), 0.05, 0.5);
    const highlight = page.locator(".pane-drag-highlight");
    await page.waitForFunction(() => {
      const target = document.querySelector<HTMLElement>(
        ".pane-drag-highlight",
      );
      return (
        target &&
        !target.hidden &&
        target.style.left === "0%" &&
        target.style.width === "25%" &&
        target.style.height === "100%"
      );
    });
    await highlight.evaluate((element) => {
      let writes = 0;
      const observer = new MutationObserver((records) => {
        writes += records.length;
      });
      observer.observe(element, { attributes: true });
      Reflect.set(window, "__dragPreviewWrites", () => {
        observer.disconnect();
        return writes;
      });
    });
    await move(pane(a), 0.09, 0.53);
    assert.equal(
      await page.evaluate(async () => {
        await new Promise((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(resolve)),
        );
        return Reflect.get(window, "__dragPreviewWrites")();
      }),
      0,
      "unchanged drop target rewrote the highlight",
    );
    await page.mouse.up();
    await left(b);
    assert.deepEqual(order(await view(), source), [b, a]);
    assert.equal(sockets, 2, "in-tab rearrangement remounted viewers");

    await start(header(b));
    await move(tab(dest));
    await page.locator(".pane-drag-preview").waitFor();
    assert.equal(
      (await view()).active_window_id,
      source,
      "hover changed the shared tab",
    );
    // Cross the gap between the tab bar and workspace slowly, as a user does.
    const [tabX, tabY] = await point(tab(dest));
    const top = (await page.locator("#workspace").boundingBox())!.y;
    for (let y = tabY; y <= top + 40; y += 4) await page.mouse.move(tabX, y);
    assert(
      await page.locator(".pane-drag-preview").isVisible(),
      "leaving the tab bar dropped the preview",
    );
    await move(page.locator("#workspace"), 0.05, 0.5);
    await page.locator(".pane-drag-highlight").waitFor();
    await page.mouse.up();
    await tab(dest).and(page.locator('[aria-current="true"]')).waitFor();
    await other
      .locator(`[data-window="${dest}"][aria-current="true"]`)
      .waitFor();
    assert.deepEqual(order(await view(), dest), [b, d]);
    assert.deepEqual(order(await view(), source), [a]);

    await palette();
    await choice("Move Pane to Tab…").click();
    await page.locator("#chooser-filter").fill("Source");
    await page.locator("#chooser-filter").press("Enter");
    await tab(source).and(page.locator('[aria-current="true"]')).waitFor();
    assert.deepEqual(order(await view(), source), [a, b]);
    await pane(b).locator(".webterm-terminal.-connected").waitFor();

    // Direct pane-header "Move pane to tab" button moves to an existing tab or
    // promotes into a newly named tab without opening the command palette.
    await pane(b)
      .getByRole("button", { name: "Move pane to tab", exact: true })
      .click();
    await choice("Destination").click();
    await tab(dest).and(page.locator('[aria-current="true"]')).waitFor();
    assert.deepEqual(order(await view(), dest), [d, b]);
    await pane(b).locator(".webterm-terminal.-connected").waitFor();

    await pane(b)
      .getByRole("button", { name: "Move pane to tab", exact: true })
      .click();
    await page.locator("#chooser-filter").fill("Named Tab");
    await choice("Move to new tab “Named Tab”").click();
    await page.waitForFunction(
      () => document.querySelectorAll(".window-tab").length === 3,
    );
    const namedView = await view();
    const namedTab = namedView.windows.find((w) => w.label === "Named Tab");
    assert(namedTab, "Move to new tab did not apply custom tab name");
    assert.deepEqual(order(namedView, namedTab.window_id), [b]);

    await pane(b)
      .getByRole("button", { name: "Move pane to tab", exact: true })
      .click();
    await choice("Source").click();
    await tab(source).and(page.locator('[aria-current="true"]')).waitFor();
    assert.deepEqual(order(await view(), source), [a, b]);
    await pane(b).locator(".webterm-terminal.-connected").waitFor();

    previous = posts;
    await start(header(b));
    await move(pane(a), 0.5, 0.95);
    await page.locator(".pane-drag-highlight").waitFor();
    await action({ op: "rename", session, label: "Updated from elsewhere" });
    await page
      .locator("#session-label")
      .filter({ hasText: "Updated from elsewhere" })
      .waitFor();
    await page.mouse.up();
    assert.equal(posts, previous, "stale drag sent a mutation");
    assert.deepEqual(order(await view(), source), [a, b]);

    await start(header(b));
    await move(tab(source), 0.02, 0.5);
    await page.locator('[data-pane-drop="before"]').waitFor();
    await page.mouse.up();
    await page.waitForFunction(
      () => document.querySelectorAll(".window-tab").length === 3,
    );
    const promoted = await view();
    const newTab = promoted.active_window_id;
    assert.deepEqual(
      promoted.windows.map((w) => w.window_id),
      [newTab, source, dest],
    );
    assert.deepEqual(order(promoted, newTab), [b]);
    await palette();
    await choice("Move Pane to New Tab").click();
    await tab(newTab).waitFor({ state: "detached" });
    const appended = await view();
    assert.deepEqual(
      appended.windows.map((w) => w.window_id),
      [source, dest, appended.active_window_id],
    );
    assert.deepEqual(order(appended, appended.active_window_id), [b]);
    await pane(b).locator(".webterm-terminal.-connected").waitFor();
    await header(b).click();
    await page.keyboard.insertText(
      "printf '\\033]0;STILL-%s\\007' \"$move_state\"",
    );
    await page.keyboard.press("Enter");
    await pane(b)
      .locator(".pane-label")
      .filter({ hasText: "STILL-ALIVE" })
      .waitFor();
    console.log(
      `${browser.browserType().name()}: directional swap, palette move, header and Command drag, hover, cancellation, stale state and new-tab promotion passed.`,
    );
  } finally {
    await watch.close();
    await main.close();
    await action({ op: "destroy", session });
  }
}
