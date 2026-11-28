const express = require("express");
const { loadEnv } = require("./env");
const { checkDatabase, waitForDatabase } = require("./db");
const { AccountConflict, publicJob, migrate, findByRecordingId, insertOrReturn } = require("./jobs");
const { identityFromCode } = require("./google");
const { createDocument } = require("./google-doc");
const { createConnection, createQueue, checkRedis, enqueueOnce } = require("./queue-client");

loadEnv();

const app = express();
app.use((req, res, next) => {
  res.setHeader("Access-Control-Allow-Origin", "*");
  res.setHeader("Access-Control-Allow-Methods", "GET, POST, OPTIONS");
  res.setHeader("Access-Control-Allow-Headers", "Content-Type");
  if (req.method === "OPTIONS") {
    res.sendStatus(204);
    return;
  }
  next();
});
app.use(express.json({ limit: "16kb" }));

let queue;
let redis;

function text(value, max) {
  if (typeof value !== "string") return "";
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > max) return "";
  return trimmed;
}

app.get("/health", async (req, res) => {
  try {
    await checkDatabase();
    await checkRedis(redis);
    res.json({ ok: true });
  } catch {
    res.status(503).json({ ok: false });
  }
});

app.get("/jobs/:recordingId", async (req, res, next) => {
  try {
    const recordingId = text(req.params.recordingId, 200);
    if (!recordingId) {
      res.status(400).json({ error: "A recording id is required." });
      return;
    }
    const job = await findByRecordingId(recordingId);
    if (!job) {
      res.status(404).json({ error: "No job for that recording." });
      return;
    }
    res.json(publicJob(job));
  } catch (error) {
    next(error);
  }
});

app.post("/jobs/:recordingId/document", async (req, res, next) => {
  try {
    const recordingId = text(req.params.recordingId, 200);
    const accessToken = text((req.body || {}).accessToken, 4096);
    if (!recordingId || !accessToken) {
      res.status(400).json({ error: "A recording id and Google sign-in are required." });
      return;
    }
    await createDocument(recordingId, accessToken);
    const job = await findByRecordingId(recordingId);
    if (!job) {
      res.status(404).json({ error: "No job for that recording." });
      return;
    }
    if (job.status === "notifying") {
      try {
        await enqueueOnce(queue, job.recordingId);
      } catch (error) {
        console.error(error && error.message ? error.message : "The email could not be queued.");
      }
    }
    res.json(publicJob(job));
  } catch (error) {
    next(error);
  }
});

app.post("/jobs", async (req, res, next) => {
  try {
    const body = req.body || {};
    if (body.accessToken || body.refreshToken || body.access_token || body.refresh_token) {
      res.status(400).json({ error: "Send a one-time code, not a token." });
      return;
    }
    const code = text(body.code, 2048);
    const redirectUri = text(body.redirectUri, 300);
    const recordingId = text(body.recordingId, 200);
    const driveFileId = text(body.driveFileId, 200);
    const filename = text(body.filename, 300);
    const mimeType = text(body.mimeType, 200);
    const bytes = Number(body.bytes);
    if (!code || !redirectUri || !recordingId || !driveFileId || !filename || !mimeType) {
      res.status(400).json({ error: "The job is missing a required field." });
      return;
    }
    if (!Number.isSafeInteger(bytes) || bytes < 0) {
      res.status(400).json({ error: "The byte count is invalid." });
      return;
    }
    const identity = await identityFromCode(code, redirectUri);
    const result = await insertOrReturn({
      recordingId,
      accountSub: identity.sub,
      email: identity.email,
      driveFileId,
      filename,
      mimeType,
      bytes,
    });
    if (result.created) await enqueueOnce(queue, result.job.recordingId);
    res.status(result.created ? 201 : 200).json(publicJob(result.job));
  } catch (error) {
    next(error);
  }
});

app.use((error, req, res, next) => {
  const status = error instanceof AccountConflict ? 403 : error.status || 500;
  const message = status === 500 ? "The server could not accept that job." : error.message;
  if (status === 500) console.error(error && error.message ? error.message : "Job request failed.");
  res.status(status).json({ error: message });
});

async function start() {
  await waitForDatabase();
  await migrate();
  redis = createConnection();
  await checkRedis(redis);
  queue = createQueue(redis);
  const port = Number(process.env.PORT) || 3000;
  app.listen(port, () => {
    console.log("API listening on " + port);
  });
}

if (require.main === module) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { app };
