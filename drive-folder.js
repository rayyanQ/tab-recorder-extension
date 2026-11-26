var DRIVE_FOLDER_NAME = "Tab Recorder";
var DRIVE_FOLDER_MIME = "application/vnd.google-apps.folder";
var DRIVE_FOLDER_APP = "tab-recorder";

async function ensureDriveFolder(accessToken, accountSub) {
  const stored = await readStoredDriveFolder();
  if (stored && stored.accountSub === accountSub && stored.id) {
    if (await driveFolderAlive(accessToken, stored.id)) return stored;
  }

  const found = await findDriveFolder(accessToken);
  const folder = found
    ? { id: found.id, name: found.name || DRIVE_FOLDER_NAME, accountSub }
    : await createStoredFolder(accessToken, accountSub);
  await chrome.storage.local.set({ driveFolder: folder });
  return folder;
}

async function readStoredDriveFolder() {
  const stored = await chrome.storage.local.get("driveFolder");
  const folder = stored.driveFolder;
  if (!folder || !folder.id || !folder.accountSub) return null;
  return folder;
}

async function driveFolderAlive(accessToken, id) {
  const response = await driveFetch(
    "https://www.googleapis.com/drive/v3/files/" + encodeURIComponent(id) + "?fields=id,name,trashed",
    { headers: { Authorization: "Bearer " + accessToken } }
  );
  if (response.status === 404) return false;
  if (!response.ok) throw await driveError(response);
  const file = await response.json();
  return Boolean(file && file.id && !file.trashed);
}

async function findDriveFolder(accessToken) {
  const query = [
    "mimeType='" + DRIVE_FOLDER_MIME + "'",
    "name='" + DRIVE_FOLDER_NAME + "'",
    "trashed=false",
    "appProperties has { key='app' and value='" + DRIVE_FOLDER_APP + "' }",
  ].join(" and ");
  const url = new URL("https://www.googleapis.com/drive/v3/files");
  url.searchParams.set("q", query);
  url.searchParams.set("fields", "files(id,name)");
  url.searchParams.set("pageSize", "1");
  url.searchParams.set("spaces", "drive");
  const response = await driveFetch(url.toString(), {
    headers: { Authorization: "Bearer " + accessToken },
  });
  if (!response.ok) throw await driveError(response);
  const body = await response.json();
  const files = body.files || [];
  return files[0] || null;
}

async function createStoredFolder(accessToken, accountSub) {
  const response = await driveFetch("https://www.googleapis.com/drive/v3/files?fields=id,name", {
    method: "POST",
    headers: {
      Authorization: "Bearer " + accessToken,
      "Content-Type": "application/json",
    },
    body: JSON.stringify({
      name: DRIVE_FOLDER_NAME,
      mimeType: DRIVE_FOLDER_MIME,
      appProperties: { app: DRIVE_FOLDER_APP },
    }),
  });
  if (!response.ok) throw await driveError(response);
  const file = await response.json();
  if (!file.id) throw new Error("Google Drive did not return a folder.");
  return { id: file.id, name: file.name || DRIVE_FOLDER_NAME, accountSub };
}

async function driveFetch(url, options) {
  try {
    return await fetch(url, options);
  } catch {
    throw new Error("Could not reach Google Drive.");
  }
}

async function driveError(response) {
  try {
    const body = await response.json();
    const reason = body.error && body.error.errors && body.error.errors[0] && body.error.errors[0].reason;
    if (reason === "accessNotConfigured") {
      return new Error("Enable the Google Drive API for this Cloud project.");
    }
    if (body.error && body.error.message) return new Error(body.error.message);
  } catch {
    // Fall through to the generic message.
  }
  return new Error("Could not reach Google Drive.");
}
