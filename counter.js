// Suivi des deux mains et comptage du geste « 6 puis 7 ».
// Un point = la main droite passe plus haute que la gauche, puis la main gauche
// passe plus haute que la droite.
//
// On mesure la DIFFÉRENCE de hauteur entre les deux mains : les mouvements communs
// (tête, corps, caméra qui bouge, main qui dérive) s'annulent et ne comptent pas.

const HOLD_MS = 250;        // main non vue depuis moins de ça : considérée présente
const FRESH_MS = 150;       // une main vue il y a plus longtemps que ça n'est plus utilisée pour compter
const RESYNC_MS = 400;      // main revenue après plus de ça : on se resynchronise sans compter
const RESET_MS = 1500;      // une main absente plus longtemps : la séquence repart de zéro
const MIN_SWITCH_MS = 40;   // anti-rebond entre deux changements de main haute (laisse passer un 67 très rapide)
const ARM_MS = 2000;        // après « main droite haute », la main gauche doit suivre dans ce délai
const AMP_TAU_S = 1.0;      // l'amplitude mesurée du geste s'efface en ~1 s
const HYST_RATIO = 0.35;    // seuil de bascule = 35 % de l'amplitude du geste

const dist = (a, b) => Math.hypot(a.x - b.x, a.y - b.y);
const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));

// Filtre « One Euro » : lisse quand la main est presque immobile (moins de tremblements),
// presque sans retard quand elle bouge vite (un 67 rapide n'est pas écrasé).
// Réglage choisi par simulation : détecte jusqu'à 7 aller-retours par seconde.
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
    if (this.value === null) {
      this.value = raw;
      this.time = now;
      return raw;
    }

    const dt = clamp((now - this.time) / 1000, 0.004, 0.1);
    this.time = now;

    const rawSpeed = (raw - this.value) / dt;
    this.speed += OneEuroFilter.alpha(this.dCutoff, dt) * (rawSpeed - this.speed);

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
    // « right » = main droite de la personne (côté gauche de l'image brute de la caméra).
    this.right = createHand();
    this.left = createHand();
    this.state = 0;          // 1 = main droite plus haute, -1 = main gauche plus haute
    this.armed = false;      // vrai après « main droite haute » : on attend la main gauche
    this.lastSwitch = 0;
    this.armedAt = 0;
    this.amp = 0;            // amplitude récente du balancement (px)
    this.lastCompare = 0;
    this.resync = false;
    this.phase = "right-up";
  }

  // points : mains détectées { x, y (0 à 1), size (px) } ; W, H : taille de l'image en px
  update(points, now, W, H) {
    const out = { flipped: false, kind: "Montre tes deux mains", phase: this.phase, hands: [] };

    const detections = this.dedupe(
      points.map((p) => ({ x: p.x * W, y: p.y * H, size: p.size || 40 }))
    );

    for (const [side, detection] of this.assign(detections, now, W)) {
      this.track(this[side], detection, now);
    }

    const rightOk = now - this.right.lastSeen <= HOLD_MS;
    const leftOk = now - this.left.lastSeen <= HOLD_MS;

    // Une main perdue une fraction de seconde reste affichée (pas de clignotement).
    if (rightOk) out.hands.push({ x: this.right.x, y: this.right.y, side: "right", live: this.right.lastSeen === now });
    if (leftOk) out.hands.push({ x: this.left.x, y: this.left.y, side: "left", live: this.left.lastSeen === now });

    const bothFresh =
      now - this.right.lastSeen <= FRESH_MS &&
      now - this.left.lastSeen <= FRESH_MS;

    if (bothFresh) {
      this.compare(now, H, out);
    } else if (rightOk && leftOk) {
      // Une main vient d'être perdue : on garde l'affichage mais on ne compte pas
      // à partir d'une position qui n'est peut-être plus la bonne.
      out.kind = this.guide();
    } else {
      this.missing(now, rightOk, leftOk, out);
    }

    out.phase = this.phase;
    return out;
  }

  // Si le modèle détecte deux fois la même main, on n'en garde qu'une.
  dedupe(detections) {
    const kept = [];
    for (const d of [...detections].sort((p, q) => q.size - p.size)) {
      const duplicate = kept.some((k) => dist(k, d) < Math.max(k.size, d.size, 30) * 0.5);
      if (!duplicate) kept.push(d);
    }
    return kept;
  }

  isKnown(hand, now) {
    return now - hand.lastSeen < RESET_MS;
  }

  // Attribue chaque détection à la main droite ou gauche.
  // On ne se fie PAS à l'étiquette « gauche/droite » du modèle (elle change d'une image à l'autre
  // quand la main est de face ou floue) : on utilise la position, puis la continuité du mouvement.
  assign(detections, now, W) {
    if (detections.length === 0) return [];
    const R = this.right;
    const L = this.left;

    if (detections.length >= 2) {
      const sorted = [...detections].sort((p, q) => p.x - q.x);
      const a = sorted[0];                    // côté gauche de l'image brute = main droite
      const b = sorted[sorted.length - 1];

      // Les mains se croisent : on n'échange les rôles que si c'est nettement plus logique.
      if (this.isKnown(R, now) && this.isKnown(L, now)) {
        const straight = dist(a, R) + dist(b, L);
        const swapped = dist(a, L) + dist(b, R);
        if (swapped < straight * 0.5) return [["left", a], ["right", b]];
      }
      return [["right", a], ["left", b]];
    }

    const d = detections[0];
    const knownR = this.isKnown(R, now);
    const knownL = this.isKnown(L, now);
    const limit = Math.max(d.size, 40) * 3;   // déplacement plausible entre deux images

    if (knownR && knownL) return [[dist(d, R) <= dist(d, L) ? "right" : "left", d]];
    if (knownR) return [[dist(d, R) < limit ? "right" : "left", d]];
    if (knownL) return [[dist(d, L) < limit ? "left" : "right", d]];
    return [[d.x < W / 2 ? "right" : "left", d]];
  }

  track(hand, detection, now) {
    if (now - hand.lastSeen > RESYNC_MS) {
      hand.fx.reset();
      hand.fy.reset();
      hand.size = detection.size;
      if (hand.lastSeen !== -Infinity) this.resync = true;
    }

    hand.x = hand.fx.filter(detection.x, now);
    hand.y = hand.fy.filter(detection.y, now);
    hand.size += (detection.size - hand.size) * 0.2;
    hand.lastSeen = now;
  }

  compare(now, H, out) {
    // Une main est revenue après une longue absence : on repart d'une base propre, sans compter.
    if (this.resync) {
      this.state = 0;
      this.armed = false;
      this.amp = 0;
      this.resync = false;
    }

    const size = (this.right.size + this.left.size) / 2 || 40;
    const diff = this.left.y - this.right.y;   // > 0 : la main gauche est plus basse

    // Amplitude récente du balancement : le plus grand écart vu ces dernières secondes.
    const dt = this.lastCompare ? clamp((now - this.lastCompare) / 1000, 0, 0.2) : 0;
    this.lastCompare = now;
    this.amp = Math.max(Math.abs(diff), this.amp * Math.exp(-dt / AMP_TAU_S));

    // Seuil adaptatif : petit pour un geste rapide et court (il serait raté avec un seuil fixe),
    // plus grand pour un grand geste (il ignore alors les petits tremblements).
    // Il reste toujours entre un minimum (bruit) et un maximum (proportionnel à la taille des mains).
    const maxThreshold = clamp(size * 0.45, H * 0.03, H * 0.12);
    const minThreshold = Math.min(maxThreshold, Math.max(H * 0.016, size * 0.14));
    const threshold = clamp(this.amp * HYST_RATIO, minThreshold, maxThreshold);

    // Le « 6 » est périmé si le « 7 » tarde trop (dérive lente des mains, pas un vrai geste).
    if (this.armed && now - this.armedAt > ARM_MS) this.armed = false;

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

  // Consigne affichée selon l'étape en cours.
  guide() {
    return this.armed ? "2/2 — Lève la main gauche" : "1/2 — Lève la main droite";
  }

  missing(now, rightOk, leftOk, out) {
    if (!rightOk && !leftOk) out.kind = "Montre tes deux mains";
    else out.kind = rightOk ? "Main gauche non détectée" : "Main droite non détectée";

    // Trop longtemps sans voir une des mains : la séquence en cours est abandonnée.
    if (now - Math.min(this.right.lastSeen, this.left.lastSeen) > RESET_MS) {
      this.state = 0;
      this.armed = false;
      this.phase = "right-up";
    }
  }
}