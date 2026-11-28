const { OAuth2Client } = require("google-auth-library");

const EXTENSION_REDIRECT = "https://ebimpijgjlfcbcplehdmkbbapjlpmefe.chromiumapp.org/";

function httpError(message, status) {
  const error = new Error(message);
  error.status = status;
  return error;
}

async function identityFromCode(code, redirectUri) {
  const clientId = process.env.GOOGLE_CLIENT_ID || "";
  const clientSecret = process.env.GOOGLE_CLIENT_SECRET || "";
  if (!clientId || !clientSecret) {
    throw httpError("The server is missing the Web client id or secret.", 500);
  }
  if (redirectUri !== EXTENSION_REDIRECT) {
    throw httpError("The sign-in redirect is not this extension.", 400);
  }
  const body = new URLSearchParams({
    code,
    client_id: clientId,
    client_secret: clientSecret,
    redirect_uri: redirectUri,
    grant_type: "authorization_code",
  });
  const response = await fetch("https://oauth2.googleapis.com/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body,
  });
  const payload = await response.json().catch(() => ({}));
  if (!response.ok || !payload.id_token) {
    throw httpError("Google did not accept that sign-in code.", 401);
  }
  const client = new OAuth2Client(clientId);
  let claims;
  try {
    const ticket = await client.verifyIdToken({
      idToken: payload.id_token,
      audience: clientId,
    });
    claims = ticket.getPayload();
  } catch {
    throw httpError("Google did not accept that sign-in code.", 401);
  }
  if (!claims || !claims.sub || !claims.email) {
    throw httpError("Google did not accept that sign-in code.", 401);
  }
  return { sub: claims.sub, email: claims.email };
}

module.exports = { EXTENSION_REDIRECT, identityFromCode };
