const { Worker } = require("bullmq");
const { loadEnv } = require("./env");
const { getPool, waitForDatabase } = require("./db");
const { AccountConflict, migrate, findByRecordingId, insertOrReturn, completeQueuedJob } = require("./jobs");
const { createConnection, createQueue, enqueueOnce } = require("./queue-client");
const { sweepStuckJobs } = require("./worker");

loadEnv();

const CHECK_QUEUE = "transcription-check";

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

async function assertTokenRejected() {
  const { app } = require("./api");
  await new Promise((resolve, reject) => {
    const server = app.listen(0, async () => {
      try {
        const port = server.address().port;
        const tokenResponse = await fetch("http://127.0.0.1:" + port + "/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ accessToken: "ya29.token", refreshToken: "refresh" }),
        });
        assert(tokenResponse.status === 400, "an access token must be rejected");
        const emptyResponse = await fetch("http://127.0.0.1:" + port + "/jobs", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ code: "" }),
        });
        assert(emptyResponse.status === 400, "an empty job must be rejected");
        server.close(resolve);
      } catch (error) {
        server.close(() => reject(error));
      }
    });
  });
}

async function main() {
  await assertTokenRejected();
  await waitForDatabase();
  await migrate();
  const pool = getPool();
  await pool.query("DELETE FROM jobs WHERE recording_id LIKE 'check-%'");

  const recordingId = "check-" + Date.now();
  const input = {
    recordingId,
    accountSub: "sub-a",
    email: "a@example.com",
    driveFileId: "drive-file",
    filename: "recording.webm",
    mimeType: "video/webm",
    bytes: 12,
  };
  const first = await insertOrReturn(input);
  assert(first.created, "the first post should insert a row");
  assert(first.job.status === "queued_transcription", "a new row starts queued");
  const second = await insertOrReturn(input);
  assert(!second.created, "a repeat from the same account should not insert");
  assert(second.job.id === first.job.id, "a repeat should return the same row");
  let rejected = false;
  try {
    await insertOrReturn({ ...input, accountSub: "sub-b", email: "b@example.com" });
  } catch (error) {
    rejected = error instanceof AccountConflict;
  }
  assert(rejected, "another account should be rejected");
  const count = await pool.query("SELECT count(*)::int AS count FROM jobs WHERE recording_id = $1", [recordingId]);
  assert(count.rows[0].count === 1, "one recording should have one row");

  const connection = createConnection();
  const workerConnection = connection.duplicate();
  const queue = createQueue(connection, CHECK_QUEUE);
  const runs = { count: 0 };
  const worker = new Worker(
    CHECK_QUEUE,
    async (job) => {
      runs.count += 1;
      await completeQueuedJob(job.data.recordingId);
    },
    { connection: workerConnection }
  );
  await worker.waitUntilReady();
  await worker.pause();

  const enqueued = await enqueueOnce(queue, recordingId);
  const again = await enqueueOnce(queue, recordingId);
  assert(enqueued, "the first worker job should be added");
  assert(!again, "a second add should not queue another run");
  await worker.resume();

  const deadline = Date.now() + 15000;
  let stored = null;
  while (Date.now() < deadline) {
    stored = await findByRecordingId(recordingId);
    if (stored && stored.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(stored && stored.status === "completed", "the worker should mark the row completed");
  assert(runs.count === 1, "the worker should run once");
  await completeQueuedJob(recordingId);
  assert(runs.count === 1, "completing again should not run the worker");

  const stuckId = recordingId + "-stuck";
  const stuck = await insertOrReturn({ ...input, recordingId: stuckId, driveFileId: "stuck-file" });
  assert(stuck.created, "the stuck row should insert");
  await worker.pause();
  const requeued = await sweepStuckJobs(queue, 0, stuckId);
  const requeuedAgain = await sweepStuckJobs(queue, 0, stuckId);
  await worker.resume();
  assert(requeued === 1, "a stuck row should be requeued");
  assert(requeuedAgain === 0, "a waiting row should not be requeued twice");
  const stuckDeadline = Date.now() + 15000;
  let stuckRow = null;
  while (Date.now() < stuckDeadline) {
    stuckRow = await findByRecordingId(stuckId);
    if (stuckRow && stuckRow.status === "completed") break;
    await new Promise((resolve) => setTimeout(resolve, 100));
  }
  assert(stuckRow && stuckRow.status === "completed", "the sweeper should lead to completion");
  assert(runs.count === 2, "the stuck row should be processed once");

  await worker.close();
  await queue.obliterate({ force: true });
  await queue.close();
  workerConnection.disconnect();
  connection.disconnect();
  await pool.query("DELETE FROM jobs WHERE recording_id LIKE 'check-%'");
  await pool.end();
  console.log("server checks passed");
  process.exit(0);
}

main().catch((error) => {
  console.error(error);
  process.exit(1);
});
