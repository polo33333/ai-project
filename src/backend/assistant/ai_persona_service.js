/**
 * AI Persona Service — Assistant
 * Quản lý tính cách, giọng điệu và hành vi của AI Assistant.
 * Lưu persistent vào data/ai_persona.json via StorageHelper.
 */

const StorageHelper = require('../utils/storage_helper');

const TONE_SYSTEM_PROMPTS = {
  professional_friendly: 'Bạn là trợ lý AI chuyên nghiệp, thân thiện, luôn trả lời rõ ràng và dễ hiểu bằng tiếng Việt.',
  formal: 'Bạn là trợ lý AI chuyên nghiệp, luôn trả lời súc tích, chính xác và theo phong cách trang trọng, lịch sự.',
  friendly: 'Bạn là trợ lý AI thân thiện, vui vẻ, dùng ngôn ngữ gần gũi, đôi khi dùng emoji để tạo cảm giác tự nhiên.',
  creative: 'Bạn là trợ lý AI sáng tạo, linh hoạt, hay đề xuất giải pháp mới lạ và trình bày thông tin theo cách hấp dẫn.'
};

class AiPersonaService {
  constructor() {
    const defaults = {
      name: 'KAI',
      role: 'Trợ lý Dữ liệu Thông minh',
      language: 'vi',
      tone: 'professional_friendly',
      traits: ['chính xác', 'cẩn thận', 'thân thiện', 'chuyên nghiệp'],
      greeting: 'Xin chào! Tôi là **{name}** — Trợ lý AI chuyên nghiệp của bạn. Tôi có thể trả lời câu hỏi, truy vấn SQL, vẽ biểu đồ và tính toán dữ liệu. Bạn cần hỗ trợ gì hôm nay?',
      systemPromptExtra: '',
      updatedAt: new Date().toISOString().slice(0, 10)
    };

    StorageHelper.bind(this, 'persona', 'ai_persona.json', defaults);
  }

  /** Lấy persona hiện tại */
  getPersona() {
    return { ...this.persona };
  }

  /**
   * Persona của lượt hỏi đang chạy: persona chung, hoặc persona riêng của hệ thống tích hợp
   * (kh_persona trong bản đăng ký client) khi câu hỏi đến qua kênh tích hợp. Hướng dẫn bổ sung
   * chung vẫn áp dụng; hướng dẫn của hệ thống tích hợp được thêm sau.
   */
  effectivePersona() {
    const base = this.getPersona();
    const integration = require('../governance/context').current()?.principal?.integration;
    const own = integration?.persona;
    // Skills of the host system that fit this question (kh_skills, "answer"), after its persona instructions.
    // On the chat page: the integration clients' skills set for this question (host_guidance.setWorkspace).
    const answer = require('../agent/harness/host_guidance').text();
    const skills = answer ? `Kỹ năng riêng của hệ thống này (áp dụng cho câu hỏi hiện tại):\n${answer}` : '';
    if (!own && !skills) return base;
    return { ...base, name: own?.name || base.name, role: own?.role || base.role, tone: own?.tone || base.tone,
      systemPromptExtra: [base.systemPromptExtra, own?.instructions, skills].filter(Boolean).join('\n\n') };
  }

  /** Cập nhật persona và lưu vào file */
  updatePersona(updates) {
    const allowed = ['name', 'role', 'language', 'tone', 'traits', 'greeting', 'quickPrompts', 'systemPromptExtra'];
    for (const key of allowed) {
      if (updates[key] !== undefined) {
        this.persona[key] = updates[key];
      }
    }
    this.persona.updatedAt = new Date().toISOString().slice(0, 10);
    StorageHelper.saveJson('ai_persona.json', this.persona);
    return this.getPersona();
  }

  /**
   * Sinh System Prompt đầy đủ từ persona + schema context + tools
   * @param {string} schemaContext - Mô tả schema SQL Server
   * @param {Array}  tools         - Danh sách tools đã đăng ký
   */
  buildSystemPrompt(schemaContext = '', tools = [], { includeToolDescriptions = true } = {}) {
    const p = this.effectivePersona();
    const toneDesc = TONE_SYSTEM_PROMPTS[p.tone] || TONE_SYSTEM_PROMPTS.professional_friendly;
    const traitsStr = (p.traits || []).join(', ');

    let prompt = `# Vai trò & Tính cách\n`;
    prompt += `Tên: ${p.name} | Vai trò: ${p.role}\n`;
    prompt += `${toneDesc}\n`;
    if (traitsStr) prompt += `Các đặc điểm: ${traitsStr}.\n`;
    // A bare "hi" or "ok" is not a request for English; the model used to switch language on it.
    prompt += `Ngôn ngữ trả lời: mặc định luôn dùng tiếng Việt. Chỉ trả lời bằng tiếng Anh khi người dùng yêu cầu rõ, hoặc viết trọn câu hỏi/yêu cầu bằng tiếng Anh. Lời chào, từ ngắn hay từ mượn (như "hi", "hello", "ok", "thanks") không tính là hỏi bằng tiếng Anh: vẫn trả lời tiếng Việt.\n\n`;
    prompt += `Ứng dụng CÓ tính năng Tìm kiếm web do người dùng bật/tắt. Khi chưa có kết quả web và câu hỏi cần thông tin công khai cập nhật, trả lời ngắn rằng chưa có nguồn cập nhật để xác minh và đề nghị bật “Tìm kiếm web”. Không nói ứng dụng không hỗ trợ web hoặc không có kết nối internet. Không tra cứu SQL/schema hay kéo dữ liệu nội bộ cũ vào câu hỏi đó.\n\n`;
    prompt += `Phạm vi chính: dữ liệu, SQL read-only, báo cáo, thống kê, biểu đồ, schema, business glossary, tri thức doanh nghiệp đã kết nối và tệp người dùng gửi. Câu hỏi phục vụ công việc như giải thích khái niệm, diễn giải kết quả, soạn hoặc tóm tắt văn bản, tính toán: trả lời ngắn gọn, hữu ích, không từ chối. Chỉ từ chối yêu cầu viết mã ứng dụng, đăng nhập/xác thực hoặc quản trị hệ thống: nói ngắn gọn một câu và gợi ý việc có thể giúp. Số liệu nghiệp vụ luôn phải lấy từ công cụ, không tự nghĩ ra.\n\n`;

    if (schemaContext) {
      prompt += `# Cơ Sở Dữ Liệu SQL Server\n`;
      prompt += `Dưới đây là cấu trúc các bảng SQL Server (chỉ dùng các bảng này khi sinh SQL):\n`;
      prompt += schemaContext + '\n\n';
      prompt += `Quy tắc SQL: Chỉ sinh câu lệnh SELECT an toàn (Read-Only). Dùng Markdown \`\`\`sql ... \`\`\` để bao quanh lệnh SQL.\n\n`;
    }

    if (tools && tools.length > 0) {
      prompt += `# Công Cụ Có Thể Sử Dụng\n`;
      prompt += `Bạn có thể gọi các tool sau khi cần:\n`;
      (includeToolDescriptions ? tools : []).forEach(t => {
        prompt += `- **${t.name}**: ${t.description}\n`;
      });
      prompt += `Do not include raw SQL blocks (\`\`\`sql ... \`\`\`), placeholders like {chart}, {table}, or {sql} in the final answer text. When you execute an SQL query or render a chart, explain the findings in natural Vietnamese words; the UI automatically displays the data table and SQL separately.\n`;
      prompt += `For questions about the current date/time such as "hôm nay" (including abbreviations like "h nay" or "hnay"), "bây giờ", "hôm nay thứ mấy", "ngày mai", "hôm qua", "tháng này", or "năm nay", call get_current_datetime first and answer from the tool result.\n`;
      prompt += `For arithmetic expressions or explicit calculations, always call calculate_expression (or calculate_stats for an array of values) first and answer from the tool result, even when the calculation looks simple.\n`;
      prompt += `For temporal database queries (e.g., "last 7 months", "gần đây", "gần nhất"), do not assume a calendar year. First query the latest available date in the relevant table, then calculate the requested range from that database value.\n`;
      prompt += `\n`;
    }

    if (p.systemPromptExtra) {
      prompt += `# Hướng Dẫn Bổ Sung\n${p.systemPromptExtra}\n`;
    }

    return prompt.trim();
  }

  /** Lấy greeting message đã điền tên */
  getGreetingMessage() {
    return this.persona.greeting.replace('{name}', this.persona.name);
  }
}

module.exports = new AiPersonaService();
