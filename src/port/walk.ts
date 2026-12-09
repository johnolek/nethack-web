import type { GameEvent, MapCell } from "../protocol";
import { STEP_MS } from "./slide";
import { COLNO } from "./state";

/** A creature, the hero (mon 0) or a monster, sliding along the squares it stepped through. */
export interface Walk {
  mon: number;
  /** Every square from where it stood to where it is, one step apart. */
  path: { x: number; y: number }[];
  /** Its picture, as its last square shows it. */
  cell: MapCell;
  ms: number;
}

// a walk quicker than this isn't slid at all
const MIN_WALK_MS = 30;

/**
 * How long a walk of `steps` squares takes: a step's slide each, but no longer than the time since the last walk, so
 * quick steps and the many of a run or travel keep up; 0 for not at all.
 */
export function walkMs(steps: number, sinceLast: number): number {
  const ms = Math.min(STEP_MS * steps, sinceLast);
  return ms < MIN_WALK_MS ? 0 : ms;
}

/**
 * The walks a batch of events shows; `map` is the map before the batch. Each creature's
 * moves make one walk, if each was a step on from the last, and the map showed the same creature at its first square
 * before and shows it at its last after, so nothing the hero couldn't see walks. A teleport, or anything else that isn't a
 * step, leaves that creature where it lands.
 */
export function walksFor(events: GameEvent[], map: (MapCell | null)[], sinceLast: number): Walk[] {
  let current = map;
  const chains = new Map<number, { path: { x: number; y: number }[]; first: MapCell | null } | null>();
  for (const event of events) {
    if (event.type === "map") {
      current = current.slice();
      for (const cell of event.cells) current[cell.y * COLNO + cell.x] = cell;
    } else if (event.type === "map_clear") {
      current = current.map(() => null);
      chains.clear();
    } else if (event.type === "fx") {
      for (const e of event.events) {
        if (e.kind !== "move") continue;
        const chain = chains.get(e.mon);
        const step = Math.max(Math.abs(e.x - e.fx), Math.abs(e.y - e.fy)) === 1;
        const last = chain?.path.at(-1);
        if (chain === null || !step || (last && (last.x !== e.fx || last.y !== e.fy))) chains.set(e.mon, null);
        else if (chain) chain.path.push({ x: e.x, y: e.y });
        else chains.set(e.mon, { path: [{ x: e.fx, y: e.fy }, { x: e.x, y: e.y }], first: current[e.fy * COLNO + e.fx] ?? null });
      }
    }
  }
  const walks: Walk[] = [];
  for (const [mon, chain] of chains) {
    if (!chain) continue;
    const end = chain.path.at(-1)!;
    const cell = current[end.y * COLNO + end.x];
    if (!cell?.creature || !chain.first?.creature || cell.glyph !== chain.first.glyph) continue;
    const ms = walkMs(chain.path.length - 1, sinceLast);
    if (ms) walks.push({ mon, path: chain.path, cell, ms });
  }
  return walks;
}

/**
 * A walk's pace over its whole path: a step eases to a stop, and a walk of several squares goes evenly, so one that
 * carries on from the last doesn't slow and start again.
 */
export function walkEasing(path: Walk["path"]): string {
  return path.length > 2 ? "linear" : "cubic-bezier(0.33, 1, 0.68, 1)";
}

/** A walk's keyframes, one for each square of its path, as moves from the map's top left in squares. */
export function walkFrames(path: Walk["path"]): { transform: string }[] {
  return path.map((p) => ({ transform: `translate(${p.x * 100}%, ${p.y * 100}%)` }));
}
