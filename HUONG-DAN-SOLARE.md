# Đưa Botanical Warfare lên máy chủ "data sever AI" trên Solare

Gói này chạy trên máy Node.js miễn phí **data sever AI** của Madison tại
me.solare.cc. Server là **một file duy nhất `server.mjs`** — không cần
`npm install`, không cần cài thêm thư viện. Database là file SQLite
`data/botanical-warfare.db` nằm ngay trên máy đó: tài khoản, tiến trình,
thách đấu online, bảng xếp hạng, admin đều lưu thật trong file này.

## Trong gói có gì

| File / thư mục | Việc của nó |
|---|---|
| `server.mjs` | Server Node.js: phục vụ game + API tài khoản/Google/Facebook/OTP/thách đấu/admin |
| `public/` | Game đã build sẵn (hình ảnh, âm thanh, giao diện) |
| `data/` | Database SQLite tự tạo ở lần chạy đầu — **không xóa khi cập nhật game** |
| `package.json` | Lệnh khởi động `npm start` (= `node server.mjs`), file chính `server.mjs` |
| `.env.example` | Mẫu file cấu hình bí mật — sao chép thành `.env` rồi điền |
| `.gitignore` | Chặn `.env` và database khỏi repo Git công khai |
| `HUONG-DAN-SOLARE.md` | File này |

## Bước 1 — Đưa gói lên máy data sever AI

### Cách A — Repo Git công khai (Solare tự clone)

1. Tạo repo GitHub công khai tên `botanical-warfare`, đẩy **toàn bộ nội
   dung thư mục gói này** lên gốc repo — `server.mjs` phải nằm ở gốc repo,
   không lồng thêm thư mục con.
2. Repo công khai nên tuyệt đối không đưa file `.env`, database
   `data/*.db` hay bất kỳ khóa bí mật nào lên Git (file `.gitignore` trong
   gói đã chặn sẵn; `.env.example` chỉ chứa giá trị mẫu). Mã admin và các
   khóa bí mật chỉ đặt ở `.env`/biến môi trường trên Solare (Bước 2).
3. Trên Solare, chọn nguồn Git, dán địa chỉ repo `botanical-warfare` và
   cấp quyền truy cập repo để Solare clone về máy **data sever AI**.
4. Cập nhật game sau này: đẩy bản mới lên GitHub rồi cho Solare
   pull/redeploy — giữ nguyên `data/` và `.env` trên máy (xem mục
   "Sao lưu và cập nhật").

### Cách B — Tải file zip lên thủ công

1. Vào me.solare.cc → máy **data sever AI** → mục **Files** (Quản lý file).
2. Nếu trong máy còn file cũ của dự án khác, chuyển chúng vào một thư mục
   riêng (ví dụ `cu/`) để thư mục gốc sạch.
3. Bấm **Upload**, chọn file `botanical-warfare-solare.zip`.
4. Bấm chuột phải (hoặc nút ⋯) vào file zip → **Unarchive / Extract /
   Giải nén**. Sau khi giải nén, thư mục gốc phải thấy `server.mjs`,
   `public/`, `data/`, `package.json`, `.env.example`.
5. Xóa file zip sau khi giải nén xong cho nhẹ máy (không bắt buộc).

## Bước 2 — Tạo file .env chứa mã admin

1. Trong Files, bấm **New File**, đặt tên đúng là `.env`
   (nếu panel không cho tạo file bắt đầu bằng dấu chấm: đổi tên
   `.env.example` thành `.env` rồi sửa nội dung).
2. Nội dung tối thiểu — tự nghĩ một mã dài, khó đoán, chỉ mình Madison biết:

   ```
   ADMIN_SETUP_CODE=doi-thanh-ma-cua-rieng-ban
   ```

3. Lưu file. **Không gửi file .env cho ai, không chụp đăng công khai.**
   Mã này là chìa khóa lập tài khoản admin `vithanh`; ai biết mã và đăng ký
   trước sẽ chiếm được admin.

Khóa Google/Facebook/OTP điền thêm vào chính file `.env` này theo mẫu trong
`.env.example`, hoặc nhập trong game ở **Bảng quản trị → Tích hợp đăng
nhập** sau khi đã có admin. Google Client ID và Facebook App ID của Madison
đã tích hợp sẵn trong game, không cần nhập lại.

## Bước 3 — Đặt lệnh khởi động

Vào mục **Startup** của máy:

- **Node.js version**: chọn **24** (tối thiểu 22.5 — server cần `node:sqlite`
  có sẵn trong Node; chọn bản cũ hơn sẽ báo lỗi rõ ràng trong Console).
- **Main file / App entry**: `server.mjs`
- **Start command** (nếu panel cho sửa): `node server.mjs`
  (hoặc `npm start` — hai lệnh như nhau).

Không cần điền cổng (port) ở đâu cả: Solare tự cấp qua biến môi trường
`PORT`, server tự đọc. Địa chỉ chơi game là địa chỉ Solare cấp cho máy
(IP:cổng hoặc tên miền phụ hiện trong panel).

## Bước 4 — Khởi động và kiểm tra

1. Bấm **Start / Restart** máy.
2. Mở **Console**, chờ thấy 3 dòng:

   ```
   [Botanical Warfare] Game đang chạy tại http://0.0.0.0:<cổng> …
   [Botanical Warfare] Database SQLite: …/data/botanical-warfare.db
   [Botanical Warfare] ADMIN_SETUP_CODE đã đặt: …
   ```

   Nếu dòng thứ ba báo **CHƯA đặt ADMIN_SETUP_CODE** thì file `.env` chưa
   đúng tên hoặc chưa lưu — sửa rồi Restart.
3. Mở địa chỉ máy Solare cấp trên điện thoại: game hiện ra là server đã chạy.
   Kiểm tra nhanh: mở thêm `/api/health` ở cuối địa chỉ, thấy
   `{"ok":true,…}` là API sống.

## Bước 5 — Lập admin vithanh (làm ngay lần đầu)

1. Trong game, vào **Tài khoản → Đăng ký**.
2. Tên đăng nhập: `vithanh`, mật khẩu tự chọn, và ô **Mã thiết lập admin**
   nhập đúng mã đã đặt trong `.env`.
3. Đăng ký xong là admin: vô hạn vàng/nguyên liệu/mảnh, mở được Bảng quản
   trị (xem mọi tài khoản, cấp tài nguyên, nhập khóa Google/Facebook/OTP).

Người chơi khác đăng ký bình thường, không cần mã. Tên `vithanh` ai đăng ký
mà không có mã sẽ bị server từ chối.

## Đăng nhập Google / Facebook / số điện thoại trên máy Solare

- **Tài khoản tên + mật khẩu**: chạy ngay, không cần cấu hình gì thêm.
- **Google**: nút đăng nhập dùng Client ID đã tích hợp sẵn, nhưng Google chỉ
  chấp nhận khi game chạy trên **địa chỉ https cố định** đã khai trong
  Google Cloud Console (Authorized JavaScript origin + redirect URI).
  Địa chỉ IP:cổng dạng http của Solare **không** đăng nhập Google được —
  cần gắn tên miền https (mục dưới) rồi khai đúng địa chỉ đó. Muốn dùng
  luồng chuyển hướng OAuth thì điền thêm `GOOGLE_CLIENT_SECRET` và
  `GOOGLE_REDIRECT_URI` vào `.env` (xem `.env.example`).
- **Facebook**: điền `FACEBOOK_APP_SECRET` vào `.env` hoặc Bảng quản trị;
  app Facebook cũng cần địa chỉ https và chuyển sang Live thì người ngoài
  mới đăng nhập được.
- **Số điện thoại OTP**: cần nhà cung cấp SMS (Twilio hoặc webhook) — điền
  các dòng `OTP_…` trong `.env`. Chưa điền thì nút OTP báo chưa cấu hình,
  các cách đăng nhập khác không ảnh hưởng.

## Gắn tên miền botanical-warfare.online

Máy Solare cấp địa chỉ dạng IP:cổng; tên miền riêng muốn mở không kèm cổng
và có https thì cần một lớp đứng trước:

- Nếu panel Solare có mục gắn **domain/subdomain + SSL** cho máy: gắn
  `botanical-warfare.online` ở đó, trỏ DNS tại tenten.vn theo hướng dẫn của
  panel. Đây là cách gọn nhất nếu Solare hỗ trợ.
- Nếu Solare không hỗ trợ: giữ tên miền ở Cloudflare (nameserver
  heather/olof.ns.cloudflare.com đã cấp) và tạo bản ghi trỏ về IP của máy
  Solare. Lưu ý Cloudflare chỉ proxy được một số cổng nhất định
  (http: 8080, 8880, 2052, 2082, 2086, 2095; https: 8443, 2053, 2083, 2087,
  2096) — cổng Solare cấp nằm trong danh sách này thì tên miền mở được
  không cần ghi cổng; ngoài danh sách thì phải ghi cổng sau tên miền và
  Google/Facebook vẫn cần https hợp lệ.
- Khi tên miền https chạy được: khai trong Google Cloud Console
  origin `https://botanical-warfare.online`, redirect URI
  `https://botanical-warfare.online/`, privacy
  `https://botanical-warfare.online/?page=privacy`, terms
  `https://botanical-warfare.online/?page=terms`; Facebook khai tương tự.

## Sao lưu và cập nhật

- **Sao lưu**: tải file `data/botanical-warfare.db` về máy là đủ (tài khoản
  + tiến trình + thách đấu). Nên tải về mỗi tuần.
- **Cập nhật game**: tải gói zip mới lên, giải nén ghi đè — nhưng **giữ
  nguyên thư mục `data/` và file `.env`**, rồi Restart. Database tự nâng
  cấp cấu trúc nếu cần, tài khoản cũ còn nguyên.
- **Đừng** xóa `data/` trừ khi muốn xóa sạch mọi tài khoản làm lại từ đầu.

## Lỗi thường gặp

| Hiện tượng | Cách xử lý |
|---|---|
| Console báo Node quá cũ / không có node:sqlite | Startup → đổi Node.js version sang 24 → Restart |
| Console báo CHƯA đặt ADMIN_SETUP_CODE | Kiểm tra file tên đúng `.env`, có dòng `ADMIN_SETUP_CODE=…`, đã lưu → Restart |
| Đăng ký vithanh bị từ chối | Mã nhập trong game chưa khớp mã trong `.env` |
| Mở địa chỉ máy không thấy game | Máy chưa Start, hoặc đang mở sai cổng — xem địa chỉ/cổng trong panel và dòng đầu tiên ở Console |
| Nút Google báo origin_mismatch | Game chưa chạy trên địa chỉ https đã khai trong Google Cloud — xem mục tên miền |
| Game chạy nhưng đăng nhập lại mất tiến trình khách | Tiến trình khách lưu ở trình duyệt từng máy; đăng ký tài khoản thì lưu trên server |
