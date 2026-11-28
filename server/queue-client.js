const { Queue } = require("bullmq");
const IORedis = require("ioredis");

const QUEUE_NAME = "transcription";
const ACTIVE_STATES = new Set(["active", "waiting", "delayed", "prioritized", "waiting-children"]);

function createConnection() {
  if (!process.env.REDIS_URL) throw new Error("REDIS_URL is not set.");
  return new IORedis(process.env.REDIS_URL, { maxRetriesPerRequest: null });
}

function createQueue(connection, name) {
  return new Queue(name || QUEUE_NAME, { connection });
}

async function checkRedis(connection) {
  const pong = await connection.ping();
  if (pong !== "PONG") throw new Error("Redis did not respond.");
}

async function enqueueOnce(queue, recordingId) {
  const existing = await queue.getJob(recordingId);
  if (existing) {
    const state = await existing.getState();
    if (ACTIVE_STATES.has(state)) return false;
    await existing.remove();
  }
  try {
    await queue.add("complete", { recordingId }, { jobId: recordingId, removeOnComplete: 100, removeOnFail: 100 });
  } catch (error) {
    if (error && /already exists|JobId/i.test(String(error.message || ""))) return false;
    throw error;
  }
  return true;
}

module.exports = {
  QUEUE_NAME,
  ACTIVE_STATES,
  createConnection,
  createQueue,
  checkRedis,
  enqueueOnce,
};
