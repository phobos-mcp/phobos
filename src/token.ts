const TOKEN_PREFIX = "phb";
const TOKEN_SEPARATOR = "_";

export interface ParsedJoinToken {
  teamId: string;
  secret: string;
}

function bytesToHex(bytes: Uint8Array): string {
  let out = "";
  for (const byte of bytes) {
    out += byte.toString(16).padStart(2, "0");
  }
  return out;
}

function randomHex(byteLength: number): string {
  const bytes = new Uint8Array(byteLength);
  crypto.getRandomValues(bytes);
  return bytesToHex(bytes);
}

/**
 * Generates a short URL-safe random team identifier containing no underscores
 * so it can be unambiguously encoded inside `phb_<teamId>_<secret>`.
 */
export function generateTeamId(): string {
  return randomHex(8);
}

/**
 * Computes a SHA-256 hex digest using the Web Crypto API.
 */
export async function sha256Hex(value: string): Promise<string> {
  const data = new TextEncoder().encode(value);
  const digest = await crypto.subtle.digest("SHA-256", data);
  return bytesToHex(new Uint8Array(digest));
}

/**
 * Creates a join token with the team_id encoded inside it and returns
 * the SHA-256 hash of the secret for durable storage in TeamDO.
 */
export async function createJoinToken(
  teamId: string,
): Promise<{ token: string; secretHash: string }> {
  const secret = randomHex(24);
  const secretHash = await sha256Hex(secret);
  const token = `${TOKEN_PREFIX}${TOKEN_SEPARATOR}${teamId}${TOKEN_SEPARATOR}${secret}`;
  return { token, secretHash };
}

/**
 * Parses `phb_<teamId>_<secret>`. Returns null if malformed.
 */
export function parseJoinToken(token: string): ParsedJoinToken | null {
  const parts = token.trim().split(TOKEN_SEPARATOR);
  if (parts.length !== 3) return null;
  const [prefix, teamId, secret] = parts;
  if (prefix !== TOKEN_PREFIX || !teamId || !secret) return null;
  return { teamId, secret };
}

/**
 * Verifies a plaintext token secret against the stored SHA-256 hex hash
 * using a constant-time comparison.
 */
export async function verifySecret(
  secret: string,
  expectedHash: string,
): Promise<boolean> {
  const actualHash = await sha256Hex(secret);
  if (actualHash.length !== expectedHash.length) return false;

  let diff = 0;
  for (let i = 0; i < actualHash.length; i++) {
    diff |= actualHash.charCodeAt(i) ^ expectedHash.charCodeAt(i);
  }
  return diff === 0;
}
