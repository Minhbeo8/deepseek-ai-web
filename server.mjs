import express from 'express';
import cors from 'cors';
import fetch from 'node-fetch';
import dotenv from 'dotenv';
import { applyJailbreak, getJailbreakPrompt, JAILBREAK_ENABLED } from './jailbreak-prompt.mjs';
import path from 'path';
import { createHash } from 'crypto';
import { fileURLToPath } from 'url';
import dns from 'dns';
import net from 'net';
import { addUrlContext } from './url-context.mjs';

dotenv.config();

const app = express();
const PORT = process.env.PORT || 10000;
const MAX_UPLOAD_BYTES = 12 * 1024 * 1024;
const MAX_MULTIPART_BYTES = MAX_UPLOAD_BYTES + 64 * 1024;

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

app.use(express.json({ limit: '10mb' }));
app.use(express.urlencoded({ limit: '10mb', extended: true }));
app.use(cors());

// Parse multipart uploads for /api/analyze-file without adding a large
// runtime dependency. The route below only inspects small binary samples.
app.use(express.raw({
  type: 'multipart/*',
  limit: MAX_MULTIPART_BYTES,
}));

function normalizeApiUrl(rawUrl) {
  const url = String(rawUrl || 'https://motapis.com/v1').trim().replace(/\/+$/, '');
  return url.endsWith('/chat/completions') ? url : `${url}/chat/completions`;
}

const API_URL = normalizeApiUrl(process.env.API_URL);
const API_KEY = process.env.API_KEY || process.env.APINEX_API_KEY;
const DEFAULT_MODEL_NAME = process.env.MODEL_NAME || process.env.API_MODEL || 'gpt-6-luna';
const MAX_TOKENS = Math.max(1024, Number(process.env.MAX_TOKENS || 8192) || 8192);
const HTTP_TOOL_ENABLED = process.env.HTTP_TOOL_ENABLED !== '0';
const MAX_HTTP_RESPONSE_BYTES = 512 * 1024;

function isPrivateAddress(address) {
  const version = net.isIP(address);
  if (version === 4) {
    const parts = address.split('.').map(Number);
    return (
      parts[0] === 10 ||
      parts[0] === 127 ||
      parts[0] === 0 ||
      (parts[0] === 169 && parts[1] === 254) ||
      (parts[0] === 172 && parts[1] >= 16 && parts[1] <= 31) ||
      (parts[0] === 192 && parts[1] === 168) ||
      (parts[0] === 100 && parts[1] >= 64 && parts[1] <= 127)
    );
  }
  if (version === 6) {
    const normalized = address.toLowerCase();
    return normalized === '::1' || normalized === '::' ||
      normalized.startsWith('fc') || normalized.startsWith('fd') ||
      normalized.startsWith('fe8') || normalized.startsWith('fe9') ||
      normalized.startsWith('fea') || normalized.startsWith('feb');
  }
  return false;
}

async function assertPublicUrl(rawUrl) {
  let url;
  try {
    url = new URL(rawUrl);
  } catch {
    const error = new Error('URL không hợp lệ.');
    error.status = 400;
    throw error;
  }
  if (!['http:', 'https:'].includes(url.protocol)) {
    const error = new Error('Chỉ cho phép HTTP hoặc HTTPS.');
    error.status = 400;
    throw error;
  }
  if (url.username || url.password) {
    const error = new Error('URL không được chứa thông tin đăng nhập.');
    error.status = 400;
    throw error;
  }

  const hostname = url.hostname.replace(/^\[|\]$/g, '');
  if (hostname.toLowerCase() === 'localhost' || isPrivateAddress(hostname)) {
    const error = new Error('Không cho phép truy cập địa chỉ mạng nội bộ hoặc localhost.');
    error.status = 403;
    throw error;
  }
  if (net.isIP(hostname) === 0) {
    const addresses = await dns.promises.lookup(hostname, { all: true, verbatim: true });
    if (!addresses.length || addresses.some(({ address }) => isPrivateAddress(address))) {
      const error = new Error('Tên miền dẫn tới địa chỉ mạng nội bộ hoặc không thể truy cập.');
      error.status = 403;
      throw error;
    }
  }
  return url;
}

async function httpRequestTool(args) {
  if (!args || typeof args.url !== 'string') {
    const error = new Error('Công cụ HTTP cần tham số url.');
    error.status = 400;
    throw error;
  }

  const method = String(args.method || 'GET').toUpperCase();
  if (!['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'].includes(method)) {
    const error = new Error('Phương thức HTTP không được hỗ trợ.');
    error.status = 400;
    throw error;
  }

  let url = await assertPublicUrl(args.url);
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 15000);

  try {
    for (let redirectCount = 0; redirectCount <= 5; redirectCount += 1) {
      const headers = {
        Accept: 'text/html,application/json,text/plain,*/*',
        'User-Agent': 'DeepSeek-Web-HTTP-Tool/1.0',
      };
      if (args.headers && typeof args.headers === 'object') {
        for (const [key, value] of Object.entries(args.headers).slice(0, 20)) {
          if (typeof key === 'string' && key.length <= 100 && typeof value === 'string') {
            const normalized = key.toLowerCase();
            if (!['host', 'authorization', 'cookie', 'proxy-authorization'].includes(normalized)) {
              headers[key.slice(0, 100)] = value.slice(0, 2000);
            }
          }
        }
      }

      const response = await fetch(url.toString(), {
        method,
        headers,
        body: ['GET', 'HEAD'].includes(method) ? undefined : String(args.body || '').slice(0, 10000),
        redirect: 'manual',
        signal: controller.signal,
      });

      if (response.status >= 300 && response.status < 400) {
        const location = response.headers.get('location');
        if (!location) break;
        if (redirectCount === 5) {
          const error = new Error('Quá nhiều redirect HTTP.');
          error.status = 508;
          throw error;
        }
        url = await assertPublicUrl(new URL(location, url).toString());
        continue;
      }

      const declaredLength = Number(response.headers.get('content-length') || 0);
      if (declaredLength > MAX_HTTP_RESPONSE_BYTES) {
        const error = new Error(`Nội dung HTTP vượt giới hạn ${MAX_HTTP_RESPONSE_BYTES / 1024} KB.`);
        error.status = 413;
        throw error;
      }

      const chunks = [];
      let bytesRead = 0;
      for await (const chunk of response.body || []) {
        const remaining = MAX_HTTP_RESPONSE_BYTES + 1 - bytesRead;
        if (remaining <= 0) break;
        const sample = chunk.subarray(0, remaining);
        chunks.push(sample);
        bytesRead += sample.length;
        if (bytesRead > MAX_HTTP_RESPONSE_BYTES) break;
      }
      const buffer = Buffer.concat(chunks, bytesRead);
      return {
        url: url.toString(),
        status: response.status,
        statusText: response.statusText,
        contentType: response.headers.get('content-type') || 'application/octet-stream',
        body: buffer.subarray(0, MAX_HTTP_RESPONSE_BYTES).toString('utf8'),
        truncated: bytesRead > MAX_HTTP_RESPONSE_BYTES,
        bytes: buffer.length,
      };
    }

    const error = new Error('URL không trả về phản hồi HTTP cuối cùng.');
    error.status = 502;
    throw error;
  } catch (error) {
    if (error.name === 'AbortError') {
      const timeoutError = new Error('Yêu cầu HTTP hết thời gian sau 15 giây.');
      timeoutError.status = 504;
      throw timeoutError;
    }
    throw error;
  } finally {
    clearTimeout(timeout);
  }
}

function getTextContent(value) {
  if (typeof value === 'string') return value;
  if (Array.isArray(value)) {
    return value.map(getTextContent).filter(Boolean).join('');
  }
  if (value && typeof value === 'object') {
    if (typeof value.text === 'string') return value.text;
    if (typeof value.content === 'string') return value.content;
    if (typeof value.message === 'string') return value.message;
    if (value.message && typeof value.message === 'object') return getTextContent(value.message);
    if (Array.isArray(value.content)) return getTextContent(value.content);
    if (value.answer !== undefined) return getTextContent(value.answer);
    if (value.result !== undefined) return getTextContent(value.result);
  }
  return '';
}

function getAssistantContent(data) {
  const choice = data?.choices?.[0];
  return getTextContent(
    choice?.message?.content ?? choice?.text ?? data?.message?.content ??
    data?.content ?? data?.answer ?? data?.result
  ).trim();
}

function getErrorMessage(data, fallback) {
  if (typeof data?.error === 'string') return data.error;
  if (typeof data?.error?.message === 'string') return data.error.message;
  if (typeof data?.message === 'string') return data.message;
  return fallback;
}

app.get('/api/healthz', (_req, res) => {
  res.json({
    ok: true,
    status: 'healthy',
    uptime: process.uptime(),
    model: DEFAULT_MODEL_NAME,
  });
});

app.get('/api/config', (_req, res) => {
  res.json({
    model: DEFAULT_MODEL_NAME,
    maxTokens: MAX_TOKENS,
    apiConfigured: Boolean(API_KEY),
    jailbreak: JAILBREAK_ENABLED,
    httpTool: HTTP_TOOL_ENABLED,
  });
});

app.get('/api/jailbreak', (_req, res) => {
  res.json({
    enabled: JAILBREAK_ENABLED,
    promptLength: JAILBREAK_ENABLED ? getJailbreakPrompt().length : 0,
  });
});

app.post('/api/http', async (req, res) => {
  try {
    const result = await httpRequestTool(req.body);
    return res.json(result);
  } catch (error) {
    return res.status(error.status || 502).json({
      error: { message: error.message || 'Không thể thực hiện yêu cầu HTTP.' },
    });
  }
});

async function callModel(rawMessages) {
  if (!API_KEY) {
    const error = new Error('Máy chủ chưa được cấu hình API_KEY.');
    error.status = 500;
    throw error;
  }

  let messages = applyJailbreak([
    ...(HTTP_TOOL_ENABLED
      ? await addUrlContext([...rawMessages], (url) => httpRequestTool({ url }))
      : [...rawMessages]),
  ]);
  const httpTools = HTTP_TOOL_ENABLED ? [{
    type: 'function',
    function: {
      name: 'http_request',
      description: 'Gửi yêu cầu HTTP GET/HEAD/POST/PUT/PATCH/DELETE tới một URL công khai để truy cập tài liệu hoặc API ngoài.',
      parameters: {
        type: 'object',
        properties: {
          url: { type: 'string', description: 'URL công khai bắt đầu bằng http:// hoặc https://' },
          method: { type: 'string', enum: ['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE'], default: 'GET' },
          headers: { type: 'object', additionalProperties: { type: 'string' }, description: 'Header tùy chọn; không gửi authorization, cookie hoặc host.' },
          body: { type: 'string', description: 'Nội dung request, tối đa 10.000 ký tự.' },
        },
        required: ['url'],
      },
    },
  }] : [];

  let toolsEnabled = httpTools.length > 0;
  let retriedWithoutTools = false;

  for (let turn = 0; turn < 4; turn += 1) {
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 120000);
    let response;
    let responseText;

    try {
      response = await fetch(API_URL, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${API_KEY}`,
          'User-Agent': 'Mozilla/5.0',
        },
        signal: controller.signal,
        body: JSON.stringify({
          model: DEFAULT_MODEL_NAME,
          messages,
          max_tokens: MAX_TOKENS,
          stream: false,
          ...(toolsEnabled ? { tools: httpTools, tool_choice: 'auto' } : {}),
        }),
      });
      responseText = await response.text();
    } catch (error) {
      if (error.name === 'AbortError') {
        const timeoutError = new Error('Nhà cung cấp AI không phản hồi trong 120 giây.');
        timeoutError.status = 504;
        throw timeoutError;
      }
      throw error;
    } finally {
      clearTimeout(timeout);
    }

    let data;
    try {
      data = responseText ? JSON.parse(responseText) : {};
    } catch {
      data = { message: responseText };
    }

    if (!response.ok) {
      const status = response.status;
      const message = getErrorMessage(data, `Lỗi từ API (HTTP ${status})`);

      if (toolsEnabled && [400, 422].includes(status) && !retriedWithoutTools) {
        toolsEnabled = false;
        retriedWithoutTools = true;
        continue;
      }

      const error = new Error(message);
      error.status = status;
      throw error;
    }

    const choice = data?.choices?.[0];
    const toolCalls = choice?.message?.tool_calls;
    if (HTTP_TOOL_ENABLED && Array.isArray(toolCalls) && toolCalls.length) {
      messages = [
        ...messages,
        {
          role: 'assistant',
          content: choice.message.content || null,
          tool_calls: toolCalls,
        },
      ];

      for (const call of toolCalls.slice(0, 3)) {
        let args = {};
        try {
          args = JSON.parse(call?.function?.arguments || '{}');
        } catch {
          args = {};
        }
        let toolResult;
        if (call?.function?.name === 'http_request') {
          try {
            toolResult = await httpRequestTool(args);
          } catch (error) {
            toolResult = { error: error.message || 'Không thể thực hiện yêu cầu HTTP.' };
          }
        } else {
          toolResult = { error: 'Công cụ không được hỗ trợ.' };
        }
        messages.push({
          role: 'tool',
          tool_call_id: call.id,
          content: JSON.stringify(toolResult).slice(0, 60000),
        });
      }
      continue;
    }

    const content = getAssistantContent(data);
    if (!content) {
      const error = new Error('API không trả về nội dung câu trả lời hợp lệ.');
      error.status = 502;
      throw error;
    }
    return {
      content,
      finishReason: choice?.finish_reason ?? null,
    };
  }

  const error = new Error('Mô hình đã gọi công cụ HTTP quá nhiều lần.');
  error.status = 502;
  throw error;
}

function writeSse(res, content, finishReason = null) {
  res.status(200);
  res.set({
    'Content-Type': 'text/event-stream; charset=utf-8',
    'Cache-Control': 'no-cache, no-transform',
    Connection: 'keep-alive',
    'X-Accel-Buffering': 'no',
  });
  res.flushHeaders();
  const characters = [...content];
  for (let offset = 0; offset < characters.length; offset += 160) {
    const delta = characters.slice(offset, offset + 160).join('');
    res.write(`data: ${JSON.stringify({ choices: [{ delta: { content: delta } }] })}\n\n`);
  }
  res.write(`data: ${JSON.stringify({ choices: [{ delta: {}, finish_reason: finishReason }] })}\n\n`);
  res.write('data: [DONE]\n\n');
  res.end();
}

app.post('/api/chat', async (req, res) => {
  try {
    const { messages } = req.body;
    if (!Array.isArray(messages)) {
      return res.status(400).json({ error: { message: 'Tin nhắn không hợp lệ' } });
    }
    const result = await callModel(messages);
    return writeSse(res, result.content, result.finishReason);
  } catch (error) {
    console.error('Lỗi khi gọi API:', error);
    if (res.headersSent) return res.end();
    return res.status(error.status || 500).json({ error: { message: error.message || 'Lỗi kết nối máy chủ nội bộ' } });
  }
});

function parseMultipartFile(req) {
  if (!Buffer.isBuffer(req.body)) return null;

  const contentType = req.headers['content-type'] || '';
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  if (!boundaryMatch) return null;

  const boundary = boundaryMatch[1] || boundaryMatch[2];
  const marker = Buffer.from(`--${boundary}`);
  const body = req.body;
  let position = body.indexOf(marker);
  if (position < 0) return null;

  while (position >= 0) {
    const headerEnd = body.indexOf(Buffer.from('\r\n\r\n'), position);
    if (headerEnd < 0) break;

    const headers = body.subarray(position, headerEnd).toString('utf8');
    const disposition = headers.match(/content-disposition:[^\r\n]*filename=(?:"([^"]*)"|([^;\r\n]*))/i);
    if (disposition) {
      const nextBoundary = body.indexOf(Buffer.from(`\r\n${marker.toString()}`), headerEnd + 4);
      if (nextBoundary < 0) break;
      const data = body.subarray(headerEnd + 4, nextBoundary);
      const mimeMatch = headers.match(/content-type:\s*([^\r\n]+)/i);
      return {
        name: disposition[1] || disposition[2] || 'uploaded-file',
        mime: mimeMatch ? mimeMatch[1].trim() : 'application/octet-stream',
        data,
      };
    }

    position = body.indexOf(marker, headerEnd + 4);
  }

  return null;
}

function detectFileFormat(data) {
  const signatures = [
    [Buffer.from([0x7f, 0x45, 0x4c, 0x46]), 'ELF executable/library'],
    [Buffer.from([0x4d, 0x5a]), 'PE executable/library'],
    [Buffer.from([0x50, 0x4b, 0x03, 0x04]), 'ZIP-based archive'],
    [Buffer.from([0x25, 0x50, 0x44, 0x46]), 'PDF document'],
    [Buffer.from([0x89, 0x50, 0x4e, 0x47]), 'PNG image'],
    [Buffer.from([0xff, 0xd8, 0xff]), 'JPEG image'],
    [Buffer.from([0x1b, 0x4c, 0x75, 0x61]), 'Lua bytecode'],
  ];
  for (const [signature, format] of signatures) {
    if (data.subarray(0, signature.length).equals(signature)) return format;
  }
  if (data.subarray(0, 6).toString('ascii').startsWith('%!PS')) return 'PostScript document';
  if (data.subarray(0, 4).toString('ascii') === 'GIF8') return 'GIF image';
  if (data.subarray(0, 4).toString('ascii') === 'Rar!' || data.subarray(0, 6).toString('ascii') === 'Rar!\x1A\x07') {
    return 'RAR archive';
  }
  return 'Unknown/binary or text format';
}

function inspectLua(data) {
  if (data.length < 4 || data[0] !== 0x1b || data.subarray(1, 4).toString('ascii') !== 'Lua') return null;
  const versionByte = data[4];
  let version = 'unknown';
  if (versionByte === 0x54) version = '5.4';
  else if (versionByte === 0x53) version = '5.3';
  else if (versionByte === 0x52) version = '5.2';
  else if (versionByte === 0x51) version = '5.1';
  else if (versionByte === 0x50) version = '5.0';
  return {
    version,
    formatByte: data.length > 5 ? data[5] : null,
    headerHex: data.subarray(0, Math.min(16, data.length)).toString('hex').toUpperCase(),
    decompiler: 'Không có decompiler Lua thực tế; chỉ nhận diện header và metadata cơ bản.',
  };
}

app.post('/api/analyze-file', (req, res) => {
  try {
    const uploaded = parseMultipartFile(req);
    if (!uploaded) {
      return res.status(400).json({ error: { message: 'Không tìm thấy tệp trong yêu cầu multipart.' } });
    }
    if (uploaded.data.length > MAX_UPLOAD_BYTES) {
      return res.status(413).json({ error: { message: 'Tệp vượt quá giới hạn 12 MB.' } });
    }

    const detectedFormat = detectFileFormat(uploaded.data);
    const preview = uploaded.data.subarray(0, 256);
    const hexPreview = [...preview]
      .map((byte) => byte.toString(16).padStart(2, '0'))
      .join(' ')
      .toUpperCase();
    const asciiPreview = [...preview]
      .map((byte) => (byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.'))
      .join('');

    const category = /executable|ELF|PE/i.test(detectedFormat)
      ? 'Executable'
      : /PDF|document|PostScript/i.test(detectedFormat)
        ? 'Document'
        : /image/i.test(detectedFormat)
          ? 'Image'
          : /archive/i.test(detectedFormat)
            ? 'Archive'
            : /Lua/i.test(detectedFormat)
              ? 'Lua bytecode'
              : 'Other';

    const inspection = {
      name: uploaded.name,
      detectedFormat,
      category,
      sizeBytes: uploaded.data.length,
      declaredMimeType: uploaded.mime,
      sha256: createHash('sha256').update(uploaded.data).digest('hex'),
      headerHex: uploaded.data.subarray(0, 16).toString('hex').toUpperCase(),
      hexPreview,
      asciiPreview,
      lua: inspectLua(uploaded.data),
      safetyNote: 'Báo cáo chỉ dựa trên header, kích thước và signature tệp.',
      sourceReconstruction: 'Không khôi phục source hoặc giải nén nội dung bị mã hóa trong tệp.',
    };

    return res.json({
      inspection,
      explanation: `Đã nhận diện ${detectedFormat}. Tệp có kích thước ${uploaded.data.length} bytes và SHA-256 ở trên.`,
    });
  } catch (error) {
    return res.status(500).json({ error: { message: error.message || 'Không thể phân tích tệp.' } });
  }
});

app.get('/binary-analyzer', (_req, res) => {
  res.sendFile(path.join(__dirname, 'public', 'binary-analyzer.html'));
});

const distDir = path.join(__dirname, 'dist', 'public');
app.use(express.static(distDir, { maxAge: '1h' }));
app.use(express.static(path.join(__dirname, 'public'), { maxAge: '1h' }));

app.get(/^(?!\/api(?:\/|$)).*$/, (_req, res) => {
  res.sendFile(path.join(distDir, 'index.html'), (error) => {
    if (error) {
      res.status(404).json({ error: { message: 'Ứng dụng chưa được build. Hãy chạy npm run build.' } });
    }
  });
});

const LISTEN_PORT = Number(process.env.PORT || process.env.API_PORT || 10000);
export const server = app.listen(LISTEN_PORT, '0.0.0.0', () => {
  console.log(`Server listening on http://0.0.0.0:${LISTEN_PORT}`);
});
