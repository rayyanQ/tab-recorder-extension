const { GoogleAuth } = require("google-auth-library");
const jobs = require("./jobs");
const { serviceAccountReady } = require("./drive-media");

const DOCS_API = "https://docs.googleapis.com/v1/documents";
const DRIVE_API = "https://www.googleapis.com/drive/v3/files/";

function apiNotEnabled(message) {
  return /has not been used|it is disabled|accessNotConfigured|SERVICE_DISABLED/i.test(message || "");
}

function noStorageQuota(message) {
  return /do not have storage quota|storageQuotaExceeded/i.test(message || "");
}

function docError(message, options) {
  const error = new Error(message);
  error.permanent = Boolean(options && options.permanent);
  error.retryable = !error.permanent;
  return error;
}

function documentTitle(job) {
  const name = String((job && job.filename) || "Recording").replace(/\.webm$/i, "");
  return name || "Recording";
}

function recordingTime(job) {
  const match = String((job && job.filename) || "").match(
    /tab-recording-(\d{4})(\d{2})(\d{2})-(\d{2})(\d{2})(\d{2})/i
  );
  if (match) return match[1] + "-" + match[2] + "-" + match[3] + " " + match[4] + ":" + match[5] + ":" + match[6];
  const created = job && job.createdAt ? new Date(job.createdAt) : null;
  if (created && !Number.isNaN(created.getTime())) return created.toISOString();
  return "";
}

function driveFileUrl(fileId) {
  return "https://drive.google.com/file/d/" + encodeURIComponent(fileId || "") + "/view";
}

function documentUrl(docId) {
  return "https://docs.google.com/document/d/" + encodeURIComponent(docId || "") + "/edit";
}

function documentBody(job) {
  const lines = [];
  const time = recordingTime(job);
  if (time) lines.push("Recorded: " + time);
  lines.push("Drive file: " + driveFileUrl(job && job.driveFileId));
  lines.push("");
  lines.push((job && job.transcript) || "");
  return lines.join("\n");
}

function documentStep(job, userOwned) {
  if (!job || job.transcript == null) return "skip";
  if (job.status === "completed" || job.status === "notifying") return "skip";
  if (job.status === "failed") {
    if (userOwned && /Google Doc/.test(job.error || "")) return job.docId ? "finish" : "create";
    return "skip";
  }
  if (job.status !== "transcribed" && job.status !== "creating_doc") return "skip";
  if (job.docId) return "finish";
  return "create";
}

function documentText(doc) {
  const content = (doc && doc.body && doc.body.content) || [];
  let text = "";
  for (const block of content) {
    const elements = block.paragraph && block.paragraph.elements;
    if (!elements) continue;
    for (const element of elements) {
      if (element.textRun && element.textRun.content) text += element.textRun.content;
    }
  }
  return text;
}

function documentIsEmpty(doc) {
  return documentText(doc).trim() === "";
}

function alreadyShared(permissions, email) {
  const target = String(email || "").toLowerCase();
  if (!target) return false;
  return (permissions || []).some((permission) => String(permission.emailAddress || "").toLowerCase() === target);
}

let docsAuth;

function docsClient() {
  if (!docsAuth) {
    docsAuth = new GoogleAuth({
      keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS,
      scopes: ["https://www.googleapis.com/auth/documents", "https://www.googleapis.com/auth/drive"],
    });
  }
  return docsAuth;
}

async function docsToken() {
  const client = await docsClient().getClient();
  const access = await client.getAccessToken();
  if (!access || !access.token) throw docError("The service account key is not available to the worker.");
  return access.token;
}

async function googleJson(url, token, options) {
  const response = await fetch(url, {
    method: (options && options.method) || "GET",
    headers: {
      Authorization: "Bearer " + token,
      "Content-Type": "application/json",
    },
    body: options && options.body ? JSON.stringify(options.body) : undefined,
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = (body.error && body.error.message) || "Google did not accept the document.";
    const permanent =
      (response.status === 401 || response.status === 403 || response.status === 404) &&
      !apiNotEnabled(message) &&
      !noStorageQuota(message);
    throw docError(message, { permanent });
  }
  return body;
}

async function tokenEmail(accessToken) {
  const response = await fetch("https://www.googleapis.com/oauth2/v3/userinfo", {
    headers: { Authorization: "Bearer " + accessToken },
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok || !body.email) {
    const error = docError("Google did not accept that sign-in.", { permanent: true });
    error.status = 401;
    throw error;
  }
  return body.email;
}

async function createOwnedDoc(title, text, accessToken) {
  const boundary = "tabrecorder" + Date.now();
  const payload = [
    "--" + boundary,
    "Content-Type: application/json; charset=UTF-8",
    "",
    JSON.stringify({ name: title, mimeType: "application/vnd.google-apps.document" }),
    "--" + boundary,
    "Content-Type: text/plain; charset=UTF-8",
    "",
    text,
    "--" + boundary + "--",
    "",
  ].join("\r\n");
  const response = await fetch("https://www.googleapis.com/upload/drive/v3/files?uploadType=multipart", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + accessToken,
      "Content-Type": "multipart/related; boundary=" + boundary,
    },
    body: payload,
  });
  const created = await response.json().catch(() => ({}));
  if (!response.ok || !created.id) {
    const message = (created.error && created.error.message) || "Google did not create the document.";
    const error = docError(message, { permanent: response.status === 401 || response.status === 403 });
    error.status = response.status || 502;
    throw error;
  }
  return created.id;
}

async function createEmptyDoc(title, token) {
  const created = await googleJson("https://www.googleapis.com/drive/v3/files", token, {
    method: "POST",
    body: { name: title, mimeType: "application/vnd.google-apps.document" },
  });
  if (!created.id) throw docError("Google did not create the document.");
  return created.id;
}

async function writeBodyIfEmpty(docId, text, token) {
  const current = await googleJson(DOCS_API + "/" + encodeURIComponent(docId), token);
  if (!documentIsEmpty(current)) return;
  await googleJson(DOCS_API + "/" + encodeURIComponent(docId) + ":batchUpdate", token, {
    method: "POST",
    body: { requests: [{ insertText: { location: { index: 1 }, text } }] },
  });
}

async function shareIfNeeded(docId, email, token) {
  const listed = await googleJson(
    DRIVE_API + encodeURIComponent(docId) + "/permissions?fields=permissions(emailAddress,role)",
    token
  );
  if (alreadyShared(listed.permissions, email)) return;
  await googleJson(DRIVE_API + encodeURIComponent(docId) + "/permissions?sendNotificationEmail=false", token, {
    method: "POST",
    body: { role: "reader", type: "user", emailAddress: email },
  });
}

async function rememberDocId(recordingId, createdId) {
  const saved = await jobs.saveDocId(recordingId, createdId);
  if (saved && saved.docId) return saved.docId;
  const current = await jobs.findByRecordingId(recordingId);
  return (current && current.docId) || createdId;
}

async function createDocument(recordingId, accessToken) {
  let job = await jobs.findByRecordingId(recordingId);
  const userOwned = Boolean(accessToken);
  const step = documentStep(job, userOwned);
  if (step === "skip" || !job) return;
  if (!job.email) {
    await jobs.markDocumentFailed(recordingId, "Could not create the Google Doc. The job has no email address.");
    return;
  }
  if (userOwned) {
    const email = await tokenEmail(accessToken);
    if (email.toLowerCase() !== String(job.email).toLowerCase()) {
      const error = docError("That Google account does not match this recording.", { permanent: true });
      error.status = 403;
      throw error;
    }
  } else if (!serviceAccountReady()) {
    throw docError("The service account key is not available to the worker.");
  }
  if (job.status === "transcribed" || (userOwned && job.status === "failed")) {
    job = await jobs.claimForDocument(recordingId, userOwned);
    if (!job) return;
  }
  if (job.status !== "creating_doc") return;
  try {
    if (userOwned) {
      if (!job.docId) {
        const createdId = await createOwnedDoc(documentTitle(job), documentBody(job), accessToken);
        await rememberDocId(recordingId, createdId);
      }
      await jobs.markDocumentReady(recordingId);
      return;
    }
    const token = await docsToken();
    let docId = job.docId;
    if (!docId) {
      const createdId = await createEmptyDoc(documentTitle(job), token);
      docId = await rememberDocId(recordingId, createdId);
    }
    await writeBodyIfEmpty(docId, documentBody(job), token);
    await shareIfNeeded(docId, job.email, token);
    await jobs.markDocumentReady(recordingId);
  } catch (error) {
    if (noStorageQuota(error && error.message)) return;
    if (error && error.permanent) {
      const message = error.message || "Could not create the Google Doc.";
      await jobs.markDocumentFailed(
        recordingId,
        message.indexOf("Google Doc") === 0 ? message : "Could not create the Google Doc. " + message
      );
      return;
    }
    throw error;
  }
}

module.exports = {
  documentTitle,
  recordingTime,
  driveFileUrl,
  documentUrl,
  documentBody,
  documentStep,
  documentIsEmpty,
  alreadyShared,
  apiNotEnabled,
  noStorageQuota,
  createDocument,
};
