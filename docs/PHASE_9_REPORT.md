# Phase 9 — Google Drive backup, complete branding and UI redesign

Branch: `arena/a4ea76c8-medimart` (from `3f58bd6`). Everything below was executed in this
workspace; where a claim could not be verified here, it says so.

---

## 1. What was asked

1. Optional **Google Drive backup** through secure Google authorization — connect/disconnect, backup
   now, automatic backup, restore, dedicated MediMart folder, status/last-backup/progress/errors,
   offline queue, never overwrite, never expose credentials, local/offline unaffected.
2. **Complete branding** with `assets/branding/medimart-bello360.svg` on Android and Windows splash,
   login, dashboard, navigation, loading states, receipts and business documents — logo first thing
   on screen while the app initializes.
3. **Professional redesign of the whole application** (not just login) with one colour scheme taken
   from the MEDIMART / BELLO360 mark, subtle motion, and consistent spacing/typography/icons.
4. **Testing and delivery**: exercise connection, backup, failure, reconnection and restore; check
   the redesigned login/dashboard on desktop and phone widths; verify APK and Windows builds; keep
   features and data intact; commit and merge; report the Google Cloud Console work the owner must do.

## 2. Google Drive backup

### Backend (`apps/api/src/services/drive.ts`, `routes/drive.ts`)

| Concern       | Implementation                                                                                                                                                                                                                                                        |
| ------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Authorization | OAuth 2.0 authorization-code + **PKCE (S256)** and a single-use `state`, 10-minute expiry, one live flow per user (a new flow purges the old one before it is stored).                                                                                                |
| Scope         | `https://www.googleapis.com/auth/drive.file` only — MediMart can touch only files it created.                                                                                                                                                                         |
| Credentials   | OAuth client from `GOOGLE_DRIVE_CLIENT_ID/SECRET` or pasted by an owner. Refresh/access tokens are sealed with **AES-256-GCM** (`v1:` envelope, `MEDIMART_CREDENTIAL_KEY`) and never returned by any endpoint or written to a log.                                    |
| Folder        | One folder, `MediMart Backups`, matched by name + app ownership; created on first upload if absent.                                                                                                                                                                   |
| Upload        | Multipart `files/create` with an `appProperties` marker. A name conflict is **refused and requeued**, never overwritten.                                                                                                                                              |
| Offline       | Snapshot is written locally first, then a row in `drive_backup_queue`; the scheduler retries every 15 minutes and on reconnect. Provider error text is stored verbatim on the row.                                                                                    |
| Restore       | Download → checksum + SQLite integrity verification → staged as a restore request → applied at the **next start**, with a safety copy of the current database.                                                                                                        |
| Disconnect    | Revokes the token at Google, wipes local tokens, keeps every file and every local backup; pending queue rows stay visible.                                                                                                                                            |
| Tests         | `tests/drive.test.ts` drives a local HTTP double for Google (`MEDIMART_DRIVE_ENDPOINTS`): PKCE/state, wrong/expired/replayed state, token refresh, folder creation, no-overwrite, binary-safe multipart, queue and retry, checksum verification, restore preparation. |

Migration **v20** adds `drive_connection`, the `backup_settings` Drive columns and the strict
`drive_backup_queue` table with triggers; `backup_runs` accepts the `google_drive` kind.

### UI (`apps/web/src/features/GoogleDriveBackup.tsx`, mounted on Backup & Sync)

Not-connected and connected states, account/folder/connected/last-upload/uploaded-today strip,
Backup now, Retry queued uploads, Refresh, Disconnect (typed-style confirmation), automatic schedule
(1–168 h), upload queue with per-row status and the exact provider error, live listing of the folder
with Restore per file, and a setup modal that explains the five Console steps, shows the exact
redirect URI the server expects, and warns when `GOOGLE_DRIVE_REDIRECT_URI` is missing.

The OAuth return lands on `/#/backup-sync?drive=connected|denied|expired|signin|failed`. The code is
read once on mount and removed from the address bar, so a reload cannot replay a stale message.

**Nothing in this workspace claims a real Google account is connected.** No Google account is
available to this sandbox; the card, the status endpoint and the tests are honest about that.

## 3. Branding

- `assets/branding/medimart-bello360.svg` is the single source of truth. `components/BrandLogo.tsx`
  renders the same geometry inline (no network request, no broken-image flash) with the official
  palette in `components/brandPalette.ts`; `variant="inverse"` recolours the wordmark for navy
  surfaces.
- **Startup, in order:** `apps/web/index.html` paints the lockup with plain HTML/CSS before any
  script runs → React `SplashScreen` continues it during `initializeRuntime()` → the shell appears.
  Android's launch window (`res/drawable/splash.xml` + `splash_logo.png` at five densities) shows the
  same lockup before the WebView exists. The Windows shell now opens a frameless 520×380 splash
  (`apps/desktop/main.mjs`) as its first window and destroys it on `ready-to-show` or on a load
  failure, so it can never outlive startup.
- **Icons:** Android launcher PNGs (5 densities, square + round), the adaptive-icon foreground and
  background, `apps/web/public/favicon.svg` and the Windows icon set were regenerated from the mark
  (navy→blue field, gold cart swoosh, white cross, green underline) so the launcher, taskbar,
  installer, browser tab and splash show one identity.
- **Surfaces carrying the identity:** sign-in screen (navy story panel, glass chips, lockup),
  sidebar, page headers, printed receipts (A4 and 58/80 mm thermal), Backup & Sync, settings.

## 4. Redesign

The application already had ~10 000 lines of route-specific CSS, including **eight different module
themes**. Rather than rewrite working screens, a token layer (`apps/web/src/theme.css`) was added
**after** the existing stylesheet and given the last word on colour, so behaviour, markup and data
flows are untouched:

- **One palette.** Navy `#0B347B`, blue `#1675D1`, green `#118447`, gold `#F4C542` plus neutrals.
  Legacy variables (`--coral`, `--violet`, `--ocean`, `--teal`, `--amber`, …) are re-pointed at the
  brand, so old surfaces join the scheme instead of fighting it. Each route keeps an accent (navy for
  records, green for pharmacy/verified, gold for advisory) but no longer its own hue.
- **Dashboard.** The hero is a single navy field with one blue→green glow instead of three coloured
  orbs; stat cards use one 3px brand rule instead of six colour bars; the KPI rhythm alternates navy
  and green only; redundant mini-cards were dropped.
- **Components.** Buttons, inputs, tables, cards, modals, badges, tabs, toasts, empty states and the
  sidebar/topbar are all re-specified: 13–18px radii, one shadow scale, 12–15px type, 200–260 ms
  eased transitions, `prefers-reduced-motion` respected.
- **Toasts** moved to bottom-right at 380px so they never cover a page header's primary action.
- **Mobile.** The token layer originally re-applied the desktop sidebar offset after the phone
  media query and shifted every page 264px right; that is now guarded (`max-width: 760px`), header
  actions keep their labels, tabs scroll instead of stacking, and horizontal overflow is **zero** at
  412px on `/`, `/backup-sync`, `/settings`, `/pos` and `/inventory/products` (measured in a real
  browser).

## 5. Verification performed here

| Check                                        | Result                                                                                                                |
| -------------------------------------------- | --------------------------------------------------------------------------------------------------------------------- |
| `npx tsc --noEmit` (root, covers `apps/web`) | clean                                                                                                                 |
| `npm run lint` (whole repo)                  | clean — 0 errors, 0 warnings                                                                                          |
| `npx vitest run`                             | **18 files, 247/247 pass** (drive 10/10, database 20/20, 74 tables)                                                   |
| `npm run build` (API + web)                  | pass — API compiles, web builds, offline shell prepared (22 assets)                                                   |
| `npm run test:production`                    | pass — compiled-server smoke check incl. auth/POS/dispensing boundaries                                               |
| Browser pass (Playwright)                    | login, dashboard, Backup & Sync, products, settings, POS at 1440px and 412px; screenshots reviewed; no console errors |
| Drive card in a real session                 | renders, loads status/queue from the API, setup modal shows the redirect warning, no crashes                          |
| `apps/desktop/main.mjs`                      | syntax-checked; splash window wired; `verify-desktop-package.mjs` now requires `assets/logo.png`                      |

### Not verified here (and not claimed)

- **Real Google authorization and a real upload.** Needs your Google account and client. The flow
  must be completed once by you; until then treat Drive as untested on your account.
- **Android APK / Windows installer artifacts.** Electron and the Android SDK cannot be downloaded in
  this sandbox. The GitHub Actions workflows build both on real runners; `node scripts/build-desktop.mjs`
  fails on an Electron download (TLS), as recorded in earlier phases.
- **Physical phone / target laptop.** Screenshots were taken at phone and desktop viewports in
  Chromium, not on the shop's hardware.

## 6. What you must do

1. Follow [`docs/GOOGLE_DRIVE.md`](GOOGLE_DRIVE.md) §1–§2: create the OAuth client, enable the Drive
   API, add the redirect URI `http://127.0.0.1:4780/api/backups/drive/callback`, and set
   `GOOGLE_DRIVE_CLIENT_ID`, `GOOGLE_DRIVE_CLIENT_SECRET`, `GOOGLE_DRIVE_REDIRECT_URI` and (advised)
   `MEDIMART_CREDENTIAL_KEY` on the shop computer.
2. Connect the shop Google account in **Backup & Sync → Google Drive**, run **Backup now**, and
   confirm the file appears in `MediMart Backups`.
3. Rebuild the phone and desktop packages with your normal CI so they carry the new splash and icons.

## 7. Follow-up fix — "the window failed"

The first delivery had a real defect on Windows, reported after merge:

1. **The packaged app dropped its Drive configuration.** `main.mjs` builds an explicit environment for
   the API child process; none of the four Google variables were copied into it, so a correctly set
   machine environment was invisible and the card reported "no redirect URI set". They are now
   forwarded from the user/machine environment first and `medimart.env` second (`driveEnv()`).
2. **Connect could never finish where it was started.** The shell hands any non-loopback URL to the
   system browser, and that browser has no session cookie, so the callback answered `signin` after a
   successful Google approval. The flow now issues a single-use, SHA-256-stored **handoff ticket**,
   redeemed by a session-less callback against the operator who started it (re-checked for
   `settings.manage` at redemption). The window polls and reports the result itself.
3. A latent bug the new tests exposed: `requireAuth` is an async handler that **throws** instead of
   reporting through `next`, so a nested `try/catch` around it produced an unhandled rejection and a
   request that never settled. The callback now awaits its verdict explicitly (`sessionEstablished`).

Verified after the fix: **249/249 tests** (drive 12/12, including a session-less callback, a callback
with no ticket, a guessed ticket, and a replay) plus a real-browser end-to-end run in which the
consent page finished in a context with **zero cookies** and the app window flipped to Connected on
its own. Also re-verified: `tsc`, `eslint`, `prettier`, API/web build, production smoke check.

## 8. Second follow-up — "it failed again"

The §7 fix was verified in a browser harness, and that harness was wrong in one respect: it simulated
`window.open` succeeding. Two further defects were found once the real shell was considered.

1. **The desktop shell denied every new window.** `setWindowOpenHandler(() => ({ action: 'deny' }))`
   meant the `window.open` used for Google consent opened nothing at all — no tab, no browser, no
   error. Connect looked like a no-op. Web URLs from the page now go to the system browser via
   `shell.openExternal`; everything else is still denied.
2. **The ticket was carried on the redirect URI.** `…/callback?t=…` risks `redirect_uri_mismatch`
   on Google's strict redirect matching. The ticket now travels inside the `state` parameter
   (`<nonce>.<ticket>`), so the URI sent to Google is exactly the registered value, and the token
   exchange repeats that same value. Recovering the ticket from the echoed `state` needs no extra
   round trip and no extra parameter.

Also made honest: the card no longer claims "the tab that just opened" when the window refused it —
it shows the consent address with a copy button, keeps the ticket, and still confirms by itself.

Re-verified: `tsc`, `eslint .`, `prettier`, `npm run build`, `test:production`, **249/249 tests**
(drive 12/12, with the fake Google now asserting the **strict** redirect-URI match that the previous
version would have failed), and a real-browser run in which the popup is deliberately **denied**, the
manual fallback appears, consent completes in a context with **zero cookies**, and the app window
flips to Connected without a reload.
