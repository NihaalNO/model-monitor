import type { Finding } from '../analysis';

/** Renders findings with their evidence, method, confidence and limits. */
export function FindingList({ findings, empty }: { findings: Finding[]; empty: string }) {
  if (!findings.length) return <p className="finding-empty">{empty}</p>;
  return <div className="finding-list">{findings.map(f => <article className="finding" key={f.id + f.title}>
    <header><h3>{f.title}</h3><span className="tag">{f.kind === 'estimated' ? 'Estimated' : 'Measured'} · {f.confidence} confidence</span></header>
    <ul>{f.measurements.map(m => <li key={m}>{m}</li>)}</ul>
    <p><strong>Possible explanation:</strong> {f.explanation}</p>
    <details><summary>Source, method and limitations</summary><dl className="technical-list">
      <div><dt>Source</dt><dd>{f.source}</dd></div>
      <div><dt>Method</dt><dd>{f.method}</dd></div>
      <div><dt>Limitations</dt><dd>{f.limitations}</dd></div>
      <div><dt>Next investigation</dt><dd>{f.next}</dd></div>
    </dl></details>
  </article>)}</div>;
}
