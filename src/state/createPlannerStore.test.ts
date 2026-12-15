import { afterAll, beforeAll, describe, expect, it, vi } from "vitest";
import type { PlacedItem, Room } from "../shared/types";
import { defaultRoom, fullPart } from "../lib/presets";

// A storage that records every write: a store without persistence must never touch it.
const writes: string[] = [];
const storage = {
  getItem: () => null,
  setItem: (key: string) => void writes.push(key),
  removeItem: () => undefined,
};

type StoreModule = typeof import("./store");
let mod: StoreModule;

beforeAll(async () => {
  vi.stubGlobal("localStorage", storage);
  mod = await import("./store");
});

afterAll(() => {
  vi.unstubAllGlobals();
});

const ROOM: Room = { ...defaultRoom(), name: "Headless", width: 5, depth: 4 };
const CHAIR: PlacedItem = {
  id: "chair_1",
  name: "Chair",
  position: { x: 1, y: 0, z: 1 },
  rotationY: 0,
  dims: { w: 0.5, h: 0.9, d: 0.5 },
  color: "#777777",
  mount: "floor",
  parts: [fullPart("box")],
  origin: "existing",
};

describe("createPlannerStore", () => {
  it("starts from the given plan as it is: same objects, no undo step, nothing selected", () => {
    const items = [CHAIR];
    const store = mod.createPlannerStore({ room: ROOM, items, units: "metric" });
    const s = store.getState();
    expect(s.room).toBe(ROOM);
    expect(s.items).toBe(items);
    expect(s.units).toBe("metric");
    expect(s.past).toEqual([]);
    expect(s.future).toEqual([]);
    expect(s.selectedId).toBeNull();
  });

  it("defaults to the planner's own starting state", () => {
    const s = mod.createPlannerStore().getState();
    expect(s.room).toEqual(defaultRoom());
    expect(s.items).toEqual([]);
    expect(s.units).toBe("imperial");
  });

  it("has the planner's actions, with undo", () => {
    const store = mod.createPlannerStore({ room: ROOM, items: [CHAIR] });
    const id = store.getState().addItem({ name: "Box", dims: { w: 0.5, h: 0.5, d: 0.5 }, mount: "floor", color: "#8aa1b1", parts: [fullPart("box")], origin: "shape" });
    expect(store.getState().items.map((it) => it.id)).toEqual(["chair_1", id]);
    store.getState().updateItem("chair_1", { position: { x: 99, y: 0, z: 0 } });
    expect(store.getState().items[0].position.x).toBe(2.25); // kept inside the 5 m wide room
    store.getState().undo();
    store.getState().undo();
    expect(store.getState().items).toEqual([CHAIR]);
  });

  it("is independent of usePlanner and of other headless stores, and never persists", () => {
    const before = mod.usePlanner.getState().items;
    writes.length = 0;
    const a = mod.createPlannerStore({ room: ROOM, items: [] });
    const b = mod.createPlannerStore({ room: ROOM, items: [] });
    a.getState().addItem({ name: "Box", dims: { w: 0.5, h: 0.5, d: 0.5 }, mount: "floor", color: "#8aa1b1", parts: [fullPart("box")], origin: "shape" });
    expect(a.getState().items).toHaveLength(1);
    expect(b.getState().items).toHaveLength(0);
    expect(mod.usePlanner.getState().items).toBe(before);
    expect(writes).toEqual([]);
    // usePlanner itself still persists under its key.
    mod.usePlanner.getState().setUnits("metric");
    expect(writes).toContain("room-planner-v1");
  });
});
