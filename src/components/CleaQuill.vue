<!--
  The quill (kit 04, master B, planche 03 contours): inline SVG so the
  motion engine can drive its gesture/roll groups. Colored by
  currentColor (parents set --clea-identity). The mask id is unique per
  instance (useId): the kit SVGs bake a fixed id, which would collide
  if two quills were inlined. Fit transforms are the kit's own
  (04-Plume / 05-Interface exports), not measured at runtime.
  Micro master at 24px and below, normal above (kit rule).
-->
<script setup lang="ts">
import { computed, useId } from 'vue'

const props = defineProps<{ size: number }>()

const micro = computed(() => props.size <= 24)
const maskId = useId()

const FIT = {
  normal: { x: 16.045120432645056, y: 247, s: 1.6949255904014873 },
  micro: { x: 15.397544106816252, y: 250, s: 1.7324406410864504 },
} as const

const OUTER =
  'M 0,0 L 4,-11 L 32,-35 C 36,-51 47,-65 63,-75 L 59,-62 C 73,-79 90,-89 110,-90 L 101,-82 C 127,-91 151,-82 180,-71 C 169,-54 151,-44 133,-43 L 140,-50 C 125,-45 111,-44 96,-44 L 102,-49 C 78,-45 55,-36 38,-26 L 12,-2 Z'
const MICRO =
  'M 0,0 L 3,-16 L 30,-40 C 40,-62 58,-76 80,-81 L 73,-69 C 105,-101 145,-85 181,-71 C 167,-49 146,-42 121,-43 L 128,-52 Q 79,-43 43,-24 L 15,-2 Z'
const SHAFT =
  'M 10,-7 C 47,-46 104,-76 164,-72 C 106,-69 52,-39 15,-5 Z'
const MICRO_SHAFT = 'M 18,-14 Q 82,-77 159,-72 Q 84,-67 24,-10 Z'
const SLITS =
  'M 62,-77 Q 58,-66 54,-57 Q 62,-64 69,-71 L 69,-80 Z M 139,-40 L 148,-56 Q 141,-51 130,-45 L 129,-38 Z'
const MICRO_SLITS =
  'M 77,-89 Q 69,-75 59,-58 Q 74,-65 87,-78 L 87,-94 Z M 120,-35 Q 137,-52 143,-63 Q 126,-53 110,-48 L 108,-33 Z'
</script>

<template>
  <svg
    xmlns="http://www.w3.org/2000/svg"
    class="clea-motion"
    aria-hidden="true"
    viewBox="0 0 256 256"
    :width="size"
    :height="size"
  >
    <g :transform="`translate(${FIT[micro ? 'micro' : 'normal'].x} ${FIT[micro ? 'micro' : 'normal'].y})`">
      <g data-clea-gesture>
        <g :transform="`scale(${FIT[micro ? 'micro' : 'normal'].s}) rotate(-25)`">
          <g data-clea-roll>
            <defs>
              <mask
                :id="maskId"
                maskUnits="userSpaceOnUse"
                x="-40"
                y="-150"
                width="300"
                height="235"
              >
                <rect x="-40" y="-150" width="300" height="235" fill="white" />
                <path
                  :d="micro ? MICRO_SHAFT : SHAFT"
                  fill="black"
                  stroke="black"
                  :stroke-width="micro ? 3.2 : 1.4"
                  stroke-linejoin="round"
                />
                <path
                  :d="micro ? MICRO_SLITS : SLITS"
                  fill="black"
                  stroke="black"
                  :stroke-width="micro ? 2.8 : 0.6"
                  stroke-linejoin="round"
                />
              </mask>
            </defs>
            <path :d="micro ? MICRO : OUTER" fill="currentColor" :mask="`url(#${maskId})`" />
          </g>
        </g>
      </g>
    </g>
  </svg>
</template>
