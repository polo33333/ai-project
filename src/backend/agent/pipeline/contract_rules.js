'use strict';

// The contract rules without the lines about prompt sections this
// request does not carry. A rule about WORKFLOWS cannot apply when no WORKFLOWS are listed, so
// leaving it out changes nothing the model can choose. Each line is kept, dropped or moved as a
// whole; no wording changes.
//
// Measured on RFTPMS (oracle B6R, 23 questions, 20/12/2026): every request carries LIBRARY,
// 18 carry RULE lines, none carries WORKFLOWS, PENDING, METRICS or PREVIOUS. A first question
// therefore drops the workflow and previous-turn lines (about 700 of 2 900 tokens).
//
// The METRICS line is always sent. Live B6R 20/12 without it: Gemini put invented metric ids in
// measures 3 times out of 24 (V2_METRIC_UNKNOWN, one repair each), because plan_query offers a
// metric field and that line is also what says a metric is only used when METRICS lists one.
//
// The lines always sent stay first and in their order, so the opening of the prompt is the same
// for every request (provider caches); the conditional lines that apply follow, in pack order.
// A line this file does not name is always sent: an edit of the pack can only add text here.

const CONDITIONAL = [
  // [start of the rule line, the request carries what it is about]
  ['- A RULE line under a table', text => /\n {2}RULE /.test(text)],
  ['- kind=workflow when one of WORKFLOWS', text => text.includes('\nWORKFLOWS: ')],
  ['- PENDING lists a workflow', text => text.includes('\nPENDING: ')],
  ['- When the answer is already in rows shown in PREVIOUS', hasPrevious],
  ['- Otherwise rows of a previous result', hasPrevious],
  ['- A PREVIOUS turn with "workflow"', text => hasPrevious(text) && text.includes('"workflow"')],
  ['- A question may return to an older turn in PREVIOUS', hasPrevious],
  ['- Follow-up (PREVIOUS is given', hasPrevious]
];

function hasPrevious(text) { return /\nPREVIOUS(?: \(oldest first\))?: /.test(text); }

// rules: the pack's contract_rules; request: the user message of the contract call.
function select(rules, request) {
  const text = `\n${String(request || '')}`;
  const always = [], conditional = [], dropped = [];
  for (const line of String(rules).split('\n')) {
    const entry = CONDITIONAL.find(([start]) => line.startsWith(start));
    if (!entry) always.push(line);
    else if (entry[1](text)) conditional.push(line);
    else dropped.push(entry[0]);
  }
  return { text: [...always, ...conditional].join('\n'), dropped };
}

module.exports = { select, CONDITIONAL };
