var handoffInFlight = Object.create(null);

function webClientConfigured() {
  return typeof WEB_CLIENT_ID === "string" && WEB_CLIENT_ID.indexOf(".apps.googleusercontent.com") !== -1;
}

function serviceAccountEmail() {
  return typeof SERVICE_ACCOUNT_EMAIL === "string" ? SERVICE_ACCOUNT_EMAIL.trim() : "";
}

function identityRedirectUri() {
  try {
    if (chrome.identity && typeof chrome.identity.getRedirectURL === "function") {
      return chrome.identity.getRedirectURL();
    }
  } catch {
    // The redirect below matches this extension's pinned id.
  }
  return "https://ebimpijgjlfcbcplehdmkbbapjlpmefe.chromiumapp.org/";
}

function buildIdentityAuthUrl(interactive) {
  const redirectUri = identityRedirectUri();
  const url = new URL("https://accounts.google.com/o/oauth2/v2/auth");
  url.searchParams.set("client_id", WEB_CLIENT_ID);
  url.searchParams.set("response_type", "code");
  url.searchParams.set("redirect_uri", redirectUri);
  url.searchParams.set("scope", "openid email");
  url.searchParams.set("include_granted_scopes", "false");
  if (!interactive) url.searchParams.set("prompt", "none");
  return { url: url.toString(), redirectUri };
}

function requestIdentityCode(interactive) {
  const built = buildIdentityAuthUrl(interactive);
  return new Promise((resolve, reject) => {
    chrome.identity.launchWebAuthFlow({ url: built.url, interactive: Boolean(interactive) }, (responseUrl) => {
      const runtimeError = chrome.runtime.lastError;
      if (runtimeError || !responseUrl) {
        reject(new Error((runtimeError && runtimeError.message) || "Google sign-in needs a click."));
        return;
      }
      let params;
      try {
        params = new URL(responseUrl).searchParams;
      } catch {
        reject(new Error("Google sign-in needs a click."));
        return;
      }
      const code = params.get("code");
      if (!code) {
        reject(new Error(params.get("error_description") || params.get("error") || "Google sign-in needs a click."));
        return;
      }
      resolve({ code, redirectUri: built.redirectUri });
    });
  });
}

async function shareWithServiceAccount(driveFileId) {
  const email = serviceAccountEmail();
  if (!email) return;
  let token = await getGoogleAccessToken();
  if (!token) throw new Error("Sign in to send recordings to the server.");
  let listed = await fetch(
    "https://www.googleapis.com/drive/v3/files/" +
      encodeURIComponent(driveFileId) +
      "/permissions?fields=permissions(emailAddress,role)",
    { headers: { Authorization: "Bearer " + token } }
  );
  if (listed.status === 401) {
    token = await refreshGoogleAccessToken(token);
    if (!token) throw new Error("Sign in to send recordings to the server.");
    listed = await fetch(
      "https://www.googleapis.com/drive/v3/files/" +
        encodeURIComponent(driveFileId) +
        "/permissions?fields=permissions(emailAddress,role)",
      { headers: { Authorization: "Bearer " + token } }
    );
  }
  if (listed.status === 401) {
    await removeCachedToken(token);
    throw new Error("Sign in to send recordings to the server.");
  }
  if (!listed.ok) throw new Error("Could not share the Drive file.");
  const body = await listed.json();
  const permissions = body.permissions || [];
  const shared = permissions.some(
    (permission) => (permission.emailAddress || "").toLowerCase() === email.toLowerCase()
  );
  if (shared) return;
  const created = await fetch(
    "https://www.googleapis.com/drive/v3/files/" +
      encodeURIComponent(driveFileId) +
      "/permissions?sendNotificationEmail=false",
    {
      method: "POST",
      headers: {
        Authorization: "Bearer " + token,
        "Content-Type": "application/json",
      },
      body: JSON.stringify({ role: "reader", type: "user", emailAddress: email }),
    }
  );
  if (created.status === 401) {
    token = await refreshGoogleAccessToken(token);
    if (!token) throw new Error("Sign in to send recordings to the server.");
    const retried = await fetch(
      "https://www.googleapis.com/drive/v3/files/" +
        encodeURIComponent(driveFileId) +
        "/permissions?sendNotificationEmail=false",
      {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ role: "reader", type: "user", emailAddress: email }),
      }
    );
    if (retried.status === 401) {
      await removeCachedToken(token);
      throw new Error("Sign in to send recordings to the server.");
    }
    if (!retried.ok) throw new Error("Could not share the Drive file.");
    return;
  }
  if (!created.ok) throw new Error("Could not share the Drive file.");
}

async function postServerJob(payload) {
  let response;
  try {
    response = await fetch(API_ORIGIN + "/jobs", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify(payload),
    });
  } catch {
    const offline = new Error("Server offline");
    offline.offline = true;
    throw offline;
  }
  if (response.status === 503) {
    const unavailable = new Error("Server offline");
    unavailable.offline = true;
    throw unavailable;
  }
  const body = await response.json().catch(() => ({}));
  if (!response.ok) {
    const failed = new Error(body.error || "The server did not accept this recording.");
    failed.status = response.status;
    throw failed;
  }
  return body;
}

async function performHandoff(jobId, identity) {
  const job = await getJob(jobId);
  if (!job || job.status === "dismissed" || job.status === "queued_transcription" || job.serverRejected) {
    return { ok: true };
  }
  if (job.status !== "uploaded" || !job.driveFileId) {
    return { ok: false, error: "The upload is not finished." };
  }
  if (!webClientConfigured()) {
    await updateJob(jobId, { serverError: "Add the Web client id in api-config.js." });
    return { ok: false, error: "Add the Web client id in api-config.js." };
  }
  try {
    await shareWithServiceAccount(job.driveFileId);
  } catch (error) {
    const message = error instanceof Error ? error.message : "Could not share the Drive file.";
    await updateJob(jobId, { serverError: message });
    return { ok: false, error: message };
  }
  let code = identity && identity.code;
  let redirectUri = identity && identity.redirectUri;
  if (!code) {
    try {
      const issued = await requestIdentityCode(false);
      code = issued.code;
      redirectUri = issued.redirectUri;
    } catch {
      await updateJob(jobId, {
        needsInteractiveAuth: true,
        serverError: "Click Queue to send this recording.",
      });
      return { ok: false, error: "Click Queue to send this recording." };
    }
  }
  try {
    await postServerJob({
      code,
      redirectUri,
      recordingId: job.recordingId,
      driveFileId: job.driveFileId,
      filename: job.filename,
      mimeType: job.mimeType,
      bytes: job.bytesTotal || 0,
    });
  } catch (error) {
    if (error && error.offline) {
      await updateJob(jobId, { serverError: null, needsInteractiveAuth: false });
      return { ok: false, error: "Server offline" };
    }
    const message = error instanceof Error ? error.message : "The server did not accept this recording.";
    if (error && error.status === 403) {
      await updateJob(jobId, { serverRejected: true, needsInteractiveAuth: false, serverError: message });
      return { ok: false, error: message };
    }
    await updateJob(jobId, { needsInteractiveAuth: true, serverError: message });
    return { ok: false, error: message };
  }
  await updateJob(jobId, {
    status: "queued_transcription",
    needsInteractiveAuth: false,
    serverError: null,
    serverRejected: false,
  });
  return { ok: true };
}

function handoffUploadedJob(jobId, identity) {
  if (!jobId) return Promise.resolve({ ok: false, error: "Missing job." });
  if (handoffInFlight[jobId]) return handoffInFlight[jobId];
  const run = performHandoff(jobId, identity).finally(() => {
    delete handoffInFlight[jobId];
  });
  handoffInFlight[jobId] = run;
  return run;
}

async function resumeServerHandoff() {
  const jobs = await listJobs();
  for (const job of jobs) {
    if (!job || job.status !== "uploaded" || !job.driveFileId || job.needsInteractiveAuth || job.serverRejected) {
      continue;
    }
    handoffUploadedJob(job.id).catch(() => {});
  }
}
