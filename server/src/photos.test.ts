import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-photos-test-'));
process.env.MARIMO_DATA_DIR = tmpDir;

const memory = await import('./memory.js');
const photos = await import('./photos.js');

const SAMPLE_JPEG_B64 = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]).toString('base64');
const SAMPLE_PNG_B64 = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d]).toString('base64');

before(async () => {
  await memory.ensureDataDir();
});

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('photos helper', () => {
  it('formats timestamps and slugifies labels safely', () => {
    const dt = new Date(2026, 11, 29, 8, 5, 3);
    assert.equal(photos.formatPhotoTimestamp(dt), '2026-12-29_080503');
    assert.equal(photos.slugifyPhotoLabel('Whiteboard / Sprint #4!'), 'whiteboard-sprint-4');
    assert.equal(photos.slugifyPhotoLabel('   '), '');
  });

  it('saves JPEG with slug, avoids filename collisions, and logs to today daily note', async () => {
    const fixedDate = new Date(2026, 11, 29, 9, 10, 11);
    const first = await photos.savePhotoFromBase64(`data:image/jpeg;base64,${SAMPLE_JPEG_B64}`, {
      label: 'My Receipt',
      note: 'Coffee shop total',
      date: fixedDate
    });
    assert.equal(first.filename, '2026-12-29_091011-my-receipt.jpg');
    assert.equal(first.file, 'photos/2026-12-29_091011-my-receipt.jpg');
    assert.equal(first.contentType, 'image/jpeg');
    assert.ok(first.noteFile?.startsWith('notes/'));

    const stat = await fs.stat(first.fullPath);
    assert.equal(stat.size, first.bytes);

    const noteContent = await memory.readMemoryFile(first.noteFile!);
    assert.match(noteContent, /Saved photo: photos\/2026-12-29_091011-my-receipt\.jpg — Coffee shop total/);

    const second = await photos.savePhotoFromBase64(SAMPLE_JPEG_B64, {
      label: 'My Receipt',
      saveNote: false,
      date: fixedDate
    });
    assert.equal(second.filename, '2026-12-29_091011-my-receipt-2.jpg');
    assert.equal(second.noteFile, undefined);
  });

  it('detects PNG bytes and rejects non-image payloads', async () => {
    const png = await photos.savePhotoFromBase64(SAMPLE_PNG_B64, {
      label: 'diagram',
      saveNote: false,
      date: new Date(2026, 11, 29, 9, 10, 12)
    });
    assert.equal(png.contentType, 'image/png');
    assert.ok(png.filename.endsWith('.png'));

    await assert.rejects(
      () => photos.savePhotoFromBase64(Buffer.from('not an image').toString('base64')),
      /Unsupported image format/
    );
    await assert.rejects(
      () => photos.savePhotoFromBase64('***invalid***'),
      /Invalid base64/
    );
  });

  it('blocks path traversal in resolveSafePhotoPath', () => {
    assert.throws(() => photos.resolveSafePhotoPath('../MEMORY.md'));
    assert.throws(() => photos.resolveSafePhotoPath('sub/pic.jpg'));
    assert.throws(() => photos.resolveSafePhotoPath('evil.html'));
    const resolved = photos.resolveSafePhotoPath('2026-12-29_091011.jpg');
    assert.equal(resolved, path.join(tmpDir, 'photos', '2026-12-29_091011.jpg'));
  });

  it('lists saved photos newest-first with safe URLs', async () => {
    const listed = await photos.listSavedPhotos(10);
    assert.ok(listed.length >= 2);
    assert.match(listed[0]!.url, /^\/api\/photos\//);
    assert.ok(listed[0]!.filename.localeCompare(listed[1]!.filename) >= 0);
  });
});
