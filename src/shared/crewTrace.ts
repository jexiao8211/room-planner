// The recording of a crew run: built and checked the same way by the server and the browser.
import { normalizeRoom } from "../state/validate";
import type { CrewEvent, CrewStartRequest, CrewTrace } from "./crewTypes";

const isObj = (v: unknown): v is Record<string, unknown> => typeof v === "object" && v !== null && !Array.isArray(v);

/** A run as a recording that plays back without the server or Claude. */
export function makeTrace(input: { id: string; req: CrewStartRequest; events: CrewEvent[]; source: CrewTrace["source"]; recordedAt: string; title?: string }): CrewTrace {
  return {
    version: 1,
    id: input.id,
    title: input.title ?? input.req.brief.text.replace(/\s+/g, " ").trim().slice(0, 80),
    recordedAt: input.recordedAt,
    source: input.source,
    units: input.req.units,
    brief: input.req.brief,
    start: input.req.scene,
    events: input.events,
  };
}

/** The envelope only: what is needed to start playing. Each event is checked as it is played. */
export function isTrace(v: unknown): v is CrewTrace {
  return (
    isObj(v) && v.version === 1 && typeof v.id === "string" && Array.isArray(v.events) && isObj(v.brief) && isObj(v.start) && Array.isArray(v.start.items) && normalizeRoom(v.start.room) !== null
  );
}
