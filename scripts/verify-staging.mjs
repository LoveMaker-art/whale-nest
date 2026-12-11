import { resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { runStagingPreflight } from '../src/staging-preflight.mjs';

function parseArgs(argv) {
  const params = {};
  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i];
    if (arg === '--cloned') params.cloned = true;
    else if (arg === '--skip-http') params.skipHttp = true;
    else if (arg === '--expect-version') params.expectVersion = argv[++i];
    else if (arg === '--instance') params.instancePath = resolve(argv[++i]);
    else if (arg === '--connect-bin') params.connectBin = resolve(argv[++i]);
    else if (arg === '--connect-config') params.connectConfigPath = resolve(argv[++i]);
    else if (arg === '--official-plugins-dir') {
      params.officialPluginsDirs ??= [];
      params.officialPluginsDirs.push(resolve(argv[++i]));
    } else if (arg === '--persona') params.personaPath = resolve(argv[++i]);
    else if (arg === '--greeting') params.greetingPath = resolve(argv[++i]);
    else if (arg === '--supervisord-dir') params.supervisordDir = resolve(argv[++i]);
    else throw new Error(`Unknown option: ${arg}`);
  }
  return params;
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    const params = parseArgs(process.argv.slice(2));
    const report = await runStagingPreflight(params);
    console.log(JSON.stringify(report, null, 2));
    process.exitCode = report.ok ? 0 : 1;
  } catch (error) {
    console.log(JSON.stringify({ ok: false, error: error?.message ?? String(error) }, null, 2));
    process.exitCode = 1;
  }
}
