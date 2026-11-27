import { isEnabled } from './flags';
export const pages = ['Home', 'Performance', 'Models', 'Tests', 'Analysis', 'History', 'Settings'] as const;
export type Page = typeof pages[number];
export type Route = { page: Page; view?: string };
export const testViews = ['Quick Benchmark', ...(isEnabled('advanced_experiments') ? ['Advanced Experiments'] : []), ...(isEnabled('llama_bench') ? ['llama-bench'] : [])];
export const analysisViews = ['Overview', 'Kernels', 'Memory', ...(isEnabled('attention_analysis') ? ['Attention'] : []), 'Profiler Sessions'];
export const historyViews = ['Benchmark runs', ...(isEnabled('advanced_experiments') ? ['Experiments'] : []), 'Profiling', ...(isEnabled('llama_bench') ? ['llama-bench'] : [])];
const slug = (v: string) => v.toLowerCase().replaceAll(' ', '-');
export function readRoute(hash: string): Route {
  let path: string;
  try { path = decodeURIComponent(hash.replace(/^#\/?/, '')); } catch { return { page: 'Home' }; }
  let [name = '', view]: (string | undefined)[] = path.split('/');
  // Legacy aliases resolve through the same view list, so a flagged-off view falls back to the first one.
  const aliases: Record<string, [string, string?]> = { overview:['home'], hardware:['performance'], benchmark:['tests','quick-benchmark'], experiments:['tests','advanced-experiments'], profiler:['analysis','overview'] };
  const alias = aliases[name.toLowerCase()];
  if (alias) [name, view] = alias;
  const page = pages.find(p => p.toLowerCase() === name.toLowerCase()) ?? 'Home';
  const choices = page === 'Tests' ? testViews : page === 'Analysis' ? analysisViews : page === 'History' ? historyViews : [];
  return { page, ...(choices.length ? { view: choices.find(v => slug(v) === view?.toLowerCase()) ?? choices[0] } : {}) };
}
export function routeHash(page: Page, view?: string) { return '#/' + page.toLowerCase() + (view ? '/' + slug(view) : ''); }
