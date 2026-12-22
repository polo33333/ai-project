// Test page: the chat on the right; on the left a 3D scene where an agent travels the server steps of the selected turn.
// The flow is computed from the turn's recorded events only, so a live turn, the demo and a saved
// log all render the same way. Events come from /api/intelligent-core/chat/stream (SSE).
(function () {
  'use strict';

  const NODES = [
    { id: 'send', title: 'Gửi câu hỏi', desc: 'Trình duyệt gửi câu hỏi kèm lịch sử hội thoại', icon: 'fa-paper-plane', zone: 'Trình duyệt' },
    { id: 'gate', title: 'Cổng vào', desc: 'Kiểm tra đăng nhập, quyền chat, giới hạn tần suất; mở luồng trả kết quả', icon: 'fa-shield-halved', zone: 'Máy chủ' },
    { id: 'analyze', title: 'Phân tích yêu cầu', desc: 'Quét chèn lệnh, hạn mức AI, ngân sách token, chọn mô hình', icon: 'fa-magnifying-glass-chart' },
    { id: 'context', title: 'Chọn ngữ cảnh và lược đồ', desc: 'Chọn nguồn dữ liệu, tìm bảng và cột liên quan bằng mã (không gọi mô hình)', icon: 'fa-sitemap' },
    { id: 'skills', title: 'Kỹ năng', desc: 'Chọn kỹ năng trả lời do quản trị viên viết, hợp với câu hỏi', icon: 'fa-wand-magic-sparkles' },
    { branch: true, label: 'Nhánh theo loại câu hỏi (chỉ chạy nhánh cần thiết)', items: [
      { id: 'knowledge', title: 'Kho tri thức', desc: 'Tìm đoạn tài liệu liên quan', icon: 'fa-book-open' },
      { id: 'web', title: 'Tìm web', desc: 'Tìm và đọc trang web', icon: 'fa-globe' },
      { id: 'workflow', title: 'Quy trình', desc: 'Khớp và chạy quy trình nghiệp vụ', icon: 'fa-diagram-project' }
    ] },
    { id: 'memory', title: 'Trí nhớ', desc: 'Lượt hỏi trước, kết quả cũ có thể tham chiếu, ghi nhớ lâu dài đã duyệt', icon: 'fa-clock-rotate-left' },
    { id: 'filter', title: 'Bộ lọc', desc: 'Bộ lọc dữ liệu nhạy cảm: che số điện thoại, CCCD/CMND, mã số thuế, mã định danh, toạ độ trước khi gửi mô hình bên ngoài, trả lại giá trị thật trong câu trả lời', icon: 'fa-eye-slash' },
    // Contract path (HARNESS_PIPELINE=v2): one model call plans, code compiles and runs the SQL.
    { id: 'plan', title: 'Lập kế hoạch truy vấn', desc: 'Một lần gọi mô hình trả về hợp đồng truy vấn (bảng, cột, bộ lọc, phép gộp). Mô hình không viết SQL', icon: 'fa-list-check', lane: 'contract' },
    { id: 'compile', title: 'Biên dịch và kiểm tra', desc: 'Mã kiểm tra hợp đồng theo danh mục đã duyệt rồi biên dịch ra SQL; sai thì trả lỗi cho mô hình sửa', icon: 'fa-code', lane: 'contract' },
    { id: 'query', title: 'Chạy truy vấn', desc: 'Mã (không phải mô hình) chạy SQL đã biên dịch qua cổng quyền dữ liệu, song song khi độc lập; biểu đồ, xuất file dựng từ cùng số liệu', icon: 'fa-database', lane: 'contract' },
    // Fallback: a stronger model, a question back, or the agent loop.
    { id: 'fallback', title: 'Chọn cách dự phòng', desc: 'Kế hoạch không dùng được: lập lại bằng mô hình mạnh hơn, hỏi lại người dùng, hoặc chuyển sang vòng tác tử', icon: 'fa-code-branch', lane: 'agent' },
    { loop: true, items: [
      { id: 'model', title: 'Vòng tác tử', desc: 'Mô hình tự suy luận và quyết định gọi công cụ, từng vòng một. Chỉ chạy khi đường hợp đồng không dùng được', icon: 'fa-robot', lane: 'agent' },
      { id: 'tools', title: 'Công cụ mô hình gọi', desc: 'Trong vòng tác tử, chính mô hình chọn và gọi công cụ (SQL chỉ đọc, biểu đồ, xuất file, tính toán)', icon: 'fa-screwdriver-wrench', lane: 'agent' }
    ] },
    { id: 'answer', title: 'Soạn câu trả lời', desc: 'Mô hình diễn giải kết quả đã kiểm tra (hoặc trả lời trò chuyện, tài liệu); chữ được gửi dần về trình duyệt', icon: 'fa-pen-nib' },
    { id: 'complete', title: 'Kiểm tra và hoàn tất', desc: 'Đánh giá câu trả lời có đủ và đúng dữ liệu', icon: 'fa-circle-check' },
    { id: 'final', title: 'Lưu và trả kết quả', desc: 'Lưu trí nhớ, ghi nhật ký, gửi gói kết quả cuối', icon: 'fa-flag-checkered', zone: 'Trình duyệt' }
  ];
  const FLAT = [];
  NODES.forEach((group, order) => (group.items || [group]).forEach(node => FLAT.push({ ...node, order })));
  const ORDER = Object.fromEntries(FLAT.map(node => [node.id, node.order]));
  const STATUS_TEXT = { idle: 'chờ', running: 'đang chạy', done: 'xong', warning: 'cảnh báo', error: 'lỗi', skipped: 'bỏ qua' };

  const $ = id => document.getElementById(id);
  const esc = value => String(value ?? '').replace(/[&<>"']/g, c => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c]));
  const ms = value => value == null ? '' : value < 1000 ? `${Math.round(value)} ms` : `${(value / 1000).toFixed(value < 10000 ? 2 : 1)} s`;

  const state = { turns: [], selected: null, history: [], sessionId: newSessionId(), running: null, open: new Set(), frame: null };

  function newSessionId() {
    return 'flowtest-' + (crypto.randomUUID ? crypto.randomUUID() : Date.now().toString(36) + Math.random().toString(36).slice(2));
  }

  // ── Which node each event belongs to ────────────────────────
  // Model calls carry their harness stage. Tools depend on where the turn is: before the agent loop a
  // schema search belongs to "context" and SQL to the contract path; inside the loop to "tools".
  const PLAN_STAGES = new Set(['v2_contract', 'v2_contract_repair']);
  const ANSWER_STAGES = new Set(['v2_narration', 'v2_chat', 'v2_chat_retry', 'v2_document', 'v2_document_repair', 'v2_document_claim_repair', 'final_synthesis']);
  const EARLY_TOOLS = { search_schema: 'context', search_knowledge_base: 'knowledge', list_workflows: 'workflow', run_workflow: 'workflow', resume_workflow: 'workflow' };
  const MODEL_NODES = new Set(['plan', 'model', 'answer']);
  // Tools are called two ways: by the harness's own code (contract path, preparation steps) or by
  // the model itself (tool calling, only in the agent loop on the "tools" platform).
  const TOOL_NAMES = { execute_sql_query: 'chạy SQL', render_chart: 'vẽ biểu đồ', export_data: 'xuất file', search_schema: 'tìm bảng, cột',
    search_knowledge_base: 'tìm tài liệu', list_workflows: 'liệt kê quy trình', run_workflow: 'chạy quy trình', resume_workflow: 'tiếp tục quy trình',
    calculate_expression: 'tính toán', calculate_stats: 'thống kê', get_current_datetime: 'lấy giờ hệ thống' };
  const toolName = name => TOOL_NAMES[name] || name;
  const byModel = id => id === 'tools';
  function assign(events) {
    const phase = { loop: false, planned: false, compiled: false, lastModel: 'model' };
    return events.map(event => {
      const type = event.type || '', data = event.data || {};
      if (event.kind === 'client') return type === 'sent' ? 'send' : 'gate';
      if (event.kind === 'answer') return 'answer';
      if (event.kind === 'final') return 'final';
      if (event.kind !== 'progress') return null;
      if (type === 'request_started') return 'analyze';
      if (type.startsWith('context_')) return 'context';
      if (type.startsWith('knowledge_')) return 'knowledge';
      if (type.startsWith('skills_')) return 'skills';
      if (type.startsWith('memory_')) return 'memory';
      if (type.startsWith('filter_')) return 'filter';
      if (type.startsWith('web_search_')) return 'web';
      if (type.startsWith('workflow_')) return 'workflow';
      if (type === 'plan_cached') { phase.planned = true; return 'plan'; }
      if (type === 'compile_failed') return 'compile';
      if (type === 'compile_completed') { phase.compiled = true; return 'compile'; }
      if (type === 'fallback_started') {
        if (data.stage === 'stronger_model') phase.compiled = false;
        else if (data.stage !== 'clarify') phase.loop = true;
        return 'fallback';
      }
      if (type === 'model_started' || type === 'model_completed') {
        const id = PLAN_STAGES.has(data.stage) ? 'plan' : ANSWER_STAGES.has(data.stage) ? 'answer' : 'model';
        if (id === 'plan') phase.planned = true;
        // The agent loop's own calls carry no stage.
        if (id === 'model' && !data.stage) phase.loop = true;
        phase.lastModel = id;
        return id;
      }
      if (type === 'reasoning_delta') return phase.lastModel;
      if (type === 'policy_repair') return 'model';
      if (type.startsWith('tool_')) {
        if (phase.loop) return 'tools';
        if (EARLY_TOOLS[data.toolName]) return EARLY_TOOLS[data.toolName];
        // Value lookups between the plan and the compiled SQL are part of checking the plan.
        return data.toolName === 'execute_sql_query' && phase.planned && !phase.compiled ? 'compile' : 'query';
      }
      if (type === 'request_completed') return 'complete';
      return null;
    });
  }

  // ── Node states from a turn's events ────────────────────────
  // A step that sends no "done" event ends when a later step starts; its "Đang …" label becomes "Đã …".
  function closeRunning(node, t) {
    node.status = node.warn ? 'warning' : 'done';
    node.end = t;
    node.label = node.label.replace(/^Đang /, 'Đã ');
  }

  function trackCall(node, event, data) {
    if (event.type === 'tool_started') { node.calls.push({ name: data.toolName || '?', status: 'running', t0: event.t, label: data.label }); return; }
    const call = [...node.calls].reverse().find(item => item.name === data.toolName && item.status === 'running');
    if (call) Object.assign(call, { status: data.status === 'error' ? 'error' : 'done', t1: event.t, label: data.label });
    else node.calls.push({ name: data.toolName || '?', status: data.status === 'error' ? 'error' : 'done', t0: event.t, t1: event.t, label: data.label });
  }

  function modelEvent(id, node, event, data) {
    if (event.type === 'model_started') {
      node.openModel++; node.modelCalls++;
      if (id === 'model') node.iterations = Math.max(node.iterations + (data.iteration ? 0 : 1), data.iteration || 0);
      node.label = data.label || node.label;
    }
    if (event.type === 'model_completed') {
      node.openModel = Math.max(0, node.openModel - 1);
      node.label = id === 'plan' ? `Đã có kế hoạch truy vấn${node.modelCalls > 1 ? ` · lần ${node.modelCalls}` : ''}`
        : id === 'answer' ? 'Mô hình đã viết xong phần diễn giải' : data.label || node.label;
    }
    if (event.type === 'policy_repair') { node.warn = true; node.label = data.label || node.label; }
    node.status = node.openModel ? 'running' : node.warn ? 'warning' : 'done';
  }

  function compute(turn) {
    const nodes = Object.fromEntries(FLAT.map(node => [node.id, {
      status: 'idle', events: [], start: null, end: null, label: '', calls: [], openModel: 0, modelCalls: 0,
      iterations: 0, reasoning: '', reasoningDeltas: 0, chars: 0, resets: 0, verified: null, warn: false
    }]));
    const ids = assign(turn.events);
    let final = null, error = null, firstAnswer = null, modelCalls = 0, toolCalls = 0, modelToolCalls = 0;
    turn.events.forEach((event, index) => {
      if (event.kind === 'error') {
        error = event;
        for (const node of Object.values(nodes)) if (node.status === 'running') { node.status = 'error'; node.end = event.t; }
        return;
      }
      const id = ids[index];
      if (!id) return;
      const node = nodes[id], data = event.data || {};
      // Steps that send no "done" event end when a later step starts.
      for (const other of FLAT) if (other.order < ORDER[id] && nodes[other.id].status === 'running') closeRunning(nodes[other.id], event.t);
      node.start ??= event.t;
      // The filter reports again when a later model call masks more: the count changes, not the step's time.
      if (!(id === 'filter' && node.end != null)) node.end = event.t;
      if (event.type === 'reasoning_delta') {
        node.reasoningDeltas++; node.reasoning = (node.reasoning + (data.delta || '')).slice(-4000);
        if (node.status === 'idle') node.status = 'running';
        return;
      }
      if (event.type === 'answer_delta') {
        node.chars += (data.delta || '').length; firstAnswer ??= event.t;
        node.label = `Đã nhận ${node.chars.toLocaleString('vi-VN')} ký tự${node.verified === false ? ' (bản xem trước)' : ''}`;
        return;
      }
      node.events.push(event);
      if (Array.isArray(data.items)) node.items = data.items;
      if (event.type === 'model_started') modelCalls++;
      const isTool = event.kind === 'progress' && (event.type === 'tool_started' || event.type === 'tool_completed');
      if (isTool) { trackCall(node, event, data); if (event.type === 'tool_started') { toolCalls++; if (byModel(id)) modelToolCalls++; } }
      if (MODEL_NODES.has(id) && ['model_started', 'model_completed', 'policy_repair'].includes(event.type)) { modelEvent(id, node, event, data); return; }
      switch (id) {
        case 'send': node.status = 'done'; node.label = 'Đã gửi yêu cầu tới máy chủ'; break;
        case 'gate':
          node.status = data.ok ? 'done' : 'error';
          node.label = data.ok ? `Đã mở luồng trả kết quả (HTTP ${data.status})` : `Máy chủ từ chối (HTTP ${data.status})`;
          break;
        case 'tools': case 'query': {
          const running = node.calls.some(call => call.status === 'running');
          node.status = running ? 'running' : node.calls.some(call => call.status === 'error') ? 'warning' : 'done';
          node.label = data.label || node.label;
          break;
        }
        case 'answer':
          if (event.type === 'answer_start') { node.status = 'running'; node.verified = data.verified !== false; node.chars = 0; node.label = 'Bắt đầu gửi chữ trả lời'; }
          if (event.type === 'answer_reset') { node.resets++; node.chars = 0; node.label = 'Bản xem trước bị huỷ, chờ bản đã kiểm tra'; }
          if (event.type === 'answer_complete') node.status = node.status === 'idle' ? 'skipped' : 'done';
          break;
        case 'final':
          final = data;
          node.status = data.completionStatus && data.completionStatus !== 'SUCCESS' ? 'warning' : 'done';
          node.label = `Hoàn tất · ${data.completionStatus || data.status || ''} · ${data.executionTime || ''}`;
          break;
        default:
          // A tool that failed inside a preparation step warns there; the step itself goes on.
          if (isTool) {
            node.status = node.calls.some(call => call.status === 'running') ? 'running' : data.status === 'error' ? 'warning' : 'done';
            node.label = id === 'compile' ? (event.type === 'tool_started' ? 'Đang đối chiếu giá trị trong dữ liệu' : 'Đã đối chiếu giá trị trong dữ liệu') : data.label || node.label;
          } else {
            node.status = data.status || 'running';
            // A failed step may say why (the web search: the search service refused the query).
            node.label = data.reason ? `${data.label || node.label}: ${data.reason}` : data.label || node.label;
          }
      }
    });
    const isLitNode = node => !['idle', 'skipped'].includes(node.status);
    // The agent loop without a contract attempt (web search, workflow follow-up, HARNESS_PIPELINE=v1).
    if (nodes.model.iterations && !isLitNode(nodes.plan) && nodes.fallback.status === 'idle')
      Object.assign(nodes.fallback, { status: 'done', label: 'Vào thẳng vòng tác tử, không qua đường hợp đồng', start: nodes.model.start, end: nodes.model.start });
    const ended = final || error || turn.aborted;
    if (ended) for (const node of Object.values(nodes)) {
      if (node.status === 'running') { if (turn.aborted) node.status = 'warning'; else if (error) node.status = 'error'; else closeRunning(node, node.end); }
      if (node.status === 'idle' && !error && !turn.aborted) node.status = 'skipped';
    }
    if (turn.aborted) nodes.final.label = 'Người dùng đã dừng';
    if (error) { nodes.final.status = 'error'; nodes.final.label = error.data?.message || 'Lỗi'; }
    // Details only the final payload carries.
    if (final) {
      const sqlNode = isLitNode(nodes.query) ? nodes.query : nodes.tools;
      nodes.context.extra = final.contextSelection && { 'Ngữ cảnh đã chọn': final.contextSelection };
      nodes.plan.extra = isLitNode(nodes.plan) ? { 'Chế độ xử lý': final.executionMode } : null;
      nodes.fallback.extra = { 'Chuyển mô hình dự phòng': final.providerFallbacks?.length ? final.providerFallbacks : null };
      nodes.model.extra = { 'Mô hình': final.provider ? `${final.provider.name || ''} ${final.provider.model ? '· ' + final.provider.model : ''}` : null,
        'Chế độ xử lý': final.executionMode, 'Token': final.tokenUsage };
      sqlNode.extra = { 'SQL đã chạy': final.generatedSql, 'Lượt gọi công cụ': final.toolCalls?.length ? final.toolCalls : null };
      nodes.complete.extra = { 'Trạng thái hoàn tất': final.completionStatus, 'Kiểm tra trích dẫn': final.citationValidation, 'Cho phép hỏi lại': final.retryDisposition };
      nodes.final.extra = { 'Tổng thời gian máy chủ': final.executionTime, 'Mã nhật ký': final.auditId, 'Điều hướng quy trình': final.routing };
    }
    return { nodes, final, error, firstAnswer, ids, modelCalls, toolCalls, modelToolCalls };
  }

  // ── 3D scene: isometric platforms, pipes, and an agent that travels them ──
  // The layout is in viewBox units; labels and the agent's speech bubble are HTML placed by percentage.
  // Two layouts of the same steps: "tall" (top to bottom, scrolled with the agent) for a narrow pane and
  // "wide" (left to right, the whole flow fitted in the pane) when the pane is wider than high.
  // Labels: r / l beside the platform, b below it, t above the agent and its speech bubble.
  // After the filter the flow splits: the contract path (plan → compile → query), the way a turn usually
  // goes, and the fallback branch with the agent loop (model ⇄ tools), taken only when the contract path
  // fails. The branch leaves the contract path and joins it again at the answer.
  // Edge kinds: main (the contract path), alt (the fallback branch), opt (the optional knowledge / web /
  // workflow steps), bypass (straight on when no optional step runs), direct (a web search's own way to the
  // answer, past the contract path; drawn only when taken). An unlit alt, opt or bypass pipe fades.
  // A route is either one curve control point [x, y] or a list of corners [[x, y], …], drawn with
  // rounded bends; labels sit beside the pipes, never on them.
  const LAYOUTS = {
    // Top to bottom: one straight spine with every label on its right. The optional steps are short spurs
    // off the spine, the fallback lane runs beside the contract path: it leaves between plan and compile and
    // comes back to the spine just before the answer.
    tall: { W: 700, H: 1920, loop: [500, 1420], side: 210,
      nodes: {
        // The first step sits low enough for the agent and its speech bubble to fit under the area's title.
        send: { x: 150, y: 185, l: 'r' }, gate: { x: 150, y: 275, l: 'r' }, analyze: { x: 150, y: 365, l: 'r' }, context: { x: 150, y: 470, l: 'r' },
        skills: { x: 150, y: 565, l: 'r' },
        knowledge: { x: 430, y: 645, l: 'r', sm: true }, web: { x: 430, y: 740, l: 'r', sm: true }, workflow: { x: 430, y: 835, l: 'r', sm: true },
        memory: { x: 150, y: 920, l: 'r' }, filter: { x: 150, y: 1030, l: 'r', sm: true },
        plan: { x: 150, y: 1160, l: 'r' }, compile: { x: 150, y: 1310, l: 'r' }, query: { x: 150, y: 1460, l: 'r' },
        fallback: { x: 500, y: 1235, l: 'r', sm: true }, model: { x: 500, y: 1350, l: 'r' }, tools: { x: 500, y: 1490, l: 'r' },
        answer: { x: 150, y: 1620, l: 'r' }, complete: { x: 150, y: 1730, l: 'r' }, final: { x: 150, y: 1840, l: 'r' } },
      // Named areas drawn under the platforms: [zone, x, y, width, height, corner of the title: t/b + l/r].
      font: 15, zones: [['intake', 8, 10, 684, 405, 'tl'], ['prep', 8, 425, 684, 635, 'tr'], ['contract', 8, 1080, 420, 420, 'tr'],
        ['agent', 440, 1160, 252, 385, 'tl'], ['result', 8, 1555, 684, 355, 'tr']],
      // [from, to, route, kind, steps that switch the pipe off when lit].
      edges: [['send', 'gate'], ['gate', 'analyze'], ['analyze', 'context'], ['context', 'skills'],
        ['skills', 'knowledge', [[150, 645]], 'opt'], ['skills', 'web', [[150, 740]], 'opt'], ['skills', 'workflow', [[150, 835]], 'opt'],
        ['knowledge', 'memory', [[150, 645]], 'opt'], ['web', 'memory', [[150, 740]], 'opt'], ['workflow', 'memory', [[150, 835]], 'opt'],
        ['skills', 'memory', null, 'bypass', ['knowledge', 'web', 'workflow']],
        ['memory', 'filter'], ['filter', 'plan', null, 'main'], ['plan', 'compile', null, 'main'], ['compile', 'query', null, 'main'], ['query', 'answer', null, 'main'],
        ['plan', 'fallback', [[150, 1235]], 'alt', ['compile']], ['compile', 'fallback', [[150, 1235]], 'alt'],
        ['filter', 'fallback', [[150, 1235]], 'alt', ['plan']], ['fallback', 'model', null, 'alt'],
        ['model', 'tools', [550, 1420], 'alt'], ['tools', 'model', [450, 1420], 'alt'],
        ['model', 'answer', [[435, 1350], [435, 1540], [150, 1540]], 'alt'],
        ['web', 'answer', [[40, 740], [40, 1580], [150, 1580]], 'direct'], ['answer', 'complete'], ['complete', 'final']] },
    // Left to right: intake (a column), then one straight spine: preparation (the optional steps a ladder
    // above it), the contract path, the result. Spine labels take turns above and below, each clear of the
    // pipes that leave its platform. The fallback lane hangs under the contract path: it drops from the plan
    // and rises again just before the answer.
    wide: { W: 2440, H: 1060, loop: [1705, 760], span: 240,
      nodes: {
        // The first step sits low enough for the agent and its speech bubble to fit under the area's title.
        send: { x: 100, y: 200, l: 'r', mw: 200 }, gate: { x: 100, y: 310, l: 'r', mw: 200 }, analyze: { x: 100, y: 420, l: 'b', mw: 170 },
        context: { x: 490, y: 420, l: 't', mw: 220 }, skills: { x: 640, y: 420, l: 'b' },
        knowledge: { x: 820, y: 70, l: 'b', sm: true, mw: 230, minPx: 150 }, web: { x: 820, y: 190, l: 'b', sm: true, mw: 230, minPx: 150 }, workflow: { x: 820, y: 310, l: 'b', sm: true, mw: 230, minPx: 150 },
        memory: { x: 1000, y: 420, l: 'b' }, filter: { x: 1170, y: 420, l: 't', sm: true },
        plan: { x: 1430, y: 420, l: 't' }, compile: { x: 1600, y: 420, l: 'b', mw: 300 }, query: { x: 1770, y: 420, l: 't', mw: 196 },
        fallback: { x: 1430, y: 760, l: 'l', sm: true, mw: 200 }, model: { x: 1600, y: 760, l: 'b', mw: 180 }, tools: { x: 1810, y: 760, l: 'b', mw: 230 },
        answer: { x: 1980, y: 420, l: 't', mw: 172 }, complete: { x: 2150, y: 420, l: 'b', mw: 200 }, final: { x: 2340, y: 420, l: 'b', mw: 160 } },
      font: 24, zones: [['intake', 16, 10, 370, 555, 'tl'], ['prep', 396, 10, 904, 555, 'tl'], ['contract', 1310, 50, 580, 560, 'tl'],
        ['agent', 1160, 640, 730, 406, 'bl'], ['result', 1898, 50, 532, 560, 'tl']],
      edges: [['send', 'gate'], ['gate', 'analyze'], ['analyze', 'context'], ['context', 'skills'],
        ['skills', 'knowledge', [[640, 70]], 'opt'], ['skills', 'web', [[640, 190]], 'opt'], ['skills', 'workflow', [[640, 310]], 'opt'],
        ['knowledge', 'memory', [[1000, 70]], 'opt'], ['web', 'memory', [[1000, 190]], 'opt'], ['workflow', 'memory', [[1000, 310]], 'opt'],
        ['skills', 'memory', null, 'bypass', ['knowledge', 'web', 'workflow']],
        ['memory', 'filter'], ['filter', 'plan', null, 'main'], ['plan', 'compile', null, 'main'], ['compile', 'query', null, 'main'], ['query', 'answer', null, 'main'],
        // One drop under the plan: from the plan, back from compile, or straight from the filter when no
        // contract was tried. Then the loop, and up again into the answer.
        ['plan', 'fallback', null, 'alt', ['compile']], ['compile', 'fallback', [[1430, 420]], 'alt'],
        ['filter', 'fallback', [[1430, 420]], 'alt', ['plan']], ['fallback', 'model', null, 'alt'],
        ['model', 'tools', [1705, 680], 'alt'], ['tools', 'model', [1705, 840], 'alt'],
        ['model', 'answer', [[1600, 665], [1880, 665], [1880, 420]], 'alt'],
        ['web', 'answer', [[1882, 190], [1882, 420]], 'direct'], ['answer', 'complete'], ['complete', 'final']] }
  };
  // The areas group the steps by what they are for; an area none of whose steps ran this turn stays faint.
  const ZONES = {
    intake: { title: 'Tiếp nhận', hue: 220, nodes: ['send', 'gate', 'analyze'] },
    prep: { title: 'Chuẩn bị ngữ cảnh', hue: 170, nodes: ['context', 'skills', 'knowledge', 'web', 'workflow', 'memory', 'filter'] },
    contract: { title: 'Đường chính · hợp đồng truy vấn', hue: 250, nodes: ['plan', 'compile', 'query'] },
    agent: { title: 'Dự phòng · vòng tác tử', hue: 30, nodes: ['fallback', 'model', 'tools'] },
    result: { title: 'Trả kết quả', hue: 150, nodes: ['answer', 'complete', 'final'] }
  };
  let ORIENT = 'tall', W, H, LAYOUT, EDGES, LOOP, ZONE_BOXES, ZONE_FONT, SPAN, SIDE;
  function useLayout(name) { ORIENT = name; ({ W, H, nodes: LAYOUT, edges: EDGES, loop: LOOP, zones: ZONE_BOXES, font: ZONE_FONT, span: SPAN, side: SIDE } = LAYOUTS[name]); }
  // A pipe's path: straight, one curve, or through corners with rounded bends.
  function pipePath(A, B, route) {
    if (!route) return `M${A.x} ${A.y} L${B.x} ${B.y}`;
    if (!Array.isArray(route[0])) return `M${A.x} ${A.y} Q${route[0]} ${route[1]} ${B.x} ${B.y}`;
    const points = [[A.x, A.y], ...route, [B.x, B.y]];
    let d = `M${A.x} ${A.y}`;
    for (let i = 1; i < points.length - 1; i++) {
      const [px, py] = points[i - 1], [cx, cy] = points[i], [nx, ny] = points[i + 1];
      const inLen = Math.hypot(cx - px, cy - py), outLen = Math.hypot(nx - cx, ny - cy);
      const r = Math.min(18, inLen / 2, outLen / 2);
      if (!r) { d += ` L${cx} ${cy}`; continue; }
      d += ` L${cx - (cx - px) / inLen * r} ${cy - (cy - py) / inLen * r} Q${cx} ${cy} ${cx + (nx - cx) / outLen * r} ${cy + (ny - cy) / outLen * r}`;
    }
    return `${d} L${B.x} ${B.y}`;
  }
  useLayout('tall');
  const GLYPH = { 'fa-paper-plane': '', 'fa-shield-halved': '', 'fa-magnifying-glass-chart': '', 'fa-sitemap': '',
    'fa-book-open': '', 'fa-globe': '', 'fa-diagram-project': '', 'fa-brain': '', 'fa-screwdriver-wrench': '',
    'fa-pen-nib': '', 'fa-circle-check': '', 'fa-flag-checkered': '',
    'fa-wand-magic-sparkles': '', 'fa-memory': '', 'fa-filter': '',
    'fa-list-check': '\uf0ae', 'fa-code': '\uf121', 'fa-database': '\uf1c0', 'fa-code-branch': '\uf126',
    'fa-clock-rotate-left': '\uf1da', 'fa-eye-slash': '\uf070', 'fa-robot': '\uf544' };
  // Each step's own hue: an idle platform and its label are tinted with it, so the scene reads at a glance.
  const HUE = { send: 250, gate: 200, analyze: 285, context: 170, knowledge: 28, web: 210, workflow: 320,
    model: 262, tools: 42, answer: 150, complete: 190, final: 345, skills: 300, memory: 230, filter: 12,
    plan: 245, compile: 165, query: 55, fallback: 95 };
  const REDUCED = window.matchMedia?.('(prefers-reduced-motion: reduce)').matches;
  const pct = (value, total) => `${(value / total * 100).toFixed(3)}%`;
  const sizeOf = id => LAYOUT[id].sm ? { w: 40, h: 20, d: 10 } : { w: 52, h: 26, d: 14 };
  const isLit = node => !['idle', 'skipped'].includes(node.status);
  Object.assign(state, { focus: null, tab: 'detail', follow: true });
  const scene = { nodes: {}, labels: {}, edges: [], adj: {}, comp: null };
  const agent = { node: 'send', tail: 'send', x: 0, y: 0, queue: [], seg: null, raf: null, last: 0, turnId: undefined, moving: false, speed: 340 };

  function buildScene() {
    const nodeSvg = FLAT.slice().sort((p, q) => LAYOUT[p.id].y - LAYOUT[q.id].y).map(def => {
      const { x, y } = LAYOUT[def.id], { w, h, d } = sizeOf(def.id);
      return `<g class="pn${LAYOUT[def.id].sm ? ' sm' : ''}" data-node="${def.id}" style="--h:${HUE[def.id] ?? 220}">
        <ellipse class="ring" cx="${x}" cy="${y + d}" rx="${w}" ry="${h}"/>
        <polygon class="lf" points="${x - w},${y} ${x},${y + h} ${x},${y + h + d} ${x - w},${y + d}"/>
        <polygon class="rt" points="${x},${y + h} ${x + w},${y} ${x + w},${y + d} ${x},${y + h + d}"/>
        <polygon class="top" points="${x},${y - h} ${x + w},${y} ${x},${y + h} ${x - w},${y}"/>
        <polyline class="rim" points="${x - w},${y} ${x},${y + h} ${x + w},${y}"/>
        <polygon class="beam" points="${x - w * 0.55},${y} ${x + w * 0.55},${y} ${x + w * 0.22},${y - 95} ${x - w * 0.22},${y - 95}"/>
        <text class="glyph" x="${x}" y="${y - 1}">${GLYPH[def.icon] || ''}</text></g>`;
    }).join('');
    // A title sits in the corner its area's labels leave free.
    const zoneSvg = ZONE_BOXES.map(([id, x, y, w, h, corner]) => `<g class="zone" data-zone="${id}" style="--h:${ZONES[id].hue}">
        <rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${ZONE_FONT}"/>
        <text x="${corner[1] === 'r' ? x + w - ZONE_FONT * 0.8 : x + ZONE_FONT * 0.8}" y="${corner[0] === 'b' ? y + h - ZONE_FONT * 0.7 : y + ZONE_FONT * 1.5}"
          text-anchor="${corner[1] === 'r' ? 'end' : 'start'}" font-size="${ZONE_FONT}">${esc(ZONES[id].title)}</text></g>`).join('');
    const edgeSvg = EDGES.map(([a, b, ctrl, kind]) => {
      const id = `e-${a}-${b}`, d = pipePath(LAYOUT[a], LAYOUT[b], ctrl);
      const particles = [0, 1].map(k => `<circle class="particle" r="1.7"><animateMotion dur="1.3s" begin="${k * 0.65}s" repeatCount="indefinite"><mpath href="#${id}"/></animateMotion></circle>`).join('');
      return `<g class="edge ${kind || ''}" data-edge="${a}>${b}"><path class="pipe-base" d="${d}"/><path class="pipe" id="${id}" d="${d}"/><path class="pipe-hi" d="${d}"/><path class="flow" d="${d}"/>${particles}</g>`;
    }).join('');
    const defs = `<defs>
      <pattern id="pIso" width="40" height="20" patternUnits="userSpaceOnUse"><path class="floor-line" d="M0 10 L20 0 L40 10 L20 20 Z"/></pattern>
      <radialGradient id="gFade"><stop offset="0" stop-color="#fff"/><stop offset="1" stop-color="#000"/></radialGradient>
      <mask id="mFade"><rect width="${W}" height="${H}" fill="url(#gFade)"/></mask>
      <radialGradient id="gSpot"><stop class="st-spot" offset="0" stop-opacity=".18"/><stop class="st-spot" offset="1" stop-opacity="0"/></radialGradient>
      <linearGradient id="gBeam" x1="0" y1="1" x2="0" y2="0"><stop class="st-beam" offset="0" stop-opacity=".5"/><stop class="st-beam" offset="1" stop-opacity="0"/></linearGradient>
      <linearGradient id="gScan" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#9ff3ff" stop-opacity=".05"/><stop offset="1" stop-color="#4fd1e8" stop-opacity=".55"/></linearGradient>
      <linearGradient id="gFlame" x1="0" y1="0" x2="0" y2="1"><stop offset="0" stop-color="#ffffff"/><stop offset=".35" stop-color="#7fe6f5"/><stop offset="1" stop-color="#4fd1e8" stop-opacity="0"/></linearGradient>
      <radialGradient id="gOrb" cx=".35" cy=".3" r=".8"><stop offset="0" stop-color="#ffffff"/><stop offset=".45" stop-color="#c3bcff"/><stop offset="1" stop-color="#4b40a8"/></radialGradient>
      <filter id="fGlow" x="-50%" y="-50%" width="200%" height="200%"><feGaussianBlur stdDeviation="2.2" result="b"/><feMerge><feMergeNode in="b"/><feMergeNode in="SourceGraphic"/></feMerge></filter>
    </defs>`;
    const agentSvg = `<g class="agent mood-idle" id="agent">
      <ellipse class="ag-shadow" cx="0" cy="2" rx="15" ry="6"/>
      <polygon class="ag-scan" points="-6,-32 6,-32 34,4 -34,4"/>
      <g id="agent-tilt"><g class="ag-bob">
        <ellipse class="ag-flame" cx="0" cy="-27" rx="5" ry="9"/>
        <circle class="ag-orb" cx="0" cy="-44" r="12"/>
        <circle class="ag-core" cx="0" cy="-44" r="3.5"/>
        <line class="ag-ant" x1="0" y1="-70" x2="0" y2="-78"/>
        <circle class="ag-tip" cx="0" cy="-80" r="2.6"/>
        <rect class="ag-head" x="-13" y="-71" width="26" height="18" rx="7"/>
        <rect class="ag-visor" x="-10" y="-67" width="20" height="10" rx="4.5"/>
        <circle class="ag-eye" cx="-4.5" cy="-62" r="2"/><circle class="ag-eye" cx="4.5" cy="-62" r="2"/>
      </g></g></g>`;
    const labels = FLAT.map(def => {
      const L = LAYOUT[def.id], { w, h, d } = sizeOf(def.id);
      // A side label never runs past the scene's edge: its width is capped at the room left on that side.
      const room = Math.min(L.mw || SIDE || W * 0.27, L.l === 'r' ? W - (L.x + w + 12) - 4 : L.x - w - 12 - 4);
      // Labels above or below a platform of the wide layout share the row with their neighbours: keep them
      // narrower than the gap to the next platform, so a pipe leaving between two platforms passes clear.
      // A label that must stay on one line (the optional steps' ladder, rungs close together) gets a floor in pixels.
      const span = SPAN ? `;max-width:${L.minPx ? `max(${pct(L.mw || SPAN, W)}, ${L.minPx}px)` : pct(L.mw || SPAN, W)}` : '';
      const place = L.l === 'r' ? `left:${pct(L.x + w + 12, W)};top:${pct(L.y + d / 2, H)};max-width:${pct(room, W)}`
        : L.l === 'l' ? `right:${pct(W - (L.x - w - 12), W)};top:${pct(L.y + d / 2, H)};max-width:${pct(room, W)}`
          : L.l === 't' ? `left:${pct(L.x, W)};top:${pct(L.y - h - 6, H)}${span}`
            : `left:${pct(L.x, W)};top:${pct(L.y + h + d + 8, H)}${span}`;
      return `<div class="lbl ${L.l}" data-node="${def.id}" style="${place};--h:${HUE[def.id] ?? 220}" role="button" tabindex="0"></div>`;
    }).join('');
    const legend = [['var(--cyan)', 'đang chạy'], ['var(--green)', 'xong'], ['var(--amber)', 'cảnh báo'], ['var(--red)', 'lỗi'], ['#33445f', 'chờ / bỏ qua']]
      .map(([color, label]) => `<span><i style="background:${color}"></i>${label}</span>`).join('');
    $('scene').innerHTML = `<svg viewBox="0 0 ${W} ${H}" aria-hidden="true">${defs}
      <rect width="${W}" height="${H}" fill="url(#pIso)" mask="url(#mFade)"/>
      <circle class="spot" id="spot" r="150" cx="0" cy="0"/>
      ${zoneSvg}<g id="edges">${edgeSvg}</g>${nodeSvg}
      <g class="loop-tag" id="loop-tag" transform="translate(${LOOP[0]} ${LOOP[1]})"><rect x="-34" y="-11" width="68" height="22" rx="11"/><text id="loop-text"></text></g>
      </svg>${labels}<svg class="agent-layer" viewBox="0 0 ${W} ${H}" aria-hidden="true">${agentSvg}</svg><div class="bubble mood-idle" id="bubble"></div><div class="legend">${legend}</div>`;
    const host = $('scene');
    FLAT.forEach(def => {
      scene.nodes[def.id] = host.querySelector(`g.pn[data-node="${def.id}"]`);
      scene.labels[def.id] = host.querySelector(`.lbl[data-node="${def.id}"]`);
    });
    scene.zones = [...host.querySelectorAll('g.zone')];
    scene.litKey = null;
    scene.edges = EDGES.map(([a, b, , kind, off]) => ({ a, b, kind, off: off || [], g: host.querySelector(`g[data-edge="${a}>${b}"]`), path: host.querySelector(`#e-${a}-${b}`) }));
    // An arrowhead on each pipe, near its end so it sits on the pipe's own stretch, shows which way the turn goes.
    scene.edges.forEach(edge => {
      const length = edge.path.getTotalLength(), at = Math.max(length / 2, length - 80);
      const p = edge.path.getPointAtLength(at), q = edge.path.getPointAtLength(Math.min(length, at + 1));
      const angle = Math.atan2(q.y - p.y, q.x - p.x) * 180 / Math.PI;
      edge.g.insertAdjacentHTML('beforeend', `<path class="arrow" d="M-8 -7 L8 0 L-8 7 L-4 0 Z" transform="translate(${p.x.toFixed(1)} ${p.y.toFixed(1)}) rotate(${angle.toFixed(1)})"/>`);
    });
    scene.adj = {};
    scene.edges.forEach(edge => {
      (scene.adj[edge.a] ||= []).push({ to: edge.b, el: edge.path, reverse: false, edge });
      (scene.adj[edge.b] ||= []).push({ to: edge.a, el: edge.path, reverse: true, edge });
    });
    // Prefer an edge in its own direction: model→tools takes the upper arc, tools→model the lower one.
    Object.values(scene.adj).forEach(list => list.sort((p, q) => p.reverse - q.reverse));
    setAgentPos(LAYOUT.send.x, LAYOUT.send.y, 0);
  }

  // Cheapest way along the pipes: steps already lit cost least, so the agent keeps to the path the turn
  // took; an unlit step of the fallback branch costs most, so a contract turn never walks the agent loop.
  const DETOUR = new Set(['fallback', 'model', 'tools']);
  // A pipe is closed while a step on its "off" list is lit (no bypass around an optional step that ran);
  // a direct pipe (the web search's own way to the answer) is open only once its first step is lit.
  const usable = (edge, nodes) => !edge.off.some(id => nodes[id] && isLit(nodes[id]))
    && (edge.kind !== 'direct' || Boolean(nodes[edge.a] && isLit(nodes[edge.a])));
  function route(from, to) {
    if (from === to) return [];
    const nodes = scene.comp?.nodes || {};
    const cost = id => id === to || (nodes[id] && isLit(nodes[id])) ? 1 : DETOUR.has(id) ? 5 : 3;
    const dist = { [from]: 0 }, prev = {}, done = new Set();
    for (;;) {
      let current = null;
      for (const id of Object.keys(dist)) if (!done.has(id) && (current === null || dist[id] < dist[current])) current = id;
      if (current === null || current === to) break;
      done.add(current);
      for (const step of scene.adj[current] || []) {
        if (!usable(step.edge, nodes)) continue;
        const next = dist[current] + cost(step.to);
        if (!(step.to in dist) || next < dist[step.to]) { dist[step.to] = next; prev[step.to] = { from: current, step }; }
      }
    }
    if (!(to in prev)) return null;
    const path = [];
    for (let current = to; prev[current]; current = prev[current].from) path.unshift(prev[current].step);
    return path;
  }

  function setAgentPos(x, y, dx) {
    agent.x = x; agent.y = y;
    $('agent').setAttribute('transform', `translate(${x.toFixed(1)} ${y.toFixed(1)})`);
    $('agent-tilt').setAttribute('transform', `rotate(${dx > 0.3 ? 9 : dx < -0.3 ? -9 : 0} 0 -44)`);
    const spot = $('spot'); spot.setAttribute('cx', x); spot.setAttribute('cy', y);
    const bubble = $('bubble'), sceneHeight = $('scene').clientHeight;
    // Under the agent at the last step of the tall layout, or wherever there is no room above it.
    const below = (scene.bubbleBelow && ORIENT === 'tall') || (y - 88) / H * sceneHeight - bubble.offsetHeight < 2;
    // The bubble stays inside the scene near its left and right edges.
    const sceneWidth = $('scene').clientWidth, half = bubble.offsetWidth / 2 + 4;
    const left = sceneWidth > 2 * half ? Math.min(Math.max(x / W * sceneWidth, half), sceneWidth - half) : x / W * sceneWidth;
    bubble.style.left = `${left.toFixed(1)}px`; bubble.style.top = pct(below ? y + 44 : y - 88, H);
    bubble.classList.toggle('below', below);
  }

  function placeAgent(id) {
    agent.queue = []; agent.seg = null; agent.node = agent.tail = id;
    setAgentPos(LAYOUT[id].x, LAYOUT[id].y, 0);
    setMoving(false);
    followCamera(true);
  }

  // A new target replaces the trip: the agent finishes the pipe it is on, then goes straight there,
  // never through the old targets still queued. The whole trip lasts at most TRIP_MS, so the agent
  // reaches a step while it is still running instead of trailing the turn.
  const TRIP_MS = 350;
  function moveAgent(id) {
    if (agent.tail === id) return;
    const from = agent.seg ? agent.seg.to : agent.node;
    const path = route(from, id);
    if (!path) { placeAgent(id); return; }
    agent.queue = path; agent.tail = id;
    const length = path.reduce((sum, step) => sum + step.el.getTotalLength(), agent.seg ? agent.seg.len - agent.seg.s : 0);
    agent.speed = Math.max(500, length / (TRIP_MS / 1000));
    if (!agent.raf) { agent.last = performance.now(); agent.raf = requestAnimationFrame(tick); }
  }

  function tick(now) {
    const dt = Math.min(80, now - agent.last); agent.last = now;
    if (!agent.seg) {
      const next = agent.queue.shift();
      if (!next) { agent.raf = null; setMoving(false); return; }
      agent.seg = { ...next, len: next.el.getTotalLength(), s: 0 };
      setMoving(true);
    }
    const seg = agent.seg;
    seg.s = Math.min(seg.len, seg.s + agent.speed * dt / 1000);
    const point = seg.el.getPointAtLength(seg.reverse ? seg.len - seg.s : seg.s);
    setAgentPos(point.x, point.y, point.x - agent.x);
    followCamera(false);
    if (seg.s >= seg.len) { agent.node = seg.to; agent.seg = null; }
    agent.raf = requestAnimationFrame(tick);
  }

  function setMoving(moving) {
    agent.moving = moving;
    if (!moving) $('agent-tilt').setAttribute('transform', 'rotate(0 0 -44)');
    refreshAgent();
  }

  function refreshAgent() {
    const comp = scene.comp, root = $('agent');
    if (!comp || !root) return;
    const scanning = !agent.moving && comp.nodes[agent.node]?.status === 'running';
    root.setAttribute('class', `agent mood-${scene.mood || 'idle'}${agent.moving ? ' moving' : ''}${scanning ? ' scanning' : ''}`);
    // A label just above a platform would hide the agent standing there: it fades while the agent is on it.
    Object.entries(scene.labels).forEach(([id, label]) => label.classList.toggle('under', LAYOUT[id].l === 't' && id === agent.node && !agent.moving));
  }

  function followCamera(instant) {
    if (!state.follow) return;
    const box = $('scene-scroll'), host = $('scene');
    const goal = Math.max(0, host.offsetTop + agent.y / H * host.clientHeight - box.clientHeight * 0.45);
    const diff = goal - box.scrollTop;
    if (Math.abs(diff) > 2) box.scrollTop += instant ? diff : diff * 0.1;
  }

  // Where the agent should be: the step that failed, the end, or the step with the latest activity.
  function targetOf(turn, comp) {
    if (!turn) return 'send';
    const { nodes } = comp;
    if (comp.error) return FLAT.find(def => def.id !== 'final' && nodes[def.id].status === 'error')?.id || 'final';
    if (comp.final) return 'final';
    const latest = list => list.sort((p, q) => (nodes[q.id].end ?? -1) - (nodes[p.id].end ?? -1))[0]?.id;
    return latest(FLAT.filter(def => nodes[def.id].status === 'running')) || latest(FLAT.filter(def => isLit(nodes[def.id]))) || 'send';
  }

  function durationOf(node) {
    return node.start != null && node.end != null && node.end > node.start ? ms(node.end - node.start) : node.start != null ? `+${ms(node.start)}` : '';
  }

  function labelHtml(def, node) {
    const extra = [];
    // One tag per tool with its count, so repeated calls do not pile up under the step.
    if (['tools', 'query'].includes(def.id)) {
      const groups = new Map(), rank = { error: 3, running: 2, done: 1 };
      node.calls.forEach(call => {
        const group = groups.get(call.name) || { count: 0, status: 'done' };
        group.count++;
        if ((rank[call.status] || 0) > (rank[group.status] || 0)) group.status = call.status;
        groups.set(call.name, group);
      });
      [...groups].slice(-3).forEach(([name, group]) => extra.push(`<span class="mini ${group.status}" title="${esc(name)}">${esc(toolName(name))}${group.count > 1 ? ` ×${group.count}` : ''}</span>`));
    }
    if (def.id === 'query' && node.calls.length) extra.push('<span class="mini">mã gọi</span>');
    if (def.id === 'model' && node.iterations) extra.push(`<span class="mini">vòng ${node.iterations}</span>`);
    if (def.id !== 'model' && node.modelCalls) extra.push(`<span class="mini ai"><i class="fa-solid fa-brain"></i> ${node.modelCalls > 1 ? `${node.modelCalls} lần ` : ''}gọi mô hình</span>`);
    if (def.id === 'answer' && !node.modelCalls && ['done', 'warning'].includes(node.status) && scene.comp?.nodes.plan && isLit(scene.comp.nodes.plan))
      extra.push('<span class="mini">viết bằng mã</span>');
    if (MODEL_NODES.has(def.id) && node.reasoningDeltas) extra.push('<span class="mini">suy luận</span>');
    if (def.id === 'answer' && node.chars) extra.push(`<span class="mini">${node.chars.toLocaleString('vi-VN')} ký tự</span>`);
    const duration = durationOf(node);
    return `<div class="lt"><b>${esc(def.title)}</b><span class="pill">${STATUS_TEXT[node.status]}</span></div>
      <div class="ls">${esc(node.label || def.desc)}</div>
      ${duration || extra.length ? `<div class="lm">${duration ? `<span>${esc(duration)}</span>` : ''}${extra.join('')}</div>` : ''}`;
  }

  function updateScene(turn, comp) {
    const { nodes } = comp;
    scene.comp = comp;
    const target = targetOf(turn, comp);
    const focus = state.focus || target;
    FLAT.forEach(def => {
      const node = nodes[def.id], status = `s-${node.status}${focus === def.id && state.focus ? ' focused' : ''}`;
      scene.nodes[def.id].setAttribute('class', `pn${LAYOUT[def.id].sm ? ' sm' : ''} ${status}`);
      scene.labels[def.id].className = `lbl ${LAYOUT[def.id].l} ${status}`;
      scene.labels[def.id].innerHTML = labelHtml(def, node);
    });
    const ended = Boolean(comp.final || comp.error || turn?.aborted);
    scene.zones.forEach(zone => {
      const used = ZONES[zone.dataset.zone].nodes.some(id => isLit(nodes[id]));
      zone.classList.toggle('on', used);
      zone.classList.toggle('unused', ended && !used);
    });
    // The pipes the turn travelled: those whose two steps both ran, and, between steps in the order they
    // started, the route through any step the server skipped on the way. A web search goes from the gate
    // straight to the search, past the preparation steps, and from there on its own pipe to the answer.
    const trail = new Set();
    const started = FLAT.filter(def => isLit(nodes[def.id]) && nodes[def.id].start != null)
      .sort((p, q) => nodes[p.id].start - nodes[q.id].start || p.order - q.order).map(def => def.id);
    started.slice(1).forEach((id, index) => (route(started[index], id) || []).forEach(step => trail.add(step.edge)));
    const litEdges = [];
    scene.edges.forEach(edge => {
      const on = trail.has(edge) || (isLit(nodes[edge.a]) && isLit(nodes[edge.b]) && usable(edge, nodes));
      const flowing = on && nodes[edge.b].status === 'running';
      edge.g.setAttribute('class', `edge ${edge.kind || ''}${on ? ' lit' : ''}${flowing ? ' flowing' : ''}`);
      if (on) litEdges.push(edge);
    });
    // Pipes that share a stretch (a junction, a bus) draw the lit one on top.
    const litKey = litEdges.map(edge => `${edge.a}>${edge.b}`).join();
    if (scene.litKey !== litKey) { scene.litKey = litKey; litEdges.forEach(edge => edge.g.parentNode.appendChild(edge.g)); }
    const rounds = nodes.model.iterations, calls = nodes.tools.calls.length;
    $('loop-tag').setAttribute('class', `loop-tag${rounds || calls ? ' on' : ''}`);
    $('loop-text').textContent = `⟳ ${rounds || 0} vòng`;
    // At the last step the bubble goes under the platform, clear of the step above's label.
    scene.bubbleBelow = target === 'final';
    scene.mood =!turn ? 'idle' : comp.error ? 'error' : turn.aborted ? 'warn' : comp.final ? (nodes.final.status === 'warning' ? 'warn' : 'done') : 'work';
    const bubble = $('bubble');
    bubble.className = `bubble mood-${scene.mood}`;
    bubble.textContent = !turn ? 'Sẵn sàng. Gửi câu hỏi để bắt đầu!'
      : comp.error ? `Lỗi: ${comp.error.data?.message || ''}`
        : turn.aborted ? 'Đã dừng theo yêu cầu'
          : comp.final ? `Xong! ${ms(turn.endT ?? 0)} · ${comp.final.completionStatus || ''}`
            : nodes[target].label || FLAT.find(def => def.id === target).title;
    // A new or reopened turn puts the agent straight in place; a live turn makes it travel.
    const turnId = turn?.id ?? null;
    if (agent.turnId !== turnId || REDUCED) { agent.turnId = turnId; placeAgent(target); }
    else moveAgent(target);
    // The bubble's text changed its width: keep it inside the scene.
    if (!agent.moving) setAgentPos(agent.x, agent.y, 0);
    refreshAgent();
  }

  // Wide pane → the left-to-right layout, fitted whole in the pane; otherwise the tall one, scrolled.
  function fitScene() {
    const box = $('scene-scroll'), host = $('scene');
    box.classList.toggle('wide', ORIENT === 'wide');
    // The whole flow is in view in the wide layout: nothing to follow.
    $('btn-follow').style.display = ORIENT === 'wide' ? 'none' : '';
    // Labels are placed by percentage of the scene box: the box keeps the layout's own proportions.
    if (ORIENT !== 'wide') { host.style.width = host.style.maxWidth = ''; host.style.aspectRatio = `${W} / ${H}`; return; }
    const styles = getComputedStyle(box);
    const room = box.clientWidth - parseFloat(styles.paddingLeft) - parseFloat(styles.paddingRight);
    const height = box.clientHeight - parseFloat(styles.paddingTop) - parseFloat(styles.paddingBottom);
    host.style.maxWidth = 'none';
    host.style.aspectRatio = `${W} / ${H}`;
    host.style.width = `${Math.max(320, Math.min(room, height * W / H)).toFixed(0)}px`;
  }

  function applyLayout(force = false) {
    // Labels keep a readable size, so the wide layout needs a scene of about 1100px to fit them.
    const box = $('scene-scroll'), { W: wideW, H: wideH } = LAYOUTS.wide;
    const next = Math.min(box.clientWidth - 20, (box.clientHeight - 12) * wideW / wideH) >= 1100 ? 'wide' : 'tall';
    if (next === ORIENT && !force) { fitScene(); if (!agent.moving) setAgentPos(agent.x, agent.y, 0); return; }
    if (agent.raf) cancelAnimationFrame(agent.raf);
    Object.assign(agent, { raf: null, seg: null, queue: [], moving: false, turnId: undefined });
    useLayout(next);
    buildScene();
    fitScene();
    renderFlow();
  }

  // ── Rendering ───────────────────────────────────────────────
  function scheduleRender() {
    if (state.frame) return;
    state.frame = requestAnimationFrame(() => { state.frame = null; renderFlow(); });
  }

  function renderFlow() {
    const turn = state.turns.find(item => item.id === state.selected) || null;
    $('btn-save').disabled = !turn;
    const comp = compute(turn || { events: [] });
    $('flow-question').innerHTML = turn ? `${turn.demo ? '<span class="demo-tag">mẫu</span> ' : ''}${esc(turn.question)}` : 'Chưa có lượt nào';
    const { final, firstAnswer } = comp;
    const elapsed = turn ? turn.endT ?? (performance.now() - turn.t0) : null;
    const tokens = final?.tokenUsage?.available === false ? 'không rõ' : final?.tokenUsage?.totalTokens?.toLocaleString('vi-VN');
    $('stats').innerHTML = [
      ['Tổng thời gian', elapsed != null ? ms(elapsed) : '—'],
      ['Chữ đầu tiên', firstAnswer != null ? ms(firstAnswer) : '—'],
      ['Lời gọi mô hình', comp.modelCalls || '—'],
      ['Công cụ: mã / mô hình', comp.toolCalls ? `${comp.toolCalls - comp.modelToolCalls} / ${comp.modelToolCalls}` : '—'],
      ['Token', tokens || '—'],
      ['Sự kiện', turn ? turn.events.length : '—']
    ].map(([label, value]) => `<div class="stat"><small>${label}</small><strong>${esc(value)}</strong></div>`).join('');
    updateScene(turn, comp);
    renderDrawer(turn, comp);
  }

  function renderDrawer(turn, comp) {
    const body = $('drawer');
    const keep = { top: body.scrollTop, open: [...body.querySelectorAll('details[open] > summary')].map(summary => summary.textContent) };
    let html;
    if (!turn) html = '<div class="empty">Gửi một câu hỏi ở khung chat hoặc bấm “Chạy mẫu”. Agent sẽ chạy qua từng bước; bấm vào một bệ để xem chi tiết bước đó.</div>';
    else if (state.tab === 'timeline') html = timelineHtml(turn, comp);
    else {
      const id = state.focus || targetOf(turn, comp);
      html = detailsHtml(FLAT.find(def => def.id === id), comp.nodes[id]);
    }
    body.innerHTML = html;
    body.querySelectorAll('details > summary').forEach(summary => { if (keep.open.includes(summary.textContent)) summary.parentElement.open = true; });
    body.scrollTop = keep.top;
    $('drawer-note').innerHTML = turn && state.tab === 'detail'
      ? state.focus ? '<button class="btn sm" id="btn-unfocus"><i class="fa-solid fa-robot"></i>Xem bước của agent</button>' : 'Đang xem bước agent đang ở'
      : '';
  }

  // The filter's counts reach administrators only, never the masked values (assistant/core.js).
  const PICKED_TITLE = { skills: 'Kỹ năng đã áp dụng', memory: 'Trí nhớ đưa vào lượt này', filter: 'Số giá trị đã che theo loại (không hiện giá trị thật)' };
  function detailsHtml(def, node) {
    let html = `<div class="dh"><i class="fa-solid ${def.icon}"></i><b>${esc(def.title)}</b><span class="pill s-${node.status}">${STATUS_TEXT[node.status]}</span><span class="dur">${esc(durationOf(node))}</span></div>
      <div class="node-desc">${esc(def.desc)}${node.label ? ` · <span style="color:var(--text)">${esc(node.label)}</span>` : ''}</div>`;
    if (node.events.length) html += node.events.map(event => `<div class="ev"><span class="t">+${ms(event.t)}</span><code>${esc(event.type)}</code><span>${esc(event.data?.label || event.data?.message || '')}</span></div>`).join('');
    else html += '<div class="node-desc">Không có sự kiện cho bước này.</div>';
    if (node.items) html += `<div class="node-desc picked-h">${esc(PICKED_TITLE[def.id] || 'Đã chọn')}</div>`
      + (node.items.length ? `<ul class="picked">${node.items.map(item => `<li>${esc(item)}</li>`).join('')}</ul>` : '<div class="node-desc">Không có mục nào.</div>');
    if (node.calls.length) html += `<div class="node-desc picked-h">${byModel(def.id) ? 'Công cụ do mô hình chọn và gọi (gọi công cụ trong vòng tác tử)' : 'Công cụ do mã của harness gọi, mô hình không tham gia'}</div>`
      + `<dl class="kv">${node.calls.map(call => `<dt title="${esc(call.name)}">${esc(toolName(call.name))}</dt><dd>${esc(STATUS_TEXT[call.status] || call.status)}${call.t1 != null ? ' · ' + ms(call.t1 - call.t0) : ''}${call.label ? ' · ' + esc(call.label) : ''}</dd>`).join('')}</dl>`;
    if (MODEL_NODES.has(def.id) && node.reasoning && $('opt-reasoning').checked) html += `<div class="node-desc" style="margin:8px 0 4px">Suy luận của mô hình (phần cuối):</div><div class="reasoning">${esc(node.reasoning)}</div>`;
    const extra = Object.entries(node.extra || {}).filter(([, value]) => value != null && value !== '');
    if (extra.length) {
      html += '<dl class="kv">' + extra.filter(([, v]) => typeof v !== 'object').map(([k, v]) => `<dt>${esc(k)}</dt><dd>${esc(v)}</dd>`).join('') + '</dl>';
      extra.filter(([, v]) => typeof v === 'object').forEach(([k, v]) => { html += `<details><summary>${esc(k)}</summary><pre>${esc(JSON.stringify(v, null, 2))}</pre></details>`; });
      if (node.extra['SQL đã chạy']) html += `<pre>${esc(node.extra['SQL đã chạy'])}</pre>`;
    }
    return html;
  }

  function timelineHtml(turn, comp) {
    const skip = new Set(['reasoning_delta', 'answer_delta']);
    const counts = turn.events.reduce((acc, event) => { if (skip.has(event.type)) acc[event.type] = (acc[event.type] || 0) + 1; return acc; }, {});
    const rows = turn.events.map((event, index) => [event, comp.ids[index]]).filter(([event]) => !skip.has(event.type)).map(([event, id]) => {
      const node = FLAT.find(item => item.id === id);
      return `<div class="ev"><span class="t">+${ms(event.t)}</span><code>${esc(event.kind === 'progress' ? event.type : event.kind + ':' + event.type)}</code><span>${esc((node ? node.title + ' · ' : '') + (event.data?.label || event.data?.message || ''))}</span></div>`;
    }).join('');
    const extra = Object.entries(counts).map(([type, count]) => `${count} × ${type}`).join(', ');
    return `<div class="timeline"><h3><i class="fa-solid fa-list"></i>Dòng sự kiện theo thời gian${extra ? `<span style="font-weight:400;color:var(--hint)">(gộp: ${esc(extra)})</span>` : ''}</h3>${rows}</div>`;
  }

  // ── Markdown (small and safe: everything is escaped first) ──
  function markdown(text) {
    const lines = String(text || '').replace(/\r\n/g, '\n').split('\n');
    const out = []; let list = null, para = [];
    const inline = value => esc(value)
      .replace(/`([^`]+)`/g, '<code>$1</code>')
      .replace(/\*\*([^*]+)\*\*/g, '<strong>$1</strong>')
      .replace(/(^|[^*])\*([^*\n]+)\*/g, '$1<em>$2</em>')
      .replace(/\[([^\]]+)\]\(((?:https?:\/\/|\/)[^)\s]+)\)/g, (m, label, href) => `<a href="${href}" target="_blank" rel="noopener">${label}</a>`);
    const flushPara = () => { if (para.length) out.push(`<p>${para.map(inline).join('<br>')}</p>`); para = []; };
    const flushList = () => { if (list) out.push(`<${list.tag}>${list.items.map(item => `<li>${inline(item)}</li>`).join('')}</${list.tag}>`); list = null; };
    for (let i = 0; i < lines.length; i++) {
      const line = lines[i];
      if (/^\s*```/.test(line)) {
        flushPara(); flushList(); const code = [];
        while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i]);
        out.push(`<pre>${esc(code.join('\n'))}</pre>`); continue;
      }
      if (/^\s*\|.*\|\s*$/.test(line) && /^\s*\|?\s*:?-{2,}/.test(lines[i + 1] || '')) {
        flushPara(); flushList();
        const cells = row => row.trim().replace(/^\||\|$/g, '').split('|').map(cell => cell.trim());
        const head = cells(line); i++; const body = [];
        while (i + 1 < lines.length && /^\s*\|.*\|\s*$/.test(lines[i + 1])) body.push(cells(lines[++i]));
        out.push(`<div class="tw"><table><thead><tr>${head.map(c => `<th>${inline(c)}</th>`).join('')}</tr></thead><tbody>${body.map(r => `<tr>${r.map(c => `<td>${inline(c)}</td>`).join('')}</tr>`).join('')}</tbody></table></div>`);
        continue;
      }
      const heading = line.match(/^(#{1,4})\s+(.*)$/);
      if (heading) { flushPara(); flushList(); out.push(`<h${heading[1].length}>${inline(heading[2])}</h${heading[1].length}>`); continue; }
      const item = line.match(/^\s*(?:([-*+])|(\d+)[.)])\s+(.*)$/);
      if (item) {
        flushPara(); const tag = item[1] ? 'ul' : 'ol';
        if (!list || list.tag !== tag) { flushList(); list = { tag, items: [] }; }
        list.items.push(item[3]); continue;
      }
      if (!line.trim()) { flushPara(); flushList(); continue; }
      flushList(); para.push(line);
    }
    flushPara(); flushList();
    return out.join('');
  }

  // ── Chart: the final answer's chartSpec, drawn as on the chat page (Chart.js) ──
  const charts = [];
  function chartColors() {
    const dark = document.documentElement.dataset.theme === 'dark';
    return dark ? { text: '#d2dbea', grid: '#40506a' } : { text: '#475569', grid: '#d7dfeb' };
  }
  function chartConfig(spec) {
    const { text, grid } = chartColors(), options = spec.options || {}, plugins = options.plugins || {}, scales = options.scales || {};
    const font = { family: getComputedStyle(document.body).fontFamily, size: 12, weight: '600' };
    const radial = ['pie', 'doughnut', 'polarArea'].includes(spec.type);
    // Opaque fills, rounded bars no wider than 56px.
    const solid = color => { const rgba = typeof color === 'string' && color.match(/^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)/i); return rgba ? `rgb(${rgba[1]}, ${rgba[2]}, ${rgba[3]})` : color; };
    const datasets = (spec.data?.datasets || []).map(set => ({ ...set,
      backgroundColor: spec.type === 'line' ? set.backgroundColor : Array.isArray(set.backgroundColor) ? set.backgroundColor.map(solid) : solid(set.backgroundColor),
      ...(spec.type === 'bar' ? { borderRadius: set.borderRadius ?? 5, maxBarThickness: 56 } : {}) }));
    const axis = name => ({ ...scales[name], grid: { ...scales[name]?.grid, color: grid }, border: { ...scales[name]?.border, color: grid },
      ticks: { ...scales[name]?.ticks, color: text, font } });
    return { type: spec.type || 'bar', data: { ...spec.data, datasets },
      options: { ...options, responsive: true, maintainAspectRatio: false,
        plugins: { ...plugins, legend: { position: 'top', ...plugins.legend, labels: { ...plugins.legend?.labels, color: text, font } },
          title: { ...plugins.title, display: Boolean(spec.title || plugins.title?.text), text: spec.title || plugins.title?.text || '', color: text, font: { ...font, size: 14, weight: '700' } } },
        scales: radial ? {} : { x: axis('x'), y: axis('y') } } };
  }
  function addChart(bubble, spec) {
    if (!spec || typeof spec !== 'object' || !spec.data) return;
    const box = document.createElement('div');
    box.className = 'chart-box';
    if (!window.Chart) { box.textContent = 'Không tải được thư viện vẽ biểu đồ.'; bubble.querySelector('.md:not(.preview)').after(box); return; }
    const canvas = document.createElement('canvas');
    box.appendChild(canvas);
    bubble.querySelector('.md:not(.preview)').after(box);
    try { charts.push({ chart: new window.Chart(canvas, chartConfig(spec)), spec }); }
    catch (error) { box.textContent = `Chưa vẽ được biểu đồ: ${error.message}`; }
  }
  // A theme change recolours the charts already drawn.
  new MutationObserver(() => charts.forEach(item => { const config = chartConfig(item.spec); item.chart.options = config.options; item.chart.update('none'); }))
    .observe(document.documentElement, { attributes: true, attributeFilter: ['data-theme'] });

  // ── Chat ────────────────────────────────────────────────────
  function addMessage(role, html) {
    $('hello')?.remove();
    const node = document.createElement('div');
    node.className = `msg ${role}`;
    node.innerHTML = html;
    $('messages').appendChild(node);
    $('messages').scrollTop = $('messages').scrollHeight;
    return node;
  }

  function startTurn(question, demo = false) {
    const turn = { id: 't' + Date.now() + Math.random().toString(36).slice(2, 6), question, demo, t0: performance.now(), startedAt: new Date().toISOString(), events: [], endT: null };
    state.turns.push(turn);
    addMessage('user', esc(question));
    turn.bubble = addMessage('ai', `<div class="status"><i class="fa-solid fa-circle-notch fa-spin"></i><span>Đang gửi…</span></div><div class="preview md"></div><div class="md" hidden></div>`);
    turn.bubble.dataset.turn = turn.id;
    selectTurn(turn.id);
    return turn;
  }

  function record(turn, kind, type, data = {}, t = null) {
    const event = { t: t ?? Math.round(performance.now() - turn.t0), kind, type, data };
    turn.events.push(event);
    const status = turn.bubble.querySelector('.status span');
    if (data.label && status && kind === 'progress' && type !== 'reasoning_delta') status.textContent = data.label;
    if (kind === 'answer') {
      const preview = turn.bubble.querySelector('.preview');
      if (type === 'answer_start' || type === 'answer_reset') turn.previewText = '';
      if (type === 'answer_delta') turn.previewText = (turn.previewText || '') + (data.delta || '');
      preview.innerHTML = markdown(turn.previewText || '');
    }
    if (state.selected === turn.id) scheduleRender();
    const box = $('messages');
    if (box.scrollHeight - box.clientHeight - box.scrollTop < 120) box.scrollTop = box.scrollHeight;
    return event;
  }

  function finishTurn(turn, final, error) {
    turn.endT = Math.round(performance.now() - turn.t0);
    const bubble = turn.bubble, status = bubble.querySelector('.status'), md = bubble.querySelector('.md:not(.preview)');
    bubble.querySelector('.preview').remove();
    if (final) {
      status.remove();
      md.hidden = false;
      md.innerHTML = markdown(final.reply || final.message || '(không có nội dung)');
      addChart(bubble, final.chartSpec);
      if (final.reply) state.history.push({ role: 'user', content: turn.question }, { role: 'assistant', content: final.reply });
      state.history = state.history.slice(-20);
    } else {
      status.classList.add('err');
      status.innerHTML = `<i class="fa-solid ${turn.aborted ? 'fa-circle-stop' : 'fa-triangle-exclamation'}"></i><span>${esc(turn.aborted ? 'Đã dừng' : error?.message || 'Lỗi')}</span>`;
    }
    const foot = document.createElement('div');
    foot.className = 'foot';
    foot.innerHTML = `${turn.demo ? '<span class="demo-tag">mẫu</span>' : ''}<span>${ms(turn.endT)}</span>${final?.provider?.name ? `<span>· ${esc(final.provider.name)}</span>` : ''}${final?.completionStatus ? `<span>· ${esc(final.completionStatus)}</span>` : ''}<span class="grow" style="flex:1"></span><button type="button" data-view="${turn.id}"><i class="fa-solid fa-diagram-project"></i> Xem luồng</button>`;
    bubble.appendChild(foot);
    if (state.selected === turn.id) scheduleRender();
  }

  function selectTurn(id) {
    state.selected = id;
    document.querySelectorAll('.msg.ai').forEach(node => node.classList.toggle('selected', node.dataset.turn === id));
    scheduleRender();
  }

  function setBusy(busy) {
    const button = $('btn-send');
    button.classList.toggle('stop', busy);
    button.title = busy ? 'Dừng' : 'Gửi';
    button.innerHTML = `<i class="fa-solid ${busy ? 'fa-stop' : 'fa-paper-plane'}"></i>`;
    $('btn-demo').disabled = busy;
  }

  async function send() {
    if (state.running) { state.running.abort(); return; }
    const question = $('input').value.trim();
    if (!question) return;
    $('input').value = ''; autosize();
    const turn = startTurn(question);
    const controller = new AbortController();
    state.running = controller; setBusy(true);
    const ticker = setInterval(() => { if (state.selected === turn.id) scheduleRender(); }, 250);
    record(turn, 'client', 'sent', { label: 'Đã gửi yêu cầu', historyCount: state.history.length });
    let final = null, error = null;
    try {
      const response = await fetch('/api/intelligent-core/chat/stream', {
        method: 'POST', headers: { 'Content-Type': 'application/json', Accept: 'text/event-stream' }, signal: controller.signal,
        body: JSON.stringify({ question, history: state.history, sessionId: state.sessionId,
          knowledgeSearchEnabled: $('opt-knowledge').checked, webSearch: $('opt-web').checked,
          // Admin only: the server then says how many values the privacy filter masked (never which).
          flowTrace: true })
      });
      record(turn, 'client', 'http', { ok: response.ok, status: response.status, label: `HTTP ${response.status}` });
      if (response.status === 401) throw new Error('Phiên đăng nhập đã hết. Hãy đăng nhập lại ở trang quản trị rồi tải lại trang này.');
      final = await window.ChatStream.read(response, {
        onProgress: event => record(turn, 'progress', event.type, event),
        onAnswer: event => record(turn, 'answer', event.type, event)
      });
      if (final?.status === 'error') throw new Error(final.message || 'Máy chủ báo lỗi.');
      record(turn, 'final', 'final', final);
    } catch (err) {
      final = null;
      if (controller.signal.aborted) turn.aborted = true;
      else { error = err; record(turn, 'error', 'error', { message: err.message, label: err.message }); }
    } finally {
      clearInterval(ticker);
      state.running = null; setBusy(false);
      finishTurn(turn, final, error);
    }
  }

  // ── Demo: a recorded-style turn, played back without calling a model ──
  const DEMO_QUESTION = 'Có bao nhiêu hợp đồng theo từng trạng thái trong năm nay?';
  const DEMO_REPLY = 'Năm nay có **78 hợp đồng**, chia theo trạng thái:\n\n| Trạng thái | Số hợp đồng |\n|---|---|\n| Đang thực hiện | 42 |\n| Hoàn thành | 31 |\n| Tạm dừng | 5 |\n\n**Nhận xét:** Phần lớn hợp đồng (54%) đang thực hiện.';
  const DEMO_SQL = 'SELECT TrangThai, COUNT(*) AS SoHopDong\nFROM HopDong\nWHERE NgayKy >= \'2026-01-01\' AND NgayKy < \'2027-01-01\'\nGROUP BY TrangThai';
  // The contract path of HARNESS_PIPELINE=v2: schema search in code, one planning call, compiled SQL, a narration call.
  const DEMO = [
    [0, 'client', 'sent', { label: 'Đã gửi yêu cầu' }],
    [40, 'client', 'http', { ok: true, status: 200, label: 'HTTP 200' }],
    [60, 'progress', 'request_started', { label: 'Đang phân tích yêu cầu', status: 'running', providerName: 'Mô hình mẫu' }],
    [160, 'progress', 'context_started', { label: 'Đang chọn ngữ cảnh và cấu trúc dữ liệu', status: 'running' }],
    [200, 'progress', 'tool_started', { label: 'Đang tìm bảng và cột phù hợp', status: 'running', toolName: 'search_schema' }],
    [380, 'progress', 'tool_completed', { label: 'Đã tìm schema phù hợp', status: 'done', toolName: 'search_schema' }],
    [420, 'progress', 'context_completed', { label: 'Đã chuẩn bị ngữ cảnh hội thoại', status: 'done' }],
    [440, 'progress', 'skills_started', { label: 'Đang chọn kỹ năng phù hợp', status: 'running' }],
    [520, 'progress', 'skills_completed', { label: 'Đã áp dụng 1 kỹ năng', status: 'done', items: ['Cách gọi trạng thái hợp đồng'] }],
    [540, 'progress', 'memory_started', { label: 'Đang nạp trí nhớ hội thoại', status: 'running' }],
    [640, 'progress', 'memory_completed', { label: 'Câu hỏi mới · 2 mục trí nhớ', status: 'done', items: ['2 lượt hỏi gần đây', 'Ghi nhớ lâu dài: Năm tài chính tính từ 01/01', 'Bảng kết quả trước: HopDong · 12 dòng'] }],
    [700, 'progress', 'model_started', { label: 'Đang phân tích câu hỏi và lập kế hoạch truy vấn', status: 'running', stage: 'v2_contract' }],
    [720, 'progress', 'filter_completed', { label: 'Đã chuẩn bị yêu cầu', status: 'done', items: [] }],
    ...Array.from({ length: 6 }, (_, i) => [800 + i * 120, 'progress', 'reasoning_delta', { label: 'Reasoning', delta: ['Câu hỏi cần đếm hợp đồng ', 'theo trạng thái, ', 'lọc theo năm hiện tại. ', 'Bảng gốc: HopDong, cột ngày NgayKy. ', 'Phép gộp: đếm, nhóm theo TrangThai. ', 'Trả hợp đồng truy vấn.'][i] }]),
    [1600, 'progress', 'model_completed', { label: 'Đã nhận phản hồi từ model', status: 'done', stage: 'v2_contract' }],
    [1680, 'progress', 'compile_completed', { label: 'Đã biên dịch và kiểm tra SQL · 1 truy vấn', status: 'done' }],
    [1720, 'progress', 'tool_started', { label: 'Đang truy vấn dữ liệu', status: 'running', toolName: 'execute_sql_query' }],
    [2200, 'progress', 'tool_completed', { label: 'Truy vấn dữ liệu hoàn tất · 3 dòng', status: 'done', toolName: 'execute_sql_query' }],
    [2260, 'progress', 'model_started', { label: 'Đang diễn giải kết quả', status: 'running', stage: 'v2_narration' }],
    [2800, 'progress', 'model_completed', { label: 'Đã nhận phản hồi từ model', status: 'done', stage: 'v2_narration' }],
    [2860, 'answer', 'answer_start', { id: 'demo', verified: true }],
    ...DEMO_REPLY.match(/[^\n]*\n?/g).filter(Boolean).map((piece, i) => [2900 + i * 110, 'answer', 'answer_delta', { id: 'demo', seq: i + 1, delta: piece }]),
    [4000, 'progress', 'request_completed', { label: 'Đã hoàn thành câu trả lời', status: 'done', durationMs: 3940 }],
    [4080, 'answer', 'answer_complete', {}],
    [4100, 'final', 'final', {
      status: 'success', completionStatus: 'SUCCESS', reply: DEMO_REPLY, generatedSql: DEMO_SQL, executionTime: '4080ms', executionMode: 'live_llm',
      provider: { name: 'Mô hình mẫu', model: 'demo' }, tokenUsage: { inputTokens: 8020, outputTokens: 380, totalTokens: 8400, calls: 2, available: true },
      toolCalls: [{ name: 'search_schema', success: true }, { name: 'execute_sql_query', success: true, rowCount: 3, durationMs: 480 }],
      contextSelection: { mode: 'data', selectedTables: ['HopDong'], knowledgeMode: 'disabled', webSearch: { enabled: false } },
      auditId: 'demo', note: 'Dữ liệu minh hoạ, không lấy từ hệ thống'
    }]
  ];

  function runDemo() {
    if (state.running) return;
    const turn = startTurn(DEMO_QUESTION, true);
    let cancelled = false;
    state.running = { abort() { cancelled = true; } };
    setBusy(true);
    const ticker = setInterval(() => { if (state.selected === turn.id) scheduleRender(); }, 250);
    let index = 0;
    const next = () => {
      if (cancelled) { turn.aborted = true; done(null); return; }
      if (index >= DEMO.length) return;
      const [t, kind, type, data] = DEMO[index++];
      record(turn, kind, type, data, t);
      if (kind === 'final') { done(data); return; }
      setTimeout(next, Math.max(0, DEMO[index][0] - t));
    };
    const done = final => { clearInterval(ticker); state.running = null; setBusy(false); finishTurn(turn, final, null); if (final) turn.endT = DEMO[DEMO.length - 1][0]; scheduleRender(); };
    next();
  }

  // ── Save / open a turn's event log ──────────────────────────
  function saveTrace() {
    const turn = state.turns.find(item => item.id === state.selected);
    if (!turn) return;
    const data = { format: 'kh-flow-trace', version: 1, question: turn.question, startedAt: turn.startedAt, demo: turn.demo, aborted: !!turn.aborted, endT: turn.endT, events: turn.events };
    const url = URL.createObjectURL(new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' }));
    const link = Object.assign(document.createElement('a'), { href: url, download: `luong-chat-${turn.startedAt.replace(/[:.]/g, '-')}.json` });
    link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function openTrace(file) {
    try {
      const data = JSON.parse(await file.text());
      if (data.format !== 'kh-flow-trace' || !Array.isArray(data.events)) throw new Error('Tệp không phải nhật ký luồng chat.');
      const turn = startTurn(data.question || '(không rõ câu hỏi)', !!data.demo);
      turn.startedAt = data.startedAt || turn.startedAt;
      turn.aborted = data.aborted;
      for (const event of data.events) record(turn, event.kind, event.type, event.data || {}, event.t);
      const final = data.events.find(event => event.kind === 'final')?.data || null;
      const error = data.events.find(event => event.kind === 'error')?.data || null;
      finishTurn(turn, final, error);
      turn.endT = data.endT ?? turn.endT;
      turn.bubble.querySelector('.foot span:not(.demo-tag)').textContent = ms(turn.endT) + ' · từ tệp';
      scheduleRender();
    } catch (err) { alert('Không mở được nhật ký: ' + err.message); }
  }

  // ── Wiring ──────────────────────────────────────────────────
  function autosize() { const input = $('input'); input.style.height = 'auto'; input.style.height = Math.min(160, input.scrollHeight) + 'px'; }
  $('input').addEventListener('input', autosize);
  $('input').addEventListener('keydown', event => { if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); if (!state.running) send(); } });
  $('btn-send').addEventListener('click', send);
  $('btn-demo').addEventListener('click', runDemo);
  $('btn-save').addEventListener('click', saveTrace);
  $('btn-open').addEventListener('click', () => $('file-open').click());
  $('file-open').addEventListener('change', event => { const file = event.target.files[0]; event.target.value = ''; if (file) openTrace(file); });
  $('opt-reasoning').addEventListener('change', scheduleRender);
  $('btn-new').addEventListener('click', () => {
    if (state.running) state.running.abort();
    state.turns = []; state.history = []; state.selected = null; state.sessionId = newSessionId(); state.focus = null;
    $('messages').innerHTML = '<div class="hello" id="hello"><i class="fa-solid fa-comments"></i>Hội thoại mới. Gõ câu hỏi bên dưới.</div>';
    renderFlow();
  });
  $('messages').addEventListener('click', event => {
    const view = event.target.closest('[data-view]');
    const bubble = event.target.closest('.msg.ai');
    if (view) selectTurn(view.dataset.view);
    else if (bubble?.dataset.turn && !event.target.closest('a,pre,table')) selectTurn(bubble.dataset.turn);
  });
  // A platform or its label shows that step in the drawer; clicking it again goes back to following the agent.
  const focusNode = target => {
    const node = target.closest('[data-node]');
    if (!node) return;
    state.focus = state.focus === node.dataset.node ? null : node.dataset.node;
    setTab('detail');
  };
  $('scene').addEventListener('click', event => focusNode(event.target));
  $('scene').addEventListener('keydown', event => { if (event.key === 'Enter' || event.key === ' ') { event.preventDefault(); focusNode(event.target); } });
  $('drawer-note').addEventListener('click', event => { if (event.target.closest('#btn-unfocus')) { state.focus = null; renderFlow(); } });
  function setTab(tab) {
    state.tab = tab;
    document.querySelectorAll('.drawer-tabs .tab').forEach(button => button.classList.toggle('on', button.dataset.tab === tab));
    renderFlow();
  }
  document.querySelectorAll('.drawer-tabs .tab').forEach(button => button.addEventListener('click', () => setTab(button.dataset.tab)));
  function setFollow(on) {
    state.follow = on;
    $('btn-follow').classList.toggle('on', on);
    if (on) followCamera(true);
  }
  $('btn-follow').addEventListener('click', () => setFollow(!state.follow));
  // Scrolling the scene by hand stops the camera from following the agent.
  ['wheel', 'touchmove'].forEach(name => $('scene-scroll').addEventListener(name, () => { if (state.follow) setFollow(false); }, { passive: true }));
  if (!window.ChatStream?.read) document.body.insertAdjacentHTML('afterbegin', '<div style="background:#7a3340;color:#fff;padding:6px 14px;font-size:13px">Không tải được /embed/chat-stream.js nên không gửi được câu hỏi thật. Vẫn dùng được “Chạy mẫu”.</div>');
  applyLayout(true);
  new ResizeObserver(() => applyLayout()).observe($('scene-scroll'));
}());
