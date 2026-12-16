# HỌC THUỘC PHẦN MẠNG TRONG 10 PHÚT (PHIÊN BẢN SIÊU DỄ HIỂU)

Quên hết mấy chữ tiếng Anh khó hiểu đi. Dưới đây là **toàn bộ những gì bạn cần biết và nói với cô**, giải thích bằng chuyện đời thường.

---

## PHẦN 1: HỆ THỐNG CỦA MÌNH LÀM CÁI GÌ? (Nói 2 câu là xong)

- **Server (`npm run server`)**: Là **ông chủ sàn đấu giá**, mở cửa chờ người vào đặt giá.
- **Client (`npm run client`)**: Là **người mua**, gõ lệnh để xem phòng, nạp tiền, đặt giá.
- **Cổng C (`auction_tcp_gateway.exe`)**: Là **anh bảo vệ viết bằng ngôn ngữ C** đứng ở cửa, nhận tin từ người mua rồi chuyển vào cho ông chủ, đồng thời ghi sổ nhật ký.

> **Tại sao có tận 3 cổng `5001`, `5002`, `5003`?**
> - **Cổng `5001` (TCP):** Cửa chính để đăng nhập, đặt giá (cần **chắc chắn, không được mất tin**).
> - **Cổng `5003` (TCP qua C):** Cửa phụ do anh bảo vệ **C** đứng gác để trình diễn các kỹ thuật C đã học trên lớp (`poll`, `thread`, `fork`).
> - **Cổng `5002` (UDP):** Loa phát thanh thông báo giá mới cho ai thích nghe (**nhanh**, nhưng sợ rơi tin nên phải có cơ chế xác nhận đã nhận).

---

## PHẦN 2: 6 KỸ THUẬT MÔN HỌC (GIẢI THÍCH BẰNG ĐỜI THƯỜNG)

### 1. Chống dính tin & cắt tin TCP (TCP Framing)
- **Chuyện đời thường:** Bạn nhắn 2 tin Zalo *"Alo"* rồi *"Đặt 100k"*, nhưng mạng TCP gộp chung thành 1 cục *"AloĐặt 100k"* (**dính gói**), hoặc cắt đôi thành *"AloĐặt"* rồi *"100k"* (**phân mảnh**).
- **Cách mình giải quyết:** Trước mỗi tin nhắn, mình dán thêm **1 cái nhãn 5 byte** ở đầu ghi rõ: *"Tin này của RoyalAuction ('RA'), loại lệnh gì, dài đúng bao nhiêu chữ"*.
  - Bên nhận đọc cái nhãn thấy ghi *"dài 50 chữ"* → nó sẽ gom đúng 50 chữ mới xử lý, thiếu thì chờ đọc tiếp, thừa thì để dành cho tin sau.
- **File code:** `net_io.c` (C) và `tcpBinaryServer.js` (Node).

### 2. Multiplexing (`poll()` và `select()`) — *1 người trông 100 bàn*
- **Chuyện đời thường:** Thay vì thuê 100 nhân viên đứng canh 100 bàn (tốn RAM, sập máy), chỉ cần **1 anh quản lý** đi lướt qua 100 bàn: bàn nào giơ tay (có dữ liệu) thì phục vụ bàn đó.
- **Trong dự án:**
  - Anh bảo vệ C (`auction_tcp_gateway.c`) dùng **`poll()`** để 1 mình canh cùng lúc hàng chục người mua.
  - Chương trình gõ lệnh C (`auction_cli_client.c`) dùng **`select()`** để canh cùng lúc 2 thứ: **bàn phím của bạn** và **tin nhắn từ Server** (nên bạn đang gõ dở lệnh mà có người khác đặt giá, màn hình vẫn tự hiện giá mới).

### 3. Đa luồng (`Thread`) & Đa tiến trình (`Fork`)
- **Đa luồng (`pthread` / `worker_threads`):** Giống như trong **1 quán ăn** có nhiều nhân viên dùng chung 1 cái bếp.
  - *Trong dự án:* Có luồng phụ chuyên đi tính toán chữ ký bảo mật (`HMAC-SHA256`) và đo độ trễ, để luồng chính rảnh tay nhận lệnh đặt giá.
- **Đa tiến trình (`fork()`):** Giống như **mở thêm 1 chi nhánh riêng**, có bộ nhớ riêng, không đụng chạm ai.
  - *Trong dự án:* Tách riêng 1 tiến trình con chỉ để **ghi file nhật ký (`logs/auction-audit.log`)** cho khỏi làm chậm hệ thống chính.
  - **Tránh Zombie (Tiến trình ma):** Khi tiến trình con làm xong việc và tắt đi, tiến trình cha phải thu dọn xác nó bằng tín hiệu **`SIGCHLD`** + `waitpid()`, nếu không nó thành Zombie chiếm bộ nhớ.

### 4. Non-blocking I/O & `TCP_NODELAY` — *Không đứng chờ chết*
- **Non-blocking:** Bình thường gọi hàm đọc/gửi mạng mà chưa có dữ liệu là chương trình **đứng hình chờ luôn**. Bật Non-blocking thì chưa có gì nó trả về ngay để đi làm việc khác.
- **`TCP_NODELAY`:** Bình thường mạng hay gom nhiều tin nhỏ lại chờ đủ mới gửi cho tiết kiệm. Bật cái này lên để **có lệnh đặt giá là bắn đi ngay lập tức**, không chờ.

### 5. `writev()` / `WSASend()` (Scatter/Gather) — *Bê 1 lần thay vì 2 lần*
- **Chuyện đời thường:** Thay vì bê cái nhãn (5 byte) chạy ra cửa 1 lần, rồi quay lại bê gói hàng (JSON) chạy ra cửa lần 2 → **`writev()`** cho phép kẹp cả nhãn + hàng vào **1 lần bê duy nhất** xuống hệ điều hành. Nhanh hơn, ít tốn công hơn.

### 6. UDP Stop-and-Wait ARQ & `SIGIO` — *Gửi thư phải có ký nhận*
- **Stop-and-Wait ARQ:** Mạng UDP gửi nhanh nhưng hay rơi rớt. Nên mỗi tin gửi đi mình đánh số thứ tự (`seq: 1, 2, 3...`). Gửi xong số 1 thì **đứng chờ** bên kia nhắn lại `"ACK:1"` (đã nhận!). Quá **1.2 giây** chưa thấy xác nhận thì **gửi lại** (tối đa 2 lần).
- **`SIGIO` (Signal-driven I/O):** Thay vì cứ 1 giây lại chạy ra hòm thư ngó xem có thư UDP chưa, mình nhờ hệ điều hành: *"Khi nào có thư tới thì bấm chuông `SIGIO` gọi tôi dậy đọc"*.

---

## PHẦN 3: KỊCH BẢN DEMO TRƯỚC MẶT CÔ (LÀM ĐÚNG 3 BƯỚC)

1. **Mở Terminal 1 (Bật Server):**
   ```bash
   npm run server
   ```
2. **Mở Terminal 2 (Bật Client):**
   ```bash
   npm run client
   ```
3. **Gõ lần lượt 5 lệnh này cho cô xem:**
   ```text
   ping
   resolve google.com
   login bidder2@royalauction.vn Member@123456
   join SERKO-LUX-01
   bid 186000000
   ```
   *(Nếu cô hỏi thêm phần C, mở `./network-core/bin/auction_tcp_gateway.exe 5003 127.0.0.1 5001` và `./network-core/bin/auction_cli_client.exe 127.0.0.1 5003`)*.

---

## PHẦN 4: CÔ HỎI GÌ THÌ TRẢ LỜI ĐÚNG 1 CÂU NÀY

| Cô hỏi | Bạn trả lời |
|---|---|
| **"Em chống dính gói / cắt gói TCP thế nào?"** | *"Dạ em gắn header 5 byte ghi độ dài gói tin ở đầu; bên nhận gom vào buffer đủ đúng số byte mới cắt ra xử lý ạ."* |
| **"Em dùng Multiplexing ở đâu?"** | *"Dạ Gateway C dùng `poll()` để 1 luồng phục vụ nhiều client, còn Client C dùng `select()` để vừa gõ phím vừa nhận tin từ server ạ."* |
| **"Em dùng `fork()` và `thread` làm gì?"** | *"Dạ `thread` để xử lý log/hash song song, còn `fork()` tách tiến trình con ghi file log có `flock()` khóa file và dùng `SIGCHLD` chống Zombie ạ."* |
| **"Advanced I/O của em là gì?"** | *"Dạ em dùng Non-blocking socket, `TCP_NODELAY`, `writev()`/`WSASend()` gửi header+payload trong 1 lần gọi, và `SIGIO` cho UDP monitor ạ."* |
| **"UDP mất gói thì sao?"** | *"Dạ em làm Stop-and-Wait ARQ: đánh số `seq`, chờ `ACK:<seq>`, quá 1.2 giây không thấy ACK thì tự gửi lại ạ."* |
