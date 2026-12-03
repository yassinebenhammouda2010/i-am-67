import {
  HandLandmarker,
  PoseLandmarker,
  FilesetResolver
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const BASE =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const MODELS =
  "https://storage.googleapis.com/mediapipe-models/";

const HAND_MODEL =
  MODELS + "hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

const POSE_MODEL =
  MODELS + "pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

// Seuils plus bas que les 0,5 par défaut : la main est gardée plus longtemps
// quand la lumière est faible, quand l'image est floue ou la main de face.
const CONFIDENCE = 0.35;

// Le modèle « corps » ne tourne que si une main manque, et au plus ~30 fois par seconde.
const POSE_INTERVAL_MS = 33;
const POSE_VISIBILITY = 0.5;

function distance(a, b, W, H) {
  return Math.hypot(
    (a.x - b.x) * W,
    (a.y - b.y) * H
  );
}

function handSize(lm, W, H) {
  // Longueur de la paume (poignet → majeur) et largeur de la paume.
  // On garde la plus grande : quand la main est de face ou penchée,
  // l'une des deux mesures reste correcte.
  return Math.max(
    distance(lm[0], lm[9], W, H),
    distance(lm[5], lm[17], W, H)
  );
}

// On suit le POIGNET : c'est le même point pour les deux modèles (main et corps),
// donc la position ne saute pas quand on passe de l'un à l'autre.
function handPoints(landmarks, W, H) {
  return landmarks.map((lm) => ({
    x: lm[0].x,
    y: lm[0].y,
    size: handSize(lm, W, H)
  }));
}

// Poignets vus par le modèle « corps », uniquement pour les mains
// que le modèle « main » n'a pas trouvées (main de face, floue, en poing…).
function bodyPoints(body, known, W, H) {
  const extra = [];

  // [poignet, index] : gauche = 15 et 19, droite = 16 et 20
  for (const [wristId, indexId] of [[15, 19], [16, 20]]) {
    const wrist = body[wristId];

    if (!wrist) continue;
    if ((wrist.visibility ?? 1) < POSE_VISIBILITY) continue;
    if (wrist.x <= 0 || wrist.x >= 1 || wrist.y <= 0 || wrist.y >= 1) continue;

    const index = body[indexId];
    const point = {
      x: wrist.x,
      y: wrist.y,
      size: index ? distance(wrist, index, W, H) * 0.55 : 0
    };

    const alreadySeen = known.some(
      (k) => distance(k, point, W, H) < Math.max(k.size, 40) * 0.8
    );

    if (!alreadySeen) extra.push(point);
  }

  return extra;
}

// Crée un détecteur sur GPU, ou sur CPU si le GPU n'est pas disponible
// (ou si on demande explicitement le CPU, par exemple après une perte du GPU).
async function createLandmarker(Landmarker, fileset, modelPath, extra, preferCpu) {
  const options = {
    baseOptions: {
      modelAssetPath: modelPath,
      delegate: preferCpu ? "CPU" : "GPU"
    },
    runningMode: "VIDEO",
    ...extra
  };

  try {
    return await Landmarker.createFromOptions(fileset, options);
  } catch (error) {
    if (preferCpu) throw error;

    console.warn("GPU indisponible : utilisation du CPU.", error);

    options.baseOptions.delegate = "CPU";

    return await Landmarker.createFromOptions(fileset, options);
  }
}

export async function createDetector({ cpu = false } = {}) {
  const fileset = await FilesetResolver.forVisionTasks(
    BASE + "/wasm"
  );

  const hands = await createLandmarker(
    HandLandmarker,
    fileset,
    HAND_MODEL,
    {
      numHands: 2,
      minHandDetectionConfidence: CONFIDENCE,
      minHandPresenceConfidence: CONFIDENCE,
      minTrackingConfidence: CONFIDENCE
    },
    cpu
  );

  // Le modèle « corps » se charge en arrière-plan : le démarrage n'attend pas.
  // S'il n'est pas disponible, tout continue avec le modèle « main » seul.
  let pose = null;
  let lastPoseTime = 0;

  createLandmarker(
    PoseLandmarker,
    fileset,
    POSE_MODEL,
    {
      numPoses: 1,
      minPoseDetectionConfidence: 0.4,
      minPosePresenceConfidence: 0.4,
      minTrackingConfidence: 0.4
    },
    cpu
  )
    .then((loaded) => { pose = loaded; })
    .catch((error) => console.warn("Modèle corps indisponible.", error));

  return {
    // Renvoie les poignets détectés : { x, y (0 à 1), size (px) }.
    // Le côté (droite/gauche) est décidé par le compteur, à partir de la position
    // et de la continuité du mouvement, car l'étiquette du modèle n'est pas fiable.
    detect(video, time, W, H) {
      const result = hands.detectForVideo(video, time);
      const detected = handPoints(result.landmarks || [], W, H);

      if (pose && detected.length < 2 && time - lastPoseTime >= POSE_INTERVAL_MS) {
        lastPoseTime = time;

        try {
          const body = (pose.detectForVideo(video, time).landmarks || [])[0];
          if (body) detected.push(...bodyPoints(body, detected, W, H));
        } catch (error) {
          console.warn("Modèle corps désactivé.", error);
          pose = null;
        }
      }

      return { pts: detected };
    },

    close() {
      hands.close();
      if (pose) pose.close();
    }
  };
}