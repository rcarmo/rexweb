import assert from "node:assert/strict";
import type { Browser } from "../web/node_modules/playwright";

export async function checkPaneZoom(browser: Browser, origin: string) {
  const headers = { Origin: origin, "Content-Type": "application/json" };
  const action = async (data: object) => {
    const response = await fetch(origin + "/api/action", {
      method: "POST",
      headers,
      body: JSON.stringify(data),
    });
    assert(response.ok, await response.clone().text());
    return response.json();
  };
  const {
    session_id: session,
    initial_windows: [first],
  } = await action({ op: "create", label: "Zoom check" });
  const a = first.block_ids[0];
  const {
    block_ids: [b],
  } = await action({
    op: "split",
    session,
    block: a,
    direction: "horizontal",
    ratio: 0.37,
  });
  const touch = browser.browserType().name() !== "firefox";
  const main = await browser.newContext({
    viewport: { width: 390, height: 844 },
    hasTouch: touch,
    isMobile: touch,
  });
  const observer = await browser.newContext();
  try {
    const page = await main.newPage();
    const other = await observer.newPage();
    const url = origin + "/?" + new URLSearchParams({ session });
    let sockets = 0;
    page.on("websocket", (ws) => {
      if (new URL(ws.url()).searchParams.get("session") === session) sockets++;
    });
    await page.goto(url);
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".webterm-terminal.-connected").length === 2,
    );
    const source = page.locator(".pane").first();
    const peer = page.locator(".pane").last();
    const cell = peer.locator(".webterm-terminal");
    await cell.click();
    await page.keyboard.insertText(
      "rex_zoom=ALIVE; printf '\\033]0;ZOOM-%s\\007' \"$rex_zoom\"",
    );
    await page.keyboard.press("Enter");
    await peer
      .locator(".pane-label")
      .filter({ hasText: "ZOOM-ALIVE" })
      .waitFor();
    await page.evaluate(() =>
      Reflect.set(window, "__zoomPanes", [
        ...document.querySelectorAll(".pane"),
      ]),
    );
    await other.goto(url);
    await other.locator(".pane").last().waitFor();
    const zoom = peer.getByRole("button", { name: "Zoom Pane", exact: true });
    if (touch) await zoom.tap();
    else await zoom.click();
    await peer
      .getByRole("button", { name: "Restore Pane", exact: true })
      .waitFor();
    await other
      .getByRole("button", { name: "Restore Pane", exact: true })
      .waitFor();
    assert(await source.isHidden(), "Zoom left the sibling visible");
    assert.equal(await page.locator(".divider").count(), 0);
    const fills = () =>
      peer.evaluate((pane) => {
        const a = pane.getBoundingClientRect(),
          b = pane.parentElement!.getBoundingClientRect();
        return (
          Math.abs(a.width - b.width) < 2 && Math.abs(a.height - b.height) < 2
        );
      });
    assert(await fills());
    await page.setViewportSize({ width: 844, height: 390 });
    assert(await fills(), "Zoom did not fit the landscape viewport");
    await cell.click();
    await page.keyboard.insertText(
      "printf '\\033]0;STILL-%s\\007' \"$rex_zoom\"",
    );
    await page.keyboard.press("Enter");
    await peer
      .locator(".pane-label")
      .filter({ hasText: "STILL-ALIVE" })
      .waitFor();
    await page.keyboard.press("Meta+Shift+Enter");
    await source.waitFor();
    await other.locator(".pane").first().waitFor();
    assert.equal(await page.locator(".divider").count(), 1);
    assert(
      await page.evaluate(() =>
        [...document.querySelectorAll(".pane")].every(
          (pane, i) => pane === Reflect.get(window, "__zoomPanes")[i],
        ),
      ),
      "Zoom remounted a terminal",
    );
    const { workspace: moved } = await action({
      op: "move-block",
      session,
      block: b,
      anchor_block: a,
      direction: "vertical",
      side: "before",
      ratio: 0.3,
    });
    assert.equal(
      moved.view.windows[0].layers[0].layout.split.before.block_id,
      b,
    );
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLElement>(".pane.active")?.style.height ===
        "30%",
    );
    await peer
      .locator(".pane-label")
      .filter({ hasText: "STILL-ALIVE" })
      .waitFor();
    assert.equal(sockets, 2, "Layout edits reopened a live viewer");
    console.log(
      `${browser.browserType().name()}: zoom, restore, mobile viewport, shared state and moving a live pane preserved both viewers.`,
    );
  } finally {
    await observer.close();
    await main.close();
    await action({ op: "destroy", session });
  }
}
