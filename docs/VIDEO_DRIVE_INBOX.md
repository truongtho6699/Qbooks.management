# Chọn video đã tải lên Google Drive (Đóng hàng và Media)

Nhân viên quay video bằng camera điện thoại, rồi tải video lên một thư mục cố định trên Shared Drive của công ty bằng **app Google Drive**. App Drive vẫn tải tiếp khi khóa màn hình. Sau đó, trong QBooks:

- **Đóng hàng**: bấm **Chọn video đã tải lên Drive**, chọn một hoặc nhiều video, rồi bấm **Lưu và đóng hàng**. Video được gắn vào đơn khi lưu.
- **Media** (Quay bài, Xử lý video): bấm **Hoặc chọn video đã tải lên Drive**, chọn một video, rồi bấm Lưu.

Danh sách chỉ hiện video **chưa gắn ở đâu**, mới nhất lên đầu, gồm ảnh thu nhỏ, thời lượng, giờ tải xong và người tải. Mặc định danh sách lọc **Chỉ video tôi tải lên**, theo tài khoản Google mà nhân viên đã dùng để tải video lên.

Mỗi video Drive chỉ gắn được **một lần**: hoặc vào một đơn, hoặc vào một bài/tiết. Nếu hai người cùng chọn một video, người lưu sau sẽ được báo chọn lại. Video vẫn nằm nguyên trên Drive; QBooks chỉ lưu liên kết.

## Cài đặt (làm một lần)

1. **Tạo thư mục nhận video** trên Shared Drive, ví dụ `Video đóng hàng` và `Video Media`. Có thể dùng chung một thư mục cho cả hai.
2. **Cấp quyền:**
   - Nhân viên cần quyền **Người đóng góp** (Contributor) trở lên để tải video vào thư mục.
   - **Tài khoản Google của hệ thống** cần ít nhất quyền **Người xem** (Viewer) trên Shared Drive. Đây là tài khoản đã cấp `GOOGLE_REFRESH_TOKEN`, cũng là tài khoản đang dùng để chuyển video R2 sang Drive.
3. **(Không bắt buộc) Khai báo biến môi trường.** Mặc định hệ thống dùng hai thư mục đã tạo sẵn trong "Lưu trữ video": [Video đóng hàng - tải lên](https://drive.google.com/drive/folders/1UOJoZ9kRts1u3gM3bT3b6X4vYlLNYa60) và [Video Media - tải lên](https://drive.google.com/drive/folders/1tSt7MBXoHE1Oomhn2KqA4gXzhw8of144). Muốn dùng thư mục khác thì trên Cloudflare Pages (Settings → Variables). Mỗi biến nhận đường link thư mục hoặc mã thư mục:
   - `DRIVE_PICK_PACK_FOLDER`: thư mục video đóng hàng.
   - `DRIVE_PICK_MEDIA_FOLDER`: thư mục video Media.
4. **Chạy migration** `migrations/0019_drive_inbox_links.sql` trên D1. Migration này chỉ thêm bảng `drive_links`, không sửa dữ liệu cũ.
5. Triển khai lại (deploy), rồi thử: tải một video bằng app Drive và mở một đơn chờ đóng hàng.

## Ghi chú

- Danh sách chỉ xét video tải lên trong **120 ngày gần nhất**. Muốn xem thêm video cũ hơn, bấm **Xem video cũ hơn** trong cửa sổ chọn.
- Video phải tải xong lên Drive thì mới hiện trong danh sách. Google chỉ hiện tệp sau khi tải xong, và không lưu thời điểm bắt đầu tải.
- Ảnh thu nhỏ do Google tạo sau vài phút. Video vừa tải lên có thể chỉ hiện biểu tượng ▶ trong lúc chờ.
- Nếu bỏ một video khỏi bài/tiết Media bằng cách thay liên kết khác, video cũ sẽ hiện lại trong danh sách chưa gắn.

## Khi máy chủ chưa đọc được Drive

Nếu khóa Google trên máy chủ (`GOOGLE_OAUTH_CLIENT_SECRET`/`GOOGLE_REFRESH_TOKEN`) chưa đúng, cửa sổ chọn video hiện nút **Cho phép truy cập Google Drive**:

- Bấm nút này, rồi chọn đúng tài khoản Google của nhân viên. QBooks chỉ xin quyền **xem** Drive, không sửa hay xóa tệp.
- Việc này làm một lần trong mỗi phiên, khoảng 1 giờ. QBooks đọc danh sách và kiểm tra lại video khi lưu bằng chính quyền này.
- Tài khoản đó phải được chia sẻ thư mục nhận video.
- Ứng dụng điện thoại (bản APK) không mở được cửa sổ Google. Muốn chọn video từ Drive thì mở QBooks bằng Chrome hoặc Safari.

Khi khóa trên máy chủ được sửa đúng, hệ thống tự dùng lại khóa máy chủ và nhân viên không cần bấm nút này nữa.
