const queueEmptyEl = document.querySelector("#queue-empty");
const queueListEl = document.querySelector("#queue-list");

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  const mb = value / (1024 * 1024);
  if (mb < 10) return mb.toFixed(1) + " MB";
  return Math.round(mb) + " MB";
}

var serverOnline = true;
var serverKnown = false;
var serverJobs = Object.create(null);
var renderingQueue = false;

function jobLabel(job) {
  if (job.status === "uploaded" || job.status === "queued_transcription") return "Uploaded";
  if (job.status === "failed") return job.error || "Upload failed";
  if (job.status === "uploading") {
    return "Uploading " + formatBytes(job.bytesUploaded) + " of " + formatBytes(job.bytesTotal);
  }
  if (job.error) return job.error;
  return "Waiting to upload";
}

function jobProgress(job) {
  if (job.status === "uploaded" || job.status === "queued_transcription") return 100;
  if (!job.bytesTotal) return 0;
  return Math.max(0, Math.min(100, Math.round((job.bytesUploaded / job.bytesTotal) * 100)));
}

function serverLine(job) {
  if (!serverKnown) return "";
  if (!serverOnline) return "Server offline";
  const remote = serverJobs[job.recordingId];
  if (remote === "failed") return "Transcription failed";
  if (remote === "transcribing") return "Transcribing";
  if (remote === "transcribed") return "Transcribed";
  if (remote === "completed") return "Completed";
  if (remote === "queued_transcription") return "Queued";
  if (job.needsInteractiveAuth && job.serverError) return job.serverError;
  return "";
}

async function refreshServer() {
  if (typeof API_ORIGIN !== "string" || !API_ORIGIN) {
    serverOnline = false;
    serverKnown = true;
    return;
  }
  try {
    const health = await fetch(API_ORIGIN + "/health");
    serverOnline = health.ok;
  } catch {
    serverOnline = false;
    serverKnown = true;
    serverJobs = Object.create(null);
    return;
  }
  serverKnown = true;
  if (!serverOnline) {
    serverJobs = Object.create(null);
    return;
  }
  let jobs = [];
  try {
    jobs = await listJobs();
  } catch {
    return;
  }
  const next = Object.create(null);
  for (const job of jobs) {
    if (!job || !job.recordingId || job.status === "dismissed") continue;
    try {
      const response = await fetch(API_ORIGIN + "/jobs/" + encodeURIComponent(job.recordingId));
      if (!response.ok) continue;
      const body = await response.json();
      if (body && body.status) next[job.recordingId] = body.status;
    } catch {
      serverOnline = false;
    }
  }
  serverJobs = next;
}

function renderJob(job) {
  const item = document.createElement("li");
  const name = document.createElement("p");
  name.className = "queue-name";
  name.textContent = job.filename || "Recording";
  const detail = document.createElement("p");
  detail.className = "queue-detail";
  if (job.status === "failed") detail.classList.add("is-error");
  detail.textContent = jobLabel(job);
  const server = document.createElement("p");
  server.className = "queue-server";
  server.textContent = serverLine(job);
  if (!server.textContent) server.hidden = true;
  const bar = document.createElement("div");
  bar.className = "queue-bar";
  const fill = document.createElement("span");
  fill.style.width = jobProgress(job) + "%";
  bar.appendChild(fill);
  item.append(name, detail, server, bar);
  if (job.status === "uploaded" && job.needsInteractiveAuth) {
    const queue = document.createElement("button");
    queue.type = "button";
    queue.textContent = "Queue";
    queue.dataset.queue = job.id;
    item.appendChild(queue);
  }
  if (job.status !== "uploaded" && job.status !== "queued_transcription") {
    if (job.status === "failed" || (job.status === "pending_upload" && job.error)) {
      const retry = document.createElement("button");
      retry.type = "button";
      retry.textContent = "Retry";
      retry.dataset.retry = job.id;
      item.appendChild(retry);
    }
    const remove = document.createElement("button");
    remove.type = "button";
    remove.textContent = "Remove";
    remove.dataset.dismiss = job.id;
    item.appendChild(remove);
  }
  return item;
}

async function renderQueue() {
  if (renderingQueue) return;
  renderingQueue = true;
  try {
    try {
      await refreshServer();
    } catch {
      serverOnline = false;
      serverKnown = true;
    }
    const jobs = (await listJobs())
      .filter((job) => job && job.status !== "dismissed")
      .sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
    queueListEl.replaceChildren();
    queueEmptyEl.hidden = jobs.length > 0;
    for (const job of jobs) queueListEl.appendChild(renderJob(job));
  } catch {
    // IndexedDB can be briefly closed while the extension reloads.
  } finally {
    renderingQueue = false;
  }
}

queueListEl.addEventListener("click", (event) => {
  const queueButton = event.target.closest("button[data-queue]");
  if (queueButton && !queueButton.disabled) {
    const jobId = queueButton.dataset.queue;
    const built = buildIdentityAuthUrl(true);
    queueButton.disabled = true;
    chrome.identity.launchWebAuthFlow({ url: built.url, interactive: true }, (responseUrl) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError || !responseUrl) {
        renderQueue().catch(() => {});
        return;
      }
      let code = "";
      try {
        code = new URL(responseUrl).searchParams.get("code") || "";
      } catch {
        code = "";
      }
      if (!code) {
        renderQueue().catch(() => {});
        return;
      }
      chrome.runtime.sendMessage(
        { type: "queue-server", jobId, code, redirectUri: built.redirectUri },
        () => {
          renderQueue().catch(() => {});
        }
      );
    });
    return;
  }
  const retry = event.target.closest("button[data-retry]");
  const dismiss = event.target.closest("button[data-dismiss]");
  const button = retry || dismiss;
  if (!button || button.disabled) return;
  button.disabled = true;
  const action = retry
    ? retryUploadJob(button.dataset.retry).then(() => chrome.runtime.sendMessage({ type: "wake-uploads" }))
    : dismissUploadJob(button.dataset.dismiss);
  action.then(() => renderQueue()).catch(() => renderQueue());
});

chrome.runtime.onMessage.addListener((message) => {
  if (!message || message.source !== "upload") return;
  renderQueue().catch(() => {});
});

renderQueue().catch(() => {});
setInterval(() => {
  renderQueue().catch(() => {});
}, 2000);
