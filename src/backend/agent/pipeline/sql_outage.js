'use strict';

// Whether a failed query says the SQL source itself is not answering. No other plan and no other
// model helps then: from 1/12 to 21/12/2026 eight questions met ETIMEOUT, went on to the tool
// loop, and none was answered after about 32 seconds and 73 000 tokens each.
const CONNECTION = new Set(['ESOCKET', 'ECONNREFUSED', 'ECONNRESET', 'ECONNCLOSED', 'ENOTOPEN', 'ENOTFOUND', 'EHOSTUNREACH', 'ENETUNREACH', 'ETIMEDOUT', 'ELOGIN',
  'EINSTLOOKUP', 'SQL_CONNECTION_FAILED']);
const TIMEOUT = new Set(['ETIMEOUT', 'SQL_TIMEOUT']);

const failed = call => Boolean(call) && !call.success;
// No connection: any query would fail the same way.
const connectionLost = call => failed(call) && (CONNECTION.has(call.code)
  || (TIMEOUT.has(call.code) && /failed to connect|could not connect|connection (?:is |was )?(?:closed|lost)/i.test(String(call.error || ''))));
// No connection, or the source did not answer the query in time.
const unavailable = call => failed(call) && (CONNECTION.has(call.code) || TIMEOUT.has(call.code));

const reply = () => 'Hiện chưa lấy được dữ liệu: nguồn SQL không phản hồi hoặc quá thời gian chờ. '
  + 'Câu hỏi của bạn không cần sửa; hãy gửi lại sau ít phút, hoặc báo quản trị viên kiểm tra kết nối nếu lỗi còn lặp lại.';

module.exports = { connectionLost, unavailable, reply };
