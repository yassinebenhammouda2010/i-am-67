
import {
  HandLandmarker,
  PoseLandmarker,
  FilesetResolver
} from "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const BASE =
  "https://cdn.jsdelivr.net/npm/@mediapipe/tasks-vision@0.10.14";

const MODELS = "https://storage.googleapis.com/mediapipe-models/";

const HAND_MODEL =
  MODELS + "hand_landmarker/hand_landmarker/float16/1/hand_landmarker.task";

const POSE_MODEL =
  MODELS + "pose_landmarker/pose_landmarker_lite/float16/1/pose_landmarker_lite.task";

const CONFIDENCE = 0.35;
const POSE_INTERVAL_MS = 33;
const POSE_VISIBILITY = 0.5;

function distance(a, b, W, H) {
  return Math.hypot(
    (a.x - b.x) * W,
    (a.y - b.y) * H
  );
}

function handSize(lm, W, H) {
  return Math.max(
    distance(lm[0], lm[9], W, H),
    distance(lm[5], lm[17], W, H)
  );
}

function handPoints(landmarks, W, H) {
  return landmarks.map((lm) => ({
    x: lm[0].x,
    y: lm[0].y,
    size: handSize(lm, W, H)
  }));
}

function bodyPoints(body, known, W, H) {
  const extra = [];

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

async function createLandmarker(
  Landmarker,
  fileset,
  modelPath,
  extra,
  preferCpu
) {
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
  const fileset = await FilesetResolver.forVisionTasks(BASE + "/wasm");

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

  let pose = null;
  let lastPoseTime = 0;
  let closed = false;

  // Chargement du modèle corps en arrière-plan.
  const posePromise = createLandmarker(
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
    .then((loaded) => {
      if (closed) {
        loaded.close();
        return;
      }

      pose = loaded;
    })
    .catch((error) => {
      console.warn("Modèle corps indisponible.", error);
    });

  return {
    detect(video, time, W, H) {
      if (closed) return { pts: [] };

      const result = hands.detectForVideo(video, time);
      const detected = handPoints(result.landmarks || [], W, H);

      if (
        pose &&
        detected.length < 2 &&
        time - lastPoseTime >= POSE_INTERVAL_MS
      ) {
        lastPoseTime = time;

        try {
          const body = (pose.detectForVideo(video, time).landmarks || [])[0];

          if (body) {
            detected.push(...bodyPoints(body, detected, W, H));
          }
        } catch (error) {
          console.warn("Modèle corps désactivé.", error);

          try {
            pose.close();
          } catch {}

          pose = null;
        }
      }

      return { pts: detected };
    },

    close() {
      if (closed) return;

      closed = true;
      hands.close();

      if (pose) {
        pose.close();
        pose = null;
      }

      // Évite de laisser un modèle se charger après la fermeture.
      posePromise.catch(() => {});
    }
  };
}
