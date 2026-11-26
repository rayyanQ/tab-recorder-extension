let session = null;

chrome.runtime.onMessage.addListener((message, _sender, sendResponse) => {
  if (!message || message.target !== "offscreen") return false;
  handleMessage(message)
    .then(sendResponse)
    .catch((error) => {
      sendResponse({ ok: false, error: describeError(error) });
    });
  return true;
});

async function handleMessage(message) {
  switch (message.type) {
    case "start-recording":
      await startRecording(message);
      return { ok: true };
    case "stop-recording":
      return { ok: true, filename: await stopRecording() };
    case "get-status":
      return { ok: true, recording: session !== null };
    default:
      return { ok: false, error: "Unknown request." };
  }
}

async function startRecording(options) {
  if (session) throw new Error("A recording is already in progress.");
  if (!options.streamId) throw new Error("Missing tab capture stream.");

  const recordTabAudio = Boolean(options.recordTabAudio);
  const recordMic = Boolean(options.recordMic);
  const parts = {
    tabStream: null,
    micStream: null,
    audioContext: null,
    sources: [],
    mixedStream: null,
  };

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
    if (videoTracks.length === 0) {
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

    const hasAudio = recordStream.getAudioTracks().length > 0;
    const mimeType = chooseMimeType(hasAudio);
    const recorder = new MediaRecorder(recordStream, { mimeType });
    const chunks = [];

    session = {
      recorder,
      chunks,
      tabStream: parts.tabStream,
      micStream: parts.micStream,
      audioContext: parts.audioContext,
      sources: parts.sources,
      mixedStream: parts.mixedStream,
      filename: null,
      done: null,
      resolveDone: null,
      rejectDone: null,
      persisted: null,
    };

    recorder.addEventListener("dataavailable", (event) => {
      if (event.data && event.data.size > 0) chunks.push(event.data);
    });
    recorder.addEventListener("stop", () => {
      const current = session;
      persistSession().then(
        (filename) => current && current.resolveDone && current.resolveDone(filename),
        (error) => current && current.rejectDone && current.rejectDone(error)
      );
    });
    recorder.addEventListener("error", () => {
      finishSession().catch(() => {});
    });

    recorder.start(1000);
    videoTracks[0].addEventListener("ended", () => {
      finishSession().catch(() => {});
    });
  } catch (error) {
    const current = session;
    session = null;
    releaseParts(current || parts);
    throw error;
  }
}

async function stopRecording() {
  if (!session) return null;
  return finishSession();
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
      (filename) => current.resolveDone(filename),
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
    const blob = new Blob(current.chunks, { type: "video/webm" });
    if (blob.size === 0) throw new Error("The recording was empty.");
    const filename = createFilename();
    current.filename = filename;
    await downloadBlob(blob, filename);
    return filename;
  })().finally(() => {
    releaseParts(current);
    if (session === current) session = null;
  });

  current.persisted.then(
    (filename) => notify({ source: "offscreen", type: "recording-saved", filename }),
    (error) =>
      notify({
        source: "offscreen",
        type: "recording-failed",
        error: describeError(error),
      })
  );

  return current.persisted;
}

function chooseMimeType(hasAudio) {
  const candidates = hasAudio
    ? ["video/webm;codecs=vp8,opus", "video/webm;codecs=vp9,opus", "video/webm"]
    : ["video/webm;codecs=vp8", "video/webm;codecs=vp9", "video/webm"];
  return candidates.find((type) => MediaRecorder.isTypeSupported(type)) || "video/webm";
}

function createFilename(date = new Date()) {
  const pad = (value) => String(value).padStart(2, "0");
  const day = `${date.getFullYear()}${pad(date.getMonth() + 1)}${pad(date.getDate())}`;
  const time = `${pad(date.getHours())}${pad(date.getMinutes())}${pad(date.getSeconds())}`;
  return `tab-recording-${day}-${time}.webm`;
}

async function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename,
      saveAs: false,
    });
    await waitForDownload(downloadId);
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function waitForDownload(downloadId) {
  const lookup = async () => {
    const [item] = await chrome.downloads.search({ id: downloadId });
    return item || null;
  };

  const settle = (item) => {
    if (!item) return null;
    if (item.state === "complete") return "complete";
    if (item.state === "interrupted") return "interrupted";
    return null;
  };

  const initial = settle(await lookup());
  if (initial === "complete") return;
  if (initial === "interrupted") throw new Error("The download was interrupted.");

  await new Promise((resolve, reject) => {
    let settled = false;
    const finish = (state) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      if (state === "interrupted") reject(new Error("The download was interrupted."));
      else resolve();
    };
    const onChanged = (delta) => {
      if (delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === "complete" || delta.state.current === "interrupted") {
        finish(delta.state.current);
      }
    };
    chrome.downloads.onChanged.addListener(onChanged);
    lookup()
      .then((item) => {
        const state = settle(item);
        if (state) finish(state);
      })
      .catch(() => {});
  });
}

function releaseParts(parts) {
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
