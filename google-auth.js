var GOOGLE_USERINFO_URL = "https://www.googleapis.com/oauth2/v3/userinfo";
var GOOGLE_REVOKE_URL = "https://oauth2.googleapis.com/revoke";
var GOOGLE_CLIENT_PLACEHOLDER =
  "YOUR_CHROME_EXTENSION_CLIENT_ID.apps.googleusercontent.com";

function googleClientId() {
  const manifest = chrome.runtime.getManifest();
  const id = manifest.oauth2 && manifest.oauth2.client_id;
  return typeof id === "string" ? id.trim() : "";
}

function googleClientConfigured() {
  const id = googleClientId();
  return Boolean(id) && id !== GOOGLE_CLIENT_PLACEHOLDER;
}

function prepareGoogleSignIn() {
  return Promise.resolve();
}

function requestGoogleToken(interactive) {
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
    await chrome.storage.local.set({ googleSignedOut: false });
    const profile = await readGoogleProfile(token);
    await chrome.storage.local.set({ googleAccount: profile });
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
  await chrome.storage.local.remove("googleSession");
}

async function getStoredGoogleSession() {
  const stored = await chrome.storage.local.get([
    "googleAccount",
    "googleSignedOut",
  ]);
  if (stored.googleSignedOut) return null;
  const account = stored.googleAccount;
  if (!account || !account.sub || !account.email) return null;
  return account;
}

async function restoreGoogleSession() {
  await discardLegacyGoogleSession();
  const stored = await chrome.storage.local.get("googleSignedOut");
  if (stored.googleSignedOut) return null;
  const token = await getGoogleAccessToken();
  if (!token) return null;
  const profile = await readGoogleProfile(token);
  await chrome.storage.local.set({ googleAccount: profile });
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
  return chrome.storage.local.get("googleSignedOut").then((stored) => {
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
  await chrome.storage.local.set({ googleSignedOut: true });
  await chrome.storage.local.remove("googleAccount");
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
  return new Promise((resolve) => {
    chrome.identity.removeCachedAuthToken({ token }, () => resolve());
  });
}

async function readJson(response) {
  try {
    return await response.json();
  } catch {
    return {};
  }
}
