import { trackedDownloadIds } from '../download/download-registry';
import { normalizeSuccessfulImageLimit } from '../utils/constant';
import { createStorage, type StorageReader } from './base';
import { pruneArchivedSuccesses } from './compact-gallery-record';
import { configStorage } from './config';
import type { DownloadHistoryItem } from './download-history';
import type { DownloadIndexEntry } from './download-index-map';
import type { ActiveDownloadTask } from './download-task';
import type { GalleryRecordsMap } from './gallery-records';

type DownloadState = {
  'gallery-records': GalleryRecordsMap;
  'download-active-task': ActiveDownloadTask | null;
  'download-index-map': Record<string, DownloadIndexEntry>;
  'download-history': DownloadHistoryItem[];
  // Missing on installations that have not applied this archive format yet.
  'gallery-archive-limit-v1': number | null;
};

const defaults: DownloadState = {
  'gallery-records': {},
  'download-active-task': null,
  'download-index-map': {},
  'download-history': [],
  'gallery-archive-limit-v1': null,
};
const keys = Object.keys(defaults) as (keyof DownloadState)[];
let committed: DownloadState | undefined;
let writes = Promise.resolve();

// UI pages observe storage; the background is the only writer. Invalidate rather
// than applying an event's possibly older values over a newer committed snapshot.
chrome.storage.local.onChanged.addListener((changes) => {
  if (keys.some((key) => key in changes)) committed = undefined;
});

function archive(state: DownloadState, limit: number): DownloadState {
  const activeUrl = state['download-active-task']?.galleryUrl;
  const galleries = pruneArchivedSuccesses(state['gallery-records'], limit, activeUrl);
  const bindings = state['download-index-map'];
  let nextBindings = bindings;
  for (const [id, entry] of Object.entries(bindings)) {
    if (activeUrl && entry.galleryUrl === activeUrl) continue;
    const image = entry.galleryUrl && galleries[entry.galleryUrl]?.images[String(entry.index)];
    if (!image || image.state === 'complete' || (entry.taskId && image.taskId !== entry.taskId)) {
      if (nextBindings === bindings) nextBindings = { ...bindings };
      delete nextBindings[id];
    }
  }

  return { ...state, 'gallery-records': galleries, 'download-index-map': nextBindings };
}

const changedItems = (before: DownloadState, after: DownloadState) =>
  Object.fromEntries(
    keys.filter((key) => before[key] !== after[key]).map((key) => [key, after[key]])
  );

export const isStorageQuotaError = (error: unknown) =>
  error instanceof Error &&
  /quota.?bytes|quota exceeded|QuotaExceededError/i.test(error.name + ' ' + error.message);

// Chromium escapes these characters and can store large numbers (including
// millisecond timestamps) in exponential notation. JSON.stringify alone
// underestimates both at the quota boundary.
function estimatedStorageBytes(key: string, value: unknown) {
  let numberOverhead = 0;
  const json = JSON.stringify(value, (_name, field) => {
    if (
      typeof field === 'number' &&
      (!Number.isInteger(field) || field > 2147483647 || field < -2147483648)
    ) {
      const exponentOverhead = field.toExponential().length - String(field).length;
      numberOverhead += Math.max(Number.isInteger(field) ? 2 : 0, exponentOverhead);
    }
    return field;
  });
  const escaped = json.replace(
    /[<\u2028\u2029]/g,
    (char) => '\\u' + char.charCodeAt(0).toString(16).padStart(4, '0')
  );
  return new TextEncoder().encode(key + escaped).length + numberOverhead;
}

async function fitStorageQuota(
  before: DownloadState,
  proposed: DownloadState,
  limit: number,
  error: unknown
) {
  let best = archive(proposed, 0);
  if (
    best['gallery-records'] === proposed['gallery-records'] &&
    best['download-index-map'] === proposed['download-index-map']
  )
    throw error;

  const storage = chrome.storage.local;
  const [totalBytes, ...priorBytes] = await Promise.all([
    storage.getBytesInUse(null),
    ...keys.map((key) => storage.getBytesInUse(key)),
  ]);
  const available = storage.QUOTA_BYTES - totalBytes;
  const fits = (candidate: DownloadState) =>
    keys.reduce(
      (growth, key, index) =>
        before[key] === candidate[key]
          ? growth
          : growth + estimatedStorageBytes(key, candidate[key]) - priorBytes[index],
      0
    ) <= available;

  // With no estimated room even at zero, let Chrome decide the single retry.
  if (!fits(best)) return best;
  // Keep the largest newest prefix that fits. Only the chosen result is written.
  let low = 1;
  let high = limit;
  while (low <= high) {
    const count = Math.floor((low + high) / 2);
    const candidate = archive(proposed, count);
    if (fits(candidate)) {
      best = candidate;
      low = count + 1;
    } else {
      high = count - 1;
    }
  }
  return best;
}

async function loadCommittedState(): Promise<DownloadState> {
  if (committed) return committed;
  const stored = await chrome.storage.local.get<Partial<DownloadState>>(keys);
  return {
    'gallery-records': stored['gallery-records'] ?? {},
    'download-active-task': stored['download-active-task'] ?? null,
    'download-index-map': stored['download-index-map'] ?? {},
    'download-history': Array.isArray(stored['download-history']) ? stored['download-history'] : [],
    'gallery-archive-limit-v1': stored['gallery-archive-limit-v1'] ?? null,
  };
}

export function updateDownloadState(
  change?: (state: DownloadState) => DownloadState,
  completedGallery?: string
): Promise<void> {
  const run = writes.then(async () => {
    const config = await configStorage.get();
    const limit = normalizeSuccessfulImageLimit(config.successfulImageLimit);
    if (!change) {
      const key = 'gallery-archive-limit-v1';
      const applied = committed ? committed[key] : (await chrome.storage.local.get([key]))[key];
      if (applied === limit) return;
    }
    const before = await loadCommittedState();
    let next = change ? change(before) : before;
    const previousLimit = before['gallery-archive-limit-v1'];
    const oldGallery = before['download-active-task']?.galleryUrl;
    const activeGallery = next['download-active-task']?.galleryUrl;
    const lateSuccess =
      completedGallery &&
      completedGallery !== activeGallery &&
      next['gallery-records'] !== before['gallery-records'];
    if (
      previousLimit === null ||
      limit < previousLimit ||
      (oldGallery && oldGallery !== activeGallery) ||
      lateSuccess
    ) {
      next = archive(next, limit);
    }
    if (previousLimit !== limit) next = { ...next, 'gallery-archive-limit-v1': limit };

    const patch = changedItems(before, next);
    if (Object.keys(patch).length === 0) return;
    try {
      await chrome.storage.local.set(patch);
    } catch (error) {
      if (!isStorageQuotaError(error)) throw error;
      next = await fitStorageQuota(before, next, limit, error);
      await chrome.storage.local.set(changedItems(before, next));
    }
    committed = next;
    if (next['download-index-map'] !== before['download-index-map']) {
      for (const id of Object.keys(before['download-index-map'])) {
        if (!(id in next['download-index-map'])) trackedDownloadIds.delete(Number(id));
      }
    }
  });
  writes = run.catch(() => undefined);
  return run;
}

export function downloadField<K extends keyof DownloadState>(
  key: K
): StorageReader<DownloadState[K]> {
  const view = createStorage<DownloadState[K]>(key, defaults[key], { liveUpdate: true });
  return {
    subscribe: view.subscribe,
    get: () => (committed ? Promise.resolve(committed[key]) : view.get()),
    getSnapshot: () => (committed ? committed[key] : view.getSnapshot()),
  };
}
