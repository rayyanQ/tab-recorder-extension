let session = null;
let activeRecordingId = null;
let workerRequestId = 0;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "offscreen") return false;
  handleMessage(message)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({
        ok: false,
        error: describeError(error),
        recordingId: activeRecordingId,
      });
    });
  return true;
});

async function handleMessage(message) {
  switch (message.type) {
    case "start-recording":
      return startRecording(message);
    case "stop-recording":
      return { ok: true, ...(await stopRecording()) };
    case "get-status":
      return { ok: true, recording: session !== null };
    case "pump-uploads":
      pumpUploads();
      return { ok: true };
    default:
      return { ok: false, error: "Unknown request." };
  }
}

async function startRecording(options) {
  if (session) throw new Error("A recording is already in progress.");
  if (!options.streamId) throw new Error("Missing tab capture stream.");

  const recordTabAudio = Boolean(options.recordTabAudio);
  const recordMic = Boolean(options.recordMic);
  const audioOnly = Boolean(options.audioOnly);
  if (audioOnly && !recordTabAudio && !recordMic) {
    throw new Error("Audio-only recording needs tab audio or a microphone.");
  }

  const parts = {
    tabStream: null,
    micStream: null,
    audioContext: null,
    sources: [],
    mixedStream: null,
  };
  let worker = null;
  let recordingId = null;

  try {
    if (recordMic) {
      parts.micStream = await navigator.mediaDevices.getUserMedia({
        audio: true,
        video: false,
      });
    }

    // Chrome tab capture still requires these legacy constraint keys.
    parts.tabStream = await navigator.mediaDevices.getUserMedia({
      video: {
        mandatory: {
          chromeMediaSource: "tab",
          chromeMediaSourceId: options.streamId,
        },
      },
      audio: recordTabAudio
        ? {
            mandatory: {
              chromeMediaSource: "tab",
              chromeMediaSourceId: options.streamId,
            },
          }
        : false,
    });

    const videoTracks = parts.tabStream.getVideoTracks();
    if (!audioOnly && videoTracks.length === 0) {
      throw new Error("This tab did not provide video.");
    }

    let recordStream = parts.tabStream;
    if (recordMic) {
      parts.audioContext = new AudioContext();
      const destination = parts.audioContext.createMediaStreamDestination();
      if (recordTabAudio && parts.tabStream.getAudioTracks().length > 0) {
        const tabSource = parts.audioContext.createMediaStreamSource(parts.tabStream);
        tabSource.connect(destination);
        const silent = parts.audioContext.createGain();
        silent.gain.value = 0;
        tabSource.connect(silent);
        silent.connect(parts.audioContext.destination);
        parts.sources.push(tabSource, silent);
      }
      const micSource = parts.audioContext.createMediaStreamSource(parts.micStream);
      micSource.connect(destination);
      parts.sources.push(micSource);
      if (parts.audioContext.state === "suspended") {
        await parts.audioContext.resume();
      }
      recordStream = new MediaStream([
        ...videoTracks,
        ...destination.stream.getAudioTracks(),
      ]);
      parts.mixedStream = recordStream;
    }

    if (audioOnly) {
      const audioTracks = recordStream.getAudioTracks();
      if (audioTracks.length === 0) {
        throw new Error("Audio-only recording needs tab audio or a microphone.");
      }
      recordStream = new MediaStream(audioTracks);
    }

    const hasAudio = recordStream.getAudioTracks().length > 0;
    const mimeType = chooseMimeType(audioOnly, hasAudio);
    recordingId = crypto.randomUUID();
    const filename = createFilename();
    const createdAt = Date.now();
    await putRecording({
      id: recordingId,
      filename,
      mimeType,
      bytesWritten: 0,
      status: "recording",
      audioOnly,
      createdAt,
      updatedAt: createdAt,
    });
    activeRecordingId = recordingId;

    worker = new Worker(chrome.runtime.getURL("scripts/recording-writer.js"));
    await callWorker(worker, { type: "open", recordingId });

    const recorder = new MediaRecorder(recordStream, { mimeType });
    session = {
      recorder,
      worker,
      writes: Promise.resolve(),
      writeError: null,
      recordingId,
      filename,
      tabStream: parts.tabStream,
      micStream: parts.micStream,
      audioContext: parts.audioContext,
      sources: parts.sources,
      mixedStream: parts.mixedStream,
      writerClosed: false,
      done: null,
      resolveDone: null,
      rejectDone: null,
      persisted: null,
    };

    recorder.addEventListener("dataavailable", (event) => {
      if (!event.data || event.data.size === 0 || !session) return;
      appendChunk(event.data).catch((error) => {
        if (!session) return;
        session.writeError = error;
        finishSession().catch(() => {});
      });
    });
    recorder.addEventListener("stop", () => {
      const current = session;
      persistSession().then(
        (saved) => current && current.resolveDone && current.resolveDone(saved),
        (error) => current && current.rejectDone && current.rejectDone(error)
      );
    });
    recorder.addEventListener("error", () => {
      finishSession().catch(() => {});
    });

    for (const track of parts.tabStream.getTracks()) {
      track.addEventListener("ended", () => {
        finishSession().catch(() => {});
      });
    }

    recorder.start(1000);
    return { ok: true, recordingId, filename };
  } catch (error) {
    const current = session;
    session = null;
    if (worker) await closeWriter({ worker, writerClosed: false });
    if (recordingId) await deleteRecording(recordingId).catch(() => {});
    activeRecordingId = null;
    releaseParts(current || parts);
    throw error;
  }
}

function appendChunk(blob) {
  const current = session;
  if (!current) return Promise.resolve();
  current.writes = current.writes.then(async () => {
    const result = await callWorker(current.worker, { type: "append", blob });
    await updateRecording(current.recordingId, {
      bytesWritten: result.size,
      updatedAt: Date.now(),
    });
  });
  return current.writes;
}

async function stopRecording() {
  if (!session) return { recordingId: activeRecordingId, filename: null, byteLength: 0 };
  const saved = await finishSession();
  return saved || { recordingId: activeRecordingId, filename: null, byteLength: 0 };
}

function finishSession() {
  if (!session) return Promise.resolve(null);
  if (session.done) return session.done;

  const current = session;
  current.done = new Promise((resolve, reject) => {
    current.resolveDone = resolve;
    current.rejectDone = reject;
  });

  const finishNow = () => {
    persistSession().then(
      (saved) => current.resolveDone(saved),
      (error) => current.rejectDone(error)
    );
  };

  if (current.recorder.state === "inactive") {
    finishNow();
    return current.done;
  }

  try {
    current.recorder.stop();
  } catch {
    finishNow();
  }
  return current.done;
}

function persistSession() {
  if (!session) return Promise.resolve(null);
  if (session.persisted) return session.persisted;

  const current = session;
  current.persisted = (async () => {
    try {
      await current.writes;
      if (current.writeError) throw current.writeError;
      await closeWriter(current);
      const record = await getRecording(current.recordingId);
      if (!record || !record.bytesWritten) throw new Error("The recording was empty.");
      await updateRecording(current.recordingId, {
        status: "ready",
        bytesWritten: record.bytesWritten,
        updatedAt: Date.now(),
      });
      return {
        recordingId: current.recordingId,
        filename: current.filename,
        byteLength: record.bytesWritten,
      };
    } finally {
      await closeWriter(current);
      releaseParts(current);
      if (session === current) session = null;
    }
  })();

  current.persisted.then(
    (saved) =>
      notify({
        source: "offscreen",
        type: "recording-saved",
        recordingId: saved.recordingId,
        filename: saved.filename,
      }),
    (error) =>
      notify({
        source: "offscreen",
        type: "recording-failed",
        recordingId: current.recordingId,
        error: describeError(error),
      })
  );

  return current.persisted;
}

function callWorker(worker, message) {
  return new Promise((resolve, reject) => {
    const id = ++workerRequestId;
    let settled = false;

    function finish(error, result) {
      if (settled) return;
      settled = true;
      clearTimeout(timeout);
      worker.removeEventListener("message", onMessage);
      worker.removeEventListener("error", onError);
      if (error) reject(error);
      else resolve(result);
    }

    const timeout = setTimeout(() => {
      finish(new Error("Saving the recording timed out."));
    }, 60000);

    function onMessage(event) {
      if (!event.data || event.data.id !== id) return;
      if (event.data.ok) finish(null, event.data);
      else finish(new Error(event.data.error || "Could not write the recording."));
    }

    function onError() {
      finish(new Error("Could not write the recording."));
    }

    worker.addEventListener("message", onMessage);
    worker.addEventListener("error", onError);
    try {
      worker.postMessage({ ...message, id });
    } catch (error) {
      finish(error instanceof Error ? error : new Error("Could not write the recording."));
    }
  });
}

async function closeWriter(current) {
  if (!current || current.writerClosed) return;
  current.writerClosed = true;
  if (current.worker) {
    try {
      await callWorker(current.worker, { type: "close" });
    } catch {
      // The writer is already gone.
    }
    current.worker.terminate();
  }
}

function chooseMimeType(audioOnly, hasAudio) {
  const candidates = audioOnly
    ? ["audio/webm;codecs=opus", "audio/webm"]
    : hasAudio
      ? ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm"]
      : ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || (audioOnly ? "audio/webm" : "video/webm");
}

function createFilename(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `tab-recording-${day}-${time}.webm`;
}

function releaseParts(parts) {
  if (!parts) return;
  stopStream(parts.tabStream);
  stopStream(parts.micStream);
  stopStream(parts.mixedStream);
  for (const source of parts.sources || []) {
    try {
      source.disconnect();
    } catch {
      // The node is already disconnected.
    }
  }
  if (parts.audioContext && parts.audioContext.state !== "closed") {
    parts.audioContext.close().catch(() => {});
  }
}

function stopStream(stream) {
  if (!stream) return;
  for (const track of stream.getTracks()) {
    try {
      track.stop();
    } catch {
      // The track is already stopped.
    }
  }
}

async function notify(message) {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    try {
      await chrome.runtime.sendMessage(message);
      return;
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 200));
    }
  }
}

function describeError(error) {
  const name = error && error.name ? error.name : "";
  const message = error instanceof Error ? error.message : String(error);
  if (name === "NotAllowedError" || /permission/i.test(message)) {
    return "Microphone permission was denied.";
  }
  if (name === "NotFoundError") {
    return "No microphone was found.";
  }
  return message || "Something went wrong.";
}
