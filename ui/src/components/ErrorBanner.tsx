export function ErrorBanner({ error }: { error: Error | null }) {
  if (!error) return null;

  return (
    <div className="rounded-lg border border-red-800 bg-red-950 p-4 text-sm text-red-300">
      {error.message}
    </div>
  );
}
