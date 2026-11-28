const { Worker } = require("bullmq");
const { loadEnv } = require("./env");
const { waitForDatabase } = require("./db");
const { migrate, listStuckRecordingIds } = require("./jobs");
const { transcribeRecording } = require("./transcribe");
const { createDocument } = require("./google-doc");
const { sendCompletionEmail } = require("./mail");
const { QUEUE_NAME, ACTIVE_STATES, createConnection, createQueue, checkRedis, enqueueOnce } = require("./queue-client");

loadEnv();

const STUCK_AFTER_MS = 2 * 60 * 1000;

async function sweepStuckJobs(queue, minAgeMs, onlyRecordingId) {
  const recordingIds = await listStuckRecordingIds(minAgeMs);
  let requeued = 0;
  for (const recordingId of recordingIds) {
    if (onlyRecordingId && recordingId !== onlyRecordingId) continue;
    const existing = await queue.getJob(recordingId);
    if (existing) {
      const state = await existing.getState();
      if (ACTIVE_STATES.has(state)) continue;
      await existing.remove();
    }
    const added = await enqueueOnce(queue, recordingId);
    if (added) requeued += 1;
  }
  return requeued;
}

async function start() {
  await waitForDatabase();
  await migrate();
  const connection = createConnection();
  await checkRedis(connection);
  const queue = createQueue(connection.duplicate());
  const worker = new Worker(
    QUEUE_NAME,
    async (job) => {
      await transcribeRecording(job.data.recordingId);
      await createDocument(job.data.recordingId);
      await sendCompletionEmail(job.data.recordingId);
    },
    { connection, concurrency: 1 }
  );
  worker.on("failed", (job, error) => {
    console.error(job && job.id, error && error.message ? error.message : "The job failed.");
  });
  const sweep = () => {
    sweepStuckJobs(queue, STUCK_AFTER_MS).catch((error) => {
      console.error(error);
    });
  };
  sweep();
  const timer = setInterval(sweep, 60 * 1000);
  const stop = async () => {
    clearInterval(timer);
    await worker.close();
    await queue.close();
    connection.disconnect();
  };
  process.on("SIGTERM", () => {
    stop().finally(() => process.exit(0));
  });
  console.log("Worker listening");
}

if (require.main === module) {
  start().catch((error) => {
    console.error(error);
    process.exit(1);
  });
}

module.exports = { sweepStuckJobs, STUCK_AFTER_MS };
