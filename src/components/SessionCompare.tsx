import { useMemo, useState } from 'react';
import { compareSessions, formatValue } from '../analysis';
import type { AnalysisSession } from '../profiling';


/** Side-by-side comparison of two profiling sessions over shared, same-unit counters only. */
export function SessionCompare({ a, b }: { a: AnalysisSession; b: AnalysisSession }) {
  const [filter, setFilter] = useState('');
  const comparison = useMemo(() => compareSessions(a, b), [a, b]);
  const rows = comparison.rows.filter(r => r.counter.toLowerCase().includes(filter.toLowerCase()));
  const name = (s: AnalysisSession) => `${new Date(s.at).toLocaleString()} · ${s.model || 'model not established'}`;
  return <section className="panel" aria-label="Session comparison">
    <h2>Comparison</h2>
    <p>First: {name(a)}<br/>Second: {name(b)}</p>
    {comparison.warnings.length > 0 && <div className="notice warning" role="status"><strong>These captures are not established as equivalent.</strong><ul>{comparison.warnings.map(w => <li key={w}>{w}</li>)}</ul></div>}
    {!comparison.rows.length ? <p className="empty-inline">The two sessions share no counter with the same normalized unit, so nothing is compared.</p> : <>
      <label>Filter counters<input value={filter} onChange={e => setFilter(e.target.value)}/></label>
      <div className="table-scroll"><table className="run-table"><thead><tr><th>Original counter</th><th>Aggregation</th><th>First</th><th>Second</th><th>Change</th></tr></thead><tbody>{rows.slice(0, 300).map(r => <tr key={r.counter + r.unit}><td>{r.counter}</td><td>{r.unit === '%' || r.unit.endsWith('/s') ? 'Mean per launch' : 'Sum'} · {r.launchesA}/{r.launchesB} launches</td><td>{formatValue(r.a, r.unit)}</td><td>{formatValue(r.b, r.unit)}</td><td>{r.changePercent === null ? 'Not defined' : `${r.changePercent >= 0 ? '+' : ''}${r.changePercent.toFixed(1)}%`}</td></tr>)}</tbody></table></div>
      <p className="hint">Showing {Math.min(rows.length, 300)} of {comparison.rows.length} shared counters. Both captures were instrumented; differences are observations, not controlled measurements.</p>
    </>}
  </section>;
}
