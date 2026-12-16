import { tmpdir } from 'node:os';
import { delimiter } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { ApiError } from '../apps/api/src/errors';
import {
  assertEnoughSpace,
  assertUsbDestination,
  envRemovableRoots,
  listRemovableDrives,
  type UsbDrive,
} from '../apps/api/src/services/usbdrives';

/**
 * USB destination rules, unit-tested against the exact decisions createUsbBackup makes:
 * a relative path, a folder that is not on a removable drive, or a drive without room
 * must each fail with their own code before a single byte is written.
 */

const usbDrive = (over: Partial<UsbDrive> = {}): UsbDrive => ({
  id: '/media/usb',
  path: '/media/usb',
  label: 'USB',
  freeBytes: 10 * 1024 ** 3,
  totalBytes: 32 * 1024 ** 3,
  source: 'linux',
  ...over,
});

function expectApiError(run: () => unknown, code: string): ApiError {
  try {
    run();
  } catch (error) {
    expect(error, String(error)).toBeInstanceOf(ApiError);
    expect((error as ApiError).code).toBe(code);
    return error as ApiError;
  }
  throw new Error(`expected ${code}, but nothing was thrown`);
}

describe('USB destination rules', () => {
  const originalRoots = process.env.MEDIMART_USB_REMOVABLE_ROOTS;
  afterEach(() => {
    if (originalRoots === undefined) delete process.env.MEDIMART_USB_REMOVABLE_ROOTS;
    else process.env.MEDIMART_USB_REMOVABLE_ROOTS = originalRoots;
  });

  it('refuses an empty or relative destination before anything is written', () => {
    expectApiError(() => assertUsbDestination('   ', [usbDrive()]), 'USB_DIRECTORY_REQUIRED');
    expectApiError(
      () => assertUsbDestination('MediMart-backups', [usbDrive()]),
      'USB_PATH_ABSOLUTE_REQUIRED',
    );
    // The path that would resolve against the server's working directory — the PC itself.
    expectApiError(
      () => assertUsbDestination('./usb/backups', [usbDrive()]),
      'USB_PATH_ABSOLUTE_REQUIRED',
    );
  });

  it('accepts only paths inside a detected removable drive, with separator boundaries', () => {
    const drive = usbDrive();
    expect(assertUsbDestination('/media/usb/MediMart-backups', [drive])).toEqual(drive);
    expect(assertUsbDestination('/media/usb', [drive])).toEqual(drive);
    // /media/usb2 is a different mount that merely shares the prefix.
    expectApiError(
      () => assertUsbDestination('/media/usb2/MediMart', [drive]),
      'USB_DESTINATION_NOT_REMOVABLE',
    );
    expectApiError(
      () => assertUsbDestination('/home/user/MediMart-backups', [drive]),
      'USB_DESTINATION_NOT_REMOVABLE',
    );
  });

  it('reports a missing drive when no removable drive is detected at all', () => {
    expectApiError(() => assertUsbDestination('/media/usb/MediMart', []), 'USB_DRIVE_NOT_FOUND');
  });

  it('refuses a backup that would not fit, quoting both sizes', () => {
    const small = usbDrive({ freeBytes: 5 * 1024 * 1024, label: 'STICK' });
    const error = expectApiError(
      () => assertEnoughSpace(small, 64 * 1024 * 1024),
      'USB_INSUFFICIENT_SPACE',
    );
    expect(error.message).toContain('STICK');
    expect(error.message).toContain('5 MB');
    // Exactly enough space is enough.
    expect(() => assertEnoughSpace(small, 5 * 1024 * 1024)).not.toThrow();
    expect(() => assertEnoughSpace(usbDrive(), 1024)).not.toThrow();
  });

  it('honours the removable-root override for tests and sandboxes', async () => {
    // Platform path delimiter: ':' on POSIX, ';' on Windows.
    process.env.MEDIMART_USB_REMOVABLE_ROOTS = [tmpdir(), '/second/root'].join(delimiter);
    expect(envRemovableRoots()).toEqual([tmpdir(), '/second/root']);
    const drives = await listRemovableDrives();
    expect(drives).toHaveLength(1); // tmpdir exists, /second/root does not
    expect(drives[0]!.path).toBe(tmpdir());
    expect(drives[0]!.source).toBe('env');
    expect(drives[0]!.freeBytes).toBeGreaterThan(0);

    delete process.env.MEDIMART_USB_REMOVABLE_ROOTS;
    expect(envRemovableRoots()).toEqual([]);
  });

  it('never throws from detection: no drives is a reportable state', async () => {
    delete process.env.MEDIMART_USB_REMOVABLE_ROOTS;
    await expect(listRemovableDrives()).resolves.toBeInstanceOf(Array);
  });
});
