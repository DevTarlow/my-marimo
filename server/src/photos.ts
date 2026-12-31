import crypto from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { PHOTOS_DIR } from './config.js';
import { appendDailyNote } from './memory.js';

export const MAX_PHOTO_BYTES = 10 * 1024 * 1024;
const SAFE_PHOTO_FILENAME_RE = /^[a-zA-Z0-9][a-zA-Z0-9_.-]*\.(jpg|jpeg|png)$/;

export function formatPhotoTimestamp(date = new Date()): string {
  const year = date.getFullYear();
  const month = String(date.getMonth() + 1).padStart(2, '0');
  const day = String(date.getDate()).padStart(2, '0');
  const hours = String(date.getHours()).padStart(2, '0');
  const minutes = String(date.getMinutes()).padStart(2, '0');
  const seconds = String(date.getSeconds()).padStart(2, '0');
  return `${year}-${month}-${day}_${hours}${minutes}${seconds}`;
}

export function slugifyPhotoLabel(label?: string): string {
  if (!label) return '';
  return label
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 40)
    .replace(/-+$/g, '');
}

function detectImageExtension(buf: Buffer): 'jpg' | 'png' | null {
  if (buf.length >= 3 && buf[0] === 0xff && buf[1] === 0xd8 && buf[2] === 0xff) {
    return 'jpg';
  }
  if (
    buf.length >= 8 &&
    buf[0] === 0x89 &&
    buf[1] === 0x50 &&
    buf[2] === 0x4e &&
    buf[3] === 0x47 &&
    buf[4] === 0x0d &&
    buf[5] === 0x0a &&
    buf[6] === 0x1a &&
    buf[7] === 0x0a
  ) {
    return 'png';
  }
  return null;
}

export function resolveSafePhotoPath(filename: string): string {
  const trimmed = filename.trim();
  if (!trimmed || path.basename(trimmed) !== trimmed || !SAFE_PHOTO_FILENAME_RE.test(trimmed)) {
    throw new Error(`Invalid photo filename: ${filename}`);
  }
  return path.join(PHOTOS_DIR, trimmed);
}

export interface SavedPhotoListItem {
  filename: string;
  file: string;
  url: string;
  sizeBytes: number;
  modifiedAt: string;
}

export async function listSavedPhotos(limit = 40): Promise<SavedPhotoListItem[]> {
  let entries: string[];
  try {
    entries = await fs.readdir(PHOTOS_DIR);
  } catch {
    return [];
  }

  const safeNames = entries
    .filter((name) => SAFE_PHOTO_FILENAME_RE.test(name))
    .sort((a, b) => b.localeCompare(a))
    .slice(0, Math.max(1, Math.min(200, limit)));

  const items: SavedPhotoListItem[] = [];
  for (const filename of safeNames) {
    try {
      const stat = await fs.stat(path.join(PHOTOS_DIR, filename));
      if (!stat.isFile()) continue;
      items.push({
        filename,
        file: `photos/${filename}`,
        url: `/api/photos/${encodeURIComponent(filename)}`,
        sizeBytes: stat.size,
        modifiedAt: stat.mtime.toISOString()
      });
    } catch {
      // ignore missing/unreadable entries
    }
  }
  return items;
}

export interface SavePhotoOptions {
  label?: string;
  note?: string;
  saveNote?: boolean;
  date?: Date;
}

export interface SavedPhotoResult {
  filename: string;
  file: string;
  fullPath: string;
  bytes: number;
  contentType: 'image/jpeg' | 'image/png';
  noteFile?: string;
}

export async function savePhotoFromBase64(
  base64Data: string,
  options: SavePhotoOptions = {}
): Promise<SavedPhotoResult> {
  const stripped = base64Data
    .trim()
    .replace(/^data:image\/(?:jpeg|jpg|png);base64,/i, '')
    .replace(/\s+/g, '');

  if (!stripped || !/^[A-Za-z0-9+/]+={0,2}$/.test(stripped)) {
    throw new Error('Invalid base64 image payload.');
  }

  const buffer = Buffer.from(stripped, 'base64');
  if (buffer.length === 0) {
    throw new Error('Empty image payload.');
  }
  if (buffer.length > MAX_PHOTO_BYTES) {
    throw new Error(`Image exceeds ${Math.round(MAX_PHOTO_BYTES / (1024 * 1024))} MB limit.`);
  }

  const ext = detectImageExtension(buffer);
  if (!ext) {
    throw new Error('Unsupported image format; expected JPEG or PNG.');
  }

  await fs.mkdir(PHOTOS_DIR, { recursive: true });

  const ts = formatPhotoTimestamp(options.date ?? new Date());
  const slug = slugifyPhotoLabel(options.label);
  const stem = slug ? `${ts}-${slug}` : ts;

  let filename = `${stem}.${ext}`;
  let fullPath = path.join(PHOTOS_DIR, filename);
  for (let suffix = 2; suffix < 100; suffix += 1) {
    try {
      await fs.access(fullPath);
      filename = `${stem}-${suffix}.${ext}`;
      fullPath = path.join(PHOTOS_DIR, filename);
    } catch {
      break;
    }
  }

  const tmpPath = `${fullPath}.${crypto.randomUUID()}.tmp`;
  await fs.writeFile(tmpPath, buffer);
  await fs.rename(tmpPath, fullPath);

  const file = `photos/${filename}`;
  let noteFile: string | undefined;
  const shouldLogNote = options.saveNote ?? true;
  if (shouldLogNote) {
    const caption = options.note?.trim() || options.label?.trim();
    const noteText = caption ? `Saved photo: ${file} — ${caption}` : `Saved photo: ${file}`;
    const savedNote = await appendDailyNote(noteText);
    noteFile = savedNote.file;
  }

  return {
    filename,
    file,
    fullPath,
    bytes: buffer.length,
    contentType: ext === 'png' ? 'image/png' : 'image/jpeg',
    ...(noteFile ? { noteFile } : {})
  };
}
