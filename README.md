# Tab Recorder

Failure tests for the local recording and Drive upload. The architecture write-up is later.

Run the logic checks with `node extension/failure-checks.js`. Open the large-file page at `chrome-extension://ebimpijgjlfcbcplehdmkbbapjlpmefe/pages/simulate.html`. It is not linked from the side panel. The default size is 64 MiB, written in 1 MiB pieces.

## Failure tests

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
