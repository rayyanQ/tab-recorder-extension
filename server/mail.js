const jobs = require("./jobs");
const { documentTitle, recordingTime, driveFileUrl, documentUrl } = require("./google-doc");

function mailError(message, options) {
  const error = new Error(message);
  error.permanent = Boolean(options && options.permanent);
  error.retryable = !error.permanent;
  return error;
}

function emailStep(job) {
  if (!job || !job.docId) return "skip";
  if (job.status === "completed" || job.status === "failed") return "skip";
  if (job.status !== "notifying") return "skip";
  if (job.notifiedAt) return "finish";
  return "send";
}

function emailSubject(job) {
  return documentTitle(job);
}

function emailText(job) {
  const lines = [];
  const time = recordingTime(job);
  if (time) lines.push("Recorded: " + time);
  lines.push("Drive file: " + driveFileUrl(job && job.driveFileId));
  lines.push("Document: " + documentUrl(job && job.docId));
  return lines.join("\n");
}

function mailConfigured() {
  return Boolean(process.env.RESEND_API_KEY && process.env.RESEND_FROM);
}

async function deliverEmail(job) {
  const response = await fetch("https://api.resend.com/emails", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + process.env.RESEND_API_KEY,
      "Content-Type": "application/json",
      "Idempotency-Key": job.recordingId,
    },
    body: JSON.stringify({
      from: process.env.RESEND_FROM,
      to: [job.email],
      subject: emailSubject(job),
      text: emailText(job),
    }),
  });
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const message = body.message || "Resend did not accept the email.";
    const permanent = response.status === 400 || response.status === 422;
    throw mailError(message, { permanent });
  }
  return body.id || "";
}

async function sendCompletionEmail(recordingId) {
  const job = await jobs.findByRecordingId(recordingId);
  const step = emailStep(job);
  if (step === "skip" || !job) return;
  if (step === "finish") {
    await jobs.markEmailSent(recordingId);
    return;
  }
  if (!job.email) {
    await jobs.markEmailFailed(recordingId, "Could not send the email. The job has no email address.");
    return;
  }
  if (!mailConfigured()) {
    throw mailError("The email service is not configured.");
  }
  try {
    await deliverEmail(job);
    const saved = await jobs.saveNotifiedAt(recordingId);
    const current = saved || (await jobs.findByRecordingId(recordingId));
    if (current && current.notifiedAt) await jobs.markEmailSent(recordingId);
  } catch (error) {
    if (error && error.permanent) {
      const message = error.message || "Could not send the email.";
      await jobs.markEmailFailed(
        recordingId,
        message.indexOf("Could not send the email") === 0 ? message : "Could not send the email. " + message
      );
      return;
    }
    throw error;
  }
}

module.exports = {
  emailStep,
  emailSubject,
  emailText,
  mailConfigured,
  sendCompletionEmail,
};
