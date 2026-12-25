#!/usr/bin/env node
/**
 * Download the official ggml-org/llama.cpp prebuilt llama-server binary and its
 * sibling runtime shared libraries for this host (or a specified target).
 *
 * Defaults to staging into src-tauri/resources/llama-bin/ for Tauri bundling.
 * Pass --to-data to install into data/bin/ for local `npm run dev` use.
 *
 * Usage:
 *   node scripts/fetch-llama-server.mjs
 *   node scripts/fetch-llama-server.mjs --to-data
 *   node scripts/fetch-llama-server.mjs --backend cpu|vulkan|auto --tag b9371 --out /custom/dir
 */

import { execFile } from 'node:child_process';
import fssync from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

const DEFAULT_TAG = process.env.MARIMO_LLAMA_RELEASE || 'b9371';

function parseArgs(argv) {
  const opts = {
    tag: DEFAULT_TAG,
    backend: 'auto',
    target: '',
    outDir: '',
    toData: false
  };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--to-data') {
      opts.toData = true;
    } else if (arg === '--tag' && argv[i + 1]) {
      opts.tag = argv[++i];
    } else if (arg === '--backend' && argv[i + 1]) {
      opts.backend = argv[++i];
    } else if (arg === '--target' && argv[i + 1]) {
      opts.target = argv[++i];
    } else if (arg === '--out' && argv[i + 1]) {
      opts.outDir = argv[++i];
    } else if (arg === '--help' || arg === '-h') {
      console.log(`Usage: node scripts/fetch-llama-server.mjs [options]

Options:
  --to-data              Install into data/bin/ instead of src-tauri/resources/llama-bin/
  --out <dir>            Custom output directory
  --tag <release>        llama.cpp release tag (default: ${DEFAULT_TAG})
  --backend <mode>       auto | cpu | vulkan (default: auto)
  --target <plat-arch>   Override target (darwin-arm64, darwin-x64, linux-x64, linux-arm64, win32-x64, win32-arm64)
`);
      process.exit(0);
    }
  }
  return opts;
}

function hasVulkanRuntime(plat, arch) {
  if (plat === 'linux') {
    const candidates = [
      '/usr/lib/x86_64-linux-gnu/libvulkan.so.1',
      '/usr/lib/aarch64-linux-gnu/libvulkan.so.1',
      '/usr/lib64/libvulkan.so.1',
      '/usr/lib/libvulkan.so.1'
    ];
    return candidates.some((p) => fssync.existsSync(p));
  }
  if (plat === 'win32' && arch === 'x64') {
    const sysRoot = process.env.SystemRoot || 'C:\\Windows';
    return fssync.existsSync(path.join(sysRoot, 'System32', 'vulkan-1.dll'));
  }
  return false;
}

function resolveAsset(plat, arch, backend, tag) {
  const baseUrl = `https://github.com/ggml-org/llama.cpp/releases/download/${encodeURIComponent(tag)}`;
  if (plat === 'darwin' && arch === 'arm64') {
    const asset = `llama-${tag}-bin-macos-arm64.tar.gz`;
    return { asset, url: `${baseUrl}/${asset}`, archiveType: 'tar.gz', exeName: 'llama-server' };
  }
  if (plat === 'darwin' && arch === 'x64') {
    const asset = `llama-${tag}-bin-macos-x64.tar.gz`;
    return { asset, url: `${baseUrl}/${asset}`, archiveType: 'tar.gz', exeName: 'llama-server' };
  }
  if (plat === 'linux' && (arch === 'x64' || arch === 'arm64')) {
    const useVulkan = backend === 'vulkan' || (backend === 'auto' && hasVulkanRuntime(plat, arch));
    const asset = useVulkan
      ? `llama-${tag}-bin-ubuntu-vulkan-${arch}.tar.gz`
      : `llama-${tag}-bin-ubuntu-${arch}.tar.gz`;
    return { asset, url: `${baseUrl}/${asset}`, archiveType: 'tar.gz', exeName: 'llama-server' };
  }
  if (plat === 'win32' && arch === 'x64') {
    const useVulkan = backend === 'vulkan' || (backend === 'auto' && hasVulkanRuntime(plat, arch));
    const asset = useVulkan
      ? `llama-${tag}-bin-win-vulkan-x64.zip`
      : `llama-${tag}-bin-win-cpu-x64.zip`;
    return { asset, url: `${baseUrl}/${asset}`, archiveType: 'zip', exeName: 'llama-server.exe' };
  }
  if (plat === 'win32' && arch === 'arm64') {
    const asset = `llama-${tag}-bin-win-cpu-arm64.zip`;
    return { asset, url: `${baseUrl}/${asset}`, archiveType: 'zip', exeName: 'llama-server.exe' };
  }
  throw new Error(`Unsupported target: ${plat}-${arch}`);
}

async function findFileRecursive(rootDir, filename) {
  const entries = await fs.readdir(rootDir, { withFileTypes: true });
  for (const entry of entries) {
    const full = path.join(rootDir, entry.name);
    if (entry.isFile() && entry.name === filename) return full;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      const found = await findFileRecursive(path.join(rootDir, entry.name), filename);
      if (found) return found;
    }
  }
  return null;
}

function isRuntimeCompanionFile(name, exeName) {
  if (name === exeName) return true;
  const lower = name.toLowerCase();
  return (
    lower.endsWith('.dll') ||
    lower.endsWith('.dylib') ||
    lower.endsWith('.so') ||
    lower.includes('.so.') ||
    lower.endsWith('.metal') ||
    lower.endsWith('.msl')
  );
}

async function extractArchive(archivePath, archiveType, extractDir) {
  if (archiveType === 'tar.gz') {
    await execFileAsync('tar', ['-xzf', archivePath, '-C', extractDir]);
    return;
  }
  if (process.platform === 'win32') {
    try {
      await execFileAsync('tar', ['-xf', archivePath, '-C', extractDir]);
      return;
    } catch {
      await execFileAsync('powershell.exe', [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        `Expand-Archive -LiteralPath '${archivePath.replace(/'/g, "''")}' -DestinationPath '${extractDir.replace(/'/g, "''")}' -Force`
      ]);
      return;
    }
  }
  await execFileAsync('unzip', ['-o', archivePath, '-d', extractDir]);
}

async function main() {
  const opts = parseArgs(process.argv.slice(2));
  let plat = process.platform;
  let arch = process.arch;
  if (opts.target) {
    const [tPlat, tArch] = opts.target.split('-');
    if (!tPlat || !tArch) {
      throw new Error(`Invalid --target "${opts.target}". Expected <platform>-<arch>.`);
    }
    plat = tPlat;
    arch = tArch;
  }

  const outDir = opts.outDir
    ? path.resolve(opts.outDir)
    : opts.toData
      ? path.join(REPO_ROOT, 'data', 'bin')
      : path.join(REPO_ROOT, 'src-tauri', 'resources', 'llama-bin');

  const { asset, url, archiveType, exeName } = resolveAsset(plat, arch, opts.backend, opts.tag);
  console.log(`Fetching official llama.cpp ${opts.tag}: ${asset}`);
  console.log(`  URL: ${url}`);
  console.log(`  Destination: ${outDir}`);

  const tmpRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-fetch-llama-'));
  const archivePath = path.join(tmpRoot, asset);
  const extractDir = path.join(tmpRoot, 'extract');
  await fs.mkdir(extractDir, { recursive: true });

  try {
    const resp = await fetch(url, {
      headers: { 'User-Agent': 'My-Marimo/0.4' },
      redirect: 'follow'
    });
    if (!resp.ok || !resp.body) {
      throw new Error(`Download failed with HTTP ${resp.status}`);
    }

    const total = Number(resp.headers.get('content-length') ?? 0);
    let done = 0;
    const ws = fssync.createWriteStream(archivePath);
    const body = Readable.fromWeb(resp.body);
    let lastLog = 0;

    for await (const chunk of body) {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
      if (!ws.write(buf)) {
        await new Promise((resolve, reject) => {
          const cleanup = () => {
            ws.off('drain', onDrain);
            ws.off('error', onError);
          };
          const onDrain = () => {
            cleanup();
            resolve();
          };
          const onError = (err) => {
            cleanup();
            reject(err);
          };
          ws.once('drain', onDrain);
          ws.once('error', onError);
        });
      }
      done += buf.length;
      const now = Date.now();
      if (now - lastLog >= 500) {
        lastLog = now;
        const pct = total > 0 ? ` (${Math.round((done / total) * 100)}%)` : '';
        process.stdout.write(`\r  Downloaded ${(done / (1024 * 1024)).toFixed(1)} MB${pct}   `);
      }
    }
    await new Promise((resolve, reject) => ws.end((err) => (err ? reject(err) : resolve())));
    process.stdout.write('\n');

    console.log('Extracting archive...');
    await extractArchive(archivePath, archiveType, extractDir);

    const foundBinary = await findFileRecursive(extractDir, exeName);
    if (!foundBinary) {
      throw new Error(`Could not find ${exeName} inside ${asset}`);
    }

    await fs.mkdir(outDir, { recursive: true });
    const srcDir = path.dirname(foundBinary);
    const entries = await fs.readdir(srcDir, { withFileTypes: true });
    let copied = 0;

    for (const entry of entries) {
      if (!isRuntimeCompanionFile(entry.name, exeName)) continue;
      const src = path.join(srcDir, entry.name);
      const dst = path.join(outDir, entry.name);
      if (entry.isSymbolicLink()) {
        const target = await fs.readlink(src);
        await fs.rm(dst, { force: true });
        await fs.symlink(target, dst);
        copied += 1;
      } else if (entry.isFile()) {
        await fs.copyFile(src, dst);
        if (plat !== 'win32' && entry.name === exeName) {
          await fs.chmod(dst, 0o755);
        }
        copied += 1;
      }
    }

    const installed = path.join(outDir, exeName);
    console.log(`Done! Installed ${copied} runtime file(s) -> ${installed}`);
  } finally {
    await fs.rm(tmpRoot, { recursive: true, force: true }).catch(() => {});
  }
}

main().catch((err) => {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
});
