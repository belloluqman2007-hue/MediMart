# Google Drive backup

MediMart can keep a **second copy** of the same verified backup snapshot in the shop's own Google
Drive. It is optional, it is off until someone connects an account, and nothing else in the
application depends on it: local backups, USB export and full offline operation keep working exactly
as before.

- **Where it goes:** one folder, `MediMart Backups`, created by MediMart in the connected account.
- **What it can touch:** only files MediMart itself created. The authorization scope is
  `https://www.googleapis.com/auth/drive.file`, not full Drive access.
- **What is never stored:** your Google password. MediMart keeps an OAuth token, encrypted with
  AES-256-GCM (`v1:` envelope) in the local database, and it is never returned by the API or written
  to logs.
- **Never overwritten:** every snapshot gets a unique timestamped name. An upload that would collide
  is refused and requeued instead.
- **Offline first:** the backup is written on this computer and _then_ queued for Drive. No internet
  means the item waits in the queue and uploads when the connection returns.

---

## 1. What you have to do once: Google Cloud Console

MediMart does not ship a Google client secret, because a secret embedded in desktop software is not
secret. Each installation therefore uses an OAuth client that **you** create in your own Google Cloud
project. It is free and takes about five minutes.

1. Open <https://console.cloud.google.com/> and create a project (or pick an existing one), e.g.
   `MediMart Backup`.
2. **Enable the API:** _APIs & Services → Library →_ search **Google Drive API** → _Enable_.
3. **Configure the consent screen:** _APIs & Services → OAuth consent screen_.
   - User type: **External** (for a shop Google account) or **Internal** if you use Google Workspace.
   - App name: `MediMart`, support email: your own, developer contact: your own.
   - Scopes: add `.../auth/drive.file`.
   - While the app is in **Testing**, add the shop Google account under _Test users_. A Testing-mode
     refresh token expires after 7 days; publish the app (_Publish app_) if you want the connection to
     stay put without reconnecting weekly.
4. **Create the client:** _APIs & Services → Credentials → Create credentials → OAuth client ID →_
   application type **Web application**.
5. **Add the redirect URI** under _Authorised redirect URIs_. It must match the server configuration
   **exactly** (scheme, host, port, path, no trailing slash):

   ```text
   http://127.0.0.1:4780/api/backups/drive/callback
   ```

   If your server runs on a different host/port (for example a shop computer at
   `http://192.168.1.10:4780`), register that address instead and set the same value in
   `GOOGLE_DRIVE_REDIRECT_URI`. Google rejects a mismatch with `redirect_uri_mismatch`.

6. Copy the **Client ID** and **Client secret**.

> Android phones use the shop computer's API, so the redirect above (on the computer) is the only one
> Google needs. The phone never talks to Google directly.

## 2. Tell the server about the client

Either put the values in the server `.env` (next to the Windows application, or in the environment of
the service) and restart MediMart:

```ini
GOOGLE_DRIVE_CLIENT_ID=1234567890-abc.apps.googleusercontent.com
GOOGLE_DRIVE_CLIENT_SECRET=GOCSPX-…
GOOGLE_DRIVE_REDIRECT_URI=http://127.0.0.1:4780/api/backups/drive/callback
# Optional but recommended: a stable 32+ character key for the encrypted token envelope.
MEDIMART_CREDENTIAL_KEY=change-me-to-a-long-random-string
```

…or leave them empty and paste them in the app: **Backup & Sync → Google Drive → Setup instructions**.
Values pasted there are sealed with `MEDIMART_CREDENTIAL_KEY` (or an installation-generated key) and
stored in the local database; the secret is never echoed back to the browser.

`GOOGLE_DRIVE_REDIRECT_URI` must be set for the **Connect** button to work at all — the card shows a
warning until it is.

## 3. Connect the account

1. Sign in as the **owner** (or another role with `settings.manage`).
2. Open **Backup & Sync → Google Drive → Connect Google Drive**.
3. The browser leaves MediMart for Google's own sign-in page. Choose the shop account and approve
   access to _files created by MediMart_.
4. Google returns to `…/api/backups/drive/callback`, which validates the single-use state, the PKCE
   verifier and the single-use handoff ticket, exchanges the code, reads the account profile, creates
   `MediMart Backups` if it does not exist, and redirects back to `/#/backup-sync?drive=connected`.

The card only shows **Connected** after that round trip succeeded and the folder was confirmed. If
sign-in is denied, expires, or the session is missing you get `drive=denied|expired|signin|failed`
with a plain explanation and nothing is stored.

### Why the consent page may open in your normal browser

The packaged Windows app deliberately refuses to navigate its own window away from loopback, so the
Google consent page opens in your system browser. That browser has no MediMart session cookie — and
without help the callback could only answer _"sign in first"_, leaving you with a successful Google
approval and a card that still said **not connected**.

The flow therefore uses a **handoff ticket**. When you click Connect, the server mints a 256-bit
random ticket, returns it once to the window and keeps only its SHA-256. The ticket is the suffix of
the `state` parameter (`<nonce>.<ticket>`), so the redirect URI stays **byte-identical** to the value
you registered in Google Cloud Console — Google matches it strictly, and putting anything extra there
fails the consent screen with `redirect_uri_mismatch`. Google echoes `state` back untouched, the
ticket is compared in constant time, is usable **once**, and dies with the authorization state (15
minutes). It proves _which operator started this flow_; the operator is then re-read from the
database, so a revoked or demoted account cannot finish an old flow.

The consent page is opened with `window.open`. The desktop shell intercepts new windows and hands web
addresses to the system browser (it used to deny them outright, which made Connect a silent no-op).
If a tab still cannot be opened — a popup blocker, for instance — the card shows the consent address
with a copy button instead of pretending something opened, and it keeps polling so the connection is
still confirmed automatically.

The window polls the status endpoint until the connection appears, then reports success itself.

A flow that starts and finishes in the same browser — the normal case when you connect from the web
build — still completes on the session cookie and never depends on the ticket. A callback with no
ticket, a guessed ticket, or a replayed callback is refused, and the refusal is covered by tests.

## 4. Using it

| Control                          | What happens                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| **Backup now**                   | Writes a verified local snapshot, then uploads it. If the upload fails the snapshot is queued, not lost.                                                                                                                                                                                                                                                         |
| **Automatic backup**             | Every 1–168 hours (1 h, 3 h, 6 h, 12 h, 24 h, 48 h, 72 h, 168 h). The scheduler checks every 15 minutes; a due backup runs once and is recorded.                                                                                                                                                                                                                 |
| **Upload queue**                 | Each row shows status (`Waiting for internet`, `Uploading`, `Uploaded`, `Needs retry`), attempts, the queued time and the exact provider error. Local backups continue regardless.                                                                                                                                                                               |
| **Retry**                        | Retries one item or the whole queue. Also happens automatically every 15 minutes while connected.                                                                                                                                                                                                                                                                |
| **In your MediMart folder**      | Live listing read back from Drive. `Restore` downloads the file, verifies its checksum and SQLite integrity, and **prepares** it.                                                                                                                                                                                                                                |
| **Disconnect**                   | Revokes the token at Google, wipes the stored tokens locally, keeps every file and every local backup. Pending queue rows stay visible.                                                                                                                                                                                                                          |
| **Where the settings come from** | The packaged Windows app passes `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REDIRECT_URI` and `MEDIMART_CREDENTIAL_KEY` from your Windows environment (or `%APPDATA%\MediMart\medimart.env`) into its API process. It used to drop them, so an owner could finish every Console step and still be told the redirect URI was never set. |

### Restore semantics

Restore from Drive follows the same rule as every other restore in MediMart: the downloaded file is
verified, copied into the restore staging area, and applied **on the next start** of the application.
Nothing is swapped while MediMart is running, and a safety copy of the current database is kept first.
The card says so before you confirm.

### Failure behaviour

| Situation                                                             | Result                                                                                |
| --------------------------------------------------------------------- | ------------------------------------------------------------------------------------- |
| No internet / DNS failure                                             | Snapshot stays local, queue row `pending`, retried on reconnect.                      |
| Google returns 401 (token expired)                                    | Token refreshed once, then the upload retried.                                        |
| Google returns 403 `storageQuotaExceeded` / `insufficientPermissions` | Queue row `failed` with that exact provider message and a retry action.               |
| Revoked from the Google account                                       | Upload fails, the card keeps the connection state honest, reconnect fixes it.         |
| Redirect URI mismatch                                                 | `redirect_uri_mismatch` shown at Google's page; fix the URI in Console and in `.env`. |
| Client deleted in Console                                             | Connect fails with `invalid_client`; create a new client and paste it again.          |

## 5. Checking it works

```bash
# status (never contains a token)
curl -s http://127.0.0.1:4780/api/backups/drive -b cookies.txt

# a real backup + upload
curl -s -X POST http://127.0.0.1:4780/api/backups/drive/backup -b cookies.txt -H 'x-csrf-token: …'
```

Then confirm `MediMart Backups` in the Drive account holds a file named
`medimart-backup-YYYYMMDD-HHMMSS-….db` and that the card's _Last upload_ matches.

## 6. Revoking access

- In MediMart: **Google Drive → Disconnect**.
- At Google: <https://myaccount.google.com/permissions> → _MediMart_ → _Remove access_.

Doing either one stops uploads. Neither touches your local backups or the files already in Drive —
delete those yourself if you want them gone.

## 7. Tests

`tests/drive.test.ts` covers authorization (PKCE/state, wrong state, expired state, replay), token
refresh, folder creation, no-overwrite upload, binary-safe multipart bodies, queue-and-retry, offline
failure, checksum verification and restore preparation, using a local HTTP double for Google's
endpoints (`MEDIMART_DRIVE_ENDPOINTS`). Run `npx vitest run tests/drive.test.ts`.

> A real Google account authorization and a real upload can only be verified by you, in the shop,
> with your own client — the sandbox that built this has no Google account. Until you complete that
> round trip, treat the connection as untested on your account.
