# Botanical Warfare — bản máy chủ Node.js (Solare)

Server Node.js một file `server.mjs` (không cần npm install, Node >= 22.5,
khuyến nghị 24) phục vụ game trong `public/` + API `/api/actions`, database
SQLite file `data/botanical-warfare.db`. Cổng đọc từ biến `PORT` do Solare
cấp; mã admin và khóa Google/Facebook/OTP đọc từ file `.env` (mẫu:
`.env.example`).

Khởi động: `node server.mjs` (hoặc `npm start`).
Đẩy lên GitHub: toàn bộ nội dung thư mục này nằm ở gốc repo
(`server.mjs` ở gốc) để Solare clone; không đưa `.env`/database/khóa bí
mật lên repo công khai (`.gitignore` đã chặn sẵn).
Hướng dẫn từng bước tiếng Việt: `HUONG-DAN-SOLARE.md`.
