<script setup lang="ts">
import { onMounted, ref, watch } from "vue";
import type { MapCell } from "../protocol";
import { MAP_BACKGROUND } from "./ascii";
import { type CellLook, drawCell } from "./cell";
import { WALK_EASING, walkFrames, type Walk } from "../port/walk";
import type { Shown } from "./shown";
import type { SpriteTint } from "./aura-tints";

/** One square's picture drawn over the map, as a creature dies, lunges, shakes or walks. */
const props = defineProps<{
  cell: MapCell;
  look: CellLook;
  /** With its floor, on the map's background, rather than the creature alone. */
  whole?: boolean;
  /** A colour blended into the creature; ignored with `whole`, as the floor would be cut away. */
  tint?: SpriteTint | null;
  /** The cursor's colour, to draw it round the square. */
  cursor?: string | null;
  /** Slides along the walk's path, from the square at the map's top left. */
  walk?: Pick<Shown<Walk>, "path" | "ms" | "at" | "gone">;
}>();

const canvas = ref<HTMLCanvasElement | null>(null);

const draw = () => {
  const ctx = canvas.value?.getContext("2d");
  if (!ctx) return;
  const { width: w, height: h } = props.look;
  ctx.imageSmoothingEnabled = props.look.smooth;
  if (props.whole) {
    ctx.fillStyle = MAP_BACKGROUND;
    ctx.fillRect(0, 0, w, h);
  } else {
    ctx.clearRect(0, 0, w, h);
  }
  drawCell(ctx, props.look, props.cell, 0, 0, props.whole);
  if (props.tint && !props.whole) {
    const { color, blend, alpha } = props.tint;
    ctx.save();
    ctx.globalCompositeOperation = blend;
    ctx.globalAlpha = alpha;
    ctx.fillStyle = color;
    ctx.fillRect(0, 0, w, h);
    // the fill also covered the transparent pixels round the creature: cut it back to the creature's outline
    ctx.globalCompositeOperation = "destination-in";
    ctx.globalAlpha = 1;
    drawCell(ctx, props.look, props.cell, 0, 0, false);
    ctx.restore();
  }
  if (props.cursor) {
    ctx.strokeStyle = props.cursor;
    ctx.lineWidth = 1;
    ctx.strokeRect(0.5, 0.5, w - 1, h - 1);
  }
};

onMounted(() => {
  draw();
  const { walk } = props;
  if (!walk) return;
  // timed from when the walk began, on the page's clock as the document's timeline is, so it doesn't wait a frame to
  // start, and one shown late, as after a lunge on its square, picks up where it has got to
  const slide = canvas.value!.animate(walkFrames(walk.path), { duration: walk.ms, easing: WALK_EASING, fill: "both" });
  slide.startTime = walk.at - (walk.gone ?? 0);
});
watch([() => props.cell, () => props.look, () => props.whole, () => props.tint, () => props.cursor], draw, { flush: "post" });
</script>

<template>
  <canvas ref="canvas" :width="look.width" :height="look.height" />
</template>
