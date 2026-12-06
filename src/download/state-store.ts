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
  type GalleryInfo,
  galleryRecordsStorage,
  saveStartedTask,
  withGalleryImage,
} from '@/storage';
import { updateDownloadState } from '@/storage/download-state';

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
  galleryInfo?: GalleryInfo;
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
  await updateDownloadState((state) => {
    const task = state['download-active-task'];
    if (task?.taskId !== taskId) return state;
    return { ...state, 'download-active-task': { ...task, ...patch, updatedAt: Date.now() } };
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
  await updateDownloadState((state) => {
    const task = state['download-active-task'];
    if (task?.taskId !== taskId || task.cbzPacked) return state;
    claimed = true;
    return {
      ...state,
      'download-active-task': { ...task, cbzPacked: true, updatedAt: Date.now() },
    };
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
  await saveStartedTask(
    {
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
    },
    params.queuedIndices,
    params.galleryInfo
  );
};

export const registerChromeDownload = async (params: RegisterChromeDownloadParams) => {
  const taskId = params.taskId ?? undefined;
  if (!taskId) return false;

  let registered = false;
  await updateDownloadState((state) => {
    const records = state['gallery-records'];
    const existing = records[params.galleryUrl]?.images[String(params.index)];
    if (!isImageOwnedByTask(existing, taskId)) return state;
    // An archived success has no remaining terminal event to track.
    if (
      existing.state === 'complete' &&
      state['download-active-task']?.galleryUrl !== params.galleryUrl
    )
      return state;
    const bindings = { ...state['download-index-map'] };
    if (existing.chromeDownloadId !== undefined && existing.chromeDownloadId !== params.id) {
      delete bindings[String(existing.chromeDownloadId)];
    }
    bindings[String(params.id)] = {
      index: params.index,
      total: params.total,
      downloadPath: params.downloadPath,
      galleryUrl: params.galleryUrl,
      sourceUrl: params.sourceUrl,
      taskId,
    };
    registered = true;
    return {
      ...state,
      'download-index-map': trimIndexMap(bindings),
      'gallery-records': withGalleryImage(records, params.galleryUrl, {
        ...existing,
        state: existing.state === 'queued' ? 'in_progress' : existing.state,
        sourceUrl: params.sourceUrl || existing.sourceUrl,
        chromeDownloadId: params.id,
        ...(params.filename ? { filename: params.filename } : {}),
      }),
    };
  });
  if (registered) trackedDownloadIds.add(params.id);
  return registered;
};

export const settleChromeDownload = async (
  chromeDownloadId: number,
  chromeState: 'complete' | 'interrupted',
  error?: string,
  filename?: string
) => {
  const context = await resolveDownloadBinding(chromeDownloadId);
  if (!context) return false;

  const { entry, image, needsBind } = context;
  if (chromeState === 'interrupted' && image.state === 'complete') return true;
  if (
    image.state === chromeState &&
    !needsBind &&
    (!filename || filenamesEquivalent(filename, image.filename))
  ) {
    return true;
  }

  if (!filename && (image.state !== chromeState || needsBind)) {
    try {
      const [item] = await chrome.downloads.search({ id: chromeDownloadId });
      filename = item?.filename;
      error ??= item?.error;
    } catch {
      /* optional enrichment */
    }
  }

  let settled = false;
  await updateDownloadState(
    (state) => {
      // A delete or retry can retire this binding while downloads.search is pending.
      const binding = resolveOwnedDownloadBinding(
        chromeDownloadId,
        state['download-index-map'],
        state['gallery-records']
      );
      if (!binding) return state;
      settled = true;
      const current = binding.image;
      if (chromeState === 'interrupted' && current.state === 'complete') return state;
      return {
        ...state,
        'gallery-records': withGalleryImage(state['gallery-records'], entry.galleryUrl, {
          ...current,
          state: chromeState,
          chromeDownloadId,
          sourceUrl: binding.entry.sourceUrl || current.sourceUrl,
          ...(filename && !filenamesEquivalent(filename, current.filename) ? { filename } : {}),
          error:
            chromeState === 'interrupted'
              ? error ?? current.error ?? 'Download interrupted'
              : undefined,
        }),
      };
    },
    chromeState === 'complete' ? entry.galleryUrl : undefined
  );
  if (settled) await refreshTaskStatus(entry.galleryUrl);
  return settled;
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
  let clearedId: string | undefined;
  await updateDownloadState((state) => {
    const task = state['download-active-task'];
    if (!task || (taskId && task.taskId !== taskId)) return state;
    clearedId = task.taskId;
    return { ...state, 'download-active-task': null };
  });
  if (clearedId) void clearCbzTask(clearedId).catch(() => undefined);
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
