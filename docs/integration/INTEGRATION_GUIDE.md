# Hướng dẫn tích hợp Trợ lý AI KnowledgeHub vào hệ thống của bạn

Tài liệu cho **bên tích hợp** (hệ thống chủ — host system): nhúng ô chat Trợ lý AI vào trang web của bạn, người dùng đã đăng nhập ở hệ thống của bạn thì chat ngay, không phải đăng nhập lại. RFTPMS là bên tích hợp đầu tiên và làm theo đúng tài liệu này.

Mọi thứ theo chuẩn mở, thư viện JWT/OAuth của ngôn ngữ nào cũng làm được:

| Việc | Chuẩn |
|---|---|
| Khung cấp quyền | OAuth 2.0 (RFC 6749) |
| Đổi thẻ người dùng của bạn lấy thẻ ai-project | JWT Bearer grant (RFC 7523) |
| Thẻ | JWT (RFC 7519), chữ ký JWS (RFC 7515), RS256 hoặc ES256 |
| Khóa công khai | JWK/JWKS (RFC 7517), mã khóa `kid` theo RFC 7638 |
| Thẻ truy cập | RFC 9068 (`typ: at+jwt`), gọi API bằng Bearer (RFC 6750) |
| Thông tin client | bộ trường RFC 7591 + trường mở rộng `kh_*` |
| Tự khám phá | RFC 8414 |
| Lỗi | RFC 6749 §5.2 (cấp thẻ), RFC 9457 Problem Details (API) |
| Sự kiện | CloudEvents 1.0 |
| Mô tả API | OpenAPI 3.1 — `GET /api/v1/integrations/openapi.json` |

Trong tài liệu, `<AI>` là địa chỉ ai-project (ví dụ `https://ai.kdone.ddns.net`).

---

## 1. Cách hoạt động

```
Trình duyệt (trang của bạn, người dùng đã đăng nhập)
 │ (1) nạp SDK  <AI>/sdk/v1/knowledgehub.js
 │ (2) SDK gọi getAssertion() → máy chủ CỦA BẠN ký thẻ xác nhận (JWT, ≤ 5 phút, dùng 1 lần)
 │ (3) POST <AI>/integrations/oauth/token  → thẻ truy cập 15 phút
 │ (4) POST <AI>/api/v1/integrations/chat  (Bearer) → trả lời + nút thao tác
 │ (5) người dùng bấm nút → SDK gọi onAction() của bạn → BẠN tự kiểm quyền rồi thực hiện
 └ (6) hết hạn thẻ → SDK tự lặp lại (2)–(3)
```

- Máy chủ của bạn **không gọi ra ai-project**; chỉ ký thẻ. Trình duyệt gọi thẳng ai-project.
- ai-project **không có tài khoản người dùng của bạn**: biết người dùng qua `sub`, quyền qua `entitlements`, phạm vi dữ liệu qua `kh_data_scope` trong thẻ bạn ký.
- ai-project chỉ **đề xuất** thao tác; bạn luôn tự kiểm quyền khi thực hiện.

## 2. Các bước

1. Đọc metadata `<AI>/.well-known/oauth-authorization-server/integrations` và OpenAPI `<AI>/api/v1/integrations/openapi.json`.
2. Tạo cặp khóa ký (mục 3) — một cặp cho máy phát triển, một cặp cho bản thật.
3. Viết bản mô tả thao tác (mục 6) nếu muốn AI gợi ý mở trang của bạn; xác định phạm vi dữ liệu (mục 7).
4. Gửi **tệp metadata client** (mục 4) cho quản trị ai-project. Quản trị nhập trên trang **Tích hợp hệ thống**, chọn vai trò đọc dữ liệu, duyệt scope.
5. Làm một đường gọi **sau đăng nhập** trả thẻ xác nhận (mục 5).
6. Nhúng SDK (mục 8), cài `getAssertion` và `onAction`.
7. Chạy **bộ kiểm tra tuân thủ** (mục 10) với client phát triển.
8. Thử với client phát triển → đăng ký client bản thật → bật.

## 3. Khóa ký

RSA 2048+ (RS256) hoặc EC P-256 (ES256). Khóa riêng chỉ nằm ở máy chủ của bạn (kho chứng thư, HSM, biến bí mật) — không trong mã nguồn.

```bash
# RS256
openssl genpkey -algorithm RSA -pkeyopt rsa_keygen_bits:2048 -out host-private.pem
openssl pkey -in host-private.pem -pubout -out host-public.pem
# ES256
openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out host-private.pem
```

Đổi khóa công khai ra JWK kèm `kid` (RFC 7638) — Node.js ≥ 18, không cần thư viện:

```js
const crypto = require('node:crypto'), fs = require('node:fs');
const jwk = crypto.createPublicKey(fs.readFileSync('host-public.pem')).export({ format: 'jwk' });
const members = jwk.kty === 'RSA' ? { e: jwk.e, kty: 'RSA', n: jwk.n } : { crv: jwk.crv, kty: 'EC', x: jwk.x, y: jwk.y };
const kid = crypto.createHash('sha256').update(JSON.stringify(members)).digest('base64url');
console.log(JSON.stringify({ keys: [{ ...jwk, kid, use: 'sig', alg: jwk.kty === 'RSA' ? 'RS256' : 'ES256' }] }, null, 2));
```

**Dán JWKS vào tệp metadata** (khuyến nghị — bạn không phải mở đường công khai nào) hoặc công bố `jwks_uri` qua HTTPS. Đổi khóa: thêm khóa mới vào JWKS (2 khóa cùng lúc) → đổi khóa ký ở máy chủ của bạn → sau 15 phút gỡ khóa cũ.

## 4. Tệp metadata client

```json
{
  "client_id": "myhost",
  "client_name": "Hệ thống của tôi",
  "grant_types": ["urn:ietf:params:oauth:grant-type:jwt-bearer"],
  "token_endpoint_auth_method": "none",
  "scope": "chat chat:data actions feedback",
  "jwks": { "keys": [ { "kty": "RSA", "kid": "…", "use": "sig", "alg": "RS256", "n": "…", "e": "AQAB" } ] },
  "contacts": ["it@myhost.example"],
  "software_version": "1.0",
  "kh_environment": "production",
  "kh_allowed_origins": ["https://myhost.example"],
  "kh_action_manifest": { "manifest_version": "1.0", "actions": [] },
  "kh_persona": { "name": "Trợ lý AI", "role": "Trợ lý tra cứu của Hệ thống của tôi", "tone": "professional_friendly", "instructions": "Trả lời ngắn gọn." },
  "kh_data_scope_mapping": { "region": { "T_Station": "RegionID" }, "unscoped": ["M_Category"] },
  "kh_entitlement_tables": { "Station.View": ["T_Station"] },
  "kh_hidden_columns": ["T_Contact.PersonalPhone"],
  "kh_limits": { "per_user_per_minute": 20 }
}
```

| Trường | Ý nghĩa |
|---|---|
| `client_id` | chữ thường, số, `.` `_` `-`, 2–64 ký tự; là `iss` của thẻ xác nhận |
| `scope` | `chat` hỏi đáp; `chat:data` đọc dữ liệu; `actions` nhận nút thao tác; `feedback` đánh giá |
| `jwks` / `jwks_uri` | khai đúng một trong hai |
| `kh_environment` | `development` chỉ chạy khi máy chủ ai-project bật chế độ dev (cho phép `http://localhost`) |
| `kh_allowed_origins` | origin chính xác của trang nhúng (giao thức + tên miền + cổng), không ký tự đại diện |
| `kh_role` | do **quản trị ai-project** chọn: vai trò làm **trần** dữ liệu (nguồn, gói bảng); bạn không cần gửi, mặc định `khach_widget` |
| `kh_action_manifest` | bản mô tả thao tác (mục 6) |
| `kh_persona` | tên, vai trò, giọng, hướng dẫn riêng của trợ lý cho người dùng của bạn (≤ 4.000 ký tự hướng dẫn) |
| `kh_data_scope_mapping` | phạm vi dòng theo người dùng (mục 7) |
| `kh_entitlement_tables` | `{quyền: [bảng]}`: bảng chỉ đọc được khi người dùng có ít nhất một quyền liệt kê nó |
| `kh_hidden_columns` | `"Bảng.Cột"` AI không bao giờ đọc (điện thoại, email cá nhân…) |
| `kh_skills` | do **quản trị ai-project** sửa: hướng dẫn riêng cho trợ lý, nạp theo câu hỏi (mục 7a) |
| `kh_limits` | do **quản trị ai-project** đặt: ghi đè hạn mức (mục 11); `0` = không giới hạn |

**Ai quản lý phần nào.** Bạn quản lý metadata của hệ thống mình (khóa, origin, thao tác, phạm vi dữ liệu, persona) và gửi lại cả tệp mỗi khi đổi. Quản trị ai-project quản lý `kh_role`, `kh_limits`, `kh_skills`: khi cập nhật client, ba trường này **giữ nguyên nếu tệp gửi lại không có**, nên tệp của bạn không nên chứa chúng. Muốn đề xuất skill mặc định, gửi riêng một tệp `{ "kh_skills": [...] }`; quản trị nhập ở trình sửa skill (skill trùng mã thay skill đang có). Quản trị lưu skill qua `PUT /api/integrations/clients/{client_id}/skills` với `{ "kh_skills": [...] }`, không phải gửi lại metadata.

Máy phát triển dùng **client riêng** (ví dụ `myhost-dev`, `kh_environment: "development"`, khóa riêng, origin `http://localhost:…`).

## 5. Thẻ xác nhận người dùng (bạn ký)

Đường gọi **chỉ người đã đăng nhập** gọi được, chống CSRF (chỉ POST, kiểm `Origin`/`Referer` là chính site, header `X-Requested-With`), trả `{ "assertion": "<JWT>" }` với `Cache-Control: no-store`.

Header: `alg` = `RS256`|`ES256`, `kid` (khớp JWKS đã đăng ký), `typ` = `JWT`.

| Claim | Bắt buộc | Ý nghĩa |
|---|---|---|
| `iss` | ✔ | `client_id` |
| `sub` | ✔ | mã người dùng ổn định ở hệ thống của bạn (≤ 200 ký tự) |
| `aud` | ✔ | đúng `token_endpoint` trong metadata, ví dụ `<AI>/integrations/oauth/token` |
| `iat`, `exp` | ✔ | `exp − iat ≤ 300` giây (giới hạn cứng) |
| `jti` | ✔ | ngẫu nhiên ≥ 128 bit (≥ 16 ký tự); ai-project chỉ nhận **một lần** |
| `kh_data_scope` | ✔ | `{}` = không giới hạn dòng; `{"region":[12]}` = chỉ dòng của vùng 12. **Thiếu = không cấp thẻ** |
| `entitlements` | | mảng quyền nghiệp vụ của người dùng (`["*"]` = toàn quyền); dùng để lọc nút và bảng |
| `name`, `preferred_username` | | tên hiện trong lịch sử |

Không đưa email, mật khẩu, số giấy tờ vào thẻ. Người dùng bị khóa/bỏ quyền: bạn ngừng ký thẻ → họ mất quyền trong ≤ 15 phút (thời hạn thẻ truy cập).

**Node.js** (`jose`):
```js
import { SignJWT, importPKCS8 } from 'jose';
import crypto from 'node:crypto';
const key = await importPKCS8(process.env.KH_PRIVATE_KEY_PEM, 'RS256');
export async function assertionFor(user) {
  return new SignJWT({ kh_data_scope: user.regionId ? { region: [user.regionId] } : {}, entitlements: user.permissions, name: user.displayName })
    .setProtectedHeader({ alg: 'RS256', kid: process.env.KH_KID, typ: 'JWT' })
    .setIssuer('myhost').setSubject(String(user.id)).setAudience('https://ai.kdone.ddns.net/integrations/oauth/token')
    .setIssuedAt().setExpirationTime('5m').setJti(crypto.randomBytes(16).toString('hex'))
    .sign(key);
}
```

**.NET** (`System.IdentityModel.Tokens.Jwt`):
```csharp
var rsa = cert.GetRSAPrivateKey(); // chứng thư trong kho LocalMachine\My
var creds = new SigningCredentials(new RsaSecurityKey(rsa) { KeyId = kid }, SecurityAlgorithms.RsaSha256);
var now = DateTime.UtcNow;
var token = new JwtSecurityToken(
    issuer: "myhost", audience: "https://ai.kdone.ddns.net/integrations/oauth/token",
    claims: new[] {
        new Claim("sub", userId.ToString()),
        new Claim("jti", Guid.NewGuid().ToString("N")),
        new Claim("kh_data_scope", regionId > 0 ? "{\"region\":[" + regionId + "]}" : "{}", JsonClaimValueTypes.Json),
        new Claim("entitlements", JsonConvert.SerializeObject(permissions), JsonClaimValueTypes.JsonArray)
    },
    notBefore: now, expires: now.AddMinutes(5), signingCredentials: creds);
token.Payload["iat"] = EpochTime.GetIntDate(now);
string assertion = new JwtSecurityTokenHandler().WriteToken(token);
```
(.NET Framework không muốn thêm thư viện: ký RS256 bằng `RSA.SignData(data, HashAlgorithmName.SHA256, RSASignaturePadding.Pkcs1)` rồi ghép `base64url(header).base64url(payload).base64url(chữ ký)` — RFTPMS làm cách này trong `Helpers/AiChatAssertion.cs`.)

**Java** (Nimbus JOSE + JWT):
```java
JWTClaimsSet claims = new JWTClaimsSet.Builder()
    .issuer("myhost").subject(userId).audience("https://ai.kdone.ddns.net/integrations/oauth/token")
    .issueTime(new Date()).expirationTime(new Date(System.currentTimeMillis() + 300_000))
    .jwtID(UUID.randomUUID().toString().replace("-", ""))
    .claim("kh_data_scope", regionId != null ? Map.of("region", List.of(regionId)) : Map.of())
    .claim("entitlements", permissions).build();
SignedJWT jwt = new SignedJWT(new JWSHeader.Builder(JWSAlgorithm.RS256).keyID(kid).type(JOSEObjectType.JWT).build(), claims);
jwt.sign(new RSASSASigner(privateKey));
String assertion = jwt.serialize();
```

**PHP** (`firebase/php-jwt`):
```php
use Firebase\JWT\JWT;
$now = time();
$assertion = JWT::encode([
  'iss' => 'myhost', 'sub' => (string)$userId, 'aud' => 'https://ai.kdone.ddns.net/integrations/oauth/token',
  'iat' => $now, 'exp' => $now + 300, 'jti' => bin2hex(random_bytes(16)),
  'kh_data_scope' => $regionId ? ['region' => [$regionId]] : new stdClass(),
  'entitlements' => $permissions,
], $privateKeyPem, 'RS256', $kid);
```
Lưu ý PHP: `{}` phải là `new stdClass()`, không phải `[]` (mảng rỗng thành `[]` là sai kiểu).

## 6. Bản mô tả thao tác (`kh_action_manifest`)

```json
{
  "manifest_version": "1.0",
  "actions": [
    {
      "id": "page.detail",
      "title": "Mở chi tiết",
      "label": "Xem chi tiết",
      "description": "Mở trang chi tiết một bản ghi đã tìm thấy. Chỉ dùng id lấy từ kết quả truy vấn.",
      "params": { "$schema": "https://json-schema.org/draft/2020-12/schema", "type": "object",
                  "properties": { "page": { "enum": ["station"], "x-kh-source-tables": { "station": ["T_Station"] } },
                                  "id": { "type": "integer", "minimum": 1 } },
                  "required": ["page", "id"], "additionalProperties": false },
      "requires": { "param": "page", "entitlements": { "station": "Station.View" } },
      "confirm": true
    }
  ]
}
```

- `params` là JSON Schema 2020-12; ai-project kiểm tham số trước khi đưa nút cho người dùng.
- `requires`: một quyền (`"Map.View"`) hoặc quyền theo giá trị tham số; người dùng không có quyền thì không thấy nút.
- `label` (≤ 32 ký tự, tùy chọn): chữ cố định trên nút.
- `x-kh-source-tables` (tùy chọn, trên tham số `enum`): mỗi giá trị hiển thị bảng dữ liệu nào, dạng `{ giá trị: ["T_Bang"] }` (1–20 tên bảng, có thể kèm schema `dbo.`). Mã bản ghi trong nút là khóa chính của bảng gốc trong câu truy vấn, nên ai-project tự chọn giá trị có bảng đó thay vì để AI đoán theo tên trang; nếu người dùng không được mở trang nào có bảng đó thì nút bị bỏ. Nên khai cho mọi tham số chọn trang của thao tác mở chi tiết.
- `confirm: true`: chỉ chạy khi người dùng bấm (trừ khi bạn cho chạy ngay bằng `autoAction`, mục 8).
- Mô tả (`description`) viết cho AI đọc: khi nào dùng, tham số lấy từ đâu.
- **Khi thực hiện, bạn luôn tự kiểm lại** tham số và quyền — ai-project chỉ là bên gợi ý.

## 7. Phạm vi dữ liệu (`kh_data_scope` + `kh_data_scope_mapping`)

Người dùng cấp dưới (phường, chi nhánh, doanh nghiệp…) chỉ được thấy dữ liệu của mình. Bạn gửi phạm vi trong thẻ (`"kh_data_scope": {"region":[12]}`) và khai trong metadata cách mỗi **chiều** đi tới từng bảng:

```json
"kh_data_scope_mapping": {
  "region": {
    "T_Organization": "RegionID",
    "T_Station": "RegionID",
    "T_License": { "via": "T_Organization", "on": "OrganizationID" },
    "T_LicenseDetail": { "via": "T_License", "on": "LicenseID" },
    "T_Cable": "*"
  },
  "unscoped": ["M_Category"]
}
```

| Dạng | Nghĩa |
|---|---|
| `"RegionID"` | cột của chính bảng: `RegionID IN (giá trị)` |
| `{ "via": "T_Organization", "on": "OrganizationID", "key": "OrganizationID" }` | `OrganizationID IN (SELECT key FROM T_Organization <đã lọc theo cùng chiều>)`; `key` mặc định = `on`; nối tối đa 4 bước |
| `"*"` | bảng không giới hạn theo chiều này |
| `unscoped` | bảng danh mục, không bao giờ lọc |

Quy tắc ai-project áp **bắt buộc**, không dựa vào AI:
- Mỗi câu SQL AI tạo ra được viết lại để mọi bảng có ánh xạ chỉ còn các dòng trong phạm vi (cả đếm, tổng, nối bảng, truy vấn con), rồi mới chạy. Câu nào không viết lại được an toàn thì bị từ chối.
- Bảng không có ánh xạ cho một chiều đang giới hạn → **không đọc được** (đóng khi thiếu).
- Client đã khai ánh xạ → người dùng của client chỉ thấy các bảng có tên trong ánh xạ, kể cả người dùng không giới hạn (`{}`).
- Thẻ có chiều mà client chưa khai ánh xạ → người dùng đó **không đọc dữ liệu** (chỉ trò chuyện và nút thao tác).
- `kh_entitlement_tables` bỏ bảng người dùng không có quyền xem; `kh_hidden_columns` bỏ cột.
- Tên bảng, tên cột trong ánh xạ: chữ, số, gạch dưới (có thể kèm `dbo.`).

Nên lấy ánh xạ từ đúng điều kiện lọc mà ứng dụng của bạn đang dùng (RFTPMS: `GetHierarchyFilter` trong các repository, xuất ở `GET /AiChat/Admin/Export`).

## 7a. Skill của trợ lý (`kh_skills`)

Skill là đoạn hướng dẫn ngắn để trợ lý hiểu cách nói và thao tác của hệ thống bạn — từ ngữ riêng, cách trình bày câu trả lời, thao tác nào hợp với yêu cầu nào — **mà không phải sửa code** ở ai-project hay ở hệ thống bạn. Quản trị ai-project sửa trên trang **Tích hợp hệ thống** (nút skill), có hiệu lực ngay ở câu hỏi kế tiếp.

```json
"kh_skills": [
  { "id": "map-layers", "name": "Lọc lớp bản đồ", "applies_to": ["actions"],
    "when": { "always": true }, "requires_actions": ["map.filterBts"],
    "instructions": "Khi người dùng muốn xem một nhóm trạm trên bản đồ, dùng map.filterBts với giá trị lọc đúng chữ người dùng nói." },
  { "id": "due-soon", "name": "Sắp hết hạn", "applies_to": ["answer"],
    "when": { "keywords": ["sắp hết hạn", "hết hạn"] },
    "instructions": "Nêu rõ khoảng ngày được tính là sắp hết hạn." }
]
```

| Trường | Ý nghĩa |
|---|---|
| `applies_to` | `answer`: đưa vào lời nhắc trả lời (cả bước hiểu câu hỏi dữ liệu); `actions`: đưa vào bước chọn nút thao tác. Mặc định cả hai |
| `when.always` | luôn nạp |
| `when.paths` | nạp khi trang đang mở (`getContext().page.path`) bắt đầu bằng một đường dẫn, ví dụ `/Map` |
| `when.keywords` | nạp khi câu hỏi chứa một từ khóa (không phân biệt hoa thường, dấu: "het han" khớp "hết hạn") |
| `requires_actions` | chỉ nạp khi người dùng được dùng ít nhất một thao tác này |
| `instructions` | ≤ 2.000 ký tự; mỗi câu hỏi nạp tối đa 5 skill mỗi đích |
| `enabled` | `false` để tắt mà không xóa |

Skill **chỉ định hướng cách nói và cách chọn**. Nó không cấp quyền, không đổi phạm vi dữ liệu, không thay việc kiểm tham số hay kiểm quyền khi bấm nút — các việc đó luôn làm trong code. Mỗi câu trả lời ghi lại skill đã dùng (nhật ký chat, mục `skills`) để đối chiếu. Hướng dẫn dùng cho mọi câu hỏi (giọng, cách xưng hô) đặt ở `kh_persona.instructions`.

## 8. Nhúng SDK

```html
<script src="<AI>/sdk/v1/knowledgehub.js" async onload="initAi()"></script>
<script>
function initAi() {
  KnowledgeHub.init({
    clientId: 'myhost',
    getAssertion: async () => {
      const r = await fetch('/ai/assertion', { method: 'POST', headers: { 'X-Requested-With': 'XMLHttpRequest' }, credentials: 'same-origin' });
      if (!r.ok) throw new Error('Không lấy được thẻ');
      return (await r.json()).assertion;
    },
    onAction: async ({ id, params, auditId }) => {
      const r = await fetch('/ai/action', { method: 'POST', headers: { 'Content-Type': 'application/json', 'X-Requested-With': 'XMLHttpRequest' }, body: JSON.stringify({ id, params }) });
      const result = await r.json();               // máy chủ của bạn kiểm quyền và dựng URL nội bộ
      if (result.status === 'ok') location.href = result.url;
      return { status: result.status };            // 'ok' | 'forbidden' | 'invalid' | 'failed' | 'cancelled'
    },
    getContext: () => ({ page: { title: document.title, path: location.pathname }, actions: [] }),
    autoAction: ({ id }) => false,                 // true = chạy thao tác này ngay không cần bấm (chỉ thao tác đổi cách xem trang đang mở)
    sessionKey: '<mã của lần đăng nhập này>',     // đổi mỗi lần người dùng đăng nhập (xem dưới)
    title: 'Trợ lý AI', position: 'right', theme: 'auto'
  });
}
</script>
```

- `/sdk/v1/` luôn là bản v1 mới nhất. Khi phát hành sẽ có bản cố định `/sdk/v1.x.y/knowledgehub.js` kèm mã băm SRI — hệ thống cơ quan nhà nước nên dùng bản cố định: `<script src="…/v1.x.y/knowledgehub.js" integrity="sha384-…" crossorigin="anonymous">`. Tự tính mã: `openssl dgst -sha384 -binary knowledgehub.js | openssl base64 -A`.
- Thay đổi không tương thích sẽ ra `/sdk/v2/`; v1 giữ tối thiểu 6 tháng.
- SDK giữ thẻ truy cập trong bộ nhớ (không `localStorage`), tự lấy thẻ mới, gửi `traceparent` ở mỗi lời gọi.
- Hội thoại của một tab được giữ khi người dùng chuyển trang (sessionStorage), tới khi bấm "cuộc trò chuyện mới", đổi người dùng, hoặc `sessionKey` đổi. Truyền `sessionKey` là một chuỗi mờ (≤ 200 ký tự) đổi ở mỗi lần đăng nhập, ví dụ băm của một mã ngẫu nhiên lưu trong phiên đăng nhập; đăng xuất rồi đăng nhập lại, hoặc hết phiên rồi đăng nhập lại, thì hội thoại cũ không hiện lại. Không truyền thì hội thoại chỉ mất khi đổi người dùng.
- `KnowledgeHub.open() / close() / destroy()`, `KnowledgeHub.on('ready' | 'error', fn)`.
- Nút chat nằm cách đáy 22px (màn hình hẹp 12px). Trang cần chừa góc đó cho nội dung riêng (ví dụ chú thích bản đồ) thì đặt biến CSS `--kh-launcher-bottom` trên `<html>`, ví dụ `document.documentElement.style.setProperty('--kh-launcher-bottom', '200px')`; khung chat tự thấp lại để không tràn khỏi màn hình.
- CSP của trang bạn cần cho phép `<AI>` ở `script-src`, `connect-src` và `font-src` (và `frame-src` nếu dùng chế độ khung). Thiếu `font-src` thì khung chat vẫn chạy, chỉ dùng phông của máy thay cho Inter.

Gọi API trực tiếp (không dùng SDK): xem OpenAPI. `POST /api/v1/integrations/chat` nhận `{ question, sessionId?, history?, stream?, context? }`; với `stream: true` trả `text/event-stream` (sự kiện `progress`, `answer_start`, `answer_delta`, `answer_reset`, `answer_complete`, `result`, `error`). Câu trả lời có `actions[]` và `auditId`; lượt bấm báo về `POST /api/v1/integrations/events` dạng CloudEvents `kh.action.executed` với `subject = auditId`.

## 9. Lỗi

| Nơi | Dạng | Mã thường gặp |
|---|---|---|
| `/integrations/oauth/token` | `{ "error", "error_description" }` (RFC 6749) | `invalid_request`, `invalid_client` (401: client lạ/tắt), `invalid_grant` (chữ ký, hạn, `aud`, `jti` dùng lại, thiếu `kh_data_scope`), `unsupported_grant_type`, `invalid_scope`, `unauthorized_client` (Origin lạ), `temporarily_unavailable` (429 + `Retry-After`) |
| API | `application/problem+json` (RFC 9457) | 401 + `WWW-Authenticate: Bearer error="invalid_token"`; 403 `insufficient_scope` hoặc Origin lạ; 429 + `Retry-After`; 502 AI không phản hồi |

Lỗi trả ra ngoài chỉ có mã chuẩn và mô tả chung; chi tiết nằm ở nhật ký ai-project, tra theo `traceId` (cùng trace-id của `traceparent`).

## 10. Bộ kiểm tra tuân thủ

Chạy với **client phát triển** và khóa thử của nó (không tốn lượt AI):

```bash
node kh-conformance.mjs --server http://localhost:5500 --client myhost-dev \
     --key ./dev-private.pem --kid <kid> --alg RS256 --origin http://localhost:8080
```

Tệp ở `docs/integration/conformance/kh-conformance.mjs` (Node.js ≥ 18, không cần thư viện; trong ai-project: `npm run integration:conformance -- --server … --client …`). Kiểm: metadata RFC 8414, JWKS, cấp thẻ đúng (`typ at+jwt`, chữ ký, `no-store`), 12 trường hợp thẻ sai phải bị từ chối đúng mã, Origin lạ, lỗi Bearer/Problem Details, OpenAPI. Bộ gửi khoảng 12 thẻ sai — dưới ngưỡng chặn IP mặc định (50 lần / 5 phút).

## 11. Hạn mức

Mặc định đặt bằng biến môi trường của ai-project, từng client ghi đè bằng `kh_limits`; `0` = không giới hạn.

| `kh_limits` | Biến môi trường | Mặc định |
|---|---|---|
| `per_user_per_minute` | `INTEGRATION_LIMIT_USER_PER_MINUTE` | 120 câu |
| `per_user_per_day` | `INTEGRATION_LIMIT_USER_PER_DAY` | 5.000 câu |
| `per_ip_per_minute` | `INTEGRATION_LIMIT_IP_PER_MINUTE` | 600 lời gọi |
| `per_client_per_minute` | `INTEGRATION_LIMIT_CLIENT_PER_MINUTE` | 3.000 lời gọi |
| `token_per_user_per_minute` | `INTEGRATION_LIMIT_TOKEN_PER_USER_PER_MINUTE` | 60 lần cấp thẻ |
| `max_question_chars` | `INTEGRATION_MAX_QUESTION_CHARS` | 4.000 ký tự |
| `max_history` | `INTEGRATION_MAX_HISTORY` | 20 lượt |
| `max_rows` | `INTEGRATION_MAX_ROWS` | 100 dòng (cũng là số dòng tối đa của `table` để phân trang) |
| `access_token_ttl_seconds` | `INTEGRATION_ACCESS_TOKEN_TTL_SECONDS` | 900 giây (tối đa 3.600) |

Bảng trong câu trả lời chỉ hiện 10 dòng đầu ("Hiển thị 10/47 kết quả."). Khi đó phản hồi `/chat` có thêm `table` = `{ columns, rows, total, pageSize }`: toàn bộ dòng của chính bảng đó (cùng cột, không có cột mã nội bộ, cùng chữ hiển thị), tối đa `max_rows` dòng; widget của SDK tự hiện thanh chuyển trang. Muốn người dùng xem nhiều hơn thì tăng `max_rows`.

Giới hạn cứng (không đổi được): thẻ xác nhận sống ≤ 300 giây, thân `/oauth/token` ≤ 16 KB, thân API ≤ 64 KB, chỉ RS256/ES256.

## 12. Danh sách kiểm tra bảo mật trước khi bật

- [ ] Đường ký thẻ chỉ cho người đã đăng nhập, chống CSRF, `no-store`; người dùng bị khóa không được ký.
- [ ] Khóa riêng không nằm trong mã nguồn/cấu hình thường; có quy trình đổi khóa.
- [ ] `kh_data_scope` tính từ đúng quy tắc phân quyền dữ liệu của bạn; tài khoản cấp dưới thiếu phạm vi thì **không ký** (đừng trả `{}`).
- [ ] `onAction` ở máy chủ: kiểm thao tác có trong bản mô tả, kiểm tham số, kiểm quyền, chỉ dựng URL nội bộ từ giá trị đã kiểm.
- [ ] `kh_allowed_origins` đúng origin; trang dùng HTTPS; cookie đăng nhập có cờ Secure.
- [ ] Dùng SDK bản cố định + SRI; CSP cho phép đúng `<AI>`.
- [ ] Bộ kiểm tra tuân thủ đạt với client phát triển.
- [ ] Đã thử người dùng ở mỗi cấp phạm vi: không thấy dữ liệu ngoài phạm vi.
- [ ] Tắt ai-project → trang của bạn vẫn chạy bình thường (SDK nạp `async`).

Đối chiếu thêm: OWASP ASVS 4.0 mức 2 (V2, V3, V4, V5, V7, V13, V14).
