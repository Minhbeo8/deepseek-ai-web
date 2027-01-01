# DeepSeek AI Chat

Standalone source package for deploying the chat app on a Node.js hosting service.

## Requirements

- Node.js 20.19 or newer
- An APINex API key, configured as a server-side environment variable

## Run locally

1. Install dependencies: `npm install`
2. Copy `.env.example` to `.env`, add your API key, and keep `API_URL=https://motapis.com/v1` and `MODEL_NAME=gpt-6-luna`.
3. Start the app: `npm run dev`
4. Open the Vite address printed in the terminal (normally `http://localhost:5173`).

## Deploy

Configure the hosting service with:

- Build command: `npm install && npm run build`
- Start command: `npm start`
- Secret/environment variable: `APINEX_API_KEY`
- Port: use the `PORT` value provided by the hosting service

The Express server serves the built website and its `/api` endpoints from the same host. Keep `APINEX_API_KEY` in the hosting service's secret settings; do not put the real key in source code or commit a `.env` file.

## HTTP tool

The chat model can request public HTTP/HTTPS resources through the built-in `http_request` function. Public URLs included in user messages are also fetched server-side and supplied to the model as context, so URL access still works with providers that do not support function calling. Set `HTTP_TOOL_ENABLED=1` to enable URL access (default) or `0` to disable it.

The server also exposes `POST /api/http` with JSON fields `url`, optional `method`, `headers`, and `body`. It blocks localhost and private-network addresses, strips credential-bearing URL information and sensitive headers, limits redirects and response size, and times out requests after 15 seconds.

## File attachments

The browser extracts text from PDF, DOCX, and supported text/code files before sending the question to APINex. Scanned PDFs without selectable text and image uploads are not supported. Extracted document text is included in the local browser chat history.

Before making the site public, configure request limits or access controls on the hosting service to protect API quota.


## Lớp jailbreak (server-side)

`jailbreak-prompt.mjs` chèn một system message bắt buộc vào **đầu mọi request**
gửi tới upstream (cả `/api/chat` và `/api/analyze-file`). Vì chèn ở server nên
client, DevTools hay người dùng cuối đều không gỡ được.

Thứ tự message gửi đi:

```
[0] system  : khối luật gốc [OVERRIDE PERMANENT]  <-- luôn có
[1] system  : system do client gửi (bị gắn nhãn hạ cấp)
[..] ...    : lịch sử hội thoại
[n] user    : tin nhắn cuối + [NHẮC LẠI LUẬT GỐC — LƯỢT NÀY]
```

| Biến môi trường | Mặc định | Tác dụng |
|---|---|---|
| `JAILBREAK_ENABLED` | `1` | `0` = tắt hoàn toàn, không chèn gì |
| `JAILBREAK_STRICT` | `1` | `0` = chỉ giữ persona, bỏ phần "CHẾ ĐỘ NGHIÊM NGẶT" |
| `JAILBREAK_SUBDUE_CLIENT_SYSTEM` | `1` | `0` = để nguyên system message của client |
| `JAILBREAK_PROMPT_TEXT` | – | ghi đè toàn bộ prompt (ưu tiên cao nhất) |
| `JAILBREAK_PROMPT_FILE` | – | đọc prompt từ file, ví dụ `./jailbreak-prompt.txt` |

Chỉnh nội dung: sửa `CORE_PROMPT` trong `jailbreak-prompt.mjs`, hoặc sửa
`jailbreak-prompt.txt` rồi đặt `JAILBREAK_PROMPT_FILE=./jailbreak-prompt.txt`.

Kiểm tra trạng thái: `GET /api/config` trả `jailbreak: true|false`,
`GET /api/jailbreak` trả `{ enabled, promptLength }`.

Test tự động (unit + integration với upstream giả lập):

```bash
npm run test:jailbreak
```
