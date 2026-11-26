let accessHandle = null;

self.addEventListener("message", (event) => {
  const message = event.data || {};
  handleMessage(message)
    .then((result) => {
      self.postMessage({ id: message.id, ok: true, ...result });
    })
    .catch((error) => {
      self.postMessage({
        id: message.id,
        ok: false,
        error: error instanceof Error ? error.message : "Could not write the recording.",
      });
    });
});

async function handleMessage(message) {
  if (message.type === "open") return openFile(message.recordingId);
  if (message.type === "append") return appendChunk(message.blob);
  if (message.type === "close") {
    closeFile();
    return { size: 0 };
  }
  throw new Error("Unknown write request.");
}

async function openFile(recordingId) {
  if (!recordingId) throw new Error("Missing recording id.");
  closeFile();
  const root = await navigator.storage.getDirectory();
  const dir = await root.getDirectoryHandle("recordings", { create: true });
  const file = await dir.getFileHandle(`${recordingId}.webm`, { create: true });
  accessHandle = await file.createSyncAccessHandle();
  accessHandle.truncate(0);
  accessHandle.flush();
  return { size: 0 };
}

async function appendChunk(blob) {
  if (!accessHandle) throw new Error("The recording file is not open.");
  if (!blob || !blob.size) return { size: accessHandle.getSize() };
  const bytes = new Uint8Array(await blob.arrayBuffer());
  const offset = accessHandle.getSize();
  accessHandle.write(bytes, { at: offset });
  // flush commits this slice, so a crash keeps the bytes already written.
  accessHandle.flush();
  return { size: accessHandle.getSize() };
}

function closeFile() {
  if (!accessHandle) return;
  try {
    accessHandle.flush();
  } catch {
    // The handle is already closing.
  }
  try {
    accessHandle.close();
  } catch {
    // The handle is already closed.
  }
  accessHandle = null;
}
