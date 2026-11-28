const { transcriptionStep, unfinishedSegments } = require("./transcribe");
const { publicJob } = require("./jobs");
const { ffmpegExtractArgs, ffmpegSplitArgs } = require("./drive-media");
const { isTooLarge } = require("./assemblyai");

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

assert(transcriptionStep({ status: "completed" }) === "skip", "a completed row is left alone");
assert(transcriptionStep({ status: "transcribed", transcript: "Hello" }) === "skip", "saved paragraphs are not submitted again");
assert(
  transcriptionStep({ status: "transcribing", assemblyaiId: "transcript-1", segments: [] }) === "poll",
  "a saved transcript id is polled"
);
const segments = [
  { index: 0, assemblyaiId: "a", text: "First" },
  { index: 1, assemblyaiId: null, text: null },
];
assert(transcriptionStep({ status: "transcribing", segments }) === "segments", "an unfinished split continues");
const pending = unfinishedSegments(segments);
assert(pending.length === 1 && pending[0].index === 1, "a finished segment is not submitted again");
assert(
  transcriptionStep({
    status: "transcribing",
    segments: [
      { index: 0, text: "First" },
      { index: 1, text: "" },
    ],
  }) === "join",
  "finished segments are joined"
);
assert(
  transcriptionStep({ status: "queued_transcription", assemblyaiId: null, segments: [] }) === "submit",
  "a new recording is submitted once"
);

const visible = publicJob({
  recordingId: "rec",
  status: "transcribed",
  driveFileId: "file",
  transcript: "private paragraph",
  email: "person@example.com",
});
assert(visible.status === "transcribed" && !Object.prototype.hasOwnProperty.call(visible, "transcript"), "the job poll omits the transcript");

const extract = ffmpegExtractArgs("/tmp/audio.wav");
assert(extract[extract.indexOf("-i") + 1] === "pipe:0", "ffmpeg reads the Drive stream");
assert(extract.includes("-vn") && extract.includes("-ac") && extract[extract.indexOf("-ac") + 1] === "1", "ffmpeg keeps one channel");
assert(extract[extract.indexOf("-ar") + 1] === "16000", "ffmpeg uses 16 kHz");

const split = ffmpegSplitArgs("/tmp/audio.wav", "/tmp/parts");
assert(split.includes("segment"), "a file that is too large is split");
assert(isTooLarge("The file exceeds the maximum file size", 400), "a size error is recognized");
assert(isTooLarge("", 413), "413 means the file is too large");
assert(!isTooLarge("The audio could not be decoded", 400), "a decode error is not a size error");

console.log("transcription checks passed");
