importScripts(
  "recording-store.js",
  "upload-queue.js",
  "google-auth.js",
  "api-config.js",
  "server-handoff.js"
);

const OFFSCREEN_URL = "pages/offscreen.html";
const STATE_KEY = "recordingState";

const EMPTY_STATE = {
  recording: false,
  startedAt: null,
  tabTitle: null,
  recordTabAudio: true,
  recordMic: true,
  audioOnly: false,
  recordingId: null,
  error: null,
  notice: null,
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
        justification: "Record tab media and continue Drive uploads while the panel is closed",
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

async function releaseOffscreen() {
  const state = await readState();
  if (state.recording) return;
  if (await hasUploadWork().catch(() => false)) {
    await wakeUploader();
    return;
  }
  await closeOffscreen();
}

async function wakeUploader() {
  if (!(await hasUploadWork().catch(() => false))) {
    const state = await readState();
    if (!state.recording) await closeOffscreen();
    return;
  }
  await ensureOffscreen();
  try {
    await chrome.runtime.sendMessage({ target: "offscreen", type: "pump-uploads" });
  } catch {
    // The upload alarm opens the document again.
  }
}

async function queueFinishedRecording(recordingId) {
  if (!recordingId) return;
  try {
    const record = await getRecording(recordingId);
    if (record && record.status === "recording") {
      await updateRecording(recordingId, { status: "interrupted", updatedAt: Date.now() });
    }
    await ensureUploadJob(recordingId);
  } catch {
    // Startup recovery queues the recording again.
  }
}

async function markIdle(error, notice) {
  const previous = await readState();
  await writeState({
    ...EMPTY_STATE,
    recordTabAudio: previous.recordTabAudio,
    recordMic: previous.recordMic !== false,
    audioOnly: Boolean(previous.audioOnly),
    error: error || null,
    notice: notice || null,
  });
  await releaseOffscreen();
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
    return abandonActiveRecording(state, "Saved the partial recording to Downloads.");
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
  await releaseOffscreen();
  return { ok: true };
}

async function startRecording(message) {
  const state = await readState();
  if (state.recording) {
    return { ok: false, error: "A recording is already in progress." };
  }
  if (state.error || state.notice) {
    await writeState({ ...state, error: null, notice: null });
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
      audioOnly: Boolean(message.audioOnly),
    });
  } catch (error) {
    await releaseOffscreen();
    return {
      ok: false,
      error: error instanceof Error ? error.message : "Could not start recording.",
    };
  }

  if (!response || !response.ok) {
    await releaseOffscreen();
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
    audioOnly: Boolean(message.audioOnly),
    recordingId: response.recordingId || null,
    error: null,
    notice: null,
  });
  return { ok: true };
}

const downloads = new Map();
const saverWaiters = new Map();
const popupWillSave = new Set();

async function stopRecording() {
  stopInFlight = true;
  let recordingId = null;
  try {
    const response = await sendToOffscreen({
      target: "offscreen",
      type: "stop-recording",
    });
    recordingId = (response && response.recordingId) || (await readState()).recordingId;
    if (recordingId) popupWillSave.add(recordingId);
    await queueFinishedRecording(recordingId);
    if (!response || !response.ok) {
      await markIdle((response && response.error) || "Could not save the recording.");
      return {
        ok: false,
        error: (response && response.error) || "Could not save the recording.",
        recordingId,
      };
    }
    await markIdle(null);
    return { ok: true, recordingId, filename: response.filename || null };
  } catch (error) {
    const state = await readState();
    recordingId = recordingId || state.recordingId;
    if (recordingId) popupWillSave.add(recordingId);
    await queueFinishedRecording(recordingId);
    const message = error instanceof Error ? error.message : "Could not save the recording.";
    await markIdle(message);
    return { ok: false, error: message, recordingId };
  } finally {
    stopInFlight = false;
  }
}

async function onOffscreenEvent(message) {
  if (stopInFlight || popupWillSave.has(message.recordingId)) return;
  if (message.type === "recording-saved") {
    try {
      await downloadRecording(message.recordingId);
      await queueFinishedRecording(message.recordingId);
      await markIdle(null);
    } catch (error) {
      await queueFinishedRecording(message.recordingId);
      await markIdle(error instanceof Error ? error.message : "Could not save the recording.");
    }
    return;
  }
  if (message.type === "recording-failed") {
    const recovered = await savePartial(message.recordingId);
    await queueFinishedRecording(message.recordingId);
    await markIdle(
      recovered ? null : message.error || "Could not save the recording.",
      recovered ? "Saved the partial recording to Downloads." : null
    );
  }
}

async function downloadRecording(recordingId) {
  if (!recordingId) return null;
  if (downloads.has(recordingId)) return downloads.get(recordingId);
  const task = downloadRecordingOnce(recordingId);
  downloads.set(recordingId, task);
  try {
    return await task;
  } catch (error) {
    downloads.delete(recordingId);
    throw error;
  }
}

async function downloadRecordingOnce(recordingId) {
  const record = await getRecording(recordingId);
  if (!record || record.status === "saved") return null;
  const result = waitForSaver(recordingId);
  try {
    await chrome.tabs.create({
      url: `${chrome.runtime.getURL("pages/saver.html")}?id=${encodeURIComponent(recordingId)}`,
      active: false,
    });
  } catch (error) {
    const waiter = saverWaiters.get(recordingId);
    if (waiter) waiter.reject(error);
    throw error;
  }
  return result;
}

function waitForSaver(recordingId) {
  return new Promise((resolve, reject) => {
    const timeout = setTimeout(() => {
      saverWaiters.delete(recordingId);
      reject(new Error("Could not save the recording."));
    }, 5 * 60 * 1000);
    saverWaiters.set(recordingId, {
      resolve: (filename) => {
        clearTimeout(timeout);
        saverWaiters.delete(recordingId);
        resolve(filename || null);
      },
      reject: (error) => {
        clearTimeout(timeout);
        saverWaiters.delete(recordingId);
        reject(error instanceof Error ? error : new Error("Could not save the recording."));
      },
    });
  });
}

function deliverSaverResult(message) {
  const waiter = saverWaiters.get(message.recordingId);
  if (!waiter) return;
  if (message.ok) waiter.resolve(message.filename || null);
  else waiter.reject(new Error(message.error || "Could not save the recording."));
}

async function savePartial(recordingId) {
  if (!recordingId) return null;
  try {
    return await downloadRecording(recordingId);
  } catch {
    return null;
  }
}

async function abandonActiveRecording(state, notice) {
  let filename = null;
  if (state.recordingId) {
    await updateRecording(state.recordingId, { status: "interrupted", updatedAt: Date.now() }).catch(() => {});
    filename = await savePartial(state.recordingId);
    await queueFinishedRecording(state.recordingId);
  }
  await markIdle(filename ? null : "Recording stopped unexpectedly.", filename ? notice : null);
  return { ok: true, ...(await readState()) };
}

async function recoverAbandonedRecordings() {
  let recovered = false;
  try {
    const alive = await hasOffscreen().catch(() => false);
    const state = await readState();
    const rows = await listRecordings();
    for (const row of rows) {
      if (!row || row.status === "saved") continue;
      if (row.status === "recording" && alive && (!state.recordingId || state.recordingId === row.id)) {
        continue;
      }
      if (row.status === "recording") {
        await updateRecording(row.id, { status: "interrupted", updatedAt: Date.now() });
      }
      const filename = await savePartial(row.id);
      await ensureUploadJob(row.id).catch(() => {});
      if (filename) recovered = true;
    }
  } catch {
    return;
  }
  if (!recovered) return;
  const state = await readState();
  if (!state.recording) {
    await writeState({ ...state, notice: "Saved the partial recording to Downloads." });
  }
}

async function onUploadBridge(message) {
  switch (message.type) {
    case "storage-get":
      return { ok: true, stored: await chrome.storage.local.get(message.keys) };
    case "storage-set":
      await chrome.storage.local.set(message.items || {});
      return { ok: true };
    case "storage-remove":
      await chrome.storage.local.remove(message.keys);
      return { ok: true };
    case "auth-token":
      if (!extensionClientConfigured()) {
        return {
          ok: false,
          error: "Add the Chrome extension client id in manifest.json, then reload the extension.",
        };
      }
      return { ok: true, token: await readAuthToken(Boolean(message.interactive)) };
    case "drop-token":
      await dropAuthToken(message.token);
      return { ok: true };
    default:
      return { ok: false, error: "Unknown request." };
  }
}

function extensionClientConfigured() {
  const manifest = chrome.runtime.getManifest();
  const id = manifest.oauth2 && manifest.oauth2.client_id;
  return (
    typeof id === "string" &&
    Boolean(id.trim()) &&
    id.trim() !== "YOUR_CHROME_EXTENSION_CLIENT_ID.apps.googleusercontent.com"
  );
}

function readAuthToken(interactive) {
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken({ interactive: interactive }, (token) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError) {
        reject(new Error(runtimeError.message || "Google sign-in was cancelled."));
        return;
      }
      resolve(authTokenValue(token));
    });
  });
}

function dropAuthToken(token) {
  return new Promise((resolve) => {
    if (!token) {
      resolve();
      return;
    }
    chrome.identity.removeCachedAuthToken({ token: token }, () => resolve());
  });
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
    case "save-recording":
      popupWillSave.delete(message.recordingId);
      return { ok: true, filename: await downloadRecording(message.recordingId) };
    case "wake-uploads":
      await queueFinishedRecording(message.recordingId);
      await wakeUploader();
      return { ok: true };
    default:
      return { ok: false, error: "Unknown request." };
  }
}

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (message && message.type === "queue-server") {
    handoffUploadedJob(message.jobId, { code: message.code, redirectUri: message.redirectUri })
      .then((result) => {
        try {
          sendResponse(result);
        } catch {
          // The side panel closed before the response was delivered.
        }
      })
      .catch((error) => {
        try {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : "Could not queue the recording.",
          });
        } catch {
          // The side panel closed before the response was delivered.
        }
      });
    return true;
  }
  if (!message || message.target === "offscreen") return false;
  if (message.source === "upload-bridge") {
    onUploadBridge(message)
      .then((result) => {
        try {
          sendResponse(result);
        } catch {
          // The offscreen document closed before the response was delivered.
        }
      })
      .catch((error) => {
        try {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : "Could not reach the extension.",
          });
        } catch {
          // The offscreen document closed before the response was delivered.
        }
      });
    return true;
  }
  if (message.source === "upload") {
    if (message.type === "idle") releaseOffscreen().catch(() => {});
    if (message.type === "progress" && message.job && message.job.status === "uploaded") {
      handoffUploadedJob(message.job.id).catch(() => {});
    }
    sendResponse({ ok: true });
    return false;
  }
  if (message.source === "saver") {
    deliverSaverResult(message);
    sendResponse({ ok: true });
    return false;
  }
  if (message.source === "offscreen") {
    enqueue(() => onOffscreenEvent(message))
      .then(() => {
        try {
          sendResponse({ ok: true });
        } catch {
          // The recorder closed before the save finished.
        }
      })
      .catch((error) => {
        try {
          sendResponse({
            ok: false,
            error: error instanceof Error ? error.message : "Could not save the recording.",
          });
        } catch {
          // The recorder closed before the save finished.
        }
      });
    return true;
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
recoverAbandonedRecordings()
  .catch(() => {})
  .finally(() => {
    wakeUploader().catch(() => {});
    resumeServerHandoff().catch(() => {});
  });

chrome.sidePanel.setPanelBehavior({ openPanelOnActionClick: false }).catch(() => {});
chrome.action.onClicked.addListener((tab) => {
  if (!tab || tab.windowId == null) return;
  chrome.sidePanel.open({ windowId: tab.windowId });
});
chrome.alarms.create("upload-watch", { periodInMinutes: 1 });
chrome.alarms.onAlarm.addListener((alarm) => {
  if (alarm.name !== "upload-watch") return;
  wakeUploader().catch(() => {});
  resumeServerHandoff().catch(() => {});
});

async function restoreBadge() {
  try {
    const state = await readState();
    await updateBadge(Boolean(state.recording));
  } catch {
    // Storage may be unavailable during early startup.
  }
}
