---
title: "Phase 7: LTM Network Engine, Console CLI & Full Audit Logging"
status: completed
priority: P1
created: '2026-12-02'
---

# Phase 7: LTM Network Engine, Console CLI & Full Audit Logging

## 1. Mục tiêu (Objectives)
1. Bổ sung các kỹ thuật **Lập trình mạng (IT4062)** vào lõi hệ thống `RoyalAuction`:
   - **I/O Multiplexing**: `poll()` / `WSAPoll()` và `select()` kèm Finite State Machine + partial `recv_buf` stream framing.
   - **Multi-process (`fork()` / `child_process.fork()`)**: Tiến trình con tách biệt với `SIGCHLD` + `waitpid(WNOHANG)` + POSIX `pipe()` (Linux) và IPC child worker ghi log xoay vòng bất đồng bộ (Cross-platform Win/Linux).
   - **Multi-threading (`pthread` / Win32 Threads + `worker_threads`)**: Thread Pool xử lý binary frame, ký/kiểm chứng HMAC & thống kê throughput không block Event Loop.
   - **Advanced I/O & Wire Protocol**: Non-blocking socket (`O_NONBLOCK`/`FIONBIO`), `TCP_NODELAY`, `SO_REUSEADDR`, giao thức nhị phân `Magic(2B 'RA') | Opcode(1B) | Length(2B network-order) | Payload`, `send_all()` / `recv_all()`, `getaddrinfo()`/`getnameinfo()` DNS lookup, `flock()` file locking, và **UDP Telemetry + Stop-and-Wait ARQ**.
2. Đẩy mạnh trải nghiệm **Console CLI** (Bidder TCP Binary Client bằng C + Node, và Admin/Telemetry Interactive Console CLI) kết nối trực tiếp thời gian thực vào `AuctionEngine`.
3. Nâng cấp toàn diện **Hệ thống Log chi tiết** (Database `AuctionEventLog` mở rộng + File `.log` xoay vòng từ tiến trình `fork()` + Stream trực tiếp qua Socket.IO lên **Admin Dashboard** với bộ lọc đa chiều, chi tiết JSON/FD/PID/Thread/Latency và tính năng Export).

## 2. Kiến trúc tổng thể (Hybrid Multi-Plane Architecture)

```
+-------------------------------------------------------------------------+
|                           CLIENTS & CONSOLES                            |
|  [Web React SPA]     [C Console Client (poll/select)]   [Node Admin CLI]|
+---------+------------------------+------------------------------+-------+
          | HTTP/WS (:5000)        | Binary TCP (:5001/:5003)     | UDP (:5002)
          v                        v                              v
+---------+------------------------+------------------------------+-------+
|                 CORE HYBRID SERVER (backend + network-core)             |
|                                                                         |
|  1. Express + Socket.IO Server (:5000)                                  |
|  2. Node Raw TCP Binary Gateway (:5001) -- non-blocking net.Server FSM  |
|  3. Native C Gateway (:5003 -> :5001)   -- WSAPoll/poll + fork + pthread|
|  4. UDP ARQ Telemetry Engine (:5002)    -- Seq + Timeout + ACK          |
|  5. Shared Core: AuctionEngine (FIFO + 3-Call) & PresenceService        |
|                                                                         |
|  +---------------------------+   +-----------------------------------+  |
|  | child_process.fork()      |   | worker_threads                    |  |
|  | Audit Log & File Writer   |   | HMAC Signer & Network Metrics     |  |
|  | (IPC -> rotating .log)    |   | Off-thread Crypto & RTT Calc      |  |
|  +---------------------------+   +-----------------------------------+  |
+-------------------------------------------------------------------------+
                                   |
                                   v
                      [SQLite via Prisma + File Logs]
```

## 3. Danh sách tệp tin & Phạm vi thay đổi (Touchpoints & File Plan)

### A. Database & Audit Telemetry Service (Backend)
1. `backend/prisma/schema.prisma`:
   - Mở rộng `AuctionEventLog`: chuyển `roomId` sang `Int?` (optional) để ghi nhận cả sự kiện hệ thống/xác thực/mạng không gắn phòng; thêm các trường `severity` (`INFO`/`WARN`/`ERROR`/`SECURITY`), `transport` (`HTTP`/`WS`/`TCP_BINARY`/`UDP`/`IPC_FORK`/`WORKER_THREAD`/`SYSTEM`), `actorId`, `actorEmail`, `actorName`, `sourceAddr`, `workerInfo`, `latencyMs`.
2. `backend/src/services/auditLogService.js` *(mới)*:
   - Service trung tâm ghi log đồng bộ 3 kênh: Console cấu trúc → IPC tới `fork()` worker ghi file `backend/logs/*.log` → SQLite `AuctionEventLog` → Phát sóng Socket.IO `admin:new_log` vào room `admin_monitors`.
3. `backend/src/workers/auditForkWorker.js` *(mới)*:
   - Tiến trình con chạy qua `child_process.fork()` nhận log qua IPC, sử dụng write stream buffer + kiểm tra kích thước để xoay vòng log (`auction-audit.log`, `network-telemetry.log`), trả heartbeat & thống kê IPC.
4. `backend/src/workers/hashTelemetryWorker.js` *(mới)*:
   - Worker chạy trên `worker_threads` tính toán chữ ký toàn vẹn HMAC-SHA256 cho gói tin, giải mã/kiểm tra frame nhị phân và tổng hợp thống kê throughput/latency.
5. `backend/src/network/tcpBinaryServer.js` *(mới)*:
   - Gateway Raw TCP (mặc định port `5001`) chạy giao thức nhị phân `RA | Opcode | Length | Payload`, hỗ trợ `LOGIN`, `ROOMS`, `JOIN`, `LEAVE`, `SELL`, `BID`, `BUYNOW`, `PING`, `ADMIN_CMD`, đẩy sự kiện live tới mọi TCP Console Client đang đăng nhập.
6. `backend/src/network/udpTelemetryServer.js` *(mới)*:
   - Server UDP (`dgram`, port `5002`) gửi thông điệp trạng thái phòng & hỗ trợ **Stop-and-Wait ARQ** (`SEQ` + chờ `ACK` + retransmit) với Client UDP.
7. Tích hợp `auditLogService` + các Network Engines vào:
   - `backend/src/server.js` (Socket.IO connect/disconnect/auth/join/leave/bid/buy + room `admin_monitors` cho Admin + khởi chạy & tắt an toàn TCP/UDP/Fork/Thread engines).
   - `backend/src/services/auctionEngine.js` (log chi tiết Bid hợp lệ & bị từ chối kèm lý do, Call 1/2/3, Hammer Sold/Unsold, Buy Now, Next Item, Admin Force/Skip, Demo mode).
   - `backend/src/services/presenceService.js` (log ràng buộc 1 phòng/người và tự động chuyển phòng).
   - `backend/src/controllers/authController.js`, `roomController.js`, `itemController.js`, `adminController.js`.
   - `backend/src/routes/admin.js`: thêm `GET /api/admin/logs`, `GET /api/admin/logs/export`, `GET /api/admin/network-metrics`.

### B. Native C Network Suite & Cross-Platform Console (`network-core/`)
1. `network-core/c/common/protocol.h` & `network-core/c/common/net_io.c`:
   - Framing nhị phân `Magic(2B 0x52,0x41) | Opcode(1B) | Length(2B uint16 big-endian) | Payload`.
   - `send_all()`, `recv_all()`, non-blocking socket helper, `TCP_NODELAY`, `SO_REUSEADDR`, `resolve_host()` dùng `getaddrinfo`/`getnameinfo`, và `log_with_lock()` (`flock` trên POSIX / `LockFileEx` trên Windows).
2. `network-core/c/auction_tcp_gateway.c`:
   - Server C cổng `5003` (proxy/multiplexer nối về TCP Core `5001`) minh họa trực tiếp:
     - **I/O Multiplexing** bằng `poll()` / `WSAPoll()` quản lý đồng thời hàng trăm socket client + backend bridge socket với State Machine & `recv_buf`.
     - **Multi-threading** (`pthread` / Win32 `_beginthreadex`) Worker Pool xử lý & ghi log song song.
     - **Multi-processing (`fork()` trên POSIX / `CreateProcess` trên Windows)** + `pipe()` + `SIGCHLD` reaper chạy Audit Subprocess độc lập.
3. `network-core/c/auction_cli_client.c`:
   - Bidder Console Client bằng C dùng **I/O Multiplexing (`select()` / non-blocking poll)** nghe đồng thời bàn phím & TCP Socket (hoạt động cả khi kết nối trực tiếp `:5001` hoặc qua C Gateway `:5003`), hỗ trợ đầy đủ lệnh (`LOGIN`, `ROOMS`, `JOIN`, `BID`, `BUYNOW`, `SELL`, `RESOLVE`, `PING`, `QUIT`).
4. `network-core/c/udp_arq_monitor.c`:
   - Console UDP Monitor nhận tick đấu giá & thực thi cơ chế `ACK` Stop-and-Wait ARQ qua socket UDP `:5002`.
5. `network-core/Makefile`:
   - Tự động nhận diện Windows (MinGW `gcc -lws2_32`) và Linux/macOS (`gcc -lpthread`), build toàn bộ file nhị phân vào `network-core/bin/`.
6. `scripts/console-cli.js` & `package.json`:
   - Node Interactive Console CLI cho cả **Admin Terminal Console** (xem live stream logs, inspect TCP FDs / Fork PID / Worker Threads / UDP ARQ stats, gõ búa, tua nhanh, filter logs) và **Bidder Mode**, cùng các npm script tiện dụng (`npm run net:build`, `npm run cli`, `npm run cli:admin`, `npm run test:ltm`).

### C. Admin Dashboard UI & Docs
1. `frontend/src/components/admin/admin-audit-logs-panel.jsx` *(mới)*:
   - Tab/Panel hiển thị Telemetry Hệ thống Mạng (TCP Gateway, Fork PID, Worker Thread HMAC, UDP ARQ, Socket FD table) và bảng **Nhật ký Chi tiết Thời gian thực** (lọc theo Severity, Transport, Room, EventType, Search, tự động cập nhật live qua Socket.IO `admin:new_log`, bấm mở rộng xem JSON details & thông số mạng, nút Export `.log`/`.json`).
2. `frontend/src/pages/admin-dashboard-page.jsx`:
   - Tích hợp chuyển tab mượt (`Điều phối Đấu giá` & `Nhật ký Hệ thống & LTM Telemetry`), lắng nghe `admin:new_log` từ `SocketContext`.
3. `docs/system-architecture.md` & `README.md`:
   - Cập nhật kiến trúc Hybrid LTM, hướng dẫn biên dịch C & sử dụng Console CLI.

## 4. Tiêu chí nghiệm thu (Acceptance Criteria)
1. Biên dịch thành công cụm C bằng `mingw32-make` / `gcc` trên Windows (tạo `auction_cli_client.exe`, `auction_tcp_gateway.exe`, `udp_arq_monitor.exe`) không cảnh báo/lỗi.
2. Đăng nhập, vào phòng, đặt giá từ **C Console Client** hoặc **Node Console CLI** làm thay đổi giá real-time trên cả Console và Web Browser, đồng thời kích hoạt lại timer 3 phút/demo của `AuctionEngine`.
3. Cơ chế **UDP Stop-and-Wait ARQ**, **Child Process `fork()` + IPC**, và **Worker Thread** hoạt động thật, đo được metric trên Admin API & Console.
4. Trang **Admin Dashboard** hiển thị đầy đủ từng event chi tiết (có timestamp ms, actor, room, transport, `PID/TID/FD`, `sourceAddr`, `latencyMs`, payload JSON `details`) và xuất được file log `.log`/`.json`.
5. Bộ kiểm thử `scripts/test-e2e.js` và bộ test LTM mới `scripts/test-ltm.js` pass 100%, `frontend` `npm run lint` (0 errors) & `npm run build` thành công, không phá vỡ `render.yaml`.
