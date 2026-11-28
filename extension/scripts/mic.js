const statusEl = document.querySelector("#status");
const allowEl = document.querySelector("#allow");
const settingsEl = document.querySelector("#settings");

async function micPermissionState() {
  try {
    const status = await navigator.permissions.query({ name: "microphone" });
    return status.state;
  } catch {
    return "prompt";
  }
}

function showBlocked() {
  statusEl.textContent =
    "Chrome blocked the microphone for Tab Recorder. In microphone settings, find Tab Recorder under Not allowed and set it to Allow. Then click Allow microphone again.";
  settingsEl.hidden = false;
  allowEl.disabled = false;
}

allowEl.addEventListener("click", async () => {
  allowEl.disabled = true;
  settingsEl.hidden = true;
  try {
    const stream = await navigator.mediaDevices.getUserMedia({ audio: true, video: false });
    stream.getTracks().forEach((track) => track.stop());
    await chrome.storage.session.set({ micWanted: true });
    statusEl.textContent = "Microphone allowed. You can close this tab.";
    setTimeout(() => window.close(), 700);
  } catch (error) {
    const state = await micPermissionState();
    if (state === "denied") {
      showBlocked();
      return;
    }
    allowEl.disabled = false;
    statusEl.textContent =
      error && error.name === "NotAllowedError"
        ? "The microphone request was dismissed. Click Allow microphone to try again."
        : error instanceof Error
          ? error.message
          : "Could not use the microphone.";
  }
});

settingsEl.addEventListener("click", async () => {
  try {
    await chrome.tabs.create({ url: "chrome://settings/content/microphone" });
  } catch {
    statusEl.textContent =
      "Open Chrome Settings, then Privacy and security, Site settings, Microphone. Set Tab Recorder to Allow.";
  }
});

micPermissionState().then((state) => {
  if (state === "denied") {
    showBlocked();
    return;
  }
  if (state === "granted") {
    chrome.storage.session.set({ micWanted: true }).finally(() => {
      statusEl.textContent = "Microphone already allowed. You can close this tab.";
      setTimeout(() => window.close(), 700);
    });
  }
});
