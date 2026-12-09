<script setup lang="ts">
import { computed, ref, watch } from "vue";
import type { MapCell } from "../protocol";
import type { HeroAura } from "../port/aura";
import { WALK_EASING, walkFrames, type Walk } from "../port/walk";
import { AURA_TINTS, TINT_COLORS, TINT_STRENGTHS } from "./aura-tints";
import { type CellLook, drawCell } from "./cell";
import CellSprite from "./CellSprite.vue";
import type { Shown } from "./shown";

/** A status on the hero while it lasts, over its square and moving with it, as NetHack Modern draws them; tiles only. */
const props = defineProps<{
  aura: HeroAura & { x: number; y: number };
  /** What the map shows on the hero's square. */
  cell: MapCell | null;
  look: CellLook;
  /** While the hero lunges or shakes, drawn off its square. */
  away: boolean;
  /** The cursor's colour, when it's on the hero's square. */
  cursor: string | null;
  walk: Shown<Walk> | null;
}>();

const el = ref<HTMLElement | null>(null);
const place = computed(() => {
  const { width: w, height: h } = props.look;
  return { transform: `translate(${props.aura.x * w}px, ${props.aura.y * h}px)`, width: `${w}px`, height: `${h}px`, "--h": `${h}px` };
});
// sliding along the hero's walk as the hero's picture does
watch([() => props.walk, el], ([walk, el]) => {
  if (!el) return;
  for (const a of el.getAnimations()) a.cancel();
  if (!walk) return;
  const slide = el.animate(walkFrames(walk.path), { duration: walk.ms, easing: WALK_EASING, fill: "both" });
  slide.startTime = walk.at - (walk.gone ?? 0);
});

// the hero coloured, over the map's own picture of it
const picture = computed(() => ((props.aura.tint || props.aura.air) && props.cell?.creature ? props.cell : null));
const colour = computed(() => (props.aura.tint === "stoning" ? null : (props.aura.tint ?? "air")));
// the picture's outline, so the sheen falls on the stone and not the floor around it
const sheenMask = computed(() => {
  const cell = props.aura.tint === "stoning" ? picture.value : null;
  const canvas = document.createElement("canvas");
  const ctx = cell && canvas.getContext("2d");
  if (!ctx) return null;
  canvas.width = props.look.width;
  canvas.height = props.look.height;
  ctx.imageSmoothingEnabled = props.look.smooth;
  drawCell(ctx, props.look, cell, 0, 0, false);
  return { maskImage: `url(${canvas.toDataURL()})` };
});

// an Archimedean spiral, two turns out from the middle, in a 20-unit box
const SWIRL = Array.from({ length: 49 }, (_, i) => {
  const a = (i / 48) * 4 * Math.PI;
  const r = (i / 48) * 9;
  return `${i ? "L" : "M"}${(r * Math.cos(a)).toFixed(2)} ${(r * Math.sin(a)).toFixed(2)}`;
}).join("");
</script>

<template>
  <div ref="el" class="aura" :style="place" aria-hidden="true">
    <div v-if="picture" class="aura-hero" :class="{ away }">
      <CellSprite
        v-if="colour"
        :cell="picture"
        :look="look"
        :tint="AURA_TINTS[colour]"
        class="aura-tint"
        :class="colour"
        :style="{ '--strength': TINT_STRENGTHS[colour] }"
      />
      <div v-else class="aura-stone">
        <CellSprite :cell="picture" :look="look" />
        <div class="aura-sheen" :style="sheenMask" />
      </div>
    </div>
    <div v-if="aura.tint && aura.tint !== 'stoning'" class="aura-halo" :class="aura.tint" :style="{ '--tint': TINT_COLORS[aura.tint] }" />
    <template v-if="aura.air">
      <div class="aura-shadow" />
      <div class="aura-underglow" :style="{ '--tint': TINT_COLORS.air }" />
    </template>
    <div v-if="picture && cursor" class="aura-cursor" :style="{ '--cursor': cursor }" />
    <div v-if="aura.glow" class="aura-glow" />
    <div v-if="aura.head === 'stunned'" class="aura-stars">
      <span v-for="i in 3" :key="i" class="aura-star" :style="{ '--i': i - 1 }">✦</span>
    </div>
    <svg v-else-if="aura.head === 'confused'" class="aura-swirl" viewBox="-10 -10 20 20"><path :d="SWIRL" /></svg>
    <div v-else-if="aura.head === 'asleep'" class="aura-sleep">
      <span v-for="i in 3" :key="i" class="aura-z" :style="{ '--i': i - 1 }">z</span>
    </div>
  </div>
</template>

<style scoped>
.aura { position: absolute; left: 0; top: 0; pointer-events: none; }
.aura-stars { position: absolute; left: 0; top: -22%; width: 100%; height: 44%; }
.aura-star {
  position: absolute; left: 0; top: 0; font-size: calc(var(--h) * 0.26); line-height: 1; color: #ffd84a;
  text-shadow: 0 0 2px #000, 0 0 3px #000; offset-path: ellipse(40% 32% at 50% 50%); offset-rotate: 0deg;
  animation: aura-orbit 1.6s linear infinite; animation-delay: calc(var(--i) * -0.5333s);
}
@keyframes aura-orbit {
  from { offset-distance: 0%; }
  to { offset-distance: 100%; }
}
.aura-swirl {
  position: absolute; left: 30%; top: -24%; width: 40%; height: 40%; fill: none; stroke: #c49bff; stroke-width: 2.2; stroke-linecap: round;
  filter: drop-shadow(0 0 1px #000); animation: aura-spin 2.4s linear infinite;
}
@keyframes aura-spin {
  to { transform: rotate(-360deg); }
}
.aura-sleep { position: absolute; left: 55%; top: -10%; width: 40%; height: 40%; }
.aura-z {
  position: absolute; left: 0; bottom: 0; font: 700 calc(var(--h) * 0.28) / 1 var(--font); color: #cfe3ff;
  text-shadow: 0 0 2px #000, 0 0 3px #000; opacity: 0; animation: aura-z 2.4s ease-out infinite; animation-delay: calc(var(--i) * -0.8s);
}
@keyframes aura-z {
  from { transform: translate(0, 0) scale(0.6); opacity: 0; }
  15% { opacity: 1; }
  to { transform: translate(60%, -140%) scale(1.25); opacity: 0; }
}
.aura-glow {
  position: absolute; left: 0; top: 30%; width: 100%; height: 70%; border-radius: 50%;
  background: radial-gradient(closest-side, rgba(255, 80, 50, 0.6), rgba(255, 80, 50, 0)); mix-blend-mode: screen;
  animation: aura-glow 1.6s ease-in-out infinite alternate;
}
@keyframes aura-glow {
  from { opacity: 0.45; }
  to { opacity: 1; }
}
/* the hero's colour while a status lasts, fading in and out over the map's picture of it, and a halo round it */
.aura-hero, .aura-hero canvas, .aura-stone, .aura-sheen, .aura-cursor { position: absolute; left: 0; top: 0; width: 100%; height: 100%; }
.aura-hero.away { visibility: hidden; }
.aura-tint { opacity: var(--strength); }
.aura-tint.slimed { animation: aura-tint 1.6s ease-in-out infinite alternate; }
.aura-tint.sick { animation: aura-tint 2.4s ease-in-out infinite alternate; }
@keyframes aura-tint {
  from { opacity: 0.45; }
  to { opacity: 0.8; }
}
.aura-halo {
  position: absolute; inset: -18%; border-radius: 50%; mix-blend-mode: screen;
  background: radial-gradient(closest-side, transparent 55%, color-mix(in srgb, var(--tint) 55%, transparent) 75%, transparent);
  animation: aura-breathe 1.6s ease-in-out infinite alternate;
}
.aura-halo.sick { animation-duration: 2.4s; }
.aura-halo.paralyzed { animation: aura-tint 2s ease-in-out infinite alternate; }
@keyframes aura-breathe {
  from { opacity: 0.45; transform: scaleX(0.85); }
  to { opacity: 1; transform: scaleX(1.05); }
}
/* levitating or flying: a shadow on the floor below the feet, and a pale glow */
.aura-shadow { position: absolute; left: 22%; bottom: -6%; width: 56%; height: 14%; border-radius: 50%; background: radial-gradient(closest-side, rgba(0, 0, 0, 0.75), rgba(0, 0, 0, 0)); }
.aura-underglow {
  position: absolute; left: 0; bottom: -14%; width: 100%; height: 34%; border-radius: 50%;
  background: radial-gradient(closest-side, color-mix(in srgb, var(--tint) 75%, transparent), transparent); mix-blend-mode: screen;
  animation: aura-breathe 1.8s ease-in-out infinite alternate;
}
/* turning to stone from the feet up, with a sheen across the stone */
.aura-stone { filter: grayscale(1) contrast(0.9) brightness(1.15); animation: aura-stoning 3s ease-in-out both; }
@keyframes aura-stoning {
  from { clip-path: inset(85% 0 0 0); }
  to { clip-path: inset(10% 0 0 0); }
}
.aura-sheen {
  mask-size: 100% 100%; background: linear-gradient(115deg, transparent 35%, rgba(255, 255, 255, 0.35) 50%, transparent 65%) no-repeat; background-size: 250% 100%;
  mix-blend-mode: overlay; animation: aura-sheen 2.6s ease-in-out infinite;
}
@keyframes aura-sheen {
  from { background-position: 120% 0; }
  to { background-position: -20% 0; }
}
/* the map's cursor, drawn again over the picture that covers it: one pixel inside the square's edge */
.aura-cursor { box-shadow: inset 0 0 0 1px var(--cursor); }
@media (prefers-reduced-motion: reduce) {
  /* still: the stars set round the head, one z, a steady glow, the stone most of the way up, steady colours */
  .aura-star { animation: none; offset-distance: calc(var(--i) * 33.3%); }
  .aura-swirl, .aura-glow, .aura-z, .aura-sheen, .aura-underglow, .aura-tint[class], .aura-halo[class] { animation: none; }
  .aura-z:first-child { opacity: 1; }
  .aura-stone { animation: none; clip-path: inset(25% 0 0 0); }
}
</style>
