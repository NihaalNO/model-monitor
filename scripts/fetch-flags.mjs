// Fetches feature flag states from Flagsmith at build time and writes src/generated/flags.json.
// The app reads that file when it is bundled; it never contacts Flagsmith at runtime.
//
//   FLAGSMITH_ENVIRONMENT_KEY  client-side environment key (Development or Production)
//   FLAGSMITH_API_URL          optional, for self-hosted Flagsmith (default: Flagsmith Edge API)
//
// Without a key, or if the request fails, the existing file (or the built-in defaults) is kept,
// so builds never fail because Flagsmith is unreachable.
import { mkdir, writeFile } from 'node:fs/promises';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const known = ['gpu_monitoring', 'advanced_experiments', 'llama_bench', 'profiler_capture', 'profiler_csv_import', 'performance_findings', 'attention_analysis', 'session_compare', 'history_export'];
const output = resolve(dirname(fileURLToPath(import.meta.url)), '../src/generated/flags.json');
const key = process.env.FLAGSMITH_ENVIRONMENT_KEY?.trim();
const api = (process.env.FLAGSMITH_API_URL?.trim() || 'https://edge.api.flagsmith.com/api/v1/').replace(/\/?$/, '/');

if (!key) {
  console.log('[flags] FLAGSMITH_ENVIRONMENT_KEY not set; keeping existing flag values or defaults.');
  process.exit(0);
}
try {
  const response = await fetch(new URL('flags/', api), { headers: { 'X-Environment-Key': key, Accept: 'application/json' }, signal: AbortSignal.timeout(10000) });
  if (!response.ok) throw new Error(`HTTP ${response.status}`);
  const body = await response.json();
  if (!Array.isArray(body)) throw new Error('unexpected response shape');
  const flags = {};
  for (const entry of body) {
    const name = entry?.feature?.name;
    if (known.includes(name) && typeof entry.enabled === 'boolean') flags[name] = entry.enabled;
  }
  await mkdir(dirname(output), { recursive: true });
  await writeFile(output, JSON.stringify(flags, null, 2) + '\n');
  const off = known.filter(n => flags[n] === false);
  console.log(`[flags] Wrote ${Object.keys(flags).length} flag(s)${off.length ? `; disabled: ${off.join(', ')}` : '; all enabled'}.`);
} catch (error) {
  console.warn(`[flags] Could not fetch flags (${error instanceof Error ? error.message : error}); keeping existing values or defaults.`);
}
