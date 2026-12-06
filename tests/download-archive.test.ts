import assert from 'node:assert/strict';
import test from 'node:test';

import type { ActiveDownloadTask, GalleryInfo, GalleryRecord } from '../src/storage';

const galleryKey = 'gallery-records';
const taskKey = 'download-active-task';
const indexKey = 'download-index-map';
const historyKey = 'download-history';
const configKey = 'ehentai-helper-config';
const marker = 'gallery-archive-limit-v1';

function storageArea() {
  type Values = Record<string, unknown>;
  let values: Values = {};
  const listeners: ((changes: Record<string, chrome.storage.StorageChange>) => void)[] = [];
  const writes: Values[] = [];
  let beforeWrite: (() => Promise<void>) | undefined;
  const bytes = (data: Values) =>
    Object.entries(data).reduce(
      (n, [k, v]) =>
        n +
        Buffer.byteLength(
          k +
            JSON.stringify(v)
              .replace(/</g, '\\u003C')
              .replace(/\u2028/g, '\\u2028')
        ),
      0
    );
  function replace(next: Values, changed: string[]) {
    const previous = values;
    values = structuredClone(next);
    const delta = Object.fromEntries(
      changed.map((k) => [k, { oldValue: previous[k], newValue: values[k] }])
    );
    for (const listen of listeners) listen(delta);
  }
  return {
    QUOTA_BYTES: 64 * 1024,
    writes,
    get: async (keys: string[]) =>
      structuredClone(
        Object.fromEntries(keys.filter((k) => k in values).map((k) => [k, values[k]]))
      ),
    getBytesInUse: async (k: string | null) =>
      k === null ? bytes(values) : k in values ? bytes({ [k]: values[k] }) : 0,
    set: async (patch: Values) => {
      if (beforeWrite) {
        const wait = beforeWrite;
        beforeWrite = undefined;
        await wait();
      }
      writes.push(patch);
      if (bytes({ ...values, ...patch }) > 64 * 1024)
        throw new Error('Resource::kQuotaBytes quota exceeded');
      replace({ ...values, ...patch }, Object.keys(patch));
    },
    pauseNextWrite() {
      let entered!: () => void, release!: () => void;
      const started = new Promise<void>((resolve) => {
        entered = resolve;
      });
      const gate = new Promise<void>((resolve) => {
        release = resolve;
      });
      beforeWrite = () => {
        entered();
        return gate;
      };
      return { started, release };
    },
    seed(data: Values, nearlyFull = false) {
      const next = { ...data };
      if (nearlyFull) next.padding = 'x'.repeat(64 * 1024 - bytes({ ...next, padding: '' }) - 32);
      replace(next, [...new Set([...Object.keys(values), ...Object.keys(next)])]);
      writes.length = 0;
    },
    onChanged: { addListener: (fn: (typeof listeners)[number]) => listeners.push(fn) },
  };
}

const task = (url: string, count: number): ActiveDownloadTask => ({
  taskId: url,
  galleryUrl: url,
  galleryId: url,
  galleryName: url,
  downloadPath: url + '/',
  status: 'running',
  rangeStart: 1,
  rangeEnd: count,
  imagesPerPage: 20,
  numPages: 1,
  totalImages: count,
  expectedCount: count,
  startedAt: 1,
  updatedAt: 1,
});

const info: GalleryInfo = {
  id: 'B',
  name: 'B',
  nameInJapanese: '',
  category: '',
  uploader: '',
  posted: '',
  parent: '',
  visible: '',
  language: '',
  originalFileSizeMB: 0,
  numImages: 1,
  favorited: 0,
  ratingTimes: 0,
  averageScore: 0,
  tags: [],
};

function seedState(successes: number, cap: number) {
  const images: GalleryRecord['images'] = {};
  for (let i = 1; i <= successes + 1; i++) {
    images[i] = {
      index: i,
      taskId: 'A',
      sourceUrl: 'https://example.test/' + 'a'.repeat(120) + i,
      state: i <= successes ? 'complete' : 'interrupted',
      updatedAt: i,
      chromeDownloadId: i,
    };
  }
  const gallery: GalleryRecord = {
    galleryUrl: 'A',
    galleryId: 'A',
    galleryName: 'A',
    downloadPath: 'A/',
    total: successes + 1,
    images,
    createdAt: 1,
    updatedAt: 1,
  };
  return {
    [galleryKey]: { A: gallery },
    [taskKey]: task('A', gallery.total),
    [historyKey]: [],
    [marker]: cap,
  };
}

test('download archive writes', async (t) => {
  const local = storageArea(),
    sync = storageArea();
  globalThis.chrome = {
    storage: { local, sync, session: storageArea() },
  } as unknown as typeof chrome;
  const { saveStartedTask, galleryRecordsStorage } = await import('../src/storage/gallery-records');
  const { deleteDownloadHistory } = await import('../src/storage/download-history');
  const { updateDownloadState } = await import('../src/storage/download-state');
  const setLimit = (n: number) => sync.seed({ [configKey]: { successfulImageLimit: n } });
  const inspect = () => local.get([galleryKey, taskKey, indexKey, historyKey, marker]);

  await t.test(
    'switch commits the task, queue, archive and history together when the disk is nearly full',
    async () => {
      setLimit(2);
      const fixture = seedState(30, 2);
      local.seed(
        {
          ...fixture,
          [indexKey]: {
            '1': { taskId: 'A', galleryUrl: 'A', index: 1 },
            '31': { taskId: 'A', galleryUrl: 'A', index: 31 },
          },
        },
        true
      );
      await saveStartedTask(task('B', 1), [1], info);
      assert.equal(local.writes.length, 1);
      const saved = await galleryRecordsStorage.get();
      assert.deepEqual(saved.A.archivedCompleteRanges, [[1, 28]]);
      assert.equal(saved.A.images['31'].state, 'interrupted');
      assert.equal(saved.B.images['1'].state, 'queued');
      const data = await inspect();
      assert.deepEqual(data[taskKey], task('B', 1));
      assert.equal((data[historyKey] as unknown[]).length, 1);
      assert.deepEqual(Object.keys(data[indexKey] as object), ['31']);
    }
  );

  await t.test(
    'under the count limit, quota recovery retries once and keeps the newest details',
    async () => {
      setLimit(2000);
      local.seed(seedState(30, 2000), true);
      await saveStartedTask(task('B', 1), [1], info);
      assert.equal(local.writes.length, 2);
      const retained = (await galleryRecordsStorage.get()).A;
      assert.ok(retained.archivedCompleteRanges![0][1] >= 1);
      assert.equal(retained.images['30'].state, 'complete');
      assert.equal(retained.images['31'].state, 'interrupted');
    }
  );

  await t.test(
    'quota retry accounts for characters Chrome escapes in gallery metadata',
    async () => {
      setLimit(2000);
      local.seed(seedState(30, 2000), true);
      await saveStartedTask(task('B', 1), [1], { ...info, name: '<\u2028'.repeat(120) });
      const old = (await galleryRecordsStorage.get()).A;
      assert.equal(local.writes.length, 2);
      assert.ok(old.archivedCompleteRanges?.length);
      assert.equal(old.images['30'].state, 'complete');
      assert.equal(old.images['31'].state, 'interrupted');
    }
  );

  await t.test(
    'a rejected switch preserves the old task and never replays it after a later delete',
    async () => {
      setLimit(0);
      local.seed(seedState(0, 0), true);
      const before = await inspect();
      await assert.rejects(saveStartedTask(task('B', 1), [1], info), /quota/i);
      assert.deepEqual(await inspect(), before);
      assert.ok((await galleryRecordsStorage.get()).A.images['1']);
      await deleteDownloadHistory('A');
      assert.deepEqual((await inspect())[galleryKey], {});
    }
  );

  await t.test(
    'startup migration, lowered limits and late success respect the active gallery',
    async () => {
      setLimit(2);
      const fixture = seedState(4, 2);
      local.seed({
        ...fixture,
        [taskKey]: task('B', 1),
        [marker]: null,
        [indexKey]: { '5': { taskId: 'A', galleryUrl: 'A', index: 5 } },
      });
      await updateDownloadState();
      const writes = local.writes.length;
      await updateDownloadState();
      assert.equal(local.writes.length, writes);
      setLimit(0);
      await Promise.all([updateDownloadState(), deleteDownloadHistory('B')]);
      assert.equal((await inspect())[marker], 0);
      const late = (await galleryRecordsStorage.get()).A.images['5'];
      await galleryRecordsStorage.upsertImage('A', { ...late, state: 'complete' });
      assert.deepEqual((await galleryRecordsStorage.get()).A.archivedCompleteRanges, [[1, 5]]);
      assert.deepEqual((await inspect())[indexKey], {});
    }
  );

  await t.test(
    'a lower cap arriving during startup is applied after the in-flight migration',
    async () => {
      setLimit(3);
      local.seed({ ...seedState(6, 3), [taskKey]: null, [marker]: null });
      const { started, release } = local.pauseNextWrite();
      const migration = updateDownloadState();
      await started;
      setLimit(1);
      const lowering = updateDownloadState();
      release();
      await Promise.all([migration, lowering]);
      const gallery = (await galleryRecordsStorage.get()).A;
      assert.deepEqual(gallery.archivedCompleteRanges, [[1, 5]]);
      assert.deepEqual(Object.keys(gallery.images), ['6', '7']);
      assert.equal((await inspect())[marker], 1);
    }
  );

  await t.test('retry only retires bindings for the pages that are queued again', async () => {
    setLimit(0);
    const fixture = seedState(2, 0);
    local.seed({
      ...fixture,
      [indexKey]: {
        '1': { taskId: 'A', galleryUrl: 'A', index: 1 },
        '3': { taskId: 'A', galleryUrl: 'A', index: 3 },
      },
    });
    await saveStartedTask(task('A', 3), [1, 3]);
    const gallery = (await galleryRecordsStorage.get()).A;
    assert.equal(gallery.images['1'].state, 'complete');
    assert.equal(gallery.images['3'].state, 'queued');
    assert.equal(gallery.images['3'].chromeDownloadId, undefined);
    assert.deepEqual(Object.keys((await inspect())[indexKey] as object), ['1']);
  });

  await t.test(
    'delete and cleanup honor either queue order and an empty cleanup does not write',
    async () => {
      setLimit(0);
      for (const deleteFirst of [true, false]) {
        local.seed({ ...seedState(4, 2), [taskKey]: null });
        const cleanup = () => updateDownloadState();
        await Promise.all(
          deleteFirst
            ? [deleteDownloadHistory('A'), cleanup()]
            : [cleanup(), deleteDownloadHistory('A')]
        );
        assert.deepEqual((await inspect())[galleryKey], {});
        const count = local.writes.length;
        await cleanup();
        await deleteDownloadHistory('A');
        assert.equal(local.writes.length, count);
      }
    }
  );
});
