export const PATTERN_INVALID_FILE_PATH_CHAR = /[:*?"<>|]/;
export const EXTENSION_NAME = 'E-Hentai Helper';
export const PATTERN_EHENTAI_PAGE_URL = /https?:\/\/e[-x]hentai.org\/*/;
export const PATTERN_GALLERY_PAGE_URL = /https?:\/\/e[-x]hentai.org\/g\/*/;
export const PATTERN_IMAGE_PAGE_URL = /https?:\/\/e[-x]hentai.org\/s\/*/;

export type ImageFormat = 'original' | 'jpg' | 'png' | 'webp';

export type OutputMode = 'files' | 'cbz';

export const DEFAULT_SUCCESSFUL_IMAGE_LIMIT = 1000;
export const MAX_SUCCESSFUL_IMAGE_LIMIT = 2000;

export const normalizeSuccessfulImageLimit = (limit: number | undefined) => {
  if (limit === undefined || !Number.isSafeInteger(limit) || limit < 0) {
    return DEFAULT_SUCCESSFUL_IMAGE_LIMIT;
  }
  return Math.min(limit, MAX_SUCCESSFUL_IMAGE_LIMIT);
};

export type Config = {
  intermediateDownloadPath: string;
  saveOriginalImages: boolean;
  saveGalleryInfo: boolean;
  filenameConflictAction: `${chrome.downloads.FilenameConflictAction}`;
  downloadInterval: number;
  successfulImageLimit: number;
  fileNameRule: string;
  imageFormat: ImageFormat;
  outputMode: OutputMode;
};

export const DEFAULT_CONFIG: Config = {
  intermediateDownloadPath: 'e-hentai helper/',
  saveOriginalImages: false,
  saveGalleryInfo: false,
  filenameConflictAction: 'uniquify',
  downloadInterval: 300,
  successfulImageLimit: DEFAULT_SUCCESSFUL_IMAGE_LIMIT,
  fileNameRule: '[index]',
  imageFormat: 'original',
  outputMode: 'files',
};
