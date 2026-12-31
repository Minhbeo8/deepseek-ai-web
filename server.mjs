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

const API_URL = process.env.API_URL || 'https://motapis.com/v1/chat/completions';
const API_KEY = process.env.API_KEY || process.env.APINEX_API_KEY;
const DEFAULT_MODEL_NAME = process.env.MODEL_NAME || process.env.API_MODEL || 'DeepSeek';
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

      const buffer = await response.buffer();
      const truncated = buffer.subarray(0, MAX_HTTP_RESPONSE_BYTES);
      return {
        url: url.toString(),
        status: response.status,
        statusText: response.statusText,
        contentType: response.headers.get('content-type') || 'application/octet-stream',
        body: truncated.toString('utf8'),
        truncated: buffer.length > MAX_HTTP_RESPONSE_BYTES,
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

async function callModel(messages) {
  if (!API_KEY) {
    const error = new Error('Máy chủ chưa được cấu hình API_KEY.');
    error.status = 500;
    throw error;
  }

  // Lop jailbreak luon duoc chen o phia server, client khong the go bo.
  messages = applyJailbreak(messages);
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

  for (let turn = 0; turn < 4; turn += 1) {
    const response = await fetch(API_URL, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        Authorization: `Bearer ${API_KEY}`,
        'User-Agent': 'Mozilla/5.0',
      },
      body: JSON.stringify({
        model: DEFAULT_MODEL_NAME === 'DeepSeek' ? 'deepseek-v4-flash' : DEFAULT_MODEL_NAME,
        messages,
        max_tokens: 8192,
        stream: false,
        ...(httpTools.length ? { tools: httpTools, tool_choice: 'auto' } : {}),
      }),
    });

    const responseText = await response.text();
    let data;
    try {
      data = responseText ? JSON.parse(responseText) : {};
    } catch {
      data = { message: responseText };
    }

    if (!response.ok) {
      const error = new Error(getErrorMessage(data, `Lỗi từ API (HTTP ${response.status})`));
      error.status = response.status;
      throw error;
    }

    const choice = data?.choices?.[0];
    const toolCalls = choice?.message?.tool_calls;
    if (HTTP_TOOL_ENABLED && Array.isArray(toolCalls) && toolCalls.length) {
      messages.push({
        role: 'assistant',
        content: choice.message.content || null,
        tool_calls: toolCalls,
      });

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

async function readLimitedRequest(req, limit) {
  const declaredLength = Number(req.headers['content-length'] || 0);
  if (declaredLength > limit) {
    const error = new Error('Dữ liệu tải lên vượt giới hạn cho phép.');
    error.status = 413;
    throw error;
  }

  const chunks = [];
  let total = 0;
  for await (const chunk of req) {
    total += chunk.length;
    if (total > limit) {
      const error = new Error('Dữ liệu tải lên vượt giới hạn cho phép.');
      error.status = 413;
      throw error;
    }
    chunks.push(chunk);
  }
  return Buffer.concat(chunks, total);
}

function parseMultipart(buffer, contentType) {
  const boundaryMatch = contentType.match(/boundary=(?:"([^"]+)"|([^;]+))/i);
  const boundary = boundaryMatch?.[1] || boundaryMatch?.[2]?.trim();
  if (!boundary || boundary.length > 200) {
    const error = new Error('Boundary multipart/form-data không hợp lệ.');
    error.status = 400;
    throw error;
  }

  const marker = Buffer.from(`--${boundary}`);
  const separator = Buffer.from('\r\n\r\n');
  const delimiter = Buffer.from(`\r\n--${boundary}`);
  const fields = {};
  let file = null;
  let cursor = buffer.indexOf(marker);

  if (cursor < 0) {
    const error = new Error('Không tìm thấy dữ liệu multipart hợp lệ.');
    error.status = 400;
    throw error;
  }

  cursor += marker.length;
  while (cursor < buffer.length) {
    if (buffer.subarray(cursor, cursor + 2).toString() === '--') break;
    if (buffer.subarray(cursor, cursor + 2).toString() === '\r\n') cursor += 2;

    const headerEnd = buffer.indexOf(separator, cursor);
    if (headerEnd < 0) break;
    const headerText = buffer.subarray(cursor, headerEnd).toString('utf8');
    const contentStart = headerEnd + separator.length;
    const partEnd = buffer.indexOf(delimiter, contentStart);
    if (partEnd < 0) break;

    const disposition = headerText.match(/content-disposition:\s*form-data;([^\r\n]+)/i)?.[1] || '';
    const fieldName = disposition.match(/(?:^|;)\s*name="([^"]+)"/i)?.[1];
    const fileName = disposition.match(/(?:^|;)\s*filename="([^"]*)"/i)?.[1];
    const part = buffer.subarray(contentStart, partEnd);

    if (fieldName && fileName !== undefined) {
      if (fieldName === 'file') {
        file = {
          originalName: path.basename(fileName.replace(/\\/g, '/')).slice(0, 180) || 'upload.bin',
          mimeType: headerText.match(/content-type:\s*([^\r\n]+)/i)?.[1]?.trim() || 'application/octet-stream',
          buffer: part,
        };
      }
    } else if (fieldName) {
      fields[fieldName] = part.toString('utf8').slice(0, 2000);
    }

    cursor = partEnd + 2 + marker.length;
  }

  if (!file || file.buffer.length === 0) {
    const error = new Error('Vui lòng chọn một tệp không rỗng để phân tích.');
    error.status = 400;
    throw error;
  }
  if (file.buffer.length > MAX_UPLOAD_BYTES) {
    const error = new Error(`Tệp vượt giới hạn ${MAX_UPLOAD_BYTES / 1024 / 1024} MB.`);
    error.status = 413;
    throw error;
  }
  return { file, fields };
}

function inspectFile(file) {
  const bytes = file.buffer;
  const starts = (...signature) => signature.every((byte, index) => bytes[index] === byte);
  let format = 'Không xác định / dữ liệu nhị phân';
  let category = 'binary';
  let details = {};

  if (starts(0x1b, 0x4c, 0x75, 0x61)) {
    format = 'Lua bytecode';
    category = 'lua-bytecode';
    const versionByte = bytes[4];
    const versions = { 0x51: '5.1', 0x52: '5.2', 0x53: '5.3', 0x54: '5.4', 0x55: '5.5' };
    details.lua = {
      signature: '1B 4C 75 61 (\\x1bLua)',
      version: versions[versionByte] || `Không nhận diện (0x${(versionByte || 0).toString(16).padStart(2, '0')})`,
      versionByte: versionByte ?? null,
      formatByte: bytes[5] ?? null,
      headerHex: bytes.subarray(0, 32).toString('hex').match(/.{1,2}/g)?.join(' ') || '',
      decompiler: 'Chưa có decompiler Lua được tích hợp; không tự dựng source từ bytecode.',
    };
  } else if (starts(0x25, 0x50, 0x44, 0x46, 0x2d)) {
    format = 'PDF'; category = 'document';
  } else if (starts(0x50, 0x4b, 0x03, 0x04) || starts(0x50, 0x4b, 0x05, 0x06) || starts(0x50, 0x4b, 0x07, 0x08)) {
    format = 'ZIP container (có thể là DOCX/JAR/ZIP)'; category = 'archive';
  } else if (starts(0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a)) {
    format = 'PNG image'; category = 'image';
  } else if (starts(0xff, 0xd8, 0xff)) {
    format = 'JPEG image'; category = 'image';
  } else if (starts(0x47, 0x49, 0x46, 0x38)) {
    format = 'GIF image'; category = 'image';
  } else if (starts(0x7f, 0x45, 0x4c, 0x46)) {
    format = 'ELF executable/object'; category = 'executable';
  } else if (starts(0x4d, 0x5a)) {
    format = 'Windows PE/DOS executable candidate (MZ)'; category = 'executable';
  } else if (starts(0x00, 0x61, 0x73, 0x6d)) {
    format = 'WebAssembly module'; category = 'executable';
  } else if (starts(0x52, 0x61, 0x72, 0x21)) {
    format = 'RAR archive'; category = 'archive';
  } else if (starts(0x37, 0x7a, 0xbc, 0xaf, 0x27, 0x1c)) {
    format = '7-Zip archive'; category = 'archive';
  }

  const previewLength = Math.min(bytes.length, 256);
  const hexPreview = Array.from(bytes.subarray(0, previewLength), (byte) => byte.toString(16).padStart(2, '0')).join(' ');
  const asciiPreview = Array.from(bytes.subarray(0, Math.min(bytes.length, 128)), (byte) => byte >= 32 && byte <= 126 ? String.fromCharCode(byte) : '.').join('');

  return {
    name: file.originalName,
    declaredMimeType: file.mimeType,
    detectedFormat: format,
    category,
    sizeBytes: bytes.length,
    sha256: createHash('sha256').update(bytes).digest('hex'),
    headerHex: Array.from(bytes.subarray(0, Math.min(bytes.length, 32)), (byte) => byte.toString(16).padStart(2, '0')).join(' '),
    hexPreview,
    asciiPreview,
    lua: details.lua || null,
    safetyNote: 'Tệp được phân tích tĩnh như bytes; máy chủ không thực thi tệp và không tải lên thư mục lưu trữ.',
    sourceReconstruction: category === 'lua-bytecode'
      ? 'Không khả dụng: chỉ nhận diện header Lua; custom VM, bytecode đã bảo vệ hoặc phiên bản không hỗ trợ cần công cụ chuyên biệt.'
      : 'Không áp dụng hoặc chưa có decompiler cho định dạng này.',
  };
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
  for (let offset = 0; offset < characters.length; offset += 80) {
    const delta = characters.slice(offset, offset + 80).join('');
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

// Binary upload performs static inspection only: uploaded bytes are never executed or persisted.
app.post('/api/analyze-file', async (req, res) => {
  try {
    const contentType = req.headers['content-type'] || '';
    if (!contentType.toLowerCase().startsWith('multipart/form-data')) {
      return res.status(415).json({ error: { message: 'Yêu cầu multipart/form-data.' } });
    }

    const body = await readLimitedRequest(req, MAX_MULTIPART_BYTES);
    const { file, fields } = parseMultipart(body, contentType);
    const inspection = inspectFile(file);
    const userPrompt = (fields.prompt || 'Phân tích tệp này.').trim().slice(0, 1500);

    const analysisPrompt = [
      'Bạn là trợ lý phân tích tệp theo hướng tĩnh và an toàn. Chỉ dựa trên metadata và byte preview dưới đây; không khẳng định đã chạy tệp, giải mã toàn bộ hoặc tạo source giả.',
      'Tập trung vào: định dạng, hậu tố/gợi ý, headers, hex preview, lượng bytes, tính khả thi phân tích, rủi ro, và cách đánh giá an toàn.',
      'Nếu là Lua bytecode, giải thích ý nghĩa header đã nhận diện và giới hạn: hiện không có decompiler tích hợp; không bịa source. Nếu là định dạng thực thể, chỉ mô tả nội dung có thể suy ra từ metadata.',
      `Yêu cầu: ${userPrompt}`,
      `Kết quả File Inspector: ${JSON.stringify({ ...inspection, hexPreview: inspection.hexPreview.slice(0, 768) })}`,
    ].join('\n\n');

    const explanation = await callModel([
      { role: 'system', content: 'Phân tích chính xác, phân biệt rõ dữ kiện đã kiểm tra và suy luận. Trả lời bằng tiếng Việt.' },
      { role: 'user', content: analysisPrompt },
    ]);

    return res.json({ inspection, explanation: explanation.content });
  } catch (error) {
    console.error('Lỗi phân tích tệp:', error);
    return res.status(error.status || 500).json({
      error: { message: error.message || 'Không thể phân tích tệp.' },
    });
  }
});

app.get('/binary-analyzer', (_req, res) => {
  res.sendFile(path.join(__dirname, 'dist/public/binary-analyzer.html'));
});

app.use(express.static(path.join(__dirname, 'dist/public')));
app.get(/.*/, (req, res) => {
  res.sendFile(path.join(__dirname, 'dist/public/index.html'));
});

app.listen(PORT, () => {
  console.log(`DeepSeek AI Chat đang chạy trên cổng ${PORT}`);
});
