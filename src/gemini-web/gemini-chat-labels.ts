/** Accessible names are provisional until the live probe is reviewed. */
export const labels = {
  composer: /^(?:Enter a prompt(?: here| for Gemini)?|Ask Gemini|Message Gemini|Type a message|Nhập (?:lời nhắc|câu lệnh|tin nhắn)(?: tại đây)?|Hỏi Gemini|Nhắn tin cho Gemini)$/i,
  modelPicker: /^(?:Open mode picker|Choose (?:a )?model|Select (?:a )?model|Model(?: picker)?|Chọn (?:mô hình|kiểu máy)|Mô hình|Helium|Neon|Auto|Tự động|Fast|Thinking|Pro)(?:\b|$)/i,
  helium: /Helium/i,
  auto: /^(Auto|Tự động)/i,
  send: /^(?:Send(?: message| prompt)?|Submit prompt|Gửi(?: tin nhắn| lời nhắc| câu lệnh)?)$/i,
  stop: /^(?:Stop(?: generating| response| generation)?|Dừng(?: tạo| phản hồi| tạo câu trả lời)?)$/i,
  response: /(?:Gemini (?:said|response|answer)|(?:response|answer) from Gemini|Gemini (?:đã nói|trả lời)|(?:câu trả lời|phản hồi) của Gemini)/i,
  copy: /^(?:Copy(?: response| answer| text| to clipboard)?|Sao chép(?: câu trả lời| phản hồi| văn bản)?)$/i,
  task: /(?:\bTask\b|agent mode|chế độ tác nhân|chế độ nhiệm vụ|Tác vụ|Nhiệm vụ)/i,
  exitTask: /(?:Exit|Leave|Disable|Turn off|Thoát|Tắt|Rời khỏi).*(?:Task|agent|tác vụ|nhiệm vụ|tác nhân)/i,
  taskWorkspace: /(?:Task workspace|Agent workspace|Không gian làm việc.*(?:tác vụ|nhiệm vụ|tác nhân))/i,
  signIn: /^(?:Sign in|Log in|Đăng nhập)$/i,
  captcha: /(?:reCAPTCHA|captcha|verify (?:that )?you are human|xác minh.*(?:người|robot)|không phải là (?:rô-bốt|robot))/i,
  add: /^(?:Add(?: files| attachments)?|Upload(?: files)?|Thêm(?: tệp| tệp đính kèm)?|Tải tệp lên|\+)$/i,
  moreUploads: /^(?:More uploads|Tải lên khác)$/i,
  importCode: /^(?:Import code|Nhập mã)$/i,
  githubOption: /^(?:GitHub|Import from GitHub|Nhập từ GitHub|Kho lưu trữ GitHub)$/i,
  folderOption: /^(?:Folder|Upload folder|Tải thư mục lên|Thư mục)$/i,
  githubUrlInput: /(?:GitHub|repository|URL|liên kết|kho lưu trữ)/i,
  importConfirm: /^(?:Import|Add|Continue|Nhập|Thêm|Tiếp tục)$/i,
  attachmentChip: /(?:Remove|Xoá|Xóa|code|repository|thư mục|folder|github)/i,
  close: /^(?:Close|Cancel|Đóng|Hủy|Huỷ)$/i,
} as const;

export function chooseModel<T extends {label: string; disabled: boolean}>(items: readonly T[]): T | undefined {
  return items.find(item => !item.disabled && labels.helium.test(item.label)) ??
    items.find(item => !item.disabled && labels.auto.test(item.label));
}
