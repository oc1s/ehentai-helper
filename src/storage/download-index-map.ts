import { downloadField } from './download-state';

export type DownloadIndexEntry = {
  index: number;
  total: number;
  downloadPath?: string;
  galleryUrl?: string;
  sourceUrl?: string;
  taskId?: string;
};

export const downloadIndexMapStorage = downloadField('download-index-map');
