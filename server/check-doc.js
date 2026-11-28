const { documentTitle, recordingTime, driveFileUrl, documentBody, documentStep, documentIsEmpty, alreadyShared, apiNotEnabled, noStorageQuota } = require("./google-doc");
const { transcriptionStep } = require("./transcribe");
const { publicJob } = require("./jobs");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

const job = {
  filename: "tab-recording-20261128-143015.webm",
  driveFileId: "drive-file",
  transcript: "Hello there.\n\nSecond paragraph.",
  createdAt: "2026-11-28T09:00:00.000Z",
  email: "person@example.com",
  status: "transcribed",
  docId: null,
};

assert(documentTitle(job) === "tab-recording-20261128-143015", "the title is the recording name");
assert(recordingTime(job) === "2026-11-28 14:30:15", "the recording time comes from the filename");
assert(
  recordingTime({ filename: "simulation.webm", createdAt: "2026-11-28T09:00:00.000Z" }) === "2026-11-28T09:00:00.000Z",
  "a name without a timestamp uses the row time"
);
const body = documentBody(job);
assert(body.indexOf("Recorded: 2026-11-28 14:30:15") === 0, "the body starts with the recording time");
assert(body.indexOf(driveFileUrl("drive-file")) !== -1, "the body links to the Drive file");
assert(body.indexOf("Hello there.") !== -1 && body.indexOf("Second paragraph.") !== -1, "the body includes the transcript");
assert(driveFileUrl("drive-file") === "https://drive.google.com/file/d/drive-file/view", "the Drive link uses the file id");

assert(documentStep({ status: "completed", transcript: "text" }) === "skip", "a completed row is left alone");
assert(documentStep({ status: "failed", transcript: "text" }) === "skip", "a failed row is left alone");
assert(documentStep({ status: "transcribed", transcript: null }) === "skip", "a row without a transcript is left alone");
assert(documentStep(job) === "create", "a transcribed row creates one document");
assert(
  documentStep({ ...job, status: "creating_doc", docId: "doc-1" }) === "finish",
  "a saved document id is reused"
);
assert(documentStep({ ...job, status: "notifying", docId: "doc-1" }) === "skip", "a shared document is not created again");
assert(
  documentStep({ status: "failed", transcript: "text", error: "Could not create the Google Doc." }, true) === "create",
  "the signed-in user can finish a document the service account could not own"
);
assert(
  documentStep({ status: "failed", transcript: "text", error: "Could not create the Google Doc." }) === "skip",
  "a failed document stays failed until the signed-in user retries"
);
assert(noStorageQuota("Service Accounts do not have storage quota."), "a service account with no Drive storage can be retried");
assert(transcriptionStep({ status: "creating_doc", transcript: "text", assemblyaiId: "abc" }) === "skip", "document work does not transcribe again");
assert(transcriptionStep({ status: "notifying", transcript: "text" }) === "skip", "a ready document does not transcribe again");

assert(documentIsEmpty({ body: { content: [{ paragraph: { elements: [{ textRun: { content: "\n" } }] } }] } }), "a new document is empty");
assert(!documentIsEmpty({ body: { content: [{ paragraph: { elements: [{ textRun: { content: "Recorded: today\n" } }] } }] } }), "a written document is not empty");
assert(
  alreadyShared([{ emailAddress: "Person@example.com", role: "reader" }], "person@example.com"),
  "an existing share is recognized"
);
assert(!alreadyShared([{ emailAddress: "other@example.com", role: "reader" }], "person@example.com"), "a different account is not a share");
assert(apiNotEnabled("Google Docs API has not been used in project 1 before or it is disabled."), "a disabled Docs API can be retried");

const visible = publicJob({
  recordingId: "rec",
  status: "notifying",
  driveFileId: "file",
  docId: "doc-1",
  transcript: "private paragraph",
  email: "person@example.com",
});
assert(visible.docId === "doc-1" && !Object.prototype.hasOwnProperty.call(visible, "transcript"), "the job poll includes the doc id and omits the transcript");

console.log("document checks passed");
