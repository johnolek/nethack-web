import { computed, type Ref, shallowRef } from "vue";
import { heroAura, type HeroAura } from "../../port/aura";
import { type Dying, DYING_MS, dyingFor } from "../../port/dying";
import { FLOATER_MS, type Floater, floatersFor, StatusFloats, statusFloaters } from "../../port/floaters";
import { LUNGE_MS, type Motion, motionsFor, SHAKE_MS } from "../../port/motion";
import type { GameState } from "../../port/state";
import { levelGained } from "../../port/status-header";
import { type Walk, walksFor } from "../../port/walk";
import type { GameEvent, StatusValue } from "../../protocol";
import { type Shown, useShown } from "../shown";
import type { useViewSettings } from "./view-settings";

type At = { x: number; y: number };

/** What's drawn over the map: some for a moment, the aura while a status lasts. */
export interface MapEffects {
  /** Hits, misses, the hero's damage and status changes, rising from their squares. */
  floaters: Shown<Floater>[];
  /** What shows on the hero while a status lasts, and where the hero stands. */
  aura: (HeroAura & At) | null;
  /** Monsters just killed, fading from their squares. */
  dying: Shown<Dying>[];
  /** Creatures walking from square to square, while they do. */
  walks: Shown<Walk>[];
  /** Creatures lunging at what they attack or shaking as they're hurt. */
  motions: Shown<Motion>[];
}

/** The effects over the map, from what the game reports and as it waits for the player, each as the player's settings allow. */
export function useMapEffects(
  state: Readonly<Ref<GameState>>,
  view: ReturnType<typeof useViewSettings>,
  replaying: () => boolean,
  onLevelUp: (level: number, at: At | null) => void,
) {
  const floaters = useShown<Floater>();
  const showFloaters = (added: Floater[]) => floaters.show(added, FLOATER_MS);

  // where the hero stands: each step the core reports, a run's and travel's too, and the cursor whenever the game waits
  // for the player but not while a square is picked; null on arriving on a level until one of those says
  const heroAt = shallowRef<At | null>(null);
  const aura = computed(() => {
    // a replay asks the page nothing, so until the hero steps its cursor is all there is
    const at = heroAt.value ?? (replaying() ? state.value.cursor : null);
    if (!view.statusAuras.value || !at || state.value.gameOver !== null) return null;
    const shown = heroAura((state.value.status.BL_CONDITION?.text ?? "").split(" ").filter(Boolean));
    return shown && { ...shown, ...at };
  });

  const statusFloats = new StatusFloats();
  const floatStatus = (status: Record<string, StatusValue>) => {
    const from = statusFloats.float(status);
    const at = state.value.cursor;
    if (from && at) showFloaters(statusFloaters(from, status, at, { statuses: view.statusChanges.value, xp: view.xpGained.value }, floaters.shown.value, performance.now(), Math.random));
    const level = from && levelGained(from, status);
    if (level) onLevelUp(level, at);
  };

  const dying = useShown<Dying>();
  const showDying = (added: Dying[]) => {
    if (view.animateDeaths.value) dying.show(added, DYING_MS);
  };

  const motions = useShown<Motion>();
  // when the lunges already started have all ended
  let lungesEnd = 0;
  const showMotions = (added: Motion[]) => {
    if (!view.animateAttacks.value) return;
    const now = performance.now();
    for (const m of added) if (m.kind === "lunge") lungesEnd = Math.max(lungesEnd, now + m.delay + LUNGE_MS);
    motions.show(added, (m) => (m.kind === "lunge" ? LUNGE_MS : SHAKE_MS), (m) => m.delay);
  };

  const walks = useShown<Walk>();
  // when the worker sent the last walk, to keep the next up with it; a replay answers a command's prompts all at once,
  // so the page can take in a walk tens of ms after the core made it
  let lastWalk = 0;
  // when the page took that walk in
  let lastWalkShown = 0;
  const showWalks = (events: GameEvent[], map: GameState["map"], sent: number) => {
    if (!view.animateMovement.value) return;
    const last = walks.shown.value.filter((w) => w.at >= lastWalkShown);
    const added = walksFor(events, map, sent - lastWalk, last);
    if (!added.length) return;
    // walks that carry on the last ones are still timed from when those began
    if (added.some((w) => w.gone === undefined)) {
      lastWalk = sent;
      lastWalkShown = performance.now();
    }
    // a creature walks one way at a time
    walks.drop((w) => added.some((a) => a.mon === w.mon));
    walks.show(added, (w) => w.ms - (w.gone ?? 0));
  };
  const stopMotions = () => {
    motions.clear();
    walks.clear();
    lungesEnd = 0;
  };

  /**
   * Events the game's state has just taken in; `map` is the map from before them, where the creatures were, and `sent`
   * when the worker sent them.
   */
  const events = (events: GameEvent[], map: GameState["map"], sent = performance.now()) => {
    const died = dyingFor(events, map);
    const moved = motionsFor(events, map, lungesEnd - performance.now());
    showWalks(events, map, sent);
    for (const e of events) {
      if (e.type === "fx") {
        for (const fx of e.events) if (fx.kind === "move" && fx.mon === 0) heroAt.value = { x: fx.x, y: fx.y };
        if (view.combatNumbers.value) showFloaters(floatersFor(e.events, floaters.shown.value, performance.now(), Math.random));
      }
      if (e.type === "status") {
        if (e.past) statusFloats.seen(e.fields);
        // a replay asks the page for no commands, so its changes float as they come
        else if (replaying()) floatStatus(e.fields);
      }
      // on another level, or seen afresh, the squares they rose from are gone
      if (e.type === "map_clear") {
        heroAt.value = null;
        floaters.clear();
        dying.clear();
        stopMotions();
      }
    }
    // after any clear of the map above, which would take them with it
    showDying(died);
    showMotions(moved);
  };

  /**
   * The game waiting for a command: the changes since it last did float up, so a run, travel, rest or count shows
   * where it ended up rather than each step, and the hero is where the cursor is.
   */
  const waiting = () => {
    floatStatus(state.value.status);
    heroAt.value = state.value.cursor;
  };

  /** A replay jumping to another point in the game, with nothing of where it was to carry over. */
  const jumped = () => {
    statusFloats.seen(state.value.status);
    heroAt.value = null;
    stopMotions();
  };

  const shown = computed<MapEffects>(() => ({
    floaters: floaters.shown.value,
    aura: aura.value,
    dying: dying.shown.value,
    walks: walks.shown.value,
    motions: motions.shown.value,
  }));

  return { shown, events, waiting, jumped };
}
