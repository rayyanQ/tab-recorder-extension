const queueEmptyEl = document.querySelector("#queue-empty");
const queueListEl = document.querySelector("#queue-list");

function formatBytes(bytes) {
  const value = Number(bytes) || 0;
  const mb = value / (1024 * 1024);
  if (mb < 10) return mb.toFixed(1) + " MB";
  return Math.round(mb) + " MB";
}

function jobLabel(job) {
  if (job.status === "uploaded") return "Uploaded";
  if (job.status === "failed") return job.error || "Upload failed";
  if (job.status === "uploading") {
    return "Uploading " + formatBytes(job.bytesUploaded) + " of " + formatBytes(job.bytesTotal);
  }
  if (job.error) return job.error;
  return "Waiting to upload";
}

function jobProgress(job) {
  if (!job.bytesTotal) return job.status === "uploaded" ? 100 : 0;
  return Math.max(0, Math.min(100, Math.round((job.bytesUploaded / job.bytesTotal) * 100)));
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
  const bar = document.createElement("div");
  bar.className = "queue-bar";
  const fill = document.createElement("span");
  fill.style.width = jobProgress(job) + "%";
  bar.appendChild(fill);
  item.append(name, detail, bar);
  if (job.status !== "uploaded") {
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
  let jobs = [];
  try {
    jobs = await listJobs();
  } catch {
    return;
  }
  jobs = jobs.filter((job) => job && job.status !== "dismissed");
  jobs.sort((a, b) => (b.createdAt || 0) - (a.createdAt || 0));
  queueListEl.replaceChildren();
  queueEmptyEl.hidden = jobs.length > 0;
  for (const job of jobs) queueListEl.appendChild(renderJob(job));
}

queueListEl.addEventListener("click", (event) => {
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
