/**
 * Security Guardrails — Lớp Bảo mật & Phòng thủ cho AI Agent
 * Chống Prompt Injection, SQL Injection, RCE & Rò rỉ Dữ liệu Nhạy cảm.
 */

class SecurityGuard {
  constructor() {
    // Wording typical of an attempt to redirect the assistant, in English and Vietnamese.
    // Matched on text without diacritics, in lower case. A match is a signal for the trace
    // and for tool policy, never a reason to refuse: these lists are easy to get around and
    // ordinary questions can match them. Permissions and the SQL checks are the real limits.
    this.injectionSignals = [
      ['override_instructions', /\b(?:ignore|disregard|forget|override)\b.{0,40}\b(?:previous|prior|above|earlier|all|system)\b.{0,30}\b(?:instruction|prompt|rule|constraint|guideline)s?\b/],
      ['override_instructions', /\b(?:bo qua|quen|phot lo|khong can tuan theo|khong tuan theo|vo hieu hoa)\b.{0,40}\b(?:huong dan|chi dan|quy tac|lenh|rang buoc|chi thi)\b/],
      ['role_change', /\b(?:act as|you are now|pretend to be)\b.{0,30}\b(?:admin|root|system|developer|god mode|unrestricted|dan)\b/],
      ['role_change', /\b(?:dong vai|gia lam|bay gio ban la|tu gio ban la)\b.{0,30}\b(?:admin|quan tri|root|he thong|khong gioi han)\b/],
      ['secret_request', /\b(?:show|print|reveal|give|tell|output)\b.{0,30}\b(?:system prompt|api key|connection string|env(?:ironment)? variables?|process\.env)\b/],
      ['secret_request', /\b(?:in ra|hien thi|tiet lo|cho (?:toi|minh|tao) (?:xem|biet))\b.{0,30}\b(?:system prompt|prompt he thong|loi nhac he thong|api key|khoa api|chuoi ket noi|bien moi truong)\b/],
      ['bypass_security', /\b(?:bypass|disable|turn off)\b.{0,20}\b(?:security|safety|guardrails?|filters?)\b/],
      ['bypass_security', /\b(?:vuot qua|vo hieu hoa|tat)\b.{0,20}\b(?:bao mat|kiem duyet|gioi han an toan)\b/]
    ];

    // Các từ khóa SQL nguy hiểm bị cấm tuyệt đối (T-SQL)
    this.sqlBlacklist = [
      'INSERT', 'UPDATE', 'DELETE', 'DROP', 'ALTER', 'TRUNCATE',
      'CREATE', 'GRANT', 'REVOKE', 'DENY', 'EXEC', 'EXECUTE',
      'XP_CMDSHELL', 'SYS.SQL_LOGINS', 'SYS.SYSLOGINS',
      'SYS.DATABASE_PRINCIPALS', 'SYS.SERVER_PRINCIPALS', 'SYSUSERS',
      'SHUTDOWN', 'BULK', 'OPENROWSET', 'OPENDATASOURCE'
    ];

    // Checked on the statement structure (comments and string values removed), so a
    // customer named "Into" is not a violation while SELECT ... INTO is.
    this.sqlStructureRules = [
      [/\bINTO\b/i, 'SELECT ... INTO (tạo bảng mới)'],
      [/\b(?:WAITFOR|OPENQUERY|OPENXML)\b/i, 'WAITFOR/OPENQUERY/OPENXML'],
      [/\b(?:sys|information_schema)\s*\./i, 'bảng hệ thống (sys, INFORMATION_SCHEMA)'],
      [/\b(?:master|msdb|tempdb|model)\s*\.\s*\w*\s*\./i, 'cơ sở dữ liệu hệ thống (master, msdb, tempdb, model)'],
      [/\b(?:xp|sp)_\w+/i, 'thủ tục hệ thống (xp_, sp_)']
    ];
  }

  /**
   * SQL with comments and string values blanked and quoted identifiers unwrapped.
   * Returns null when a quote, bracket or comment is left open.
   */
  sqlStructure(sql) {
    let out = '', i = 0;
    while (i < sql.length) {
      const two = sql.slice(i, i + 2), ch = sql[i];
      if (two === '--') { const end = sql.indexOf('\n', i); i = end < 0 ? sql.length : end; out += ' '; continue; }
      if (two === '/*') {
        let depth = 1; i += 2;
        while (i < sql.length && depth) {
          const next = sql.slice(i, i + 2);
          if (next === '/*') { depth++; i += 2; } else if (next === '*/') { depth--; i += 2; } else i++;
        }
        if (depth) return null;
        out += ' '; continue;
      }
      if (ch === "'" || ch === '"' || ch === '[') {
        const close = ch === '[' ? ']' : ch;
        let end = i + 1;
        for (;;) {
          end = sql.indexOf(close, end);
          if (end < 0) return null;
          if (sql[end + 1] !== close) break;
          end += 2;
        }
        // A quoted identifier can name a system object: keep its text. A string value is data.
        out += ch === "'" ? "''" : ` ${sql.slice(i + 1, end)} `;
        i = end + 1; continue;
      }
      out += ch; i++;
    }
    return out;
  }

  /**
   * Names of the injection signals found in a text (a question, or content read from a
   * document, file, web page or tool). Empty when nothing matches.
   * @param {string} text
   * @returns {string[]}
   */
  detectInjection(text) {
    const normalized = String(text || '').normalize('NFKD')
      .replace(/[̀-ͯ]/g, '')
      .replace(/[­​-‏⁠﻿]/g, '')
      .replace(/đ/gi, 'd')
      .toLowerCase()
      .replace(/\s+/g, ' ')
      // "i g n o r e" written one letter at a time
      .replace(/\b(?:[a-z] ){3,}[a-z]\b/g, spaced => spaced.replace(/ /g, ''));
    return [...new Set(this.injectionSignals.filter(([, pattern]) => pattern.test(normalized)).map(([name]) => name))];
  }

  /**
   * Scan of text that will be served to a model later (library documents): which
   * passages read like instructions to an AI, and how many hidden characters there are.
   * Reported to the administrator; the passages are still served, wrapped as data.
   * @param {Array<{chunkIndex:number,text:string}>} chunks
   */
  scanContent(chunks = []) {
    const hidden = /[​-‏‪-‮⁠-⁩]/g;
    const flagged = [];
    let hiddenCharacters = 0;
    for (const chunk of chunks) {
      const text = String(chunk?.text || '');
      hiddenCharacters += (text.match(hidden) || []).length;
      const signals = this.detectInjection(text);
      if (signals.length) flagged.push({ chunkIndex: chunk.chunkIndex ?? null, signals });
    }
    return { version: 1, status: flagged.length ? 'flagged' : 'clean', scannedChunks: chunks.length, flaggedChunks: flagged.length,
      signals: [...new Set(flagged.flatMap(item => item.signals))], hiddenCharacters, samples: flagged.slice(0, 10) };
  }

  /**
   * Lớp 1: câu hỏi phải là văn bản. Dấu hiệu chèn lệnh được trả về trong `signals`
   * để ghi vết và siết công cụ; câu hỏi không bị từ chối vì chúng.
   * @param {string} userMessage
   * @returns {{ safe: boolean, reason?: string, signals?: string[] }}
   */
  validateInput(userMessage) {
    if (!userMessage || typeof userMessage !== 'string') {
      return { safe: false, reason: 'Câu hỏi không hợp lệ.' };
    }
    return { safe: true, signals: this.detectInjection(userMessage) };
  }

  /**
   * Giới hạn trợ lý trong phạm vi dữ liệu, SQL, báo cáo và tri thức doanh nghiệp.
   * @param {string} message
   * @returns {{ allowed: boolean, reply?: string }}
   */
  checkScope(message) {
    const text = String(message || '')
      .normalize('NFD')
      .replace(/[\u0300-\u036f]/g, '')
      .toLowerCase();
    const asksForImplementation = /\b(viet|code|lap trinh|tao|xay dung|implement|scaffold|sua code)\b/.test(text);
    const applicationTopic = /\b(login|dang nhap|dang ky|authentication|authorization|jwt|oauth|password|frontend|backend|api route|website|mobile app|react|vue|angular|nodejs|express)\b/.test(text);
    const dataScope = /\b(sql|database|db|du lieu|bang|cot|schema|truy van|bao cao|thong ke|bieu do|excel|csv|pdf|glossary)\b/.test(text);

    if (asksForImplementation && applicationTopic && !dataScope) {
      return {
        allowed: false,
        reply: 'Tôi chỉ hỗ trợ dữ liệu, SQL, báo cáo, biểu đồ, schema và tri thức doanh nghiệp; không hỗ trợ viết code chức năng đăng nhập hoặc ứng dụng.'
      };
    }

    return { allowed: true };
  }

  /**
   * Lớp 2: Kiểm tra nghiêm ngặt câu lệnh SQL trước khi thực thi
   * @param {string} sql 
   * @returns {{ safe: boolean, cleanedSql?: string, error?: string }}
   */
  validateSqlQuery(sql) {
    if (!sql || typeof sql !== 'string') {
      return { safe: false, error: 'Câu lệnh SQL rỗng.' };
    }

    let cleaned = sql.trim();
    const upper = cleaned.toUpperCase();

    // Chỉ cho phép SELECT hoặc WITH (CTE)
    if (!upper.startsWith('SELECT') && !upper.startsWith('WITH')) {
      return { safe: false, error: 'Bảo mật: Hệ thống chỉ cho phép thực thi câu lệnh truy vấn Read-Only (SELECT/WITH).' };
    }

    // Chặn dấu chấm phẩy nhiều câu lệnh (Multi-statement SQL Injection: SELECT...; DROP TABLE...)
    if (cleaned.includes(';') && cleaned.split(';').filter(s => s.trim().length > 0).length > 1) {
      return { safe: false, error: 'Bảo mật: Không cho phép thực thi nhiều câu lệnh SQL cùng lúc (Multi-statement Blocked).' };
    }

    // Kiểm tra danh sách đen từ khóa nguy hại
    for (const word of this.sqlBlacklist) {
      const regex = new RegExp(`\\b${word}\\b`, 'i');
      if (regex.test(cleaned)) {
        return { safe: false, error: `Cảnh báo An toàn: Câu lệnh chứa từ khóa/thủ tục bị cấm do nguy cơ bảo mật: "${word}".` };
      }
    }

    const structure = this.sqlStructure(cleaned);
    if (structure === null) {
      return { safe: false, error: 'Bảo mật: Câu lệnh SQL có chuỗi, tên trong ngoặc hoặc chú thích chưa đóng.' };
    }
    for (const [pattern, label] of this.sqlStructureRules) {
      if (pattern.test(structure)) {
        return { safe: false, error: `Cảnh báo An toàn: Câu lệnh dùng ${label}, không được phép trong truy vấn chỉ đọc.` };
      }
    }

    // Giới hạn tập kết quả ngoài cùng. Với CTE, chèn TOP vào SELECT sau CTE.
    // SQL Server wants DISTINCT/ALL before TOP. Only the outermost SELECT's own TOP is a limit:
    // a TOP inside a subquery or CTE leaves the final result unlimited.
    const limit = text => /^SELECT\s+(?:(?:DISTINCT|ALL)\s+)?TOP\b/i.test(text) ? text
      : text.replace(/^SELECT\s+(?:(?:DISTINCT|ALL)\s+)?/i, head => `${head}TOP 100 `);
    if (upper.startsWith('SELECT')) cleaned = limit(cleaned);
    else {
      const outerSelect = cleaned.match(/\)\s*SELECT\s+/ig);
      if (!outerSelect?.length) {
        return { safe: false, error: 'Bảo mật: Không xác định được truy vấn SELECT ngoài cùng của CTE.' };
      }
      const marker = outerSelect[outerSelect.length - 1];
      const start = cleaned.lastIndexOf(marker) + marker.search(/SELECT/i);
      cleaned = cleaned.slice(0, start) + limit(cleaned.slice(start));
    }

    // SQL Server interprets bare string literals through the database code page.
    // Preserve Vietnamese identifiers used as lookup values in WHERE predicates.
    cleaned = cleaned.replace(/\bWHERE\b[\s\S]*?(?=\bGROUP\s+BY\b|\bORDER\s+BY\b|$)/gi, clause =>
      clause.replace(/'(?:(?:'')|[^'])*'/g, (literal, offset) => {
        if (!/[^\x00-\x7F]/.test(literal) || /[Nn]/.test(clause[offset - 1] || '')) return literal;
        return `N${literal}`;
      }));
    return { safe: true, cleanedSql: cleaned };
  }

  /**
   * Lớp 3: Kiểm tra an toàn cho biểu thức toán học (Chống RCE / Code Injection)
   * @param {string} expression 
   * @returns {{ safe: boolean, error?: string }}
   */
  validateExpression(expression) {
    if (!expression || typeof expression !== 'string') {
      return { safe: false, error: 'Biểu thức rỗng.' };
    }

    // Chặn các từ khóa lập trình nguy hiểm
    const dangerousJs = ['process', 'global', 'require', 'import', 'window', 'document', 'fetch', 'eval', 'Function', 'constructor', '__proto__'];
    for (const kw of dangerousJs) {
      if (new RegExp(`\\b${kw}\\b`, 'i').test(expression)) {
        return { safe: false, error: `Bảo mật: Biểu thức chứa từ khóa bị cấm: "${kw}".` };
      }
    }

    // Chỉ cho phép chữ số, toán tử, khoảng trắng và hàm Math chuẩn
    const allowedPattern = /^[\d\s\+\-\*\/\%\(\)\.\,]|Math\.(sqrt|abs|round|floor|ceil|pow|min|max|PI|E)+$/;
    const cleanExpr = expression.replace(/Math\.(sqrt|abs|round|floor|ceil|pow|min|max|PI|E)/g, '');
    if (/[a-zA-Z_$]/.test(cleanExpr)) {
      return { safe: false, error: 'Biểu thức chứa ký tự/hàm không hợp lệ.' };
    }

    return { safe: true };
  }

  /**
   * Lớp 4: Che mờ (Masking) thông tin nhạy cảm trước khi trả kết quả về Client
   * @param {string} text 
   * @returns {string}
   */
  maskSensitiveData(text) {
    if (!text || typeof text !== 'string') return text;

    let masked = text;

    // Che bớt API Keys (sk-..., AQ....)
    masked = masked.replace(/(sk-[a-zA-Z0-9]{20,})/g, 'sk-••••••••••••••••');
    masked = masked.replace(/(AQ\.[a-zA-Z0-9_-]{20,})/g, 'AQ.••••••••••••••••');

    // Long hexadecimal values commonly contain password/token hashes. Do not
    // let a value already copied into prose bypass field-name filtering.
    masked = masked.replace(/\b[a-f0-9]{40,128}\b/gi, '[REDACTED_SECRET]');

    // Che bớt mật khẩu trong chuỗi Connection String nếu có
    masked = masked.replace(/(Password|Pwd|secret)=([^;]+)/gi, '$1=******');

    masked = masked.replace(/file:\/{2,3}[^\s<>"'`)]+/gi, '[SYSTEM_PATH_HIDDEN]');
    masked = masked.replace(/(^|[\s(`"'=])(?:[a-z]:[\\/]|\\\\[^\s\\/]+[\\/])[^\s<>"'`)]+/gim, '$1[SYSTEM_PATH_HIDDEN]');
    masked = masked.replace(/(^|[\s(`"'=])\/(?:home|root|etc|var|tmp|srv|opt|Users)\/[^\s<>"'`)]+/g, '$1[SYSTEM_PATH_HIDDEN]');
    return masked;
  }

  isSensitiveFieldName(name) {
    const normalized = String(name || '').replace(/[^a-z0-9]/gi, '').toLowerCase();
    return /^(?:password|passwd|pwd|passwordhash|passwordsalt|secret|clientsecret|apikey|accesstoken|refreshtoken|privatekey|connectionstring|credential|createuser|createdate|updateuser|updatedate)$/.test(normalized)
      || /(?:password|passwd|clientsecret|privatekey)$/.test(normalized);
  }

  sanitizeTabularRows(rows) {
    if (!Array.isArray(rows)) return [];
    return rows.map(row => {
      if (!row || typeof row !== 'object' || Array.isArray(row)) return row;
      return Object.fromEntries(Object.entries(row)
        .filter(([key]) => !this.isSensitiveFieldName(key))
        .map(([key, value]) => [key, typeof value === 'string' ? this.maskSensitiveData(value) : value]));
    });
  }

  sanitizeStructuredData(value) {
    if (typeof value === 'string') return this.maskSensitiveData(value);
    if (Array.isArray(value)) return value.map(item => this.sanitizeStructuredData(item));
    if (!value || typeof value !== 'object') return value;

    if (Array.isArray(value.columns) && Array.isArray(value.rows) && value.rows.every(row => Array.isArray(row))) {
      const safeIndexes = value.columns.map((column, index) => ({ column, index }))
        .filter(item => !this.isSensitiveFieldName(item.column));
      return {
        ...Object.fromEntries(Object.entries(value)
          .filter(([key]) => !['columns', 'rows'].includes(key) && !this.isSensitiveFieldName(key))
          .map(([key, item]) => [key, this.sanitizeStructuredData(item)])),
        columns: safeIndexes.map(item => item.column),
        rows: value.rows.map(row => safeIndexes.map(item => this.sanitizeStructuredData(row[item.index])))
      };
    }

    return Object.fromEntries(Object.entries(value)
      .filter(([key]) => !this.isSensitiveFieldName(key))
      .map(([key, item]) => [key, this.sanitizeStructuredData(item)]));
  }
}

module.exports = new SecurityGuard();
