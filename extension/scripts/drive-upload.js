var UPLOAD_CHUNK_BYTES = 8 * 1024 * 1024;

function uploadFailure(message, kind) {
  const error = new Error(message || "Could not upload the recording.");
  error.kind = kind || "retry";
  return error;
}

function offsetFromRange(header, fallback) {
  const match = /bytes=\d+-(\d+)/.exec(header || "");
  if (!match) return fallback;
  const next = Number(match[1]) + 1;
  return Number.isFinite(next) ? next : fallback;
}

async function publishJob(id) {
  const job = await getJob(id);
  if (!job) return;
  try {
    await chrome.runtime.sendMessage({ source: "upload", type: "progress", job });
  } catch {
    // The panel is closed. The job is already saved.
  }
}

let uploadPumpStarted = false;

function pumpUploads() {
  if (uploadPumpStarted) return;
  uploadPumpStarted = true;
  runUploadPump()
    .catch(() => {})
    .finally(() => {
      uploadPumpStarted = false;
      chrome.runtime.sendMessage({ source: "upload", type: "idle" }).catch(() => {});
    });
}

async function runUploadPump() {
  while (true) {
    const job = await nextUploadJob();
    if (!job) break;
    const wait = (job.nextAttemptAt || 0) - Date.now();
    if (wait > 0) {
      await delay(Math.min(wait, 2000));
      continue;
    }
    const latest = await getJob(job.id);
    if (!latest || latest.status === "uploaded" || latest.status === "failed" || latest.status === "dismissed") continue;
    try {
      await uploadOne(latest);
    } catch (error) {
      await rememberUploadFailure(latest, error);
    }
  }
}

async function nextUploadJob() {
  const jobs = await listJobs();
  const waiting = jobs.filter(
    (job) => job && (job.status === "pending_upload" || job.status === "uploading")
  );
  waiting.sort((a, b) => (a.createdAt || 0) - (b.createdAt || 0));
  return waiting[0] || null;
}

async function uploadOne(job) {
  const currentJob = await getJob(job.id);
  if (!currentJob || currentJob.status === "dismissed" || currentJob.status === "uploaded") return;
  await updateJob(job.id, { status: "uploading", error: null, updatedAt: Date.now() });
  await publishJob(job.id);

  const account = await getStoredGoogleSession();
  if (!account) throw uploadFailure("Sign in to upload recordings.", "permanent");
  const token = await uploadToken();
  const folder = await ensureDriveFolder(token, account.sub);
  let current = await updateJob(job.id, { folderId: folder.id, updatedAt: Date.now() });

  const existing = await findDriveFile(token, current.recordingId);
  if (existing) {
    await finishUploaded(current, existing.id, current.bytesTotal);
    return;
  }

  const file = await openUploadFile(current.recordingId);
  const total = file.size || 0;
  if (!total) throw uploadFailure("The recording was empty.", "permanent");
  current = await updateJob(current.id, { bytesTotal: total, updatedAt: Date.now() });

  if (!current.sessionUri || (current.sessionExpiresAt && current.sessionExpiresAt < Date.now())) {
    current = await startUploadSession(current, token, folder.id, total);
  }

  let offset = current.bytesUploaded || 0;
  let sessionRestarts = 0;
  if (current.sessionUri) {
    const probed = await querySessionOffset(current.sessionUri, token, total, offset);
    if (probed.done) {
      await finishUploaded(current, probed.fileId, total);
      return;
    }
    offset = probed.offset;
    current = await updateJob(current.id, { bytesUploaded: offset, updatedAt: Date.now() });
    await publishJob(current.id);
  }

  while (offset < total) {
    const end = Math.min(offset + UPLOAD_CHUNK_BYTES, total);
    let result;
    try {
      result = await putUploadSlice(current, token, file.slice(offset, end), offset, end - 1, total);
    } catch (error) {
      if (error.kind !== "session" || sessionRestarts >= 2) throw error;
      sessionRestarts += 1;
      const freshToken = await uploadToken();
      const found = await findDriveFile(freshToken, current.recordingId);
      if (found) {
        await finishUploaded(current, found.id, total);
        return;
      }
      current = await updateJob(current.id, {
        sessionUri: null,
        sessionExpiresAt: 0,
        bytesUploaded: 0,
        updatedAt: Date.now(),
      });
      current = await startUploadSession(current, freshToken, folder.id, total);
      offset = 0;
      continue;
    }
    if (result.done) {
      await finishUploaded(current, result.fileId, total);
      return;
    }
    offset = result.offset;
    current = await updateJob(current.id, { bytesUploaded: offset, updatedAt: Date.now() });
    await publishJob(current.id);
  }

  const found = await findDriveFile(await uploadToken(), current.recordingId);
  if (!found) throw uploadFailure("Drive did not finish the upload.", "retry");
  await finishUploaded(current, found.id, total);
}

async function finishUploaded(job, fileId, total) {
  const current = await getJob(job.id);
  if (!current || current.status === "dismissed") return;
  await updateJob(job.id, {
    status: "uploaded",
    driveFileId: fileId || job.driveFileId || null,
    bytesUploaded: total || job.bytesTotal || 0,
    error: null,
    updatedAt: Date.now(),
  });
  await publishJob(job.id);
}

async function rememberUploadFailure(job, error) {
  const current = await getJob(job.id);
  if (!current || current.status === "dismissed") return;
  const kind = error && error.kind;
  if (kind === "permanent") {
    await updateJob(job.id, {
      status: "failed",
      error: error.message,
      updatedAt: Date.now(),
    });
    await publishJob(job.id);
    return;
  }
  const attempts = (job.attempts || 0) + 1;
  const backoff = Math.min(5 * 60 * 1000, 2000 * 2 ** Math.min(attempts, 8));
  const patch = {
    status: "pending_upload",
    error: error instanceof Error ? error.message : "Could not upload the recording.",
    attempts,
    nextAttemptAt: Date.now() + backoff,
    updatedAt: Date.now(),
  };
  if (kind === "session") {
    patch.sessionUri = null;
    patch.sessionExpiresAt = 0;
  }
  await updateJob(job.id, patch);
  await publishJob(job.id);
}

async function uploadToken() {
  const token = await getGoogleAccessToken();
  if (!token) throw uploadFailure("Sign in to upload recordings.", "permanent");
  return token;
}

async function openUploadFile(recordingId) {
  try {
    return await openRecordingFile(recordingId);
  } catch {
    throw uploadFailure("The recording file is missing.", "permanent");
  }
}

async function findDriveFile(token, recordingId) {
  const query =
    "trashed=false and appProperties has { key='recordingId' and value='" +
    String(recordingId).replace(/'/g, "") +
    "' }";
  const url = new URL("https://www.googleapis.com/drive/v3/files");
  url.searchParams.set("q", query);
  url.searchParams.set("fields", "files(id,name)");
  url.searchParams.set("pageSize", "1");
  url.searchParams.set("spaces", "drive");
  const response = await driveRequest(url.toString(), token);
  if (!response) return null;
  const body = await readUploadJson(response);
  const files = body.files || [];
  return files[0] || null;
}

async function startUploadSession(job, token, folderId, total) {
  const response = await driveRequest(
    "https://www.googleapis.com/upload/drive/v3/files?uploadType=resumable&fields=id",
    token,
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json; charset=UTF-8",
        "X-Upload-Content-Type": job.mimeType || "video/webm",
        "X-Upload-Content-Length": String(total),
      },
      body: JSON.stringify({
        name: job.filename || "tab-recording.webm",
        parents: [folderId],
        appProperties: {
          recordingId: job.recordingId,
          jobId: job.id,
        },
      }),
    }
  );
  const sessionUri = response && response.headers.get("Location");
  if (!sessionUri) throw uploadFailure("Drive did not start the upload.", "retry");
  return updateJob(job.id, {
    sessionUri,
    sessionExpiresAt: Date.now() + 6 * 24 * 60 * 60 * 1000,
    bytesUploaded: 0,
    updatedAt: Date.now(),
  });
}

async function querySessionOffset(sessionUri, token, total, fallback) {
  const response = await driveRequest(sessionUri, token, {
    method: "PUT",
    headers: { "Content-Range": "bytes */" + total },
  });
  if (!response) return { done: false, offset: fallback || 0 };
  if (response.status === 200 || response.status === 201) {
    const body = await readUploadJson(response);
    return { done: true, fileId: body.id || null, offset: total };
  }
  return { done: false, offset: offsetFromRange(response.headers.get("Range"), fallback || 0) };
}

async function putUploadSlice(job, token, slice, start, end, total) {
  const response = await driveRequest(job.sessionUri, token, {
    method: "PUT",
    headers: {
      "Content-Range": "bytes " + start + "-" + end + "/" + total,
      "Content-Type": job.mimeType || "video/webm",
    },
    body: slice,
  });
  if (!response) throw uploadFailure("Could not reach Google Drive.", "retry");
  if (response.status === 200 || response.status === 201) {
    const body = await readUploadJson(response);
    return { done: true, fileId: body.id || null, offset: total };
  }
  if (response.status === 308) {
    return { done: false, offset: offsetFromRange(response.headers.get("Range"), end + 1) };
  }
  throw await uploadStatusError(response);
}

async function driveRequest(url, token, options, refreshed) {
  const init = options || {};
  const headers = new Headers(init.headers || {});
  headers.set("Authorization", "Bearer " + token);
  let response;
  try {
    response = await fetch(url, { ...init, headers });
  } catch {
    throw uploadFailure("Could not reach Google Drive.", "retry");
  }
  if (response.status === 401) {
    if (refreshed) {
      await removeCachedToken(token);
      throw uploadFailure("Google sign-in expired. Retry the upload.", "auth");
    }
    const fresh = await refreshGoogleAccessToken(token);
    if (!fresh) throw uploadFailure("Google sign-in expired. Retry the upload.", "auth");
    return driveRequest(url, fresh, options, true);
  }
  if (response.status === 404 && init.method === "PUT") {
    throw uploadFailure("The upload session expired.", "session");
  }
  if (response.status === 308 || response.status === 200 || response.status === 201) return response;
  if (response.ok) return response;
  throw await uploadStatusError(response);
}

async function uploadStatusError(response) {
  const body = await readUploadJson(response);
  const message =
    (body.error && body.error.message) ||
    body.error_description ||
    "Could not upload the recording.";
  if (response.status === 401) return uploadFailure(message, "auth");
  if (response.status === 404) return uploadFailure(message, "session");
  if (response.status === 403) return uploadFailure(message, "permanent");
  if (response.status === 408 || response.status === 429 || response.status >= 500) {
    return uploadFailure(message, "retry");
  }
  return uploadFailure(message, "retry");
}

async function readUploadJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
