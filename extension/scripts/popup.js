const statusEl = document.querySelector("#status");
const timerEl = document.querySelector("#timer");
const errorEl = document.querySelector("#error");
const tabAudioEl = document.querySelector("#tab-audio");
const micEl = document.querySelector("#mic");
const audioOnlyEl = document.querySelector("#audio-only");
const optionsEl = document.querySelector("#options");
const toggleEl = document.querySelector("#toggle");
const accountEmailEl = document.querySelector("#account-email");
const accountStatusEl = document.querySelector("#account-status");
const signInEl = document.querySelector("#sign-in");
const retryFolderEl = document.querySelector("#retry-folder");
const signOutEl = document.querySelector("#sign-out");

let recording = false;
let startedAt = null;
let timerId = null;
let localError = "";
let busy = false;
let accountBusy = false;
let signInReady = false;
let account = {
  mode: "pending",
  email: "",
  detail: "Checking Google account…",
  error: false,
};

async function micPermissionState() {
  try {
    const status = await navigator.permissions.query({ name: "microphone" });
    return status.state;
  } catch {
    return "prompt";
  }
}

async function openMicPage() {
  const url = chrome.runtime.getURL("pages/mic.html");
  try {
    const contexts = await chrome.runtime.getContexts({
      contextTypes: ["TAB"],
      documentUrls: [url],
    });
    const tabId = contexts[0] && contexts[0].tabId;
    if (tabId) {
      await chrome.tabs.update(tabId, { active: true });
      return;
    }
  } catch {
    // Open a new tab below.
  }
  await chrome.tabs.create({ url, active: true });
}

function describeError(error) {
  const name = error && error.name ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "NotAllowedError") {
    return "Chrome blocked the microphone. Allow it in the microphone tab, then try again.";
  }
  if (name === "NotFoundError") {
    return "No microphone was found.";
  }
  if (/Receiving end does not exist/i.test(message)) {
    return "The recorder failed to start. Try again.";
  }
  if (/has not been invoked for the current page/i.test(message)) {
    return "Click the Tab Recorder icon on this tab, then start recording.";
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
  audioOnlyEl.disabled = recording;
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
    if (typeof state.audioOnly === "boolean") audioOnlyEl.checked = state.audioOnly;
    localError = "";
  } else {
    statusEl.textContent = state && state.notice ? state.notice : "Ready";
    const stored = await chrome.storage.session.get("micWanted");
    micEl.checked = stored.micWanted !== false;
  }
  setError((state && state.error) || localError);
  render();
  syncTimer();
}

micEl.addEventListener("change", async () => {
  if (recording) return;
  if (!micEl.checked) {
    await chrome.storage.session.set({ micWanted: false });
    localError = "";
    setError("");
    return;
  }

  const micState = await micPermissionState();
  if (micState === "granted") {
    await chrome.storage.session.set({ micWanted: true });
    localError = "";
    setError("");
    return;
  }

  if (micState === "denied") {
    micEl.checked = false;
    localError =
      "Chrome blocked the microphone. Allow Tab Recorder in microphone settings, then turn it on again.";
    setError(localError);
    await openMicPage();
    return;
  }

  localError = "Allow the microphone in the tab that just opened, then turn it on again.";
  setError(localError);
  await openMicPage();
});

chrome.storage.session.onChanged.addListener((changes) => {
  if (recording || !changes.micWanted) return;
  micPermissionState().then((micState) => {
    micEl.checked = Boolean(changes.micWanted.newValue) && micState === "granted";
    if (micEl.checked) {
      localError = "";
      setError("");
      statusEl.textContent = "Microphone allowed";
    }
  });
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
      if (response && response.recordingId) {
        try {
          savedName = (await saveRecordingFile(response.recordingId)) || "";
        } catch (error) {
          const fallback = await chrome.runtime
            .sendMessage({ type: "save-recording", recordingId: response.recordingId })
            .catch(() => null);
          savedName = (fallback && fallback.filename) || "";
          if (!savedName) throw error;
        }
      }
      if (!savedName) {
        throw new Error((response && !response.ok && response.error) || "The recording was empty.");
      }
    } else {
      const [tab] = await chrome.tabs.query({ active: true, lastFocusedWindow: true });
      if (!tab || !tab.id) throw new Error("No active tab to record.");
      const reason = uncapturableReason(tab.url);
      if (reason) throw new Error(reason);

      const recordTabAudio = tabAudioEl.checked;
      const recordMic = micEl.checked;
      const audioOnly = audioOnlyEl.checked;
      const preparePromise = chrome.runtime.sendMessage({ type: "prepare" }).catch(() => {});
      if (audioOnly && !recordTabAudio && !recordMic) {
        throw new Error("Audio-only recording needs tab audio or a microphone.");
      }
      if (recordMic) {
        const micState = await micPermissionState();
        if (micState !== "granted") {
          await openMicPage();
          throw new Error(
            micState === "denied"
              ? "Chrome blocked the microphone. Allow Tab Recorder in microphone settings, then start again."
              : "Allow the microphone in the tab that just opened, then start again."
          );
        }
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
        audioOnly,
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

function renderAccount() {
  const signedOut = account.mode === "signed-out";
  accountEmailEl.hidden = !account.email;
  accountEmailEl.textContent = account.email || "";
  accountStatusEl.textContent = account.detail;
  accountStatusEl.classList.toggle("is-error", Boolean(account.error));
  signInEl.hidden = !signedOut;
  signInEl.disabled = accountBusy || !signInReady;
  retryFolderEl.hidden = account.mode !== "folder-error";
  retryFolderEl.disabled = accountBusy;
  signOutEl.hidden = signedOut || account.mode === "pending";
  signOutEl.disabled = accountBusy;
}

function showSignedOut(detail, isError) {
  account = {
    mode: "signed-out",
    email: "",
    detail,
    error: Boolean(isError),
  };
}

async function connectDrive(session) {
  account = {
    mode: "pending",
    email: session.email,
    detail: "Connecting Drive…",
    error: false,
  };
  renderAccount();
  try {
    const token = await getGoogleAccessToken();
    if (!token) {
      await prepareGoogleSignIn();
      signInReady = true;
      showSignedOut("Google sign-in expired. Sign in again.", true);
      return;
    }
    await ensureDriveFolder(token, session.sub);
    account = {
      mode: "ready",
      email: session.email,
      detail: "Drive folder ready",
      error: false,
    };
  } catch (error) {
    account = {
      mode: "folder-error",
      email: session.email,
      detail: describeError(error),
      error: true,
    };
  }
}

async function restoreAccount() {
  await discardLegacyGoogleSession();
  if (!googleClientConfigured()) {
    signInReady = true;
    showSignedOut(
      "Add the Chrome extension client id in manifest.json. Recording still works without signing in.",
      false
    );
    renderAccount();
    return;
  }
  const existing = await getStoredGoogleSession();
  try {
    const session = await restoreGoogleSession();
    if (!session) {
      await prepareGoogleSignIn();
      signInReady = true;
      showSignedOut(
        existing
          ? "Google sign-in expired. Sign in again."
          : "Recording still works without signing in.",
        Boolean(existing)
      );
      renderAccount();
      return;
    }
    await connectDrive(session);
    renderAccount();
  } catch (error) {
    if (existing && existing.email) {
      account = {
        mode: "folder-error",
        email: existing.email,
        detail: describeError(error),
        error: true,
      };
    } else {
      try {
        await prepareGoogleSignIn();
        signInReady = true;
      } catch {
        signInReady = false;
      }
      showSignedOut(describeError(error), true);
    }
    renderAccount();
  }
}

signInEl.addEventListener("click", () => {
  if (accountBusy) return;
  accountBusy = true;
  let flow;
  try {
    flow = startGoogleSignIn();
  } catch (error) {
    accountBusy = false;
    showSignedOut(describeError(error), true);
    renderAccount();
    return;
  }
  account = { mode: "pending", email: "", detail: "Signing in…", error: false };
  renderAccount();
  flow
    .then((session) => connectDrive(session))
    .catch(async (error) => {
      try {
        await prepareGoogleSignIn();
        signInReady = true;
      } catch {
        signInReady = false;
      }
      showSignedOut(describeError(error), true);
    })
    .finally(() => {
      accountBusy = false;
      renderAccount();
    });
});

retryFolderEl.addEventListener("click", () => {
  if (accountBusy) return;
  accountBusy = true;
  const email = account.email;
  account = { mode: "pending", email, detail: "Connecting Drive…", error: false };
  renderAccount();
  getStoredGoogleSession()
    .then(async (session) => {
      if (!session) {
        await prepareGoogleSignIn();
        signInReady = true;
        showSignedOut("Google sign-in expired. Sign in again.", true);
        return;
      }
      await connectDrive(session);
    })
    .catch(async (error) => {
      account = {
        mode: "folder-error",
        email,
        detail: describeError(error),
        error: true,
      };
    })
    .finally(() => {
      accountBusy = false;
      renderAccount();
    });
});

signOutEl.addEventListener("click", () => {
  if (accountBusy) return;
  accountBusy = true;
  account = { mode: "pending", email: account.email, detail: "Signing out…", error: false };
  renderAccount();
  signOutGoogle()
    .then(() => prepareGoogleSignIn())
    .then(() => {
      signInReady = true;
      showSignedOut("Recording still works without signing in.", false);
    })
    .catch((error) => {
      signInReady = false;
      showSignedOut(describeError(error), true);
    })
    .finally(() => {
      accountBusy = false;
      renderAccount();
    });
});

refresh().catch((error) => setError(describeError(error)));
restoreAccount().catch((error) => {
  showSignedOut(describeError(error), true);
  renderAccount();
});
