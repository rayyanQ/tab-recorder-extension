const fs = require("fs");
const path = require("path");
const jobs = require("./jobs");
const media = require("./drive-media");
const assembly = require("./assemblyai");

function transcriptionStep(job) {
  if (
    !job ||
    job.status === "completed" ||
    job.status === "failed" ||
    job.status === "transcribed" ||
    job.status === "creating_doc" ||
    job.status === "notifying"
  ) {
    return "skip";
  }
  const segments = Array.isArray(job.segments) ? job.segments : [];
  if (segments.length && segments.every((segment) => segment.text != null)) return "join";
  if (segments.length) return "segments";
  if (job.assemblyaiId) return "poll";
  return "submit";
}

function unfinishedSegments(segments) {
  return (segments || []).filter((segment) => segment.text == null);
}

async function removeFile(filePath) {
  await fs.promises.rm(filePath, { force: true });
}

function joinedText(segments) {
  return segments
    .map((segment) => segment.text || "")
    .filter(Boolean)
    .join("\n\n");
}

async function uploadAndCreate(filePath) {
  if (!process.env.ASSEMBLYAI_API_KEY) {
    throw assembly.assemblyError("ASSEMBLYAI_API_KEY is not set.");
  }
  const uploadUrl = await assembly.uploadAudio(filePath);
  return assembly.createTranscript(uploadUrl);
}

async function rememberTranscript(recordingId, transcriptId) {
  const saved = await jobs.saveAssemblyAiId(recordingId, transcriptId);
  if (saved && saved.assemblyaiId) return saved.assemblyaiId;
  const current = await jobs.findByRecordingId(recordingId);
  return (current && current.assemblyaiId) || transcriptId;
}

async function transcribeFresh(job) {
  const directory = await media.temporaryDirectory();
  const wavPath = path.join(directory, "audio.wav");
  try {
    await media.extractWav(job.driveFileId, wavPath);
    try {
      const createdId = await uploadAndCreate(wavPath);
      const transcriptId = await rememberTranscript(job.recordingId, createdId);
      await removeFile(wavPath);
      await finishTranscript(job, transcriptId);
    } catch (error) {
      if (!error || !error.tooLarge || !fs.existsSync(wavPath)) throw error;
      await transcribeSegments(job, wavPath, directory);
    }
  } finally {
    await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

async function finishTranscript(job, transcriptId) {
  try {
    const text = await assembly.waitForParagraphs(transcriptId);
    await jobs.saveTranscript(job.recordingId, text);
  } catch (error) {
    if (!error || !error.tooLarge) throw error;
    const directory = await media.temporaryDirectory();
    const wavPath = path.join(directory, "audio.wav");
    try {
      await media.extractWav(job.driveFileId, wavPath);
      await transcribeSegments(job, wavPath, directory);
    } finally {
      await fs.promises.rm(directory, { recursive: true, force: true });
    }
  }
}

async function transcribeSegments(job, wavPath, directory) {
  const names = await media.splitWav(wavPath, directory);
  await removeFile(wavPath);
  const existing = Array.isArray(job.segments) ? job.segments : [];
  const segments = names.map((fileName, index) => {
    const previous = existing.find((item) => item.index === index);
    return {
      index,
      fileName,
      assemblyaiId: (previous && previous.assemblyaiId) || null,
      text: previous && previous.text != null ? previous.text : null,
    };
  });
  await jobs.saveSegments(job.recordingId, segments);
  await fillSegments(job.recordingId, segments, directory);
}

async function resumeSegments(job) {
  const segments = job.segments.map((segment) => ({ ...segment }));
  const needsAudio = unfinishedSegments(segments).some((segment) => !segment.assemblyaiId);
  const directory = needsAudio ? await media.temporaryDirectory() : "";
  try {
    if (needsAudio) {
      const wavPath = path.join(directory, "audio.wav");
      await media.extractWav(job.driveFileId, wavPath);
      const names = await media.splitWav(wavPath, directory);
      await removeFile(wavPath);
      for (const segment of segments) {
        if (!segment.fileName && names[segment.index]) segment.fileName = names[segment.index];
      }
    }
    await fillSegments(job.recordingId, segments, directory);
  } finally {
    if (directory) await fs.promises.rm(directory, { recursive: true, force: true });
  }
}

async function fillSegments(recordingId, segments, directory) {
  for (const segment of segments) {
    if (segment.text != null) continue;
    if (!segment.assemblyaiId) {
      const createdId = await uploadAndCreate(path.join(directory, segment.fileName));
      segment.assemblyaiId = createdId;
      await jobs.saveSegments(recordingId, segments);
      await removeFile(path.join(directory, segment.fileName));
    }
    try {
      segment.text = await assembly.waitForParagraphs(segment.assemblyaiId);
    } catch (error) {
      if (error && error.tooLarge) {
        throw assembly.assemblyError(error.message, { permanent: true });
      }
      throw error;
    }
    await jobs.saveSegments(recordingId, segments);
  }
  await jobs.saveTranscript(recordingId, joinedText(segments));
}

async function transcribeRecording(recordingId) {
  let job = await jobs.findByRecordingId(recordingId);
  const step = transcriptionStep(job);
  if (step === "skip" || !job) return;
  if (job.status === "queued_transcription") {
    job = await jobs.claimForTranscription(recordingId);
    if (!job) return;
  }
  if (job.status !== "transcribing") return;
  try {
    if (step === "join") await jobs.saveTranscript(recordingId, joinedText(job.segments));
    else if (step === "segments") await resumeSegments(job);
    else if (step === "poll") await finishTranscript(job, job.assemblyaiId);
    else await transcribeFresh(job);
  } catch (error) {
    if (error && error.permanent) {
      await jobs.markTranscriptionFailed(recordingId, error.message);
      return;
    }
    throw error;
  }
}

module.exports = {
  transcriptionStep,
  unfinishedSegments,
  transcribeRecording,
};
