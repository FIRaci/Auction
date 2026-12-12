# Hướng dẫn Sử dụng & Demo Đồ án RoyalAuction (IT4062 - Lập trình mạng)

Tài liệu này hướng dẫn từng bước từ lúc cài đặt đến khi demo giao diện Web và phần Lập trình mạng (C + Socket + Thread + Fork + Multiplexing + Advanced I/O) sao cho dễ hiểu và không bị lỗi cổng.

---

## 1. Hiểu nhanh hệ thống gồm những gì?

Dự án có **2 phần** chạy cùng nhau:
1. **Trang Web Đấu Giá (cho người dùng):** Mở tại `http://localhost:5173`. Dùng để tạo phòng, đăng vật phẩm, đặt giá, mua ngay, xem bảng điều khiển Admin.
2. **Phần Lõi Lập Trình Mạng (để demo cho cô):**
   - **Backend chính** mở cùng lúc: Web/WebSocket (`:5000`), TCP Binary Server (`:5001`), UDP ARQ Telemetry (`:5002`), tiến trình `fork()` ghi log (`auditForkWorker.js`), luồng `worker_threads` tính HMAC (`hashTelemetryWorker.js`).
   - **C Gateway (`:5003`)**: Chương trình viết bằng C đứng trước `:5001`, dùng `poll()`/`WSAPoll()`, `pthread`/Win32 Thread Pool, `fork()` + `pipe()` + `flock()` (trên Linux) và non-blocking socket.
   - **C Console CLI & UDP Monitor**: Phần mềm dòng lệnh viết bằng C để bạn đặt giá từ terminal và chứng minh `select()`, `getaddrinfo()`, `writev()`/`WSASend()`, `SIGIO`.

> **Vì sao vừa nãy bấm `[4]` bị lỗi `Khong ket noi duoc toi 127.0.0.1:5003`?**  
> Vì lúc đó Backend (`:5001`) và C Gateway (`:5003`) **chưa được bật**. Trong `run.bat` bản mới, mục `[2]` và `[3]` đã được sửa để **tự động kiểm tra và bật sẵn** Backend + C Gateway trước khi mở Web hoặc Console, nên bạn sẽ không gặp lỗi đó nữa.

---

## 2. Chạy nhanh chỉ với `run.bat` (Windows)

**Click đúp vào file `run.bat`** ở thư mục gốc dự án. Menu chỉ còn 5 nút rõ ràng:

| Phím | Chức năng | Khi nào bấm? |
|---|---|---|
| **`[1]`** | **Cài đặt lần đầu** (cài `npm`, tạo SQLite DB, nạp dữ liệu mẫu, biên dịch code C) | Chỉ cần chạy **1 lần duy nhất** khi mới tải dự án hoặc sang máy mới |
| **`[2]`** | **Mở Web Đấu Giá** (tự bật Backend + C Gateway + Frontend và mở trình duyệt `http://localhost:5173`) | Bấm mỗi khi muốn dùng hoặc demo trang Web |
| **`[3]`** | **Mở Console LTM cho cô xem** (tự bật Backend + C Gateway nếu chưa chạy, rồi mở C Console CLI `:5003` + UDP Monitor `:5002`) | Bấm khi demo phần C / Lập trình mạng |
| **`[4]`** | **Chạy Test tự động toàn bộ (`test:ltm`)** | Bấm để kiểm tra mọi tính năng LTM đều PASS 100% |
| **`[5]`** | **Reset dữ liệu mẫu** | Bấm khi đấu giá thử xong muốn đưa phòng/tiền/vật phẩm về như ban đầu |

> **Mẹo dùng bằng dòng lệnh (nếu không thích menu):**
> - `run.bat setup` → Cài đặt lần đầu
> - `run.bat demo` → Mở Web Đấu Giá
> - `run.bat ltm` → Mở C Console + UDP Monitor
> - `run.bat test` → Chạy toàn bộ test LTM

---

## 3. Tài khoản mẫu có sẵn để đăng nhập

| Vai trò | Email / Tên đăng nhập | Mật khẩu | Ghi chú |
|---|---|---|---|
| **Admin (Quản trị)** | `admin` | `admin123` | Đăng nhập nhanh |
| **Admin (Đầy đủ)** | `admin@royalauction.vn` | `Admin@123456` | Xem Telemetry, Audit Logs, Bot Swarm |
| **Người đấu giá 1** | `bidder1@royalauction.vn` | `Member@123456` | Số dư 25 tỷ (lưu ý: là người bán lô đầu tiên ở phòng `SERKO-LUX-01`, nên dùng `bidder2` hoặc `bidder3` để bid lô đó) |
| **Người đấu giá 2** | `bidder2@royalauction.vn` | `Member@123456` | Số dư 18 tỷ |
| **Người đấu giá 3** | `bidder3@royalauction.vn` | `Member@123456` | Số dư 30 tỷ |

**Phòng mẫu có sẵn:**
- `SERKO-LUX-01` (Đang `LIVE`) — Đồng hồ Patek Philippe, Rolex...
- `SERKO-ART-02` (Đang `LIVE`) — Hội họa Đông Dương & Cổ vật
- `SERKO-AUTO-03` (Sắp diễn ra `UPCOMING`)

---

## 4. Kịch bản Demo 1 buổi đấu giá trên Web (5 phút)

1. Bấm **`[2]`** trong `run.bat` → Trình duyệt mở `http://localhost:5173`.
2. Mở **2 cửa sổ trình duyệt** (1 cửa sổ thường + 1 cửa sổ Ẩn danh):
   - Cửa sổ 1 đăng nhập `admin@royalauction.vn` / `Admin@123456`.
   - Cửa sổ 2 đăng nhập `bidder2@royalauction.vn` / `Member@123456`.
3. Ở Cửa sổ 1 (Admin), vào **Admin Portal**:
   - Bật **Demo Fast-Forward** (rút chu kỳ 3 phút / 30 giây xuống còn **10 giây / 5 giây** để không phải ngồi chờ lâu).
   - Có thể bấm **Kích hoạt Bot Swarm** để thấy nhiều bot kết nối qua TCP `:5001` tự động đẩy giá lên Web theo thời gian thực.
4. Ở Cửa sổ 2 (`bidder2`), vào phòng `SERKO-LUX-01` hoặc `SERKO-ART-02`:
   - Thử **Đặt giá** (hợp lệ phải cao hơn giá hiện tại tối thiểu `+10.000 VNĐ`).
   - Thử mở tab khác sang phòng khác → Hệ thống tự chuyển phòng (đảm bảo **mỗi người chỉ ở 1 phòng tại 1 thời điểm**).
   - Chờ 10s không có ai trả giá → xem đồng hồ chạy **Lần 1 → Lần 2 → Lần 3 (mỗi lần 5s) → Gõ búa (SOLD)** và tự chuyển sang vật phẩm kế tiếp trong hàng đợi FIFO, hoặc bấm **Mua ngay** để chốt luôn.
5. Nếu muốn tự tạo phòng mới để demo:
   - Member hoặc Admin bấm **Tạo phòng**, thêm vật phẩm, rồi bấm **Mở phiên (`LIVE`)**.

---

## 5. Kịch bản Demo phần Lập trình Mạng cho cô xem

1. Bấm **`[3]`** trong `run.bat`. Hệ thống mở 2 cửa sổ terminal C:
   - Cửa sổ **UDP ARQ Monitor** (`:5002`) — tự gửi `REGISTER`, nhận datagram sự kiện và trả lời `ACK:<seq>`.
   - Cửa sổ **C Console Client** kết nối tới **C Gateway (`:5003`)** (chuyển tiếp sang Node `:5001`).
2. Trong **C Console Client**, gõ lần lượt các lệnh sau để demo cho cô:

```text
PING
RESOLVE google.com
RESOLVE 8.8.8.8
LOGIN bidder3@royalauction.vn Member@123456
ROOMS
JOIN SERKO-LUX-01
BID 186000000
```

3. Muốn demo lệnh **Admin** từ Console C, gõ tiếp:

```text
LOGIN admin admin123
HELP
METRICS
LOGS 5
```

4. Khi đặt giá từ Console C (`BID ...`), chỉ ngay cho cô thấy:
   - Trên **Web (`http://localhost:5173`)**: giá nhảy lên ngay lập tức (đồng bộ liên giao thức TCP Binary ↔ WebSocket).
   - Trên cửa sổ **UDP Monitor**: nhận được gói tin JSON có `seq` và tự động gửi `ACK:<seq>` (Stop-and-Wait ARQ).
   - Trên cửa sổ **C Gateway (`:5003`)**: log frame `C->S` / `S->C` được Worker Thread xử lý và ghi log khóa file.
   - Trong **Admin Portal → Tab Network & Audit Logs**: hiện đủ PID tiến trình `fork()`, Thread ID `worker_threads`, số FD socket TCP đang mở, gói UDP ARQ và file log xoay vòng `backend/logs/auction-audit.log`.

### Bảng đối chiếu kỹ thuật môn học (để trả lời vấn đáp)

| Kỹ thuật đã học | Nằm ở file nào trong dự án? |
|---|---|
| **TCP Byte Stream Framing** (Magic + Opcode + Length + Payload, chống dính/cắt gói) | [net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c), [tcpBinaryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/tcpBinaryServer.js) |
| **DNS Resolution** (`getaddrinfo` / `getnameinfo`) | `net_resolve_dns()` trong [net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c) (lệnh `RESOLVE`) |
| **UDP + Stop-and-Wait ARQ** (`seq`, `ACK:<seq>`, timeout retransmit) | [udpTelemetryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/udpTelemetryServer.js), [udp_arq_monitor.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/udp_arq_monitor.c) |
| **I/O Multiplexing** (`poll()`/`WSAPoll()` + `POLLIN`/`POLLOUT`, `select()`) | [auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c), [auction_cli_client.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_cli_client.c) |
| **Multi-threading** (`pthread`/Win32 Thread Pool, Node `worker_threads`) | [auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c), [hashTelemetryWorker.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/workers/hashTelemetryWorker.js) |
| **Multi-processing** (`fork()` + `pipe()` + `SIGCHLD` + `flock()`, Node `child_process.fork()`) | [auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c), [auditForkWorker.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/workers/auditForkWorker.js) |
| **Advanced I/O** (`O_NONBLOCK`/`FIONBIO`, `TCP_NODELAY`, `writev()`/`WSASend()`, `SIGIO` + `sigsuspend`) | [net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c), [udp_arq_monitor.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/udp_arq_monitor.c) |

---

## 6. Xử lý lỗi thường gặp

- **Lỗi `Port 5000 / 5001 / 5003 already in use`:** Có cửa sổ Backend hoặc C Gateway cũ đang mở ở nền. Đóng các cửa sổ terminal cũ rồi chạy lại `run.bat`.
- **Lỗi `gcc` / `mingw32-make` không nhận lệnh khi chạy `[1]`:** Cài MinGW-w64 (GCC) và thêm thư mục `bin` của MinGW vào biến môi trường `PATH` của Windows. Nếu chỉ cần test Web mà chưa cần C, có thể chạy riêng `npm run dev:backend` và `npm run dev:frontend`.
- **Đấu giá hết vật phẩm muốn thử lại từ đầu:** Chọn mục **`[5]` Reset dữ liệu mẫu** trong `run.bat` (hoặc chạy `run.bat seed`).
- **Chạy trên Linux / WSL / macOS:** Dùng `Makefile` thay cho `run.bat`: `make setup`, rồi mở 3 terminal chạy `make backend`, `make gateway`, `make frontend` (và `make c-cli`, `make udp-mon` khi demo).
