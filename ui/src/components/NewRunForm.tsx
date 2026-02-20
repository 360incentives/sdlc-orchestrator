import { useState } from 'react';
import { useNavigate } from 'react-router-dom';
import { useCreateRun, useGithubRepos, useJiraProjects, useJiraInitiatives } from '../api/hooks';
import { LAYER_NAMES, LAYER_LABELS } from '../types';
import type { LayerName } from '../types';

export function NewRunForm() {
  const navigate = useNavigate();
  const createRun = useCreateRun();

  // Form state
  const [mode, setMode] = useState<'existing' | 'create'>('existing');
  const [ticketId, setTicketId] = useState('');
  const [jiraProject, setJiraProject] = useState('');
  const [initiativeKey, setInitiativeKey] = useState('');
  const [epicSummary, setEpicSummary] = useState('');
  const [problemDescription, setProblemDescription] = useState('');
  const [technicalDetails, setTechnicalDetails] = useState('');
  const [constraints, setConstraints] = useState('');
  const [githubRepoMode, setGithubRepoMode] = useState<'existing' | 'new'>('existing');
  const [githubRepo, setGithubRepo] = useState('');
  const [newRepoName, setNewRepoName] = useState('');
  const [showAdvanced, setShowAdvanced] = useState(false);
  const [fromLayer, setFromLayer] = useState<LayerName | ''>('');
  const [toLayer, setToLayer] = useState<LayerName | ''>('');

  // Lookups
  const { data: repos, isLoading: reposLoading } = useGithubRepos();
  const { data: projects, isLoading: projectsLoading } = useJiraProjects();
  const { data: initiatives } = useJiraInitiatives(jiraProject);

  async function handleSubmit(e: React.FormEvent) {
    e.preventDefault();
    try {
      // Assemble structured description from individual fields (matches CLI format)
      const sections: string[] = [];
      if (problemDescription.trim()) sections.push(`## Problem\n${problemDescription.trim()}`);
      if (technicalDetails.trim()) sections.push(`## Technical Details\n${technicalDetails.trim()}`);
      if (constraints.trim()) sections.push(`## Constraints & Requirements\n${constraints.trim()}`);
      const assembledDescription = sections.join('\n\n') || undefined;

      const result = await createRun.mutateAsync({
        ticketId: mode === 'existing' ? ticketId : undefined,
        supplementalContext: mode === 'existing' ? assembledDescription : undefined,
        createEpic: mode === 'create' ? true : undefined,
        jiraProject: mode === 'create' ? jiraProject : undefined,
        initiativeKey: mode === 'create' ? initiativeKey : undefined,
        epicSummary: mode === 'create' ? epicSummary : undefined,
        epicDescription: mode === 'create' ? assembledDescription : undefined,
        githubRepoMode,
        githubRepo: githubRepoMode === 'existing' ? githubRepo : undefined,
        newRepoName: githubRepoMode === 'new' ? newRepoName : undefined,
        fromLayer: fromLayer || undefined,
        toLayer: toLayer || undefined,
      });

      // Determine workingDir for navigation - use the repo name
      const repoName =
        githubRepoMode === 'existing'
          ? githubRepo.split('/').pop()
          : newRepoName;
      const workingDir = `/tmp/forge-workspaces/${repoName}`;

      navigate(
        `/runs/${encodeURIComponent(result.ticketId)}?wd=${encodeURIComponent(workingDir)}`,
      );
    } catch {
      // Error is handled by react-query
    }
  }

  const labelClass = 'block text-sm font-medium text-text-secondary mb-1';
  const inputClass =
    'w-full rounded-lg border border-border-subtle bg-surface-overlay px-3 py-2 text-sm text-text-primary placeholder-text-muted focus:border-accent focus:outline-none focus:ring-1 focus:ring-accent';
  const selectClass = inputClass;

  return (
    <div className="mx-auto max-w-2xl">
      <h1 className="text-2xl font-bold text-text-primary">New Pipeline Run</h1>
      <p className="mt-1 text-sm text-text-secondary">
        Configure and start a new SDLC pipeline execution.
      </p>

      <form onSubmit={handleSubmit} className="mt-8 space-y-6">
        {/* Ticket Mode */}
        <div className="rounded-xl border border-border-subtle bg-surface-raised p-6 space-y-4">
          <h2 className="text-base font-semibold text-text-primary">Ticket</h2>

          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => setMode('existing')}
              className={`rounded-lg px-4 py-2 text-sm font-medium ${
                mode === 'existing'
                  ? 'bg-accent-muted text-accent'
                  : 'bg-surface-overlay text-text-secondary hover:bg-surface-overlay/80'
              }`}
            >
              Use Existing Ticket
            </button>
            <button
              type="button"
              onClick={() => setMode('create')}
              className={`rounded-lg px-4 py-2 text-sm font-medium ${
                mode === 'create'
                  ? 'bg-accent-muted text-accent'
                  : 'bg-surface-overlay text-text-secondary hover:bg-surface-overlay/80'
              }`}
            >
              Create New Epic
            </button>
          </div>

          {mode === 'existing' ? (
            <div className="space-y-4">
              <div>
                <label className={labelClass}>Ticket ID</label>
                <input
                  type="text"
                  value={ticketId}
                  onChange={(e) => setTicketId(e.target.value)}
                  placeholder="e.g. ENG-123"
                  required
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>
                  Additional context{' '}
                  <span className="text-text-muted">(optional — supplements the Jira ticket description)</span>
                </label>
                <textarea
                  value={problemDescription}
                  onChange={(e) => setProblemDescription(e.target.value)}
                  placeholder="Problem context, business need, or details not captured in Jira..."
                  rows={3}
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>
                  Key technical details{' '}
                  <span className="text-text-muted">(optional)</span>
                </label>
                <textarea
                  value={technicalDetails}
                  onChange={(e) => setTechnicalDetails(e.target.value)}
                  placeholder="Accounts, services, technologies, environments involved..."
                  rows={3}
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>
                  Constraints or requirements{' '}
                  <span className="text-text-muted">(optional)</span>
                </label>
                <textarea
                  value={constraints}
                  onChange={(e) => setConstraints(e.target.value)}
                  placeholder="Security requirements, deadlines, compatibility needs..."
                  rows={2}
                  className={inputClass}
                />
              </div>
            </div>
          ) : (
            <div className="space-y-4">
              <div>
                <label className={labelClass}>Jira Project</label>
                <select
                  value={jiraProject}
                  onChange={(e) => {
                    setJiraProject(e.target.value);
                    setInitiativeKey('');
                  }}
                  required
                  className={selectClass}
                >
                  <option value="">
                    {projectsLoading ? 'Loading projects...' : 'Select a project'}
                  </option>
                  {projects?.map((p) => (
                    <option key={p.key} value={p.key}>
                      {p.key} - {p.name}
                    </option>
                  ))}
                </select>
              </div>

              <div>
                <label className={labelClass}>Parent Initiative</label>
                <input
                  type="text"
                  value={initiativeKey}
                  onChange={(e) => setInitiativeKey(e.target.value)}
                  placeholder="e.g. PED-1007 or enter custom initiative"
                  required
                  disabled={!jiraProject}
                  list="initiatives-list"
                  className={inputClass}
                />
                <datalist id="initiatives-list">
                  {initiatives?.map((i) => (
                    <option key={i.key} value={i.key}>
                      {i.summary}
                    </option>
                  ))}
                </datalist>
              </div>

              <div>
                <label className={labelClass}>Epic Summary</label>
                <input
                  type="text"
                  value={epicSummary}
                  onChange={(e) => setEpicSummary(e.target.value)}
                  placeholder="Brief description of the epic"
                  required
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>
                  What problem are you trying to solve?
                </label>
                <textarea
                  value={problemDescription}
                  onChange={(e) => setProblemDescription(e.target.value)}
                  placeholder="Describe the problem, business need, or user pain point..."
                  rows={3}
                  required
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>
                  Key technical details
                </label>
                <textarea
                  value={technicalDetails}
                  onChange={(e) => setTechnicalDetails(e.target.value)}
                  placeholder="Accounts, services, technologies, environments involved..."
                  rows={3}
                  className={inputClass}
                />
              </div>

              <div>
                <label className={labelClass}>
                  Constraints or requirements <span className="text-text-muted">(optional)</span>
                </label>
                <textarea
                  value={constraints}
                  onChange={(e) => setConstraints(e.target.value)}
                  placeholder="Security requirements, deadlines, compatibility needs..."
                  rows={2}
                  className={inputClass}
                />
              </div>
            </div>
          )}
        </div>

        {/* GitHub Repo */}
        <div className="rounded-xl border border-border-subtle bg-surface-raised p-6 space-y-4">
          <h2 className="text-base font-semibold text-text-primary">GitHub Repository</h2>

          <div className="flex gap-3">
            <button
              type="button"
              onClick={() => setGithubRepoMode('existing')}
              className={`rounded-lg px-4 py-2 text-sm font-medium ${
                githubRepoMode === 'existing'
                  ? 'bg-accent-muted text-accent'
                  : 'bg-surface-overlay text-text-secondary hover:bg-surface-overlay/80'
              }`}
            >
              Existing Repo
            </button>
            <button
              type="button"
              onClick={() => setGithubRepoMode('new')}
              className={`rounded-lg px-4 py-2 text-sm font-medium ${
                githubRepoMode === 'new'
                  ? 'bg-accent-muted text-accent'
                  : 'bg-surface-overlay text-text-secondary hover:bg-surface-overlay/80'
              }`}
            >
              New Repo
            </button>
          </div>

          {githubRepoMode === 'existing' ? (
            <div>
              <label className={labelClass}>Repository</label>
              <input
                type="text"
                value={githubRepo}
                onChange={(e) => setGithubRepo(e.target.value)}
                placeholder="e.g. 360incentives/my-service or paste URL"
                required
                list="repos-list"
                className={inputClass}
              />
              <datalist id="repos-list">
                {repos?.map((r) => (
                  <option key={r.fullName} value={r.fullName}>
                    {r.isPrivate ? '(private)' : '(public)'}
                  </option>
                ))}
              </datalist>
            </div>
          ) : (
            <div>
              <label className={labelClass}>New Repository Name</label>
              <input
                type="text"
                value={newRepoName}
                onChange={(e) => setNewRepoName(e.target.value)}
                placeholder="my-new-service"
                required
                className={inputClass}
              />
            </div>
          )}
        </div>

        {/* Advanced Options */}
        <div className="rounded-xl border border-border-subtle bg-surface-raised p-6">
          <button
            type="button"
            onClick={() => setShowAdvanced(!showAdvanced)}
            className="flex items-center gap-2 text-sm font-medium text-text-secondary hover:text-text-primary"
          >
            <span className={`transform transition-transform ${showAdvanced ? 'rotate-90' : ''}`}>
              {'\u25B6'}
            </span>
            Advanced Options
          </button>

          {showAdvanced && (
            <div className="mt-4 grid gap-4 sm:grid-cols-2">
              <div>
                <label className={labelClass}>
                  From Layer <span className="text-text-muted">(optional)</span>
                </label>
                <select
                  value={fromLayer}
                  onChange={(e) => setFromLayer(e.target.value as LayerName | '')}
                  className={selectClass}
                >
                  <option value="">Start from beginning</option>
                  {LAYER_NAMES.map((n) => (
                    <option key={n} value={n}>
                      {LAYER_LABELS[n]}
                    </option>
                  ))}
                </select>
              </div>
              <div>
                <label className={labelClass}>
                  To Layer <span className="text-text-muted">(optional)</span>
                </label>
                <select
                  value={toLayer}
                  onChange={(e) => setToLayer(e.target.value as LayerName | '')}
                  className={selectClass}
                >
                  <option value="">Run to end</option>
                  {LAYER_NAMES.map((n) => (
                    <option key={n} value={n}>
                      {LAYER_LABELS[n]}
                    </option>
                  ))}
                </select>
              </div>
            </div>
          )}
        </div>

        {/* Submit */}
        {createRun.error && (
          <div className="rounded-lg border border-red-800 bg-red-950 p-4 text-sm text-red-300">
            {createRun.error.message}
          </div>
        )}

        <button
          type="submit"
          disabled={createRun.isPending}
          className="w-full rounded-lg bg-accent py-3 text-sm font-semibold text-white hover:bg-accent-hover disabled:opacity-50"
        >
          {createRun.isPending ? 'Starting Pipeline...' : 'Start Pipeline Run'}
        </button>
      </form>
    </div>
  );
}
