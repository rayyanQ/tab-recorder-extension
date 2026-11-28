var UPLOAD_JOBS = "jobs";

async function putJob(job) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(UPLOAD_JOBS, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not store the upload."));
    tx.objectStore(UPLOAD_JOBS).put(job);
  });
}

async function getJob(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(UPLOAD_JOBS, "readonly").objectStore(UPLOAD_JOBS).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("Could not read the upload."));
  });
}

async function updateJob(id, patch) {
  const current = await getJob(id);
  if (!current) return null;
  const next = { ...current, ...patch, id };
  await putJob(next);
  return next;
}

async function listJobs() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(UPLOAD_JOBS, "readonly").objectStore(UPLOAD_JOBS).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error || new Error("Could not list uploads."));
  });
}

async function findJobByRecordingId(recordingId) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const store = db.transaction(UPLOAD_JOBS, "readonly").objectStore(UPLOAD_JOBS);
    const request = store.index("recordingId").get(recordingId);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("Could not find the upload."));
  });
}

async function enqueueUploadJob(record) {
  if (!record || !record.id) return null;
  const existing = await findJobByRecordingId(record.id);
  if (existing) return existing;
  const now = Date.now();
  const job = {
    id: crypto.randomUUID(),
    recordingId: record.id,
    filename: record.filename || "tab-recording.webm",
    mimeType: record.mimeType || "video/webm",
    bytesTotal: record.bytesWritten || 0,
    bytesUploaded: 0,
    status: "pending_upload",
    driveFileId: null,
    folderId: null,
    sessionUri: null,
    sessionExpiresAt: 0,
    error: null,
    attempts: 0,
    nextAttemptAt: 0,
    createdAt: now,
    updatedAt: now,
  };
  await putJob(job);
  return job;
}

async function ensureUploadJob(recordingId) {
  if (!recordingId) return null;
  const record = await getRecording(recordingId);
  if (!record || record.status === "recording") return null;
  let bytes = record.bytesWritten || 0;
  if (!bytes) {
    try {
      const file = await openRecordingFile(recordingId);
      bytes = file.size || 0;
    } catch {
      bytes = 0;
    }
  }
  if (!bytes) return null;
  return enqueueUploadJob({ ...record, bytesWritten: bytes });
}

async function dismissUploadJob(id) {
  const job = await getJob(id);
  if (!job || job.status === "uploaded" || job.status === "queued_transcription") return job;
  return updateJob(id, {
    status: "dismissed",
    error: null,
    nextAttemptAt: 0,
    updatedAt: Date.now(),
  });
}

async function retryUploadJob(id) {
  const job = await getJob(id);
  if (!job || job.status === "uploaded" || job.status === "queued_transcription") return job;
  return updateJob(id, {
    status: "pending_upload",
    error: null,
    attempts: 0,
    nextAttemptAt: 0,
    updatedAt: Date.now(),
  });
}

async function hasUploadWork() {
  const jobs = await listJobs();
  return jobs.some((job) => job && (job.status === "pending_upload" || job.status === "uploading"));
}
