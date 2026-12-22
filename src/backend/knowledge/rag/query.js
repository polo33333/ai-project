'use strict';

// RAG step 1, question understanding: the words that address the library are
// removed, a document named by its file name becomes the scope, and a
// follow-up stays inside the documents of the previous answer. Deterministic.
const normalize = require('../../utils/lexical_normalize');
const documentConversation = require('../../memory/document_conversation');

const key = value => normalize(value).replace(/[^a-z0-9]/g, '');
const COMMAND = /^(?:hay |vui long )?(?:(?:tim kiem|tim|tra cuu|hoi|doc|xem) )?(?:(?:trong|o|tu|tren|theo|dua (?:tren|vao)) )?(?:kho tri thuc|kho tai lieu|thu vien(?: tai lieu)?)$/;
const EDGE_PUNCTUATION = /^[\s:,;.\-–—]+|[\s:,;.\-–—]+$/g;

// "kho tri thức: …", "tìm trong kho tri thức …", "Dựa trên kho tài liệu, …".
function stripCommand(question) {
  const text = String(question || '').trim();
  const words = text.split(/\s+/);
  for (let count = Math.min(8, words.length - 1); count > 0; count--) {
    const head = normalize(words.slice(0, count).join(' ')).replace(EDGE_PUNCTUATION, '');
    if (COMMAND.test(head)) return words.slice(count).join(' ').replace(EDGE_PUNCTUATION, '');
  }
  return text;
}

const stem = title => String(title || '').replace(/\.[a-z0-9]{2,5}$/i, '');
const escape = value => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

function namedDocuments(question, documents) {
  const text = key(question);
  return documents.filter(document => key(stem(document.title)).length >= 6 && text.includes(key(stem(document.title))));
}

// The question is about a document as a whole (summary, outline, comparison), so the
// best few passages are the wrong evidence: the answer needs passages from all of it.
const WHOLE = /\b(?:tom tat|tom luoc|tong quan|tong hop|khai quat|noi dung chinh|y chinh|diem chinh|muc luc|dan y|bo cuc|so sanh|doi chieu|khac nhau|khac biet|giong nhau|toan bo|ca tai lieu|gom nhung (?:gi|phan|muc|noi dung|chuong)|co nhung (?:phan|muc|chuong|noi dung) (?:nao|gi)|noi ve (?:gi|cai gi|van de gi)|ve (?:noi dung|van de) gi)\b/;
// "phase 4 … gồm những gì", "mục 3 nói về gì": a numbered part is one passage's
// subject, so the question is about that part, not the whole document.
const NUMBERED_PART = /\b(?:phase|giai doan|muc|chuong|phan|buoc|dieu|khoan|phu luc|section|part|chapter)\s+(?:\d+(?:\.\d+)*|[ivx]{1,4})\b/;
const wantsWhole = question => { const text = normalize(question); return WHOLE.test(text) && !NUMBERED_PART.test(text); };

// "Hai kế hoạch…", "các tài liệu…", "so sánh…", "… trong X và trong Y": the answer needs
// passages from several documents, so one document must not fill every slot.
const MULTI = /\b(?:cac tai lieu|nhung tai lieu|hai (?:tai lieu|ke hoach|van ban|file)|ca hai|moi tai lieu|tung tai lieu|so sanh|doi chieu|khac nhau|giong nhau|khac biet)\b|\bva (?:trong|o|theo|cua) /;
const spansDocuments = question => MULTI.test(normalize(question));

// "Thư viện có những tài liệu nào?", "liệt kê tài liệu", "kho tri thức gồm gì": a question
// about the library itself. Only when nothing else follows ("tài liệu nào nói về X" is a
// passage search).
const LIBRARY_LIST = new RegExp('^(?:cho (?:minh|toi|em) (?:biet|xem) )?(?:'
  + '(?:liet ke|danh sach|ke ten) (?:cac |nhung |toan bo |tat ca )?(?:tai lieu|file|van ban)(?: (?:hien )?co)?'
  + '|(?:(?:thu vien|kho (?:tri thuc|tai lieu))(?: tai lieu)? )?(?:dang |hien )?(?:co|gom|chua) (?:nhung |cac |bao nhieu |may )?(?:tai lieu|file|van ban)(?: (?:gi|nao))?'
  + '|(?:thu vien|kho (?:tri thuc|tai lieu))(?: tai lieu)? (?:co|gom|chua) (?:nhung )?(?:gi|noi dung gi)'
  + ')(?: (?:trong|o|tren) (?:thu vien|kho (?:tri thuc|tai lieu)))?(?: (?:hien nay|hien tai|vay|a|ha|khong|the))*$');
const listsLibrary = question => LIBRARY_LIST.test(normalize(question).replace(/[^a-z0-9 ]+/g, ' ').replace(/\s+/g, ' ').trim());

function understand({ question, previous = null, documents = [] }) {
  const original = String(question || '').trim();
  if (listsLibrary(original)) return { searchQuery: original, documentIds: [], method: 'library_list', stripped: false, whole: false, library: true };
  const cleaned = stripCommand(original);
  const stripped = cleaned !== original;
  const named = namedDocuments(cleaned, documents);
  if (named.length) {
    // The file name chooses the document; what is left of the question chooses the passage.
    const rest = named.reduce((text, document) => text.replace(new RegExp(`${escape(document.title)}|${escape(stem(document.title))}`, 'giu'), ' '), cleaned)
      .replace(/\s+/g, ' ').replace(EDGE_PUNCTUATION, '');
    return { searchQuery: key(rest).length >= 4 ? rest : named.map(document => stem(document.title).replace(/[_-]+/g, ' ')).join(' '),
      documentIds: named.map(document => String(document.id)), method: 'file_name', stripped, whole: wantsWhole(cleaned), multi: named.length > 1 || spansDocuments(cleaned) };
  }
  const available = new Set(documents.map(document => String(document.id)));
  const previousIds = [...new Set((previous?.documentIds || []).map(String))].filter(id => available.has(id));
  if (previousIds.length && documentConversation.isContextual(cleaned)) {
    return { searchQuery: cleaned, documentIds: previousIds, method: 'followup_scope', stripped, whole: wantsWhole(cleaned), multi: previousIds.length > 1 && spansDocuments(cleaned) };
  }
  return { searchQuery: cleaned, documentIds: [], method: stripped ? 'command_stripped' : 'original', stripped, whole: wantsWhole(cleaned), multi: spansDocuments(cleaned) };
}

module.exports = { understand, stripCommand, namedDocuments, wantsWhole, listsLibrary, spansDocuments };
