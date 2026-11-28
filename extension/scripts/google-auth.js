var GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
var GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
var GOOGLE_CLIENT_PLACEHOLDER =
  "YOUR_CHROME_EXTENSION_CLIENT_ID.apps.googleusercontent.com";

function googleClientId() {
  if (!chrome.runtime || typeof chrome.runtime.getManifest !== "function") return "";
  const manifest = chrome.runtime.getManifest();
  const id = manifest.oauth2 && manifest.oauth2.client_id;
  return typeof id === "string" ? id.trim() : "";
}

function googleClientConfigured() {
  if (isOffscreenPage() || !chrome.runtime || typeof chrome.runtime.getManifest !== "function") return true;
  const id = googleClientId();
  return Boolean(id) && id !== GOOGLE_CLIENT_PLACEHOLDER;
}

function prepareGoogleSignIn() {
  return Promise.resolve();
}

function isOffscreenPage() {
  try {
    return /\/offscreen\.html$/i.test(location.pathname);
  } catch {
    return false;
  }
}

function extensionStorage() {
  if (isOffscreenPage()) return null;
  try {
    return chrome.storage && chrome.storage.local ? chrome.storage.local : null;
  } catch {
    return null;
  }
}

function hasIdentityMethod(name) {
  if (isOffscreenPage()) return false;
  try {
    return Boolean(chrome.identity && typeof chrome.identity[name] === "function");
  } catch {
    return false;
  }
}

function askExtension(type, extra) {
  return chrome.runtime
    .sendMessage(Object.assign({ source: "upload-bridge", type: type }, extra || {}))
    .then((response) => {
      if (!response || response.ok === false) {
        throw new Error((response && response.error) || "Could not reach the extension.");
      }
      return response;
    });
}

function storageGet(keys) {
  const area = extensionStorage();
  if (area) return area.get(keys);
  return askExtension("storage-get", { keys: keys }).then((response) => response.stored || {});
}

function storageSet(items) {
  const area = extensionStorage();
  if (area) return area.set(items);
  return askExtension("storage-set", { items: items });
}

function storageRemove(keys) {
  const area = extensionStorage();
  if (area) return area.remove(keys);
  return askExtension("storage-remove", { keys: keys });
}

function requestGoogleToken(interactive) {
  if (!hasIdentityMethod("getAuthToken")) {
    return askExtension("auth-token", { interactive: Boolean(interactive) }).then(
      (response) => response.token || null
    );
  }
  return new Promise((resolve, reject) => {
    chrome.identity.getAuthToken(
      { interactive: Boolean(interactive) },
      (token) => {
        const runtimeError = chrome.runtime.lastError;
        if (runtimeError) {
          const message =
            runtimeError.message || "Google sign-in was cancelled.";
          reject(
            new Error(interactive ? friendlySignInError(message) : message),
          );
          return;
        }
        resolve(token || null);
      },
    );
  });
}

function startGoogleSignIn() {
  if (!googleClientConfigured()) {
    throw new Error(
      "Add the Chrome extension client id in manifest.json, then reload the extension.",
    );
  }
  return requestGoogleToken(true).then(async (token) => {
    if (!token) throw new Error("Google sign-in was cancelled.");
    await storageSet({ googleSignedOut: false });
    const profile = await readGoogleProfile(token);
    await storageSet({ googleAccount: profile });
    return profile;
  });
}

function friendlySignInError(message) {
  if (!message || /did not approve|cancel|closed|user denied/i.test(message)) {
    return "Google sign-in was cancelled.";
  }
  return message;
}

function isSignedOutError(message) {
  return /not signed in|did not approve|not granted|revoked|cancel|closed|user denied/i.test(
    message || "",
  );
}

async function readGoogleProfile(token) {
  let response;
  try {
    response = await fetch(GOOGLE_USERINFO_URL, {
      headers: { Authorization: "Bearer " + token },
    });
  } catch {
    throw new Error("Could not reach Google.");
  }
  const profile = await readJson(response);
  if (response.status === 401) {
    await removeCachedToken(token);
    throw new Error("Google sign-in expired. Sign in again.");
  }
  if (!response.ok) {
    throw new Error(
      profile.error_description ||
        profile.error ||
        "Could not read the Google account.",
    );
  }
  if (!profile.sub || !profile.email)
    throw new Error("Google did not share an email address.");
  return { sub: profile.sub, email: profile.email, name: profile.name || "" };
}

async function discardLegacyGoogleSession() {
  await storageRemove("googleSession");
}

async function getStoredGoogleSession() {
  const stored = await storageGet(["googleAccount", "googleSignedOut"]);
  if (stored.googleSignedOut) return null;
  const account = stored.googleAccount;
  if (!account || !account.sub || !account.email) return null;
  return account;
}

async function restoreGoogleSession() {
  await discardLegacyGoogleSession();
  const stored = await storageGet("googleSignedOut");
  if (stored.googleSignedOut) return null;
  const token = await getGoogleAccessToken();
  if (!token) return null;
  const profile = await readGoogleProfile(token);
  await storageSet({ googleAccount: profile });
  return profile;
}

function getGoogleAccessToken() {
  if (!googleClientConfigured()) {
    return Promise.reject(
      new Error(
        "Add the Chrome extension client id in manifest.json, then reload the extension.",
      ),
    );
  }
  return storageGet("googleSignedOut").then((stored) => {
    if (stored.googleSignedOut) return null;
    return requestGoogleToken(false).catch((error) => {
      const message = error instanceof Error ? error.message : "";
      if (isSignedOutError(message)) return null;
      throw new Error(friendlySignInError(message));
    });
  });
}

async function signOutGoogle() {
  let token = null;
  try {
    token = await requestGoogleToken(false);
  } catch {
    token = null;
  }
  await storageSet({ googleSignedOut: true });
  await storageRemove("googleAccount");
  if (!token) return;
  await removeCachedToken(token);
  try {
    await fetch(GOOGLE_REVOKE_URL, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: new URLSearchParams({ token }),
    });
  } catch {
    // The extension is already signed out locally.
  }
}

function removeCachedToken(token) {
  if (!token) return Promise.resolve();
  if (!hasIdentityMethod("removeCachedAuthToken")) {
    return askExtension("drop-token", { token: token }).then(() => {});
  }
  return new Promise((resolve) => {
    chrome.identity.removeCachedAuthToken({ token: token }, () => resolve());
  });
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}
