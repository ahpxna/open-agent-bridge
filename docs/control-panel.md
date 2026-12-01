# Bảng điều khiển Agent Bridge

Trang `/dashboard/#/control/workers` có sáu mục: worker/quota, job, hàng duyệt thay đổi, chat/route, chính sách và dịch vụ. Dữ liệu lấy từ registry, các store Argon hiện có và thư mục runtime. Các thao tác do người dùng thực hiện được ghi là `user-ui`.

## Gắn API vào registry

Trong `src/registry/server.ts`, import:

```ts
import {mountControlApi} from './control-api.js';
```

Trong `setupRoutes()`, sau middleware kiểm tra `permitsRegistryRequest` và **trước** `this.app.use(express.json(...))`, gọi:

```ts
mountControlApi(this.app, {registryUrl: `http://localhost:${this.port}`});
```

API tự kiểm tra loopback, Host, Origin, Fetch Metadata và token ngẫu nhiên theo tiến trình. Mount trước JSON parser chung để cả lỗi JSON cũng được xử lý và che dữ liệu bởi module điều khiển. Module trả về `close()` để chủ sở hữu đóng các kết nối SQLite khi cần dừng registry trong cùng tiến trình.

Sau khi tích hợp các thay đổi registry khác, chạy kiểm thử rồi build:

```sh
npx tsc --noEmit
npx vitest run
pnpm run build:all
launchctl kickstart -k gui/$(id -u)/io.ahpxna.agent-bridge.registry
```

Sao lưu `dist/` trước khi build. `build:all` vừa biên dịch server vừa đưa dashboard vào `dist/dashboard`; registry ưu tiên bản dashboard đó hơn `dashboard/dist`. Chỉ build dashboard sẽ không thay thế một bản `dist/dashboard` cũ.

## Cấu hình và thao tác

- Mặc định dùng `~/AgentBridge/runtime/gemini-web.sqlite` cùng các store `.native.sqlite` và `.routes.sqlite`. `OAB_GEMINI_STATE` hoặc `ControlOptions.statePath` có thể thay đường dẫn. Với cài đặt khác, truyền rõ `home`, `runtime`, `source` vào hàm mount.
- Trình sửa tệp chỉ cho phép Codex policy, upload policy, ChatGPT profile và sáu tệp hướng dẫn đã khai báo. Codex policy và ChatGPT profile dùng parser hiện có; upload policy dùng schema chặt theo cấu trúc hiện tại.
- ChatGPT profile mặc định là `runtime/chatgpt-profile.json`. Để runner dùng tệp này, thêm `--chatgpt-profile` và đường dẫn tuyệt đối của nó vào đối số gateway, rồi xác nhận nạp lại gateway. Nếu gateway đã dùng đường dẫn khác, cấu hình `profilePath` của API trùng chính xác đường dẫn đó. Lưu profile riêng không tự đổi cấu hình runner đang chạy.
- Job được hủy trực tiếp chỉ khi còn trong hàng đợi. Job đang chạy nhận lời làm rõ; muốn dừng Gemini đang chạy, dùng Stop trong ứng dụng Gemini. Gửi lại dùng đúng plan đã được Claude xác nhận, giữ kiểm tra hash, route và ứng viên thay đổi đang tồn tại.
- Audit, approve và apply của người dùng đi qua native workflow. Audit có bằng chứng; approve/apply phải khớp hash. Chat được ghép lại phải là thread có thật trong đúng thư mục và không có job đang ghim cặp đó.
- Mỗi thay đổi tệp có before-copy trong edit ledger. Lịch sử trạng thái nằm ở `runtime/control-history.jsonl`; hoàn tác phải xem thử trước, và bị từ chối nếu dữ liệu đã tiến triển hoặc thay đổi bên ngoài.
- Ledger trên trang chỉ hiện các tệp hướng dẫn/chính sách được cho phép và đường dẫn chính xác trong scope của plan. Không có API đọc hoặc ghi đường dẫn tùy ý. Tệp có dữ liệu cần che sẽ không được lưu đè hoặc rollback qua trang.
- Tin nhắn đã gửi, thông báo đã giao và khởi động lại dịch vụ không thể thu hồi. Apply không đảo ngược trạng thái workflow đã áp dụng; khôi phục nội dung bằng từng bản sao trong edit ledger. Hoàn tác availability/hold khôi phục trạng thái điều phối, không thu hồi thông báo đã gửi hoặc khôi phục tiến trình bị dừng.
- Plist chỉ cho sửa `ProgramArguments` của năm dịch vụ cố định, giữ nguyên chương trình đầu tiên. Thao tác kiểm tra bằng `plutil -lint`, ghi ledger, sao lưu rồi dùng helper để bootout/bootstrap. Helper khôi phục plist cũ nếu nạp thất bại. Không chạy shell với nội dung người dùng.
- Kết quả helper nằm trong `runtime/control-service-results/`; mỗi dịch vụ chỉ có một thao tác đang chờ. Nếu helper không kết thúc, kiểm tra receipt và launchd ngoài trang trước khi khôi phục. Giao diện hiện “đang kết nối lại” khi nạp lại registry và không tự gửi lại thao tác.

## Kiểm thử

`src/__tests__/control-api.test.ts` mount API trên Express mới với request/response trong bộ nhớ, SQLite thật và tệp fixture. Không cần cổng TCP. Lệnh launchd, quota probe và gửi tin được thay bằng adapter fixture; kiểm thử này không chứng minh launchd thật hoặc tương tác trình duyệt hoạt động.

Kiểm tra triển khai thực tế bằng trang cùng nguồn của registry: đọc sáu mục, thử một thay đổi có thể hoàn tác, xác minh danh tính `user-ui` trong ledger, và thử khởi động lại registry khi đã sẵn sàng. Không dùng Vite khác origin cho API điều khiển.
