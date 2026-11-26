async function saveRecordingFile(recordingId) {
  if (!recordingId) return null;
  const record = await getRecording(recordingId);
  if (!record || record.status === "saved") return record ? record.filename : null;

  const file = await openRecordingFile(recordingId);
  if (!file.size && !(record.bytesWritten > 0)) {
    await updateRecording(recordingId, { status: "saved", updatedAt: Date.now() });
    return null;
  }

  const url = URL.createObjectURL(file);
  try {
    const downloadId = await chrome.downloads.download({
      url,
      filename: record.filename || "tab-recording.webm",
      saveAs: false,
    });
    await waitForRecordingDownload(downloadId);
  } finally {
    URL.revokeObjectURL(url);
  }

  await updateRecording(recordingId, {
    status: "saved",
    bytesWritten: Math.max(record.bytesWritten || 0, file.size || 0),
    updatedAt: Date.now(),
  });
  return record.filename;
}

function waitForRecordingDownload(downloadId) {
  return new Promise((resolve, reject) => {
    let settled = false;
    const finish = (error) => {
      if (settled) return;
      settled = true;
      chrome.downloads.onChanged.removeListener(onChanged);
      if (error) reject(error);
      else resolve();
    };
    const onChanged = (delta) => {
      if (delta.id !== downloadId || !delta.state) return;
      if (delta.state.current === "complete") finish();
      else if (delta.state.current === "interrupted") {
        finish(new Error("The download was interrupted."));
      }
    };
    chrome.downloads.onChanged.addListener(onChanged);
    chrome.downloads.search({ id: downloadId }).then((items) => {
      const item = items && items[0];
      if (!item) return;
      if (item.state === "complete") finish();
      else if (item.state === "interrupted") finish(new Error("The download was interrupted."));
    });
  });
}
