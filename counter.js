
const HOLD_MS = 250;
const FRESH_MS = 150;
const RESYNC_MS = 400;
const RESET_MS = 1500;
const MIN_SWITCH_MS = 40;
const ARM_MS = 2000;
const AMP_TAU_S = 1.0;
const HYST_RATIO = 0.35;

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

class OneEuroFilter {
  constructor(minCutoff = 2, beta = 0.04, dCutoff = 4) {
    this.minCutoff = minCutoff;
    this.beta = beta;
    this.dCutoff = dCutoff;
    this.reset();
  }

  reset() {
    this.value = null;
    this.speed = 0;
    this.time = 0;
  }

  static alpha(cutoff, dt) {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  filter(raw, now) {
    if (!Number.isFinite(raw)) return this.value ?? 0;

    if (this.value === null) {
      this.value = raw;
      this.time = now;
      return raw;
    }

    const dt = clamp((now - this.time) / 1000, 0.004, 0.1);
    this.time = now;

    const rawSpeed = (raw - this.value) / dt;
    this.speed += OneEuroFilter.alpha(this.dCutoff, dt) *
      (rawSpeed - this.speed);

    const cutoff = this.minCutoff + this.beta * Math.abs(this.speed);
    this.value += OneEuroFilter.alpha(cutoff, dt) * (raw - this.value);

    return this.value;
  }
}

function createHand() {
  return {
    fx: new OneEuroFilter(),
    fy: new OneEuroFilter(),
    x: 0,
    y: 0,
    size: 0,
    lastSeen: -Infinity
  };
}

export class GestureCounter {
  constructor() {
    this.reset();
  }

  reset() {
    this.right = createHand();
    this.left = createHand();
    this.state = 0;
    this.armed = false;
    this.lastSwitch = 0;
    this.armedAt = 0;
    this.amp = 0;
    this.lastCompare = 0;
    this.resync = false;
    this.phase = "right-up";
  }

  update(points, now, W, H) {
    const out = {
      flipped: false,
      kind: "Montre tes deux mains",
      phase: this.phase,
      hands: []
    };

    const detections = this.dedupe(
      (Array.isArray(points) ? points : [])
        .filter(p => Number.isFinite(p.x) && Number.isFinite(p.y))
        .map(p => ({
          x: p.x * W,
          y: p.y * H,
          size: p.size || 40
        }))
    );

    for (const [side, detection] of this.assign(detections, now, W)) {
      this.track(this[side], detection, now);
    }

    const rightOk = now - this.right.lastSeen <= HOLD_MS;
    const leftOk = now - this.left.lastSeen <= HOLD_MS;

    if (rightOk) {
      out.hands.push({
        x: this.right.x,
        y: this.right.y,
        side: "right",
        live: this.right.lastSeen === now
      });
    }

    if (leftOk) {
      out.hands.push({
        x: this.left.x,
        y: this.left.y,
        side: "left",
        live: this.left.lastSeen === now
      });
    }

    const bothFresh =
      now - this.right.lastSeen <= FRESH_MS &&
      now - this.left.lastSeen <= FRESH_MS;

    if (bothFresh) {
      this.compare(now, H, out);
    } else if (rightOk && leftOk) {
      out.kind = this.guide();
    } else {
      this.missing(now, rightOk, leftOk, out);
    }

    out.phase = this.phase;
    return out;
  }

  dedupe(detections) {
    const kept = [];

    for (const d of [...detections].sort((a, b) => b.size - a.size)) {
      const duplicate = kept.some(
        k => dist(k, d) < Math.max(k.size, d.size, 30) * 0.5
      );

      if (!duplicate) kept.push(d);
    }

    return kept;
  }

  isKnown(hand, now) {
    return now - hand.lastSeen < RESET_MS;
  }

  assign(detections, now, W) {
    if (!detections.length) return [];

    const R = this.right;
    const L = this.left;

    if (detections.length >= 2) {
      const sorted = [...detections].sort((a, b) => a.x - b.x);
      const a = sorted[0];
      const b = sorted[sorted.length - 1];

      if (this.isKnown(R, now) && this.isKnown(L, now)) {
        const straight = dist(a, R) + dist(b, L);
        const swapped = dist(a, L) + dist(b, R);

        if (swapped < straight * 0.5) {
          return [["left", a], ["right", b]];
        }
      }

      return [["right", a], ["left", b]];
    }

    const d = detections[0];
    const knownR = this.isKnown(R, now);
    const knownL = this.isKnown(L, now);
    const limit = Math.max(d.size, 40) * 3;

    if (knownR && knownL) {
      return [[dist(d, R) <= dist(d, L) ? "right" : "left", d]];
    }

    if (knownR) {
      return [[dist(d, R) < limit ? "right" : "left", d]];
    }

    if (knownL) {
      return [[dist(d, L) < limit ? "left" : "right", d]];
    }

    return [[d.x < W / 2 ? "right" : "left", d]];
  }

  track(hand, detection, now) {
    if (now - hand.lastSeen > RESYNC_MS) {
      hand.fx.reset();
      hand.fy.reset();
      hand.size = detection.size;

      if (hand.lastSeen !== -Infinity) {
        this.resync = true;
      }
    }

    hand.x = hand.fx.filter(detection.x, now);
    hand.y = hand.fy.filter(detection.y, now);
    hand.size += (detection.size - hand.size) * 0.2;
    hand.lastSeen = now;
  }

  compare(now, H, out) {
    if (this.resync) {
      this.state = 0;
      this.armed = false;
      this.amp = 0;
      this.resync = false;
    }

    const size = (this.right.size + this.left.size) / 2 || 40;
    const diff = this.left.y - this.right.y;

    const dt = this.lastCompare
      ? clamp((now - this.lastCompare) / 1000, 0, 0.2)
      : 0;

    this.lastCompare = now;

    this.amp = Math.max(
      Math.abs(diff),
      this.amp * Math.exp(-dt / AMP_TAU_S)
    );

    const maxThreshold = clamp(size * 0.45, H * 0.03, H * 0.12);
    const minThreshold = Math.min(
      maxThreshold,
      Math.max(H * 0.016, size * 0.14)
    );

    const threshold = clamp(
      this.amp * HYST_RATIO,
      minThreshold,
      maxThreshold
    );

    if (this.armed && now - this.armedAt > ARM_MS) {
      this.armed = false;
    }

    let next = this.state;

    if (diff > threshold) next = 1;
    else if (diff < -threshold) next = -1;

    if (next !== this.state && now - this.lastSwitch >= MIN_SWITCH_MS) {
      if (next === 1) {
        this.armed = true;
        this.armedAt = now;
      } else if (this.armed) {
        out.flipped = true;
        this.armed = false;
      }

      this.state = next;
      this.lastSwitch = now;
    }

    this.phase = this.armed ? "left-up" : "right-up";
    out.kind = out.flipped ? "67 !" : this.guide();
  }

  guide() {
    return this.armed
      ? "2/2 — Lève la main gauche"
      : "1/2 — Lève la main droite";
  }

  missing(now, rightOk, leftOk, out) {
    if (!rightOk && !leftOk) {
      out.kind = "Montre tes deux mains";
    } else {
      out.kind = rightOk
        ? "Main gauche non détectée"
        : "Main droite non détectée";
    }

    if (
      now - Math.min(this.right.lastSeen, this.left.lastSeen) > RESET_MS
    ) {
      this.state = 0;
      this.armed = false;
      this.phase = "right-up";
    }
  }
}
