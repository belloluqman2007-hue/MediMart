# Phase 4 — Hardware and advanced integration

Branch: `arena/390f6479-medimart`, branched from `6f53b06` (latest merged `main`).

This phase adds the shop's physical equipment to MediMart. It does **not** redesign the application:
every screen, service and migration it introduces is additive, and Phases 1–3 (inventory, sales/POS,
customers, pharmacy, healthcare, purchasing/finance, branches, offline capture, backup/restore)
behave exactly as before. All existing tables, records and endpoints are preserved.

---

## 1. What was inspected first

| Area                     | What the previous phases already provided                                                                      |
| ------------------------ | -------------------------------------------------------------------------------------------------------------- |
| POS and barcode scanning | `GET /api/pos/lookup?code=` matches `products.barcode`/`products.sku`; a cashier scan box and a camera scanner |
| Receipts                 | `ReceiptDocument` with 80 mm thermal and A4 layouts, `window.print()`, receipt page and sale detail            |
| Products                 | Unique partial index on `products.barcode`; `products.edit` permission; product form barcode field             |
| Database                 | WAL + `synchronous=FULL` + `foreign_keys`, serialized transactions, checksummed additive migrations (v1–v18)   |
| Permissions and audit    | 89 capability codes, seven seeded roles, append-only `audit_logs`                                              |
| Backup / restore         | `VACUUM INTO` verified snapshots and a two-step restore                                                        |
| Desktop / Android        | Electron shell around the same server, Capacitor shell with an encrypted offline outbox                        |

Phase 4 therefore **reuses** those mechanisms rather than replacing them: the same POS, the same
receipt component, the same migration runner, the same permission and audit services.

---

## 2. Barcode scanner, generator and labels

**Supported hardware.** Any USB or Bluetooth barcode scanner that acts as a keyboard ("HID
keyboard wedge"). No driver or vendor SDK is needed. A scanner types the code and presses Enter,
which the POS scan box already handles; the code path was extended so a second source is consulted.

**What was added**

- **Migration 19, `product_barcodes`.** An additional scannable code per product, with its
  symbology and provenance (internal / supplier / manual). The catalogue column
  `products.barcode` remains the primary code the POS has always used, and database triggers keep
  the primary assignment row in step with it — including a backfill of the existing catalogue.
- **Duplicate prevention at three layers.** Check digit and symbology validation before writing
  (`BARCODE_INVALID`); an explicit conflict message naming the product that already holds the code
  (`BARCODE_IN_USE`); and the `UNIQUE COLLATE NOCASE` index on `product_barcodes.code` plus the
  existing unique index on `products.barcode`, which is what actually makes a race impossible. A
  trigger refuses `UPDATE`, so a shelf label can never silently change which product it means.
- **Generation.** `POST /api/hardware/barcodes/:productId/generate` builds a valid EAN-13 with the
  reserved in-store `20` prefix, sequences it in the existing `receipt_counters` table, checks for a
  free number, and promotes it to the primary code when the product had none.
- **Lookup.** `GET /api/pos/barcode-lookup?code=` resolves any assigned code (needs `pos.access`,
  not the hardware configuration permission). The POS now falls back to it, so a generated shelf
  label rings up the right product.
- **Printing.** The symbols are encoded in the browser by hand-written, unit-tested encoders for
  EAN-13, UPC-A, EAN-8 and Code 128 (`apps/web/src/lib/barcode.ts`) and rendered as SVG sized in
  millimetres. No third-party barcode service and no network call. A numeric code whose check digit
  is wrong is refused rather than printed as a symbol a scanner would read differently.

**Handling hidden or unlabelled products.** The lookup response states whether a code matched the
catalogue or an additional assignment, and the POS shows a plain message when nothing matches
instead of inventing a product.

---

## 3. Receipt printers

**Supported hardware.** Any printer the operating system can drive: USB/Bluetooth/serial thermal
receipt printers (58 mm and 80 mm rolls) and ordinary A4 printers, local or shared. MediMart does
not implement a printer driver; it drives the OS print dialog, which is what makes this work on
Windows, Linux, Android and macOS without a vendor SDK.

**What was added**

- **Printer profiles** (`printer_profiles`, migration 19) — name, paper class, roll width, and a
  partial unique index so exactly one default exists per paper class.
- **Receipt configuration** — stored in `application_settings` and validated by
  `receiptPreferencesSchema`: thermal vs A4, 58/80 mm, copies (1–3), and which sections print
  (header, business details, cashier, payment breakdown, reversal record), plus
  `autoPrintAfterSale`.
- **Test printing.** A test slip is rendered with the same receipt component and print path, and
  the print is recorded, so a shop can prove a new printer was configured.
- **Printing a sale** — the completed-sale dialog now prints through the configured profile and
  records a `print_jobs` row. A print job is honest evidence of what was _sent_: `status` is
  `printed` (the dialog opened) or `failed` (the browser refused). It never claims paper emerged.
- **Receipt contents.** Business name, address, phone and email; receipt number; date and time;
  customer; who served; every item with quantity, unit price and amount; subtotal, discounts, grand
  total; the payment breakdown; tendered, applied, change and outstanding balance; reversal records.
  This is the existing `ReceiptDocument`, unchanged in content.
- **Offline printing.** The receipt is rendered and printed entirely in the browser from the sale
  the POS already holds, so a reprint works while the server is briefly unreachable. The print
  record is best-effort and says so rather than blocking the print.

The print stylesheet gained explicit `print-thermal-58`, `print-thermal-80` and `print-a4` profiles,
because `window.print()` has no paper-size argument.

---

## 4. Multiple monitors

**Supported arrangement.** A shop computer with two (or more) extended displays — one operator
screen at the till, one owner/manager dashboard, a customer-facing view, or a stock/shelf board —
plus any phone or tablet on the same network.

**What was added**

- **`workstations`** (migration 19): a name, in-app path, role (`pos`, `dashboard`, `customer`,
  `floor`), mode (`operator` / `display`), and `UNIQUE (installation_key, role)` so the same screen
  cannot register twice. The browser installation key persists in local storage.
- **A heartbeat** so a display tab can announce itself. It updates `last_seen_at` only — it can
  never grant a write capability.
- **The duplicate-transaction guarantee is architectural, not a UI promise.** An `operator` screen
  holds the signed-in cashier's session; a `display` screen is read-only. Every write goes through
  one API, one SQLite connection and one serialized transaction, and every sale carries an
  `operationId` that the server uses to collapse a repeated submit. Two screens therefore cannot
  create two sales for one payment.
- **Open screen** launches the configured path in a separate window with `noopener`; it is a normal
  tab on the same application and reads the same live data.

---

## 5. CCTV integration

**Supported hardware.** A standard four-camera wired DVR/NVR kit (Hikvision, Dahua, CP Plus and
similar), viewed on the recorder's own monitor and/or the vendor's Android app. Up to 64 channels
may be registered; four is the default that was tested.

**What was added**

- **`cctv_systems`, `cctv_cameras`** (migration 19): the recorder's name, manufacturer, viewing
  method, address on the shop network, **clock offset**, and **retention days**. Cameras are
  channels on that recorder; two cameras cannot share a channel.
- **Sale → footage linkage.** `POST /api/cctv/sales/:saleId/footage` returns, for each camera, the
  recorder-clock window to look at (sale time − 30 s to + 90 s, shifted by
  `clockOffsetSeconds`), the retention expiry (with an explicit "likely overwritten" flag once it
  has passed), and a quotable reference such as `CCTV-20261212-MM-20261212-0004`.
- **UI.** The sale record now has a **Find in CCTV** action with the same information. The dialog
  states plainly that MediMart does not store or stream the video; it only tells an authorized
  person where to look.
- **Access protection.** `cctv.view`, `cctv.manage` and `cctv.audit` are separate capabilities.
  Cashiers have none of them; managers may view but not re-point the recorder's clock. Every
  footage request writes an append-only `cctv_access_logs` row (user, sale, reason, request id), and
  the access ledger is readable only with `cctv.audit`.

**Honest limitation.** No video is recorded, proxied, reported, downloaded or stored, and no DVR
vendor API is integrated. The recorder's clock cannot be read automatically; the offset is entered
by the shop and applied to MediMart's timestamps.

---

## 6. Power backup

**Supported equipment.** Any inverter/battery/solar installation that keeps the shop computer
running, plus a phone that can capture sales offline when it does not.

**What protects the data (already present, now documented and surfaced)**

1. **WAL + `synchronous=FULL`** on every adapter — a committed transaction is on disk before the API
   responds, and an interrupted write leaves a WAL that SQLite replays on the next open.
2. **One serialized connection with `BEGIN IMMEDIATE`** for every write — a sale's stock, payments
   and receipt number commit together or not at all; there is no half-sale.
3. **`busy_timeout`** so a backup or second process waits rather than forcing a partial read.
4. **Verified backups** (`VACUUM INTO`, re-opened and checksummed) for recovery after a real loss.

**What was added**

- **A clean-exit marker** written by the API entry point. On start, a marker left as `running`
  means the previous run died — journaled as an `unclean_startup` power event. The marker is
  replaced with `clean` and the WAL checkpointed (`wal_checkpoint(TRUNCATE)`) on a graceful stop.
- **`power_events`** (migration 19), append-only, plus `GET/PUT /api/power`,
  `POST /api/power/integrity-check` (`PRAGMA integrity_check`, journaled) and a battery-low notice.
- **Configuration record**: inverter VA, battery Ah, solar W, measured runtime, surge protection,
  staff safe-shutdown advice and the graceful-shutdown wait.
- **Live safety status**: the pragmas the running connection actually has, last clean exit, and the
  count of unclean startups — read from the database, not claimed in a document.
- **UI** under Hardware → Power backup, plus the existing Android outbox that keeps a sale on the
  phone when the shop computer is off.

**Honest limitation.** No UPS or inverter brand is integrated or monitored; nothing detects mains
failure in software. Mid-transaction interruption is survivable, not invisible — that is what the
journal is for.

---

## 7. Migration 19

`hardware_barcodes_printers_workstations_cctv_and_power` in
`packages/database/src/migrations-phase4.ts`. Purely additive:

- new tables `product_barcodes`, `printer_profiles`, `print_jobs`, `workstations`, `cctv_systems`,
  `cctv_cameras`, `cctv_access_logs`, `power_events`;
- a backfill of the existing catalogue into `product_barcodes` (primary code only);
- append-only triggers on `print_jobs`, `cctv_access_logs` and `power_events`, an immutability
  trigger on `product_barcodes`, and triggers keeping the primary assignment in step with
  `products.barcode`. Significantly, the mirroring is **two single-statement triggers with disjoint
  `WHEN` conditions**, not one trigger with two statements: Android's `execSQL` runs only the first
  statement of a string, so a multi-statement body silently works on Node and fails on a phone. The
  first attempt of this migration shipped exactly that bug, the Android CI job caught it on an
  emulator, and `tests/database.test.ts` now asserts that no trigger in the whole plan has a
  multi-statement body;
- seven capabilities with fixed ids, granted through `INSERT OR IGNORE` so nothing is re-granted or
  escalated on an existing database.

Migrations v1–v18 are untouched; their checksums still verify. The table count rises from 64 to 72;
the schema version is 19.

---

## 8. Tests

| Suite                         | What it pins                                                                                                                                                                                                                                                                                                                                               |
| ----------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `tests/hardware.test.ts`      | 15 API tests: check-digit validation, assignment and duplicate refusal, generation, immutability and audit, cashier boundaries, printing preferences/profiles/jobs, workstation registration and heartbeat, four-camera CCTV registration, clock correction, retention warning, append-only access log, power pragmas, integrity check and role boundaries |
| `tests/web-hardware.test.ts`  | 15 tests: published EAN/UPC check digits, module counts, guard patterns, Code 128 fallback, millimetre geometry, contract defaults, role grant shape, and that the new pages/routes/POS wiring exist                                                                                                                                                       |
| `tests/database.test.ts`      | Updated table inventory (72) and the extended outbox exclusion list                                                                                                                                                                                                                                                                                        |
| `tests/e2e/workspace.spec.ts` | 24 navigation entries; all 22 browser journeys still pass                                                                                                                                                                                                                                                                                                  |

Full results: **237 unit/integration tests in 17 files**, **24 Playwright journeys**, `typecheck`,
`eslint`, `prettier --check`, both builds, and the compiled-server production smoke test.

---

## 9. Known limitations (stated, not hidden)

- A print job records what was **sent** to the OS print dialog; it cannot confirm paper came out.
- Barcode label printing is a browser print; label stock dimensions are the shop's responsibility.
- No ESC/POS direct-to-network printing and no cash-drawer kick command.
- No DVR vendor API integration, no video recording, storage or streaming.
- The CCTV clock offset is entered manually; the recorder clock is not read.
- Workstation rows describe expected screens; disabling one does not end a browser session (that is
  an explicit device/session revocation, as in Phase 6).
- No physical scanner, thermal printer, second monitor, DVR or inverter was available in this
  environment. The integrations were tested through their software contracts and browser journeys,
  not against hardware.
- The Android emulator job does exercise the migration on a real SQLite build; that is how the
  multi-statement trigger bug above was found and fixed.
