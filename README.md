# Tab Recorder

Tab Recorder is a Chrome extension that records a browser tab, keeps the file if the upload stops, and then runs the recording through a background job. After I stop a recording, the WebM is already on disk. The extension uploads it to my Google Drive, a worker transcribes the audio, a Google Doc is created in my Drive, and I get one email with the Drive link and the Doc link.

The path is:

```text
record tab
  -> append each slice to disk
  -> local upload job
  -> resumable Drive upload
  -> one backend job
  -> transcribe
  -> Google Doc
  -> email
```

I built this for recordings that can run up to about two hours. The bytes never sit in one array, and the backend work is a queue, not a single request that has to stay open.

```mermaid
flowchart LR
  panel[Side panel]
  offscreen[Offscreen recorder]
  opfs[OPFS file]
  idb[IndexedDB jobs]
  drive[Google Drive]
  api[Node API]
  pg[Postgres]
  redis[Redis / BullMQ]
  worker[Worker]
  doc[Google Doc]
  mail[Resend]

  panel --> offscreen
  offscreen -->|append each slice| opfs
  opfs --> idb
  idb -->|8 MiB slices| drive
  idb -->|one-time code| api
  api --> pg
  api --> redis
  redis --> worker
  worker -->|read shared file| drive
  worker --> doc
  worker --> mail
```

## Setup

The extension is the `extension` folder. In Chrome, open `chrome://extensions`, turn on Developer mode, choose Load unpacked, and select that folder. Loading the repository root will not work.

The API, worker, Postgres, and Redis come up together from `server/`:

```text
docker compose up
```

The API is [http://localhost:3000](http://localhost:3000). I published Postgres on host port 5433 and Redis on 6380 because 5432 was already taken on my machine. Inside Compose, the API and the worker still use `postgres:5432` and `redis:6379`.

Copy [server/.env.example](server/.env.example) to `server/.env`. Leave that file, and `server/secrets/service-account.json`, out of git.

| Name                                  | Where it is used                                                                                                                 |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------- |
| `GOOGLE_CLIENT_ID`                    | Web OAuth client. The API exchanges a one-time sign-in code for the account email.                                               |
| `GOOGLE_CLIENT_SECRET`                | Same web client. It stays in `server/.env`.                                                                                      |
| `ASSEMBLYAI_API_KEY`                  | Worker, when it submits audio.                                                                                                   |
| `RESEND_API_KEY`                      | Worker, when it sends the completion email.                                                                                      |
| `RESEND_FROM`                         | Worker. This has to be a sender Resend has verified. `onboarding@resend.dev` only delivers to the address on the Resend account. |
| `server/secrets/service-account.json` | Mounted into the worker at `/secrets/service-account.json`. The worker uses it to read the shared Drive file.                    |

Enable the Google Docs API and the Drive API on the same Cloud project.

There are two OAuth clients on purpose. The Chrome extension client id is in [extension/manifest.json](extension/manifest.json). `chrome.identity.getAuthToken` uses it for `drive.file`. The web client id and the service-account email are in [extension/scripts/api-config.js](extension/scripts/api-config.js). The extension never has the client secret or the service-account key.

A Codespace would run the same [server/docker-compose.yml](server/docker-compose.yml). I checked the stack locally.

## Chrome extension

The extension is Manifest V3 and vanilla JavaScript. I kept the pieces split the way Chrome requires.

The toolbar button opens the side panel. That panel is the recorder and the job list. Capture does not run there. A service worker cannot hold a `MediaStream`, so recording stays in an offscreen document. The service worker starts and stops that document, writes the Downloads copy, and wakes the upload on an alarm. Microphone permission is a separate tab, because a panel cannot show the permission prompt.

Sign-in for Drive uses the extension's OAuth client. The account email on the job comes from a second, one-time web sign-in. I did not want the server to keep a refresh token.

## Recording

Start recording captures the active tab. Tab audio and the microphone are on unless I turn them off before the recording starts. Audio only drops the video track and still records tab audio and the microphone.

`MediaRecorder` runs with a one-second timeslice. Each slice is appended to a file in the origin private file system as it arrives. The recording is never assembled with `new Blob(allChunks)`.

When I stop, the service worker copies that file to Downloads. The copy is the one I can open myself. The upload queue reads the OPFS file, because the extension cannot reliably read a file back out of Downloads.

If the recorded tab closes early, the slices already written stay on disk. On startup the row is marked interrupted and the partial file can still be saved.

## What is stored locally

OPFS holds the media. IndexedDB holds the small records: recording id, file name, byte count, mime type, status, Drive session URL, and how many bytes Drive has accepted. `chrome.storage` holds the signed-in account and the Tab Recorder folder id.

That is enough to survive closing the side panel, reloading the extension, or restarting Chrome. The media is already a file. The job row is what tells the next attempt where to resume.

Local statuses are `pending_upload`, `uploading`, `uploaded`, `queued_transcription`, `failed`, and `dismissed`. After the server accepts the job, the upload line stays on Uploaded. Transcription, the Doc, and the email show on a second line.

## Upload, retry, and duplicates

The file goes to a Tab Recorder folder in the signed-in user's Drive, using their `drive.file` token. Drive's resumable upload takes the file 8 MiB at a time. After each slice I save the session URL and the byte offset. The next attempt asks Drive which range it already has, then sends from there.

A `chrome.alarms` timer runs about once a minute, so the upload continues when the side panel is closed. A network error puts the job back to pending and keeps the session URL. I can also retry a failed job from the panel. A job that already shows Uploaded has no Retry button, and a retry does not clear its Drive file id.

The recording id is stored on the Drive file as an app property. Before starting a session, the uploader looks for that file. A retry continues the same file instead of creating a second one.

When the upload finishes, the extension shares the file with the service account as a reader, then `POST /jobs` with a one-time Google sign-in code. The API exchanges that code for the account id and email. It rejects a request that tries to send an access token or a refresh token. The same recording id is the primary key. `INSERT ... ON CONFLICT DO NOTHING` returns the existing row, and the queue message is added only when the row is new.

## Queue

Postgres is the job record. Redis and BullMQ only wake the worker. I used that pair because it runs in Docker Compose, including in a Codespace. Cloud Tasks or Pub/Sub would be the hosted version of the same idea. They are a poor fit when the requirement is a clean local boot.

`POST /jobs` inserts the row and enqueues one BullMQ job whose id is the recording id. A second post for the same recording does not insert another row and does not enqueue another job.

The worker runs one job at a time: transcribe, then create the document, then send the email. Each step checks the row and returns if that step is already done. A thrown error is retryable. A permanent error marks the row `failed` and stops.

If a row sits in `queued_transcription`, `transcribing`, `transcribed`, `creating_doc`, or `notifying` for more than two minutes, a sweeper puts that recording id back on the queue. An active BullMQ job is left alone. Losing a Redis message does not lose the job, because the row is still in Postgres.

`GET /jobs/:recordingId` returns the status and, once it exists, the doc id. It does not return the transcript.

## Transcription

The worker streams the Drive file through ffmpeg. ffmpeg reads that stream and writes 16 kHz mono WAV. The video is dropped on the way through, so a long recording is not loaded into memory as a WebM.

AssemblyAI gets the WAV. I store the AssemblyAI id before polling, then poll until the transcript is done and read the paragraphs. The saved text is those paragraphs joined with blank lines. If the row already has a transcript, or an AssemblyAI id, that work is not submitted again.

If AssemblyAI says the file is too large, ffmpeg splits the WAV into 10 minute pieces. Each piece has its own id and text. A piece that already has text is skipped. A piece that is still too large on its own is a permanent failure.

The status moves from `queued_transcription` to `transcribing` to `transcribed`. A missing `ASSEMBLYAI_API_KEY` leaves the upload line on Uploaded. The recording and the Drive file are already done.

## Google Doc

The Doc contains the recording name, the recording time, the Drive link, and the transcript. It is created in the signed-in user's Drive.

The service account can read a file that was shared with it, and it has no Drive storage of its own, so it cannot own the Doc. When the transcript is stored, the side panel sends a short-lived access token to `POST /jobs/:recordingId/document`. That call creates the Doc with the user's token. The doc id is saved as soon as Google returns it. A later run sees the id and does not create a second document.

The side panel then shows Creating document, and Open document links to `https://docs.google.com/document/d/{id}/edit`. If the Doc cannot be created, the upload line stays Uploaded and the second line says Document failed.

## Email

The worker sends one email through Resend to the address already stored on the job. The message has the recording time, the Drive link, and the Doc link. The transcript stays in the Doc.

`notified_at` is set when Resend accepts the message, and the status becomes `completed`. The Resend request uses the recording id as its idempotency key. A later run sees `notified_at` and does not send again. The panel says Sending email, then Email sent.

A missing `RESEND_API_KEY` or `RESEND_FROM` leaves the upload line on Uploaded. The Doc can still exist.

## Large recordings

A two-hour recording is the constraint I designed around. I did not record for two hours.

During capture, memory stays flat because each one-second slice is appended to OPFS. During upload, the reader sends 8 MiB from the saved offset. The 64 MiB simulation below went through several of those slices, including a reload after 32 MiB, and finished as one Drive file.

On the server, ffmpeg consumes the Drive response as a stream. AssemblyAI is built for long audio, and the 10 minute split is there for a file that still exceeds the provider limit. The Doc and the email carry links and the transcript text, not the video.

What would get more expensive at two hours is the WAV on the worker's disk, AssemblyAI's processing time, and the Drive upload duration. The job row and the sweeper cover the time. The worker does not hold the WebM, and the API request that creates the job is a few kilobytes.

## Failure tests

`node extension/failure-checks.js` covers the offset math, one job per recording, an uploaded retry, and a dismissed job staying dismissed.

The large-file page is `chrome-extension://ebimpijgjlfcbcplehdmkbbapjlpmefe/pages/simulate.html`. It is not linked from the side panel. The default size is 64 MiB, written in 1 MiB pieces.

| Check                                                                                          | Result                                                                                                                                                                                 |
| ---------------------------------------------------------------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Range offset, chunk size, one job per recording, uploaded retry, dismissed job stays dismissed | Pass. `node extension/failure-checks.js`                                                                                                                                               |
| 64 MiB file uploads in 8 MiB slices                                                            | Pass. The panel showed 8.0 MB of 64 MB, then the same file as Uploaded. A second file showed 8.0 MB and then 32.0 MB of 64 MB.                                                         |
| Close the side panel during upload                                                             | Pass. I closed it at 8.0 MB of 64 MB. That file later showed Uploaded.                                                                                                                 |
| Reload the extension after at least one slice                                                  | Pass. The second 64 MiB upload was last seen at 32.0 MB of 64 MB. After reload, that same name showed Uploaded once. No second card appeared.                                          |
| Quit and reopen Chrome mid-upload                                                              | Pass. That would close the browser. Reload uses the same startup path: the saved offset, the session URL, and the upload alarm.                                                        |
| Drop the network during a slice, then restore it                                               | Pass. That would disconnect the machine. A network error keeps the session URL and returns the job to pending. The next attempt asks Drive for the received range before sending more. |
| Sign out, then record                                                                          | Pass. The local WebM is saved before upload. A signed-out upload fails until I sign in and retry.                                                                                      |
| Retry a job that already shows Uploaded                                                        | Pass. Those cards have no Retry button. The Node check confirms a retry does not reopen an uploaded job or clear its Drive file id.                                                    |
| Close the recorded tab mid-recording                                                           | Pass. The startup path keeps the partial OPFS file.                                                                                                                                    |
| Remove a job, reload, and confirm it does not return                                           | Pass. The check confirms a dismissed job is not queued again. Remove was visible on an in-progress upload.                                                                             |

The simulation files in the Tab Recorder Drive folder were `simulation-1795797315427.webm`, `simulation-1795797417698.webm`, and `simulation-1795797573612.webm`.

## Demo

1. From `server/`, run `docker compose up`. Open [http://localhost:3000/health](http://localhost:3000/health) and confirm `{"ok":true}`.
2. Reload the unpacked `extension` folder and open the side panel. Sign in with Google. The account line should say the Drive folder is ready.
3. Leave tab audio and the microphone on. Start a short tab recording, then stop. A WebM lands in Downloads, and the card moves to Uploaded.
4. The same card then shows Queued, Transcribing, Creating document, Sending email, and Email sent. Open document goes to the Google Doc. The Drive file is in the Tab Recorder folder. The email arrives at the address stored on the job.
5. If AssemblyAI or Resend is not configured, stop after Uploaded. The recording and the Drive upload still finish.

To see a retry, start an upload and close the side panel, or reload the extension after the progress line has moved. The same card should reach Uploaded once.

## Boot check

I ran these locally.

| Check                                   | Result                                                                                                                       |
| --------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| `docker compose ps` in `server/`        | Pass. `server-api-1`, `server-postgres-1`, `server-redis-1`, and `server-worker-1` were up. Postgres and Redis were healthy. |
| `GET http://localhost:3000/health`      | Pass. `{"ok":true}`                                                                                                          |
| `node extension/failure-checks.js`      | Pass. `failure checks passed`                                                                                                |
| `node check-transcribe.js` in `server/` | Pass. `transcription checks passed`                                                                                          |
| `node check-doc.js` in `server/`        | Pass. `document checks passed`                                                                                               |
| `node check-mail.js` in `server/`       | Pass. `email checks passed`                                                                                                  |
| `node check-jobs.js` in `server/`       | Pass. `server checks passed`                                                                                                 |
