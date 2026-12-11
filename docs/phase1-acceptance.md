# MediMart Phase 1 acceptance and gap record

**Scope:** Existing inventory foundation was retained and extended; existing CSV capability remains. No new Phase 2 work was started. This record distinguishes verified functionality from outstanding requirements rather than treating the whole request as complete.

## Existing functionality verified (no duplicate implementation)

- Product create/edit, search/filter, dosage form/strength/pack size, barcode/SKU, configurable categories and units, integer conversions, per-unit conversion pricing, low stock and expiry filters were already present.
- Category/subcategory create/edit/delete and safeguards, supplier/batch records, stock ledger, authorized adjustments, stock reconciliation, FEFO sale allocation, expiry configuration, and actual batch-cost COGS/valuation were already implemented.
- CSV import/export existed before the XLSX work and remains supported.

## Added or corrected for Phase 1

| Scenario                                                                                              | Result   | Executed evidence                                                                                                                                                                                                                                              |
| ----------------------------------------------------------------------------------------------------- | -------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| XLSX preview, apply, formula-safe cells, re-import, duplicate protection, optional updates            | **PASS** | `tests/inventory.test.ts`: server-parsed workbook import/export test plus bulk import tests. XLSX all-products and category-filtered exports include `Products`, `Inventory`, and `Batches` sheets.                                                            |
| Invalid/oversized workbook handling and unknown category/unit references                              | **PASS** | XLSX integration tests reject malformed/duplicate headings and 5,001 rows (HTTP 413 `IMPORT_ROW_LIMIT`); unknown explicit category/unit are reported as errors and create no product.                                                                          |
| CSV export → existing parser preview; preserve CSV                                                    | **PASS** | `tests/inventory.test.ts`: “exports filtered CSV that the existing CSV parser can preview again”.                                                                                                                                                              |
| Separate system-generated batch ID and manufacturer lot number                                        | **PASS** | Schema v15 backfills unique `MMB-<UUID>` values; receiving assigns one; API/UI/XLSX expose system identifier separately from the manufacturer lot. Inventory integration test asserts both values are distinct.                                                |
| Batch creation/edit, unique manufacturer lot protection, movement/quantity/cost history preservation  | **PASS** | `tests/inventory.test.ts`: batch creation and metadata-edit checks verify generated ID remains stable, stock/cost are unchanged, and stale edits conflict. Batch metadata is edited through authorized API/UI; quantity/cost changes remain ledger operations. |
| Product archive safeguards                                                                            | **PASS** | Product DELETE is a soft archive. Inventory test confirms stock-on-hand is blocked and batch/movement rows remain after zero-stock archive.                                                                                                                    |
| FEFO, expiry prevention, carton/pack/tablet conversions, different batch costs and actual-cost profit | **PASS** | Existing `tests/sales.test.ts`, `tests/inventory.test.ts`, and `tests/valuation.test.ts` cover expired stock exclusion, FEFO allocation, integer conversion, distinct costs, batch-derived COGS and gross profit.                                              |
| Migration-v15 record preservation                                                                     | **PASS** | `tests/database.test.ts` creates populated v13 customer/sale/product/batch records, migrates through v14 and v15, verifies all pre-existing business rows unchanged, and asserts the v15 system identifier backfill.                                           |
| Best-selling and slow-moving dashboard lists                                                          | **PASS** | Added 30-day sales/stock calculations and UI. Regression test creates a sale and verifies best-seller revenue/units and zero-sale in-stock slow mover.                                                                                                         |

## Verification evidence

- Final `npm run check` — **PASS**: typecheck, lint, all 186 tests across 13 files, API/web production builds, and production smoke checks.
- Focused checks also passed: `tests/inventory.test.ts` (58/58), `tests/database.test.ts` (19/19), plus focused batch edit, product archive, dashboard movement, and v15 migration-preservation tests.
- An earlier full run intermittently failed the existing backup-retention test (`tests/backup.test.ts`, expected 2 files but found 4); the final full suite passed including backup retention. Build warnings include the existing large web chunk and ineffective dynamic import.
- `npm audit --omit=dev` found zero production vulnerabilities. Full audit reports one moderate `glob` and one high `tar` development-tree finding.

## Migration, data and dependencies

- Added schema migration **v15**, `generated_batch_identifiers`, adding `product_batches.system_batch_identifier`, backfilling existing rows from their stable record UUID, enforcing uniqueness, and assigning identifiers to legacy inserts with a trigger. Existing manufacturer batch values, batch quantities/costs, products, sales, customers, settings and movement history are not rewritten.
- No new table was added. Import uses existing `products`, `product_import_runs` and audit paths; product archive sets existing `products.deleted_at`; batch activity remains in existing `product_batches`, `stock_movements`, and `stock_adjustments`.
- Spreadsheet dependencies: API `@e965/xlsx` 0.20.3 and `multer`; root `@types/multer`. `exceljs` was removed. Root overrides pin `minimatch` 11.0.12 and `cross-spawn` 7.1.2.

## Requirements still outstanding / limitations

1. **Wholesale price tier is not implemented.** Product retail price and proportional unit conversion pricing exist, but there is no separate wholesale catalog price or retail/wholesale checkout selection. Do not treat pricing as complete.
2. Product images are not implemented because this checkout has no existing product-image storage/upload architecture to extend.
3. The checks are automated integration/database tests and production smoke checks, not a live user-operated browser acceptance or test against a production database.
4. Full development dependency audit still has moderate `glob` and high `tar` findings; production-only audit is clean.
5. No open PR was found and no merge has been attempted. Ask which PR/branch the user means before merging; do not merge to an inferred target.
