const statusEl = document.querySelector("#status");
const timerEl = document.querySelector("#timer");
const errorEl = document.querySelector("#error");
const tabAudioEl = document.querySelector("#tab-audio");
const micEl = document.querySelector("#mic");
const optionsEl = document.querySelector("#options");
const toggleEl = document.querySelector("#toggle");

let recording = false;
let startedAt = null;
let timerId = null;
let localError = "";
let busy = false;

function describeError(error) {
  const name = error && error.name ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "NotAllowedError" || /permission/i.test(message)) {
    return "Microphone permission was denied.";
  }
  if (name === "NotFoundError") {
    return "No microphone was found.";
  }
  if (/Receiving end does not exist/i.test(message)) {
    return "The recorder failed to start. Try again.";
  }
  return message || "Something went wrong.";
}

function uncapturableReason(url) {
  if (!url) return "This page cannot be recorded.";
  let parsed;
  try {
    parsed = new URL(url);
  } catch {
    return "This page cannot be recorded.";
  }
  const blocked = ["chrome:", "chrome-extension:", "edge:", "about:", "devtools:", "view-source:"];
  if (blocked.includes(parsed.protocol)) {
    return "Chrome system pages cannot be recorded. Open a regular website and try again.";
  }
  if (parsed.hostname === "chromewebstore.google.com" || parsed.hostname === "chrome.google.com") {
    return "The Chrome Web Store cannot be recorded.";
  }
  if (parsed.protocol !== "http:" && parsed.protocol !== "https:" && parsed.protocol !== "file:") {
    return "This page cannot be recorded.";
  }
  return null;
}

function formatElapsed(start) {
  const total = Math.max(0, Math.floor((Date.now() - start) / 1000));
  const hours = Math.floor(total / 3600);
  const minutes = Math.floor((total % 3600) / 60);
  const seconds = total % 60;
  const pad = (value) => String(value).padStart(2, "0");
  if (hours > 0) return `${hours}:${pad(minutes)}:${pad(seconds)}`;
  return `${pad(minutes)}:${pad(seconds)}`;
}

function setError(message) {
  if (!message) {
    errorEl.hidden = true;
    errorEl.textContent = "";
    return;
  }
  errorEl.hidden = false;
  errorEl.textContent = message;
}

function render() {
  toggleEl.textContent = recording ? "Stop recording" : "Start recording";
  toggleEl.classList.toggle("is-recording", recording);
  toggleEl.setAttribute("aria-pressed", recording ? "true" : "false");
  tabAudioEl.disabled = recording;
  micEl.disabled = recording;
  optionsEl.disabled = recording;
  if (recording && startedAt) {
    timerEl.hidden = false;
    timerEl.textContent = formatElapsed(startedAt);
  } else {
    timerEl.hidden = true;
  }
}

function syncTimer() {
  if (timerId) {
    clearInterval(timerId);
    timerId = null;
  }
  if (!recording || !startedAt) return;
  timerId = setInterval(() => {
    timerEl.textContent = formatElapsed(startedAt);
  }, 500);
}

async function refresh() {
  const state = await chrome.runtime.sendMessage({ type: "get-state" });
  recording = Boolean(state && state.recording);
  startedAt = state && state.startedAt ? state.startedAt : null;
  if (recording) {
    const title = state.tabTitle || "this tab";
    statusEl.textContent = `Recording “${title}”`;
    if (typeof state.recordTabAudio === "boolean") tabAudioEl.checked = state.recordTabAudio;
    if (typeof state.recordMic === "boolean") micEl.checked = state.recordMic;
    localError = "";
  } else {
    statusEl.textContent = "Ready";
  }
  setError((state && state.error) || localError);
  render();
  syncTimer();
}

micEl.addEventListener("change", async () => {
  if (!micEl.checked || recording) return;
  micEl.disabled = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
    stream.getTracks().forEach((track) => track.stop());
    localError = "";
    setError("");
  } catch (error) {
    micEl.checked = false;
    localError = describeError(error);
    setError(localError);
  } finally {
    micEl.disabled = recording;
  }
});

toggleEl.addEventListener("click", async () => {
  toggleEl.disabled = true;
  busy = true;
  localError = "";
  setError("");
  let savedName = "";
  try {
    if (recording) {
      statusEl.textContent = "Saving…";
      const response = await chrome.runtime.sendMessage({ type: "stop" });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || "Could not stop recording.");
      }
      savedName = response.filename || "";
    } else {
      const [tab] = await chrome.tabs.query({ active: true, currentWindow: true });
      if (!tab || !tab.id) throw new Error("No active tab to record.");
      const reason = uncapturableReason(tab.url);
      if (reason) throw new Error(reason);

      const recordTabAudio = tabAudioEl.checked;
      const recordMic = micEl.checked;
      const preparePromise = chrome.runtime.sendMessage({ type: "prepare" }).catch(() => {});
      if (recordMic) {
        statusEl.textContent = "Allow the microphone…";
        const mic = await navigator.mediaDevices.getUserMedia({ audio: true });
        mic.getTracks().forEach((track) => track.stop());
      }

      statusEl.textContent = "Starting…";
      const streamId = await chrome.tabCapture.getMediaStreamId({ targetTabId: tab.id });
      if (!streamId) throw new Error("Could not capture this tab.");
      await preparePromise;
      const response = await chrome.runtime.sendMessage({
        type: "start",
        streamId,
        recordTabAudio,
        recordMic,
        tabTitle: tab.title || "Tab",
      });
      if (!response || !response.ok) {
        throw new Error((response && response.error) || "Could not start recording.");
      }
    }
  } catch (error) {
    localError = describeError(error);
    setError(localError);
    if (!recording) {
      await chrome.runtime.sendMessage({ type: "cancel-prepare" }).catch(() => {});
    }
  } finally {
    try {
      await refresh();
    } catch (error) {
      setError(localError || describeError(error));
    }
    if (!recording && savedName) {
      statusEl.textContent = "Saved to Downloads";
    }
    toggleEl.disabled = false;
    busy = false;
  }
});

chrome.runtime.onMessage.addListener((message) => {
  if (busy || !message || message.source !== "offscreen") return;
  if (message.type === "recording-saved") {
    refresh()
      .then(() => {
        if (!recording) statusEl.textContent = "Saved to Downloads";
      })
      .catch(() => {});
    return;
  }
  if (message.type === "recording-failed") {
    const messageError = message.error || "Could not save the recording.";
    refresh()
      .then(() => {
        if (!recording) {
          localError = messageError;
          setError(messageError);
        }
      })
      .catch(() => {});
  }
});

refresh().catch((error) => setError(describeError(error)));
