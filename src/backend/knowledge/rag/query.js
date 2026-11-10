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
const wantsWhole = question => WHOLE.test(normalize(question));

function understand({ question, previous = null, documents = [] }) {
  const original = String(question || '').trim();
  const cleaned = stripCommand(original);
  const stripped = cleaned !== original;
  const named = namedDocuments(cleaned, documents);
  if (named.length) {
    // The file name chooses the document; what is left of the question chooses the passage.
    const rest = named.reduce((text, document) => text.replace(new RegExp(`${escape(document.title)}|${escape(stem(document.title))}`, 'giu'), ' '), cleaned)
      .replace(/\s+/g, ' ').replace(EDGE_PUNCTUATION, '');
    return { searchQuery: key(rest).length >= 4 ? rest : named.map(document => stem(document.title).replace(/[_-]+/g, ' ')).join(' '),
      documentIds: named.map(document => String(document.id)), method: 'file_name', stripped, whole: wantsWhole(cleaned) };
  }
  const available = new Set(documents.map(document => String(document.id)));
  const previousIds = [...new Set((previous?.documentIds || []).map(String))].filter(id => available.has(id));
  if (previousIds.length && documentConversation.isContextual(cleaned)) {
    return { searchQuery: cleaned, documentIds: previousIds, method: 'followup_scope', stripped, whole: wantsWhole(cleaned) };
  }
  return { searchQuery: cleaned, documentIds: [], method: stripped ? 'command_stripped' : 'original', stripped, whole: wantsWhole(cleaned) };
}

module.exports = { understand, stripCommand, namedDocuments, wantsWhole };
