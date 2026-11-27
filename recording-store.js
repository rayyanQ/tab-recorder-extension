const DB_NAME = "tab-recorder";
const DB_VERSION = 2;
const STORE = "recordings";
const JOBS = "jobs";
const DIRECTORY = "recordings";

let dbPromise = null;

function openDb() {
  if (dbPromise) return dbPromise;
  dbPromise = new Promise((resolve, reject) => {
    const request = indexedDB.open(DB_NAME, DB_VERSION);
    request.onupgradeneeded = () => {
      const db = request.result;
      if (!db.objectStoreNames.contains(STORE)) {
        db.createObjectStore(STORE, { keyPath: "id" });
      }
      if (!db.objectStoreNames.contains(JOBS)) {
        const jobs = db.createObjectStore(JOBS, { keyPath: "id" });
        jobs.createIndex("recordingId", "recordingId", { unique: true });
      }
    };
    request.onsuccess = () => {
      const db = request.result;
      db.onversionchange = () => {
        db.close();
        dbPromise = null;
      };
      resolve(db);
    };
    request.onerror = () => {
      dbPromise = null;
      reject(request.error || new Error("Could not open recording storage."));
    };
  });
  return dbPromise;
}

function recordingFileName(id) {
  return `${id}.webm`;
}

async function putRecording(record) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not store the recording."));
    tx.objectStore(STORE).put(record);
  });
}

async function getRecording(id) {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, "readonly").objectStore(STORE).get(id);
    request.onsuccess = () => resolve(request.result || null);
    request.onerror = () => reject(request.error || new Error("Could not read the recording."));
  });
}

async function updateRecording(id, patch) {
  const current = await getRecording(id);
  if (!current) return null;
  const next = { ...current, ...patch, id };
  await putRecording(next);
  return next;
}

async function deleteRecording(id) {
  const db = await openDb();
  await new Promise((resolve, reject) => {
    const tx = db.transaction(STORE, "readwrite");
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error || new Error("Could not delete the recording."));
    tx.objectStore(STORE).delete(id);
  });
  await removeRecordingFile(id);
}

async function listRecordings() {
  const db = await openDb();
  return new Promise((resolve, reject) => {
    const request = db.transaction(STORE, "readonly").objectStore(STORE).getAll();
    request.onsuccess = () => resolve(request.result || []);
    request.onerror = () => reject(request.error || new Error("Could not list recordings."));
  });
}

async function recordingsDirectory(create) {
  const root = await navigator.storage.getDirectory();
  return root.getDirectoryHandle(DIRECTORY, { create: Boolean(create) });
}

async function openRecordingFile(id) {
  const dir = await recordingsDirectory(false);
  const handle = await dir.getFileHandle(recordingFileName(id));
  return handle.getFile();
}

async function removeRecordingFile(id) {
  try {
    const dir = await recordingsDirectory(false);
    await dir.removeEntry(recordingFileName(id));
  } catch {
    // The file was already removed.
  }
}
