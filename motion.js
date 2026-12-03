// Mode secours : quand les modèles de détection perdent les mains (flou de mouvement,
// geste très rapide, image sombre ou de mauvaise qualité), on regarde simplement
// OÙ l'image bouge, à gauche et à droite. Un 67 = deux zones qui bougent en opposition.
//
// Ce mode ne compte que si un rythme régulier est reconnu (plusieurs allers-retours
// réguliers d'affilée), pour ne pas réagir à un mouvement quelconque devant la caméra.
import { GestureCounter } from "./counter.js";

export const ANALYSIS_W = 64;
export const ANALYSIS_H = 48;

const NOISE = 10;          // écart de gris ignoré (bruit de caméra, compression)
const MIN_MOVING = 0.008;  // part de la moitié d'image qui doit bouger pour compter
const MAX_MOVING = 0.35;   // au-delà, c'est un changement de lumière ou de caméra, pas une main
const BASE_MS = 50;        // on compare à l'image d'il y a ~50 ms (sinon un geste lent ne change presque rien d'une image à l'autre)
const RING = 8;
const HOLD_MS = 350;       // une zone calme un instant (changement de sens) reste prise en compte

const RHYTHM_EVENTS = 4;   // allers-retours réguliers avant de valider le rythme
const CYCLE_MIN_MS = 100;
const CYCLE_MAX_MS = 1500;
const MAX_RATIO = 2.5;     // rapport max entre le plus long et le plus court intervalle

// Compare deux images en niveaux de gris : pour chaque moitié de l'image,
// la hauteur moyenne (0 à 1) des pixels qui ont bougé.
// Moitié 0 = côté gauche de l'image brute = main droite de la personne.
export function motionHalves(prev, gray, w = ANALYSIS_W, h = ANALYSIS_H) {
  const half = w / 2;
  const result = [];

  // Changement de luminosité global (exposition automatique, scintillement) : on le retire.
  let shift = 0;
  for (let i = 0; i < w * h; i++) shift += gray[i] - prev[i];
  shift /= w * h;

  for (let side = 0; side < 2; side++) {
    const x0 = side * half;
    let mass = 0;
    let massY = 0;
    let moving = 0;

    for (let y = 0; y < h; y++) {
      for (let x = x0; x < x0 + half; x++) {
        const d = Math.abs(gray[y * w + x] - prev[y * w + x] - shift) - NOISE;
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

// Lit l'image de la caméra en petit (64 × 48) : mesure la luminosité et le mouvement.
export function createAnalyzer() {
  const canvas = document.createElement("canvas");
  canvas.width = ANALYSIS_W;
  canvas.height = ANALYSIS_H;

  const ctx = canvas.getContext("2d", { willReadFrequently: true });
  const size = ANALYSIS_W * ANALYSIS_H;

  // Les dernières images, avec leur heure : on compare à une image d'il y a ~50 ms.
  const frames = Array.from({ length: RING }, () => ({ gray: new Float32Array(size), time: -Infinity }));
  let index = 0;

  return {
    analyze(source, now) {
      ctx.drawImage(source, 0, 0, ANALYSIS_W, ANALYSIS_H);
      const px = ctx.getImageData(0, 0, ANALYSIS_W, ANALYSIS_H).data;

      const frame = frames[index];
      let sum = 0;

      for (let i = 0, j = 0; i < size; i++, j += 4) {
        const g = 0.299 * px[j] + 0.587 * px[j + 1] + 0.114 * px[j + 2];
        frame.gray[i] = g;
        sum += g;
      }
      frame.time = now;

      // image de référence : la plus récente qui a au moins BASE_MS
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
        halves: base ? motionHalves(base.gray, frame.gray) : null
      };
    },

    reset() {
      for (const f of frames) f.time = -Infinity;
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

  // Vrai si un rythme de 67 est reconnu en ce moment.
  isActive(now) {
    return this.valid && now - this.lastEvent < CYCLE_MAX_MS;
  }

  // halves : résultat de motionHalves ; allowCount : faux tant que la détection des mains
  // fonctionne (elle compte alors elle-même) ; renvoie le nombre de points à ajouter.
  update(halves, now, W, H, allowCount) {
    if (!halves) return 0;

    const points = [];

    halves.forEach((half, i) => {
      if (half.active) {
        this.y[i] = half.y;
        this.seen[i] = now;
      }

      // Pseudo-main : x à gauche ou à droite, hauteur = là où ça bouge.
      if (now - this.seen[i] < HOLD_MS) {
        points.push({ x: i === 0 ? 0.25 : 0.75, y: this.y[i], size: 60 });
      }
    });

    const result = this.counter.update(points, now, W, H);

    return result.flipped ? this.cycle(now, allowCount) : 0;
  }

  // Un aller-retour complet vient d'être vu : on vérifie qu'il est régulier.
  cycle(now, allowCount) {
    const gap = now - this.lastEvent;
    this.lastEvent = now;

    if (gap > CYCLE_MAX_MS) {
      this.restart();
      return 0;
    }

    this.events++;
    this.intervals.push(gap);
    if (this.intervals.length > 4) this.intervals.shift();

    const shortest = Math.min(...this.intervals);
    const longest = Math.max(...this.intervals);

    if (shortest < CYCLE_MIN_MS || longest / shortest > MAX_RATIO) {
      this.restart();
      return 0;
    }

    if (!this.valid) {
      if (this.events < RHYTHM_EVENTS) return 0;

      this.valid = true;
      return allowCount ? this.events : 0; // on rattrape les cycles du début
    }

    return allowCount ? 1 : 0;
  }

  restart() {
    this.events = 1;
    this.intervals = [];
    this.valid = false;
  }
}