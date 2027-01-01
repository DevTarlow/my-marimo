#!/usr/bin/env node
/**
 * Cross-platform helper to install or build `llama-omni-server` for My Marimo.
 *
 * Checks existing installations (including PATH) first; otherwise clones and
 * builds `tc-mb/llama.cpp-omni` from source into `data/bin/llama-omni-server`
 * (with CUDA on Linux when `nvcc` is present, or Metal on macOS).
 */
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

const ROOT = process.cwd();
const DATA_DIR = process.env.MARIMO_DATA_DIR
  ? path.resolve(process.env.MARIMO_DATA_DIR)
  : path.join(ROOT, 'data');
const BIN_DIR = path.join(DATA_DIR, 'bin');
const EXE_NAME = process.platform === 'win32' ? 'llama-omni-server.exe' : 'llama-omni-server';
const TARGET_BIN = path.join(BIN_DIR, EXE_NAME);
const REPO_URL = 'https://github.com/tc-mb/llama.cpp-omni.git';
const SRC_DIR = path.join(DATA_DIR, 'src', 'llama.cpp-omni');

function hasCommand(cmd) {
  const probe = spawnSync(process.platform === 'win32' ? 'where' : 'which', [cmd], {
    stdio: 'ignore'
  });
  return probe.status === 0;
}

function isExecutableFile(filePath) {
  try {
    const stat = fs.statSync(filePath);
    if (!stat.isFile()) return false;
    if (process.platform !== 'win32') {
      fs.accessSync(filePath, fs.constants.X_OK);
    }
    return true;
  } catch {
    return false;
  }
}

function findOnPath(name) {
  const pathVar = process.env.PATH ?? '';
  for (const dir of pathVar.split(path.delimiter)) {
    if (!dir) continue;
    const candidate = path.join(dir, name);
    if (isExecutableFile(candidate)) return candidate;
  }
  return null;
}

function findExisting() {
  const candidates = [
    process.env.MARIMO_LLAMA_OMNI_BIN,
    TARGET_BIN,
    path.join(os.homedir(), 'llama.cpp-omni', 'build', 'bin', EXE_NAME),
    '/usr/local/bin/llama-omni-server',
    '/opt/homebrew/bin/llama-omni-server'
  ].filter(Boolean);
  return candidates.find((p) => isExecutableFile(p)) || findOnPath(EXE_NAME);
}

function buildToolHint() {
  if (process.platform === 'darwin') {
    return 'Install Xcode Command Line Tools (xcode-select --install) and cmake (brew install cmake).';
  }
  if (process.platform === 'win32') {
    return 'Install Git, CMake, and Visual Studio C++ Build Tools (run from a Developer Command Prompt).';
  }
  return 'Install git, cmake, build-essential (g++/make), or ninja-build using your package manager.';
}

function main() {
  const force = process.argv.includes('--force');
  const existing = findExisting();
  if (existing && !force) {
    console.log(`[fetch:omni] Found existing llama-omni-server at: ${existing}`);
    console.log('[fetch:omni] Pass --force to rebuild from source.');
    return;
  }

  for (const tool of ['git', 'cmake']) {
    if (!hasCommand(tool)) {
      console.error(`[fetch:omni] Missing required tool: ${tool}. ${buildToolHint()}`);
      process.exit(1);
    }
  }

  const compilers = process.platform === 'win32' ? ['cl', 'g++', 'clang++'] : ['c++', 'g++', 'clang++'];
  if (!compilers.some((cmd) => hasCommand(cmd))) {
    console.error(`[fetch:omni] Missing a C++ compiler (${compilers.join(', ')}). ${buildToolHint()}`);
    process.exit(1);
  }

  if (process.platform !== 'win32' && !hasCommand('make') && !hasCommand('ninja')) {
    console.error(`[fetch:omni] Missing a build tool (make or ninja). ${buildToolHint()}`);
    process.exit(1);
  }

  fs.mkdirSync(path.dirname(SRC_DIR), { recursive: true });
  if (!fs.existsSync(path.join(SRC_DIR, '.git'))) {
    console.log(`[fetch:omni] Cloning ${REPO_URL}...`);
    execFileSync('git', ['clone', '--depth', '1', REPO_URL, SRC_DIR], { stdio: 'inherit' });
  } else {
    console.log('[fetch:omni] Updating existing llama.cpp-omni checkout...');
    execFileSync('git', ['-C', SRC_DIR, 'pull', '--ff-only'], { stdio: 'inherit' });
  }

  const cmakeArgs = ['-B', path.join(SRC_DIR, 'build'), '-S', SRC_DIR, '-DCMAKE_BUILD_TYPE=Release'];
  if (process.platform !== 'darwin' && hasCommand('nvcc')) {
    console.log('[fetch:omni] CUDA toolkit detected — enabling -DGGML_CUDA=ON');
    cmakeArgs.push('-DGGML_CUDA=ON');
  } else if (process.platform === 'darwin') {
    console.log('[fetch:omni] macOS detected — Metal backend enabled by default.');
  } else {
    console.log('[fetch:omni] No CUDA toolkit detected — building CPU backend.');
  }

  execFileSync('cmake', cmakeArgs, { stdio: 'inherit' });
  execFileSync(
    'cmake',
    ['--build', path.join(SRC_DIR, 'build'), '--config', 'Release', '--target', 'llama-omni-server', '-j'],
    { stdio: 'inherit' }
  );

  const builtBin = path.join(SRC_DIR, 'build', 'bin', EXE_NAME);
  if (!fs.existsSync(builtBin)) {
    console.error(`[fetch:omni] Build finished but binary was not found at ${builtBin}`);
    process.exit(1);
  }

  fs.mkdirSync(BIN_DIR, { recursive: true });
  fs.copyFileSync(builtBin, TARGET_BIN);
  if (process.platform !== 'win32') {
    fs.chmodSync(TARGET_BIN, 0o755);
  }
  console.log(`[fetch:omni] Installed llama-omni-server to ${TARGET_BIN}`);
}

main();
