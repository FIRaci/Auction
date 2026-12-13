# RoyalAuction — CLI Edition (Chỉ gồm Backend + Console CLI C / Node.js)

Nhánh **`cli-only`** được tách riêng từ `main`, loại bỏ toàn bộ giao diện Web React (`frontend/` và `render.yaml`), chỉ giữ lại phần **Backend Auction Engine + Giao thức TCP Binary / UDP ARQ + Console CLI (Node.js & C)**.

---

## Thành phần có trong nhánh này
- **Backend (`backend/`)**: Express + Prisma ORM (SQLite) + AuctionEngine (FIFO Queue, đếm ngược 3 lần, async mutex theo phòng) + Raw TCP Binary Server (`:5001`) + UDP Stop-and-Wait ARQ (`:5002`) + `auditForkWorker` (`fork()`) + `hashTelemetryWorker` (`worker_threads`).
- **Node.js Console CLI (`scripts/console-cli.js`)**:
  - Hỗ trợ `register`, `login` (mật khẩu ẩn), `logout`, `whoami`/`balance`, `rooms`, `createroom`, `startroom`, `join`, `leave`, `status` (hiển thị người dẫn đầu, bước giá tối thiểu, đếm ngược, hàng đợi FIFO, lịch sử bid), `bid` (có xác nhận), `buynow` (có xác nhận), `sell`, `ping`, `resolve`.
  - Lệnh Admin: `metrics`, `logs`, `stream`, `hammer`, `skip`, `demo <on|off>`, `sim start/stop`.
  - Heartbeat `PING` mỗi 60s & tự kết nối lại khi mất TCP.
- **C Network Core & CLI (`network-core/c/`)**:
  - `auction_cli_client.c`: Console client bằng C (`select()`, `getaddrinfo()`, `RA` binary framing, đồng bộ đầy đủ opcode với Node CLI).
  - `auction_tcp_gateway.c`: Gateway TCP (`:5003`) dùng `poll()`/`WSAPoll()`, thread pool, `fork()`/`pipe()`/`flock()`.
  - `udp_arq_monitor.c`: UDP ARQ Monitor (`:5002`).

---

## Khởi chạy nhanh

### 1. Cài đặt Backend & Database
```bash
cd backend
npm install
cp .env.example .env
npx prisma db push
npm run seed
```

### 2. Chạy Backend Server
```bash
npm run dev:backend
```

### 3. Mở Console CLI (Node.js)
```bash
npm run cli          # Bidder Console (:5001)
npm run cli:admin    # Admin Console (:5001)
# Hoặc kết nối qua C Gateway (:5003):
node scripts/console-cli.js --port 5003
```

### 4. Biên dịch & chạy Console CLI (C)
```bash
npm run net:build
./network-core/bin/auction_cli_client 127.0.0.1 5001
# Hoặc qua C Gateway (:5003):
./network-core/bin/auction_tcp_gateway 5003 127.0.0.1 5001
./network-core/bin/auction_cli_client 127.0.0.1 5003
```
> Trên Windows, nếu đường dẫn thư mục chứa ký tự có dấu tiếng Việt khiến `mingw32-make` lỗi, biên dịch trực tiếp bằng `gcc`:
> ```powershell
> gcc -O2 -I network-core/c network-core/c/auction_cli_client.c network-core/c/common/net_io.c -lws2_32 -o auction_cli_client.exe
> ```

### 5. Chạy bằng Docker Compose (chỉ Backend)
```bash
docker-compose up --build
```

---

## Tài khoản mẫu mặc định
- **Admin nhanh:** `admin` / `admin123`
- **Admin đầy đủ:** `admin@royalauction.vn` / `Admin@123456`
- **Member 1:** `bidder1@royalauction.vn` / `Member@123456`
- **Member 2:** `bidder2@royalauction.vn` / `Member@123456`
- **Member 3:** `bidder3@royalauction.vn` / `Member@123456`
