import { Link } from 'react-router-dom';
import { useRuns } from '../api/hooks';
import { RunCard } from './RunCard';

export function Dashboard() {
  const { data: runs, isLoading, error } = useRuns();

  // Treat API errors the same as empty — the user can still create new runs
  const showEmpty = (!runs || runs.length === 0) && !isLoading;

  return (
    <div>
      <div className="flex items-center justify-between">
        <h1 className="text-2xl font-bold text-text-primary">Pipeline Runs</h1>
        <Link
          to="/runs/new"
          className="rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover"
        >
          New Run
        </Link>
      </div>

      {isLoading && (
        <div className="mt-8 space-y-4">
          {[1, 2, 3].map((i) => (
            <div
              key={i}
              className="h-28 animate-pulse rounded-xl border border-border-subtle bg-surface-raised"
            />
          ))}
        </div>
      )}

      {showEmpty && (
        <div className="mt-16 text-center">
          <div className="mx-auto mb-4 flex h-16 w-16 items-center justify-center rounded-full bg-surface-overlay text-2xl text-text-muted">
            ~
          </div>
          <h2 className="text-lg font-medium text-text-primary">No pipeline runs yet</h2>
          <p className="mt-1 text-sm text-text-secondary">
            Start a new run to see the SDLC pipeline in action.
          </p>
          <Link
            to="/runs/new"
            className="mt-4 inline-block rounded-lg bg-accent px-4 py-2 text-sm font-medium text-white hover:bg-accent-hover"
          >
            Start your first run
          </Link>
          {error && (
            <p className="mt-6 text-xs text-text-muted">
              API connection issue: {error.message}
            </p>
          )}
        </div>
      )}

      {runs && runs.length > 0 && (
        <div className="mt-6 grid gap-4">
          {runs.map((run) => (
            <RunCard key={`${run.ticketId}-${run.workingDir}`} run={run} />
          ))}
        </div>
      )}
    </div>
  );
}
