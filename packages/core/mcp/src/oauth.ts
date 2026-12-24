/**
 * OAuth 2.1 PKCE skeleton (adapted from tools/connectors/mcp_oauth.py + tools/mcp/auth/).
 * Generates the code_verifier / S256 code_challenge; the full interactive authorization flow lives in McpService.oauthStart/oauthCallback/oauthPoll.
 */

import { createHash, randomBytes } from 'node:crypto'

/** Generate a 43-char code_verifier (base64url unpadded, 32 random bytes). */
export function generateCodeVerifier(): string {
  return randomBytes(32).toString('base64url')
}

/** S256 code_challenge = base64url(sha256(verifier)). */
export function codeChallengeS256(verifier: string): string {
  return createHash('sha256').update(verifier).digest('base64url')
}

// the full flow lives in McpService: oauthStart (RFC 9728 protected-resource + RFC 8414/OpenID metadata discovery,
// dynamic client registration, PKCE S256) → oauthCallback (fills back code/state) → oauthPoll (exchange code+verifier
// for a token, persist to ~/.deapth/mcp/oauth-tokens.json, inject the Authorization Bearer, probe and register tools);
// on token expiry, ensureFreshToken auto-refreshes with refresh_token.
