const { emailStep, emailSubject, emailText } = require("./mail");
const { publicJob } = require("./jobs");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const job = {
  recordingId: "rec-1",
  filename: "tab-recording-20261128-143015.webm",
  driveFileId: "drive-file",
  docId: "doc-1",
  email: "person@example.com",
  status: "notifying",
  notifiedAt: null,
  transcript: "private paragraph",
  createdAt: "2026-11-28T09:00:00.000Z",
};

assert(emailSubject(job) === "tab-recording-20261128-143015", "the subject is the recording name");
const text = emailText(job);
assert(text.indexOf("Recorded: 2026-11-28 14:30:15") === 0, "the email starts with the recording time");
assert(text.indexOf("https://drive.google.com/file/d/drive-file/view") !== -1, "the email links to the Drive file");
assert(text.indexOf("https://docs.google.com/document/d/doc-1/edit") !== -1, "the email links to the document");
assert(text.indexOf("private paragraph") === -1, "the email leaves the transcript in the database");

assert(emailStep(job) === "send", "a ready document sends one email");
assert(emailStep({ ...job, notifiedAt: "2026-11-28T10:00:00.000Z" }) === "finish", "a saved send time is not sent again");
assert(emailStep({ ...job, status: "completed", notifiedAt: "2026-11-28T10:00:00.000Z" }) === "skip", "a completed row is left alone");
assert(emailStep({ ...job, status: "failed" }) === "skip", "a failed row is left alone");
assert(emailStep({ ...job, docId: null }) === "skip", "a row without a document is left alone");
assert(emailStep({ ...job, status: "transcribed" }) === "skip", "a transcript waits for its document");

const visible = publicJob({
  recordingId: "rec-1",
  status: "completed",
  driveFileId: "drive-file",
  docId: "doc-1",
  transcript: "private paragraph",
  notifiedAt: "2026-11-28T10:00:00.000Z",
});
assert(visible.docId === "doc-1" && !Object.prototype.hasOwnProperty.call(visible, "transcript"), "the job poll still omits the transcript");
assert(!Object.prototype.hasOwnProperty.call(visible, "notifiedAt"), "the job poll omits the send time");

console.log("email checks passed");
