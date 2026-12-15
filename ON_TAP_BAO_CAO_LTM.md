# TÀI LIỆU ÔN TẬP & BÁO CÁO PHẦN MẠNG (IT4062 - LẬP TRÌNH MẠNG)

> Tài liệu này chỉ tập trung **100% vào phần Kết nối & Xử lý Mạng** để bạn lên báo cáo ngày mai gọn, chắc và trả lời được mọi câu hỏi của giảng viên.

---

## 1. Bức tranh kiến trúc mạng (Nói trong 30 giây đầu)

Hệ thống dùng **3 kênh mạng song song**:
1. **TCP Binary Server (`:5001`)** — Giao thức nhị phân tự định nghĩa `RA-BINARY-V1` (Header 5 byte + JSON Payload) phục vụ đấu giá tin cậy, độ trễ thấp (`TCP_NODELAY`).
2. **C Multiplexing Gateway (`:5003` → `:5001`)** — Viết bằng **C thuần** (`network-core/c/auction_tcp_gateway.c`) để trình diễn đầy đủ kỹ thuật môn học: `poll()`/`WSAPoll()` (`POLLIN` + `POLLOUT`), non-blocking `connect()`, `pthread`/Win32 Thread Pool, `fork()` + `pipe()` + `SIGCHLD` + `flock()`.
3. **UDP ARQ Telemetry (`:5002`)** — Phát sự kiện đấu giá dạng Datagram, đảm bảo tin cậy bằng **Stop-and-Wait ARQ** (`seq` / `ACK:<seq>`), client C (`udp_arq_monitor.c`) dùng **Signal-driven I/O (`SIGIO` + `sigsuspend`)** trên Linux và `select()` trên Windows.

---

## 2. Những kỹ thuật Mạng BẮT BUỘC phải thuộc (Học theo bảng này)

### A. Xử lý dòng byte TCP (Framing) — *Hay bị hỏi nhất*
- **Vấn đề:** TCP là **dòng byte liên tục (byte-stream)**, không có ranh giới gói tin. Gửi 1 gói có thể bị tách thành 2 lần `recv()` (**phân mảnh**); gửi 2 gói liên tiếp có thể bị gộp thành 1 lần `recv()` (**dính gói**).
- **Cách giải quyết trong dự án:**
  1. **Header cố định 5 byte:** `Magic(2B: 'R''A') | Opcode(1B) | PayloadLen(2B Big-Endian)`.
  2. **Bên gửi:** Dùng `send_all()` / `writev()` (`net_io.c`) lặp cho tới khi gửi đủ byte; đổi độ dài sang Network Byte Order bằng `htons()`.
  3. **Bên nhận:** Mỗi kết nối có 1 bộ đệm tích lũy (`recv_buf` ở C, `session.recvBuf` ở Node). Chỉ bóc đúng 1 frame khi `buf_len >= 5 + PayloadLen`, phần dư giữ lại cho lần `recv()` sau.
- **File chỉ cho cô:** `network-core/c/common/net_io.c` (`ra_try_extract_frame`) & `backend/src/network/tcpBinaryServer.js` (`drainFrames`).

### B. I/O Multiplexing (`poll()` & `select()`)
- **Tại sao dùng:** Để **1 luồng duy nhất** theo dõi nhiều socket cùng lúc mà không cần tạo 1 thread cho mỗi client.
- **Trong dự án:**
  - `auction_tcp_gateway.c` dùng `poll()` / `WSAPoll()` theo dõi đồng thời `listen_fd`, `client_fd`, `upstream_fd` với cả `POLLIN` (có dữ liệu đọc) và `POLLOUT` (socket sẵn sàng ghi tiếp buffer đang tồn, không dùng `sleep()` làm nghẽn vòng lặp).
  - `auction_cli_client.c` dùng `select()` ghép **bàn phím (`stdin`)** và **socket TCP**: đang gõ dở lệnh mà có người khác đặt giá, màn hình vẫn hiện thông báo mới ngay.

### C. Đa luồng (`pthread` / `worker_threads`) & Đa tiến trình (`fork()`)
- **Đa luồng (Thread):**
  - C Gateway: `start_worker_pool(2)` dùng `pthread_create` + `pthread_mutex_t` + `pthread_cond_t` (Windows dùng `_beginthreadex` + `CRITICAL_SECTION` + `CreateSemaphore`) để ghi log bất đồng bộ.
  - Node.js: `hashTelemetryWorker.js` (`worker_threads`) tính chữ ký `HMAC-SHA256` và độ trễ `p95` ngoài Event Loop.
- **Đa tiến trình (`fork()`):**
  - C Gateway (POSIX): `fork()` + `pipe()` + `sigaction(SIGCHLD)` thu dọn tiến trình con tránh **Zombie Process** + `flock(LOCK_EX)` khóa file khi ghi log.
  - Node.js: `auditForkWorker.js` (`child_process.fork()`) nhận log qua IPC và ghi ra `backend/logs/auction-audit.log` (tự xoay vòng mỗi 2MB).

### D. Advanced I/O
1. **Non-blocking Socket (`O_NONBLOCK` / `FIONBIO`):** `connect()`, `recv()`, `send()` trả về ngay (`EAGAIN`/`WSAEWOULDBLOCK`) không làm treo vòng `poll()`.
2. **`TCP_NODELAY`:** Tắt thuật toán Nagle để đẩy gói đặt giá đi ngay lập tức, không bị trễ gom gói.
3. **Scatter/Gather (`writev()` / `WSASend()`):** Hàm `send_ra_frame()` trong `net_io.c` gom `header (5B)` + `payload` gửi trong **1 syscall duy nhất**.
4. **Signal-driven I/O (`SIGIO`):** `udp_arq_monitor.c` đăng ký `F_SETOWN` + `O_ASYNC` + `sigaction(SIGIO)` + `sigsuspend()` để kernel đánh thức khi có datagram UDP tới (không bị lost-wakeup).

### E. UDP & Stop-and-Wait ARQ + DNS
- **UDP ARQ (`:5002`):** Mỗi gói tin gắn `seq` tăng dần, gửi theo hàng đợi `pendingQueue` từng subscriber, chờ `ACK:<seq>`. Quá `1200ms` chưa có ACK thì phát lại (tối đa 2 lần), quá 3 lần timeout liên tiếp thì loại subscriber chết.
- **DNS (`getaddrinfo` / `getnameinfo`):** Lệnh `RESOLVE <domain|ip>` phân giải thuận tên miền → IP và phân giải ngược IP → tên miền.

---

## 3. Kịch bản Demo 3 phút trước mặt cô

Mở 3 cửa sổ terminal:
1. **Terminal 1 (Server):**
   ```bash
   npm run server
   ```
   *(Chỉ cho cô thấy `:5001 TCP Binary`, `:5002 UDP ARQ`, PID `fork` worker và TID `worker_threads`).*
2. **Terminal 2 (C Gateway - tùy chọn nếu demo cụm C):**
   ```bash
   ./network-core/bin/auction_tcp_gateway.exe 5003 127.0.0.1 5001
   ```
3. **Terminal 3 (Client):**
   ```bash
   npm run client
   ```
   Gõ lần lượt:
   ```text
   ping
   resolve google.com
   login bidder2@royalauction.vn Member@123456
   rooms
   join SERKO-LUX-01
   bid 186000000
   ```
   *(Hoặc dùng C Client: `./network-core/bin/auction_cli_client.exe 127.0.0.1 5003` và UDP Monitor: `./network-core/bin/udp_arq_monitor.exe 127.0.0.1 5002`).*

---

## 4. Câu hỏi cô hay hỏi & Câu trả lời ngắn

1. **"Làm sao tránh dính gói / cắt gói TCP?"** → Header 5B có `PayloadLen` (Big-Endian) + `recv_buf` tích lũy, chỉ bóc khi đủ `5 + PayloadLen` byte.
2. **"Tại sao phải dùng `TCP_NODELAY`?"** → Tắt Nagle để gói đặt giá nhỏ không bị giữ lại chờ gom gói, giảm độ trễ.
3. **"`writev()` / `WSASend()` khác gì gọi `send()` 2 lần?"** → Gửi cả header và payload trong 1 syscall duy nhất, giảm overhead chuyển ngữ cảnh kernel và tránh tách thành 2 gói TCP khi bật `TCP_NODELAY`.
4. **"Làm sao tránh Zombie Process khi dùng `fork()`?"** → Cài signal handler `SIGCHLD` gọi `waitpid(-1, NULL, WNOHANG)` trong vòng lặp.
5. **"UDP mất gói thì sao?"** → Dùng Stop-and-Wait ARQ: đánh số `seq`, chờ `ACK:<seq>`, timeout `1200ms` tự phát lại.
