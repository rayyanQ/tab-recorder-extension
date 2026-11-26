const OFFSCREEN_URL = "offscreen.html";
const STATE_KEY = "recordingState";

const EMPTY_STATE = {
  recording: false,
  startedAt: null,
  tabTitle: null,
  recordTabAudio: true,
  recordMic: false,
  error: null,
};

let creatingOffscreen = null;
let closingOffscreen = null;
let stopInFlight = false;
let operationChain = Promise.resolve();

function enqueue(task) {
  const run = operationChain.then(task, task);
  operationChain = run.then(
    () => {},
    () => {}
  );
  return run;
}

async function readState() {
  const stored = await chrome.storage.session.get(STATE_KEY);
  return { ...EMPTY_STATE, ...(stored[STATE_KEY] || {}) };
}

async function writeState(state) {
  await chrome.storage.session.set({ [STATE_KEY]: state });
  await updateBadge(Boolean(state.recording));
}

async function updateBadge(recording) {
  if (recording) {
    await chrome.action.setBadgeBackgroundColor({ color: "#d93025" });
    await chrome.action.setBadgeText({ text: "REC" });
    return;
  }
  await chrome.action.setBadgeText({ text: "" });
}

function offscreenUrl() {
  return chrome.runtime.getURL(OFFSCREEN_URL);
}

async function hasOffscreen() {
  const contexts = await chrome.runtime.getContexts({
    contextTypes: ["OFFSCREEN_DOCUMENT"],
    documentUrls: [offscreenUrl()],
  });
  return contexts.length > 0;
}

async function ensureOffscreen() {
  if (await hasOffscreen()) return;
  if (!creatingOffscreen) {
    creatingOffscreen = chrome.offscreen
      .createDocument({
        url: OFFSCREEN_URL,
        reasons: ["USER_MEDIA"],
        justification: "Record tab media while the popup is closed",
      })
      .catch((error) => {
        const text = error instanceof Error ? error.message : String(error);
        if (!/single offscreen/i.test(text)) throw error;
      });
  }
  try {
    await creatingOffscreen;
  } finally {
    creatingOffscreen = null;
  }
}

async function closeOffscreen() {
  if (closingOffscreen) return closingOffscreen;
  closingOffscreen = (async () => {
    if (!(await hasOffscreen())) return;
    try {
      await chrome.offscreen.closeDocument();
    } catch {
      // The document was already closed.
    }
  })().finally(() => {
    closingOffscreen = null;
  });
  return closingOffscreen;
}

async function markIdle(error) {
  const previous = await readState();
  await writeState({
    ...EMPTY_STATE,
    recordTabAudio: previous.recordTabAudio,
    recordMic: previous.recordMic,
    error: error || null,
  });
  await closeOffscreen();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function sendToOffscreen(message) {
  await ensureOffscreen();
  try {
    return await chrome.runtime.sendMessage(message);
  } catch (error) {
    const text = error instanceof Error ? error.message : String(error);
    if (!/Receiving end does not exist/i.test(text)) throw error;
    await delay(100);
    return chrome.runtime.sendMessage(message);
  }
}

async function getState() {
  const state = await readState();
  if (!state.recording || stopInFlight) return { ok: true, ...state };

  let alive = false;
  try {
    alive = await hasOffscreen();
  } catch {
    alive = false;
  }
  if (!alive) {
    await markIdle(state.error || "Recording stopped unexpectedly.");
    return { ok: true, ...(await readState()) };
  }

  return { ok: true, ...state };
}

async function cancelPrepare() {
  if (stopInFlight) return { ok: true };
  if (creatingOffscreen) {
    try {
      await creatingOffscreen;
    } catch {
      // Creation failed. Nothing to close.
    }
  }
  if ((await readState()).recording) return { ok: true };
  await closeOffscreen();
  return { ok: true };
}

async function startRecording(message) {
  const state = await readState();
  if (state.recording) {
    return { ok: false, error: "A recording is already in progress." };
  }
  if (state.error) {
    await writeState({ ...state, error: null });
  }
  if (!message.streamId) {
    return { ok: false, error: "Missing tab capture stream." };
  }

  let response;
  try {
    response = await sendToOffscreen({
      target: "offscreen",
      type: "start-recording",
      streamId: message.streamId,
      recordTabAudio: Boolean(message.recordTabAudio),
      recordMic: Boolean(message.recordMic),
    });
  } catch (error) {
    await closeOffscreen();
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Could not start recording.",
    };
  }

  if (!response || !response.ok) {
    await closeOffscreen();
    return {
      ok: false,
      error: (response && response.error) || "Could not start recording.",
    };
  }

  await writeState({
    recording: true,
    startedAt: Date.now(),
    tabTitle: message.tabTitle || "Tab",
    recordTabAudio: Boolean(message.recordTabAudio),
    recordMic: Boolean(message.recordMic),
    error: null,
  });
  return { ok: true };
}

async function stopRecording() {
  stopInFlight = true;
  try {
    const response = await sendToOffscreen({
      target: "offscreen",
      type: "stop-recording",
    });
    if (!response || !response.ok) {
      const error = (response && response.error) || "Could not save the recording.";
      await markIdle(error);
      return { ok: false, error };
    }
    await markIdle(null);
    return { ok: true, filename: response.filename || null };
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not save the recording.";
    await markIdle(message);
    return { ok: false, error: message };
  } finally {
    stopInFlight = false;
  }
}

async function onOffscreenEvent(message) {
  if (stopInFlight) return;
  if (message.type === "recording-saved") {
    await markIdle(null);
    return;
  }
  if (message.type === "recording-failed") {
    await markIdle(message.error || "Could not save the recording.");
  }
}

async function onPopupMessage(message) {
  switch (message.type) {
    case "get-state":
      return getState();
    case "prepare":
      await ensureOffscreen();
      return { ok: true };
    case "cancel-prepare":
      return cancelPrepare();
    case "start":
      return startRecording(message);
    case "stop":
      return stopRecording();
    default:
      return { ok: false, error: "Unknown request." };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target === "offscreen") return false;
  if (message.source === "offscreen") {
    enqueue(() => onOffscreenEvent(message)).catch(() => {});
    return false;
  }
  enqueue(() => onPopupMessage(message))
    .then((result) => {
      try {
        sendResponse(result);
      } catch {
        // The popup closed before the response was delivered.
      }
    })
    .catch((error) => {
      try {
        sendResponse({
          ok: false,
          error: error instanceof Error ? error.message : "Something went wrong.",
        });
      } catch {
        // The popup closed before the response was delivered.
      }
    });
  return true;
});

restoreBadge();

async function restoreBadge() {
  try {
    const state = await readState();
    await updateBadge(Boolean(state.recording));
  } catch {
    // Storage may be unavailable during early startup.
  }
}
