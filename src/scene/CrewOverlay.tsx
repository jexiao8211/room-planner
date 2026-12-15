// Design crew in the 3D view: while a run is working, each zone of the plan is a tinted rectangle on the floor in
// its designer's color, each piece of the floor plan is an outline where it will stand (the lead's drafts too, as
// it tries them), an item an agent just touched gets a box in that agent's color that fades out, and the camera
// drifts slowly around the room until the user takes it.
// Everything here is decoration: no raycasting (clicks and drags go straight through), no shadows, no depth
// writes, and the fade runs through refs so a frame never re-renders React.
import { memo, useEffect, useMemo, useRef } from "react";
import { useFrame, useThree } from "@react-three/fiber";
import { BufferGeometry, Float32BufferAttribute, PlaneGeometry, type Group, type LineBasicMaterial, type MeshBasicMaterial } from "three";
import type { CrewPiece } from "../shared/crewTypes";
import type { PlacedItem } from "../shared/types";
import { usePlanner } from "../state/store";
import { useCrew } from "../ui/crew/crewStore";
import { isCrewWorking, shownDraft, shownFloorPlan } from "../ui/crew/crewReducer";
import { ZONE_COLORS, draftColor, pieceOutlines, zoneColorKey } from "../ui/crew/CrewMiniMap";
import { Label } from "./Label";
import { UNIT_BOX_EDGES, UNIT_GEOMETRY, labelStyle, noRaycast } from "./shared3d";

/** How long a touched item stays highlighted. */
const FLASH_SECS = 1.5;
/** Just above the floor and its contact shadows, below any rug. */
const ZONE_Y = 0.01;
/** The floor plan's outlines lie on top of the zone tints. */
const PIECE_Y = 0.02;
/** How deep the solid strip along a piece's front edge is, in meters (less on a shallow piece). */
const FRONT_STRIP = 0.06;

// A 1 × 1 square lying on the floor (x/z), and its outline.
const ZONE_FILL = new PlaneGeometry(1, 1).rotateX(-Math.PI / 2);
const ZONE_EDGE = new BufferGeometry().setAttribute("position", new Float32BufferAttribute([-0.5, 0, -0.5, 0.5, 0, -0.5, 0.5, 0, 0.5, -0.5, 0, 0.5], 3));

export function CrewOverlay() {
  const working = useCrew((s) => isCrewWorking(s.view));
  return working ? <Working /> : null;
}

function Working() {
  // The plan, or the draft of it the lead is trying: a draft is tinted and outlined the same way.
  const floorPlan = useCrew((s) => shownFloorPlan(s.view));
  const colorKey = useCrew((s) => zoneColorKey(shownFloorPlan(s.view), s.view.lanes));
  const draftIn = useCrew((s) => draftColor(shownDraft(s.view), s.view.lanes));
  const flashes = useCrew((s) => s.view.flashes);
  const items = usePlanner((s) => s.items);
  const colors = useMemo(() => (colorKey ? colorKey.split(",") : []), [colorKey]);
  const pieces = useMemo(() => pieceOutlines(floorPlan, colors, draftIn), [floorPlan, colors, draftIn]);
  const byId = useMemo(() => new Map(items.map((it) => [it.id, it])), [items]);
  return (
    <group name="crew-overlay">
      <AutoOrbit />
      {(floorPlan?.zones ?? []).map((z, i) => {
        const w = z.rect.x2 - z.rect.x1;
        const d = z.rect.z2 - z.rect.z1;
        if (!(w > 0) || !(d > 0)) return null;
        const color = colors[i] ?? ZONE_COLORS[i % ZONE_COLORS.length];
        return (
          <group key={z.id} position={[(z.rect.x1 + z.rect.x2) / 2, ZONE_Y, (z.rect.z1 + z.rect.z2) / 2]}>
            {/* A hair smaller than the zone, so two zones side by side read as two. */}
            <group scale={[Math.max(0.05, w - 0.06), 1, Math.max(0.05, d - 0.06)]}>
              <mesh geometry={ZONE_FILL} raycast={noRaycast} renderOrder={1}>
                <meshBasicMaterial color={color} transparent opacity={0.16} depthWrite={false} toneMapped={false} />
              </mesh>
              <lineLoop geometry={ZONE_EDGE} raycast={noRaycast} renderOrder={1}>
                <lineBasicMaterial color={color} transparent opacity={0.75} depthWrite={false} toneMapped={false} />
              </lineLoop>
            </group>
            <Label position={[0, 0.02, 0]} zIndex={12}>
              <div style={{ ...labelStyle, display: "flex", alignItems: "center", gap: 5, fontWeight: 600 }}>
                <span style={{ width: 7, height: 7, borderRadius: "50%", background: color }} />
                {z.name}
              </div>
            </Label>
          </group>
        );
      })}
      {pieces.map(({ piece, color }) => (
        <PieceOutline key={piece.id} piece={piece} color={color} />
      ))}
      {flashes.map((f) => {
        const item = byId.get(f.itemId);
        // Keyed by the touch, not the item: touched again, it flashes again.
        return item && !item.hidden ? <FlashBox key={`${f.itemId}:${f.t}`} item={item} color={f.color} /> : null;
      })}
    </group>
  );
}

/**
 * One piece of the floor plan: the outline of its footprint, with a solid strip along its front edge so the way it
 * faces reads. Turned like the item will be: the front is local +z (south at 0 degrees, east at 90).
 */
const PieceOutline = memo(function PieceOutline({ piece, color }: { piece: CrewPiece; color: string }) {
  const strip = Math.min(FRONT_STRIP, piece.d / 3);
  return (
    <group position={[piece.x, PIECE_Y, piece.z]} rotation-y={(piece.rotationDeg * Math.PI) / 180}>
      <lineLoop geometry={ZONE_EDGE} scale={[piece.w, 1, piece.d]} raycast={noRaycast} renderOrder={2}>
        <lineBasicMaterial color={color} transparent opacity={0.9} depthWrite={false} toneMapped={false} />
      </lineLoop>
      <mesh geometry={ZONE_FILL} position={[0, 0, (piece.d - strip) / 2]} scale={[piece.w, 1, strip]} raycast={noRaycast} renderOrder={2}>
        <meshBasicMaterial color={color} transparent opacity={0.7} depthWrite={false} toneMapped={false} />
      </mesh>
    </group>
  );
});

/** Degrees per second of the drift: a full turn takes about three minutes. */
const ORBIT_DEG_PER_SEC = 2;

/**
 * Turns the camera slowly around the room while the crew works, so every wall gets its moment. It stops for good
 * the moment the user grabs the view, and never starts for someone who asked for reduced motion.
 */
function AutoOrbit() {
  const controls = useThree((s) => s.controls) as unknown as OrbitLike | null;
  useEffect(() => {
    if (!controls || !("autoRotate" in controls)) return;
    if (window.matchMedia?.("(prefers-reduced-motion: reduce)").matches) return;
    const before = { on: controls.autoRotate, speed: controls.autoRotateSpeed };
    controls.autoRotate = true;
    // OrbitControls counts a speed of 1 as one turn a minute (6 degrees a second).
    controls.autoRotateSpeed = ORBIT_DEG_PER_SEC / 6;
    const stop = () => {
      controls.autoRotate = false;
    };
    controls.addEventListener("start", stop);
    return () => {
      controls.removeEventListener("start", stop);
      controls.autoRotate = before.on;
      controls.autoRotateSpeed = before.speed;
    };
  }, [controls]);
  return null;
}

interface OrbitLike {
  autoRotate: boolean;
  autoRotateSpeed: number;
  addEventListener(type: "start", fn: () => void): void;
  removeEventListener(type: "start", fn: () => void): void;
}

function FlashBox({ item, color }: { item: PlacedItem; color: string }) {
  const group = useRef<Group>(null);
  const edge = useRef<LineBasicMaterial>(null);
  const fill = useRef<MeshBasicMaterial>(null);
  // The run's own times are not wall time (a replay runs at 16×): the fade starts when this box first draws.
  const born = useRef<number | null>(null);
  useFrame(({ clock }) => {
    const g = group.current;
    if (!g || !g.visible) return;
    born.current ??= clock.elapsedTime;
    const left = 1 - (clock.elapsedTime - born.current) / FLASH_SECS;
    if (left <= 0) {
      g.visible = false; // spent: costs nothing until the run's view drops it
      return;
    }
    if (edge.current) edge.current.opacity = left;
    if (fill.current) fill.current.opacity = 0.3 * left * left;
  });
  const { w, h, d } = item.dims;
  return (
    <group ref={group} position={[item.position.x, item.position.y, item.position.z]} rotation-y={item.rotationY}>
      <group position={[0, h / 2, 0]} scale={[w + 0.05, h + 0.05, d + 0.05]}>
        <mesh geometry={UNIT_GEOMETRY.box} raycast={noRaycast} renderOrder={3}>
          <meshBasicMaterial ref={fill} color={color} transparent opacity={0.3} depthWrite={false} toneMapped={false} />
        </mesh>
        <lineSegments geometry={UNIT_BOX_EDGES} raycast={noRaycast} renderOrder={3}>
          <lineBasicMaterial ref={edge} color={color} transparent opacity={1} depthWrite={false} toneMapped={false} />
        </lineSegments>
      </group>
    </group>
  );
}
