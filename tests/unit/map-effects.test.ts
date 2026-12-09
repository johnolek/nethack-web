import { effectScope, ref, shallowRef } from "vue";
import { afterEach, beforeEach, expect, test, vi } from "vitest";
import { applyEvents, type GameState, initialState } from "../../src/port/state";
import type { GameEvent } from "../../src/protocol";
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

test("a walk lasts the time between the worker sending the last one and this one, however late the page took the last in", () => {
  const { state, effects } = setUp();
  const hero = (x: number) => ({ x, y: 4, glyph: 340, tile: 340, bgTile: 0, symbol: "@", color: 0, creature: true }) as unknown as NonNullable<GameState["map"][number]>;
  const walked = (x: number): GameEvent[] => [step(x, 4), { type: "map", cells: [hero(x)] }];
  const take = (events: GameEvent[], sent: number) => {
    const map = state.value.map;
    state.value = applyEvents(state.value, events) as typeof state.value;
    effects.events(events, map, sent);
  };
  state.value = applyEvents(state.value, [{ type: "map", cells: [hero(2)] }]) as typeof state.value;
  // sent 55ms apart, as the core's pause leaves them, and the first taken in 30ms late
  vi.advanceTimersByTime(10_030);
  take(walked(3), performance.now() - 30);
  vi.advanceTimersByTime(26);
  take(walked(4), performance.now() - 1);
  expect(effects.shown.value.walks.map((w) => [w.path.at(-1)!.x, w.ms])).toEqual([[4, 55]]);
});

test("a walk the worker sent with no pause after the hero's last joins it, though the worker's clock is a little ahead of the page's", () => {
  const { state, effects } = setUp();
  const hero = (x: number) => ({ x, y: 4, glyph: 340, tile: 340, bgTile: 0, symbol: "@", color: 0, creature: true }) as unknown as NonNullable<GameState["map"][number]>;
  const take = (events: GameEvent[], sent: number) => {
    const map = state.value.map;
    state.value = applyEvents(state.value, events) as typeof state.value;
    effects.events(events, map, sent);
  };
  state.value = applyEvents(state.value, [{ type: "map", cells: [hero(2)] }]) as typeof state.value;
  vi.advanceTimersByTime(10_000);
  take([step(3, 4), { type: "map", cells: [hero(3)] }], performance.now() + 1);
  take([step(4, 4), { type: "map", cells: [hero(4)] }], performance.now() + 1);
  expect(effects.shown.value.walks.map((w) => [w.path.map((p) => p.x), w.ms])).toEqual([[[2, 3, 4], 110]]);
});
