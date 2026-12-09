<script setup lang="ts">
import { computed, nextTick, onBeforeUnmount, onMounted, provide, ref, shallowRef, watch } from "vue";
import { GameClient, ShadowClient } from "../client";
import { commandToRun, listCommands } from "../port/extcmd";
import { ArrowChords, commandInputKey, keyCode, takeLine, type KeyLike } from "../port/keys";
import { playerName, savedName } from "../port/name";
import { BASE_OPTIONS, configFile, keptOption, OPTIONS_KEY, savedOptions, savedOptionsFile, saveOptions as keepOptions } from "../port/options";
import { DEFAULT_TILE_SET } from "../port/tilesets";
import { applyEvents, initialState, nextBatch } from "../port/state";
import { SoundChooser, soundPack, type SoundPackId } from "../port/sound-packs";
import { packFiles, playLoop, playSounds, preloadSounds, setVolumes, wakeSounds } from "./sounds";
import type { Answer, GameRequest, ReplayProgress, ShadowStatus } from "../protocol";
import { buildDebugPackage, debugPackageName, namedBones } from "../port/debug-package";
import { isHighScoreList } from "../port/high-score-list";
import { homeAddress, placeOf, playAddress } from "../port/modes";
import { lastGame } from "../offline/last-game";
import { offlineMode } from "../offline/ui/mode";
import { downloadRecording, downloadText, lastTurnIn, replayable } from "../port/recording";
import { shadowWanted } from "../port/shadow";
import { onlineMode } from "../online/ui/mode";
import SignInNote from "../online/ui/SignInNote.vue";
import { watchedGame } from "../online/results";
import { type Chapter, loadChapters, startingPoint } from "../online/story";
import { bonesForReplay, finishedGameRecording } from "../online/server/api";
import { beep, setBeepOn, wakeBeep } from "./beep";
import type { AsciiFont } from "./ascii";
import AboutDialog from "./dialogs/AboutDialog.vue";
import DirectionDialog from "./dialogs/DirectionDialog.vue";
import ExtCommandDialog from "./dialogs/ExtCommandDialog.vue";
import FontDialog from "./dialogs/FontDialog.vue";
import GameOverDialog from "./dialogs/GameOverDialog.vue";
import InputDialog from "./dialogs/InputDialog.vue";
import MenuDialog from "./dialogs/MenuDialog.vue";
import PlayerDialog from "./dialogs/PlayerDialog.vue";
import TextDialog from "./dialogs/TextDialog.vue";
import YesNoDialog from "./dialogs/YesNoDialog.vue";
import CancelAction from "./CancelAction.vue";
import ComingBackPanel from "./ComingBackPanel.vue";
import EquipmentView from "./EquipmentView.vue";
import InventoryView from "./InventoryView.vue";
import QuickActions from "./QuickActions.vue";
import SettingsPanel from "./SettingsPanel.vue";
import { keyLike } from "./keyevent";
import { type FinishedScore, type PageMode, SAVED_FAREWELL } from "./mode";
import MapView from "./MapView.vue";
import Minimap from "./Minimap.vue";
import type { Viewport } from "../port/minimap";
import MenuBar from "./MenuBar.vue";
import { leavesDungeon } from "../port/hints";
import { HINTS_KEY, useHints } from "./hints";
import MessageView from "./MessageView.vue";
import { REPLAY_SPEEDS } from "./replay-bar";
import ReplayBar from "./ReplayBar.vue";
import ShadowBar from "./ShadowBar.vue";
import StatsView from "./StatsView.vue";
import TipPopover from "./TipPopover.vue";
import { gameMenus } from "./game/menus";
import { useShortcuts } from "./game/shortcuts";
import type { SettingsPage } from "./game/settings";
import { useTileSets } from "./game/tile-sets";
import { DEFAULT_CELL, saveAscii, savedAscii, useViewSettings } from "./game/view-settings";
import { useMapEffects } from "./game/map-effects";

const props = defineProps<{
  /** The recording of the game this page just played, to replay in place of what the address asks for. */
  handedOver?: string;
}>();
/** replay: replays the game this page just played: this App goes, and another comes with `handedOver`. */
const emit = defineEmits<{ replay: [text: string] }>();

/** How long a game coming back can take before the page says so. */
const COMING_BACK_AFTER_MS = 500;
// only the game and watch pages load this, so anywhere else is taken as offline, which reaches nothing
const PLACE = placeOf(location.pathname) ?? { mode: "offline", page: "play" };
const LANDING_PATH = homeAddress(PLACE.mode);
// online, the core's list holds only this browser's games, while the site's high scores hold everyone's
const unshown = (request: GameRequest) => PLACE.mode === "online" && request.kind === "text" && isHighScoreList(request.lines);

interface Pending {
  id: number;
  request: Exclude<GameRequest, { kind: "key" } | { kind: "poskey" }>;
  /** Text typed ahead into a # or getlin prompt. */
  typed?: string;
}

/** Keeps the address naming the chapter the replay was sent to, or nothing once it's sent elsewhere. */
function movedTo(line: number | null): void {
  const address = new URL(location.href);
  for (const name of ["line", "turn", "play"]) address.searchParams.delete(name);
  if (line !== null) address.searchParams.set("line", String(line));
  if (address.href !== location.href) history.replaceState(history.state, "", address);
}

// the address asks for a replay, in place of playing: of the last finished game here, or of an online game from the server
const watched = PLACE.mode === "online" && PLACE.page === "watch" ? watchedGame(location.search) : null;
const replay = shallowRef<{ text: string | null; loading?: boolean } | null>(
  props.handedOver !== undefined ? { text: props.handedOver } : PLACE.page !== "watch" ? null : PLACE.mode === "online" ? { text: null, loading: !!watched } : { text: lastGame() },
);
const chapters = shallowRef<Chapter[]>([]);
if (watched) loadChapters(watched).then((c) => (chapters.value = c), (e) => console.warn("couldn't load the game's chapters", e));
if (watched && props.handedOver === undefined)
  finishedGameRecording(watched).then(
    (text) => (replay.value = { text }),
    (e) => {
      console.warn("couldn't fetch the game to watch", e);
      replay.value = { text: null };
    },
  );
const replayProgress = shallowRef<ReplayProgress>({ turn: 0, line: 0, playing: true, seeking: false, ended: null });
const replaySpeed = ref(REPLAY_SPEEDS[0].turnsPerSecond);
const replayLastTurn = computed(() => (replay.value?.text && lastTurnIn(replay.value.text)) || 0);
/** The game's recording, once it has ended. */
const recorded = ref<string | null>(null);
/** A finished game's score, on its way from when it was asked for, as long as it's expected to take. */
const scoring = shallowRef<{ startedAt: number; expectedMs: number; preview?: number; score: FinishedScore | null } | null>(null);
// a developer's option: a second core follows the game by its recording, to catch one that would replay differently
let shadow: ShadowClient | null = null;
/** The player has gone on from the end of the game, to replay it here. */
let replayingEnd = false;
let shadowRecording = "";
const shadowStatus = shallowRef<ShadowStatus | null>(null);
const shadowing = !replay.value && shadowWanted();
const notice = ref<string | null>(null);
const setNotice = (text: string | null) => (notice.value = text);
const mode: PageMode | null = replay.value ? null : PLACE.mode === "online" ? onlineMode(setNotice) : offlineMode(setNotice);
const gameLost = ref(false);
let unseen = !!mode?.dropsUnseenKeys;
const state = shallowRef(initialState());
const say = (text: string) => (state.value = applyEvents(state.value, [{ type: "message", text, attr: 0 }]));
const { sheet, tileSet, imported, setTileSet, importTileSets, removeTileSet } = useTileSets({
  say,
  broken: (error) => (state.value = { ...state.value, error }),
  tileFile: () => state.value.tileFile,
});
// shown only once the wait is long enough to notice, so a quick return doesn't flash it
const comingBackShown = ref(false);
watch(
  () => state.value.comingBack !== null,
  (comingBack, _, onCleanup) => {
    if (!comingBack) return void (comingBackShown.value = false);
    const timer = setTimeout(() => (comingBackShown.value = true), COMING_BACK_AFTER_MS);
    onCleanup(() => clearTimeout(timer));
  },
  { immediate: true },
);
const pending = shallowRef<Pending | null>(null);
const playing = ref(false);
const settingsOpen = ref(false);
const about = ref(false);
const choosingFont = ref(false);
// the browser's own dialogs, during which the game hears no keys
const ownDialog = computed(() => settingsOpen.value || about.value || choosingFont.value);
const view = useViewSettings();
const mapView = ref<InstanceType<typeof MapView> | null>(null);
const mapViewport = shallowRef<Viewport | null>(null);
const { cell, zoom, textSize, setTextSize, showInventory, setShowInventory, sidebarShown, resizeInventory, showToolbar, showMinimap, centerHero, asciiFont } = view;
useShortcuts(playing, view);
// the cursor is on the hero whenever the game waits for a command
const sounds = new SoundChooser(undefined, undefined, () => state.value.cursor);
const deaf = computed(() => (state.value.status.BL_CONDITION?.text ?? "").split(" ").includes("DEAF"));
const hearEffects = computed(() => view.soundOn.value && view.effects.value && !deaf.value);
watch(view.soundOn, setBeepOn, { immediate: true });
watch(
  [view.soundOn, view.effects, view.effectsVolume, view.ambienceVolume],
  ([on, effects, effectsVolume, ambienceVolume]) => setVolumes(on && effects ? effectsVolume / 100 : 0, on ? ambienceVolume / 100 : 0),
  { immediate: true },
);
const packKnown = ref(new Set<string>());
const knownFiles = new Map<string, string[]>();
const loading = new Set<string>();
// asked again on each new place, in case it couldn't be had before
const knowPack = async (id: SoundPackId) => {
  const dir = soundPack(id).dir;
  if (!dir || packKnown.value.has(id) || loading.has(id)) return;
  loading.add(id);
  const files = await packFiles(dir);
  loading.delete(id);
  if (!files.length) return;
  sounds.knowFiles(id, files);
  knownFiles.set(id, files);
  packKnown.value = new Set([...packKnown.value, id]);
};
// once the game is running, so they don't share the connection with the game's own download
const preloaded = new Set<string>();
watch([view.soundPack, packKnown, () => state.value.started], ([id, known, started]) => {
  if (!started || !known.has(id) || preloaded.has(id)) return;
  preloaded.add(id);
  void preloadSounds(soundPack(id).preload?.(new Set(knownFiles.get(id))) ?? []);
});
watch([view.soundPack, () => state.value.place], ([id]) => void knowPack(id), { immediate: true });
const loop = computed(() => {
  void packKnown.value;
  const { started, gameOver, place } = state.value;
  if (!view.soundOn.value || !view.ambience.value || deaf.value || !started || gameOver !== null) return null;
  return sounds.loop(view.soundPack.value, place);
});
watch(
  () => (loop.value ? `${loop.value.file} ${loop.value.volume}` : null),
  (now, before) => void playLoop(loop.value, before && now ? 2500 : 1500),
);
onBeforeUnmount(() => void playLoop(null, 500));
watch(
  () => state.value.status.BL_TIME?.text,
  (turn, before) => {
    if (turn === undefined || before === undefined || !loop.value) return;
    void playSounds(sounds.accent(view.soundPack.value, state.value.place), "ambience");
  },
);
// what the hero can do where they stand, as of the last command prompt
const hereActions = ref("");
const hints = useHints(
  () => !replay.value && state.value.gameOver === null,
  () => state.value.status.hero_kind?.text ?? "",
);
provide(HINTS_KEY, hints);
const { open: hintOpen } = hints.toggletip;
// what a hint was opened on may have gone
watch([state, hereActions, showToolbar], hints.toggletip.sync, { flush: "post" });
// the core's options menu can switch it too, which comes back as state.asciiMap
const ascii = computed(() => state.value.asciiMap ?? savedAscii());
// non-zero only while the core waits for a command with no keys queued
let inventoryKey = 0;
let pendingPick: string | null = null;
// keys typed while the core is busy: each goes to the next thing that asks, as in tty
let typeAhead: KeyLike[] = [];
const chords = new ArrowChords();
const waiting = ref(false);
// the core's direction keys while it waits for a key, which arrows and the keypad type
let directions = "";
let answered = 0;

const show = (p: Pending | null) => (pending.value = p);

// the extended command key while the core waits for a command, with no keys typed ahead: the menu
// bar's commands are only for then, and run as that key and the command's name
let commandKey = 0;
const commanding = ref(false);
const wizard = ref(false);
const setCommandKey = (key: number) => {
  commandKey = key;
  commanding.value = key !== 0;
};
let pendingCommand: string | null = null;
let repeatKey = 0;
const runCommand = (name: string) => {
  if (!commandKey || pending.value) return;
  // as an extended command it would clear the command it repeats
  if (name === "repeat" && repeatKey) return sendCode(repeatKey);
  pendingCommand = name;
  sendCode(commandKey);
};
// #hereaction, then the action's name for the line it asks for
const runHereAction = (name: string) => {
  if (!commandKey || pending.value) return beep();
  const key = (k: string) => ({ key: k, ctrlKey: false, altKey: false, metaKey: false });
  typeAhead.push(...[...name].map(key), key("Enter"));
  runCommand("hereaction");
};

const sendCode = (code: number) => {
  waiting.value = false;
  inventoryKey = 0;
  setCommandKey(0);
  state.value = nextBatch(state.value);
  client.key(code);
};

const sendKey = (k: KeyLike) => {
  const code = directions ? commandInputKey(k, directions) : keyCode(k);
  if (code !== null) sendCode(code);
};

const effects = useMapEffects(state, view, () => !!replay.value, (level, at) => {
  mapView.value?.showBanner("Level Up!", `Experience level ${level}`);
  if (at) mapView.value?.showRing(at.x, at.y);
});

const client = new GameClient({
  events: (events) => {
    const map = state.value.map;
    state.value = applyEvents(state.value, events);
    effects.events(events, map);
    mode?.events(events);
    for (const e of events) {
      if (e.type === "bell") beep();
      if (e.type === "fx" && hearEffects.value) for (const fx of e.events) void playSounds(sounds.event(view.soundPack.value, fx));
      if (e.type === "message" && !e.past && hearEffects.value) void playSounds(sounds.message(view.soundPack.value, e.text));
      if (e.type === "game_lost") gameLost.value = true;
      if (e.type === "text_size") view.optionsTextSize(e.size, e.atStart);
      // a replayed game's options are its player's, not to be kept as this one's
      if (e.type === "options_file" && !replay.value)
        try {
          localStorage.setItem(OPTIONS_KEY, savedOptionsFile(e.text, BASE_OPTIONS));
        } catch {}
      if (e.type === "keep_option" && !replay.value) keepOptions(keptOption(savedOptions(), e.option));
      if (e.type === "recording") {
        mode?.finished(e.text);
        recorded.value = e.text;
        const asked = replay.value ? null : mode?.score?.();
        if (asked) {
          scoring.value = { startedAt: Date.now(), expectedMs: asked.expectedMs, ...(asked.preview === undefined ? {} : { preview: asked.preview }), score: null };
          void asked.score.then(async (score) => {
            scoring.value = scoring.value && { ...scoring.value, score };
            // a scored game's own page is where it ends, unless the player is already watching it here
            if (score.kind !== "scored" || replayingEnd) return;
            await mode?.leaving();
            if (!replayingEnd) location.assign(score.address);
          });
        }
      }
      if (e.type === "recorded_before") {
        shadowRecording = e.text;
        shadow?.before(e.text);
      }
      if (e.type === "recorded" && shadow) {
        if (e.lines.length) shadowRecording += `${e.lines.join("\n")}\n`;
        shadow.lines(e.lines, e.atPrompt);
      }
    }
  },
  seedWanted: (id, turn) => {
    void mode?.seed(turn).then((answer) => answer && client.seedReply(id, answer));
  },
  bonesWanted: (id, level) => {
    void mode?.bones?.(level).then((answer) => answer && client.bonesReply(id, answer.bones));
  },
  request: (id, request) => {
    // not while picking a square, when the cursor isn't the hero
    if (request.kind !== "poskey" || request.commandKey) effects.waiting();
    if (unseen) {
      unseen = false;
      typeAhead = [];
    }
    // a pick is for the menu the inventory key opens next, or nothing
    const letter = pendingPick;
    pendingPick = null;
    // a command for a prompt that didn't come is for none
    const command = pendingCommand;
    pendingCommand = null;
    if (request.kind === "key" || request.kind === "poskey") {
      directions = request.kind === "poskey" ? request.directions : "";
      const next = typeAhead.shift();
      if (next) return sendKey(next);
      waiting.value = true;
      inventoryKey = request.kind === "poskey" ? request.inventoryKey : 0;
      setCommandKey(request.kind === "poskey" ? request.commandKey : 0);
      repeatKey = request.kind === "poskey" ? request.repeatKey : 0;
      if (request.kind === "poskey" && request.commandKey) hereActions.value = request.hereActions;
      if (request.kind === "poskey") wizard.value = request.wizard;
      return;
    }
    waiting.value = false;
    inventoryKey = 0;
    setCommandKey(0);
    if (unshown(request)) return client.answer(id, { kind: "text" });
    // an arrow held as a dialog opens is its first key, as it was before chords
    typeAhead.push(...chords.up());
    if (command && request.kind === "ext_cmd") return client.answer(id, { kind: "ext_cmd", index: request.commands.find((c) => c.name === command)?.index ?? -1 });
    if (request.kind === "ext_cmd" || request.kind === "getlin") {
      const line = takeLine(typeAhead);
      if (line.end === "escape") return client.answer(id, request.kind === "getlin" ? { kind: "getlin", text: null } : { kind: "ext_cmd", index: -1 });
      if (line.end === "return") {
        if (request.kind === "getlin") return client.answer(id, { kind: "getlin", text: line.text });
        const run = commandToRun(request.commands, line.text, listCommands(request.commands, line.text)[0]);
        return client.answer(id, { kind: "ext_cmd", index: run?.index ?? -1 });
      }
      return show({ id, request, typed: line.text });
    }
    if (letter && request.kind === "menu") {
      const item = request.items.find((i) => i.identifier !== 0 && i.accelerator === letter);
      if (item) {
        client.answer(id, { kind: "menu", selection: [{ identifier: item.identifier, count: -1 }] });
        return;
      }
    }
    show({ id, request });
  },
  replay: (message) => {
    if (message.type === "replay_state") {
      state.value = message.state;
      effects.jumped();
    }
    else replayProgress.value = message.progress;
  },
});
onBeforeUnmount(() => {
  client.stop();
  shadow?.stop();
});
const replayHere = (text: string) => {
  replayingEnd = true;
  // what leaving the page would have done, and what it still has to do once the replay's page goes
  mode?.closing();
  window.addEventListener("pagehide", () => mode?.closing());
  history.replaceState(history.state, "", mode!.replayAddress());
  emit("replay", text);
};

const importInput = ref<HTMLInputElement | null>(null);
const chooseFiles = (e: Event) => {
  const input = e.currentTarget as HTMLInputElement;
  const files = [...(input.files ?? [])];
  // so choosing the same file again is still a change
  input.value = "";
  void importTileSets(files).then((chosen) => {
    if (chosen && ascii.value) toggleAscii.value?.(false);
  });
};

const type = (keys: KeyLike[]) => {
  for (const k of keys) {
    if (waiting.value) sendKey(k);
    else typeAhead.push(k);
  }
};
const onKey = (e: KeyboardEvent) => {
  if (!playing.value || pending.value || replay.value) return;
  const k = keyLike(e);
  if (keyCode(k) === null && k.code !== "Numpad5") return;
  e.preventDefault();
  type(chords.down(k));
};
const onRelease = () => type(chords.up());
onMounted(() => {
  window.addEventListener("keydown", onKey);
  window.addEventListener("keyup", onRelease);
  window.addEventListener("blur", onRelease);
});
onBeforeUnmount(() => {
  window.removeEventListener("keydown", onKey);
  window.removeEventListener("keyup", onRelease);
  window.removeEventListener("blur", onRelease);
});

watch(
  () => state.value.asciiMap,
  (on) => {
    if (on !== null && !replay.value) saveAscii(on);
  },
);
// a replay waits out a walk only where the map slides it
watch(
  () => mapView.value?.walksDrawn,
  (drawn) => {
    if (replay.value && drawn !== undefined) client.replayControl({ action: "walks", drawn });
  },
);

// keys typed before a dialog opened are its first keys, once its listeners are attached
watch(pending, (p) =>
  nextTick(() => {
    if (p !== pending.value) return;
    // but not these, whose first key could destroy a game the player hasn't been asked about yet
    if (p?.request.kind === "yn" && ["ynr", "yrn"].includes(p.request.choices)) typeAhead = [];
    while (p && pending.value === p && answered !== p.id && typeAhead.length) {
      const k = typeAhead.shift()!;
      window.dispatchEvent(new KeyboardEvent("keydown", { ...k, cancelable: true }));
    }
  }),
);

const answer = (a: Answer) => {
  const p = pending.value;
  // a replay answers its prompts itself
  if (!p || replay.value) return;
  answered = p.id;
  client.answer(p.id, a);
  show(null);
};

const chooseItem = (letter: string) => {
  const key = inventoryKey;
  if (!key || pending.value) return beep();
  inventoryKey = 0;
  setCommandKey(0);
  waiting.value = false;
  pendingPick = letter;
  state.value = nextBatch(state.value);
  client.key(key);
};

const closing = () => mode?.closing();
onMounted(() => window.addEventListener("pagehide", closing));
onBeforeUnmount(() => window.removeEventListener("pagehide", closing));

const start = async (name: string) => {
  wakeBeep();
  wakeSounds();
  playing.value = true;
  const assetBase = new URL(import.meta.env.BASE_URL, location.href).href;
  const options = `name:${name}`;
  const config = configFile(`${BASE_OPTIONS}${ascii.value ? ",ascii_map" : ""}`, savedOptions());
  if (!mode) return;
  const started = await mode.start({ name, assetBase, options, config, shadowed: shadowing });
  if (started) client.start(started);
};

watch(
  [sheet, replay],
  ([loaded, r]) => {
    if (r) {
      if (r.loading) return;
      // one from the server that can't be had says so instead
      if (!r.text) {
        if (!watched) location.replace(LANDING_PATH);
      } else if (loaded && !playing.value) {
        playing.value = true;
        const text = r.text;
        // an online game's bones are the server's
        const bones =
          PLACE.mode === "online"
            ? bonesForReplay(text).catch((e: unknown) => {
                console.warn("couldn't fetch the game's bones", e);
                return {};
              })
            : Promise.resolve(undefined);
        void bones.then((given) => {
          client.replay(new URL(import.meta.env.BASE_URL, location.href).href, text, replaySpeed.value, given);
          // a link to a moment in the game
          const at = watched ? startingPoint(location.search) : null;
          if (at) client.replayControl({ action: "seek", ...at });
        });
      }
      return;
    }
    const name = playerName(new URLSearchParams(location.search).get("name") ?? savedName(PLACE.mode));
    if (!name) location.replace(LANDING_PATH);
    else if (loaded && !playing.value) {
      if (shadowing) shadow = new ShadowClient(new URL(import.meta.env.BASE_URL, location.href).href, (s) => (shadowStatus.value = s));
      void start(name);
    }
  },
  { immediate: true },
);

// replace: Back from the landing page shouldn't start another game
watch(
  () => state.value.gameOver,
  (over) => {
    if (replay.value || over !== SAVED_FAREWELL) return;
    void mode?.leaving().then(() => location.replace(LANDING_PATH));
  },
);

// absent until the core has read its options, which would overrule a switch made before; and in a replay,
// where the switch is part of the recording
const toggleAscii = computed(() =>
  state.value.status.BL_TITLE && !replay.value
    ? (on: boolean) => {
        state.value = { ...state.value, asciiMap: on };
        saveAscii(on);
        client.asciiMap(on);
      }
    : undefined,
);
const menus = computed(() =>
  gameMenus({
    commanding: commanding.value,
    ownDialog: ownDialog.value,
    asking: !!pending.value,
    replaying: !!replay.value,
    gameOver: state.value.gameOver !== null,
    wizard: wizard.value,
    runCommand,
    // a new online game is chosen at home, where its time zone is
    newGame: () => (replay.value ? location.assign(PLACE.mode === "online" ? LANDING_PATH : playAddress("offline")) : location.reload()),
    settingsAllowed: settingsAllowed.value,
    openSettings: () => (settingsOpen.value = true),
    soundOn: view.soundOn.value,
    setSoundOn: view.setSoundOn,
    about: () => (about.value = true),
    ascii: ascii.value,
    toggleAscii: toggleAscii.value,
    centerHero: centerHero.value,
    setCenterHero: view.setCenterHero,
    zoom,
    fit: view.fit.value,
    setFit: view.setFit,
    textSize: textSize.value,
    setTextSize,
    showInventory: showInventory.value,
    setShowInventory,
    showToolbar: showToolbar.value,
    setShowToolbar: view.setShowToolbar,
    showMinimap: showMinimap.value,
    setShowMinimap: view.setShowMinimap,
  }),
);
// as the menu's Settings item: only while the game waits for a command, has ended, or replays, so no question comes up over it
const settingsAllowed = computed(() => !pending.value && !ownDialog.value && (commanding.value || state.value.gameOver !== null || !!replay.value));
const settingsPage = computed<SettingsPage>(() => ({
  soundOn: view.soundOn.value,
  setSoundOn: view.setSoundOn,
  soundPack: view.soundPack.value,
  setSoundPack: view.setSoundPack,
  effects: view.effects.value,
  setEffects: view.setEffects,
  effectsVolume: view.effectsVolume.value,
  ambience: view.ambience.value,
  setAmbience: view.setAmbience,
  ambienceVolume: view.ambienceVolume.value,
  setVolume: view.setVolume,
  playSample: () => void playSounds(sounds.sample(view.soundPack.value)),
  restoreSoundDefaults: view.restoreSoundDefaults,
  ascii: ascii.value,
  toggleAscii: toggleAscii.value,
  tileSet: tileSet.value,
  imported: imported.value,
  setTileSet,
  importTileSet: () => importInput.value?.click(),
  removeTileSet: (set) => void removeTileSet(set),
  // it switches to ASCII mode, and no question should come up over it
  chooseFont: (ascii.value || toggleAscii.value) && (commanding.value || state.value.gameOver !== null) ? () => (choosingFont.value = true) : undefined,
  combatNumbers: view.combatNumbers.value,
  setCombatNumbers: view.setCombatNumbers,
  statusChanges: view.statusChanges.value,
  setStatusChanges: view.setStatusChanges,
  xpGained: view.xpGained.value,
  setXpGained: view.setXpGained,
  statusAuras: view.statusAuras.value,
  setStatusAuras: view.setStatusAuras,
  animateAttacks: view.animateAttacks.value,
  setAnimateAttacks: view.setAnimateAttacks,
  animateDeaths: view.animateDeaths.value,
  setAnimateDeaths: view.setAnimateDeaths,
  animateMovement: view.animateMovement.value,
  setAnimateMovement: view.setAnimateMovement,
  restoreDisplayDefaults: () => {
    view.setCombatNumbers(true);
    view.setStatusChanges(true);
    view.setXpGained(true);
    view.setStatusAuras(true);
    view.setAnimateAttacks(true);
    view.setAnimateDeaths(true);
    view.setAnimateMovement(true);
    view.setAsciiFont(null);
    setTileSet(DEFAULT_TILE_SET, true);
    if (ascii.value) toggleAscii.value?.(false);
  },
  hints: { show: hints.show.value, anySeen: hints.anySeen.value, setShow: hints.setShow, reset: hints.reset },
  options: savedOptions,
  saveOptions: keepOptions,
}));

const fontChosen = (font: AsciiFont | null | undefined) => {
  choosingFont.value = false;
  if (font === undefined) return;
  view.setAsciiFont(font);
  // choosing a font is choosing to see it, as in Cocoa
  if (font && !ascii.value) toggleAscii.value?.(true);
};
const downloadDebug = async () => {
  const text = recorded.value ?? shadowRecording;
  const { files, bones } = await client.files(namedBones(text));
  const made = { recording: text, files, bones, shadow: shadowStatus.value };
  downloadText(buildDebugPackage(made), debugPackageName());
};
const replayControl = (control: Parameters<typeof client.replayControl>[0]) => {
  if (control.action === "speed") replaySpeed.value = control.turnsPerSecond;
  // the address names where the replay was sent only while it's there
  if (control.action === "seek" && "turn" in control) movedTo(null);
  client.replayControl(control);
};
const clickMap = (x: number, y: number, button: number) => {
  if (pending.value || state.value.gameOver !== null || replay.value) return;
  waiting.value = false;
  inventoryKey = 0;
  setCommandKey(0);
  state.value = nextBatch(state.value);
  client.click(x, y, button);
};
const describe = (x: number, y: number) => client.describe(x, y);
const showInventoryAgain = () => setShowInventory(true);
const letGo = (id: number) => (state.value = { ...state.value, letGo: id });
const replayAgain = computed(() => {
  const text = recorded.value;
  return text !== null && replayable(text) ? () => replayHere(text) : undefined;
});
const newGame = () => location.reload();
const quit = () => location.replace(LANDING_PATH);
const passOn = (k: KeyLike) => typeAhead.unshift(k);
const textDone = (next?: KeyLike) => {
  if (next) passOn(next);
  answer({ kind: "text" });
};
</script>

<template>
  <div v-if="state.error" class="fatal">{{ state.error }}</div>
  <div v-else-if="watched && replay && !replay.loading && !replay.text" class="fatal">This game can't be watched. If it ended just now, try again in a few minutes. <a :href="LANDING_PATH">Back to the home page</a></div>
  <div v-else-if="gameLost" class="fatal">Sorry, this game can't be brought back. <a :href="mode?.newGameAddress()">Start a new game</a></div>
  <div v-else-if="!sheet" class="loading">Loading tiles…</div>
  <div v-else-if="!playing" class="loading">Loading…</div>
  <div v-else class="app" :data-commanding="commanding || undefined">
    <div v-if="notice" class="server-waiting" role="status">{{ notice }}</div>
    <MenuBar :menus="menus" />
    <input ref="importInput" type="file" accept=".png,.bmp,image/png,image/bmp" multiple hidden @change="chooseFiles" />
    <div class="game">
      <div class="main-area">
        <header class="top">
          <StatsView :fields="state.status" />
          <EquipmentView :equipment="state.equipment" :inventory="state.inventory" :sheet="sheet" @choose="chooseItem" />
          <MessageView :messages="state.messages" :batch="state.batch" :let-go="state.letGo" @let-go="letGo" />
        </header>
        <SignInNote v-if="mode?.kind === 'online'" :status="state.status" :ready="commanding" :over="state.gameOver !== null" :before-leaving="() => mode!.leaving()" />
        <MapView
          :state="state"
          :effects="effects.shown.value"
          :sheet="sheet"
          :cell="cell"
          :scale="cell / DEFAULT_CELL"
          :ascii-font="asciiFont"
          :ascii="ascii"
          :center-hero="centerHero"
          :animate-movement="view.animateMovement.value"
          :describe="describe"
          :on-zoom="zoom"
          :on-show-inventory="showInventory ? undefined : showInventoryAgain"
          :on-click="clickMap"
          :on-view="(v: Viewport) => (mapViewport = v)"
          :fit="view.fit.value"
          :on-fit="(c: number) => (view.fitCell.value = c)"
          :on-set-fit="view.setFit"
          :on-ascii="toggleAscii"
          ref="mapView"
        >
          <template #controls>
            <button class="map-button" :aria-label="view.soundOn.value ? 'Turn Sound Off' : 'Turn Sound On'" :title="view.soundOn.value ? 'Turn Sound Off' : 'Turn Sound On'" @click="view.setSoundOn(!view.soundOn.value)">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linejoin="round">
                <path d="M2 6h3l4-3v10l-4-3H2z" fill="currentColor" />
                <path v-if="view.soundOn.value" d="M11 5.5a3.5 3.5 0 0 1 0 5M12.8 3.5a6 6 0 0 1 0 9" stroke-linecap="round" />
                <path v-else d="M11 6l4 4M15 6l-4 4" stroke-linecap="round" />
              </svg>
            </button>
            <button class="map-button" aria-label="Settings" title="Settings" :disabled="!settingsAllowed" @click="settingsOpen = true">
              <svg viewBox="0 0 16 16" width="14" height="14" aria-hidden="true" fill="none" stroke="currentColor" stroke-width="1.3">
                <path d="M13.10 6.23 L15.03 6.46 L15.03 9.54 L13.10 9.77 L12.86 10.36 L14.06 11.88 L11.88 14.06 L10.36 12.86 L9.77 13.10 L9.54 15.03 L6.46 15.03 L6.23 13.10 L5.64 12.86 L4.12 14.06 L1.94 11.88 L3.14 10.36 L2.90 9.77 L0.97 9.54 L0.97 6.46 L2.90 6.23 L3.14 5.64 L1.94 4.12 L4.12 1.94 L5.64 3.14 L6.23 2.90 L6.46 0.97 L9.54 0.97 L9.77 2.90 L10.36 3.14 L11.88 1.94 L14.06 4.12 L12.86 5.64Z" stroke-linejoin="round" />
                <circle cx="8" cy="8" r="2.2" />
              </svg>
            </button>
          </template>
          <template #toolbar>
            <!-- the core waits for a key, but not a command: a map position, say -->
            <CancelAction v-if="waiting && !commanding && !pending && !replay && state.gameOver === null" @cancel="sendCode(27)" />
            <QuickActions
              v-else-if="showToolbar && !replay && state.gameOver === null"
              :names="hereActions"
              :leaves-dungeon="leavesDungeon(state.status.dungeon_name?.text ?? '', Number(state.status.dungeon_level?.text))"
              @run="runHereAction"
            />
          </template>
        </MapView>
      </div>
      <InventoryView v-if="showInventory" :items="state.inventory" :sheet="sheet" :width="sidebarShown" @choose="chooseItem" @hide="setShowInventory(false)" @resize="resizeInventory">
        <template #bottom>
          <Minimap v-if="showMinimap && mapViewport?.overflows" :state="state" :view="mapViewport" :width="sidebarShown - 16" :on-go="(x, y) => mapView?.goTo(x, y)" />
        </template>
      </InventoryView>
      <div v-if="!state.started" class="overlay-note">Starting…</div>
      <ComingBackPanel v-if="comingBackShown && state.comingBack" :progress="state.comingBack" :online="mode?.kind === 'online'" />
      <GameOverDialog
        v-if="!replay && state.gameOver !== null && state.gameOver !== SAVED_FAREWELL && !ownDialog"
        :text="state.gameOver"
        :on-new-game="newGame"
        :on-quit="quit"
        :on-replay="replayAgain"
        :scoring="scoring ?? undefined"
      />
      <TipPopover v-if="hintOpen" :open="hintOpen" @dismiss="hints.toggletip.dismiss" @close="hints.toggletip.close" />
      <SettingsPanel v-if="settingsOpen" :page="settingsPage" :covered="choosingFont" @close="settingsOpen = false" />
      <AboutDialog v-if="about" @close="about = false" />
      <FontDialog v-if="choosingFont" :font="asciiFont" @done="fontChosen" />
      <template v-if="pending">
        <template v-if="pending.request.kind === 'yn'">
          <DirectionDialog v-if="pending.request.directions" :query="pending.request.query" :directions="pending.request.directions" @done="(key) => answer({ kind: 'yn', key: key ?? '\x1b' })" />
          <YesNoDialog
            v-else
            :query="pending.request.query"
            :choices="pending.request.choices"
            :default-choice="pending.request.defaultChoice"
            @done="(key, count) => answer({ kind: 'yn', key: key ?? '\x1b', count })"
          />
        </template>
        <InputDialog v-else-if="pending.request.kind === 'getlin'" :query="pending.request.query" :initial="pending.typed" @done="(text) => answer({ kind: 'getlin', text })" />
        <MenuDialog
          v-else-if="pending.request.kind === 'menu'"
          :key="pending.id"
          :how="pending.request.how"
          :prompt="pending.request.prompt"
          :items="pending.request.items"
          :unlisted="pending.request.unlisted"
          :sheet="sheet"
          @done="(selection) => answer({ kind: 'menu', selection })"
        />
        <TextDialog v-else-if="pending.request.kind === 'text'" :lines="pending.request.lines" @done="textDone" />
        <ExtCommandDialog v-else-if="pending.request.kind === 'ext_cmd'" :commands="pending.request.commands" :initial="pending.typed" @done="(index) => answer({ kind: 'ext_cmd', index })" />
        <PlayerDialog v-else-if="pending.request.kind === 'player'" :choices="pending.request.choices" :sheet="sheet" @done="(pick) => answer({ kind: 'player', ...pick })" @quit="quit" />
      </template>
    </div>
    <ShadowBar v-if="shadowing" :status="shadowStatus" @download="downloadDebug" />
    <ReplayBar
      v-if="replay?.text"
      :progress="replayProgress"
      :last-turn="replayLastTurn"
      :turns-per-second="replaySpeed"
      :control="replayControl"
      :chapters="chapters"
      @chapter="({ line }) => movedTo(line)"
      @download="downloadRecording(replay.text!)"
      @exit="quit"
    />
  </div>
</template>

<style scoped>
/* the Settings panel's edges */
.game { position: relative; }
.main-area { flex: 1; min-width: 0; display: flex; flex-direction: column; }
/* as the map's own zoom buttons */
.map-button { width: 28px; padding: 2px 0; opacity: 0.8; display: inline-flex; align-items: center; justify-content: center; }
.fatal { color: var(--danger); white-space: pre-wrap; font-family: var(--mono); padding: 24px; }
.overlay-note { position: fixed; bottom: 12px; left: 12px; color: var(--muted); }
.server-waiting {
  position: fixed;
  top: 8px;
  left: 50%;
  transform: translateX(-50%);
  z-index: 1000;
  padding: 4px 12px;
  border-radius: 4px;
  background: #000c;
  color: #fff;
}
</style>
