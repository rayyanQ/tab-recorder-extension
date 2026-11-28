const startEl = document.querySelector("#start");
const sizeEl = document.querySelector("#size");
const statusEl = document.querySelector("#status");
const CHUNK_BYTES = 1024 * 1024;

function setStatus(message) {
  statusEl.textContent = message;
}

async function writeSimulationFile(id, total) {
  const dir = await recordingsDirectory(true);
  const handle = await dir.getFileHandle(recordingFileName(id), { create: true });
  const writable = await handle.createWritable();
  const chunk = new Uint8Array(CHUNK_BYTES);
  let offset = 0;
  try {
    while (offset < total) {
      const size = Math.min(CHUNK_BYTES, total - offset);
      chunk[0] = (offset / CHUNK_BYTES) & 255;
      await writable.write(chunk.slice(0, size));
      offset += size;
      setStatus("Writing " + offset / CHUNK_BYTES + " of " + total / CHUNK_BYTES + " MiB");
    }
  } catch (error) {
    try {
      await writable.abort();
    } catch {
      // The stream is already closed.
    }
    throw error;
  }
  await writable.close();
  const file = await openRecordingFile(id);
  if (file.size !== total) throw new Error("The simulation file is the wrong size.");
  return file.size;
}

async function createSimulation() {
  const mebibytes = Number(sizeEl.value);
  if (!Number.isFinite(mebibytes) || mebibytes < 1 || mebibytes > 512) {
    throw new Error("Choose a size from 1 to 512 MiB.");
  }
  const total = Math.round(mebibytes) * CHUNK_BYTES;
  const id = crypto.randomUUID();
  const now = Date.now();
  const filename = "simulation-" + now + ".webm";
  await writeSimulationFile(id, total);
  await putRecording({
    id,
    filename,
    mimeType: "video/webm",
    bytesWritten: total,
    status: "saved",
    audioOnly: false,
    createdAt: now,
    updatedAt: now,
  });
  const job = await enqueueUploadJob({
    id,
    filename,
    mimeType: "video/webm",
    bytesWritten: total,
  });
  if (!job) throw new Error("Could not queue the simulation.");
  await chrome.runtime.sendMessage({ type: "wake-uploads" });
  setStatus(
    "Queued " +
      Math.round(mebibytes) +
      " MiB as " +
      filename +
      ". Open the side panel. The upload moves in 8 MiB slices."
  );
}

startEl.addEventListener("click", async () => {
  startEl.disabled = true;
  sizeEl.disabled = true;
  setStatus("Starting…");
  try {
    await createSimulation();
  } catch (error) {
    setStatus(error instanceof Error ? error.message : "Could not create the simulation.");
  } finally {
    startEl.disabled = false;
    sizeEl.disabled = false;
  }
});
