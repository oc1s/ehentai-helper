import type { DownloadJobPayload } from './types';

type DownloadResponse = { ok: boolean; error?: 'storage-full' | 'failed' };

const sendDownloadMessage = (type: string, extra?: Record<string, unknown>) =>
  new Promise<DownloadResponse | undefined>((resolve) => {
    chrome.runtime.sendMessage({ type, ...extra }, (response) => {
      resolve(chrome.runtime.lastError ? undefined : response);
    });
  });

export const startDownload = (payload: DownloadJobPayload) =>
  sendDownloadMessage('start-download', { payload, mode: 'full' });

export const resumeDownload = (payload: DownloadJobPayload) =>
  sendDownloadMessage('resume-download', { payload, mode: 'resume' });

export const retryFailedDownload = (payload: DownloadJobPayload) =>
  sendDownloadMessage('retry-failed', { payload, mode: 'retry' });

export const cancelDownload = (taskId?: string) =>
  sendDownloadMessage('cancel-download', { taskId });

export const clearDownloadTask = (taskId?: string) =>
  sendDownloadMessage('clear-download-task', { taskId });

export const deleteHistory = (url: string | null) =>
  sendDownloadMessage('delete-download-history', { url });

export const reconcileGallery = (galleryUrl: string) =>
  sendDownloadMessage('reconcile-gallery', { galleryUrl });
