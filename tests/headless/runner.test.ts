import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { afterEach, expect, test } from "vitest";
import type { GameEvent, ReplayProgress } from "../../src/protocol";
import { applyEvents, type GameState, initialState } from "../../src/port/state";
import { ReplayRunner } from "../../src/worker/replay-runner";
import { type BootCore, replay } from "../../src/worker/replayer";
import { STEP_MS } from "../../src/port/slide";
import { walksFor } from "../../src/port/walk";
import { headlessBoot, Session, until } from "./harness";

const TEXT = readFileSync(resolve(__dirname, "golden/valkyrie.txt"), "utf8");
// the last turn of the recording's first session, where a pause would take hold if the core never let go
const FIRST_SESSION_END = Math.max(
  ...[...TEXT.slice(0, TEXT.indexOf(" end save")).matchAll(/^\d+ T (\d+)\b/gm)].map((m) => Number(m[1])),
);

// a runner left going would boot cores that take over the shim's shared helpers from the next test's
const running: ReplayRunner[] = [];
afterEach(() => {
  for (const r of running.splice(0)) r.stop();
});

type Boots = (current: () => boolean) => BootCore;

/** Changes what the core posts, or how long it takes, as a long game's core would. */
function postingThrough(wrap: (post: (events: GameEvent[]) => void, events: GameEvent[]) => void) {
  return (boots: Boots): Boots => (current) => (session, files, makeHost) =>
    boots(current)(session, files, (m) => {
      const host = makeHost(m);
      const post = host.post.bind(host);
      host.post = (events) => wrap(post, events);
      return host;
    });
}

// the recording's first session can otherwise finish within one of the runner's yields
const slowCore = postingThrough((post, events) => {
  const until = Date.now() + 2;
  while (Date.now() < until);
  post(events);
});
const withBells = postingThrough((post, events) => post([{ type: "bell" }, ...events]));

async function runner(turnsPerSecond: number, onEvents: (events: GameEvent[]) => void = () => {}, through: (boots: Boots) => Boots = (boots) => boots) {
  const seen: { progress: ReplayProgress } = {
    progress: { turn: 0, line: 0, playing: true, seeking: false, ended: null },
  };
  const r = new ReplayRunner(TEXT, through(await headlessBoot()), {
    events: onEvents,
    replay: (m) => {
      if (m.type === "replay_progress") seen.progress = m.progress;
    },
  }, turnsPerSecond);
  running.push(r);
  r.start();
  return { r, seen };
}

test("at full speed, a pause takes hold at once, not at the session's end", async () => {
  const { r, seen } = await runner(Infinity, () => {}, slowCore);
  await until(() => seen.progress.turn > 5);
  r.control({ action: "pause" });
  await until(() => r.idle);
  expect(seen.progress.ended).toBeNull();
  expect(seen.progress.turn).toBeLessThan(FIRST_SESSION_END);
}, 30000);

test("a seek to a recording line stops just past it, so what it did has happened, at that point's turn", async () => {
  const lines = TEXT.split("\n");
  // a key well into the first session, as a chronicle entry would name
  const target = lines.findIndex((l, i) => i > 200 && / k /.test(l)) + 1;
  const { r, seen } = await runner(2);
  r.control({ action: "seek", line: target });
  await until(() => !seen.progress.seeking && seen.progress.line > target);
  await until(() => r.idle);
  expect(seen.progress.playing).toBe(false);
  expect(seen.progress.line - target).toBeLessThan(10);
  const turnsBefore = [...lines.slice(0, seen.progress.line - 1).join("\n").matchAll(/^\d+ T (\d+)\b/gm)];
  expect(seen.progress.turn).toBe(Number(turnsBefore.at(-1)![1]));
}, 30000);

test("a seek to a line after a save and restore arrives in the later session, at that point's turn", async () => {
  const lines = TEXT.split("\n");
  const restored = lines.findIndex((l) => / session restore /.test(l));
  const target = lines.findIndex((l, i) => i > restored + 20 && / k /.test(l)) + 1;
  const { r, seen } = await runner(2);
  r.control({ action: "seek", line: target });
  await until(() => !seen.progress.seeking && seen.progress.line > target);
  await until(() => r.idle);
  expect(seen.progress.line).toBeGreaterThan(restored + 1);
  expect(seen.progress.turn).toBeGreaterThanOrEqual(FIRST_SESSION_END);
  const turnsBefore = [...lines.slice(0, seen.progress.line - 1).join("\n").matchAll(/^\d+ T (\d+)\b/gm)];
  expect(seen.progress.turn).toBe(Number(turnsBefore.at(-1)![1]));
}, 30000);

test("a seek asked to play on does, from where it arrives", async () => {
  // fast enough to see it go on, slow enough not to reach the end first
  const { r, seen } = await runner(32);
  r.control({ action: "seek", turn: 50, play: true });
  await until(() => !seen.progress.seeking && seen.progress.turn >= 50);
  await until(() => seen.progress.turn > 60);
  expect(seen.progress).toMatchObject({ playing: true, ended: null });
}, 30000);

test("a pause during a seek asked to play on holds once it arrives", async () => {
  const { r, seen } = await runner(32, () => {}, slowCore);
  r.control({ action: "seek", turn: 80, play: true });
  r.control({ action: "pause" });
  await until(() => !seen.progress.seeking && seen.progress.turn >= 80);
  await until(() => r.idle);
  expect(seen.progress.playing).toBe(false);
}, 30000);

test("a speed change and a seek straight after it leave the replay playing on", async () => {
  const { r, seen } = await runner(2);
  await until(() => seen.progress.turn >= 1);
  r.control({ action: "speed", turnsPerSecond: Infinity });
  r.control({ action: "seek", turn: 5 });
  await until(() => !seen.progress.seeking && seen.progress.turn >= 5);
  await until(() => r.idle);
  r.control({ action: "play" });
  await until(() => seen.progress.turn > 20);
}, 30000);

test("a step left pending doesn't stop the replay after a seek", async () => {
  const { r, seen } = await runner(Infinity);
  r.control({ action: "seek", turn: 10 });
  await until(() => !seen.progress.seeking && seen.progress.turn >= 10);
  r.control({ action: "speed", turnsPerSecond: 2 });
  r.control({ action: "step" });
  r.control({ action: "speed", turnsPerSecond: Infinity });
  r.control({ action: "seek", turn: 40 });
  await until(() => !seen.progress.seeking && seen.progress.turn >= 40);
  r.control({ action: "play" });
  await until(() => seen.progress.turn > 60);
}, 30000);

test("a step left pending doesn't stop the replay after a seek to its first turn", async () => {
  const { r, seen } = await runner(Infinity);
  r.control({ action: "seek", turn: 10 });
  await until(() => !seen.progress.seeking && seen.progress.turn >= 10);
  r.control({ action: "speed", turnsPerSecond: 2 });
  r.control({ action: "step" });
  r.control({ action: "speed", turnsPerSecond: Infinity });
  r.control({ action: "seek", turn: 1 });
  await until(() => !seen.progress.seeking && seen.progress.turn >= 1);
  r.control({ action: "play" });
  await until(() => seen.progress.turn > 20);
}, 30000);

test("at speed, the page gets the game in a few sends, and ends up showing the same", async () => {
  let everyEvent = 0;
  let expected = initialState();
  await replay(TEXT, (await headlessBoot())(() => true), {
    post: (events) => {
      everyEvent += events.length;
      expected = applyEvents(expected, events);
    },
    pace: () => Promise.resolve(),
    delay: () => Promise.resolve(),
    bones: () => undefined,
  });

  let shown = initialState();
  let sends = 0;
  const { seen } = await runner(Infinity, (events) => {
    sends++;
    shown = applyEvents(shown, events);
  });
  await until(() => seen.progress.ended !== null);
  expect(seen.progress.ended).toEqual({ error: null });
  expect(sends).toBeLessThan(everyEvent / 10);
  expect(shown.map).toEqual(expected.map);
  expect(shown.status).toEqual(expected.status);
  expect(shown.messages).toEqual(expected.messages);
  expect(shown.cursor).toEqual(expected.cursor);
}, 30000);

test("a pause at speed shows the page all that has happened", async () => {
  let shown = initialState();
  const { r, seen } = await runner(Infinity, (events) => {
    shown = applyEvents(shown, events);
  }, slowCore);
  await until(() => seen.progress.turn > 5);
  r.control({ action: "pause" });
  await until(() => r.idle);
  expect(seen.progress.ended).toBeNull();
  const { state } = r as unknown as { state: GameState };
  expect(shown.map).toEqual(state.map);
  expect(shown.status).toEqual(state.status);
}, 30000);

test("bells are left out at speed, and kept at 1×", async () => {
  const bellFirst = async (turnsPerSecond: number) => {
    const bells: number[] = [];
    const { seen } = await runner(turnsPerSecond, (events) => {
      if (events.some((e) => e.type === "bell")) bells.push(1);
    }, withBells);
    await until(() => seen.progress.turn >= 1);
    return bells.length;
  };
  expect(await bellFirst(2)).toBeGreaterThan(0);
  expect(await bellFirst(Infinity)).toBe(0);
}, 30000);

test("at 16× the turn still moves on the page as the game plays", async () => {
  const { seen } = await runner(32);
  await until(() => seen.progress.turn >= 5);
  expect(seen.progress.ended).toBeNull();
}, 30000);

// two sessions, and a dig down to a new level in the second, between turns 201 and 206
const DIGS = readFileSync(resolve(__dirname, "golden/archeologist.txt"), "utf8");

/** A runner at full speed that keeps what the page would show, and counts the cores it starts. */
async function watching(text: string) {
  let shown = initialState();
  let cores = 0;
  const seen: { progress: ReplayProgress } = { progress: { turn: 0, line: 0, playing: true, seeking: false, ended: null } };
  const boots = await headlessBoot();
  const r = new ReplayRunner(
    text,
    (current) => (session, files, makeHost) => {
      cores++;
      return boots(current)(session, files, makeHost);
    },
    {
      events: (events) => (shown = applyEvents(shown, events)),
      replay: (m) => {
        if (m.type === "replay_progress") seen.progress = m.progress;
        else shown = m.state;
      },
    },
    Infinity,
  );
  running.push(r);
  r.start();
  return { r, seen, shown: () => view(shown), cores: () => cores };
}

const view = (s: GameState) => ({ map: s.map, status: s.status, inventory: s.inventory, messages: s.messages, cursor: s.cursor });

async function seekTo(w: Awaited<ReturnType<typeof watching>>, turn: number): Promise<void> {
  w.r.control({ action: "seek", turn });
  await until(() => !w.seen.progress.seeking && w.seen.progress.turn >= turn);
  await until(() => w.r.idle);
}

test("a seek back goes on from a snapshot, and shows the game as a seek from the start does", async () => {
  // back from the end over the dig down, which makes a level; back to the turn of the save, which the restore shares;
  // back into the first session; on across the save into the second; back to the start
  const turns = [205, 198, 150, 199, 2];
  // each first, as a core that boots takes over the shim's helpers from any core still to go on
  const expected = [];
  for (const turn of turns) {
    const fresh = await watching(DIGS);
    await seekTo(fresh, turn);
    expected.push({ turn: fresh.seen.progress.turn, shown: fresh.shown() });
    fresh.r.stop();
  }
  const w = await watching(DIGS);
  await until(() => w.seen.progress.ended !== null);
  expect(w.seen.progress.ended).toEqual({ error: null });
  for (const [i, turn] of turns.entries()) {
    const cores = w.cores();
    await seekTo(w, turn);
    // from the second session's snapshot, not the start
    if (turn === 205) expect(w.cores() - cores).toBe(1);
    expect({ turn: w.seen.progress.turn, shown: w.shown() }).toEqual(expected[i]);
  }
}, 60000);

test("after a seek back, the replay plays on to the same end", async () => {
  const w = await watching(DIGS);
  await until(() => w.seen.progress.ended !== null);
  const end = w.shown();
  await seekTo(w, 205);
  w.r.control({ action: "play" });
  await until(() => w.seen.progress.ended !== null);
  expect(w.seen.progress.ended).toEqual({ error: null });
  expect(w.shown()).toEqual(end);
}, 60000);

test("a seek ahead goes on from where the replay is, with no new core", async () => {
  const w = await watching(DIGS);
  await seekTo(w, 30);
  const cores = w.cores();
  await seekTo(w, 120);
  expect(w.cores()).toBe(cores);
  expect(w.seen.progress.turn).toBe(120);
}, 60000);

/** A game of runs each way round, until one goes several squares, then quit. */
async function gameOfRuns(): Promise<string> {
  const g = await (await Session.start({ pageSeed: 7, options: "pettype:none" })).skipText();
  for (const key of "HJKLYUBN") {
    const from = g.hero;
    await g.send(key);
    if (Math.max(Math.abs(g.hero.x - from.x), Math.abs(g.hero.y - from.y)) > 2) break;
  }
  await g.send("#");
  if (g.prompt?.kind !== "ext_cmd") throw new Error("no extended command prompt");
  await g.answer({ kind: "ext_cmd", index: g.prompt.commands.find((c) => c.name === "quit")!.index });
  while (!g.ended) {
    if (g.prompt?.kind === "yn") await g.yn(/really quit/i.test(g.prompt.query) ? "y" : "n");
    else await g.dismiss();
  }
  return g.recording!;
}

/** Plays a recording through at 1×: each of the hero's walks the page was sent, and how long until it was sent more. */
async function walksAt1x(text: string, walksDrawn: boolean): Promise<{ ms: number; next: number }[]> {
  let state = initialState();
  const shown: { at: number; walkMs: number }[] = [];
  let ended = false;
  const r = new ReplayRunner(text, await headlessBoot(), {
    events: (events) => {
      const walk = walksFor(events, state.map, Infinity).find((w) => w.mon === 0);
      shown.push({ at: performance.now(), walkMs: walk?.ms ?? 0 });
      state = applyEvents(state, events);
    },
    replay: (m) => {
      if (m.type === "replay_state") state = m.state;
      else ended ||= m.progress.ended !== null;
    },
  }, 2);
  running.push(r);
  r.start();
  r.control({ action: "walks", drawn: walksDrawn });
  r.control({ action: "play" });
  await until(() => ended, 20000);
  return shown.flatMap((s, i) => (s.walkMs && shown[i + 1] ? [{ ms: s.walkMs, next: shown[i + 1]!.at - s.at }] : []));
}

// a run the core paused in the middle of, where the wait isn't a turn's half second
const pausedIn = (walks: { ms: number; next: number }[]) => walks.filter((w) => w.ms >= 2 * STEP_MS && w.next < 400);

test("at 1×, a run's walk is waited out a step's time for each square before anything more is shown", async () => {
  const walks = await walksAt1x(await gameOfRuns(), true);
  expect(pausedIn(walks)).not.toEqual([]);
  // setTimeout can fire a millisecond early
  for (const w of walks) expect(w.next).toBeGreaterThanOrEqual(w.ms - 2);
}, 30000);

test("at 1×, a run goes at the core's own pauses where the page slides no walks", async () => {
  const walks = await walksAt1x(await gameOfRuns(), false);
  const paused = pausedIn(walks);
  expect(paused).not.toEqual([]);
  for (const w of paused) expect(w.next).toBeLessThan(w.ms);
}, 30000);
