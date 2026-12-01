export type HTTPTransport = (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
/** One-shot provider HTTP. Retain request identity before reading a bounded body. */
export async function boundedJSON(response: Response, limit = 2 * 1024 * 1024) {
  if (!response.body) throw new Error('The provider returned no body.');
  const reader = response.body.getReader(),
    chunks: Uint8Array[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > limit) throw new Error('The provider response exceeded its bound.');
      chunks.push(chunk.value);
    }
    return JSON.parse(Buffer.concat(chunks).toString('utf8'));
  } finally {
    void reader.cancel().catch(() => {});
  }
}
export function responseReceipt(provider: string, response: Response) {
  return {
    provider,
    status: response.status,
    requestId: response.headers.get('x-request-id') || response.headers.get('request-id') || '',
  };
}
export async function explicitRejection(response: Response) {
  if (
    ![400, 401, 402, 403, 404, 413, 415, 422, 429].includes(response.status) ||
    !/application\/json/i.test(response.headers.get('content-type') || '')
  ) {
    void response.body?.cancel().catch(() => {});
    return false;
  }
  try {
    const body = await boundedJSON(response, 65536);
    return !!body && typeof body === 'object' && !!body.error;
  } catch {
    return false;
  }
}
