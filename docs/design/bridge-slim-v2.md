# AgentBridge Slim v2 — Blueprint tinh gọn ("Bấm 1 cái chuông")

Mục tiêu: sau khi commit + push bản đầy đủ lên GitHub (làm mốc backup an toàn), tinh gọn từ **~44.3k dòng (244 file `.ts`)** xuống lõi nhỏ gọn, ít token nhất, mọi agent (Claude / Codex / Gemini / ChatGPT) nhìn vào biết gọi nhau ngay lập tức.

## Bước 0 — Bắt buộc làm TRƯỚC khi xóa/sửa bất kỳ gì
1. Push `worktrees/chatgpt-provider` (`feat/chatgpt-background-provider`, commit `162c64a`) lên `origin` (PR #1).
2. Commit + push toàn bộ checkpoint hiện tại của `source` (`feat/gemini-web`, hiện có 150 file chưa commit sau `41caae9`) lên `origin` và gắn tag `archive/pre-slim-20261128`.
3. Chỉ sau khi GitHub đã có đủ 2 nhánh mới bắt đầu dọn trên Mac.

## 1. Giao diện "1 cái chuông" (CLI + MCP siêu gọn)
Thay hàng chục lệnh/tool rải rác bằng đúng **4 nhóm động từ** (schema MCP < 350 token tổng cộng):

| Nhóm | CLI (`oab ...`) | MCP (cho Gemini) | Mục đích |
|---|---|---|---|
| **Gọi peer** | `oab call <claude\|codex\|gemini\|gpt> "<msg>" [-t thread] [-f file]` | `bridge_call(to, msg, thread)` + `bridge_wait(id)` | Nhắn/giao việc cho bất kỳ ai; `gpt` mặc định bám đúng `thread` theo dự án, không mở chat mới bừa |
| **Phòng họp** | `oab meeting show\|log` | `meeting_check`, `meeting_read`, `meeting_log(id, text, wake?)` | Đọc/ghi `gemini.md` từng TASK, chỉ đánh thức chair khi có `@Claude`/`@Codex`/`@chair` |
| **Danh bạ** | `oab peers` | *(gộp trong `meeting_check` nếu cần)* | 1 dòng/peer đang online + trạng thái quota |
| **Điều khiển** | `oab hold \| release` | — | Tạm dừng / mở lại pipeline khi user tự thao tác |

- **Prompt tối giản:** mọi tin nội bộ dùng khung 1 dòng (`[bridge] <content>`), không lặp UUID/header/BEGIN-END khi không cần reply.
- **ChatGPT làm worker mặc định không giới hạn:** `oab call gpt` / `bridge_call("gpt", ...)` ép `thread` ổn định theo dự án, giữ model đang chọn trên ChatGPT, hỗ trợ `--chat <url|id>` và `OAB_CHATGPT_ALLOW_TOOLS=1` (`@websearch`, `@browser`, `@github`).

## 2. Những phần bỏ khỏi bản chạy trên Mac (đã lưu trên GitHub)
- **Tầng UI Accessibility cũ (`~1.5k+` dòng + 2 helper app):** `ArgonGeminiDriver.app`, `ArgonChatGPTDriver.app`, `native-app.ts`, `ui-lock.ts`, `top-chats.ts`, phần UI-wake cũ trong `gemini-file-watch.ts`.
- **Tầng OAB Job Lease / Proposal Queue cũ (`~5k+` dòng):** `jobs.ts`, `dispatcher.ts`, `worker-io.ts`, `worker-takeover.ts`, `native-workflow.ts`, `session-router.ts` và **8 tool MCP cũ** (`argon_worker_context`, `heartbeat`, `message`, `complete`, `block`, `next`, `ping`, `guide`) → **tiết kiệm ~1.5k–2.5k input token trên MỌI lượt chat Gemini**.
- **Worker/runner không dùng trên Mac này:** `chatgpt-runner.ts` cũ (48 KB, thay bằng `chatgpt-provider` mới), `antigravity-run.ts`, `antigravity-worker.ts`, `model-worker.ts`, `claude-reviewer.ts` (nếu bỏ hẳn OAB queue).
- **Gộp worktree:** merge PR #1 (`chatgpt-provider`) vào nhánh chính, xóa worktree thừa để Mac chỉ chạy **1 thư mục `source`** và đúng **3 LaunchAgent**: `registry`, `relay` (`meeting-watch` + `gemini-web-wake`), và `chatgpt`.

## 3. Lộ trình thực hiện (3 pha ngắn, mỗi pha 1 commit)
- **Pha 1 (Backup & Merge):** Push PR #1 + checkpoint `feat/gemini-web` + tag `archive/pre-slim-20261128`; merge `chatgpt-provider` vào `source`.
- **Pha 2 (Mặt API "1 cái chuông"):** Dựng `oab call` + 5 tool MCP gọn (`bridge_call`, `bridge_wait`, `meeting_check`, `meeting_read`, `meeting_log`) + `oab peers`; cập nhật 1 bản hướng dẫn ngắn (<20 dòng) dùng chung cho Claude/Codex/Gemini.
- **Pha 3 (Cắt bỏ phần thừa):** Xóa các module/app/LaunchAgent cũ trong danh sách mục 2, kiểm `tsc --noEmit` + `pnpm test`, build & restart 3 LaunchAgent gọn nhẹ.
