import { execFile } from 'node:child_process';
import { readdir, readFile, stat, statfs } from 'node:fs/promises';
import { basename, delimiter, isAbsolute, resolve, sep } from 'node:path';
import { promisify } from 'node:util';
import { ApiError } from '../errors';

/**
 * Removable-drive detection for USB backups.
 *
 * The one rule this module exists to enforce: a "USB backup" either lands on a
 * removable drive or it fails loudly. A relative path, a stale path, or a folder
 * on the computer's own disk is never silently accepted — that is how a shop
 * ends up believing a drive has a backup it does not have.
 *
 * `MEDIMART_USB_REMOVABLE_ROOTS` overrides detection entirely (tests, sandboxes,
 * NAS-style targets the operator explicitly trusts). Every other environment uses
 * the platform scan below; a scan that fails yields an empty list, never a guess.
 */

export type UsbDrive = {
  /** Normalized mount root, unique per drive. */
  id: string;
  /** Absolute mount root — the destination must live inside it. */
  path: string;
  /** Volume label (or the mount folder's name when the OS gives no label). */
  label: string;
  freeBytes: number;
  totalBytes: number;
  /** Where the entry came from: 'env' override or the platform scanner. */
  source: 'env' | 'linux' | 'windows' | 'darwin';
};

const execFileAsync = promisify(execFile);

function human(bytes: number): string {
  if (bytes >= 1024 ** 3) return `${(bytes / 1024 ** 3).toFixed(1)} GB`;
  if (bytes >= 1024 ** 2) return `${Math.round(bytes / 1024 ** 2)} MB`;
  return `${Math.max(1, Math.round(bytes / 1024))} KB`;
}

/** Operator/test override: colon- or comma-separated absolute roots. */
export function envRemovableRoots(): string[] {
  const raw = process.env.MEDIMART_USB_REMOVABLE_ROOTS;
  if (!raw?.trim()) return [];
  return raw
    .split(delimiter)
    .flatMap((part) => part.split(','))
    .map((part) => part.trim())
    .filter(Boolean);
}

async function driveFromRoot(path: string, source: UsbDrive['source']): Promise<UsbDrive | null> {
  try {
    const info = await stat(path);
    if (!info.isDirectory()) return null;
    const fsStat = await statfs(path);
    const resolved = resolve(path);
    return {
      id: resolved,
      path: resolved,
      label: basename(resolved) || resolved,
      freeBytes: Number(fsStat.bavail) * Number(fsStat.bsize),
      totalBytes: Number(fsStat.blocks) * Number(fsStat.bsize),
      source,
    };
  } catch {
    return null;
  }
}

/** Linux: mounts under the usual removable-media roots whose block device reports removable=1. */
async function linuxDrives(): Promise<UsbDrive[]> {
  let mounts: string;
  try {
    mounts = await readFile('/proc/mounts', 'utf8');
  } catch {
    return [];
  }
  const roots = new Set<string>();
  for (const line of mounts.split('\n')) {
    const [device = '', mountPoint = ''] = line.split(/\s+/);
    if (!device.startsWith('/dev/') || !mountPoint) continue;
    const onRemovableRoot = /^\/(media|run\/media|mnt)\//.test(mountPoint);
    if (!onRemovableRoot) continue;
    // /dev/sdb1 → sdb, /dev/nvme0n1p2 → nvme0n1, /dev/mmcblk0p1 → mmcblk0
    const disk =
      /nvme\d+n\d+|mmcblk\d+/.exec(device)?.[0] ??
      /^\/dev\/([a-z]+)\d*$/.exec(device)?.[1] ??
      null;
    let removable = false;
    if (disk) {
      try {
        const flag = await readFile(`/sys/block/${disk}/removable`, 'utf8');
        removable = flag.trim() === '1';
      } catch {
        removable = false;
      }
    }
    // A mount under /media or /run/media that we cannot attribute still counts:
    // desktop environments create those exactly for inserted removable media.
    if (removable || /^\/(media|run\/media)\//.test(mountPoint)) roots.add(mountPoint);
  }
  const drives: UsbDrive[] = [];
  for (const root of [...roots].sort()) {
    const drive = await driveFromRoot(root, 'linux');
    if (drive) drives.push(drive);
  }
  return drives;
}

/** Windows: DriveType=2 (removable) logical disks, read through PowerShell. */
async function windowsDrives(): Promise<UsbDrive[]> {
  const script =
    'Get-CimInstance Win32_LogicalDisk -Filter "DriveType=2" | ForEach-Object { "$($_.DeviceID)|$($_.VolumeName)|$($_.FreeSpace)|$($_.Size)" }';
  try {
    const { stdout } = await execFileAsync(
      'powershell.exe',
      ['-NoProfile', '-NonInteractive', '-Command', script],
      { timeout: 5000, windowsHide: true },
    );
    const drives: UsbDrive[] = [];
    for (const line of stdout.split('\n')) {
      const [device = '', label = '', free = '', size = ''] = line.trim().split('|');
      if (!/^[A-Za-z]:$/.test(device)) continue;
      const path = `${device}\\`;
      const root = path.replace(/[\\/]+$/, '') + sep;
      drives.push({
        id: root.toLowerCase(),
        path: root,
        label: label.trim() || device,
        freeBytes: Number(free) || 0,
        totalBytes: Number(size) || 0,
        source: 'windows',
      });
    }
    return drives;
  } catch {
    return [];
  }
}

/** macOS: everything mounted under /Volumes except the boot volume's aliases. */
async function darwinDrives(): Promise<UsbDrive[]> {
  try {
    const entries = await readdir('/Volumes');
    const drives: UsbDrive[] = [];
    for (const entry of entries) {
      if (entry.startsWith('.') || entry.startsWith('Macintosh HD')) continue;
      const drive = await driveFromRoot(`/Volumes/${entry}`, 'darwin');
      if (drive) drives.push(drive);
    }
    return drives;
  } catch {
    return [];
  }
}

/** Detected removable drives. Never throws: "no drives" is a normal, reportable state. */
export async function listRemovableDrives(): Promise<UsbDrive[]> {
  const roots = envRemovableRoots();
  if (roots.length) {
    const drives: UsbDrive[] = [];
    for (const root of roots) {
      const drive = await driveFromRoot(root, 'env');
      if (drive) drives.push(drive);
    }
    return drives;
  }
  try {
    if (process.platform === 'win32') return await windowsDrives();
    if (process.platform === 'darwin') return await darwinDrives();
    return await linuxDrives();
  } catch {
    return [];
  }
}

function normalizeForCompare(path: string): string {
  const resolved = resolve(path).replace(/[\\/]+$/, '') || sep;
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

/**
 * The destination must be absolute and inside one of the detected removable
 * drives. Throws the exact reason the UI needs to show; returns the drive the
 * backup will land on (for free-space reporting).
 */
export function assertUsbDestination(directory: string, drives: UsbDrive[]): UsbDrive {
  const requested = directory.trim();
  if (!requested)
    throw new ApiError(
      400,
      'USB_DIRECTORY_REQUIRED',
      'Choose the USB drive folder before starting a USB backup.',
    );
  if (!isAbsolute(requested))
    throw new ApiError(
      400,
      'USB_PATH_ABSOLUTE_REQUIRED',
      'The USB folder must be a full path (for example E:\\MediMart-backups) so the backup can never land on this computer by mistake.',
    );
  const target = normalizeForCompare(requested);
  const drive = drives.find((candidate) => {
    const root = normalizeForCompare(candidate.path);
    return target === root || target.startsWith(root.endsWith(sep) ? root : `${root}${sep}`);
  });
  if (!drive) {
    if (drives.length === 0)
      throw new ApiError(
        409,
        'USB_DRIVE_NOT_FOUND',
        'No removable drive is detected. Plug the drive in, wait a moment, and try again.',
      );
    throw new ApiError(
      400,
      'USB_DESTINATION_NOT_REMOVABLE',
      'That folder is on this computer, not on a removable drive. Pick a folder on the USB drive.',
    );
  }
  return drive;
}

/** Free space at a path (bytes available to an unprivileged writer). */
export async function freeSpace(path: string): Promise<{ freeBytes: number; totalBytes: number }> {
  const fsStat = await statfs(path);
  return {
    freeBytes: Number(fsStat.bavail) * Number(fsStat.bsize),
    totalBytes: Number(fsStat.blocks) * Number(fsStat.bsize),
  };
}

/**
 * Refuse before writing rather than filling the drive mid-copy: a backup that
 * runs out of space leaves a truncated file and a false sense of safety.
 */
export function assertEnoughSpace(drive: UsbDrive, neededBytes: number): void {
  if (drive.freeBytes >= neededBytes) return;
  throw new ApiError(
    409,
    'USB_INSUFFICIENT_SPACE',
    `The ${drive.label || 'drive'} has ${human(drive.freeBytes)} free, but this backup needs about ${human(neededBytes)}. Free up space or use a larger drive.`,
  );
}
