const MAX_INLINE_URLS = 3;
const MAX_INLINE_URL_CONTENT_CHARS = 12000;

export function findUrls(messages) {
  const found = new Set();
  for (const message of [...messages].reverse()) {
    if (message?.role !== 'user' || typeof message.content !== 'string') continue;
    for (const match of message.content.matchAll(/https?:\/\/[^\s<>"'`]+/gi)) {
      const candidate = match[0].replace(/[),.!?;:\]]+$/, '');
      try {
        const url = new URL(candidate);
        if (['http:', 'https:'].includes(url.protocol)) found.add(url.toString());
      } catch {
        // Ignore URL-like text that is not a valid URL.
      }
      if (found.size >= MAX_INLINE_URLS) return [...found];
    }
  }
  return [...found];
}

export async function addUrlContext(messages, fetchUrl) {
  const urls = findUrls(messages);
  if (!urls.length) return messages;

  const results = [];
  for (const url of urls) {
    try {
      const result = await fetchUrl(url);
      results.push(
        `URL: ${result.url}\nHTTP: ${result.status} ${result.statusText}\n` +
        `Content-Type: ${result.contentType}\nNội dung${result.truncated ? ' (đã rút gọn)' : ''}:\n` +
        result.body.slice(0, MAX_INLINE_URL_CONTENT_CHARS)
      );
    } catch (error) {
      results.push(`URL: ${url}\nKhông thể tải nội dung: ${error.message || 'Lỗi không xác định.'}`);
    }
  }

  return [
    ...messages,
    {
      role: 'user',
      content: `Nội dung URL được máy chủ truy cập trực tiếp để tham khảo:\n\n${results.join('\n\n---\n\n')}`,
    },
  ];
}
