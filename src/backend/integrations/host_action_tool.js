'use strict';
// AI tool "host_action": proposes a button for an action of the host system's
// manifest (plan 4.4/4.7). It never runs anything: the proposal is returned to
// the widget, the user presses the button, and the host checks permissions and
// performs it. Available only in the integration channel, with the actions the
// current user is entitled to.
const BaseTool = require('../agent/tools/base_tool');
const actions = require('./actions');

function currentActions() {
  const principal = require('../governance/context').current()?.principal;
  return principal?.channel === 'integration' ? principal.integration?.actions || [] : [];
}

class HostActionTool extends BaseTool {
  constructor() {
    super({
      name: 'host_action',
      description: 'Đề xuất một nút thao tác trên hệ thống người dùng đang dùng (mở trang, mở bản đồ, tìm kiếm...).',
      parameters: {
        type: 'object',
        properties: {
          action: { type: 'string', description: 'Mã thao tác trong danh sách.' },
          params: { type: 'object', description: 'Tham số đúng JSON Schema của thao tác.' },
          label: { type: 'string', maxLength: 32, description: 'Nhãn nút 2–5 từ tiếng Việt, bắt đầu bằng động từ, ví dụ "Mở bản đồ", "Xem chi tiết", "Mở GP 12/GP". '
            + 'Không đưa điều kiện lọc, tên dài hay lời mời vào nhãn; những chi tiết đó viết trong câu trả lời.' }
        },
        required: ['action', 'params']
      },
      timeoutMs: 5000
    });
  }

  available() {
    return currentActions().length > 0;
  }

  toDefinition() {
    const list = currentActions();
    if (!list.length) return super.toDefinition();
    const description = 'Đề xuất nút thao tác trên hệ thống người dùng đang dùng. Chỉ gọi khi người dùng muốn mở, xem hoặc tìm trên hệ thống; '
      + 'không gọi để trả lời câu hỏi dữ liệu. Mã (id) trong tham số phải lấy từ kết quả truy vấn, không đoán. '
      + 'Nhãn nút ngắn (2–5 từ); câu trả lời nêu rõ nút sẽ mở gì và với điều kiện nào. Thao tác có thể dùng:\n' + actions.describe(list);
    const parameters = structuredClone(this.parameters);
    parameters.properties.action.enum = list.map(action => action.id);
    return { type: 'function', function: { name: this.name, description, parameters }, name: this.name, description, parameters };
  }

  async run(args) {
    const result = actions.propose(currentActions(), args || {});
    if (!result.ok) throw new Error(result.error);
    return { proposal: result.proposal, status: 'proposed',
      note: 'Đã tạo nút; thao tác CHƯA được thực hiện. Trả lời một câu ngắn nêu nút sẽ mở gì, kèm điều kiện lọc nếu có.' };
  }
}

module.exports = HostActionTool;
