import type { GalleryRecord, GalleryImageRecord } from './gallery-records';

const MAX_STORED_ERROR_LENGTH = 512;

const compactSettledImage = (image: GalleryImageRecord): GalleryImageRecord =>
  image.state === 'complete'
    ? {
        index: image.index,
        sourceUrl: '',
        state: image.state,
        updatedAt: image.updatedAt,
      }
    : {
        index: image.index,
        sourceUrl: '',
        state: image.state,
        ...(image.error ? { error: image.error.slice(0, MAX_STORED_ERROR_LENGTH) } : {}),
        updatedAt: image.updatedAt,
      };

export const compactGalleryRecord = (
  record: GalleryRecord,
  activeTaskId?: string
): GalleryRecord => ({
  ...record,
  images: Object.fromEntries(
    Object.entries(record.images).map(([index, image]) => [
      index,
      image.taskId &&
      image.taskId === activeTaskId &&
      (image.state === 'queued' || image.state === 'in_progress')
        ? image
        : compactSettledImage(image),
    ])
  ),
});
