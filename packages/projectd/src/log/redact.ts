// Debug-level attribute values: truncated to 200 chars with secret-shaped substrings masked (04 §7.2). The full
// secret-shape filter of memory writes (D37, 03 §6.3) is stricter; this one only keeps keys out of log files.

export const DEBUG_MAX_CHARS = 200;

const SECRET_SHAPES: readonly RegExp[] = [
  /\bsk-[A-Za-z0-9_-]{16,}/g, // OpenAI/Anthropic-style API keys
  /\b(?:ghp|gho|ghu|ghs|ghr|github_pat)_[A-Za-z0-9_]{20,}/g, // GitHub tokens
  /\bAKIA[0-9A-Z]{16}\b/g, // AWS access key ids
  /\bxox[abprs]-[A-Za-z0-9-]{10,}/g, // Slack tokens
  /\beyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}/g, // JWTs
  /\b(?:bearer|token|password|passwd|secret|api[_-]?key)\s*[:=]\s*\S+/gi,
  /-----BEGIN [A-Z ]*PRIVATE KEY-----/g,
];

export function maskSecrets(text: string): string {
  return SECRET_SHAPES.reduce((s, re) => s.replace(re, "[secret]"), text);
}

export function debugValue(text: string): string {
  const masked = maskSecrets(text);
  return masked.length <= DEBUG_MAX_CHARS ? masked : `${masked.slice(0, DEBUG_MAX_CHARS)}…`;
}
