import { clearCbzTask } from '@/download/cbz-cache';
import { packAndDownloadCbz } from '@/download/cbz-pack';
import {
  isImageOwnedByTask,
  needsInProgressUpdate,
  resolveOwnedDownloadBinding,
} from '@/download/download-binding';
import { trackedDownloadIds } from '@/download/download-registry';
import { rangeIndices } from '@/download/helpers';
import type { DownloadJobMode } from '@/download/types';
import {
  type ActiveDownloadTask,
  configStorage,
  type DownloadIndexEntry,
  downloadIndexMapStorage,
  downloadTaskStorage,
  galleryRecordsStorage,
} from '@/storage';

export type RuntimeDownloadTaskParams = {
  taskId: string;
  mode?: DownloadJobMode;
  galleryFrontPageUrl: string;
  galleryName: string;
  galleryId: string;
  downloadPath: string;
  rangeStart: number;
  rangeEnd: number;
  imagesPerPage: number;
  numPages: number;
  totalImages: number;
};

export type StartTaskParams = RuntimeDownloadTaskParams & {
  expectedCount: number;
  queuedIndices: number[];
  startedAt: number;
  targetIndices: number[];
};

export type RegisterChromeDownloadParams = {
  id: number;
  index: number;
  total: number;
  downloadPath: string;
  galleryUrl: string;
  sourceUrl: string;
  taskId: string | null;
  filename?: string;
};

const TERMINAL_TASK_STATUSES = new Set<ActiveDownloadTask['status']>([
  'completed',
  'partial_success',
  'failed',
  'cancelled',
]);

const MAX_INDEX_ENTRIES = 5000;

const trimIndexMap = (
  map: Record<string, DownloadIndexEntry>
): Record<string, DownloadIndexEntry> => {
  const keys = Object.keys(map);
  if (keys.length <= MAX_INDEX_ENTRIES) return map;
  const sorted = keys.map(Number).sort((a, b) => a - b);
  const next = { ...map };
  for (const id of sorted.slice(0, keys.length - MAX_INDEX_ENTRIES)) {
    delete next[String(id)];
  }
  return next;
};

const patchActiveTask = async (taskId: string, patch: Partial<ActiveDownloadTask>) => {
  await downloadTaskStorage.set((prev) => {
    if (!prev || prev.taskId !== taskId) return prev;
    return { ...prev, ...patch, updatedAt: Date.now() };
  });
};

const taskTargetIndices = (task: ActiveDownloadTask) =>
  task.targetIndices ?? rangeIndices(task.rangeStart, task.rangeEnd);

const countTaskImages = (
  task: ActiveDownloadTask,
  images: Record<string, { state: string; taskId?: string }> | undefined
) => {
  let complete = 0;
  let interrupted = 0;
  let inProgress = 0;

  for (const index of taskTargetIndices(task)) {
    const image = images?.[String(index)];
    if (!image || image.taskId !== task.taskId) continue;
    if (image.state === 'complete') complete++;
    else if (image.state === 'interrupted') interrupted++;
    else if (image.state === 'in_progress') inProgress++;
  }

  return { complete, interrupted, inProgress };
};

const resolveTaskStatus = (
  task: ActiveDownloadTask,
  counts: { complete: number; interrupted: number; inProgress: number }
): ActiveDownloadTask['status'] => {
  const settled = counts.complete + counts.interrupted;
  if (counts.inProgress > 0 || settled < task.expectedCount) return 'dispatch_complete';
  if (counts.complete === task.expectedCount) return 'completed';
  if (counts.complete === 0) return 'failed';
  return 'partial_success';
};

const getCompleteIndices = (
  task: ActiveDownloadTask,
  images: Record<string, { state: string; taskId?: string }> | undefined
) =>
  taskTargetIndices(task).filter((index) => {
    const image = images?.[String(index)];
    return image?.taskId === task.taskId && image.state === 'complete';
  });

const claimCbzPacking = async (taskId: string) => {
  let claimed = false;
  await downloadTaskStorage.set((prev) => {
    if (!prev || prev.taskId !== taskId || prev.cbzPacked) return prev;
    claimed = true;
    return { ...prev, cbzPacked: true, updatedAt: Date.now() };
  });
  return claimed;
};

const packCompletedCbz = async (task: ActiveDownloadTask) => {
  const claimed = await claimCbzPacking(task.taskId);
  if (!claimed) return;

  const config = await configStorage.get();
  if (config.outputMode !== 'cbz') return;

  const records = await galleryRecordsStorage.get();
  const gallery = records?.[task.galleryUrl];
  const completeIndices = getCompleteIndices(task, gallery?.images);
  if (completeIndices.length === 0) {
    await clearCbzTask(task.taskId);
    return;
  }

  await packAndDownloadCbz(task, config, completeIndices);
};

const finishTerminalTask = async (task: ActiveDownloadTask) => {
  if (task.status === 'completed' || task.status === 'partial_success') {
    await packCompletedCbz(task);
  } else if (task.status === 'failed') {
    await clearCbzTask(task.taskId);
  }
};

const refreshTaskStatus = async (galleryUrl: string) => {
  const task = await downloadTaskStorage.get();
  if (!task || task.galleryUrl !== galleryUrl || task.status === 'cancelled') return;

  if (TERMINAL_TASK_STATUSES.has(task.status)) {
    await finishTerminalTask(task);
    return;
  }

  const records = await galleryRecordsStorage.get();
  const gallery = records?.[galleryUrl];
  const nextStatus = resolveTaskStatus(task, countTaskImages(task, gallery?.images));

  // running 期间不写入 dispatch_complete（留给 markDispatchComplete）；
  // 但若图片已全部 settle，直接进终态，避免进度已满仍停在下载中。
  if (task.status === 'running' && nextStatus === 'dispatch_complete') return;

  if (nextStatus === 'dispatch_complete') {
    if (task.status !== 'dispatch_complete') {
      await patchActiveTask(task.taskId, { status: 'dispatch_complete' });
    }
    return;
  }

  await patchActiveTask(task.taskId, { status: nextStatus });
  await finishTerminalTask({ ...task, status: nextStatus });
};

const isActiveTaskImage = async (galleryUrl: string, index: number, taskId: string) => {
  const task = await downloadTaskStorage.get();
  if (!task || task.taskId !== taskId || task.galleryUrl !== galleryUrl) return false;

  const records = await galleryRecordsStorage.get();
  const image = records?.[galleryUrl]?.images[String(index)];
  if (image?.taskId && image.taskId !== taskId) return false;
  return true;
};

const filenamesEquivalent = (a?: string, b?: string) => {
  if (!a || !b) return a === b;
  if (a === b) return true;
  const na = a.replace(/\\/g, '/');
  const nb = b.replace(/\\/g, '/');
  if (na === nb) return true;
  if (na.endsWith(nb) || nb.endsWith(na)) return true;
  const baseA = na.split('/').pop() ?? na;
  const baseB = nb.split('/').pop() ?? nb;
  return baseA === baseB;
};

/**
 * 解析 chromeDownloadId → gallery 绑定上下文。
 * owner 由持久化的 gallery/index/taskId 决定，不依赖当前活动任务。
 */
const resolveDownloadBinding = async (chromeDownloadId: number) => {
  const indexMap = downloadIndexMapStorage.getSnapshot() || (await downloadIndexMapStorage.get());
  const records = await galleryRecordsStorage.get();
  return resolveOwnedDownloadBinding(chromeDownloadId, indexMap, records);
};

export const startTask = async (params: StartTaskParams) => {
  const previousTask = await downloadTaskStorage.get();
  await galleryRecordsStorage.upsertGallery({
    galleryUrl: params.galleryFrontPageUrl,
    galleryName: params.galleryName,
    galleryId: params.galleryId,
    downloadPath: params.downloadPath,
    total: params.totalImages,
  });

  await downloadTaskStorage.set({
    taskId: params.taskId,
    mode: params.mode,
    status: 'running',
    galleryUrl: params.galleryFrontPageUrl,
    galleryName: params.galleryName,
    galleryId: params.galleryId,
    downloadPath: params.downloadPath,
    rangeStart: params.rangeStart,
    rangeEnd: params.rangeEnd,
    imagesPerPage: params.imagesPerPage,
    numPages: params.numPages,
    totalImages: params.totalImages,
    expectedCount: params.expectedCount,
    targetIndices: params.targetIndices,
    cbzPacked: false,
    startedAt: params.startedAt,
    updatedAt: Date.now(),
  });

  if (previousTask && previousTask.taskId !== params.taskId) {
    await galleryRecordsStorage.pruneArchivedSuccesses().catch(console.warn);
  }

  await galleryRecordsStorage.markImagesQueued(
    params.galleryFrontPageUrl,
    params.queuedIndices,
    params.taskId
  );
};

export const registerChromeDownload = async (params: RegisterChromeDownloadParams) => {
  const taskId = params.taskId ?? undefined;
  if (!taskId) return false;

  const records = await galleryRecordsStorage.get();
  const existing = records?.[params.galleryUrl]?.images[String(params.index)];
  if (!isImageOwnedByTask(existing, taskId)) return false;

  trackedDownloadIds.add(params.id);

  await downloadIndexMapStorage.set((map) => {
    const next = trimIndexMap({
      ...(map || {}),
      [String(params.id)]: {
        index: params.index,
        total: params.total,
        downloadPath: params.downloadPath,
        galleryUrl: params.galleryUrl,
        sourceUrl: params.sourceUrl,
        taskId,
      },
    });
    return next;
  });

  const state =
    existing.state === 'complete' || existing.state === 'interrupted'
      ? existing.state
      : 'in_progress';

  await galleryRecordsStorage.upsertImage(params.galleryUrl, {
    index: params.index,
    sourceUrl: params.sourceUrl || existing?.sourceUrl || '',
    taskId,
    state,
    chromeDownloadId: params.id,
    ...(params.filename ? { filename: params.filename } : {}),
    updatedAt: Date.now(),
  });
  // register 只推进 in_progress，不会改变终态；settle/complete/fail 再 refresh
  return true;
};

export const settleChromeDownload = async (
  chromeDownloadId: number,
  chromeState: 'complete' | 'interrupted',
  error?: string,
  filename?: string
) => {
  const context = await resolveDownloadBinding(chromeDownloadId);
  if (!context) return false;

  const { entry, image, taskId, needsBind } = context;
  if (chromeState === 'interrupted' && image.state === 'complete') return true;

  // 已终态且已绑定：幂等返回，避免 reconcile 反复 search/patch 导致闪烁
  if (image.state === chromeState && !needsBind) {
    if (filename && !filenamesEquivalent(filename, image.filename)) {
      await galleryRecordsStorage.patchImageByDownloadId(
        chromeDownloadId,
        entry.galleryUrl,
        entry.index,
        { filename }
      );
    }
    return true;
  }

  let resolvedFilename = filename;
  if (!resolvedFilename) {
    try {
      const [item] = await chrome.downloads.search({ id: chromeDownloadId });
      if (item?.filename) resolvedFilename = item.filename;
      if (!error && item?.error) error = item.error;
    } catch {
      /* optional enrichment */
    }
  }
  if (!resolvedFilename) resolvedFilename = image.filename;

  // 未绑定或状态变化：一次 upsert 写终态，避免先 in_progress 再 complete 的闪烁
  if (needsBind || image.chromeDownloadId !== chromeDownloadId) {
    await galleryRecordsStorage.upsertImage(entry.galleryUrl, {
      index: entry.index,
      sourceUrl: entry.sourceUrl || image.sourceUrl || '',
      taskId,
      state: chromeState,
      chromeDownloadId,
      ...(resolvedFilename ? { filename: resolvedFilename } : {}),
      error: chromeState === 'interrupted' ? error ?? 'Download interrupted' : undefined,
      updatedAt: Date.now(),
    });
  } else {
    await galleryRecordsStorage.patchImageByDownloadId(
      chromeDownloadId,
      entry.galleryUrl,
      entry.index,
      {
        state: chromeState,
        error: chromeState === 'interrupted' ? error ?? 'Download interrupted' : undefined,
        sourceUrl: entry.sourceUrl || image.sourceUrl || '',
        ...(resolvedFilename && !filenamesEquivalent(resolvedFilename, image.filename)
          ? { filename: resolvedFilename }
          : {}),
      }
    );
  }
  await refreshTaskStatus(entry.galleryUrl);
  return true;
};

/**
 * 兜底：下载可能在 register 之前就已进入终态（onChanged complete 已错过）。
 * 主动 search 一次，若已终态则复用 settle 提交流程。
 */
export const ensureSettledIfAlreadyDone = async (chromeDownloadId: number) => {
  try {
    const [item] = await chrome.downloads.search({ id: chromeDownloadId });
    if (!item) return false;
    if (item.state === 'complete' || item.state === 'interrupted') {
      return settleChromeDownload(chromeDownloadId, item.state, item.error, item.filename);
    }
  } catch {
    /* downloads.search may fail for brand-new ids on some builds */
  }
  return false;
};

export const markImageInProgress = async (
  taskId: string,
  galleryUrl: string,
  index: number,
  sourceUrl = ''
) => {
  if (!(await isActiveTaskImage(galleryUrl, index, taskId))) return false;

  const records = await galleryRecordsStorage.get();
  const existing = records?.[galleryUrl]?.images[String(index)];
  if (existing?.state === 'complete' || existing?.state === 'interrupted') return true;
  if (!needsInProgressUpdate(existing, taskId, sourceUrl)) return true;

  await galleryRecordsStorage.upsertImage(galleryUrl, {
    index,
    sourceUrl: sourceUrl || existing?.sourceUrl || '',
    taskId,
    state: 'in_progress',
    updatedAt: Date.now(),
  });
  return true;
};

export const completeImage = async (
  taskId: string,
  galleryUrl: string,
  index: number,
  sourceUrl: string
) => {
  if (!(await isActiveTaskImage(galleryUrl, index, taskId))) return false;

  await galleryRecordsStorage.upsertImage(galleryUrl, {
    index,
    sourceUrl,
    taskId,
    state: 'complete',
    updatedAt: Date.now(),
  });
  await refreshTaskStatus(galleryUrl);
  return true;
};

export const failImage = async (
  taskId: string,
  galleryUrl: string,
  index: number,
  error: string,
  sourceUrl = ''
) => {
  if (!(await isActiveTaskImage(galleryUrl, index, taskId))) return false;

  const records = await galleryRecordsStorage.get();
  const existing = records?.[galleryUrl]?.images[String(index)];
  if (existing?.state === 'complete') return true;

  await galleryRecordsStorage.upsertImage(galleryUrl, {
    index,
    sourceUrl: sourceUrl || existing?.sourceUrl || '',
    taskId,
    state: 'interrupted',
    error,
    updatedAt: Date.now(),
  });
  await refreshTaskStatus(galleryUrl);
  return true;
};

export const markDispatchComplete = async (taskId: string, galleryUrl: string) => {
  const task = await downloadTaskStorage.get();
  if (!task || task.taskId !== taskId) return;
  if (TERMINAL_TASK_STATUSES.has(task.status)) {
    await finishTerminalTask(task);
    return;
  }

  // 先按图片进度尝试直接进终态，避免无意义的 running→dispatch_complete→completed 两跳
  await refreshTaskStatus(galleryUrl);

  const after = await downloadTaskStorage.get();
  if (!after || after.taskId !== taskId) return;
  if (TERMINAL_TASK_STATUSES.has(after.status) || after.status === 'dispatch_complete') return;

  await patchActiveTask(taskId, { status: 'dispatch_complete' });
  await refreshTaskStatus(galleryUrl);
};

export const clearActiveTask = async (taskId?: string) => {
  const task = await downloadTaskStorage.get();
  if (!task || (taskId && task.taskId !== taskId)) return;
  const clearedTaskId = task.taskId;
  // 先清 task 再清 CBZ：IndexedDB 可能很慢，SW 若在 set(null) 前被挂起会导致
  // 「返回下载范围」后重开 popup 仍停在终态页。
  await downloadTaskStorage.set((current) =>
    current?.taskId === clearedTaskId ? null : current
  );
  await downloadIndexMapStorage.set((map) => {
    if (!map) return map;
    let changed = false;
    const next = { ...map };
    for (const [id, entry] of Object.entries(next)) {
      if (entry.taskId !== clearedTaskId) continue;
      delete next[id];
      trackedDownloadIds.delete(Number(id));
      changed = true;
    }
    return changed ? next : map;
  });
  void clearCbzTask(clearedTaskId).catch(() => undefined);
  await galleryRecordsStorage.pruneArchivedSuccesses().catch(console.warn);
};

/** 按 chrome download id 自愈绑定并 settle（不做文件名全表搜索） */
export const reconcileActiveTask = async (galleryUrl?: string) => {
  const task = await downloadTaskStorage.get();
  if (!task || (galleryUrl && task.galleryUrl !== galleryUrl)) return;

  const indexMap = downloadIndexMapStorage.getSnapshot() || (await downloadIndexMapStorage.get());

  for (const [idKey, entry] of Object.entries(indexMap || {})) {
    if (entry.galleryUrl !== task.galleryUrl || entry.taskId !== task.taskId) continue;
    const chromeDownloadId = Number(idKey);
    if (!Number.isFinite(chromeDownloadId)) continue;

    try {
      const [item] = await chrome.downloads.search({ id: chromeDownloadId });
      if (item?.state === 'complete' || item?.state === 'interrupted') {
        await settleChromeDownload(chromeDownloadId, item.state, item.error, item.filename);
      }
    } catch {
      /* downloads.search can fail for stale ids */
    }
  }

  await refreshTaskStatus(task.galleryUrl);
};
