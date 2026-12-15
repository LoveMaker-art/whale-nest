// Sanitize prompt sources before Aurabot's leak-guard fingerprinting so public
// URLs, Bili BV IDs, and structured activity records never poison normal replies
// (especially standalone Bili video URL bubbles), while keeping real system
// prompt, rule, persona, and memory leak detection intact.

const PUBLIC_URL_RE = /https?:\/\/[^\s<>()（）"'`「」【】，。；、\]]+/gi;
const BVID_RE = /\bBV[a-zA-Z0-9]{10}\b/g;

function sanitizeLine(line) {
  const trimmed = String(line ?? '').trim();
  // `activities.context()` appends a JSON array of recent read records
  // (`[{"activityId":...,"title":...,"url":...}]`). Keep the instruction header
  // fingerprinted, but do not treat the JSON data payload itself as secret rules.
  if (trimmed.startsWith('[{"activityId":') && trimmed.endsWith('}]')) return '';
  return String(line ?? '')
    .replace(PUBLIC_URL_RE, '\n')
    .replace(BVID_RE, '\n');
}

export function sanitizePromptSourcesForGuard(sources) {
  if (!Array.isArray(sources)) return [];
  return sources.map((source) => {
    const raw = String(source ?? '');
    if (!raw) return '';
    return raw.split('\n').map(sanitizeLine).join('\n');
  });
}
