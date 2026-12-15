import { describe, expect, it } from "vitest";
import type { PlacedItem } from "../shared/types";
import { supportSurfaces, surfaceAt, surfaceName, surfacesFor } from "./geometry";

// A pedestal desk as a design-crew agent built it: a top slab with a thin writing pad let into it, 4 mm proud.
const DESK: Pick<PlacedItem, "dims" | "parts" | "rotationY"> = {
  dims: { w: 1, h: 0.76, d: 0.55 },
  rotationY: -Math.PI / 2,
  parts: [
    { kind: "box", center: { x: 0, y: 0.96, z: 0 }, size: { x: 1, y: 0.07, z: 1 } },
    { kind: "box", center: { x: 0, y: 0.995, z: 0.02 }, size: { x: 0.8, y: 0.01, z: 0.8 } },
    { kind: "box", center: { x: -0.34, y: 0.46, z: 0 }, size: { x: 0.3, y: 0.92, z: 0.94 } },
    { kind: "box", center: { x: 0.34, y: 0.46, z: 0 }, size: { x: 0.3, y: 0.92, z: 0.94 } },
  ],
};
const LAMP = { dims: { w: 0.2, h: 0.4, d: 0.3 } };

describe("a top made of parts a few millimeters apart in height", () => {
  it("is one surface at the height of its highest part", () => {
    const top = supportSurfaces(DESK).find((sf) => sf.kind === "top");
    expect(top?.y).toBeCloseTo(0.76, 4);
  });

  it("stays separate steps when each part is a little higher than the last", () => {
    // Three shelves side by side, each 8 mm higher than the one before: the first and last are 16 mm apart.
    const step = (x: number, top: number) => ({ kind: "box" as const, center: { x, y: top - 0.05, z: 0 }, size: { x: 0.3, y: 0.1, z: 1 } });
    const steps = { dims: { w: 1, h: 1, d: 0.5 }, parts: [step(-0.34, 0.5), step(0, 0.508), step(0.34, 0.516)] };
    const levels = supportSurfaces(steps).filter((sf) => sf.kind !== "under");
    expect(levels.map((sf) => Math.round(sf.y * 1000)).sort()).toEqual([508, 516]);
    // The same shelves listed middle one first: still two levels, none spanning more than a centimeter.
    const shuffled = { ...steps, parts: [steps.parts[1], steps.parts[0], steps.parts[2]] };
    expect(supportSurfaces(shuffled).filter((sf) => sf.kind !== "under").map((sf) => Math.round(sf.y * 1000)).sort()).toEqual([508, 516]);
  });

  it("finds each of two levels 8 mm apart by its own height, in either order of parts", () => {
    const step = (x: number, top: number) => ({ kind: "box" as const, center: { x, y: top - 0.05, z: 0 }, size: { x: 0.3, y: 0.1, z: 1 } });
    const parts = [step(-0.34, 0.5), step(0, 0.508), step(0.34, 0.516)];
    for (const steps of [{ dims: { w: 1, h: 1, d: 0.5 }, parts }, { dims: { w: 1, h: 1, d: 0.5 }, parts: [parts[1], parts[0], parts[2]] }]) {
      expect(surfaceAt(steps, 0.508)?.y).toBeCloseTo(0.508, 6);
      expect(surfaceAt(steps, 0.516)?.y).toBeCloseTo(0.516, 6);
      expect(surfaceName(steps, 0.508)).not.toBe(surfaceName(steps, 0.516));
    }
  });

  it("takes a lamp: the pad on the desk top is the top, not something standing on it", () => {
    expect(surfacesFor(LAMP, DESK, DESK.rotationY).map((sf) => sf.kind)).toContain("top");
  });
});
