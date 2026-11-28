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
    transcript: row.transcript == null ? null : String(row.transcript),
    assemblyaiId: row.assemblyai_id || null,
    segments: Array.isArray(row.segments) ? row.segments : [],
    error: row.error || null,
    docId: row.doc_id || null,
    notifiedAt: row.notified_at || null,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
  };
}

function publicJob(job) {
  if (!job) return null;
  const visible = {
    recordingId: job.recordingId,
    status: job.status,
    driveFileId: job.driveFileId,
  };
  if (job.docId) visible.docId = job.docId;
  if (job.status === "failed" && job.error) visible.error = job.error;
  return visible;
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
  await getPool().query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS transcript text`);
  await getPool().query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS assemblyai_id text`);
  await getPool().query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS segments jsonb NOT NULL DEFAULT '[]'`);
  await getPool().query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS error text`);
  await getPool().query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS doc_id text`);
  await getPool().query(`ALTER TABLE jobs ADD COLUMN IF NOT EXISTS notified_at timestamptz`);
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
     WHERE status IN ('queued_transcription', 'transcribing', 'transcribed', 'creating_doc', 'notifying')
       AND updated_at < now() - ($1 * interval '1 second')`,
    [seconds]
  );
  return result.rows.map((row) => row.recording_id);
}

async function claimForTranscription(recordingId) {
  const result = await getPool().query(
    `UPDATE jobs
     SET status = 'transcribing', updated_at = now()
     WHERE recording_id = $1 AND status = 'queued_transcription'
     RETURNING *`,
    [recordingId]
  );
  return mapJob(result.rows[0]);
}

async function saveAssemblyAiId(recordingId, assemblyaiId) {
  const result = await getPool().query(
    `UPDATE jobs
     SET assemblyai_id = $2, updated_at = now()
     WHERE recording_id = $1 AND assemblyai_id IS NULL AND status = 'transcribing'
     RETURNING *`,
    [recordingId, assemblyaiId]
  );
  return mapJob(result.rows[0]);
}

async function saveSegments(recordingId, segments) {
  const result = await getPool().query(
    `UPDATE jobs
     SET segments = $2::jsonb, updated_at = now()
     WHERE recording_id = $1 AND status = 'transcribing'
     RETURNING *`,
    [recordingId, JSON.stringify(segments)]
  );
  return mapJob(result.rows[0]);
}

async function saveTranscript(recordingId, transcript) {
  const result = await getPool().query(
    `UPDATE jobs
     SET transcript = $2, status = 'transcribed', error = NULL, updated_at = now()
     WHERE recording_id = $1 AND status = 'transcribing'
     RETURNING *`,
    [recordingId, transcript]
  );
  return mapJob(result.rows[0]);
}

async function markTranscriptionFailed(recordingId, message) {
  const result = await getPool().query(
    `UPDATE jobs
     SET status = 'failed', error = $2, updated_at = now()
     WHERE recording_id = $1 AND status IN ('queued_transcription', 'transcribing')
     RETURNING *`,
    [recordingId, message]
  );
  return mapJob(result.rows[0]);
}

async function claimForDocument(recordingId, reopenFailed) {
  const result = await getPool().query(
    `UPDATE jobs
     SET status = 'creating_doc', updated_at = now()
     WHERE recording_id = $1 AND transcript IS NOT NULL AND (
       status = 'transcribed'
       OR ($2::boolean AND status = 'failed' AND error ILIKE '%Google Doc%')
     )
     RETURNING *`,
    [recordingId, Boolean(reopenFailed)]
  );
  return mapJob(result.rows[0]);
}

async function saveDocId(recordingId, docId) {
  const result = await getPool().query(
    `UPDATE jobs
     SET doc_id = $2, updated_at = now()
     WHERE recording_id = $1 AND doc_id IS NULL AND status = 'creating_doc'
     RETURNING *`,
    [recordingId, docId]
  );
  return mapJob(result.rows[0]);
}

async function markDocumentReady(recordingId) {
  const result = await getPool().query(
    `UPDATE jobs
     SET status = 'notifying', error = NULL, updated_at = now()
     WHERE recording_id = $1 AND status = 'creating_doc' AND doc_id IS NOT NULL
     RETURNING *`,
    [recordingId]
  );
  return mapJob(result.rows[0]);
}

async function markDocumentFailed(recordingId, message) {
  const result = await getPool().query(
    `UPDATE jobs
     SET status = 'failed', error = $2, updated_at = now()
     WHERE recording_id = $1 AND status IN ('transcribed', 'creating_doc')
     RETURNING *`,
    [recordingId, message]
  );
  return mapJob(result.rows[0]);
}

async function saveNotifiedAt(recordingId) {
  const result = await getPool().query(
    `UPDATE jobs
     SET notified_at = now(), updated_at = now()
     WHERE recording_id = $1 AND status = 'notifying' AND notified_at IS NULL AND doc_id IS NOT NULL
     RETURNING *`,
    [recordingId]
  );
  return mapJob(result.rows[0]);
}

async function markEmailSent(recordingId) {
  const result = await getPool().query(
    `UPDATE jobs
     SET status = 'completed', error = NULL, updated_at = now()
     WHERE recording_id = $1 AND status = 'notifying' AND notified_at IS NOT NULL
     RETURNING *`,
    [recordingId]
  );
  return mapJob(result.rows[0]);
}

async function markEmailFailed(recordingId, message) {
  const result = await getPool().query(
    `UPDATE jobs
     SET status = 'failed', error = $2, updated_at = now()
     WHERE recording_id = $1 AND status = 'notifying'
     RETURNING *`,
    [recordingId, message]
  );
  return mapJob(result.rows[0]);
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
  claimForTranscription,
  saveAssemblyAiId,
  saveSegments,
  saveTranscript,
  markTranscriptionFailed,
  claimForDocument,
  saveDocId,
  markDocumentReady,
  markDocumentFailed,
  saveNotifiedAt,
  markEmailSent,
  markEmailFailed,
  completeQueuedJob,
};
