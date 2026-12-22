import {
  chromium,
  firefox,
  webkit,
  type Page,
} from "../web/node_modules/playwright";
import { mkdtemp, rm } from "node:fs/promises";
import { join, resolve } from "node:path";

/** Synthetic Safari viewport events; not a claim of physical iPad validation. */
export async function checkViewport(page: Page) {
  const assert = (value: unknown, message: string) => {
    if (!value) throw new Error(message);
  };
  await page.locator(".webterm-terminal").first().click();
  assert(
    await page.locator("[data-mobile-keyboard-input]").evaluate((input) => {
      const event = new KeyboardEvent("keydown", {
        key: "Backspace",
        code: "Backspace",
        bubbles: true,
        cancelable: true,
      });
      input.dispatchEvent(event);
      return event.defaultPrevented;
    }),
    "mobile Backspace keydown was not handled by the shared input",
  );
  await page.evaluate(() => {
    const viewport = window.visualViewport!;
    if (!viewport) throw new Error("VisualViewport unavailable");
    const properties = [
      "offsetLeft",
      "offsetTop",
      "width",
      "height",
      "scale",
    ] as const;
    const originals = Object.fromEntries(
      properties.map((key) => [
        key,
        Object.getOwnPropertyDescriptor(viewport, key),
      ]),
    );
    const input = document.querySelector("[data-mobile-keyboard-input]");
    if (!input) throw new Error("Shared mobile input missing");
    (window as any).__viewportCheck = { viewport, originals, input };
  });
  try {
    for (const metrics of [
      { offsetLeft: 0, offsetTop: 64, width: 800, height: 700, scale: 1 }, // accessory/indicator pan
      { offsetLeft: 0, offsetTop: 120, width: 800, height: 700, scale: 1 }, // pan without any resize
      { offsetLeft: 0, offsetTop: 0, width: 800, height: 420, scale: 1 }, // docked keyboard
      { offsetLeft: 0, offsetTop: 120, width: 800, height: 520, scale: 1 },
    ]) {
      await page.evaluate((metrics) => {
        const viewport = (window as any).__viewportCheck.viewport;
        for (const [key, value] of Object.entries(metrics))
          Object.defineProperty(viewport, key, { configurable: true, value });
        viewport.dispatchEvent(new Event("resize"));
        viewport.dispatchEvent(new Event("scroll"));
      }, metrics);
      await page.evaluate(
        () =>
          new Promise<void>((resolve) =>
            requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
          ),
      );
      const geometry = await page.evaluate(() => {
        const input = document.querySelector(
          "[data-mobile-keyboard-input]",
        ) as HTMLTextAreaElement;
        const body = document.body.getBoundingClientRect();
        const caret = input.getBoundingClientRect();
        const canvas = document
          .querySelector(".webterm-terminal canvas")!
          .getBoundingClientRect();
        const keybarEl = document.querySelector(
          ".mobile-keybar",
        ) as HTMLElement | null;
        const keybar = keybarEl?.getBoundingClientRect();
        const dragEl = document.querySelector(
          ".mobile-keybar .keybar-drag",
        ) as HTMLElement | null;
        const buttonEl = document.querySelector(
          ".mobile-keybar button",
        ) as HTMLElement | null;
        return {
          bodyTop: body.top,
          bodyHeight: body.height,
          caretTop: caret.top,
          caretBottom: caret.bottom,
          canvasTop: canvas.top,
          canvasBottom: canvas.bottom,
          keybarTop: keybar?.top ?? -1,
          keybarBottom: keybar?.bottom ?? -1,
          keybarLeft: keybar?.left ?? -1,
          keybarRight: keybar?.right ?? -1,
          keybarTouchAction: keybarEl
            ? getComputedStyle(keybarEl).touchAction
            : "",
          buttonTouchAction: buttonEl
            ? getComputedStyle(buttonEl).touchAction
            : "",
          dragTouchAction: dragEl ? getComputedStyle(dragEl).touchAction : "",
          dragTag: dragEl?.tagName ?? "",
          fixed: getComputedStyle(document.body).position,
          inputs: document.querySelectorAll("[data-mobile-keyboard-input]")
            .length,
          same: input === (window as any).__viewportCheck.input,
          focused: document.activeElement === input,
          wrap: input.wrap,
          padding: getComputedStyle(input).paddingTop,
        };
      });
      assert(
        geometry.fixed === "fixed" &&
          Math.abs(geometry.bodyTop - metrics.offsetTop) < 1,
        "workspace top does not follow visual viewport pan",
      );
      assert(
        Math.abs(geometry.bodyHeight - metrics.height) < 1,
        "workspace does not fit visible keyboard viewport",
      );
      assert(
        geometry.caretTop >= metrics.offsetTop &&
          geometry.caretBottom <= metrics.offsetTop + metrics.height,
        "native caret extends outside visible viewport",
      );
      assert(
        geometry.caretTop >= geometry.canvasTop &&
          geometry.caretBottom <= geometry.canvasBottom,
        "viewport pan detached the shared input from its pane",
      );
      assert(
        geometry.keybarTop >= metrics.offsetTop &&
          geometry.keybarBottom <= metrics.offsetTop + metrics.height &&
          geometry.keybarLeft >= metrics.offsetLeft &&
          geometry.keybarRight <= metrics.offsetLeft + metrics.width,
        "mobile keybar extends outside visible keyboard viewport",
      );
      assert(
        geometry.keybarTouchAction === "none" &&
          geometry.buttonTouchAction === "none" &&
          geometry.dragTouchAction === "none" &&
          geometry.dragTag !== "BUTTON",
        "mobile keybar controls must disable touch-action slop",
      );
      assert(
        geometry.inputs === 1 && geometry.same && geometry.focused,
        "viewport changes replaced or blurred the shared input",
      );
      assert(
        geometry.wrap === "off" && geometry.padding === "0px",
        "native input can create an overflowing caret box",
      );
    }
    // Verify intra-bar drag without leaving the helper, whole-bar threshold drag
    // starting on a button without firing it, tap toggle, and zero-jump drag
    // while visualViewport is panned/resized.
    await page.evaluate(() => {
      const viewport = (window as any).__viewportCheck.viewport;
      for (const [key, value] of Object.entries({
        offsetLeft: 0,
        offsetTop: 80,
        width: 800,
        height: 480,
        scale: 1,
      })) {
        Object.defineProperty(viewport, key, { configurable: true, value });
      }
      viewport.dispatchEvent(new Event("resize"));
      viewport.dispatchEvent(new Event("scroll"));
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );

    const dragGrip = page.locator(".mobile-keybar .keybar-drag");
    const keybar = page.locator(".mobile-keybar");
    const ctrlBtn = page.locator('.mobile-keybar [data-modifier="ctrl"]');

    const beforeSmallDrag = await keybar.boundingBox();
    const gripBox = await dragGrip.boundingBox();
    assert(beforeSmallDrag && gripBox, "mobile keybar grip missing");
    const gx = gripBox!.x + gripBox!.width / 2;
    const gy = gripBox!.y + gripBox!.height / 2;
    await page.mouse.move(gx, gy);
    await page.mouse.down();
    // Move by only (-10, -8), staying completely inside the grip/helper.
    await page.mouse.move(gx - 10, gy - 8, { steps: 3 });
    const duringSmallDrag = await keybar.boundingBox();
    await page.mouse.up();
    assert(
      duringSmallDrag &&
        Math.abs(duringSmallDrag.x - (beforeSmallDrag!.x - 10)) <= 2 &&
        Math.abs(duringSmallDrag.y - (beforeSmallDrag!.y - 8)) <= 2,
      `intra-bar drag did not move 1:1 with pointer (before=${JSON.stringify(beforeSmallDrag)}, during=${JSON.stringify(duringSmallDrag)})`,
    );

    // Drag starting directly on a button (>6px) moves the bar without toggling the button.
    const beforeBtnDrag = await keybar.boundingBox();
    const ctrlBox = await ctrlBtn.boundingBox();
    assert(beforeBtnDrag && ctrlBox, "ctrl button missing");
    const cx = ctrlBox!.x + ctrlBox!.width / 2;
    const cy = ctrlBox!.y + ctrlBox!.height / 2;
    await page.mouse.move(cx, cy);
    await page.mouse.down();
    await page.mouse.move(cx - 36, cy - 24, { steps: 5 });
    await page.mouse.up();
    const afterBtnDrag = await keybar.boundingBox();
    const ctrlActiveAfterDrag = await ctrlBtn.evaluate((el) =>
      el.classList.contains("active"),
    );
    assert(
      afterBtnDrag &&
        Math.abs(afterBtnDrag.x - (beforeBtnDrag!.x - 36)) <= 2 &&
        Math.abs(afterBtnDrag.y - (beforeBtnDrag!.y - 24)) <= 2,
      "dragging from a keybar button did not move the helper",
    );
    assert(
      !ctrlActiveAfterDrag,
      "dragging across a keybar button unexpectedly activated the modifier",
    );

    // Tapping a button without dragging still activates/deactivates it and keeps input focused.
    const tapBox = await ctrlBtn.boundingBox();
    assert(tapBox, "ctrl button box missing after drag");
    await page.mouse.click(
      tapBox!.x + tapBox!.width / 2,
      tapBox!.y + tapBox!.height / 2,
    );
    assert(
      await ctrlBtn.evaluate((el) => el.classList.contains("active")),
      "tapping Ctrl button did not toggle modifier active",
    );
    await page.mouse.click(
      tapBox!.x + tapBox!.width / 2,
      tapBox!.y + tapBox!.height / 2,
    );
    assert(
      await page.evaluate(() => {
        const ctrl = document.querySelector(
          '.mobile-keybar [data-modifier="ctrl"]',
        )!;
        const input = document.querySelector("[data-mobile-keyboard-input]");
        return (
          !ctrl.classList.contains("active") && document.activeElement === input
        );
      }),
      "second Ctrl tap did not clear modifier or lost shared input focus",
    );

    // In Chromium, also exercise the native browser touch recognizer via CDP
    // Input.dispatchTouchEvent (pointerType === "touch" + touchmove) for both
    // a tiny 8px intra-bar drag and a button-origin drag.
    let cdp: Awaited<
      ReturnType<ReturnType<Page["context"]>["newCDPSession"]>
    > | null = null;
    try {
      cdp = await page.context().newCDPSession(page);
    } catch {
      cdp = null;
    }
    if (cdp) {
      try {
        const beforeTouch = await keybar.boundingBox();
        const curGrip = await dragGrip.boundingBox();
        assert(beforeTouch && curGrip, "touch drag grip missing");
        const tx = Math.round(curGrip!.x + curGrip!.width / 2);
        const ty = Math.round(curGrip!.y + curGrip!.height / 2);
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: tx, y: ty, id: 1, radiusX: 4, radiusY: 4 }],
        });
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            { x: tx - 8, y: ty - 6, id: 1, radiusX: 4, radiusY: 4 },
          ],
        });
        const midTouch = await keybar.boundingBox();
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        assert(
          midTouch &&
            Math.abs(midTouch.x - (beforeTouch!.x - 8)) <= 2 &&
            Math.abs(midTouch.y - (beforeTouch!.y - 6)) <= 2,
          `native touchMove inside helper did not move 1:1 (before=${JSON.stringify(beforeTouch)}, mid=${JSON.stringify(midTouch)})`,
        );

        const beforeBtnTouch = await keybar.boundingBox();
        const curCtrl = await ctrlBtn.boundingBox();
        assert(beforeBtnTouch && curCtrl, "touch ctrl button missing");
        const bx = Math.round(curCtrl!.x + curCtrl!.width / 2);
        const by = Math.round(curCtrl!.y + curCtrl!.height / 2);
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchStart",
          touchPoints: [{ x: bx, y: by, id: 2, radiusX: 4, radiusY: 4 }],
        });
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchMove",
          touchPoints: [
            { x: bx + 20, y: by + 16, id: 2, radiusX: 4, radiusY: 4 },
          ],
        });
        await cdp.send("Input.dispatchTouchEvent", {
          type: "touchEnd",
          touchPoints: [],
        });
        const afterBtnTouch = await keybar.boundingBox();
        assert(
          afterBtnTouch &&
            Math.abs(afterBtnTouch.x - (beforeBtnTouch!.x + 20)) <= 2 &&
            Math.abs(afterBtnTouch.y - (beforeBtnTouch!.y + 16)) <= 2,
          "native touch drag starting on button did not move helper",
        );
        assert(
          !(await ctrlBtn.evaluate((el) => el.classList.contains("active"))),
          "native touch drag starting on button toggled modifier",
        );
      } finally {
        await cdp.detach().catch(() => {});
      }
    }

    await page.evaluate(() => {
      const viewport = (window as any).__viewportCheck.viewport;
      Object.defineProperty(viewport, "scale", {
        configurable: true,
        value: 2,
      });
      viewport.dispatchEvent(new Event("resize"));
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
    assert(
      await page.evaluate(
        () =>
          document.body.getBoundingClientRect().top === 0 &&
          Math.abs(
            document.body.getBoundingClientRect().height - window.innerHeight,
          ) < 1,
      ),
      "pinch zoom was treated as a keyboard resize",
    );
    console.log(
      "Viewport browser checks passed: accessory pan, docked keyboard, keybar touch-drag, full caret bounds, shared focus and pinch-zoom policy. Physical iPhone/iPad validation remains required.",
    );
  } finally {
    await page.evaluate(() => {
      const state = (window as any).__viewportCheck;
      for (const [key, descriptor] of Object.entries(state.originals)) {
        if (descriptor)
          Object.defineProperty(
            state.viewport,
            key,
            descriptor as PropertyDescriptor,
          );
        else delete state.viewport[key];
      }
      state.viewport.dispatchEvent(new Event("resize"));
      state.viewport.dispatchEvent(new Event("scroll"));
      delete (window as any).__viewportCheck;
    });
    await page.evaluate(
      () =>
        new Promise<void>((resolve) =>
          requestAnimationFrame(() => requestAnimationFrame(() => resolve())),
        ),
    );
  }
}

if (import.meta.main) {
  const scratch = await mkdtemp("/tmp/rexweb-viewport-browser.");
  const server = Bun.spawn(
    [
      resolve("bin/rexweb"),
      "-mode",
      "web",
      "-listen",
      "127.0.0.1:0",
      "-session-socket",
      join(scratch, "run/session.sock"),
      "-workspace",
      join(scratch, "work"),
    ],
    { stdout: "pipe", stderr: "pipe" },
  );
  let logs = "";
  void (async () => {
    for await (const chunk of server.stderr)
      logs += new TextDecoder().decode(chunk);
  })();
  let browser;
  try {
    for (let i = 0; i < 100 && !logs.includes("Ready:"); i++) {
      if (server.exitCode !== null) throw new Error(logs);
      await Bun.sleep(50);
    }
    const address = logs.match(/Web listener at (\S+)/)?.[1];
    if (!address) throw new Error("Viewport fixture not ready: " + logs);
    const type = ({ chromium, firefox, webkit } as const)[
      (process.env.VIEWPORT_BROWSER as "chromium" | "firefox" | "webkit") ||
        "chromium"
    ];
    if (!type) throw new Error("Unknown VIEWPORT_BROWSER");
    browser = await type.launch();
    const page = await browser.newPage({
      hasTouch: true,
      viewport: { width: 800, height: 900 },
      userAgent:
        "Mozilla/5.0 (iPad; CPU OS 17_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/17.0 Mobile/15E148 Safari/604.1",
    });
    const errors: string[] = [];
    page.on("pageerror", (error) => errors.push(String(error)));
    await page.goto("http://" + address);
    await page.waitForSelector(".webterm-terminal.-connected");
    await checkViewport(page);
    if (errors.length) throw new Error(errors.join("\n"));
  } finally {
    await browser?.close();
    server.kill();
    await server.exited;
    await rm(scratch, { recursive: true, force: true });
  }
}
