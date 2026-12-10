import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';

export const originalPersonaId = 'dafeiyu-original';
export const originalPersonaName = '鲸鱼娘';

const sha = value => createHash('sha256').update(value).digest('hex');

// Known historical factory default persona body digests (trimmed & raw):
// - vendor/persona-reference/persona.md (legacy upstream rough persona)
// - previous docs/whale-girl-persona.md editions (containing 大肥鱼 / 主人)
// - v1.5.0 gentle whale-girl default persona (raw & trimmed)
// - P0 consensus whale-girl default persona at main@427158d (raw & trimmed)
export const legacyDefaultPersonaHashes = new Set([
  '82f23bcba2e7c0879c5458fd1410b3d3e707764de5bd3c4a0283d5fecd94bc12',
  '76e03b9180627f187b840c212fdf5a7d50ddd30851c7a1942819afb3d4146976',
  'cf0c4b0bbd19674a76dffcccb12b8bfcbe615e5d2a10af64f0ae8f6b0ca0525a',
  'd933c52486a7c028c0e4a2ad09728ff0459e0d5068f445364c88472d3f68293f',
  'f8ecf5f43871c6675255e0f2c51bc7bbcc0268054c3cb4cf311007cc9eb0fcb0',
  'c4d9375b4e853f57aa7e9769fad408223d5dfaca9a12a498a6e3259dec109c16',
  '4c14ce92982626517eed24dcd4166ba7b161801a7cb373027eac19a0b359618b',
  '0b16f44c2bda52d8968ea7e6ce1d3ad879882270b9a41cfbec166e7543c5c23d',
  '534d8591243f6e4107897b4ccf1c12ce47cc674cff8235039739506bca541e9f',
  'a2570b76a5635b98388d4b2b2313bdb0948c4b4a1a95b43606bbe8c9360518dc',
]);

export function isLegacyDefaultPersonaBody(body) {
  if (typeof body !== 'string' || !body.trim()) return false;
  return legacyDefaultPersonaHashes.has(sha(body)) || legacyDefaultPersonaHashes.has(sha(body.trim()));
}

export function defaultWhaleGirlPersona() {
  const raw = readFileSync(new URL('./assets/whale-girl-persona.md', import.meta.url), 'utf8');
  return { id: originalPersonaId, name: originalPersonaName, tags: ['原始'], body: raw.trim() };
}
