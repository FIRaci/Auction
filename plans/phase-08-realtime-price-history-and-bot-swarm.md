---
title: "Phase 8: Real-Time Timer Sync, Item Price Timeline, Winner Spotlight & TCP Bot Swarm"
status: completed
priority: P1
created: '2026-12-02'
---

# Phase 8: Real-Time Timer Sync, Price Timeline & Realistic TCP Bot Swarm

## Mục tiêu
1. **Đồng bộ 100% thời gian thực**: Lưu và trả `idleDeadline` trong `AuctionEngine` (`roomStates`, `getRoomById`, `join_room`, `item_activated`, `new_bid`) để mọi người vào phòng hoặc reload trang luôn thấy đồng hồ đếm ngược 3 phút / 30s khớp chính xác.
2. **Hành trình đẩy giá & Công bố Thắng cuộc**:
   - Endpoint `GET /api/items/:id/timeline` trả đầy đủ bước giá từ lúc khởi điểm đến lúc chốt, ai đẩy giá, chênh lệch `+delta`, chuỗi đếm 1/2/3 và người thắng.
   - Thêm `WinnerSpotlightBanner` công bố kết quả thắng cuộc nổi bật ngay trên sàn Web + thông tin đầy đủ trong Console.
3. **Bot Swarm qua TCP Binary thật (`botSwarmService.js` & `scripts/sim-bidders.js`)**:
   - Kết nối song song nhiều TCP socket thật tới `:5001` (hoặc C Poll Gateway `:5003`) với các tài khoản `collector1..collector8` trong DB, chiến lược *Early / Momentum / Sniper (CALL_2/3)* và giới hạn trần tự nhiên để kích hoạt thật `AuctionEngine`, `Fork Worker`, `Worker Thread`, `UDP ARQ`, `Socket FD Table` và Audit Logs chi tiết.
