'use strict';

// 04 §9 step 4: account and model token limits set by the administrator, checked before the
// call and counted after it. Providers that report no usage are counted by a size estimate so
// they cannot pass a limit. Same logic as dispatchChecked.
module.exports = async function quota(req, next) {
  const usage = require('../../services/ai_usage_service'), accountId = usage.currentAccountId();
  await usage.service.check({ accountId, provider: req.provider, admitted: require('../../governance/context').current()?.aiUsageAdmitted });
  const result = await next(req);
  const reported = Number(result?.usage?.totalTokens);
  const tokens = Number.isFinite(reported) && reported > 0 ? reported
    : Math.ceil((JSON.stringify(req.messages || []).length + String(result?.content || '').length) / 3);
  await usage.service.record({ accountId, providerId: req.provider.id, tokens })
    .catch(error => console.error('[AI usage] Không ghi được mức sử dụng:', error.message));
  return result;
};
