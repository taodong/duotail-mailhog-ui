import { fetchResponse, readResponseError } from './request.mjs';

export const deleteFallback = 'Unable to delete message.';

// The request is never aborted: once sent, MailHog may delete the message regardless.
export async function deleteMessage(id, backendIdentifier) {
  const response = await fetchResponse(
    `/api/v1/messages/${encodeURIComponent(id)}`,
    deleteFallback, undefined, backendIdentifier, 'error', 'DELETE',
  );
  if (response.status !== 200) throw await readResponseError(response, deleteFallback);
  await response.body?.cancel().catch(() => {});
}
