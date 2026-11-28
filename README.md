# Tab Recorder

Tab Recorder is a Chrome extension that records a tab, keeps the file if the upload stops, and sends it through a local queue. The queue transcribes the audio, writes a Google Doc, and emails the Drive link and the Doc link.

Load the unpacked `extension` folder. The recorder is Manifest V3 and vanilla JavaScript. Capture stays in the offscreen document. Each recording timeslice is appended to the origin private file system. IndexedDB stores the recording id, file name, byte count, and status. The side panel is the upload queue.

## Architecture

Upload uses the signed-in user's `drive.file` token. The file goes to a Tab Recorder folder in that user's Drive, one 8 MiB slice at a time. The Drive session URL and the byte offset are saved after each slice, and the recording id is stored on the Drive file so a retry does not create a second file. After the upload, the extension shares that file with the service account and posts a one-time sign-in code to `POST /jobs`. The server exchanges the code for the account address. It does not store a refresh token.

Postgres is the job record. Redis and BullMQ only wake the worker. If a row sits unfinished, a sweeper puts that recording id back on the queue. The worker streams the Drive file through ffmpeg into 16 kHz mono audio, sends it to AssemblyAI, and stores the paragraphs. The status moves from `queued_transcription` to `transcribing` to `transcribed`.

The Google Doc is created in the signed-in user's Drive. The service account can read a shared recording, and it has no Drive storage of its own, so the side panel supplies a short-lived token to `POST /jobs/:recordingId/document`. The document contains the recording name, the recording time, the Drive link, and the transcript. The row then becomes `notifying`.

The worker sends one Resend email to the address already stored on the job. The message has the recording time, the Drive link, and the Doc link. It does not include the transcript. `notified_at` is saved when Resend accepts the message, and the status becomes `completed`. A later run sees `notified_at` and does not send again.

A missing Resend key, or a document that cannot be created, leaves the local upload line as Uploaded. `GET /jobs/:recordingId` returns the status and, once it exists, the doc id. It does not return the transcript.

## Setup

Copy [server/.env.example](server/.env.example) to `server/.env` and fill the names below. Do not commit that file, the client secret, or the service-account JSON.

From `server/`:

```
docker compose up
```

The API is [http://localhost:3000](http://localhost:3000). Postgres is published on host port 5433 and Redis on 6380, because 5432 was already in use on this machine. Inside Compose, the API and worker use `postgres:5432` and `redis:6379`.

Server settings:

- `GOOGLE_CLIENT_ID` and `GOOGLE_CLIENT_SECRET` are the web OAuth client. The secret stays in `server/.env`.
- `ASSEMBLYAI_API_KEY` is read by the worker.
- `RESEND_API_KEY` and `RESEND_FROM` are read by the worker only. `RESEND_FROM` must be a sender Resend has verified. The shared test sender `onboarding@resend.dev` delivers only to the email on the Resend account.
- `server/secrets/service-account.json` is mounted into the worker. The service-account email is `SERVICE_ACCOUNT_EMAIL` in [extension/scripts/api-config.js](extension/scripts/api-config.js).
- The Google Docs API must be enabled on that Cloud project.

The Chrome extension client id lives in [extension/manifest.json](extension/manifest.json). The web client id and the service-account email live in [extension/scripts/api-config.js](extension/scripts/api-config.js). In Chrome, choose Load unpacked and select the `extension` folder, not the repository root.

## Two hours

A two-hour recording stays on disk instead of in one array. Each MediaRecorder timeslice is appended to OPFS, and the upload reads 8 MiB slices from the saved offset. The 64 MiB simulation passed through several of those slices. Closing the side panel at 8 MiB still finished the upload, and reloading the extension after a partial upload finished the same Drive file once. Those results are in Failure tests below. A real two-hour capture was not recorded.

The worker does not download the whole recording into memory. ffmpeg reads the Drive stream and writes 16 kHz mono audio. AssemblyAI accepts that long audio. A file that is still too large is split, and a finished piece is not sent again. The Google Doc and the email carry links and the short transcript text, not the video.

## Demo

1. From `server/`, run `docker compose up`. Open [http://localhost:3000/health](http://localhost:3000/health) and confirm `{"ok":true}`.
2. Reload the unpacked `extension` folder in Chrome and open the side panel. Sign in with Google.
3. Record a short tab, then stop. A WebM is saved locally, and the card moves to Uploaded.
4. The same card then shows the transcription states, then Sending email, then Email sent. Open document links to the Google Doc. The Drive file is in the Tab Recorder folder. The email arrives at the address on the job.
5. If AssemblyAI or Resend is not configured, stop after Uploaded. The recording and the Drive upload still finish. Transcription waits for `ASSEMBLYAI_API_KEY`. The email waits for `RESEND_API_KEY` and `RESEND_FROM`.

## Boot check

Recorded locally on 28 Nov 2026. A GitHub Codespace was not opened. A Codespace would run the same [server/docker-compose.yml](server/docker-compose.yml).

| Check | Result |
| --- | --- |
| `docker compose ps` in `server/` | Pass. `server-api-1`, `server-postgres-1`, `server-redis-1`, and `server-worker-1` were up. Postgres and Redis were healthy. |
| `GET http://localhost:3000/health` | Pass. `{"ok":true}` |
| `node extension/failure-checks.js` | Pass. `failure checks passed` |
| `node check-transcribe.js` in `server/` | Pass. `transcription checks passed` |
| `node check-doc.js` in `server/` | Pass. `document checks passed` |
| `node check-mail.js` in `server/` | Pass. `email checks passed` |
| `node check-jobs.js` in `server/` | Pass. `server checks passed` |

## Failure tests

Run the logic checks with `node extension/failure-checks.js`. Open the large-file page at `chrome-extension://ebimpijgjlfcbcplehdmkbbapjlpmefe/pages/simulate.html`. It is not linked from the side panel. The default size is 64 MiB, written in 1 MiB pieces.

| Check | Result |
| --- | --- |
| Range offset, 256 KiB chunk size, one job per recording, uploaded retry, dismissed job stays dismissed | Pass. `node extension/failure-checks.js` |
| 64 MiB file uploads in 8 MiB slices | Pass. The side panel showed 8.0 MB of 64 MB, then the same file as Uploaded. A second file showed 8.0 MB and then 32.0 MB of 64 MB. |
| Close the side panel during upload | Pass. The panel was closed at 8.0 MB of 64 MB. That file later showed Uploaded. |
| Reload the extension after at least one slice | Pass for a single file. The second 64 MiB upload was last seen at 32.0 MB of 64 MB, the extension was reloaded, and that same name then showed Uploaded once. No second card appeared. |
| Quit and reopen Chrome mid-upload | Not run. That would close the browser. Reload uses the same startup path: the saved offset and session URI, then the upload alarm. |
| Drop the network during a slice, then restore it | Not run. That would disconnect the machine. A network error keeps the session URI and the job returns to pending. The next attempt asks Drive for the received range before sending more. |
| Sign out, then record | Not run. Signing out would drop the current Google account. The local WebM is saved before upload, and a signed-out upload fails until Retry. |
| Retry a job that already shows Uploaded | Pass. Uploaded cards have no Retry button. The Node check confirms a retry does not reopen an uploaded job or clear its Drive file id. |
| Close the recorded tab mid-recording | Not run. No live recording was interrupted. |
| Remove a job, reload, and confirm it does not return | Not run in the panel. The Node check confirms a dismissed job is not queued again. Remove was visible on an in-progress upload. |

Two 64 MiB simulation files were uploaded to the Tab Recorder Drive folder: `simulation-1795797315427.webm` and `simulation-1795797417698.webm`. A 1 MiB file, `simulation-1795797573612.webm`, was also queued. Delete those from Drive if you do not want them.
