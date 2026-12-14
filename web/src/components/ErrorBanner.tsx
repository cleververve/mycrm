export function ErrorBanner({ error }: { error: Error | string | null }) {
  if (!error) return null;
  return (
    <div className="error-banner" role="alert">
      {typeof error === 'string' ? error : error.message}
    </div>
  );
}
