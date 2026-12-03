import { createDetector } from "./detector.js";
import { GestureCounter } from "./counter.js";

const $ = id => document.getElementById(id);

const video = $("video");
const canvas = $("overlay");
const ctx = canvas.getContext("2d");

const countElement = $("count");
const status = $("status");
const startButton = $("start");

const SUCCESS_MS = 700; // durée d'affichage de « 67 ! »
const RECOVER_AT = 3;   // erreurs d'affilée avant de relancer la détection sur CPU
const MAX_ERRORS = 6;   // erreurs d'affilée avant d'arrêter

let detector = null;
let counter = new GestureCounter();
let stream = null;

let running = false;
let loading = false;
let count = 0;
let lastVideoTime = -1;
let lastTimestamp = 0;
let successUntil = 0;
let errorStreak = 0;
let recovering = false;
let usedCpu = false;

function setStatus(text) {
  if (status.textContent !== text) status.textContent = text;
}

function renderCount() {
  countElement.textContent = count;

  countElement.classList.remove("pop");
  void countElement.offsetWidth;
  countElement.classList.add("pop");
}

function describeError(error) {
  switch (error.name) {
    case "NotAllowedError":
      return "Autorise l'accès à la caméra, puis recommence.";
    case "NotFoundError":
      return "Aucune caméra détectée.";
    case "NotReadableError":
      return "La caméra est utilisée par une autre application.";
    default:
      return "Erreur : " + error.message;
  }
}

async function start() {
  if (running || loading) return;

  loading = true;
  startButton.disabled = true;
  setStatus("Initialisation...");

  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error(
        "Caméra indisponible. Utilise HTTPS ou localhost."
      );
    }

    if (!detector) {
      setStatus("Chargement de l'IA...");

      try {
        detector = await createDetector();
      } catch (error) {
        console.error(error);
        setStatus("Impossible de charger l'IA : vérifie ta connexion internet puis recommence.");
        return;
      }
    }

    setStatus("Autorise l'accès à la caméra...");

    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        width: { ideal: 640 },
        height: { ideal: 480 },
        // Le plus d'images possible (jusqu'à 60/s) : un 67 rapide change de sens en moins
        // d'un dixième de seconde, il faut assez d'images pour ne rien rater.
        // Si la caméra ne peut pas, le navigateur choisit la meilleure cadence disponible.
        frameRate: { ideal: 60 },
        facingMode: "user"
      }
    });

    // Caméra débranchée ou coupée par le système : on s'arrête proprement.
    const track = stream.getVideoTracks()[0];

    if (track) {
      track.addEventListener("ended", () => {
        if (!running) return;
        stop();
        setStatus("Caméra déconnectée.");
      });
    }

    video.srcObject = stream;
    await video.play();

    canvas.width = video.videoWidth || 640;
    canvas.height = video.videoHeight || 480;

    // Premier passage à vide : la première détection est plus lente (préparation du GPU).
    // On la fait maintenant, avant de compter, pour que la suite soit fluide.
    if (video.readyState >= 2) {
      try {
        detector.detect(video, nextTimestamp(), canvas.width, canvas.height);
      } catch (error) {
        console.warn("Échauffement ignoré.", error);
      }
    }

    counter.reset();
    lastVideoTime = -1;
    successUntil = 0;
    errorStreak = 0;

    running = true;

    startButton.textContent = "ARRÊTER";
    setStatus("Place tes deux mains dans le cadre");

    scheduleNext();

  } catch (error) {
    console.error(error);

    stopCamera();
    setStatus(describeError(error));

  } finally {
    loading = false;
    startButton.disabled = false;
  }
}

function stopCamera() {
  if (stream) {
    stream.getTracks().forEach(track => track.stop());
  }

  stream = null;
  video.srcObject = null;
}

function stop() {
  running = false;

  stopCamera();
  counter.reset();

  ctx.clearRect(
    0,
    0,
    canvas.width,
    canvas.height
  );

  startButton.textContent = "DÉMARRER";
  setStatus("Caméra arrêtée");
}

// Le traitement est déclenché par chaque nouvelle image de la caméra
// (et non par l'horloge de l'écran) : pas d'image sautée ni traitée deux fois.
// Si la détection est plus lente que la caméra, les images en trop sont simplement ignorées.
function scheduleNext() {
  if (!running) return;

  if (typeof video.requestVideoFrameCallback === "function") {
    video.requestVideoFrameCallback(loop);
  } else {
    requestAnimationFrame(loop);
  }
}

// Heure de capture réelle de l'image (plus régulière que l'heure de traitement),
// avec repli sur l'horloge si le navigateur ne la fournit pas.
function frameTime(metadata) {
  const t = metadata && metadata.captureTime;
  const now = performance.now();

  return Number.isFinite(t) && Math.abs(now - t) < 1000 ? t : now;
}

// MediaPipe exige des horodatages strictement croissants.
function nextTimestamp(time = performance.now()) {
  lastTimestamp = Math.max(time, lastTimestamp + 1);
  return lastTimestamp;
}

function loop(callbackTime, metadata) {
  if (!running || recovering) return;

  try {
    if (
      video.readyState >= 2 &&
      video.currentTime !== lastVideoTime
    ) {
      lastVideoTime = video.currentTime;
      processFrame(nextTimestamp(frameTime(metadata)));
      errorStreak = 0;
    }

  } catch (error) {
    // Une erreur isolée est ignorée. Si elles se répètent (GPU perdu, par exemple),
    // on relance la détection sur le processeur ; en dernier recours, on s'arrête.
    console.error(error);
    errorStreak++;

    if (errorStreak === RECOVER_AT && !usedCpu) {
      recover();
      return;
    }

    if (errorStreak >= MAX_ERRORS) {
      stop();
      setStatus("Erreur de détection : recharge la page.");
      return;
    }
  }

  scheduleNext();
}

async function recover() {
  usedCpu = true;
  recovering = true;
  setStatus("Reprise de la détection...");

  try {
    try {
      detector.close();
    } catch (error) {
      console.warn("Ancien détecteur déjà fermé.", error);
    }

    detector = null;
    detector = await createDetector({ cpu: true });

    counter.reset();
    errorStreak = 0;
    setStatus("Place tes deux mains dans le cadre");

  } catch (error) {
    console.error(error);
    recovering = false;
    stop();
    setStatus("Erreur de détection : recharge la page.");
    return;
  }

  recovering = false;
  scheduleNext();
}

function processFrame(now) {
  // La caméra peut changer de résolution en cours de route.
  if (
    video.videoWidth &&
    (canvas.width !== video.videoWidth || canvas.height !== video.videoHeight)
  ) {
    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;
    counter.reset();
  }

  const W = canvas.width;
  const H = canvas.height;

  const { pts } = detector.detect(
    video,
    now,
    W,
    H
  );

  const result = counter.update(
    pts,
    now,
    W,
    H
  );

  if (result.flipped) {
    count++;
    renderCount();
    successUntil = now + SUCCESS_MS;
  }

  ctx.clearRect(0, 0, W, H);

  // On dessine les positions lissées du compteur (sans tremblement).
  for (const hand of result.hands) {
    ctx.globalAlpha = hand.live ? 1 : 0.4; // main perdue un instant : point estompé

    ctx.beginPath();
    ctx.arc(hand.x, hand.y, 11, 0, Math.PI * 2);

    ctx.fillStyle =
      hand.side === "right"
        ? "#22d3ee"
        : "#a78bfa";

    ctx.fill();

    ctx.beginPath();
    ctx.arc(hand.x, hand.y, 4, 0, Math.PI * 2);

    ctx.fillStyle = "#ffffff";
    ctx.fill();
  }

  ctx.globalAlpha = 1;

  setStatus(now < successUntil ? "67 !" : result.kind);
}

startButton.addEventListener("click", () => {
  if (running) {
    stop();
  } else {
    start();
  }
});

window.addEventListener("beforeunload", () => {
  stopCamera();

  if (detector) {
    detector.close();
  }
});