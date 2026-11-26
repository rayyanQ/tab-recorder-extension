const params = new URLSearchParams(location.search);
const recordingId = params.get("id");

async function finish(result) {
  try {
    await chrome.runtime.sendMessage({
      source: "saver",
      type: "download-result",
      recordingId,
      ...result,
    });
  } catch {
    // The service worker will retry this recording on its next startup.
  }
  window.close();
}

async function run() {
  if (!recordingId) {
    await finish({ ok: false, error: "Missing recording id." });
    return;
  }
  try {
    const filename = await saveRecordingFile(recordingId);
    await finish({ ok: true, filename: filename || null });
  } catch (error) {
    await finish({
      ok: false,
      error: error instanceof Error ? error.message : "Could not save the recording.",
    });
  }
}

run();
