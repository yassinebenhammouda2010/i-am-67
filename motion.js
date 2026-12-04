
// Analyse de secours des mouvements dans les deux moitiés de l'image.

import { GestureCounter } from "./counter.js";

export const ANALYSIS_W = 64;
export const ANALYSIS_H = 48;

const NOISE = 10;
const MIN_MOVING = 0.008;
const MAX_MOVING = 0.35;
const BASE_MS = 50;
const RING = 8;
const HOLD_MS = 350;

const RHYTHM_EVENTS = 4;
const CYCLE_MIN_MS = 100;
const CYCLE_MAX_MS = 1500;
const MAX_RATIO = 2.5;

export function motionHalves(prev, gray, w = ANALYSIS_W, h = ANALYSIS_H) {
  const half = w / 2;
  const result = [];

  let shift = 0;
  for (let i = 0; i < w * h; i++) {
    shift += gray[i] - prev[i];
  }
  shift /= w * h;

  for (let side = 0; side < 2; side++) {
    const x0 = side * half;
    let mass = 0;
    let massY = 0;
    let moving = 0;

    for (let y = 0; y < h; y++) {
      for (let x = x0; x < x0 + half; x++) {
        const d = Math.abs(
          gray[y * w + x] - prev[y * w + x] - shift
        ) - NOISE;

        if (d > 0) {
          mass += d;
          massY += d * y;
          moving++;
        }
      }
    }

    const share = moving / (half * h);

    result.push({
      active: share > MIN_MOVING && share < MAX_MOVING,
      y: mass > 0 ? massY / mass / h : 0.5
    });
  }

  return result;
}

export function createAnalyzer() {
  const canvas = document.createElement("canvas");
  canvas.width = ANALYSIS_W;
  canvas.height = ANALYSIS_H;

  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  if (!ctx) throw new Error("Impossible de créer l'analyseur vidéo.");

  const size = ANALYSIS_W * ANALYSIS_H;
  const frames = Array.from(
    { length: RING },
    () => ({
      gray: new Float32Array(size),
      time: -Infinity
    })
  );

  let index = 0;

  return {
    analyze(source, now) {
      ctx.drawImage(source, 0, 0, ANALYSIS_W, ANALYSIS_H);
      const pixels = ctx.getImageData(
        0, 0, ANALYSIS_W, ANALYSIS_H
      ).data;

      const frame = frames[index];
      let sum = 0;

      for (let i = 0, j = 0; i < size; i++, j += 4) {
        const gray =
          0.299 * pixels[j] +
          0.587 * pixels[j + 1] +
          0.114 * pixels[j + 2];

        frame.gray[i] = gray;
        sum += gray;
      }

      frame.time = now;

      let base = null;

      for (let k = 1; k < RING; k++) {
        const older = frames[(index - k + RING) % RING];

        if (older.time === -Infinity) break;

        if (now - older.time >= BASE_MS) {
          base = older;
          break;
        }
      }

      index = (index + 1) % RING;

      return {
        brightness: sum / size,
        halves: base
          ? motionHalves(base.gray, frame.gray)
          : null
      };
    },

    reset() {
      for (const frame of frames) {
        frame.time = -Infinity;
      }
      index = 0;
    }
  };
}

export class MotionCounter {
  constructor() {
    this.counter = new GestureCounter();
    this.reset();
  }

  reset() {
    this.counter.reset();
    this.y = [0.5, 0.5];
    this.seen = [-Infinity, -Infinity];
    this.lastEvent = -Infinity;
    this.events = 0;
    this.intervals = [];
    this.valid = false;
  }

  isActive(now) {
    return this.valid && now - this.lastEvent < CYCLE_MAX_MS;
  }

  update(halves, now, W, H, allowCount) {
    if (!halves) return 0;

    const points = [];

    halves.forEach((half, i) => {
      if (half.active) {
        this.y[i] = half.y;
        this.seen[i] = now;
      }

      if (now - this.seen[i] < HOLD_MS) {
        points.push({
          x: i === 0 ? 0.25 : 0.75,
          y: this.y[i],
          size: 60
        });
      }
    });

    const result = this.counter.update(points, now, W, H);

    return result.flipped
      ? this.cycle(now, allowCount)
      : 0;
  }

  cycle(now, allowCount) {
    const gap = now - this.lastEvent;
    this.lastEvent = now;

    if (gap > CYCLE_MAX_MS) {
      this.restart();
      return 0;
    }

    this.events++;
    this.intervals.push(gap);

    if (this.intervals.length > 4) {
      this.intervals.shift();
    }

    const shortest = Math.min(...this.intervals);
    const longest = Math.max(...this.intervals);

    if (
      shortest < CYCLE_MIN_MS ||
      longest / shortest > MAX_RATIO
    ) {
      this.restart();
      return 0;
    }

    if (!this.valid) {
      if (this.events < RHYTHM_EVENTS) return 0;

      this.valid = true;
      return allowCount ? this.events : 0;
    }

    return allowCount ? 1 : 0;
  }

  restart() {
    this.events = 1;
    this.intervals = [];
    this.valid = false;
  }
}
