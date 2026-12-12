import type { ReceiptPreferences } from '@medimart/shared';

/**
 * Browser-side printing helpers.
 *
 * Every print goes through the operating system's own print dialog (`window.print()`), which is why
 * a USB or Bluetooth thermal printer, or a shared A4 printer, works with no driver code in MediMart.
 * The trade-off is honest: the browser can tell us the dialog was opened, never that paper came out.
 * Callers record a print job with that meaning (`sent to printer`), and the API stores it as
 * evidence of what was requested, not proof of delivery.
 *
 * The CSS class on `<html>` selects the print stylesheet: `print-thermal-58`, `print-thermal-80` or
 * `print-a4`. It is applied only for the duration of the dialog.
 */

export type PrintOutcome = 'sent' | 'blocked';

export function printClassFor(preferences: ReceiptPreferences): string {
  if (preferences.printerKind === 'a4') return 'print-a4';
  return preferences.thermalWidthMm === 58 ? 'print-thermal-58' : 'print-thermal-80';
}

/**
 * Open the print dialog with the right paper profile applied. `before` lets the caller mount the
 * document that should be printed (the receipt modal already shows it, so most callers pass
 * nothing). Resolves with `'blocked'` when the browser refused the dialog — the only failure a web
 * page can actually observe.
 */
export async function printWithPreferences(
  preferences: ReceiptPreferences,
  before?: () => Promise<void> | void,
): Promise<PrintOutcome> {
  if (before) await before();
  const root = document.documentElement;
  const className = printClassFor(preferences);
  const previous = root.className;
  // A copy count > 1 is honoured by the print stylesheet repeating the sheet, because
  // `window.print()` has no copies argument.
  root.dataset.printCopies = String(preferences.copies);
  root.classList.add(className);
  try {
    // A frame boundary lets the browser lay out the sheet before the dialog snapshots it.
    await new Promise<void>((resolve) => requestAnimationFrame(() => resolve()));
    window.print();
    return 'sent';
  } catch {
    return 'blocked';
  } finally {
    root.className = previous;
    delete root.dataset.printCopies;
  }
}

/**
 * Whether the browser exposes the printer list. Chromium-based desktop browsers do; a mobile
 * WebView usually does not, and the settings screen says so instead of implying the list is empty.
 */
export function printerEnumerationSupported(): boolean {
  return (
    typeof navigator !== 'undefined' &&
    'userAgent' in navigator &&
    !/Android|iPhone/i.test(navigator.userAgent)
  );
}

/** An installation key for a display screen, stable across reloads on this browser only. */
export function installationKey(): string {
  const key = 'medimart.workstation-key';
  try {
    const existing = window.localStorage.getItem(key);
    if (existing && /^[a-zA-Z0-9-]{8,64}$/.test(existing)) return existing;
    const created = crypto.randomUUID();
    window.localStorage.setItem(key, created);
    return created;
  } catch {
    // Private mode with storage disabled: a per-session key still identifies this tab's screen.
    return crypto.randomUUID();
  }
}
