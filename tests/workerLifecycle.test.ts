import assert from 'node:assert/strict';
import { describe, it } from 'node:test';
import { setTimeout as delay } from 'node:timers/promises';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { WorkerIdleController } from '../src/main/workerLifecycle.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { withGpuRuntimeEnv } from '../src/main/asr/llamaServerBackend.ts';
// @ts-ignore Node --experimental-strip-types requires explicit .ts extension
import { resolveCrispGpuCliArgs } from '../src/main/asr/crispAsrBackend.ts';

describe('WorkerIdleController', () => {
  it('prewarms on markActive, stays warm during back-to-back dictation, and unloads after idle timeout', async () => {
    let prewarms = 0;
    let unloads = 0;
    const ctrl = new WorkerIdleController({
      idleUnloadMs: 60,
      prewarm: () => {
        prewarms++;
      },
      unload: () => {
        unloads++;
      },
    });

    try {
      ctrl.markActive();
      assert.equal(prewarms, 1);
      assert.equal(ctrl.isActive(), true);
      assert.equal(ctrl.hasPendingUnload(), false);

      // Finish first dictation -> schedules idle unload
      ctrl.markIdle();
      assert.equal(ctrl.isActive(), false);
      assert.equal(ctrl.hasPendingUnload(), true);

      // Start second dictation before timeout expires -> cancels unload and keeps workers hot
      await delay(25);
      ctrl.markActive();
      assert.equal(prewarms, 2);
      assert.equal(ctrl.hasPendingUnload(), false);

      await delay(50);
      assert.equal(unloads, 0);

      // Finish second dictation and let idle timeout expire -> unloads workers
      ctrl.markIdle();
      await delay(90);
      assert.equal(unloads, 1);
      assert.equal(ctrl.hasPendingUnload(), false);
    } finally {
      ctrl.dispose();
    }
  });

  it('does not unload after dispose', async () => {
    let unloads = 0;
    const ctrl = new WorkerIdleController({
      idleUnloadMs: 30,
      prewarm: () => {},
      unload: () => {
        unloads++;
      },
    });
    ctrl.markIdle();
    ctrl.dispose();
    await delay(60);
    assert.equal(unloads, 0);
  });
});

describe('GPU memory runtime defaults', () => {
  it('sets CUDA_MODULE_LOADING=LAZY unless explicitly overridden', () => {
    const defaultEnv = withGpuRuntimeEnv('/opt/soto/llama-server', {});
    assert.equal(defaultEnv.CUDA_MODULE_LOADING, 'LAZY');

    const customEnv = withGpuRuntimeEnv('/opt/soto/llama-server', {
      CUDA_MODULE_LOADING: 'EAGER',
    });
    assert.equal(customEnv.CUDA_MODULE_LOADING, 'EAGER');
  });

  it('caps CrispASR host threads to 2 when running on GPU', () => {
    const vulkanRes = resolveCrispGpuCliArgs({
      id: 'Vulkan1',
      description: 'NVIDIA GeForce RTX 4050 Laptop GPU',
      vendor: 'nvidia',
      isDiscrete: true,
    });
    assert.deepEqual(vulkanRes.cliArgs, ['--gpu-backend', 'vulkan', '-dev', '1', '-t', '2']);
    assert.equal(vulkanRes.useGpuEnv, false);

    const cudaRes = resolveCrispGpuCliArgs({
      id: 'CUDA0',
      description: 'NVIDIA GeForce RTX 4050 Laptop GPU',
      vendor: 'nvidia',
      isDiscrete: true,
    });
    assert.deepEqual(cudaRes.cliArgs, ['--gpu-backend', 'cuda', '-dev', '0', '-t', '2']);
    assert.equal(cudaRes.useGpuEnv, true);
  });
});
