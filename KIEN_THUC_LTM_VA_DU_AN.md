# CẨM NANG TOÀN TẬP: KIẾN THỨC LẬP TRÌNH MẠNG (IT4062) & KIẾN TRÚC DỰ ÁN ROYAL AUCTION

> Tài liệu này tổng hợp **từ gốc đến ngọn** toàn bộ kiến thức môn **Lập trình mạng (IT4062)** bạn đã học qua 8 tuần (`HW1` → `HW8`) và giải thích chi tiết **từng thành phần trong dự án RoyalAuction** đang áp dụng những kiến thức đó ở đâu, chạy như thế nào, từng gói tin ra sao, kèm bộ câu hỏi vấn đáp thường gặp khi bảo vệ với giảng viên.

---

## MỤC LỤC

1. [Bức tranh tổng thể: Dự án này có những gì & Tại sao phải tách nhiều cổng?](#1-bức-tranh-tổng-thể-dự-án-này-có-những-gì--tại-sao-phải-tách-nhiều-cổng)
2. [Hệ thống kiến thức môn Lập trình mạng (HW1 → HW8) ánh xạ vào dự án](#2-hệ-thống-kiến-thức-môn-lập-trình-mạng-hw1--hw8-ánh-xạ-vào-dự-án)
   - [Tuần 1 (HW1): Quản lý trạng thái & Ghi log có khóa file](#tuần-1-hw1-quản-lý-trạng-thái--ghi-log-có-khóa-file)
   - [Tuần 2 (HW2): Phân giải tên miền (DNS Resolver)](#tuần-2-hw2-phân-giải-tên-miền-dns-resolver)
   - [Tuần 3 (HW3): Lập trình Socket UDP (Connectionless)](#tuần-3-hw3-lập-trình-socket-udp-connectionless)
   - [Tuần 4 (HW4): Lập trình Socket TCP & Bài toán Xử lý dòng byte (Framing)](#tuần-4-hw4-lập-trình-socket-tcp--bài-toán-xử-lý-dòng-byte-framing)
   - [Tuần 5 (HW5): Xác thực TCP (Lockout 3 lần) & UDP Stop-and-Wait ARQ](#tuần-5-hw5-xác-thực-tcp-lockout-3-lần--udp-stop-and-wait-arq)
   - [Tuần 6 (HW6): Đa luồng (Multi-threading) & Đa tiến trình (`fork()`)](#tuần-6-hw6-đa-luồng-multi-threading--đa-tiến-trình-fork)
   - [Tuần 7 (HW7): I/O Multiplexing (`select()` & `poll()`) + Máy trạng thái (FSM)](#tuần-7-hw7-io-multiplexing-select--poll--máy-trạng-thái-fsm)
   - [Tuần 8 (HW8): Advanced I/O (Non-blocking, `writev`/`WSASend`, `SIGIO`)](#tuần-8-hw8-advanced-io-non-blocking-writevwsasend-sigio)
3. [Giải phẫu Giao thức nhị phân tự định nghĩa (`RA-BINARY-V1`)](#3-giải-phẫu-giao-thức-nhị-phân-tự-định-nghĩa-ra-binary-v1)
4. [Giải phẫu Kiến trúc Toàn bộ Dự án RoyalAuction](#4-giải-phẫu-kiến-trúc-toàn-bộ-dự-án-royalauction)
   - [Cấu trúc thư mục](#cấu-trúc-thư-mục)
   - [Cơ sở dữ liệu (Prisma Schema)](#cơ-sở-dữ-liệu-prisma-schema)
   - [Nghiệp vụ Sàn đấu giá & Luồng chạy thực tế](#nghiệp-vụ-sàn-đấu-giá--luồng-chạy-thực-tế)
   - [Cơ chế chống lỗi đồng thời (Concurrency & Bảo mật)](#cơ-chế-chống-lỗi-đồng-thời-concurrency--bảo-mật)
   - [Danh sách API HTTP & Sự kiện WebSocket](#danh-sách-api-http--sự-kiện-websocket)
5. [Đường đi của 1 lệnh đặt giá (`BID`) xuyên suốt cả hệ thống](#5-đường-đi-của-1-lệnh-đặt-giá-bid-xuyên-suốt-cả-hệ-thống)
6. [Hướng dẫn chạy & Kịch bản Demo bảo vệ chuẩn từng bước](#6-hướng-dẫn-chạy--kịch-bản-demo-bảo-vệ-chuẩn-từng-bước)
7. [Bộ câu hỏi vấn đáp & Cách trả lời ghi điểm tối đa](#7-bộ-câu-hỏi-vấn-đáp--cách-trả-lời-ghi-điểm-tối-đa)

---

## 1. Bức tranh tổng thể: Dự án này có những gì & Tại sao phải tách nhiều cổng?

Nếu làm một web đấu giá bình thường, người ta chỉ cần **1 cổng duy nhất** (`:5000` cho HTTP + WebSocket). Nhưng đây là **bài tập lớn môn Lập trình mạng (IT4062)**, yêu cầu của giảng viên là:
> *"Lưu ý sử dụng các kỹ thuật lập trình mạng đã học như `fork`, `thread`, `multiplexing`, `advanced I/O`..."*

Vì trình duyệt web (Chrome/Edge) **không cho phép JavaScript tự mở raw TCP socket, raw UDP socket, không cho gọi `fork()` hay `poll()`/`select()`**, nên dự án được thiết kế theo kiến trúc **Hybrid Multi-Plane (Đa tầng kết hợp)**:

```text
  [Người dùng Web]               [Console C Client]            [UDP Telemetry Monitor]
  (React + Socket.IO)            (select + writev + DNS)       (UDP + SIGIO + ARQ ACK)
         |                                  |                             ^
   HTTP/WS (:5000)                    TCP (:5003)                         |
         |                                  v                             |
         |                      +-----------------------+                 |
         |                      | C MULTIPLEXING GATEWAY|                 |
         |                      | (:5003)               |                 |
         |                      | - poll() / WSAPoll()  |                 |
         |                      | - pthread / Win32 Pool|                 |
         |                      | - fork()+pipe()+flock |                 |
         |                      +-----------+-----------+                 |
         |                                  | TCP (:5001)                 | UDP (:5002)
         v                                  v                             |
  +-------------------------------------------------------------------------------+
  |                    NODE.JS BACKEND CORE (server.js)                           |
  |  - Express REST + Socket.IO (:5000)                                           |
  |  - TcpBinaryServer (:5001) - Framing 5B, FSM, Auth Lockout, Pipeline Queue    |
  |  - UdpTelemetryServer (:5002) - Stop-and-Wait ARQ, seq/ACK queue              |
  |  - AuctionEngine - Hàng đợi FIFO, 3 lần gọi búa, Room Mutex, Quyết toán tiền  |
  +--------------------------+-----------------------------+----------------------+
                             |                             |
             child_process.fork() (IPC)             worker_threads
                             v                             v
               [auditForkWorker.js]             [hashTelemetryWorker.js]
               Ghi file log xoay vòng 2MB       Ký HMAC-SHA256 & đo độ trễ p95
                             |
                             v
                [SQLite / Prisma ORM]
```

### Tóm tắt 4 cổng mạng của hệ thống

| Cổng | Giao thức | Chương trình lắng nghe | Vai trò dễ hiểu |
|---|---|---|---|
| **`:5173`** | HTTP (Vite) | Frontend React | Trang web giao diện đẹp cho người dùng bấm trên trình duyệt (build production thì gộp chung vào `:5000`). |
| **`:5000`** | HTTP + WebSocket | Express + Socket.IO | API đăng nhập, tạo phòng, đăng bán, trang Admin + đẩy giá real-time lên Web. |
| **`:5001`** | **Raw TCP Binary** | `tcpBinaryServer.js` (Node) | Giao tiếp nhị phân trực tiếp với các Console Client (C hoặc Node) và cụm Bot Swarm. |
| **`:5002`** | **Raw UDP** | `udpTelemetryServer.js` (Node) | Phát sự kiện đấu giá dạng Datagram có kiểm soát tin cậy **Stop-and-Wait ARQ** (`seq` / `ACK:<seq>`). |
| **`:5003`** | **Raw TCP Binary** | `auction_tcp_gateway.c` (C) | Cổng trung gian (Proxy Gateway) viết bằng **C thuần** để trình diễn `poll()`, `pthread`, `fork()`, `pipe()`, `flock()`, non-blocking `POLLOUT`. |

---

## 2. Hệ thống kiến thức môn Lập trình mạng (HW1 → HW8) ánh xạ vào dự án

Dưới đây là toàn bộ kiến thức từ 8 bài tập lớp của bạn (`C:\Users\TSC\Desktop\Learn\LTM`) và vị trí áp dụng thực tế trong dự án `Auction`:

### Tuần 1 (HW1): Quản lý trạng thái & Ghi log có khóa file
- **Kiến thức cốt lõi:**
  - Đọc/ghi dữ liệu ra file văn bản có dấu thời gian (`strftime`, `localtime`), định danh rõ ai làm gì vào lúc nào.
  - Khi nhiều tiến trình/luồng cùng ghi chung 1 file log, dữ liệu có thể bị **trộn chữ (interleaving/corruption)**. Phải dùng **File Locking**: `flock(fd, LOCK_EX)` trên POSIX/Linux hoặc `LockFileEx()` trên Windows.
- **Trong bài tập lớp (`HW1`):** `user_manager.c` đọc `account.txt`, ghi `log_20235830.txt`.
- **Áp dụng trong dự án `Auction`:**
  - Hàm `log_audit_locked()` trong [network-core/c/common/net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c#L263-L296) mở file `c_gateway_audit.log`, khóa độc quyền bằng `LockFileEx` (Windows) hoặc `flock(LOCK_EX)` (Linux), ghi dòng log kèm timestamp + `[PID:... TID:...]`, rồi mở khóa.
  - Tiến trình con [backend/src/workers/auditForkWorker.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/workers/auditForkWorker.js) ghi file `backend/logs/auction-audit.log` (bản dễ đọc) và `backend/logs/network-telemetry.log` (bản JSONL) kèm cơ chế tự động **log rotation** khi file đạt `2 MB`.

---

### Tuần 2 (HW2): Phân giải tên miền (DNS Resolver)
- **Kiến thức cốt lõi:**
  - **Forward DNS (Phân giải thuận):** Đổi tên miền (vd `google.com`) → địa chỉ IPv4 bằng hàm `getaddrinfo()`. Hàm này thay thế `gethostbyname()` (đã cũ và không an toàn đa luồng).
  - **Reverse DNS (Phân giải ngược):** Đổi địa chỉ IP (vd `8.8.8.8`) → tên miền bằng hàm `getnameinfo()` với cờ `NI_NAMEREQD`.
  - **Byte Order (Thứ tự byte mạng):** Máy tính x86 lưu số dạng **Little-Endian** (Host Byte Order), còn mạng Internet quy ước **Big-Endian** (Network Byte Order). Do đó bắt buộc dùng `htons()` / `htonl()` khi gửi và `ntohs()` / `ntohl()` khi nhận.
- **Trong bài tập lớp (`HW2`):** `resolver.c` nhận tham số dòng lệnh và phân giải thuận/ngược.
- **Áp dụng trong dự án `Auction`:**
  - Hàm `net_is_ipv4()`, `net_format_ipv4()` và `net_resolve_dns()` trong [network-core/c/common/net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c#L201-L261).
  - Hàm `net_connect_tcp()` ([net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c#L134-L158)) và phần khởi tạo upstream của [auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c) dùng `getaddrinfo()` để kết nối TCP độc lập giao thức.
  - Lệnh `RESOLVE <domain|ip>` trong [auction_cli_client.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_cli_client.c) (C) và [scripts/console-cli.js](file:///c:/Users/TSC/Desktop/Auction/scripts/console-cli.js) (Node dùng `dns.promises`).

---

### Tuần 3 (HW3): Lập trình Socket UDP (Connectionless)
- **Kiến thức cốt lõi:**
  - **UDP (`SOCK_DGRAM`)** là giao thức **không kết nối (connectionless)**, không bắt tay 3 bước (3-way handshake), gửi theo từng gói tin rời rạc (**Datagram**), giữ nguyên ranh giới thông điệp (không bị dính gói như TCP), tốc độ nhanh nhưng **không đảm bảo gói có đến nơi hoặc đúng thứ tự hay không**.
  - Các hàm cơ bản: `socket(AF_INET, SOCK_DGRAM, 0)` → `bind()` (server) → `sendto()` / `recvfrom()`.
- **Trong bài tập lớp (`HW3`):** Tách xâu và DNS Resolver chạy qua UDP.
- **Áp dụng trong dự án `Auction`:**
  - [backend/src/network/udpTelemetryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/udpTelemetryServer.js) mở UDP port `:5002` bằng `dgram.createSocket('udp4')`.
  - [network-core/c/udp_arq_monitor.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/udp_arq_monitor.c) gửi bản tin `"REGISTER"` bằng `sendto()`, nhận datagram sự kiện đấu giá bằng `recvfrom()`.

---

### Tuần 4 (HW4): Lập trình Socket TCP & Bài toán Xử lý dòng byte (Framing)
- **Kiến thức cốt lõi (CỰC KỲ QUAN TRỌNG — HAY BỊ HỎI NHẤT):**
  - **TCP (`SOCK_STREAM`)** là giao thức **hướng dòng byte (byte-stream)**, có kết nối tin cậy, không có khái niệm "gói tin" ở tầng ứng dụng:
    - **Gửi 1 lần 1000 bytes** → bên nhận có thể gọi `recv()` 2 lần (300B + 700B): hiện tượng **Phân mảnh (Partial Read / Fragmentation)**.
    - **Gửi 2 lần liên tiếp (50B + 50B)** → bên nhận có thể `recv()` 1 lần ra cả 100B: hiện tượng **Dính gói (Packet Coalescing / Sticky Packets)**.
  - **Giải pháp chuẩn (TCP Framing):**
    1. **Bên gửi (`send_all`)**: Không bao giờ tin `send()` 1 lần là gửi hết toàn bộ buffer; phải lặp `while (total < len)` cho đến khi gửi đủ số byte.
    2. **Giao thức đóng khung (Length-Prefixed Framing)**: Đặt một **Header cố định độ dài** ở đầu mỗi bản tin ghi rõ payload dài bao nhiêu byte (dùng `htons` ở Big-Endian).
    3. **Bên nhận (`recvBuffer` accumulation)**: Mỗi kết nối có một bộ đệm tích lũy. Đọc được bao nhiêu nối vào cuối buffer; kiểm tra xem đủ kích thước Header chưa → đọc độ dài `plen` → kiểm tra buffer đã có đủ `HEADER + plen` byte chưa → nếu chưa đủ thì thoát ra chờ lần `recv()` sau, nếu đủ thì cắt đúng 1 khung ra xử lý và `memmove` (hoặc `subarray`) phần dư lên đầu buffer.
- **Trong bài tập lớp (`HW4`):** Truyền file tới 100MB, tách xâu có Framing (+2 điểm thưởng).
- **Áp dụng trong dự án `Auction`:**
  - Toàn bộ khung tin giữa C và Node dùng chung chuẩn 5-byte Header (`RA | Opcode | PayloadLen(2B Big-Endian) | JSON Payload`).
  - Phía C: `send_all()`, `encode_ra_frame_buf()`, `ra_try_extract_frame()` trong [net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c#L64-L132).
  - Phía Node: `drainFrames()` + `session.recvBuf` trong [tcpBinaryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/tcpBinaryServer.js#L171-L221).
  - Bộ test [scripts/test-ltm.js](file:///c:/Users/TSC/Desktop/Auction/scripts/test-ltm.js#L85-L98) có hàm `sendFragmentedAndExpect()` cố tình **cắt đôi mỗi gói tin thành 2 mảnh cách nhau 25ms** và cả test **gộp 2 gói tin (`LOGIN` + `JOIN_ROOM`) vào 1 lần `write()`** để chứng minh xử lý triệt để cả phân mảnh lẫn dính gói.

---

### Tuần 5 (HW5): Xác thực TCP (Lockout 3 lần) & UDP Stop-and-Wait ARQ
- **Kiến thức cốt lõi:**
  1. **TCP Authentication + Lockout:** Kiểm soát phiên đăng nhập; nếu nhập sai mật khẩu quá 3 lần liên tiếp thì tạm khóa tài khoản để chống dò mật khẩu (brute-force).
  2. **Stop-and-Wait ARQ (Automatic Repeat Request) trên UDP:**
     - Vì UDP có thể mất gói, bên gửi gắn cho mỗi gói một **số thứ tự `seq`** (`1, 2, 3...`), gửi gói đi rồi **bật bộ đếm Timeout** và chờ bên nhận gửi lại **`ACK:<seq>`**.
     - Nếu hết giờ (`1200ms`) chưa thấy `ACK` → **phát lại (retransmit)** (tối đa `ARQ_MAX_RETRIES = 2` lần).
     - Phải **chờ ACK gói hiện tại xong** (hoặc hết retry) mới được gửi gói tiếp theo trong hàng đợi (`pendingQueue`) — đó chính là bản chất của **"Stop-and-Wait"**.
- **Trong bài tập lớp (`HW5`):** Bài 1 đăng nhập khóa sau 3 lần sai; Bài 2 truyền file UDP Stop-and-Wait ARQ.
- **Áp dụng trong dự án `Auction`:**
  - **Lockout 3 lần sai:** Trong [tcpBinaryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/tcpBinaryServer.js#L264-L345) (`AUTH_MAX_FAILED_ATTEMPTS = 3`, `AUTH_LOCKOUT_MS = 60000`, trả mã `AUTH_LOCKED` và ghi audit log `TCP_AUTH_LOCKED`). Tương tự phía HTTP ở [authController.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/controllers/authController.js) giới hạn 10 lần/60s (HTTP 429).
  - **Stop-and-Wait ARQ:** Trong [udpTelemetryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/udpTelemetryServer.js) có `seqCounter`, `pendingAck`, `pendingQueue` (tối đa 32 gói/subscriber), `ARQ_TIMEOUT_MS = 1200`, `ARQ_MAX_RETRIES = 2`, và tự loại subscriber chết sau 3 lần timeout liên tiếp (`MAX_CONSECUTIVE_TIMEOUTS = 3`). Client [udp_arq_monitor.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/udp_arq_monitor.c) đọc `"seq":` và gửi ngay `ACK:<seq>`.

---

### Tuần 6 (HW6): Đa luồng (Multi-threading) & Đa tiến trình (`fork()`)
- **Kiến thức cốt lõi:**
  - **Đa tiến trình (`fork()`):**
    - `fork()` nhân bản tiến trình cha tạo tiến trình con độc lập hoàn toàn về không gian bộ nhớ (`pid == 0` ở con, `pid > 0` ở cha).
    - **Zombie Process (Tiến trình ma):** Khi con kết thúc mà cha không thu dọn trạng thái thoát (`waitpid`), con sẽ thành Zombie chiếm bảng tiến trình OS. Giải pháp chuẩn: cài handler cho tín hiệu **`SIGCHLD`** gọi `while (waitpid(-1, NULL, WNOHANG) > 0) {}`.
    - **IPC (`pipe()`):** Cha và con không dùng chung biến toàn cục nên giao tiếp qua đường ống `pipe(fds)` (`fds[1]` ghi, `fds[0]` đọc).
  - **Đa luồng (`pthread` / Win32 Thread / `worker_threads`):**
    - Các luồng dùng chung bộ nhớ của tiến trình, chi phí tạo nhẹ hơn `fork()`, dùng để xử lý tác vụ song song hoặc đẩy việc nặng (tính toán CPU, băm crypto, ghi log) ra khỏi luồng chính.
    - Phải đồng bộ vùng tranh chấp (critical section) bằng **Mutex (`pthread_mutex_t` / `CRITICAL_SECTION`)** và **Condition Variable (`pthread_cond_t`) / Semaphore**.
- **Trong bài tập lớp (`HW6`):** Bài 1 TCP multi-threading (`pthread`) mã hóa Caesar; Bài 2 TCP `fork()` đăng nhập.
- **Áp dụng trong dự án `Auction`:**
  1. **Trong C Gateway ([auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c#L49-L198)):**
     - **Worker Thread Pool (2 luồng):** Khởi tạo bởi `start_worker_pool(2)` dùng `pthread_create` + `pthread_mutex_t` + `pthread_cond_t` (trên Linux) hoặc `_beginthreadex` + `CRITICAL_SECTION` + `CreateSemaphore` (trên Windows) để lấy job từ `job_queue` và ghi log bất đồng bộ.
     - **`fork()` + `pipe()` + `SIGCHLD`:** Hàm `start_forked_audit_process()` (nhánh POSIX) tạo `pipe(fds)`, gọi `fork()` sinh tiến trình con chuyên đọc pipe và ghi vào file có `flock()`, đồng thời cài `sigaction(SIGCHLD, ...)` với `sigchld_handler` thu dọn zombie.
  2. **Trong Node.js Backend ([auditLogService.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/services/auditLogService.js)):**
     - **`child_process.fork()` ([auditForkWorker.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/workers/auditForkWorker.js)):** Chạy trên 1 OS process riêng (có PID riêng), nhận message `WRITE_LOG` qua IPC để ghi 2 file log xoay vòng mà không làm nghẽn Event Loop đấu giá.
     - **`worker_threads` ([hashTelemetryWorker.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/workers/hashTelemetryWorker.js)):** Chạy trên 1 OS thread riêng (có TID riêng), tính chữ ký `HMAC-SHA256` niêm phong log và tính độ trễ trung bình / **p95 Latency** trượt trên 200 mẫu gần nhất.

---

### Tuần 7 (HW7): I/O Multiplexing (`select()` & `poll()`) + Máy trạng thái (FSM)
- **Kiến thức cốt lõi:**
  - Nếu dùng mô hình 1 thread/process cho 1 client thì khi có 10.000 kết nối sẽ sập vì hết RAM.
  - **I/O Multiplexing** cho phép **1 luồng duy nhất theo dõi hàng trăm/hàng nghìn socket cùng lúc**, OS chỉ đánh thức khi có ít nhất 1 socket sẵn sàng đọc (`POLLIN`) hoặc sẵn sàng ghi (`POLLOUT`):
    - **`select()`:** Dùng `fd_set`, giới hạn tối đa `FD_SETSIZE` (thường 1024 trên Linux), phải reset `fd_set` trước mỗi vòng lặp.
    - **`poll()` / `WSAPoll()`:** Dùng mảng `struct pollfd[]`, không bị giới hạn cứng `FD_SETSIZE`, phân biệt rõ các sự kiện `POLLIN`, `POLLOUT`, `POLLERR`, `POLLHUP`, `POLLNVAL`.
  - **Máy trạng thái (Finite State Machine - FSM):** Mỗi session lưu trạng thái hiện tại để quyết định lệnh nào hợp lệ ở bước tiếp theo (không nhảy cóc chưa đăng nhập mà đã đặt giá).
- **Trong bài tập lớp (`HW7`):** Bài 1 server dùng `poll()`; Bài 2 server dùng `select()` + `ClientState` FSM.
- **Áp dụng trong dự án `Auction`:**
  - **C Gateway ([auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c)):**
    - Dùng `net_poll()` (gọi `poll()` trên POSIX, `WSAPoll()` trên Windows) theo dõi đồng thời: `listen_fd` + toàn bộ `client_fd` + toàn bộ `upstream_fd`.
    - Theo dõi cả `POLLIN` lẫn **`POLLOUT`** (chỉ bật cờ `POLLOUT` khi buffer đầu ra của socket đó còn dữ liệu chưa đẩy hết, hoàn toàn không block vòng lặp).
    - FSM của mỗi session (`FSM_CONNECTED → FSM_AUTHENTICATED → FSM_IN_ROOM`) được cập nhật theo hàng đợi FIFO `pending_ops[32]` **chỉ khi server trả `OP_RESPONSE_OK`** (không chuyển trạng thái mù nếu server từ chối).
  - **C Console Client ([auction_cli_client.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_cli_client.c)):**
    - Dùng **`select()`** ghép 2 nguồn vào cùng 1 vòng lặp: bàn phím (`STDIN_FILENO`) và socket TCP từ server (trên Windows vì `select()` của Winsock không theo dõi được `stdin`, chương trình dùng thêm 1 thread đọc `stdin` kết hợp `select()` socket mỗi 80ms). Vì vậy dù bạn đang gõ dở lệnh, server đẩy giá mới xuống màn hình vẫn hiện ra tức thì!
  - **Node TcpBinaryServer ([tcpBinaryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/tcpBinaryServer.js)):**
    - Chạy trên Event Loop `libuv` (dùng `epoll` trên Linux, `IOCP` trên Windows, `kqueue` trên macOS) + quản lý FSM `STATE_CONNECTED → STATE_AUTHENTICATED → STATE_IN_ROOM`.

---

### Tuần 8 (HW8): Advanced I/O (Non-blocking, `writev`/`WSASend`, `SIGIO`)
- **Kiến thức cốt lõi:**
  1. **Non-blocking I/O (`O_NONBLOCK` qua `fcntl` / `FIONBIO` qua `ioctlsocket`):** Hàm `connect()`, `accept()`, `recv()`, `send()` trả về ngay lập tức (nếu chưa sẵn sàng thì trả lỗi `EAGAIN`/`EWOULDBLOCK` hoặc `WSAEWOULDBLOCK`, `EINPROGRESS`) thay vì treo luồng.
  2. **`TCP_NODELAY` (Tắt thuật toán Nagle):** Mặc định TCP gom các gói nhỏ chờ ACK rồi mới gửi (~40-200ms). Trong đấu giá thời gian thực cần độ trễ cực thấp nên phải tắt Nagle để đẩy khung đặt giá đi ngay.
  3. **Scatter/Gather (Vectored I/O) — `writev()` / `WSASend()`:** Thay vì gọi 2 syscall `send(header)` + `send(payload)` riêng lẻ (hoặc tốn công `memcpy` nối mảng), truyền thẳng mảng `struct iovec iov[2]` (POSIX) hoặc `WSABUF bufs[2]` (Windows) để kernel gửi liền mạch cả Header + Payload trong **1 syscall duy nhất**.
  4. **Signal-driven I/O (`SIGIO`):** Không cần lặp poll liên tục. Đăng ký sở hữu socket cho tiến trình (`fcntl(fd, F_SETOWN, getpid())`), bật cờ `O_ASYNC`, cài handler cho tín hiệu `SIGIO`. Khi có datagram tới, kernel bắn `SIGIO` đánh thức tiến trình. Để tránh lỗi **lost-wakeup** giữa lúc kiểm tra cờ và ngủ chờ, phải dùng `sigprocmask(SIG_BLOCK)` kết hợp `sigsuspend()`.
- **Trong bài tập lớp (`HW8`):** Bài 1 TCP Non-blocking + `writev`/`readv`; Bài 2 UDP Signal-driven `SIGIO`.
- **Áp dụng trong dự án `Auction`:**
  - `net_set_nonblocking()` + `net_set_nodelay()` trong [net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c#L41-L57) và `socket.setNoDelay(true)` trong [tcpBinaryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/tcpBinaryServer.js).
  - Non-blocking `connect()` (`start_nonblocking_connect` + kiểm tra `POLLOUT` & `SO_ERROR`) trong [auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c).
  - **`writev()` / `WSASend()`**: Hàm `send_ra_frame()` trong [net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c#L97-L169) gom `header (5B)` + `payload` gửi bằng 1 lần `writev` / `WSASend`.
  - **`SIGIO` + `sigsuspend()`**: File [udp_arq_monitor.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/udp_arq_monitor.c) cài `sigaction(SIGIO)`, `F_SETOWN`, `O_ASYNC` và dùng `sigprocmask` + `sigsuspend` ở nhánh POSIX (trên Windows dùng `select()` non-blocking fallback vì Winsock không hỗ trợ `SIGIO`).

---

## 3. Giải phẫu Giao thức nhị phân tự định nghĩa (`RA-BINARY-V1`)

File định nghĩa đồng bộ 1:1 giữa C và Node:
- C: [network-core/c/common/protocol.h](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/protocol.h)
- Node.js: [backend/src/network/protocolConstants.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/protocolConstants.js)

### Cấu trúc 1 Frame (Khung tin)

```text
+------------+------------+------------+------------------+------------------------+
| Byte 0     | Byte 1     | Byte 2     | Byte 3..4        | Byte 5 .. (5+Len-1)    |
+------------+------------+------------+------------------+------------------------+
| Magic 'R'  | Magic 'A'  | Opcode     | PayloadLen       | Payload                |
| (0x52)     | (0x41)     | (1 byte)   | (uint16 Big-End) | (UTF-8 JSON, <= 32KB)  |
+------------+------------+------------+------------------+------------------------+
|<-------------- Header cố định 5 bytes ----------------->|<- Biến thiên 0..32768 ->|
```

- **Magic `0x52 0x41` (`"RA"`):** Kiểm tra nhận diện đúng giao thức RoyalAuction. Nếu byte đầu không phải `"RA"`, server trả `BAD_MAGIC` và đóng socket ngay.
- **`PayloadLen` (2 byte Big-Endian / Network Order):** Chống phân mảnh và dính gói TCP (`RA_MAX_PAYLOAD = 32768`).

### Bảng mã Opcode

| Mã Hex | Tên Hằng số | Chiều | Ý nghĩa |
|---|---|---|---|
| `0x01` | `OP_PING` | C → S | Kiểm tra kết nối & đo độ trễ RTT |
| `0x02` | `OP_AUTH_LOGIN` | C → S | Đăng nhập bằng `{ email, password }` hoặc `{ token }` |
| `0x03` | `OP_LIST_ROOMS` | C → S | Lấy danh sách phòng, ID, mã phòng, vật phẩm đang đấu |
| `0x04` | `OP_JOIN_ROOM` | C → S | Vào phòng (hỗ trợ cả Room ID số lẫn Mã phòng như `SERKO-LUX-01`) |
| `0x05` | `OP_LEAVE_ROOM` | C → S | Rời phòng hiện tại |
| `0x06` | `OP_ROOM_STATUS` | C → S | Xem chi tiết vật phẩm & thành viên trong phòng |
| `0x07` | `OP_PLACE_BID` | C → S | Đặt giá `{ roomId, amount }` |
| `0x08` | `OP_BUY_NOW` | C → S | Chốt mua ngay theo `buyNowPrice` |
| `0x09` | `OP_SELL_ITEM` | C → S | Đăng bán vật phẩm mới vào hàng đợi FIFO |
| `0x0A` | `OP_ADMIN_CMD` | C → S | Lệnh quản trị (`METRICS`, `LOGS`, `SUBSCRIBE_LOGS`, `FORCE_HAMMER`, `SKIP_ITEM`, `DEMO_MODE`, `SIM_START`, `SIM_STOP`) |
| `0x81` | `OP_RESPONSE_OK` | S → C | Phản hồi thành công (kèm `reqOpcode`) |
| `0x82` | `OP_RESPONSE_ERR` | S → C | Phản hồi lỗi / từ chối (kèm `reqOpcode`, `code`, `message`) |
| `0x83` | `OP_EVENT_PUSH` | S → C | Server chủ động đẩy sự kiện live (`new_bid`, `announcement_call`, `hammer_down`, `admin:new_log`...) |

---

## 4. Giải phẫu Kiến trúc Toàn bộ Dự án RoyalAuction

### Cấu trúc thư mục

```text
Auction/
├── run.bat                         # Menu điều khiển nhanh trên Windows
├── Makefile                        # Điều phối build/run cho Linux/WSL & MinGW
├── HUONG_DAN_SU_DUNG.md            # Hướng dẫn sử dụng & demo từng bước
├── KIEN_THUC_LTM_VA_DU_AN.md       # File tổng hợp kiến thức & dự án này
├── docker-compose.yml              # Dựng container Backend (:5000,:5001,:5002/udp) + Frontend (:3000)
├── render.yaml                     # Cấu hình deploy 1-click lên Render
│
├── network-core/                   # CỤM MẠNG VIẾT BẰNG C THUẦN
│   ├── Makefile
│   ├── bin/                        # File thực thi sau khi biên dịch (.exe trên Win)
│   └── c/
│       ├── common/protocol.h       # Hằng số giao thức, struct đa nền tảng Win32/POSIX
│       ├── common/net_io.c         # send_all, writev/WSASend, framing, poll/WSAPoll, DNS, lock log
│       ├── auction_tcp_gateway.c   # Proxy Gateway :5003 (poll + POLLOUT + non-blocking connect + pthread + fork)
│       ├── auction_cli_client.c    # Console Client C (select + stdin + framing + DNS + RBAC)
│       └── udp_arq_monitor.c       # UDP Monitor :5002 (SIGIO + sigsuspend trên POSIX, ARQ ACK)
│
├── backend/                        # BACKEND NODE.JS (Express + Socket.IO + TCP + UDP + Prisma)
│   ├── prisma/
│   │   ├── schema.prisma           # Lược đồ CSDL SQLite
│   │   └── seed.js                 # Tạo dữ liệu mẫu (Admin, Bidders, 8 Collectors, 3 Rooms, Items)
│   ├── logs/                       # Log xoay vòng 2MB ghi bởi auditForkWorker.js
│   └── src/
│       ├── server.js               # Điểm khởi chạy chính (:5000 HTTP/WS + khởi động TCP/UDP/Workers)
│       ├── config/prisma.js        # PrismaClient singleton
│       ├── middlewares/auth.js     # Xác thực JWT & kiểm tra quyền ADMIN
│       ├── routes/                 # auth.js, rooms.js, items.js, admin.js
│       ├── controllers/            # authController, roomController, itemController, adminController, adminTelemetryController
│       ├── network/
│       │   ├── protocolConstants.js
│       │   ├── tcpBinaryServer.js  # Raw TCP Server :5001
│       │   └── udpTelemetryServer.js # UDP ARQ Server :5002
│       ├── services/
│       │   ├── auctionEngine.js    # Bộ não đấu giá (FIFO, 3-Call, Mutex, Balance Settlement, Epoch)
│       │   ├── presenceService.js  # Ràng buộc mỗi người chỉ ở 1 phòng tại 1 thời điểm
│       │   ├── auditLogService.js  # Ghi log 4 tầng (Console + DB + Fork File + WS/TCP Stream)
│       │   └── botSwarmService.js  # Mô phỏng nhiều client TCP thật cùng đấu giá (EARLY/MOMENTUM/SNIPER)
│       └── workers/
│           ├── auditForkWorker.js  # Tiến trình con child_process.fork() ghi file log
│           └── hashTelemetryWorker.js # Luồng worker_threads ký HMAC-SHA256 & đo độ trễ p95
│
├── frontend/                       # GIAO DIỆN WEB (React 19 + Vite + Tailwind + Socket.IO Client)
│   └── src/
│       ├── App.jsx                 # Điều phối trang Home, RoomDetail, AdminDashboard, Terms
│       ├── context/                # AuthContext.jsx, SocketContext.jsx
│       ├── pages/                  # home-page, room-detail-page, admin-dashboard-page, terms-and-policies-page
│       └── components/             # Modals, LiveBiddingConsole, Countdown, AuditLogsPanel, BotSwarmCard...
│
└── scripts/
    ├── build-c.js                  # Tự động gọi mingw32-make (Win) hoặc make (Linux)
    ├── console-cli.js              # Console Client bằng Node.js
    ├── sim-bidders.js              # Script giả lập bidder qua TCP
    ├── test-ltm.js                 # Bộ test tích hợp toàn diện LTM & nghiệp vụ đấu giá
    └── test-e2e.js                 # Bộ test E2E HTTP + Socket.IO
```

### Cơ sở dữ liệu (Prisma Schema)

File [backend/prisma/schema.prisma](file:///c:/Users/TSC/Desktop/Auction/backend/prisma/schema.prisma) có **7 bảng**:
1. **`User`**: `id`, `email` (unique), `passwordHash` (bcrypt), `fullName`, `phone`, `role` (`ADMIN` / `MEMBER`), `balance` (số dư VNĐ).
2. **`Room`**: `id`, `title`, `description`, `code` (unique, vd `SERKO-LUX-01`), `status` (`UPCOMING`, `LIVE`, `ENDED`), `createdById`, `currentItemId`.
3. **`Item`**: `id`, `roomId`, `title`, `description`, `category`, `imageUrl`, `startingPrice`, `buyNowPrice`, `currentPrice`, `minIncrement` (mặc định `10.000`), `status` (`WAITING`, `BIDDING`, `SOLD`, `UNSOLD`, `CANCELLED`), `queueOrder` (thứ tự FIFO), `sellerId`, `winnerId`, `soldAt`, `soldPrice`, `soldType` (`AUCTION` / `BUY_NOW`).
4. **`Bid`**: `id`, `itemId`, `bidderId`, `amount`, `createdAt`.
5. **`RoomParticipant`**: `id`, `userId` (**`@unique`** → cưỡng chế ở mức CSDL rằng **1 người chỉ ở tối đa 1 phòng tại 1 thời điểm**), `roomId`, `socketId`, `joinedAt`.
6. **`AuctionEventLog`**: Lưu toàn bộ dấu vết sự kiện (`eventType`, `severity`, `transport`, `actorId`, `actorEmail`, `sourceAddr`, `workerInfo`, `latencyMs`, `message`, `details`).
7. **`SystemSetting`**: Cấu hình hệ thống (`MIN_BID_INCREMENT`, `IDLE_TIMEOUT_SECONDS`, `CALL_INTERVAL_SECONDS`, `DEMO_FAST_FORWARD`).

### Nghiệp vụ Sàn đấu giá & Luồng chạy thực tế

Bộ não nằm ở [backend/src/services/auctionEngine.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/services/auctionEngine.js):
1. **Ràng buộc 1 phòng/người ([presenceService.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/services/presenceService.js)):** Khi user vào phòng B, DB `upsert` bản ghi theo `userId` (do `userId` là unique), tự động rời phòng A và phát `room_members_updated` cho cả 2 phòng. Nếu chưa ở đúng phòng mà gửi lệnh `placeBid`/`buyNow`, engine trả lỗi `NOT_IN_ROOM`.
2. **Hàng đợi FIFO:** Vật phẩm đăng bán xếp theo `queueOrder` tăng dần. Phòng `LIVE` tự động đưa vật phẩm `WAITING` đầu tiên lên trạng thái `BIDDING`. Nếu phòng `LIVE` đang trống và có người đăng lô mới, hệ thống kích hoạt ngay qua `activateItem()`. Phòng `ENDED` không cho đăng thêm vật phẩm.
3. **Quy tắc đặt giá:**
   - Phải đang ở trong phòng (`NOT_IN_ROOM`).
   - Không được tự đấu giá đồ của mình (`SELF_BID_FORBIDDEN`).
   - Không được tự đẩy giá khi đang dẫn đầu (`ALREADY_HIGHEST_BIDDER`).
   - Số dư `balance >= amount` (`INSUFFICIENT_BALANCE`).
   - Nếu có `buyNowPrice` thì `amount < buyNowPrice`; nếu chạm hoặc vượt giá chốt thì nhắc dùng Mua ngay (`EXCEEDS_BUY_NOW_PRICE`).
   - Giá mới phải thỏa mãn `amount >= currentPrice + minIncrement` (tối thiểu `+10.000 VNĐ`).
4. **Chu kỳ đếm ngược 3 lần (3-Call Countdown):**
   - Mỗi lần vật phẩm lên sàn hoặc có người trả giá hợp lệ → bật bộ đếm chờ **3 phút (`180s`)** (hoặc **`10s`** nếu Admin bật **Demo Fast-Forward**).
   - Hết 3 phút không ai trả giá → phát **Lần thứ 1** → chờ **30s** (hoặc **`5s`** Demo) → **Lần thứ 2** → chờ **30s** → **Lần thứ 3** → chờ **30s** → **Gõ búa (`executeHammerDown`)**!
   - Chỉ cần có 1 người trả giá hợp lệ ở bất kỳ giây nào (kể cả đang đếm Lần 3), mọi timer bị hủy ngay (`clearTimers`) và vòng đếm 3 phút reset lại từ đầu.
5. **Quyết toán tiền & Chuyển lô:**
   - Khi Gõ búa (hoặc Mua ngay `buyNow`), trong 1 `prisma.$transaction`: đánh dấu lô `SOLD`, trừ `balance` người thắng, cộng `balance` người bán.
   - Đợi 4 giây (`advanceTimer`) để hiển thị kết quả thắng cuộc, rồi tự động gọi `advanceToNextItem()` đưa lô `WAITING` tiếp theo lên sàn. Hết hàng đợi thì chuyển phòng sang `ENDED`.

### Cơ chế chống lỗi đồng thời (Concurrency & Bảo mật)
- **Per-Room Async Mutex (`withRoomLock`):** Mọi thao tác làm biến đổi trạng thái phòng (`placeBid`, `buyNow`, `executeHammerDown`, `triggerCallSequence`, `advanceToNextItem`, `adminForceHammer`, `adminSkipItem`) đều xếp hàng tuần tự theo từng `roomId`, chống tuyệt đối race condition khi 2 người hoặc Bot Swarm bắn cùng 1 mức giá tại cùng 1 mili-giây.
- **Generation Token (`state.epoch`):** Mỗi lần đặt giá / reset timer / hủy timer đều tăng `state.epoch += 1`. Nếu một `setTimeout` cũ kịp bắn đúng lúc có lệnh đặt giá mới chen vào, `epoch` không khớp nên timer cũ tự hủy, không bao giờ gõ búa nhầm.
- **Chống âm tiền lúc gõ búa:** Nếu người dẫn đầu phòng A chạy sang phòng B Mua ngay hết tiền trước lúc phòng A gõ búa, transaction lúc gõ búa kiểm tra lại `balance` thực tế: loại bỏ bid không đủ tiền, xét người trả giá hợp lệ cao tiếp theo (hoặc đánh `UNSOLD` + ghi log cảnh báo `BIDDER_BALANCE_DEFAULTED`).
- **TCP Pipeline Serialization (`dispatchChain`):** Trên mỗi socket TCP ở `tcpBinaryServer.js`, các frame đến liên tiếp chạy tuần tự theo hàng đợi Promise nên lệnh `LOGIN` + `JOIN_ROOM` gộp chung 1 gói không bao giờ đảo thứ tự.
- **Bảo mật & Chống rò rỉ dữ liệu:**
  - Các API công khai (`GET /api/rooms/:id`, `GET /api/items/:id`, `GET /api/items/:id/timeline`) và broadcast WS/TCP/UDP đã loại bỏ `email`, `actorEmail`, `sourceAddr`, `workerInfo`.
  - Lỗi nội bộ Prisma không bị gửi thô về client TCP.
  - Lockout 3 lần sai mật khẩu trên TCP (60s) và rate-limit 10 lần sai/60s trên HTTP `/api/auth/login`.
  - Lọc ký tự `\r\n\t` chống log injection trong `auditLogService.js`.
  - CORS cho phép same-origin (Render production), dev localhost và danh sách `CORS_ORIGIN`; không ném lỗi 500 với origin lạ.

### Danh sách API HTTP & Sự kiện WebSocket

**REST API (`/api`):**
- **Auth (`/api/auth`):** `POST /register`, `POST /login`, `GET /me`
- **Rooms (`/api/rooms`):** `GET /`, `GET /:id`, `POST /`, `POST /:id/start` (chủ phòng hoặc Admin mở `LIVE`), `POST /:id/join`, `POST /:id/leave`
- **Items (`/api/items`):** `POST /`, `DELETE /:id` (soft-cancel lô `WAITING` thành `CANCELLED`), `GET /:id`, `GET /:id/timeline`
- **Admin (`/api/admin` — yêu cầu JWT + `ADMIN`):**
  - `GET /stats`, `GET /rooms`, `PATCH /rooms/:id`, `POST /items/queue`
  - `POST /settings/demo-mode`, `POST /rooms/:id/force-hammer`, `POST /rooms/:id/skip-item`
  - `GET /users`, `PATCH /users/:id/role`
  - `GET /logs`, `GET /logs/export` (`.log` / `.json`), `GET /network-metrics`
  - `GET /swarm`, `POST /swarm/start`, `POST /swarm/stop`
- **Health:** `GET /api/health`

**Socket.IO Events:**
- **Client gửi lên:** `join_room`, `leave_room`, `place_bid`, `buy_now`, `join_admin_logs`
- **Server phát xuống:** `item_activated`, `new_bid`, `announcement_call`, `hammer_down`, `item_bought_now`, `room_ended`, `room_members_updated`, `room_switched_notice`, `item_added_to_queue`, `item_removed_from_queue`, `room_updated`, `system_setting_changed`, `admin:new_log`

---

## 5. Đường đi của 1 lệnh đặt giá (`BID`) xuyên suốt cả hệ thống

Giả sử bạn gõ `BID 186000000` trong **C Console Client** kết nối qua **C Gateway (`:5003`)**:

1. **C Console Client (`auction_cli_client.c`):**
   - `select()` đánh thức vì `STDIN_FILENO` có dữ liệu.
   - Đóng gói JSON `{"roomId":"SERKO-LUX-01","roomCode":"SERKO-LUX-01","amount":186000000}`.
   - Gọi `send_ra_frame()` → dùng **`writev()` / `WSASend()` (Advanced I/O)** đẩy 5-byte Header (`0x52 0x41 0x07 ...`) + Payload qua 1 syscall xuống socket nối tới `:5003`.
2. **C Gateway (`auction_tcp_gateway.c` trên `:5003`):**
   - `poll()` / `WSAPoll()` báo `client_fd` có `POLLIN`.
   - `recv()` non-blocking đọc vào `c2s_buf`, dùng `ra_try_extract_frame()` bóc tách đủ khung tin (chống phân mảnh), ghi nhận `pending_ops`, đẩy dòng audit job sang **Worker Thread Pool (`pthread` / Win32 Thread)** → Worker đẩy sang tiến trình **`fork()` qua `pipe()`** (Linux) ghi vào `c_gateway_audit.log` có khóa file `flock` / `LockFileEx`.
   - Ghi khung tin vào `to_upstream_buf` và đẩy sang Node `:5001` (nếu nghẽn sẽ bật `POLLOUT` để `poll()` đẩy tiếp, không sleep).
3. **Node TCP Binary Server (`tcpBinaryServer.js` trên `:5001`):**
   - `drainFrames()` bóc khung tin từ `recvBuf`, đưa vào `dispatchChain` tuần tự của session.
   - Kiểm tra `session.user`, giải mã phòng, gọi `auctionEngine.placeBid(...)`.
4. **AuctionEngine (`auctionEngine.js`):**
   - Xin `withRoomLock(roomId)`.
   - Kiểm tra: lô đang `BIDDING` → user đang ở đúng phòng (`RoomParticipant`) → không tự bid đồ mình → `balance >= 186000000` → chưa chạm `buyNowPrice` → `>= currentPrice + 10.000` → chưa phải leader.
   - Trong `prisma.$transaction`: tạo bản ghi `Bid`, cập nhật `Item.currentPrice = 186000000`.
   - Tăng `epoch`, hủy timer cũ, khởi động lại timer 3 phút (hoặc 10s Demo).
5. **Phát tán kết quả đa tầng (Multi-Transport Fan-out):**
   - **AuditLogService:** Gửi sang `hashTelemetryWorker` (`worker_threads`) ký HMAC + tính p95 latency → ghi bảng `AuctionEventLog` trong SQLite → gửi IPC sang `auditForkWorker` (`child_process.fork()`) ghi file `backend/logs/auction-audit.log`.
   - **TCP Binary (`:5001` → `:5003` → C Console):** Gửi `OP_RESPONSE_OK` cho người đặt giá và `OP_EVENT_PUSH` (`new_bid`) cho tất cả client TCP trong phòng.
   - **Socket.IO (`:5000` → Web):** Phát `new_bid` để trình duyệt cập nhật giá + đồng hồ tức thì.
   - **UDP ARQ (`:5002` → `udp_arq_monitor.c`):** Gửi datagram có `seq` → `udp_arq_monitor.c` (dùng `SIGIO` trên Linux hoặc `select()` trên Windows) nhận tin và bắn trả `ACK:<seq>`.

---

## 6. Hướng dẫn chạy & Kịch bản Demo bảo vệ chuẩn từng bước

Xem thêm hướng dẫn ngắn gọn trong [HUONG_DAN_SU_DUNG.md](file:///c:/Users/TSC/Desktop/Auction/HUONG_DAN_SU_DUNG.md).

### Trên Windows (dùng `run.bat`)
1. **Lần đầu tiên trên máy mới:** Chạy `run.bat` → chọn **`[1]`** (cài npm, tạo DB, nạp dữ liệu mẫu, biên dịch C).
2. **Chạy Web để demo giao diện:** Chạy `run.bat` → chọn **`[2]`** (tự bật Backend `:5000/:5001/:5002`, C Gateway `:5003`, Frontend `:5173` và mở trình duyệt).
3. **Chạy phần C Console cho cô xem:** Chọn **`[3]`** (mở C Console `:5003` và UDP Monitor `:5002`).
4. **Kiểm tra trước giờ bảo vệ:** Chọn **`[4]`** (`run.bat test`) để chạy 33 kiểm thử tự động kiểm chứng toàn bộ hệ thống pass 100%.

### Trên Linux / WSL / Docker (dùng `Makefile`)
- Biên dịch & cài đặt: `make setup`
- Chạy trên 3 terminal: `make backend`, `make gateway`, `make frontend`
- Mở Console C & UDP Monitor: `make c-cli`, `make udp-mon`
- Chạy test: `make test-ltm`

### Tài khoản mẫu
- **Admin:** `admin` / `admin123` hoặc `admin@royalauction.vn` / `Admin@123456`
- **Member:** `bidder1@royalauction.vn`, `bidder2@royalauction.vn`, `bidder3@royalauction.vn` (mật khẩu chung: `Member@123456`)

---

## 7. Bộ câu hỏi vấn đáp & Cách trả lời ghi điểm tối đa

1. **Cô hỏi: "Em xử lý bài toán dính gói và phân mảnh dòng byte TCP như thế nào?"**
   - *Trả lời:* Em thiết kế giao thức nhị phân cố định 5 byte header ở đầu mỗi gói: `Magic(2B 'RA') | Opcode(1B) | PayloadLen(2B Big-Endian)`. Bên gửi dùng `send_all()` / `writev()` đảm bảo gửi hết byte; bên nhận giữ `recv_buf` riêng cho từng kết nối, chỉ bóc đúng 1 frame khi `buf_len >= 5 + PayloadLen`, phần dư giữ lại cho vòng đọc sau (`ra_try_extract_frame` trong [net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c) và `drainFrames` trong [tcpBinaryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/tcpBinaryServer.js)).

2. **Cô hỏi: "Trong bài của em chỗ nào dùng Multiplexing, Thread, Fork và Advanced I/O?"**
   - *Trả lời:*
     - **Multiplexing:** `poll()`/`WSAPoll()` (cả `POLLIN` + `POLLOUT`) trong [auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c) và `select()` ghép `stdin` + socket trong [auction_cli_client.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_cli_client.c).
     - **Thread:** `pthread` / Win32 Thread Pool trong [auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c) và `worker_threads` ([hashTelemetryWorker.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/workers/hashTelemetryWorker.js)) tính HMAC-SHA256 + độ trễ p95.
     - **Fork:** `fork()` + `pipe()` + `SIGCHLD` reaper + `flock()` trong [auction_tcp_gateway.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/auction_tcp_gateway.c) (nhánh POSIX) và `child_process.fork()` + IPC trong [auditForkWorker.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/workers/auditForkWorker.js) ghi file log xoay vòng.
     - **Advanced I/O:** Non-blocking socket (`O_NONBLOCK`/`FIONBIO`), non-blocking `connect()`, `TCP_NODELAY`, **Scatter/Gather `writev()`/`WSASend()`** trong [net_io.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/common/net_io.c), và **Signal-driven I/O `SIGIO` + `sigsuspend()`** trong [udp_arq_monitor.c](file:///c:/Users/TSC/Desktop/Auction/network-core/c/udp_arq_monitor.c).

3. **Cô hỏi: "Tại sao UDP truyền ticker đấu giá lại không bị mất tin?"**
   - *Trả lời:* Em cài đặt cơ chế **Stop-and-Wait ARQ** trong [udpTelemetryServer.js](file:///c:/Users/TSC/Desktop/Auction/backend/src/network/udpTelemetryServer.js): mỗi datagram gắn số thứ tự `seq` tăng dần, đưa vào hàng đợi `pendingQueue` từng subscriber, chờ nhận `ACK:<seq>`. Quá `1200ms` chưa có ACK thì phát lại tối đa 2 lần, quá 3 lần timeout liên tiếp thì tự loại subscriber chết để tránh nghẽn.

4. **Cô hỏi: "Làm sao đảm bảo mỗi người chỉ ở 1 phòng và 2 người đặt cùng 1 giá cùng lúc không bị ghi đè?"**
   - *Trả lời:* CSDL đặt ràng buộc `@unique` trên `RoomParticipant.userId` nên mỗi user chỉ tồn tại tối đa 1 dòng phòng hiện tại, đồng thời `placeBid`/`buyNow` kiểm tra lại hiện diện trong phòng (`NOT_IN_ROOM`). Mọi thao tác đổi giá và timer của phòng đều đi qua hàng đợi mutex `withRoomLock(roomId)` kèm biến thế hệ `epoch` và `prisma.$transaction`, nên 2 lệnh gửi cùng lúc sẽ chạy tuần tự: 1 lệnh thắng, 1 lệnh bị từ chối vì giá hiện tại đã tăng.

5. **Cô hỏi: "Cẩn thận bị hỏi về môi trường chạy Windows vs Linux!"**
   - *Trả lời trung thực:* Trên Windows không có `fork()` và `SIGIO` nguyên bản của POSIX, nên code C của em viết theo chuẩn **cross-platform (`#ifdef _WIN32` / `#else`)**: trên Linux/Docker sẽ chạy đủ `fork()`, `SIGCHLD`, `pipe()`, `flock()`, `poll()`, `writev()`, `SIGIO`; trên Windows tự động dùng tương đương Win32 Thread Pool, `LockFileEx`, `WSAPoll()`, `WSASend()`, `select()`, kết hợp cùng `child_process.fork()` và `worker_threads` chạy thật trên Node.js.
