const fs = require("fs");
const https = require("https");

const API_HOST = "api.assemblyai.com";

function assemblyError(message, options) {
  const error = new Error(message);
  error.permanent = Boolean(options && options.permanent);
  error.tooLarge = Boolean(options && options.tooLarge);
  error.retryable = !error.permanent;
  return error;
}

function isTooLarge(message, status) {
  if (status === 413) return true;
  return /too large|too big|exceeds|maximum file|file size|duration limit|max duration/i.test(message || "");
}

function requestJson(method, requestPath, body) {
  return new Promise((resolve, reject) => {
    const payload = body ? Buffer.from(JSON.stringify(body)) : null;
    const req = https.request(
      {
        hostname: API_HOST,
        path: requestPath,
        method,
        headers: {
          authorization: process.env.ASSEMBLYAI_API_KEY || "",
          ...(payload
            ? { "content-type": "application/json", "content-length": payload.length }
            : {}),
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed = {};
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = {};
          }
          resolve({ status: res.statusCode, body: parsed, raw });
        });
      }
    );
    req.on("error", reject);
    if (payload) req.end(payload);
    else req.end();
  });
}

function uploadAudio(filePath) {
  const size = fs.statSync(filePath).size;
  return new Promise((resolve, reject) => {
    const req = https.request(
      {
        hostname: API_HOST,
        path: "/v2/upload",
        method: "POST",
        headers: {
          authorization: process.env.ASSEMBLYAI_API_KEY || "",
          "content-type": "application/octet-stream",
          "content-length": size,
        },
      },
      (res) => {
        const chunks = [];
        res.on("data", (chunk) => chunks.push(chunk));
        res.on("end", () => {
          const raw = Buffer.concat(chunks).toString("utf8");
          let parsed = {};
          try {
            parsed = raw ? JSON.parse(raw) : {};
          } catch {
            parsed = {};
          }
          if (res.statusCode === 413 || isTooLarge(parsed.error || raw, res.statusCode)) {
            reject(assemblyError(parsed.error || "AssemblyAI rejected the audio as too large.", { tooLarge: true }));
            return;
          }
          if (res.statusCode === 401 || res.statusCode === 403) {
            reject(assemblyError("AssemblyAI rejected the API key.", { permanent: true }));
            return;
          }
          if (res.statusCode < 200 || res.statusCode >= 300 || !parsed.upload_url) {
            const retryable = res.statusCode >= 500 || res.statusCode === 429;
            reject(
              assemblyError(parsed.error || "AssemblyAI did not accept the audio.", { permanent: !retryable })
            );
            return;
          }
          resolve(parsed.upload_url);
        });
      }
    );
    req.on("error", reject);
    const stream = fs.createReadStream(filePath);
    stream.on("error", reject);
    stream.pipe(req);
  });
}

async function createTranscript(uploadUrl) {
  const response = await requestJson("POST", "/v2/transcript", { audio_url: uploadUrl });
  const message = (response.body && response.body.error) || "";
  if (isTooLarge(message, response.status)) {
    throw assemblyError(message || "AssemblyAI rejected the audio as too large.", { tooLarge: true });
  }
  if (response.status === 401 || response.status === 403) {
    throw assemblyError("AssemblyAI rejected the API key.", { permanent: true });
  }
  if (response.status < 200 || response.status >= 300 || !response.body.id) {
    const retryable = response.status >= 500 || response.status === 429;
    throw assemblyError(message || "AssemblyAI did not start the transcript.", { permanent: !retryable });
  }
  return response.body.id;
}

async function readTranscript(transcriptId) {
  const response = await requestJson("GET", "/v2/transcript/" + encodeURIComponent(transcriptId));
  if (response.status === 401 || response.status === 403) {
    throw assemblyError("AssemblyAI rejected the API key.", { permanent: true });
  }
  if (response.status < 200 || response.status >= 300) {
    const retryable = response.status >= 500 || response.status === 429;
    throw assemblyError("AssemblyAI did not return the transcript.", { permanent: !retryable });
  }
  return response.body;
}

async function paragraphText(transcriptId, fallback) {
  const response = await requestJson("GET", "/v2/transcript/" + encodeURIComponent(transcriptId) + "/paragraphs");
  const paragraphs = response.body && response.body.paragraphs;
  if (response.status >= 200 && response.status < 300 && Array.isArray(paragraphs)) {
    const text = paragraphs
      .map((paragraph) => (paragraph.text || "").trim())
      .filter(Boolean)
      .join("\n\n");
    if (text) return text;
  }
  return (fallback || "").trim();
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

async function waitForParagraphs(transcriptId) {
  for (;;) {
    const body = await readTranscript(transcriptId);
    if (body.status === "completed") return paragraphText(transcriptId, body.text);
    if (body.status === "error") {
      const message = body.error || "AssemblyAI could not transcribe the recording.";
      throw assemblyError(message, { permanent: !isTooLarge(message), tooLarge: isTooLarge(message) });
    }
    await delay(3000);
  }
}

module.exports = {
  assemblyError,
  isTooLarge,
  uploadAudio,
  createTranscript,
  readTranscript,
  paragraphText,
  waitForParagraphs,
};
