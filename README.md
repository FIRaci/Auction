# RoyalAuction CLI (IT4062 - Lập trình Mạng)

Phiên bản **CLI-only** tập trung 100% vào lõi Lập trình Mạng (TCP Binary Framing, UDP Stop-and-Wait ARQ, C `poll()`/`select()`/`pthread`/`fork()`/`writev()`/`SIGIO`, và `child_process.fork()` + `worker_threads`).

> Phiên bản đầy đủ có giao diện Web được lưu tại nhánh **`web-backup`** (`git checkout web-backup`).

---

## Khởi chạy nhanh (Chỉ 2 lệnh)

### 1. Chạy Server
```bash
npm run server
```
Mở sẵn **TCP Binary Server (`:5001`)**, **UDP ARQ Telemetry (`:5002`)**, tiến trình `fork()` ghi log xoay vòng và `worker_threads` tính HMAC-SHA256.

### 2. Chạy Client
```bash
npm run client
```
*(Hoặc dùng C Console Client qua C Gateway `:5003`: chạy `./network-core/bin/auction_tcp_gateway 5003 127.0.0.1 5001` và `./network-core/bin/auction_cli_client 127.0.0.1 5003`).*

---

## Tài khoản mẫu
- **Admin:** `admin` / `admin123` hoặc `admin@royalauction.vn` / `Admin@123456`
- **Member:** `bidder1@royalauction.vn`, `bidder2@royalauction.vn`, `bidder3@royalauction.vn` (mật khẩu: `Member@123456`)
