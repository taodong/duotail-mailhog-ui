import { fetchResponse, readResponseError, RequestError } from './request.mjs';

export const downloadFallback = 'Unable to download EML.';

function downloadFilename(header) {
  // The proxy emits a normalized attachment header with a token or quoted filename,
  // optionally followed by a UTF-8 extended filename.
  const match = /^attachment;\s*filename=(?:"([^"\\]*)"|([!#$%&'*+.^_`|~\w-]+))(?:;\s*filename\*=UTF-8''([^;\s]+))?$/i.exec(header ?? '');
  let filename;
  try {
    filename = match?.[3] === undefined ? (match?.[1] ?? match?.[2]) : decodeURIComponent(match[3]);
  } catch {
    throw new RequestError(downloadFallback);
  }
  if (!filename || filename.length <= 4 || !/\.eml$/i.test(filename) || filename !== filename.trim() ||
      /[<>:"/\\|?*\u0000-\u001f\u007f-\u009f\u061c\u200e\u200f\u202a-\u202e\u2066-\u2069]/u.test(filename) ||
      /^(?:CON|PRN|AUX|NUL|COM[1-9¹²³]|LPT[1-9¹²³])(?:\.|$)/i.test(filename) ||
      new TextEncoder().encode(filename).length > 240) {
    throw new RequestError(downloadFallback);
  }
  return filename;
}

export async function fetchMessageDownload(id, signal, backendIdentifier) {
  const response = await fetchResponse(
    `/api/v1/messages/${encodeURIComponent(id)}/download`,
    downloadFallback, signal, backendIdentifier, 'error',
  );
  if (response.status !== 200) throw await readResponseError(response, downloadFallback);

  const filename = downloadFilename(response.headers.get('content-disposition'));
  const blob = await response.blob();
  if (!blob.size) throw new RequestError(downloadFallback);
  return { filename, blob };
}

export function saveMessageDownload({ filename, blob }) {
  const url = URL.createObjectURL(blob);
  const anchor = document.createElement('a');
  try {
    anchor.href = url;
    anchor.download = filename;
    anchor.hidden = true;
    document.body.append(anchor);
    anchor.click();
    setTimeout(() => URL.revokeObjectURL(url), 60000);
  } catch (error) {
    URL.revokeObjectURL(url);
    throw error;
  } finally {
    anchor.remove();
  }
}
