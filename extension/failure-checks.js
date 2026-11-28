const fs = require("fs");
const path = require("path");
const vm = require("vm");

const root = __dirname;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function request(result) {
  const req = { result: null, onsuccess: null, onerror: null };
  setTimeout(() => {
    req.result = result;
    if (req.onsuccess) req.onsuccess();
  }, 0);
  return req;
}

function createDb() {
  const jobs = new Map();
  const recordings = new Map();
  return {
    jobs,
    recordings,
    transaction(name) {
      const map = name === "jobs" ? jobs : recordings;
      const store = {
        put(value) {
          map.set(value.id, { ...value });
        },
        get(id) {
          return request(map.get(id) || null);
        },
        getAll() {
          return request([...map.values()]);
        },
        index() {
          return {
            get(recordingId) {
              return request([...map.values()].find((job) => job.recordingId === recordingId) || null);
            },
          };
        },
      };
      const tx = { oncomplete: null, onerror: null, objectStore: () => store };
      setTimeout(() => {
        if (tx.oncomplete) tx.oncomplete();
      }, 0);
      return tx;
    },
  };
}

const db = createDb();
let jobCount = 0;
const context = {
  console,
  URL,
  URLSearchParams,
  Headers,
  fetch: async () => {
    throw new Error("network");
  },
  crypto: {
    randomUUID: () => {
      jobCount += 1;
      return "job-" + jobCount;
    },
  },
  openDb: async () => db,
  getRecording: async (id) => db.recordings.get(id) || null,
  openRecordingFile: async () => ({ size: 0 }),
  setTimeout,
  clearTimeout,
};
vm.createContext(context);
const scripts = path.join(root, "scripts");
vm.runInContext(fs.readFileSync(path.join(scripts, "drive-upload.js"), "utf8"), context);
vm.runInContext(fs.readFileSync(path.join(scripts, "upload-queue.js"), "utf8"), context);

(async () => {
  assert(context.offsetFromRange("bytes=0-1048575", 0) === 1048576, "range offset");
  assert(context.offsetFromRange("", 12) === 12, "missing range keeps the previous offset");
  assert(context.offsetFromRange("bytes=0-0", 5) === 1, "zero range");
  assert(context.UPLOAD_CHUNK_BYTES % (256 * 1024) === 0, "chunk multiple of 256 KiB");

  db.recordings.set("rec-1", {
    id: "rec-1",
    filename: "tab-recording.webm",
    mimeType: "video/webm",
    bytesWritten: 300,
    status: "ready",
  });
  const first = await context.ensureUploadJob("rec-1");
  const second = await context.ensureUploadJob("rec-1");
  assert(first && first.id === second.id, "one job per recording");
  assert(first.status === "pending_upload", "job starts pending");
  assert(db.jobs.size === 1, "a second ensure does not insert another job");

  await context.updateJob(first.id, { status: "uploaded", driveFileId: "drive-1" });
  const kept = await context.retryUploadJob(first.id);
  assert(kept.status === "uploaded", "uploaded job is not reopened");
  assert(kept.driveFileId === "drive-1", "retry keeps the Drive file id");

  db.recordings.set("rec-2", {
    id: "rec-2",
    filename: "partial.webm",
    mimeType: "video/webm",
    bytesWritten: 128,
    status: "interrupted",
  });
  const dismissed = await context.ensureUploadJob("rec-2");
  await context.dismissUploadJob(dismissed.id);
  const again = await context.ensureUploadJob("rec-2");
  assert(again.id === dismissed.id && again.status === "dismissed", "dismissed job is not queued again");
  assert((await context.hasUploadWork()) === false, "a dismissed job is not upload work");

  console.log("failure checks passed");
})().catch((error) => {
  console.error(error);
  process.exit(1);
});
