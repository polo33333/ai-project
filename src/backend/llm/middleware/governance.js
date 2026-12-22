'use strict';

// 04 §9 steps 1–2: refresh the request's governance for this model and check that the data
// already read may go to it (MODEL_DESTINATION_DENIED, sources limited to local AI). The same
// call dispatchUnchecked makes today.
const LOCAL_URL = /^https?:\/\/(?:localhost|127\.0\.0\.1|\[::1\])(?::|\/|$)/i;

module.exports = async function governance(req, next) {
  await require('../../governance/context').refresh(req.provider.id, LOCAL_URL.test(req.provider.baseUrl || ''));
  return next(req);
};
