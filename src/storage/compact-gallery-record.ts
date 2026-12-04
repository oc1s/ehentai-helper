import { normalizeRanges } from '../utils/ranges';
import type { GalleryRecord, GalleryRecordsMap } from './gallery-records';

export const isGalleryImageComplete = (record: GalleryRecord | undefined, index: number) => {
  const image = record?.images[String(index)];
  if (image) return image.state === 'complete';
  return (
    record?.archivedCompleteRanges?.some(([start, end]) => index >= start && index <= end) ?? false
  );
};

export const pruneArchivedSuccesses = (
  records: GalleryRecordsMap,
  limit: number,
  activeGalleryUrl?: string
): GalleryRecordsMap => {
  const successes = Object.entries(records).flatMap(([galleryUrl, record]) =>
    galleryUrl === activeGalleryUrl
      ? []
      : Object.entries(record.images)
          .filter(([, image]) => image.state === 'complete')
          .map(([key, image]) => ({ galleryUrl, key, image }))
  );
  if (successes.length <= limit) return records;
  successes.sort((a, b) => b.image.updatedAt - a.image.updatedAt);

  const removedByGallery = new Map<string, [number, number][]>();
  const next = { ...records };
  for (const { galleryUrl, key, image } of successes.slice(limit)) {
    let removed = removedByGallery.get(galleryUrl);
    if (!removed) {
      removed = [];
      removedByGallery.set(galleryUrl, removed);
      const record = records[galleryUrl];
      next[galleryUrl] = { ...record, images: { ...record.images } };
    }
    delete next[galleryUrl].images[key];
    removed.push([image.index, image.index]);
  }

  for (const [galleryUrl, removed] of removedByGallery) {
    const record = next[galleryUrl];
    record.archivedCompleteRanges = normalizeRanges([
      ...(record.archivedCompleteRanges ?? []),
      ...removed,
    ]);
  }
  return next;
};
