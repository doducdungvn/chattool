# Zalo & Telegram Dual Web Chat (Multi-User)

Web tool chat đa người dùng cho phép mỗi người tự tạo tài khoản riêng và đăng nhập song song **Zalo Web** (QR `zca-js`) + **Telegram Web** (QR / SĐT + 2FA `GramJS`) trên cùng một giao diện chuẩn App Zalo điện thoại (có chế độ **Chia đôi Song Song** trên PC).

## Chạy cục bộ (Windows)
Nhấp đúp `start_chattool.bat` hoặc chạy:
```bash
npm install
npm start
```
Mở trình duyệt tại `http://localhost:5090`.

---

## Triển khai lên Render.com (Cho nhiều người cùng dùng)

### Cách 1: Deploy nhanh bằng Blueprint (`render.yaml`)
1. Đẩy thư mục `chattool` lên một repo GitHub (public hoặc private).
2. Đăng nhập [Render Dashboard](https://dashboard.render.com) → chọn **New +** → **Blueprint** → chọn repo GitHub vừa tạo.
3. Render sẽ tự đọc `render.yaml`:
   - Region: **Singapore** (gần Việt Nam, kết nối Zalo & Telegram ổn định).
   - Health Check: `/health`.
   - Persistent Disk: gắn tại `/var/data` (`DATA_DIR=/var/data`) để lưu vĩnh viễn tài khoản người dùng, phiên đăng nhập Zalo/Telegram và lịch sử chat.
   - `SESSION_SECRET`: tự sinh ngẫu nhiên bảo mật.
4. *(Khuyến nghị)* Trong mục **Environment** trên Render, nhập thêm:
   - `DEFAULT_TELEGRAM_API_ID` và `DEFAULT_TELEGRAM_API_HASH` (lấy miễn phí 1 lần tại https://my.telegram.org) → mọi người dùng của bạn vào web chỉ cần bấm **Tạo mã QR Telegram** là đăng nhập được ngay mà không cần tự cấu hình API key!
   - `INVITE_CODE`: để trống để mở đăng ký tự do cho mọi người, hoặc nhập mã bí mật nếu muốn giới hạn người đăng ký.

### Cách 2: Deploy thủ công gói Render Free (dùng thử miễn phí)
- Chọn **New +** → **Web Service** → chọn repo GitHub → chọn Plan **Free**, Region **Singapore**.
- Build Command: `npm install --omit=dev`
- Start Command: `node server/index.js`
- Biến môi trường:
  - `SESSION_SECRET`: một chuỗi ngẫu nhiên dài ít nhất 20 ký tự
  - `DEFAULT_TELEGRAM_API_ID` & `DEFAULT_TELEGRAM_API_HASH` *(tùy chọn)*
- *Lưu ý gói Free*: Render Free không hỗ trợ Persistent Disk nên khi server ngủ (sau 15 phút không truy cập) hoặc restart, người dùng cần đăng ký/quét QR lại. Để chạy chính thức cho nhiều người lâu dài, hãy dùng gói **Starter + Disk 1GB** (như trong `render.yaml`).
