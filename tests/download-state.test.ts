import assert from 'node:assert/strict';
import test from 'node:test';

import {
  needsInProgressUpdate,
  resolveOwnedDownloadBinding,
} from '../src/download/download-binding';
import type { DownloadIndexEntry, GalleryRecordsMap } from '../src/storage';
import { computeFailedIndices, computeMissingIndices } from '../src/download/helpers';
import { countRangeProgress } from '../src/popup/lib/progress';
import { pruneArchivedSuccesses } from '../src/storage/compact-gallery-record';
import { normalizeSuccessfulImageLimit } from '../src/utils/constant';

const ownerMap: Record<string, DownloadIndexEntry> = {
  '42': {
    index: 7,
    galleryUrl: 'gallery-a',
    taskId: 'task-a',
    total: 10,
  },
};

const records = (taskId: string): GalleryRecordsMap => ({
  'gallery-a': {
    galleryUrl: 'gallery-a',
    galleryName: 'A',
    galleryId: '1',
    downloadPath: 'A',
    total: 10,
    images: {
      '7': {
        index: 7,
        sourceUrl: 'https://example.test/7.jpg',
        taskId,
        state: 'in_progress',
        updatedAt: 1,
      },
    },
    createdAt: 1,
    updatedAt: 1,
  },
});

test('晚到终态只依赖持久化 owner，不依赖已清除或已切换的活动任务', () => {
  const binding = resolveOwnedDownloadBinding(42, ownerMap, records('task-a'));

  assert.equal(binding?.entry.galleryUrl, 'gallery-a');
  assert.equal(binding?.taskId, 'task-a');
  assert.equal(binding?.needsBind, true);
});

test('旧任务事件不能覆盖同一图片的新任务记录', () => {
  assert.equal(resolveOwnedDownloadBinding(42, ownerMap, records('task-b')), null);
});

test('批次开始即可进入下载中，解析出直链后仍会补写 sourceUrl', () => {
  const image = records('task-a')['gallery-a'].images['7'];
  image.state = 'queued';
  image.sourceUrl = '';
  assert.equal(needsInProgressUpdate(image, 'task-a'), true);

  image.state = 'in_progress';
  assert.equal(needsInProgressUpdate(image, 'task-a'), false);
  assert.equal(needsInProgressUpdate(image, 'task-a', 'https://example.test/7.jpg'), true);
});

test('下载 owner hint 必须持久化完成后才能继续启动 Chrome 下载', async () => {
  let releaseStorageWrite = () => undefined;
  let notifyStorageWriteStarted = () => undefined;
  const storageWriteStarted = new Promise<void>((resolve) => {
    notifyStorageWriteStarted = resolve;
  });
  const storageWriteGate = new Promise<void>((resolve) => {
    releaseStorageWrite = resolve;
  });

  const passiveStorageArea = {
    get: async () => ({}),
    set: async () => undefined,
    onChanged: { addListener: () => undefined },
  };
  globalThis.chrome = {
    storage: {
      local: passiveStorageArea,
      sync: passiveStorageArea,
      session: {
        get: async () => ({}),
        set: async () => {
          notifyStorageWriteStarted();
          await storageWriteGate;
        },
        onChanged: { addListener: () => undefined },
      },
    },
  } as unknown as typeof chrome;

  const { enqueuePendingDownloadFilename } = await import('../src/download/download-filename');
  let persisted = false;
  const enqueue = enqueuePendingDownloadFilename('https://example.test/7.jpg', {
    downloadPath: 'A',
    index: 7,
    total: 10,
    ext: 'jpg',
    sourceUrl: 'https://example.test/7.jpg',
    taskId: 'task-a',
    galleryUrl: 'gallery-a',
  }).then(() => {
    persisted = true;
  });

  await storageWriteStarted;
  assert.equal(persisted, false);

  releaseStorageWrite();
  await enqueue;
  assert.equal(persisted, true);
});

test('当前任务成功页和失败页的详情在清理时保持完整', () => {
  const map = records('task-a');
  const gallery = map['gallery-a'];
  gallery.images['7'] = { ...gallery.images['7'], state: 'complete', filename: 'A/7.jpg' };
  gallery.images['8'] = {
    index: 8,
    state: 'interrupted',
    sourceUrl: 'https://example.test/8.jpg',
    error: 'network',
    taskId: 'task-a',
    updatedAt: 2,
  };

  assert.equal(pruneArchivedSuccesses(map, 0, 'gallery-a'), map);
  assert.equal(countRangeProgress(gallery, 7, 8, 'task-a').completeCount, 1);
  assert.deepEqual(computeFailedIndices(gallery, 7, 8, { taskId: 'task-a' }), [8]);

  const archive = pruneArchivedSuccesses(map, 0)['gallery-a'];
  assert.deepEqual(archive.images['8'], gallery.images['8']);
  assert.equal(archive.images['7'], undefined);
  assert.deepEqual(archive.archivedCompleteRanges, [[7, 7]]);
  assert.equal(countRangeProgress(archive, 7, 8).completeCount, 1);
  assert.equal(countRangeProgress(archive, 7, 8, 'task-b').completeCount, 0);
  assert.deepEqual(computeMissingIndices(archive, 7, 8), [8]);

  archive.images['7'] = { ...gallery.images['7'], state: 'interrupted', taskId: 'task-b' };
  assert.deepEqual(computeMissingIndices(archive, 7, 8), [7, 8]);
});

test('全局优先保留最近的成功图片详情并合并已归档页码', () => {
  const map = records('task-a');
  const gallery = map['gallery-a'];
  gallery.archivedCompleteRanges = [[5, 6]];
  gallery.images['7'] = { ...gallery.images['7'], state: 'complete' };
  map['gallery-b'] = {
    ...gallery,
    galleryUrl: 'gallery-b',
    archivedCompleteRanges: undefined,
    images: { '7': { ...gallery.images['7'], updatedAt: 2 } },
  };
  const archive = pruneArchivedSuccesses(map, 1);
  assert.deepEqual(archive['gallery-a'].archivedCompleteRanges, [[5, 7]]);
  assert.deepEqual(archive['gallery-a'].images, {});
  assert.equal(archive['gallery-b'], map['gallery-b']);
  assert.equal(pruneArchivedSuccesses(archive, 1), archive);
});

test('成功图片保留上限兼容旧设置并允许 0', () => {
  assert.equal(normalizeSuccessfulImageLimit(undefined), 1000);
  assert.equal(normalizeSuccessfulImageLimit(-1), 1000);
  assert.equal(normalizeSuccessfulImageLimit(2.5), 1000);
  assert.equal(normalizeSuccessfulImageLimit(0), 0);
  assert.equal(normalizeSuccessfulImageLimit(10000), 2000);
});
