# Hai lối vào: QBooks Đóng hàng và QBooks Media

Hệ thống vẫn là **một** QBooks (chung đăng nhập, phân quyền và dữ liệu), nhưng có hai đường link riêng. Mỗi link mở thẳng vào mảng của nó, có tên và biểu tượng riêng khi thêm vào màn hình điện thoại.

| Link | Tên trên màn hình | Mở vào |
|---|---|---|
| `https://<tên-miền>/dong-hang` | Đóng hàng (biểu tượng xanh ngọc) | Giao hàng. Nhân viên kho vào thẳng danh sách **Đóng hàng** |
| `https://<tên-miền>/media` | QBooks Media (biểu tượng tím) | Quản lý Media |
| `https://<tên-miền>/` | QBooks | Cả hai mảng, như trước đây |

- Mở bằng link riêng thì menu chỉ hiện mảng đó (cùng phần Quản trị, nếu có quyền).
- Nếu người dùng không có quyền ở mảng của link (ví dụ nhân viên Media mở `/dong-hang`), ứng dụng hiện các mảng họ được dùng, không để màn hình trống.
- Quản lý cần xem cả hai mảng thì dùng link gốc `/`.

**Thêm vào màn hình chính**
- iPhone: mở link bằng Safari, chọn **Chia sẻ → Thêm vào MH chính**.
- Android: mở link bằng Chrome, chọn **⋮ → Thêm vào màn hình chính** (hoặc **Cài đặt ứng dụng**).

## Bật hoặc tắt mảng theo khách

Biến môi trường `QBOOKS_MODULES` trên Cloudflare Pages:

| Giá trị | Kết quả |
|---|---|
| (không đặt) | Bật cả hai mảng |
| `orders` | Chỉ Giao hàng / Đóng hàng |
| `media` | Chỉ Media |
| `orders,media` | Cả hai |

Mảng bị tắt sẽ bị ẩn khỏi menu và máy chủ từ chối mọi thao tác của mảng đó, kể cả với tài khoản quản trị. Dữ liệu cũ vẫn giữ nguyên; bật lại là dùng tiếp được.
