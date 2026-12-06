import { normalizeRanges } from '../utils/ranges';
import { downloadField, updateDownloadState } from './download-state';
import { MAX_DOWNLOAD_HISTORY } from './limits';

export type DownloadHistoryItem = {
  url: string;
  name: string;
  range: [number, number];
  ranges?: [number, number][];
  timestamp: number;
  info: GalleryInfo;
};

export interface GalleryTag {
  category: string;
  content: string;
}

export interface GalleryInfo {
  id: string;
  name: string;
  nameInJapanese: string;
  category: string;
  uploader: string;
  posted: string;
  parent: string;
  visible: string;
  language: string;
  originalFileSizeMB: number;
  numImages: number;
  favorited: number;
  ratingTimes: number;
  averageScore: number;
  tags: GalleryTag[];
  coverUrl?: string;
}

const getHistoryRanges = (item: Pick<DownloadHistoryItem, 'range' | 'ranges'>) =>
  normalizeRanges(item.ranges?.length ? item.ranges : [item.range]);

const getBoundingRange = (ranges: [number, number][]): [number, number] => [
  Math.min(...ranges.map(([start]) => start)),
  Math.max(...ranges.map(([, end]) => end)),
];

export const mergeDownloadHistoryItems = (items: DownloadHistoryItem[]) => {
  const mergedByUrl = new Map<string, DownloadHistoryItem>();

  for (const item of items) {
    const previous = mergedByUrl.get(item.url);
    const ranges = normalizeRanges([
      ...(previous ? getHistoryRanges(previous) : []),
      ...getHistoryRanges(item),
    ]);
    const latest = !previous || item.timestamp >= previous.timestamp ? item : previous;

    mergedByUrl.set(item.url, {
      ...latest,
      range: getBoundingRange(ranges),
      ranges,
      timestamp: Math.max(previous?.timestamp ?? 0, item.timestamp),
    });
  }

  return [...mergedByUrl.values()]
    .sort((a, b) => b.timestamp - a.timestamp)
    .slice(0, MAX_DOWNLOAD_HISTORY);
};

export const downloadHistoryStorage = downloadField('download-history');

export const deleteDownloadHistory = (url: string | null) =>
  updateDownloadState((state) => {
    const records = state['gallery-records'];
    const history = state['download-history'];
    const bindings = state['download-index-map'];
    const nextHistory = url === null ? [] : history.filter((item) => item.url !== url);
    const remaining = Object.entries(bindings).filter(
      ([, entry]) => url !== null && entry.galleryUrl !== url
    );
    let galleries = records;
    if (url === null && Object.keys(records).length) galleries = {};
    if (url !== null && url in records) {
      galleries = { ...records };
      delete galleries[url];
    }
    return {
      ...state,
      'gallery-records': galleries,
      'download-history': nextHistory.length === history.length ? history : nextHistory,
      'download-index-map':
        remaining.length === Object.keys(bindings).length
          ? bindings
          : Object.fromEntries(remaining),
    };
  });

export const getDownloadHistoryRanges = getHistoryRanges;
