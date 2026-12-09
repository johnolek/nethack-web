import { effectScope, ref, shallowRef } from "vue";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import type { FxEvent } from "../../src/port/fx";
import { STEP_MS } from "../../src/port/slide";
import { COLNO, initialState } from "../../src/port/state";
import type { GameEvent, MapCell } from "../../src/protocol";
import { useMapEffects } from "../../src/ui/game/map-effects";
import type { useViewSettings } from "../../src/ui/game/view-settings";

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

const slimed = { BL_CONDITION: { text: "SLIME", color: 0, percent: 0 } };
const step = (x: number, y: number): GameEvent => ({ type: "fx", events: [{ kind: "move", turn: 1, mon: 0, fx: x - 1, fy: y, x, y, seen: true }] });

const setUp = (replaying = false) => {
  const state = shallowRef({ ...initialState(), status: slimed, cursor: { x: 5, y: 6 } });
  const view = {
    statusAuras: ref(true),
    statusChanges: ref(true),
    xpGained: ref(true),
    combatNumbers: ref(true),
    animateDeaths: ref(true),
    animateAttacks: ref(true),
    animateMovement: ref(true),
  } as unknown as ReturnType<typeof useViewSettings>;
  const effects = effectScope().run(() => useMapEffects(state, view, () => replaying, () => {}))!;
  return { state, view, effects, at: () => effects.shown.value.aura && { x: effects.shown.value.aura.x, y: effects.shown.value.aura.y } };
};

test("the aura goes where the hero steps and where the cursor is as the game waits, and nowhere once the level is cleared", () => {
  const { state, effects, at } = setUp();
  expect(at()).toBeNull();
  effects.events([step(3, 4)], state.value.map);
  expect(at()).toEqual({ x: 3, y: 4 });
  expect(effects.shown.value.aura?.tint).toBe("slimed");
  effects.events([{ type: "map_clear" }], state.value.map);
  expect(at()).toBeNull();
  effects.waiting();
  expect(at()).toEqual({ x: 5, y: 6 });
  effects.jumped();
  expect(at()).toBeNull();
});

test("a replay's aura is on the cursor until the hero steps, as it asks for no commands", () => {
  const { state, effects, at } = setUp(true);
  expect(at()).toEqual({ x: 5, y: 6 });
  effects.events([step(3, 4)], state.value.map);
  expect(at()).toEqual({ x: 3, y: 4 });
});

test("no aura with auras off in Settings, or once the game is over", () => {
  const { state, view, effects, at } = setUp();
  effects.waiting();
  view.statusAuras.value = false;
  expect(at()).toBeNull();
  view.statusAuras.value = true;
  state.value = { ...state.value, gameOver: "killed" };
  expect(at()).toBeNull();
});

test("a level cleared takes away what rose from its squares, but a monster that died just before still fades from where it stood", () => {
  const { state, effects } = setUp();
  const map = state.value.map.slice();
  map[6 * 80 + 7] = { glyph: 1, tile: 1, bgTile: 0, symbol: "d", color: 0, creature: true } as unknown as (typeof map)[number];
  effects.events(
    [
      { type: "fx", events: [{ kind: "damage", turn: 1, target: 3, x: 7, y: 6, amount: 4, seen: true, adtyp: 0 }] },
      { type: "fx", events: [{ kind: "death", turn: 1, mon: 3, species: 1, x: 7, y: 6, seen: true, mclass: 100, size: 1 }] },
      { type: "map_clear" },
    ],
    map,
  );
  expect(effects.shown.value.floaters).toEqual([]);
  expect(effects.shown.value.dying.map((d) => [d.x, d.y])).toEqual([[7, 6]]);
});

const HERO = 340;
const FLOOR = 2400;
const cell = (x: number, y: number, glyph: number): MapCell => ({ x, y, glyph, tile: glyph, bgTile: -1, ch: 0, color: 0, glyphFlags: 0, marks: 0, symbol: "", ...(glyph === HERO ? { creature: true as const } : {}) });
/** The hero on row 4 at `x`, and the events of a walk on along the row to `to`. */
const heroAt = (x: number) => {
  const map = initialState().map.slice();
  map[4 * COLNO + x] = cell(x, 4, HERO);
  return map;
};
const walkAlong = (from: number, to: number): GameEvent[] => {
  const moves: FxEvent[] = [];
  for (let x = from + 1; x <= to; x++) moves.push({ kind: "move", turn: 1, mon: 0, fx: x - 1, fy: 4, x, y: 4, seen: true });
  return [{ type: "fx", events: moves }, { type: "map", cells: [cell(from, 4, FLOOR), cell(to, 4, HERO)] }];
};

test("a walk 5 ms after the last gets no slide in live play, and in a replay slides a step's time for each square", () => {
  const heroWalk = (replaying: boolean) => {
    const { effects } = setUp(replaying);
    vi.advanceTimersByTime(1000);
    effects.events(walkAlong(3, 5), heroAt(3));
    vi.advanceTimersByTime(5);
    effects.events(walkAlong(5, 9), heroAt(5));
    return effects.shown.value.walks.filter((w) => w.mon === 0).map((w) => [w.path.length - 1, w.ms]);
  };
  // the first walk stays listed, though the map no longer draws it once the hero has left its last square
  expect(heroWalk(false)).toEqual([[2, 2 * STEP_MS]]);
  expect(heroWalk(true)).toEqual([[4, 4 * STEP_MS]]);
});
