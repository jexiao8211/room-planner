// Design crew: a top-down picture of the room for the Crew tab. Walls with their door and window marks, each zone
// tinted in its designer's color, the floor plan's pieces as dashed outlines, every item as a soft outline in its
// own color, and a pulse on whatever an agent just touched. North (z = -depth/2) is up, like the plan the agents
// are given.
import { memo, useMemo, useRef, type CSSProperties } from "react";
import type { CrewPiece, CrewPlan, CrewScene, CrewZone } from "../../shared/crewTypes";
import type { Opening, PlacedItem, Room } from "../../shared/types";
import { LANE_COLORS } from "../../shared/crewLanes";
import { useCrew } from "./crewStore";
import { NEUTRAL_FLASH, shownDraft, shownFloorPlan, type CrewDraft, type Lane } from "./crewReducer";

/** The designers' lane colors in zone order (CREW-SPEC): used until a zone's designer has started. */
export const ZONE_COLORS: readonly string[] = LANE_COLORS.designers;

/** A zone is tinted in the color of the lane that works in it. */
export function zoneColor(zoneId: string, index: number, lanes: readonly Pick<Lane, "agent">[]): string {
  return lanes.find((l) => l.agent.zoneId === zoneId)?.agent.color ?? ZONE_COLORS[index % ZONE_COLORS.length];
}

/**
 * One color per zone of the plan (or of a draft of it), as a string a store selector can return without
 * re-rendering on every event.
 */
export function zoneColorKey(plan: Pick<CrewPlan, "zones"> | null, lanes: readonly Pick<Lane, "agent">[]): string {
  return (plan?.zones ?? []).map((z, i) => zoneColor(z.id, i, lanes)).join(",");
}

/** A floor plan the code checks still complain about. Red: orange is a designer's lane color. */
export const DRAFT_PROBLEM_COLOR = "#d1435b";

/**
 * The one color all the pieces of a draft are drawn in: its author's lane color, or the problem color while the
 * checks complain. Null when there is no draft (the plan's pieces are drawn in their zones' colors).
 */
export function draftColor(draft: Pick<CrewDraft, "agentId" | "problems"> | null, lanes: readonly Pick<Lane, "agent">[]): string | null {
  if (!draft) return null;
  if (draft.problems.length) return DRAFT_PROBLEM_COLOR;
  return lanes.find((l) => l.agent.id === draft.agentId)?.agent.color ?? NEUTRAL_FLASH;
}

/** Plans come straight off the event stream: draw only the pieces that have a place, a size and a facing. */
const drawablePiece = (p: CrewPiece) => !!p && Number.isFinite(p.x + p.z + p.w + p.d + p.rotationDeg) && p.w > 0 && p.d > 0;

export interface PieceOutline {
  piece: CrewPiece;
  color: string;
}

/**
 * The pieces of a floor plan as they are outlined on the floor (here and in the 3D view), each with its color:
 * `allIn` for every piece (a draft), otherwise the color of the piece's zone (`zoneColors`, in zone order).
 */
export function pieceOutlines(floorPlan: { zones: CrewZone[]; pieces?: CrewPiece[] } | null, zoneColors: readonly string[], allIn: string | null = null): PieceOutline[] {
  const pieces = Array.isArray(floorPlan?.pieces) ? floorPlan.pieces : [];
  const zones = floorPlan?.zones ?? [];
  return pieces.filter(drawablePiece).map((piece) => {
    const i = zones.findIndex((z) => z.id === piece.zoneId);
    return { piece, color: allIn ?? (i < 0 ? NEUTRAL_FLASH : (zoneColors[i] ?? ZONE_COLORS[i % ZONE_COLORS.length])) };
  });
}

// Drawn in pixels (not meters) so strokes and labels keep a readable size whatever the room measures.
const W = 280;
const MAX_H = 236;
const PAD = 12;
const WALL = "#434957";

interface Frame {
  s: number;
  x0: number;
  y0: number;
  w: number;
  d: number;
  h: number;
}

function frameFor(room: Pick<Room, "width" | "depth">): Frame {
  const s = Math.min((W - 2 * PAD) / room.width, (MAX_H - 2 * PAD) / room.depth);
  const w = room.width * s;
  const d = room.depth * s;
  return { s, x0: (W - w) / 2, y0: PAD, w, d, h: d + 2 * PAD };
}

/** A wall opening as a segment a → b on the wall line, with the unit normal pointing into the room. */
function openingSegment(o: Opening, f: Frame): { ax: number; ay: number; bx: number; by: number; nx: number; ny: number } {
  const half = (o.width * f.s) / 2;
  const c = o.offset * f.s; // openings are measured from the wall's west / north end
  switch (o.wall) {
    case "north":
      return { ax: f.x0 + c - half, ay: f.y0, bx: f.x0 + c + half, by: f.y0, nx: 0, ny: 1 };
    case "south":
      return { ax: f.x0 + c - half, ay: f.y0 + f.d, bx: f.x0 + c + half, by: f.y0 + f.d, nx: 0, ny: -1 };
    case "west":
      return { ax: f.x0, ay: f.y0 + c - half, bx: f.x0, by: f.y0 + c + half, nx: 1, ny: 0 };
    default:
      return { ax: f.x0 + f.w, ay: f.y0 + c - half, bx: f.x0 + f.w, by: f.y0 + c + half, nx: -1, ny: 0 };
  }
}

function OpeningMark({ o, f }: { o: Opening; f: Frame }) {
  const g = openingSegment(o, f);
  if (o.kind === "window") {
    return (
      <g>
        <line x1={g.ax} y1={g.ay} x2={g.bx} y2={g.by} stroke="#fff" strokeWidth={4.5} />
        <line x1={g.ax} y1={g.ay} x2={g.bx} y2={g.by} stroke="#7db8e8" strokeWidth={2.5} strokeLinecap="round" />
      </g>
    );
  }
  // A door: a gap in the wall, the open leaf and the arc it swings through.
  const len = Math.hypot(g.bx - g.ax, g.by - g.ay);
  const tx = (g.bx - g.ax) / (len || 1);
  const ty = (g.by - g.ay) / (len || 1);
  const px = g.ax + g.nx * len;
  const py = g.ay + g.ny * len;
  const sweep = g.nx * ty - g.ny * tx > 0 ? 1 : 0;
  return (
    <g>
      <line x1={g.ax} y1={g.ay} x2={g.bx} y2={g.by} stroke="#fff" strokeWidth={4.5} />
      <path d={`M ${px} ${py} A ${len} ${len} 0 0 ${sweep} ${g.bx} ${g.by}`} fill="none" stroke="#9aa1ad" strokeWidth={0.9} strokeDasharray="2 2" />
      <line x1={g.ax} y1={g.ay} x2={px} y2={py} stroke={WALL} strokeWidth={1.4} strokeLinecap="round" />
    </g>
  );
}

/** A darker shade of a hex color, so a pale item still has an outline on a pale floor. */
function shade(hex: string, k = 0.62): string {
  const m = /^#?([0-9a-f]{6})$/i.exec(hex);
  if (!m) return "#6b7280";
  const n = parseInt(m[1], 16);
  const c = (v: number) => Math.round(v * k);
  return `rgb(${c((n >> 16) & 255)}, ${c((n >> 8) & 255)}, ${c(n & 255)})`;
}

/**
 * Where something centered on (x, z) and turned `deg` about the vertical axis sits on the map. Seen from above that
 * turn shows the other way round: a front that points south (down) at 0 points east (right) at 90.
 */
function placeAt(x: number, z: number, deg: number, room: Room, f: Frame): CSSProperties {
  const px = f.x0 + (x + room.width / 2) * f.s;
  const py = f.y0 + (z + room.depth / 2) * f.s;
  return { transform: `translate(${px.toFixed(2)}px, ${py.toFixed(2)}px) rotate(${(-deg).toFixed(2)}deg)` };
}

const placeStyle = (item: PlacedItem, room: Room, f: Frame) => placeAt(item.position.x, item.position.z, (item.rotationY * 180) / Math.PI, room, f);

/** A lamp, a plant, a round table: drawn as a circle. */
const isRound = (item: PlacedItem) =>
  Array.isArray(item.parts) && item.parts.length > 0 && item.parts.every((p) => p.kind !== "box") && Math.abs(item.dims.w - item.dims.d) < 0.3 * Math.max(item.dims.w, item.dims.d);

/** Snapshots come straight off the event stream: draw only what has a place and a size. */
const drawable = (it: PlacedItem) => !!it && !it.hidden && !!it.position && !!it.dims && Number.isFinite(it.position.x + it.position.z + it.dims.w + it.dims.d);

function ItemShape({ item, f, ...paint }: { item: PlacedItem; f: Frame } & React.SVGProps<SVGRectElement & SVGEllipseElement>) {
  const w = Math.max(2, item.dims.w * f.s);
  const d = Math.max(2, item.dims.d * f.s);
  if (isRound(item)) return <ellipse rx={w / 2} ry={d / 2} {...paint} />;
  return <rect x={-w / 2} y={-d / 2} width={w} height={d} rx={Math.min(3, w / 3, d / 3)} {...paint} />;
}

interface MapProps {
  scene: CrewScene;
  /** The plan, or the draft of it the lead is trying. */
  floorPlan: CrewPlan | CrewDraft | null;
  /** zoneColorKey(): one color per zone. */
  zoneColors: string;
  /** draftColor(): set while `floorPlan` is a draft. */
  draftIn: string | null;
  flashes: ReadonlyArray<{ itemId: string; color: string; t: number }>;
}

const MapPicture = memo(function MapPicture({ scene, floorPlan, zoneColors, draftIn, flashes }: MapProps) {
  const { room } = scene;
  const f = useMemo(() => frameFor(room), [room.width, room.depth]);
  const colors = zoneColors ? zoneColors.split(",") : [];
  const zones = floorPlan?.zones ?? [];
  const pieces = pieceOutlines(floorPlan, colors, draftIn);
  // Low things first (a rug under the bed), things on the ceiling last.
  const items = useMemo(
    () =>
      scene.items
        .filter(drawable)
        .sort((a, b) => Number(a.mount === "ceiling") - Number(b.mount === "ceiling") || a.position.y + a.dims.h - (b.position.y + b.dims.h)),
    [scene.items],
  );
  // Only what is touched while this map is on screen pulses: opening the tab mid-run must not replay 40 of them.
  const seen = useRef<Set<string> | null>(null);
  seen.current ??= new Set(flashes.map((x) => `${x.itemId}:${x.t}`));
  const pulses = flashes.filter((x) => !seen.current!.has(`${x.itemId}:${x.t}`));

  return (
    <svg className="crew-map" data-testid="crew-minimap" viewBox={`0 0 ${W} ${f.h}`} role="img" aria-label={`Top view of ${room.name}: ${items.length} items`}>
      <rect x={f.x0} y={f.y0} width={f.w} height={f.d} fill="#fff" />
      <rect x={f.x0} y={f.y0} width={f.w} height={f.d} fill={room.floorColor} fillOpacity={0.22} />
      {zones.map((z, i) => {
        const c = colors[i] ?? ZONE_COLORS[i % ZONE_COLORS.length];
        const x = f.x0 + (z.rect.x1 + room.width / 2) * f.s + 2.5;
        const y = f.y0 + (z.rect.z1 + room.depth / 2) * f.s + 2.5;
        const w = Math.max(0, (z.rect.x2 - z.rect.x1) * f.s - 5);
        const h = Math.max(0, (z.rect.z2 - z.rect.z1) * f.s - 5);
        return <rect key={z.id} className="crew-map-zone" x={x} y={y} width={w} height={h} rx={5} fill={c} fillOpacity={0.14} stroke={c} strokeOpacity={0.55} strokeWidth={1} strokeDasharray="4 3" />;
      })}
      {pieces.map(({ piece: p, color }) => {
        const w = Math.max(2, p.w * f.s);
        const d = Math.max(2, p.d * f.s);
        return (
          <g key={p.id} className="crew-map-piece" style={placeAt(p.x, p.z, p.rotationDeg, room, f)}>
            <title>{p.name}</title>
            <rect x={-w / 2} y={-d / 2} width={w} height={d} fill="none" stroke={color} strokeWidth={1} strokeDasharray="3 2" />
            {/* The front edge, solid and heavier: which way the piece faces. */}
            <line x1={-w / 2} y1={d / 2} x2={w / 2} y2={d / 2} stroke={color} strokeWidth={2.2} strokeLinecap="round" />
          </g>
        );
      })}
      {items.map((it) => (
        <g key={it.id} className="crew-map-item" style={placeStyle(it, room, f)}>
          {it.mount === "ceiling" ? (
            <ItemShape item={it} f={f} fill="none" stroke={shade(it.color)} strokeWidth={1} strokeDasharray="2.5 2" />
          ) : (
            <ItemShape item={it} f={f} fill={it.color} fillOpacity={0.42} stroke={shade(it.color)} strokeWidth={1} />
          )}
        </g>
      ))}
      {pulses.map((p) => {
        const it = items.find((x) => x.id === p.itemId);
        if (!it) return null;
        return (
          <g key={`${p.itemId}:${p.t}`} style={placeStyle(it, room, f)}>
            <ItemShape item={it} f={f} className="crew-map-pulse" fill={p.color} stroke={p.color} strokeWidth={2.5} />
          </g>
        );
      })}
      <rect x={f.x0} y={f.y0} width={f.w} height={f.d} fill="none" stroke={WALL} strokeWidth={3} strokeLinejoin="round" />
      {room.openings.map((o) => (
        <OpeningMark key={o.id} o={o} f={f} />
      ))}
      {zones.map((z, i) => {
        const c = colors[i] ?? ZONE_COLORS[i % ZONE_COLORS.length];
        const x = f.x0 + (z.rect.x1 + room.width / 2) * f.s + 8;
        const y = f.y0 + (z.rect.z1 + room.depth / 2) * f.s + 15;
        return (
          <text key={z.id} className="crew-map-label" x={x} y={y} fill={shade(c, 0.78)}>
            {z.name}
          </text>
        );
      })}
    </svg>
  );
});

/** The room as the crew sees it right now (the run's latest snapshot). Renders nothing before a run has a scene. */
export function CrewMiniMap() {
  const scene = useCrew((s) => s.view.scene);
  const floorPlan = useCrew((s) => shownFloorPlan(s.view));
  const flashes = useCrew((s) => s.view.flashes);
  const zoneColors = useCrew((s) => zoneColorKey(shownFloorPlan(s.view), s.view.lanes));
  const draftIn = useCrew((s) => draftColor(shownDraft(s.view), s.view.lanes));
  if (!scene || !(scene.room?.width > 0) || !(scene.room?.depth > 0) || !Array.isArray(scene.items)) return null;
  return <MapPicture scene={scene} floorPlan={floorPlan} zoneColors={zoneColors} draftIn={draftIn} flashes={flashes} />;
}
