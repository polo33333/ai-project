'use strict';
// OAuth 2.0 Authorization Server Metadata (RFC 8414).
const config = require('./config');

function metadata() {
  const issuer = config.issuer();
  if (!issuer) return null;
  return {
    issuer,
    token_endpoint: config.tokenEndpoint(),
    jwks_uri: `${config.publicBase()}${config.JWKS_PATH}`,
    scopes_supported: config.SCOPES,
    // No authorization endpoint: users sign in at the host system (RFC 7523 grant only).
    response_types_supported: [],
    grant_types_supported: [config.JWT_BEARER],
    token_endpoint_auth_methods_supported: ['none'],
    kh_assertion_signing_alg_values_supported: config.ASSERTION_ALGS,
    kh_assertion_max_lifetime: config.MAX_ASSERTION_LIFETIME,
    kh_api_base: config.apiAudience(),
    // OpenAPI 3.1 of the API; its description links the integration guide.
    service_documentation: `${config.publicBase()}/api/v1/integrations/openapi.json`
  };
}

module.exports = { metadata };
