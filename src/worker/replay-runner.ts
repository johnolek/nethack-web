// Plays a recording for the page: at a chosen speed, pausing, stepping a turn at a time, and seeking without showing
// the way: on from where it is to a later point, or from the last snapshot of the core before the point.
import { applyEvents, type GameState, initialState } from "../port/state";
import { walksFor } from "../port/walk";
import type { GameEvent, ReplayControl, ReplayMessage, ReplayProgress } from "../protocol";
import { type BootCore, type CoreSnapshot, never, replay } from "./replayer";
import { Snapshots } from "./snapshot";

// animations play up to 1×; faster, only what they did shows
const ANIMATE_UP_TO = 2;
const DELAY_MS = 50;
// at full speed the core never gives the worker back otherwise, so controls would wait for the session's end
const YIELD_EVERY_MS = 30;
// a browser can't redraw the map for every event at speed, and falls far behind trying
const SEND_EVERY_MS = 30;
// about this many snapshots of the core over the whole game, which a phone has room for, and no closer together than
// this many turns: a seek replays at most that far past one
const SNAPSHOTS = 50;
const SNAPSHOT_EVERY = 100;

/** Where the page was when a snapshot was taken. */
interface Shown {
  turn: number;
  line: number;
  state: GameState;
}

export interface RunnerPage {
  events(events: GameEvent[]): void;
  replay(message: ReplayMessage): void;
}

export class ReplayRunner {
  /** Which playing-through this is; a seek starts another, and the ones before it stop answering. */
  private run = 0;
  private playing = true;
  private stepping = false;
  private seekTo: { turn: number } | { line: number } | null = null;
  /** Play on once the seek arrives, rather than pause there. */
  private playOnArrival = false;
  private turn = 0;
  private line = 0;
  private state = initialState();
  private ended: ReplayProgress["ended"] = null;
  /** Paces waiting for play to go on, woken by any control, each checking whether it's still wanted. */
  private waiting: (() => void)[] = [];
  private yielded = 0;
  private sleeping = 0;
  /** What the page hasn't been sent yet, at speeds that send only now and then. */
  private held: GameEvent[] = [];
  private sent = 0;
  private readonly snapshots: Snapshots<Shown>;
  /** A playing-through from a snapshot that hasn't been loaded yet: what its core does until then isn't the game. */
  private loading = false;
  /** How long the page slides the hero along the walk it was last sent. */
  private walkMs = 0;
  private walksDrawn = true;

  constructor(
    private readonly text: string,
    /**
     * Boots cores for one playing-through; a new one is asked for at each seek.
     * `current` says whether that playing-through is still wanted, for a core
     * that finishes loading after a seek or stop not to start.
     */
    private readonly boot: (current: () => boolean) => BootCore,
    private readonly page: RunnerPage,
    private turnsPerSecond: number,
    private readonly bones?: (hash: string) => Uint8Array | undefined,
  ) {
    const last = Math.max(0, ...[...text.matchAll(/^\d+ T (\d+)\b/gm)].map((m) => Number(m[1])));
    this.snapshots = new Snapshots(Math.max(SNAPSHOT_EVERY, Math.ceil(last / SNAPSHOTS)));
  }

  /** Nothing more will happen until a control comes: no timer is running, and a pace is waiting for play to go on. */
  get idle(): boolean {
    return this.sleeping === 0 && this.waiting.length > 0;
  }

  start(): void {
    this.begin();
  }

  /** Stops for good: every core is left waiting, never answered again. */
  stop(): void {
    this.run++;
    const waiting = this.waiting;
    this.waiting = [];
    for (const wake of waiting) wake();
  }

  control(control: ReplayControl): void {
    this.sendHeld();
    switch (control.action) {
      case "play":
        if (this.ended) {
          this.seekTo = null;
          this.begin();
        }
        this.playing = true;
        break;
      case "pause":
        this.playing = false;
        // a pause during a seek holds when it arrives
        this.playOnArrival = false;
        break;
      case "step":
        if (this.ended) return;
        this.playOnArrival = false;
        this.stepping = true;
        this.playing = true;
        break;
      case "speed":
        this.turnsPerSecond = control.turnsPerSecond;
        this.walkMs = 0;
        break;
      case "walks":
        this.walksDrawn = control.drawn;
        this.walkMs = 0;
        break;
      case "seek": {
        const to: { turn: number } | { line: number } = "line" in control ? { line: control.line } : { turn: control.turn };
        this.seekTo = to;
        this.walkMs = 0;
        this.playOnArrival = control.play === true;
        this.playing = false;
        this.stepping = false;
        const from = this.snapshots.before(to, (shown) => shown.line);
        const ahead = "line" in to ? to.line > this.line : to.turn > this.turn;
        const further = from && ("line" in to ? from.extra.line > this.line : from.extra.turn > this.turn);
        // on from where it is, unless a snapshot is nearer
        if (this.ended || this.loading || !ahead || further) this.begin(from ?? undefined);
        break;
      }
    }
    const waiting = this.waiting;
    this.waiting = [];
    for (const wake of waiting) wake();
    this.sendProgress();
  }

  private begin(from?: { snapshot: CoreSnapshot; extra: Shown }): void {
    const run = ++this.run;
    this.turn = from?.extra.turn ?? 0;
    this.line = from?.extra.line ?? 0;
    this.stepping = false;
    this.walkMs = 0;
    this.loading = !!from;
    // the page has the game's frame up already; the cores' own start-up comes as events
    this.state = from?.extra.state ?? { ...initialState(), started: true };
    this.ended = null;
    this.page.replay({ type: "replay_state", state: this.state });
    const hooks = {
      post: (events: GameEvent[]) => this.post(run, events),
      pace: (at: Parameters<typeof this.pace>[1]) => this.pace(run, at),
      delay: () => this.delay(run),
      bones: this.bones,
      loaded: () => this.loaded(run, from!.extra),
    };
    replay(this.text, this.boot(() => run === this.run), hooks, undefined, from?.snapshot).then(
      () => this.end(run, null),
      (e: unknown) => this.end(run, e instanceof Error ? e.message : String(e)),
    );
    this.progress();
  }

  /** The snapshot this playing-through began from is loaded: the game is as it was then. */
  private loaded(run: number, shown: Shown): void {
    if (run !== this.run) return;
    this.loading = false;
    this.state = shown.state;
    // a seek to where the snapshot was taken is there already
    const to = this.seekTo;
    if (to && ("line" in to ? shown.line > to.line : shown.turn >= to.turn)) {
      this.arrive();
      this.progress();
    }
  }

  private post(run: number, events: GameEvent[]): void {
    if (run !== this.run || this.loading) return;
    const before = this.state.map;
    this.state = applyEvents(this.state, events);
    if (this.seekTo !== null) return;
    if (this.turnsPerSecond > ANIMATE_UP_TO) this.held.push(...events.filter((e) => e.type !== "bell" && e.type !== "fx").map((e) => (e.type === "message" || e.type === "status" ? { ...e, past: true } : e)));
    else {
      const walks = this.walksDrawn ? walksFor(events, before, Infinity) : [];
      const walk = walks.find((w) => w.mon === 0);
      if (walk) this.walkMs = walk.ms;
      this.page.events(events);
    }
  }

  private async delay(run: number): Promise<void> {
    if (this.seekTo === null && this.turnsPerSecond <= ANIMATE_UP_TO) await this.waitOutWalk(DELAY_MS);
    else await this.breathe();
    if (run !== this.run) return never();
  }

  /** Waits while the page slides the hero along the walk it was last sent, and no less than `least` ms. */
  private async waitOutWalk(least: number): Promise<void> {
    const ms = Math.max(least, this.walkMs);
    this.walkMs = 0;
    await this.sleep(ms);
  }

  private async pace(run: number, at: { turn?: number; line?: number; snapshot?: () => Promise<CoreSnapshot | null> }): Promise<void> {
    if (run !== this.run) return never();
    if (at.line !== undefined) this.line = at.line;
    if (at.turn !== undefined && at.snapshot && this.snapshots.wants(at.turn)) {
      const shown = { turn: at.turn, line: this.line, state: this.state };
      const snapshot = await at.snapshot();
      if (run !== this.run) return never();
      if (snapshot) this.snapshots.add(snapshot, shown);
    }
    if (this.seekTo !== null && "line" in this.seekTo && this.line > this.seekTo.line) {
      this.turn = at.turn ?? this.turn;
      this.arrive();
      this.progress();
    } else if (at.turn !== undefined) {
      this.turn = at.turn;
      if (this.seekTo !== null && "turn" in this.seekTo && at.turn >= this.seekTo.turn) this.arrive();
      else if (this.stepping) {
        this.stepping = false;
        this.playing = false;
      }
      this.progress();
    }
    if (this.seekTo !== null || !Number.isFinite(this.turnsPerSecond)) {
      if (this.seekTo === null && Date.now() - this.sent >= SEND_EVERY_MS) this.send();
      await this.breathe();
      if (run !== this.run) return never();
      if (this.seekTo !== null) return;
    } else if (at.turn !== undefined || this.walkMs) {
      if (this.turnsPerSecond > ANIMATE_UP_TO) this.send();
      await this.waitOutWalk(at.turn === undefined ? 0 : 1000 / this.turnsPerSecond);
      if (run !== this.run) return never();
    }
    await this.untilPlaying(run);
  }

  private async untilPlaying(run: number): Promise<void> {
    if (!this.playing) this.send();
    // a seek on from here goes without play
    while (!this.playing && this.seekTo === null) {
      await new Promise<void>((resolve) => this.waiting.push(resolve));
      if (run !== this.run) return never();
    }
  }

  /** Lets the worker see the page's messages now and then while the core runs flat out. */
  private async breathe(): Promise<void> {
    if (Date.now() - this.yielded < YIELD_EVERY_MS) return;
    await this.sleep(0);
    this.yielded = Date.now();
  }

  private async sleep(ms: number): Promise<void> {
    this.sleeping++;
    await new Promise((resolve) => setTimeout(resolve, ms));
    this.sleeping--;
  }

  /** A seek has reached its turn: show all it skipped, and wait there. */
  private arrive(): void {
    this.seekTo = null;
    this.playing = this.playOnArrival && !this.ended;
    this.playOnArrival = false;
    this.page.replay({ type: "replay_state", state: this.state });
  }

  private end(run: number, error: string | null): void {
    if (run !== this.run) return;
    if (this.seekTo !== null) this.arrive();
    if (error) console.warn("the replay stopped", error);
    this.ended = { error };
    this.playing = false;
    this.stepping = false;
    this.progress();
  }

  private sendHeld(): void {
    if (!this.held.length) return;
    this.page.events(this.held);
    this.held = [];
  }

  private send(): void {
    this.sendHeld();
    this.sendProgress();
    this.sent = Date.now();
  }

  private progress(): void {
    if (this.seekTo !== null || !this.playing || this.ended || this.turnsPerSecond <= ANIMATE_UP_TO) this.send();
  }

  private sendProgress(): void {
    this.page.replay({
      type: "replay_progress",
      progress: { turn: this.turn, line: this.line, playing: this.playing, seeking: this.seekTo !== null, ended: this.ended },
    });
  }
}
