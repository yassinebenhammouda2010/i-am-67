
import { createDetector } from "./detector.js";
import { GestureCounter } from "./counter.js";

const $ = id => document.getElementById(id);

const video = $("video");
const canvas = $("overlay");
const countElement = $("count");
const status = $("status");
const startButton = $("start");

if (!video || !canvas || !countElement || !status || !startButton) {
  throw new Error("Un élément nécessaire du compteur est introuvable.");
}

const ctx = canvas.getContext("2d", { alpha: true });

if (!ctx) {
  throw new Error("Impossible de créer le canvas.");
}

const SUCCESS_MS = 700;
const MAX_ERRORS = 6;
const RECOVER_AT = 3;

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
let session = 0;

function setStatus(message) {
  if (status.textContent !== message) {
    status.textContent = message;
  }
}

function renderCount() {
  countElement.textContent = String(count);
  countElement.classList.remove("pop");
  void countElement.offsetWidth;
  countElement.classList.add("pop");
}

function describeError(error) {
  switch (error?.name) {
    case "NotAllowedError":
    case "PermissionDeniedError":
      return "Autorise l'accès à la caméra, puis recommence.";

    case "NotFoundError":
    case "DevicesNotFoundError":
      return "Aucune caméra détectée.";

    case "NotReadableError":
    case "TrackStartError":
      return "La caméra est utilisée par une autre application.";

    case "OverconstrainedError":
      return "La caméra ne prend pas en charge ces réglages.";

    case "SecurityError":
      return "La caméra nécessite HTTPS ou localhost.";

    default:
      return error?.message
        ? `Erreur : ${error.message}`
        : "Une erreur inattendue est survenue.";
  }
}

function stopCamera() {
  if (stream) {
    for (const track of stream.getTracks()) {
      track.stop();
    }
  }

  stream = null;
  video.pause();
  video.srcObject = null;
}

function clearOverlay() {
  ctx.clearRect(0, 0, canvas.width, canvas.height);
}

function stop(message = "Caméra arrêtée") {
  session++;
  running = false;
  recovering = false;

  stopCamera();
  counter.reset();
  clearOverlay();

  startButton.textContent = "DÉMARRER";
  setStatus(message);
}

function waitForVideo() {
  if (
    video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
    video.videoWidth > 0 &&
    video.videoHeight > 0
  ) {
    return Promise.resolve();
  }

  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      cleanup();
      reject(new Error("La caméra ne fournit aucune image."));
    }, 10000);

    function onReady() {
      if (video.videoWidth > 0 && video.videoHeight > 0) {
        cleanup();
        resolve();
      }
    }

    function cleanup() {
      clearTimeout(timeout);
      video.removeEventListener("loadedmetadata", onReady);
      video.removeEventListener("loadeddata", onReady);
    }

    video.addEventListener("loadedmetadata", onReady);
    video.addEventListener("loadeddata", onReady);
  });
}

function nextTimestamp(time = performance.now()) {
  const safeTime = Number.isFinite(time)
    ? time
    : performance.now();

  lastTimestamp = Math.max(safeTime, lastTimestamp + 0.01);

  return lastTimestamp;
}

async function start() {
  if (running || loading) return;

  loading = true;
  const currentSession = ++session;

  startButton.disabled = true;
  setStatus("Initialisation de la détection...");

  try {
    if (!navigator.mediaDevices?.getUserMedia) {
      throw new Error("Ouvre le site en HTTPS ou sur localhost.");
    }

    if (!detector) {
      setStatus("Chargement de l'intelligence artificielle...");
      detector = await createDetector();
    }

    if (currentSession !== session) return;

    setStatus("Connexion à la caméra...");

    stream = await navigator.mediaDevices.getUserMedia({
      audio: false,
      video: {
        facingMode: "user",
        width: { ideal: 640, max: 640 },
        height: { ideal: 480, max: 480 },
        frameRate: { ideal: 60, max: 60 }
      }
    });

    if (currentSession !== session) {
      stopCamera();
      return;
    }

    const track = stream.getVideoTracks()[0];

    if (!track) {
      throw new Error("Aucune caméra détectée.");
    }

    track.addEventListener("ended", () => {
      if (currentSession === session && (running || loading)) {
        stop("Caméra déconnectée.");
      }
    }, { once: true });

    video.srcObject = stream;
    video.playsInline = true;
    video.muted = true;

    await video.play();
    await waitForVideo();

    if (currentSession !== session) {
      stopCamera();
      return;
    }

    canvas.width = video.videoWidth;
    canvas.height = video.videoHeight;

    counter.reset();

    lastVideoTime = -1;
    lastTimestamp = 0;
    successUntil = 0;
    errorStreak = 0;
    recovering = false;
    usedCpu = false;

    detector.detect(
      video,
      nextTimestamp(),
      canvas.width,
      canvas.height
    );

    running = true;

    startButton.textContent = "ARRÊTER";
    setStatus("Place tes deux mains dans le cadre");

    scheduleNext();

  } catch (error) {
    console.error(error);

    stopCamera();
    running = false;

    startButton.textContent = "DÉMARRER";
    setStatus(describeError(error));

  } finally {
    loading = false;
    startButton.disabled = false;
  }
}

function scheduleNext() {
  if (!running || recovering) return;

  if (typeof video.requestVideoFrameCallback === "function") {
    video.requestVideoFrameCallback(loop);
  } else {
    requestAnimationFrame(loop);
  }
}

function loop(callbackTime, metadata) {
  if (!running || recovering) return;

  try {
    if (
      video.readyState >= HTMLMediaElement.HAVE_CURRENT_DATA &&
      video.currentTime !== lastVideoTime
    ) {
      lastVideoTime = video.currentTime;

      const timestamp =
        Number.isFinite(metadata?.captureTime)
          ? metadata.captureTime
          : callbackTime;

      processFrame(nextTimestamp(timestamp));

      errorStreak = 0;
    }

  } catch (error) {
    console.error("Erreur d'analyse :", error);

    errorStreak++;

    if (errorStreak >= RECOVER_AT && !usedCpu) {
      void recover();
      return;
    }

    if (errorStreak >= MAX_ERRORS) {
      stop("Erreur de détection. Recharge la page.");
      return;
    }
  }

  scheduleNext();
}

async function recover() {
  if (!running || recovering) return;

  recovering = true;
  usedCpu = true;

  const currentSession = session;

  setStatus("Redémarrage de la détection...");

  try {
    if (detector) {
      detector.close();
      detector = null;
    }

    const replacement = await createDetector({ cpu: true });

    if (!running || currentSession !== session) {
      replacement.close();
      return;
    }

    detector = replacement;

    counter.reset();
    errorStreak = 0;
    lastVideoTime = -1;

    setStatus("Place tes deux mains dans le cadre");

  } catch (error) {
    console.error("Erreur de récupération :", error);

    if (currentSession === session) {
      stop("Impossible de relancer la détection.");
    }

    return;

  } finally {
    recovering = false;
  }

  scheduleNext();
}

function processFrame(now) {
  const width = video.videoWidth;
  const height = video.videoHeight;

  if (!width || !height) return;

  if (canvas.width !== width || canvas.height !== height) {
    canvas.width = width;
    canvas.height = height;
    counter.reset();
    lastVideoTime = -1;
    return;
  }

  const { pts } = detector.detect(
    video,
    now,
    width,
    height
  );

  const result = counter.update(
    pts,
    now,
    width,
    height
  );

  if (result.flipped) {
    count++;
    renderCount();
    successUntil = now + SUCCESS_MS;
  }

  clearOverlay();

  for (const hand of result.hands) {
    ctx.globalAlpha = hand.live ? 1 : 0.4;

    ctx.beginPath();
    ctx.arc(hand.x, hand.y, 11, 0, Math.PI * 2);
    ctx.fillStyle =
      hand.side === "right" ? "#22d3ee" : "#a78bfa";
    ctx.fill();

    ctx.beginPath();
    ctx.arc(hand.x, hand.y, 4, 0, Math.PI * 2);
    ctx.fillStyle = "#ffffff";
    ctx.fill();
  }

  ctx.globalAlpha = 1;

  setStatus(
    now < successUntil
      ? "67 !"
      : result.kind
  );
}

startButton.addEventListener("click", () => {
  if (loading) return;

  if (running) {
    stop();
  } else {
    void start();
  }
});

window.addEventListener("pagehide", () => {
  session++;
  running = false;

  stopCamera();

  if (detector) {
    detector.close();
    detector = null;
  }
});

countElement.textContent = String(count);
