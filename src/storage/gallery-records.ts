import { type GalleryInfo, mergeDownloadHistoryItems } from './download-history';
import { downloadField, updateDownloadState } from './download-state';
import type { ActiveDownloadTask } from './download-task';
import { MAX_GALLERY_RECORDS } from './limits';

export type GalleryImageState = 'queued' | 'in_progress' | 'complete' | 'interrupted';

export type GalleryImageRecord = {
  index: number;
  sourceUrl: string;
  taskId?: string;
  filename?: string;
  state: GalleryImageState;
  chromeDownloadId?: number;
  error?: string;
  updatedAt: number;
};

export type GalleryRecord = {
  galleryUrl: string;
  galleryName: string;
  galleryId: string;
  downloadPath: string;
  total: number;
  images: Record<string, GalleryImageRecord>;
  archivedCompleteRanges?: [number, number][];
  createdAt: number;
  updatedAt: number;
};

export type GalleryRecordsMap = Record<string, GalleryRecord>;

const trimToMax = (map: GalleryRecordsMap): GalleryRecordsMap => {
  const entries = Object.entries(map);
  if (entries.length <= MAX_GALLERY_RECORDS) return map;
  entries.sort((a, b) => b[1].updatedAt - a[1].updatedAt);
  const kept = entries.slice(0, MAX_GALLERY_RECORDS);
  return Object.fromEntries(kept);
};

const clearSettledError = (image: GalleryImageRecord) => {
  if (image.state === 'interrupted') return image;
  const next = { ...image };
  delete next.error;
  return next;
};

const hasOwn = <T extends object>(object: T, key: PropertyKey) =>
  Object.prototype.hasOwnProperty.call(object, key);

const mergeImageRecord = (
  previous: GalleryImageRecord | undefined,
  image: GalleryImageRecord
): GalleryImageRecord => {
  const merged = clearSettledError({
    ...(previous || {}),
    ...image,
    updatedAt: Date.now(),
  });

  // 缺省保留已有字段；仅当 patch 显式带上 key 时才覆盖/清空
  if (hasOwn(image, 'filename')) {
    if (!image.filename) delete merged.filename;
  }
  if (hasOwn(image, 'chromeDownloadId')) {
    if (image.chromeDownloadId == null) delete merged.chromeDownloadId;
  }

  return merged;
};

export function withGalleryImage(
  galleries: GalleryRecordsMap,
  url: string,
  image: GalleryImageRecord
) {
  const gallery = galleries[url];
  const key = String(image.index);
  return {
    ...galleries,
    [url]: {
      ...gallery,
      updatedAt: Date.now(),
      images: { ...gallery.images, [key]: mergeImageRecord(gallery.images[key], image) },
    },
  };
}

export const saveStartedTask = (task: ActiveDownloadTask, indices: number[], info?: GalleryInfo) =>
  updateDownloadState((state) => {
    const { galleryUrl, galleryName, galleryId, downloadPath, totalImages, taskId } = task;
    const galleries = state['gallery-records'];
    const previous = galleries[galleryUrl];
    const images = { ...previous?.images };
    const now = Date.now();
    const requeued = new Set<number>();
    for (const index of indices) {
      const image = images[String(index)];
      if (image?.state === 'complete' && image.taskId === taskId) continue;
      requeued.add(index);
      images[String(index)] = mergeImageRecord(image, {
        index,
        taskId,
        sourceUrl: image?.sourceUrl ?? '',
        state: 'queued',
        chromeDownloadId: undefined,
        updatedAt: now,
      });
    }
    const record: GalleryRecord = {
      ...previous,
      galleryUrl,
      galleryName,
      galleryId,
      downloadPath,
      total: totalImages,
      images,
      createdAt: previous?.createdAt ?? now,
      updatedAt: now,
    };
    const history = state['download-history'];
    const currentBindings = state['download-index-map'];
    let bindings = currentBindings;
    for (const [id, entry] of Object.entries(currentBindings)) {
      if (entry.galleryUrl === galleryUrl && requeued.has(entry.index)) {
        if (bindings === currentBindings) bindings = { ...currentBindings };
        delete bindings[id];
      }
    }
    return {
      ...state,
      'gallery-records': trimToMax({ ...galleries, [galleryUrl]: record }),
      'download-active-task': task,
      'download-index-map': bindings,
      'download-history': info
        ? mergeDownloadHistoryItems([
            {
              url: galleryUrl,
              name: galleryName,
              info,
              range: [task.rangeStart, task.rangeEnd],
              timestamp: now,
            },
            ...history,
          ])
        : history,
    };
  });

export const galleryRecordsStorage = {
  ...downloadField('gallery-records'),
  upsertImage: (galleryUrl: string, image: GalleryImageRecord) =>
    updateDownloadState(
      (state) => {
        const galleries = state['gallery-records'];
        const current = galleries[galleryUrl];
        if (!current) return state;
        const key = String(image.index);
        const previous = current.images[key];
        const active = state['download-active-task'];
        const owner =
          previous?.taskId ?? (active?.galleryUrl === galleryUrl ? active.taskId : undefined);
        if (owner !== image.taskId) return state;
        if (previous?.state === 'complete' && image.state !== 'complete') return state;
        return { ...state, 'gallery-records': withGalleryImage(galleries, galleryUrl, image) };
      },
      image.state === 'complete' ? galleryUrl : undefined
    ),
};
