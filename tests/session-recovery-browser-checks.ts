import assert from "node:assert/strict";
import type { Page, Route } from "../web/node_modules/playwright";
import type { WorkspaceSnapshot } from "../web/src/workspace-state";

export async function checkSessionRecovery(page: Page, origin: string) {
  const headers = { Origin: origin, "Content-Type": "application/json" };
  const action = async (body: object) => {
    const response = await fetch(origin + "/api/action", {
      method: "POST",
      headers,
      body: JSON.stringify(body),
    });
    assert(response.ok, `Fixture action failed: ${response.status}`);
    return response.json();
  };
  const {
    session_id: session,
    initial_windows: [first],
  } = await action({
    op: "create",
    label: "Recovery check",
    window_label: "Primary",
  });
  const snapshot = async (id: string): Promise<WorkspaceSnapshot> =>
    (
      await fetch(
        origin + "/api/sessions?" + new URLSearchParams({ session: id }),
      )
    ).json();
  const poll = (url: URL) =>
    url.pathname === "/api/sessions" &&
    url.searchParams.get("session") === session;
  const panes = page.locator(".pane");
  const status = page.locator("#status");
  const url = origin + "/?" + new URLSearchParams({ session });
  try {
    const {
      block_ids: [right],
    } = await action({
      op: "split",
      session,
      block: first.block_ids[0],
      direction: "horizontal",
    });
    await action({ op: "split", session, block: right, direction: "vertical" });
    const { window_id: otherWindow } = await action({
      op: "new-window",
      session,
      window_label: "Other",
    });
    await action({ op: "focus-window", session, window: first.window_id });
    const healthy = await snapshot(session);
    const other = await snapshot("");
    assert.notEqual(
      other.view?.session_id,
      session,
      "Fixture needs a different default session",
    );
    await page.goto(url);
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".webterm-terminal.-connected").length === 3,
    );
    const initialTitle = "Recovery check · Shell";
    await page.waitForFunction(
      (title) => document.title === title,
      initialTitle,
    );
    await page.evaluate(() =>
      Reflect.set(window, "__originalPanes", [
        ...document.querySelectorAll(".pane"),
      ]),
    );

    const badResponses = [
      {
        body: { instance_id: healthy.instance_id, sessions: healthy.sessions },
        message: "Could not verify",
      },
      { body: other, message: "Could not verify" },
      {
        body: {
          ...healthy,
          view: { ...healthy.view, revision: healthy.view!.revision - 1 },
        },
        message: "Could not verify",
      },
      {
        body: {
          ...healthy,
          view: { ...healthy.view, active_window_id: "missing-window" },
        },
        message: "Could not verify",
      },
      {
        body: {
          ...healthy,
          sessions: healthy.sessions.filter(
            (item) => item.session_id !== session,
          ),
          selection: "missing",
          view: null,
        },
        message: "This session is unavailable",
      },
      {
        body: {
          ...healthy,
          instance_id: "different-fixture-instance",
          sessions: [],
          selection: "missing",
          view: null,
        },
        message: "Connected to a different rexweb instance",
      },
    ];
    for (const { body, message } of badResponses) {
      await page.route(poll, (route) => route.fulfill({ json: body }), {
        times: 1,
      });
      await status.filter({ hasText: message }).waitFor();
      assert.equal(
        new URL(page.url()).searchParams.get("session"),
        session,
        "Poll changed the requested session",
      );
      assert.equal(await panes.count(), 3, "Poll replaced the layout");
      assert.equal(
        await page.title(),
        initialTitle,
        "Poll replaced the last confirmed title",
      );
      assert(
        await page.evaluate(() =>
          [...document.querySelectorAll(".pane")].every(
            (pane, i) => pane === Reflect.get(window, "__originalPanes")[i],
          ),
        ),
        "Poll unmounted a live pane",
      );
      assert(
        await page
          .getByRole("button", { name: "Close pane", exact: true })
          .first()
          .isDisabled(),
      );
      await page.waitForFunction(
        () =>
          document.querySelector<HTMLButtonElement>(".pane-actions button")
            ?.disabled === false,
      );
    }

    // A hung read cannot gate polling indefinitely. The next valid read must
    // restore controls without switching or remounting.
    let release!: () => void;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrived!: () => void;
    const request = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    let requests = 0;
    const holdPoll = async (route: Route) => {
      const attempt = ++requests;
      arrived();
      await held;
      try {
        if (attempt === 1) await route.abort();
        else await route.continue();
      } catch {
        /* The browser may have aborted it already. */
      }
    };
    // Hold the next poll too, so a fast recovery cannot hide the timeout
    // status before the browser paints it.
    await page.route(poll, holdPoll);
    try {
      await Promise.race([
        request,
        Bun.sleep(10000).then(() => {
          throw new Error("Poll did not reach the hung request fixture");
        }),
      ]);
      await status
        .filter({ hasText: "Could not verify" })
        .waitFor({ timeout: 10000 });
    } finally {
      release();
      await page.unroute(poll, holdPoll);
    }
    await page.waitForFunction(
      () =>
        document.querySelector<HTMLButtonElement>(".pane-actions button")
          ?.disabled === false,
    );
    assert.equal(await panes.count(), 3);
    for (let i = 0; i < 3; i++) {
      await panes.nth(i).locator(".webterm-terminal.-connected").click();
      await page.keyboard.insertText(`printf '\\033]0;RECOVERED-%s\\007' ${i}`);
      await page.keyboard.press("Enter");
      await panes
        .nth(i)
        .locator(".pane-label")
        .filter({ hasText: `RECOVERED-${i}` })
        .waitFor();
      await page.waitForFunction(
        (title) => document.title === title,
        `Recovery check · RECOVERED-${i}`,
      );
    }
    await panes.first().locator(".pane-label").click();
    await page.waitForFunction(
      () => document.title === "Recovery check · RECOVERED-0",
    );
    await action({ op: "rename", session, label: "🔔 Work" });
    await page.waitForFunction(
      () => document.title === "“🔔 Work” · RECOVERED-0",
    );
    await action({ op: "rename", session, label: "Renamed workspace" });
    await page.waitForFunction(
      () => document.title === "Renamed workspace · RECOVERED-0",
    );

    await action({ op: "focus-window", session, window: otherWindow });
    await page.waitForFunction(
      () => document.title === "Renamed workspace · Shell",
    );
    await page
      .getByRole("button", { name: "Return to Primary", exact: true })
      .click();
    await page.waitForFunction(
      () =>
        document.querySelectorAll(".webterm-terminal.-connected").length === 3,
    );
    await page.waitForFunction(
      () => document.title === "Renamed workspace · RECOVERED-0",
    );
    assert.equal(new URL(page.url()).searchParams.get("session"), session);

    // Let the server accept a mutation, but drop its response. The client
    // must discover the applied layout via GET without retrying the POST.
    let posts = 0;
    const mutation = (target: URL) => target.pathname === "/api/action";
    await page.route(mutation, async (route) => {
      posts++;
      if (posts > 1) return route.continue();
      const response = await route.fetch();
      assert(response.ok(), "Server did not accept the fixture action");
      await route.abort();
    });
    try {
      await page.getByRole("button", { name: "New tab", exact: true }).click();
      await status
        .filter({ hasText: "The last action could not be confirmed" })
        .waitFor();
      await page.waitForFunction(
        () => document.querySelectorAll(".window-tab").length === 3,
      );
      assert.equal((await snapshot(session)).view?.windows.length, 3);
      assert.equal(posts, 1, "Uncertain mutation was replayed");
    } finally {
      await page.unroute(mutation);
    }
    console.log(
      "Session recovery: mismatched, missing, stale and stalled snapshots preserve selection; shared focus is reversible; uncertain POST reconciles once.",
    );
  } finally {
    await page.unroute(poll);
    await action({ op: "destroy", session });
  }
}
