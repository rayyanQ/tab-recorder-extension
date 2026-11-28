const { spawn } = require("child_process");
const fs = require("fs");
const os = require("os");
const path = require("path");
const { Readable } = require("stream");
const { GoogleAuth } = require("google-auth-library");

const SEGMENT_SECONDS = "600";

function ffmpegExtractArgs(destination) {
  return ["-hide_banner", "-loglevel", "error", "-i", "pipe:0", "-vn", "-ac", "1", "-ar", "16000", "-f", "wav", "-y", destination];
}

function ffmpegSplitArgs(source, directory) {
  return [
    "-hide_banner",
    "-loglevel",
    "error",
    "-i",
    source,
    "-f",
    "segment",
    "-segment_time",
    SEGMENT_SECONDS,
    "-c",
    "copy",
    "-y",
    path.join(directory, "part-%03d.wav"),
  ];
}

function mediaError(message, options) {
  const error = new Error(message);
  error.permanent = Boolean(options && options.permanent);
  error.tooLarge = Boolean(options && options.tooLarge);
  error.retryable = !error.permanent;
  return error;
}

function serviceAccountReady() {
  const keyFile = process.env.GOOGLE_APPLICATION_CREDENTIALS;
  if (!keyFile || !fs.existsSync(keyFile)) return false;
  try {
    const parsed = JSON.parse(fs.readFileSync(keyFile, "utf8"));
    return Boolean(parsed.client_email && parsed.private_key);
  } catch {
    return false;
  }
}

let driveAuth;

function driveClient() {
  if (!driveAuth) {
    driveAuth = new GoogleAuth({
      keyFile: process.env.GOOGLE_APPLICATION_CREDENTIALS,
      scopes: ["https://www.googleapis.com/auth/drive.readonly"],
    });
  }
  return driveAuth;
}

async function openDriveStream(fileId) {
  if (!serviceAccountReady()) {
    throw mediaError("The service account key is not available to the worker.");
  }
  const client = await driveClient().getClient();
  const access = await client.getAccessToken();
  const token = access && access.token;
  if (!token) throw mediaError("The service account key is not available to the worker.");
  const response = await fetch(
    "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(fileId) + "?alt=media",
    { headers: { Authorization: "Bearer " + token } }
  );
  if (response.status === 404 || response.status === 403) {
    throw mediaError("The Drive file is not shared with the service account.", { permanent: true });
  }
  if (!response.ok || !response.body) {
    throw mediaError("Could not read the Drive file.");
  }
  return Readable.fromWeb(response.body);
}

function runFfmpeg(args, input) {
  return new Promise((resolve, reject) => {
    const ffmpeg = spawn("ffmpeg", args, { stdio: [input ? "pipe" : "ignore", "ignore", "pipe"] });
    let settled = false;
    let stderr = "";
    const finish = (error) => {
      if (settled) return;
      settled = true;
      reject(error);
    };
    ffmpeg.on("error", (error) => {
      if (error.code === "ENOENT") finish(mediaError("ffmpeg is not installed."));
      else finish(error);
    });
    ffmpeg.stderr.on("data", (chunk) => {
      stderr += chunk.toString();
    });
    ffmpeg.on("close", (code) => {
      if (settled) return;
      settled = true;
      if (code === 0) resolve();
      else reject(mediaError(stderr.trim() || "ffmpeg could not read the recording.", { permanent: true }));
    });
    if (input) {
      input.on("error", (error) => {
        if (error.code !== "EPIPE") finish(error);
      });
      ffmpeg.stdin.on("error", (error) => {
        if (error.code !== "EPIPE") finish(error);
      });
      input.pipe(ffmpeg.stdin);
    }
  });
}

async function extractWav(fileId, destination) {
  const source = await openDriveStream(fileId);
  await runFfmpeg(ffmpegExtractArgs(destination), source);
}

async function splitWav(source, directory) {
  await runFfmpeg(ffmpegSplitArgs(source, directory));
  const names = (await fs.promises.readdir(directory))
    .filter((name) => /^part-\d+\.wav$/i.test(name))
    .sort();
  if (!names.length) throw mediaError("ffmpeg did not split the recording.", { permanent: true });
  return names;
}

async function temporaryDirectory() {
  return fs.promises.mkdtemp(path.join(os.tmpdir(), "tab-recorder-"));
}

module.exports = {
  SEGMENT_SECONDS,
  ffmpegExtractArgs,
  ffmpegSplitArgs,
  mediaError,
  serviceAccountReady,
  extractWav,
  splitWav,
  temporaryDirectory,
};
