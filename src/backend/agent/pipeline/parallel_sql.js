'use strict';

// Independent queries of one answer (other flows of also[], other breakdown views), checklist
// 5.14. They start together, at most `limit` at a time (the SQL queue keeps its own limits);
// each result is then recorded in the queries' order, exactly as one after another would, so
// traces and answers do not change.

// run(query) → raw execution; record(query, execution) → the recorded result.
async function runIndependent(queries, run, record, { limit = 3, onParallel } = {}) {
  if (queries.length < 2) {
    const results = [];
    for (const query of queries) results.push(await record(query, await run(query)));
    return results;
  }
  const ran = new Array(queries.length);
  let next = 0;
  const worker = async () => {
    while (next < queries.length) {
      const index = next++;
      ran[index] = await Promise.resolve().then(() => run(queries[index])).catch(error => ({ success: false, error: error.message, code: error.code || null }));
    }
  };
  await Promise.all(Array.from({ length: Math.min(limit, queries.length) }, worker));
  onParallel?.(queries.length);
  const results = [];
  for (const [index, query] of queries.entries()) results.push(await record(query, ran[index]));
  return results;
}

module.exports = { runIndependent };
