import { expect, test } from "vitest";
import { FX_EVENTS, parseFxSchema } from "../../src/port/fx";
import { AD, SKILL } from "../../src/port/modern-sounds";
import { Session } from "./harness";

const DIRS: Record<string, [number, number]> = { h: [-1, 0], l: [1, 0], k: [0, -1], j: [0, 1], y: [-1, -1], u: [1, -1], b: [-1, 1], n: [1, 1] };

test("the front end's list of events is the core's", async () => {
  const g = await Session.start();
  const core = Object.fromEntries(
    parseFxSchema(g.fxSchema()).map((e) => [e.name, Object.fromEntries(e.fields.map((f) => [f.name, f.kind]))]),
  );
  expect(core).toEqual(FX_EVENTS);
});

test("fighting a monster to its death reports each to-hit roll and the death", async () => {
  const g = await (await Session.start({ wizard: true })).skipText();
  await g.send("\x07");
  // slow, so it stays beside the hero
  await g.getlin("lichen");
  const { x, y } = g.hero;
  const lichen = "F".charCodeAt(0);
  const [key, [dx, dy]] = Object.entries(DIRS).find(([, [dx, dy]]) => g.cell(x + dx, y + dy)?.ch === lichen)!;
  for (let i = 0; i < 50 && !g.fx.some((e) => e.kind === "death"); i++) {
    await g.send(key);
    if (g.prompt?.kind === "yn") await g.yn("y");
  }

  const swings = g.fx.filter((e) => e.kind === "attack" && e.attacker === 0);
  expect(swings.length).toBeGreaterThan(0);
  for (const swing of swings) {
    if (swing.kind !== "attack") continue;
    expect(swing.sides).toBe(20);
    expect(swing.roll).toBeGreaterThanOrEqual(1);
    expect(swing.roll).toBeLessThanOrEqual(20);
    expect(swing.hit).toBe(swing.roll < swing.tohit);
    expect([swing.ax, swing.ay, swing.ranged]).toEqual([x, y, false]);
    // the default Valkyrie wields a spear
    expect([swing.skill, swing.wclass, swing.bare]).toEqual([SKILL.spear, ")".charCodeAt(0), false]);
    expect(swing.weapon).toBeGreaterThan(0);
  }
  const target = (swings[0] as { defender: number }).defender;
  expect(target).toBeGreaterThan(0);
  expect(swings.every((e) => e.kind === "attack" && e.defender === target && e.x === x + dx && e.y === y + dy)).toBe(true);
  const dealt = g.fx.filter((e) => e.kind === "damage" && e.target === target);
  expect(dealt.length).toBeGreaterThan(0);
  expect(dealt.every((e) => e.kind === "damage" && e.amount > 0 && e.x === x + dx && e.y === y + dy && e.seen)).toBe(true);
  expect(g.fx).toContainEqual({ kind: "death", turn: expect.any(Number), mon: target, species: expect.any(Number), x: x + dx, y: y + dy, seen: true, mclass: lichen, size: expect.any(Number) });
  // the hero lunges at it, and it shakes when hit, the killing blow too if it's still drawn when that lands
  const hero = expect.objectContaining({ ch: "@".charCodeAt(0), creature: true });
  expect(g.motions.filter((m) => m.kind === "lunge")).toEqual(swings.map(() => expect.objectContaining({ x, y, dx, dy, cell: hero })));
  const shakes = g.motions.filter((m) => m.kind === "shake");
  expect(shakes.length).toBeGreaterThanOrEqual(dealt.length - 1);
  expect(shakes.length).toBeLessThanOrEqual(dealt.length);
  expect(shakes).toEqual(shakes.map(() => expect.objectContaining({ x: x + dx, y: y + dy, dx, dy, cell: expect.objectContaining({ ch: lichen }) })));
  // the map still shows it when its death comes, so the page has its picture to fade
  expect(g.dying).toEqual([expect.objectContaining({ x: x + dx, y: y + dy, cell: expect.objectContaining({ ch: lichen }) })]);
  // the game's start-up sound comes before its first turn
  expect(g.fx.every((e) => e.turn >= 1 || e.kind === "sound_achievement")).toBe(true);
});

test("a pet fighting a monster reports each to-hit roll and the damage done", async () => {
  const g = await (await Session.start({ wizard: true })).skipText();
  await g.send("\x07");
  await g.getlin("jackal");
  const between = (e: (typeof g.fx)[number]) => e.kind === "attack" && e.attacker > 0 && e.defender > 0;
  for (let i = 0; i < 50 && !g.fx.some(between); i++) {
    // a plain search is refused beside a monster
    await g.send("ms");
    while (g.prompt?.kind === "text") await g.dismiss();
  }

  const rolls = g.fx.filter(between);
  expect(rolls.length).toBeGreaterThan(0);
  for (const roll of rolls) if (roll.kind === "attack") expect(roll.hit).toBe(roll.roll < roll.tohit);
  const hurt = new Set(rolls.flatMap((e) => (e.kind === "attack" && e.hit ? [e.defender] : [])));
  if (hurt.size) expect(g.fx.some((e) => e.kind === "damage" && hurt.has(e.target) && e.amount > 0)).toBe(true);
});

test("throwing a dagger reports its to-hit roll against the monster in its way", async () => {
  // the default Valkyrie carries daggers
  const g = await (await Session.start({ wizard: true })).skipText();
  await g.send("\x07");
  await g.getlin("lichen");
  const { x, y } = g.hero;
  const lichen = "F".charCodeAt(0);
  const [key, [dx, dy]] = Object.entries(DIRS).find(([, [dx, dy]]) => g.cell(x + dx, y + dy)?.ch === lichen)!;
  await g.send("t");
  await g.yn(g.state.inventory.find((i) => /dagger/.test(i.text))!.accelerator);
  await g.yn(key);

  const thrown = g.fx.filter((e) => e.kind === "attack" && e.attacker === 0);
  expect(thrown).toEqual([
    expect.objectContaining({ defender: expect.any(Number), x: x + dx, y: y + dy, sides: 20, seen: true, skill: SKILL.dagger, ranged: true }),
  ]);
  // thrown by hand, not fired
  expect(g.fx).toContainEqual(expect.objectContaining({ kind: "launch", thrower: 0, x, y, skill: SKILL.dagger, launcher: 0, seen: true }));
});

test("a monster killed by a ray is reported hurt by it, and fades as it looked, not as the ray over it", async () => {
  const g = await (await Session.start({ wizard: true })).skipText();
  await g.send("\x17");
  await g.getlin("wand of death");
  while (g.prompt && g.prompt.kind !== "poskey") await (g.prompt.kind === "text" ? g.dismiss() : g.yn("n"));
  await g.send("\x07");
  await g.getlin("lichen");
  const { x, y } = g.hero;
  const lichen = "F".charCodeAt(0);
  const [key, [dx, dy]] = Object.entries(DIRS).find(([, [dx, dy]]) => g.cell(x + dx, y + dy)?.ch === lichen)!;
  await g.send("z");
  await g.yn(g.state.inventory.find((i) => /wand/.test(i.text))!.accelerator);
  await g.yn(key);
  while (g.prompt?.kind === "text") await g.dismiss();

  expect(g.fx).toContainEqual(expect.objectContaining({ kind: "damage", x: x + dx, y: y + dy, amount: expect.any(Number), seen: true }));
  expect(g.dying).toEqual([expect.objectContaining({ x: x + dx, y: y + dy, cell: expect.objectContaining({ ch: lichen }) })]);
});

test("the game's sounds arrive as events, named: gaining a level, and playing an instrument's notes", async () => {
  const g = await (await Session.start({ wizard: true })).skipText();
  await g.send("#");
  if (g.prompt?.kind !== "ext_cmd") throw new Error("no extended command prompt");
  await g.answer({ kind: "ext_cmd", index: g.prompt.commands.find((c) => c.name === "levelchange")!.index });
  await g.getlin("2");
  expect(g.fx).toContainEqual(expect.objectContaining({ kind: "sound_achievement", name: "xplevelup" }));

  await g.send("\x17");
  await g.getlin("wooden flute");
  await g.skipText();
  await g.send("a");
  await g.yn(g.state.inventory.find((i) => /flute/.test(i.text))!.accelerator);
  // improvise, rather than play a tune
  if (g.prompt?.kind === "yn") await g.yn("y");
  const played = g.fx.find((e) => e.kind === "sound_notes");
  // the core's General MIDI program for a wooden flute, and an improvisation of notes A to G
  expect(played).toMatchObject({ instrument: 74 });
  expect(played?.kind === "sound_notes" && played.notes).toBeGreaterThan(0);
});

test("the front end hears what kind of place the hero is in, as it changes", async () => {
  const g = await (await Session.start({ wizard: true })).skipText();
  expect(g.state.place).toBe("dungeon");
  for (const [level, place] of [
    [/^ *oracle:/, "oracle"],
    [/^ *castle:/, "castle"],
    [/^ *valley:/, "valley"],
  ] as const) {
    await g.send("\x16");
    await g.getlin("?");
    await g.pick(level);
    await g.skipText();
    expect(g.state.place).toBe(place);
  }
});

test("a fire ant's bite reaches the hero as fire damage", async () => {
  const g = await (await Session.start({ wizard: true })).skipText();
  await g.send("\x07");
  await g.getlin("fire ant");
  for (let i = 0; i < 60 && !g.fx.some((e) => e.kind === "damage" && e.target === 0 && e.adtyp === AD.fire); i++) {
    // searching beside a monster needs the m prefix
    await g.send("ms");
    // wizard mode asks before letting the hero die
    while (g.prompt?.kind === "text" || g.prompt?.kind === "yn") await (g.prompt.kind === "yn" ? g.yn("n") : g.dismiss());
    if (g.ended) break;
  }
  expect(g.fx).toContainEqual(expect.objectContaining({ kind: "damage", target: 0, x: g.hero.x, y: g.hero.y, adtyp: AD.fire }));
});

test("each step the hero takes is a move, and a run's steps between the core's pauses walk as one, along the way it went", async () => {
  const g = await (await Session.start({ wizard: true, options: "pettype:none" })).skipText();
  const start = g.hero;
  // a step each way round until one is taken
  for (const key of Object.keys(DIRS)) {
    await g.send(key);
    if (g.hero.x !== start.x || g.hero.y !== start.y) break;
  }
  const stepped = g.hero;
  expect(stepped).not.toEqual(start);
  expect(g.fx).toContainEqual({ kind: "move", turn: expect.any(Number), mon: 0, fx: start.x, fy: start.y, x: stepped.x, y: stepped.y, seen: true });
  expect(g.walks).toContainEqual(expect.objectContaining({ mon: 0, path: [{ x: start.x, y: start.y }, { x: stepped.x, y: stepped.y }] }));

  // run each way round until a run goes several squares
  for (const key of Object.keys(DIRS)) {
    const before = g.walks.length;
    await g.send(key.toUpperCase());
    if (g.walks.slice(before).some((w) => w.mon === 0 && w.path.length > 2)) break;
  }
  const run = g.walks.find((w) => w.mon === 0 && w.path.length > 2)!;
  expect(run).toBeDefined();
  // one square at a time, ending where the hero is drawn
  for (let i = 1; i < run.path.length; i++)
    expect(Math.max(Math.abs(run.path[i]!.x - run.path[i - 1]!.x), Math.abs(run.path[i]!.y - run.path[i - 1]!.y))).toBe(1);
  expect(run.cell.ch).toBe("@".charCodeAt(0));
});

test("what a command does reaches the page as one batch when the core shows the map twice with no pause between", async () => {
  const g = await (await Session.start({ wizard: true, options: "pettype:none,mention_decor" })).skipText();
  const start = g.hero;
  const back: Record<string, string> = { h: "l", l: "h", j: "k", k: "j", y: "n", n: "y", u: "b", b: "u" };
  // a step off the stairs, each way round until one is taken
  let key = "";
  for (key of Object.keys(back)) {
    await g.send(key);
    if (g.hero.x !== start.x || g.hero.y !== start.y) break;
  }
  expect(g.hero).not.toEqual(start);
  const batches: string[][] = [];
  g.failPost = (events) => {
    batches.push(events.map((e) => (e.type === "fx" ? e.events.map((f) => f.kind).join() : e.type === "message" ? e.text : e.type)));
    return false;
  };
  // back onto them: the core shows the map before it says what is there
  await g.send(back[key]!);
  expect(g.hero).toEqual(start);
  expect(batches).toHaveLength(1);
  expect(batches[0]).toContain("move");
  expect(batches[0]!.join()).toMatch(/staircase/);
});

test("a monster seen stepping walks too, and one unseen doesn't", async () => {
  const g = await (await Session.start({ wizard: true, options: "pettype:none" })).skipText();
  await g.send("\x07");
  await g.getlin("jackal");
  // walk away, and it follows
  for (const key of "hhhhllllkkkkjjjj") if (!g.walks.some((w) => w.mon > 0)) await g.send(key);
  const walk = g.walks.find((w) => w.mon > 0)!;
  expect(walk).toBeDefined();
  expect(walk.cell.ch).toBe("d".charCodeAt(0));
  expect(g.fx).toContainEqual(expect.objectContaining({ kind: "move", mon: walk.mon, fx: walk.path[0]!.x, fy: walk.path[0]!.y }));
  const unseen = new Set(g.fx.filter((e) => e.kind === "move" && e.mon > 0 && !e.seen).map((e) => e.kind === "move" && e.mon));
  expect(g.walks.filter((w) => unseen.has(w.mon))).toEqual([]);
});
