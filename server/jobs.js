const { getPool } = require("./db");

class AccountConflict extends Error {
  constructor() {
    super("This recording belongs to another account.");
    this.status = 403;
  }
}

function mapJob(row) {
  if (!row) return null;
  return {
    id: row.id,
    recordingId: row.recording_id,
    accountSub: row.account_sub,
    email: row.email,
    driveFileId: row.drive_file_id,
    filename: row.filename,
    mimeType: row.mime_type,
    bytes: Number(row.bytes),
    status: row.status,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicJob(job) {
  if (!job) return null;
  return {
    recordingId: job.recordingId,
    status: job.status,
    driveFileId: job.driveFileId,
  };
}

async function migrate() {
  await getPool().query(`
    CREATE TABLE IF NOT EXISTS jobs (
      id uuid PRIMARY KEY DEFAULT gen_random_uuid(),
      recording_id text NOT NULL UNIQUE,
      account_sub text NOT NULL,
      email text NOT NULL,
      drive_file_id text NOT NULL,
      filename text NOT NULL,
      mime_type text NOT NULL,
      bytes bigint NOT NULL,
      status text NOT NULL,
      created_at timestamptz NOT NULL DEFAULT now(),
      updated_at timestamptz NOT NULL DEFAULT now()
    )
  `);
}

async function findByRecordingId(recordingId) {
  const result = await getPool().query("SELECT * FROM jobs WHERE recording_id = $1", [recordingId]);
  return mapJob(result.rows[0]);
}

async function insertOrReturn(input) {
  const inserted = await getPool().query(
    `INSERT INTO jobs (
      recording_id, account_sub, email, drive_file_id, filename, mime_type, bytes, status
    ) VALUES ($1, $2, $3, $4, $5, $6, $7, 'queued_transcription')
    ON CONFLICT (recording_id) DO NOTHING
    RETURNING *`,
    [
      input.recordingId,
      input.accountSub,
      input.email,
      input.driveFileId,
      input.filename,
      input.mimeType,
      input.bytes,
    ]
  );
  if (inserted.rows[0]) return { created: true, job: mapJob(inserted.rows[0]) };
  const existing = await findByRecordingId(input.recordingId);
  if (!existing) throw new Error("The job row could not be read.");
  if (existing.accountSub !== input.accountSub) throw new AccountConflict();
  return { created: false, job: existing };
}

async function listStuckRecordingIds(minAgeMs) {
  const seconds = Math.max(0, Math.floor(minAgeMs / 1000));
  const result = await getPool().query(
    `SELECT recording_id FROM jobs
     WHERE status = 'queued_transcription'
       AND updated_at < now() - ($1 * interval '1 second')`,
    [seconds]
  );
  return result.rows.map((row) => row.recording_id);
}

async function completeQueuedJob(recordingId) {
  const result = await getPool().query(
    `UPDATE jobs
     SET status = 'completed', updated_at = now()
     WHERE recording_id = $1 AND status = 'queued_transcription'
     RETURNING recording_id`,
    [recordingId]
  );
  return result.rowCount > 0;
}

module.exports = {
  AccountConflict,
  publicJob,
  migrate,
  findByRecordingId,
  insertOrReturn,
  listStuckRecordingIds,
  completeQueuedJob,
};
