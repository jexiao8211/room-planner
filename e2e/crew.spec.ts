import { test, expect, type Page } from "@playwright/test";
import type { CrewTrace } from "../src/shared/crewTypes";
import { openApp, readStored, settleCamera, shot, waitForScene } from "./helpers";

// The design crew end to end in mock mode (CREW-SPEC.md): the API has no Claude subscription there, so "start"
// answers with the bundled recording (server/crew/replays/sample.json) and the browser plays it into the room
// through the same reducer and planner calls a live run uses.

const VERSIONS_KEY = "room-planner-versions-v1";

// With reduced motion the camera does not drift around the room while the crew works, so the screenshots and the
// "nothing sits under the dock" check see the same view every time.
test.use({ contextOptions: { reducedMotion: "reduce" } });

/**
 * Plays the planning at 4× and drops to real time the moment the build phase starts, both from inside the page.
 * The mid-run checks need the designers still at work: at 4× that lasts under three seconds, and a click sent
 * from the test can arrive later than that on a slow machine.
 */
async function skipToBuild(page: Page) {
  // Once the replay is playing (it shows its speed): a speed picked while the recording still loads is not kept.
  await expect(page.locator('[data-testid^="crew-speed-"][aria-pressed="true"]')).toHaveCount(1);
  await page.evaluate(() => {
    const press = (speed: number) => document.querySelector<HTMLElement>(`[data-testid="crew-speed-${speed}"]`)!.click();
    const phase = document.querySelector<HTMLElement>('[data-testid="crew-phase"]')!;
    const watch = new MutationObserver(() => check());
    const check = () => {
      if (phase.dataset.phase !== "build") return false;
      watch.disconnect();
      press(1);
      return true;
    };
    watch.observe(phase, { attributes: true, attributeFilter: ["data-phase"] });
    if (!check()) press(4);
  });
}

/** What the planner holds, as the comparison of "the same room" needs it. */
async function design(page: Page) {
  const { room, items } = await readStored(page);
  return { room, items };
}

test("design crew: a recorded run fills the room while its lanes play, and one undo brings the room back", async ({ page, request }) => {
  const errors: string[] = [];
  page.on("console", (msg) => {
    if (msg.type() === "error") errors.push(msg.text());
  });
  page.on("pageerror", (err) => errors.push(`page error: ${err.message}`));

  await openApp(page);

  // A room of the user's own to come back to: the mock chat adds a desk.
  await page.getByTestId("chat-example").filter({ hasText: "Add a desk against the west wall" }).click();
  await expect(page.locator('[data-testid="chat-message"][data-role="assistant"]').first().getByTestId("chat-action-chip").first()).toHaveAttribute("data-ok", "true");
  const before = await design(page);
  expect(before.items.map((it) => it.name)).toContain("Desk");

  // The recording this server will play, to know what the room must look like at its start and at its end.
  const res = await request.get("/api/crew/replays/sample");
  expect(res.ok()).toBe(true);
  const trace = (await res.json()) as CrewTrace;
  const scenes = trace.events.flatMap((e) => (e.type === "scene" ? [e.scene] : []));
  const finalScene = scenes[scenes.length - 1];
  const laneIds = [...new Set(trace.events.flatMap((e) => (e.type === "agent.started" ? [e.agent.id] : [])))];
  expect(finalScene.items.length).toBeGreaterThan(trace.start.items.length + 5);
  expect(laneIds.length).toBeGreaterThanOrEqual(5);

  // ---- the Crew tab on a server without the subscription: it offers the recording and says why ----
  await page.getByTestId("tab-crew").click();
  await expect(page.getByTestId("tab-crew")).toHaveAttribute("aria-selected", "true");
  await expect(page.getByTestId("crew-start")).toHaveText("Watch a recorded run");
  await expect(page.getByTestId("crew-recorded-note")).toBeVisible();
  await expect(page.getByTestId("crew-dock")).toHaveCount(0);
  // The server also bundles runs recorded from a real crew, offered first: the picker lists them all, and this
  // test plays the scripted one.
  await expect(page.getByTestId("crew-recordings")).toBeVisible();
  await expect(page.getByTestId("crew-recording-live-1-studio")).toBeVisible();
  await page.getByTestId("crew-recording-sample").click();
  // A recording plays its own brief: the form shows it and offers nothing it would ignore.
  await expect(page.getByTestId("crew-brief")).toHaveValue(trace.brief.text);
  await expect(page.getByTestId("crew-brief")).toHaveAttribute("readonly", "");
  await expect(page.getByTestId("crew-recorded-note")).toContainText("The recording has its own brief.");
  await expect(page.getByTestId("crew-example")).toHaveCount(0);
  await expect(page.getByTestId("crew-shop")).toHaveCount(0);
  await page.getByTestId("crew-start").click();

  // ---- the run plays: the dock, its lanes, and the room filling up ----
  const dock = page.getByTestId("crew-dock");
  await expect(dock).toBeVisible();
  await expect(page.getByTestId("crew-mode")).toContainText("Replay");
  // It opens at real time, the speed its story can be read at. (The test then skips the planning at 4×.)
  await expect(page.getByTestId("crew-speed-1")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("crew-lane-lead")).toBeVisible();
  await skipToBuild(page);
  // Both designers work at once, each in a lane of its own.
  await expect(page.getByTestId("crew-phase")).toHaveAttribute("data-phase", "build");
  await expect(page.getByTestId("crew-speed-1")).toHaveAttribute("aria-pressed", "true");
  await expect(page.getByTestId("crew-lane-designer-1")).toBeVisible();
  await expect(page.getByTestId("crew-lane-designer-2")).toBeVisible();
  await expect(page.getByTestId("crew-minimap")).toBeVisible();
  // The recording brings its own room; the crew's furniture then arrives in it, item by item.
  // (Seven more: by then both designers have furniture standing, so the picture shows the two of them at work.)
  await expect.poll(async () => (await readStored(page)).items.length, { intervals: [100], timeout: 30_000 }).toBeGreaterThanOrEqual(trace.start.items.length + 7);
  await expect(page.getByTestId("crew-lane-designer-1").locator(".chat-chip").first()).toBeVisible();
  await expect(page.getByTestId("crew-lane-designer-2").locator(".chat-chip").first()).toBeVisible();
  await expect(page.getByTestId("crew-lane-designer-2")).toHaveAttribute("data-status", "working");
  await shot(page, "crew-running.png");

  // The rest at 16×.
  await page.getByTestId("crew-speed-16").click();
  await expect(page.getByTestId("crew-speed-16")).toHaveAttribute("aria-pressed", "true");

  // ---- the end: every lane done, the result card, the recording's final room in the planner ----
  const result = page.getByTestId("crew-result");
  await expect(result).toBeVisible({ timeout: 45_000 });
  await expect(result).toHaveAttribute("data-status", "done");
  await expect(result).toContainText("items added");
  await expect(page.getByTestId("crew-phase").locator('[data-step="done"]')).toHaveAttribute("data-state", "done");
  for (const id of laneIds) await expect(page.getByTestId(`crew-lane-${id}`)).toHaveAttribute("data-status", "done");
  await expect(page.locator('[data-testid^="crew-lane-"]')).toHaveCount(laneIds.length);
  await expect(page.getByTestId("crew-checks")).toContainText("all clear");
  // The dock's header: the last check passed, and what the run cost (example figures in the scripted sample).
  await expect(page.getByTestId("crew-finding")).toHaveAttribute("data-state", "clear");
  await expect(page.getByTestId("crew-cost")).toBeVisible();
  const after = await design(page);
  expect(after.items.map((it) => it.id).sort()).toEqual(finalScene.items.map((it) => it.id).sort());
  expect(after.items.some((it) => it.product != null)).toBe(true);
  expect(after.room.width).toBe(trace.start.room.width);
  // The design the run replaced was kept as a version before the first change.
  const versions = await page.evaluate((key) => (JSON.parse(localStorage.getItem(key) ?? '{"versions":[]}') as { versions: Array<{ name: string }> }).versions.map((v) => v.name), VERSIONS_KEY);
  expect(versions).toContain("Before design crew");
  await settleCamera(page);
  // The view ends where the dock begins: no piece of furniture is drawn behind it.
  const dockTop = (await dock.boundingBox())!.y;
  const lowest = await page.evaluate(
    (ids) => Math.max(...ids.map((id) => (window as unknown as { __plannerDebug: { itemScreenPosition: (id: string) => { x: number; y: number } | null } }).__plannerDebug.itemScreenPosition(id)?.y ?? 0)),
    after.items.map((it) => it.id),
  );
  expect(lowest).toBeGreaterThan(0);
  expect(lowest).toBeLessThan(dockTop);
  await shot(page, "crew-done.png");

  // ---- "Undo the whole run": the user's own room is back ----
  await page.getByTestId("crew-undo").click();
  await expect.poll(() => design(page)).toEqual(before);
  await expect(page.getByTestId("crew-undo")).toBeDisabled();
  await expect(result).toContainText("Run undone");
  await expect(result).toContainText("The room is back to how it was before the run.");
  await expect(dock.locator(".crew-end")).toHaveText("Undone");

  // ...and the run was exactly one step of the planner's own undo: one redo is the finished room, one undo the start.
  await page.getByTestId("redo-btn").click();
  await expect.poll(async () => (await design(page)).items.length).toBe(finalScene.items.length);
  await expect(page.getByTestId("crew-undo")).toBeEnabled();
  await page.getByTestId("undo-btn").click();
  await expect.poll(() => design(page)).toEqual(before);

  expect(errors, "no console errors during the run").toEqual([]);
});

test("design crew: a toolbar undo or a reload in the middle of a run does not cost the visitor their room", async ({ page }) => {
  await openApp(page);
  await page.getByTestId("chat-example").filter({ hasText: "Add a desk against the west wall" }).click();
  await expect(page.locator('[data-testid="chat-message"][data-role="assistant"]').first().getByTestId("chat-action-chip").first()).toHaveAttribute("data-ok", "true");
  const before = await design(page);
  const midRun = async () => {
    await page.getByTestId("tab-crew").click();
    await page.getByTestId("crew-start").click();
    await skipToBuild(page);
    await expect(page.getByTestId("crew-phase")).toHaveAttribute("data-phase", "build");
    await expect.poll(async () => (await readStored(page)).items.length, { intervals: [100], timeout: 30_000 }).toBeGreaterThanOrEqual(4);
  };

  // ---- the toolbar's own undo, pressed while the crew works ----
  await midRun();
  await page.getByTestId("undo-btn").click();
  await page.getByTestId("crew-speed-16").click();
  const result = page.getByTestId("crew-result");
  await expect(result).toBeVisible({ timeout: 45_000 });
  // The finished room is in the planner, the card says so, and the run is still one undo away from the visitor's room.
  expect((await readStored(page)).items.length).toBeGreaterThan(10);
  await expect(result).toContainText("The room is ready");
  await expect(page.getByTestId("crew-undo")).toBeEnabled();
  await page.getByTestId("crew-undo").click();
  await expect.poll(() => design(page)).toEqual(before);
  // The next replay opens at the speed last picked: back to real time, so its planning is not over before the test looks.
  await page.getByTestId("crew-speed-1").click();
  await page.getByTestId("crew-new").click();

  // ---- a reload while a recording plays: the visitor's own room opens, not a half-built copy of the recording's ----
  await midRun();
  await page.reload();
  await waitForScene(page);
  expect(await design(page)).toEqual(before);
  await page.getByTestId("tab-crew").click();
  await expect(page.getByTestId("crew-start")).toBeVisible();
  await expect(page.getByTestId("crew-interrupted")).toHaveCount(0);
  await expect(page.getByTestId("crew-dock")).toHaveCount(0);
});
