import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import fs from 'node:fs/promises';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { after, before, describe, it } from 'node:test';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-runtime-test-'));
process.env.MARIMO_DATA_DIR = tmpDir;

const config = await import('./config.js');
const lifecycle = await import('./lifecycle.js');
const runtime = await import('./runtime.js');

before(async () => {
  await runtime.ensureRuntimeDirs();
});

after(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('runtime config sanitization', () => {
  it('defaults and validates runtimeMode, managedModelPath, and onboardingCompleted', () => {
    const defaults = config.sanitizeSettings({});
    assert.equal(defaults.runtimeMode, 'external');
    assert.equal(defaults.managedModelPath, '');
    assert.equal(defaults.onboardingCompleted, false);

    const managed = config.sanitizeSettings({
      runtimeMode: 'managed',
      managedModelPath: '  /tmp/model.gguf  ',
      onboardingCompleted: true
    });
    assert.equal(managed.runtimeMode, 'managed');
    assert.equal(managed.managedModelPath, '/tmp/model.gguf');
    assert.equal(managed.onboardingCompleted, true);

    const invalid = config.sanitizeSettings({
      runtimeMode: 'cloud' as unknown as 'external'
    });
    assert.equal(invalid.runtimeMode, 'external');
  });
});

describe('process lifecycle helpers', () => {
  it('writes, reads, and clears PID files and cleans dead stale entries', async () => {
    const pidFile = path.join(tmpDir, 'test-llama.pid');
    await lifecycle.writePidFile(pidFile, { pid: 999999, port: 18766, binary: 'llama-server' });

    const read = await lifecycle.readPidFile(pidFile);
    assert.ok(read);
    assert.equal(read.pid, 999999);
    assert.equal(read.port, 18766);

    const cleaned = await lifecycle.cleanupStaleLlamaServer(pidFile);
    assert.equal(cleaned.reaped, false);
    assert.equal(await lifecycle.readPidFile(pidFile), null);

    // Never kill ourselves even if our own PID appears in the file.
    await lifecycle.writePidFile(pidFile, { pid: process.pid, port: 18766 });
    const selfCheck = await lifecycle.cleanupStaleLlamaServer(pidFile);
    assert.equal(selfCheck.reaped, false);
    assert.equal(await lifecycle.readPidFile(pidFile), null);
  });

  it('triggers ParentWatchdog immediately when target PID does not exist', () => {
    assert.equal(lifecycle.isPidAlive(process.pid), true);
    let fired = false;
    const wd = new lifecycle.ParentWatchdog(999999, () => {
      fired = true;
    });
    wd.start();
    wd.stop();
    assert.equal(fired, true);
  });
});

describe('managed models, adapters, and resumable GGUF download', () => {
  it('validates GGUF headers, ignores .part files, and registers valid local models', async () => {
    const validFile = path.join(runtime.MODELS_DIR, 'MiniCPM5-test.gguf');
    const partFile = path.join(runtime.MODELS_DIR, 'MiniCPM5-partial.gguf.part');
    const fakeFile = path.join(tmpDir, 'not-a-model.gguf');

    await fs.writeFile(validFile, Buffer.from('GGUF\x03\x00\x00\x00stub'));
    await fs.writeFile(partFile, Buffer.from('GGUFpartial'));
    await fs.writeFile(fakeFile, Buffer.from('NOTGGUF'));

    assert.equal(await runtime.validateGgufMagic(validFile), true);
    assert.equal(await runtime.validateGgufMagic(fakeFile), false);

    const listed = await runtime.listLocalModels();
    assert.deepEqual(
      listed.map((m) => m.name),
      ['MiniCPM5-test.gguf']
    );

    await assert.rejects(() => runtime.registerLocalModel(fakeFile), /valid GGUF/i);

    const externalValid = path.join(tmpDir, 'external-model.gguf');
    await fs.writeFile(externalValid, Buffer.from('GGUF\x03\x00\x00\x00ext'));
    const reg = await runtime.registerLocalModel(externalValid);
    assert.equal(reg.source, 'registered');

    const afterReg = await runtime.listLocalModels();
    assert.equal(afterReg.length, 2);
  });

  it('manages adapter uploads, .manifest.json metadata, safetensors rejection, and deletion', async () => {
    assert.throws(
      () => runtime.sanitizeAdapterFilename('lora.safetensors'),
      /convert_lora_to_gguf\.py/i
    );
    assert.throws(() => runtime.sanitizeAdapterFilename('readme.txt'), /\.gguf/i);

    await assert.rejects(
      () =>
        runtime.saveAdapterFile({
          filename: 'bad.gguf',
          buffer: Buffer.from('NOPE_BYTES')
        }),
      /magic header/i
    );

    const saved = await runtime.saveAdapterFile({
      filename: 'calm-moss.gguf',
      buffer: Buffer.from('GGUF\x03\x00\x00\x00lora'),
      displayName: 'Calm Moss',
      aliases: ['calm', 'moss']
    });
    assert.equal(saved.displayName, 'Calm Moss');
    assert.deepEqual(saved.aliases, ['calm', 'moss']);

    await runtime.updateAdapterMetadata('calm-moss.gguf', {
      displayName: 'Quiet Moss',
      aliases: ['quiet']
    });

    const list = await runtime.listAdaptersWithManifest([saved.path]);
    assert.equal(list.length, 1);
    assert.equal(list[0].displayName, 'Quiet Moss');
    assert.deepEqual(list[0].aliases, ['quiet']);
    assert.equal(list[0].preloaded, true);

    assert.equal(await runtime.deleteAdapterFile('calm-moss.gguf'), true);
    assert.equal((await runtime.listAdaptersWithManifest()).length, 0);
  });

  it('resumes partial .part downloads via HTTP Range and atomically renames on completion', async () => {
    const fullPayload = Buffer.from('GGUF_FULL_CONTENT_0123456789ABCDEF');
    const partialDest = path.join(runtime.MODELS_DIR, 'resumed-test.gguf');
    await fs.writeFile(`${partialDest}.part`, fullPayload.subarray(0, 10));

    let receivedRange: string | undefined;
    const mockServer = http.createServer((req, res) => {
      receivedRange = req.headers.range;
      if (receivedRange === 'bytes=10-') {
        const rest = fullPayload.subarray(10);
        res.writeHead(206, {
          'Content-Type': 'application/octet-stream',
          'Content-Length': String(rest.length),
          'Content-Range': `bytes 10-${fullPayload.length - 1}/${fullPayload.length}`
        });
        res.end(rest);
        return;
      }
      res.writeHead(200, { 'Content-Length': String(fullPayload.length) });
      res.end(fullPayload);
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    try {
      const port = (mockServer.address() as { port: number }).port;
      const phases: string[] = [];
      const savedPath = await runtime.downloadModelToDisk({
        url: `http://127.0.0.1:${port}/resumed-test.gguf`,
        filename: 'resumed-test.gguf',
        provider: 'huggingface',
        signal: new AbortController().signal,
        onProgress: (p) => phases.push(p.phase)
      });

      assert.equal(receivedRange, 'bytes=10-');
      assert.equal(savedPath, partialDest);
      const onDisk = await fs.readFile(partialDest);
      assert.equal(onDisk.equals(fullPayload), true);
      assert.ok(phases.includes('start'));
      assert.ok(phases.includes('done'));
    } finally {
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('does not leak WriteStream error listeners across repeated backpressure drain events', async () => {
    const warnings: string[] = [];
    const onWarning = (w: Error) => {
      warnings.push(`${w.name}: ${w.message}`);
    };
    process.on('warning', onWarning);

    // Send 32 x 64 KB chunks (2 MB total) to force >15 WriteStream drain cycles
    // (Node's default fs.WriteStream highWaterMark is 16 KB).
    const chunkCount = 32;
    const chunkSize = 64 * 1024;
    const chunk = Buffer.alloc(chunkSize, 0x41);
    chunk.write('GGUF', 0, 'ascii');

    const mockServer = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/octet-stream',
        'Content-Length': String(chunkCount * chunkSize)
      });
      let sent = 0;
      const sendNext = () => {
        while (sent < chunkCount) {
          sent += 1;
          if (!res.write(chunk)) {
            res.once('drain', sendNext);
            return;
          }
        }
        res.end();
      };
      sendNext();
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    try {
      const port = (mockServer.address() as { port: number }).port;
      const savedPath = await runtime.downloadModelToDisk({
        url: `http://127.0.0.1:${port}/backpressure-test.gguf`,
        filename: 'backpressure-test.gguf',
        provider: 'huggingface',
        signal: new AbortController().signal,
        onProgress: () => {}
      });
      const stat = await fs.stat(savedPath);
      assert.equal(stat.size, chunkCount * chunkSize);
      assert.equal(
        warnings.some((w) => w.includes('MaxListenersExceededWarning')),
        false,
        `Unexpected warning(s): ${warnings.join('; ')}`
      );
    } finally {
      process.off('warning', onWarning);
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
    }
  });

  it('reports writable data directory and backend info in runEnvCheck', async () => {
    const check = await runtime.runEnvCheck();
    assert.equal(check.dataDirWritable, true);
    assert.ok(check.backend.available.includes('cpu'));
    assert.equal(typeof check.modelCount, 'number');
    assert.ok(check.llamaRelease === null || typeof check.llamaRelease.url === 'string');
  });

  it('resolves official llama.cpp release assets across platforms and backends', () => {
    const macArm = runtime.resolveLlamaReleaseAsset({
      platform: 'darwin',
      arch: 'arm64',
      tag: 'b9371'
    });
    assert.equal(macArm?.asset, 'llama-b9371-bin-macos-arm64.tar.gz');
    assert.equal(macArm?.backend, 'metal');

    const linuxCpu = runtime.resolveLlamaReleaseAsset({
      platform: 'linux',
      arch: 'x64',
      backend: 'cpu',
      tag: 'b9371'
    });
    assert.equal(linuxCpu?.asset, 'llama-b9371-bin-ubuntu-x64.tar.gz');
    assert.equal(linuxCpu?.backend, 'cpu');

    const linuxVulkan = runtime.resolveLlamaReleaseAsset({
      platform: 'linux',
      arch: 'x64',
      backend: 'vulkan',
      tag: 'b9371'
    });
    assert.equal(linuxVulkan?.asset, 'llama-b9371-bin-ubuntu-vulkan-x64.tar.gz');
    assert.equal(linuxVulkan?.backend, 'vulkan');

    const winVulkan = runtime.resolveLlamaReleaseAsset({
      platform: 'win32',
      arch: 'x64',
      backend: 'vulkan',
      tag: 'b9371'
    });
    assert.equal(winVulkan?.asset, 'llama-b9371-bin-win-vulkan-x64.zip');
    assert.equal(winVulkan?.archiveType, 'zip');

    const winArm = runtime.resolveLlamaReleaseAsset({
      platform: 'win32',
      arch: 'arm64',
      tag: 'b9371'
    });
    assert.equal(winArm?.asset, 'llama-b9371-bin-win-cpu-arm64.zip');
    assert.equal(winArm?.backend, 'cpu');
  });

  it('downloads and extracts a llama-server tar.gz archive and detects bundled bin dirs', async () => {
    const stageDir = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-mock-llama-src-'));
    const archivePath = path.join(stageDir, 'mock-llama.tar.gz');
    const innerDir = path.join(stageDir, 'build', 'bin');
    const exeName = process.platform === 'win32' ? 'llama-server.exe' : 'llama-server';

    await fs.mkdir(innerDir, { recursive: true });
    await fs.writeFile(path.join(innerDir, exeName), '#!/bin/sh\necho mock-llama\n', 'utf8');
    await fs.writeFile(path.join(innerDir, 'libggml.so.0'), 'mock-shared-lib', 'utf8');
    await fs.writeFile(path.join(innerDir, 'README.txt'), 'ignored-doc', 'utf8');
    if (process.platform !== 'win32') {
      await fs.chmod(path.join(innerDir, exeName), 0o755);
    }

    await execFileAsync('tar', ['-czf', archivePath, '-C', stageDir, 'build']);
    const archiveBytes = await fs.readFile(archivePath);

    const mockServer = http.createServer((_req, res) => {
      res.writeHead(200, {
        'Content-Type': 'application/gzip',
        'Content-Length': String(archiveBytes.length)
      });
      res.end(archiveBytes);
    });

    await new Promise<void>((resolve) => mockServer.listen(0, '127.0.0.1', resolve));
    const installDir = path.join(tmpDir, 'bundled-bin-test');
    const prevBundled = process.env.MARIMO_BUNDLED_BIN_DIR;
    try {
      const port = (mockServer.address() as { port: number }).port;
      const phases: string[] = [];
      const installed = await runtime.installLlamaServerToBinDir({
        url: `http://127.0.0.1:${port}/mock-llama.tar.gz`,
        archiveType: 'tar.gz',
        destDir: installDir,
        signal: new AbortController().signal,
        onProgress: (p) => phases.push(p.phase)
      });

      assert.equal(installed, path.join(installDir, exeName));
      assert.ok(phases.includes('start'));
      assert.ok(phases.includes('extracting'));
      assert.ok(phases.includes('done'));

      const installedFiles = (await fs.readdir(installDir)).sort();
      assert.deepEqual(installedFiles, ['libggml.so.0', exeName].sort());

      process.env.MARIMO_BUNDLED_BIN_DIR = installDir;
      assert.equal(runtime.detectLlamaServerBinary(), installed);
    } finally {
      if (prevBundled === undefined) delete process.env.MARIMO_BUNDLED_BIN_DIR;
      else process.env.MARIMO_BUNDLED_BIN_DIR = prevBundled;
      await new Promise<void>((resolve) => mockServer.close(() => resolve()));
      await fs.rm(stageDir, { recursive: true, force: true });
    }
  });
});
