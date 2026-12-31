import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import {
  OMNI_MODEL_PACK,
  buildModelFileUrl,
  buildOmniInitPayload,
  buildOmniServerArgs,
  checkModelPack,
  recommendMoeCpuLayers
} from './runtime.js';

describe('MiniCPM-o 5.5 runtime helpers', () => {
  it('defines the complete 10-file GGUF model pack with HF and ModelScope mirrors', () => {
    assert.equal(OMNI_MODEL_PACK.length, 10);
    assert.ok(OMNI_MODEL_PACK.some((f) => f.relPath === 'MiniCPM-o-5_5-Q4_K_M.gguf'));
    assert.ok(OMNI_MODEL_PACK.some((f) => f.relPath === 'vision/MiniCPM-o-5_5-vision-F16.gguf'));
    assert.ok(OMNI_MODEL_PACK.some((f) => f.relPath === 'token2wav-gguf/prompt_cache.gguf'));

    assert.match(buildModelFileUrl('audio/a.gguf', 'huggingface'), /huggingface\.co\/openbmb\/MiniCPM-o-5_5-gguf/);
    assert.match(buildModelFileUrl('audio/a.gguf', 'modelscope'), /modelscope\.cn\/models\/OpenBMB\/MiniCPM-o-5_5-gguf/);
  });

  it('detects missing vs present files in a partial model directory', async () => {
    const tmp = await fs.mkdtemp(path.join(os.tmpdir(), 'marimo-pack-'));
    try {
      const visionDir = path.join(tmp, 'vision');
      await fs.mkdir(visionDir, { recursive: true });
      await fs.writeFile(path.join(visionDir, 'MiniCPM-o-5_5-vision-F16.gguf'), 'ok');

      const status = await checkModelPack(tmp);
      assert.equal(status.complete, false);
      assert.equal(status.presentFiles, 1);
      assert.equal(status.totalFiles, 10);
      assert.equal(status.missingFiles.length, 9);
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });

  it('recommends sensible -ncmoe offloading across GPU tiers', () => {
    const gb = 1024 ** 3;
    assert.equal(recommendMoeCpuLayers({ accel: 'metal', vramBytes: 32 * gb, totalRamBytes: 32 * gb }), 0);
    assert.equal(recommendMoeCpuLayers({ accel: 'cuda', vramBytes: 24 * gb, totalRamBytes: 64 * gb }), 0);
    assert.equal(recommendMoeCpuLayers({ accel: 'cuda', vramBytes: 12 * gb, totalRamBytes: 64 * gb }), 35);
    assert.equal(recommendMoeCpuLayers({ accel: 'cpu', vramBytes: null, totalRamBytes: 32 * gb }), 48);
  });

  it('builds valid llama-omni-server args and omni_init payload', () => {
    const args = buildOmniServerArgs({
      modelPath: '/models/MiniCPM-o-5_5-Q4_K_M.gguf',
      port: 19096,
      moeCpuLayers: 35,
      contextSize: 16384,
      cpuCores: 16
    });
    assert.ok(args.includes('-ncmoe') && args.includes('35'));
    assert.ok(args.includes('--port') && args.includes('19096'));
    assert.ok(args.includes('--no-mmap'));
    assert.equal(args[args.indexOf('-t') + 1], '6');
    assert.equal(args[args.indexOf('-tb') + 1], '10');

    const init = buildOmniInitPayload({ fcMode: false, outputDir: '/tmp/out' });
    assert.equal(init.media_type, 2);
    assert.equal(init.duplex_mode, true);
    assert.equal(init.use_tts, true);
    assert.equal(init.fc_mode, false);
    assert.equal('vision_backend' in init, false);

    const metalInit = buildOmniInitPayload({ fcMode: true, outputDir: '/tmp/out', visionBackend: 'metal' });
    assert.equal(metalInit.vision_backend, 'metal');
  });
});
