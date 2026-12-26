import { useEffect, useState, type ReactNode } from 'react';

/** Готовый текст и его копирование; без буфера обмена (страница открыта по http) текст выделяют сами. */
export function Copyable({ label, text, button, children }: { label: string; text: string; button: string; children?: ReactNode }) {
  const [result, setResult] = useState('');
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      setResult('Copied.');
    } catch {
      setResult('Could not copy: select the text and copy it yourself.');
    }
  };
  useEffect(() => setResult(''), [text]);
  return (
    <>
      <pre className="log" aria-label={label}>
        {text}
      </pre>
      {children && <p className="hint">{children}</p>}
      <div className="form-actions">
        <button type="button" onClick={() => void copy()}>
          {button}
        </button>
        <span className="hint" role="status">
          {result}
        </span>
      </div>
    </>
  );
}
