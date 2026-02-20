import type { LayerName } from '../types';

export interface SDLCStep {
  id: string;            // "initiation.identify-problem"
  layerName: LayerName;
  stepName: string;
  label: string;
  description: string;
  isGate: boolean;
  isDecision: boolean;
}

export interface SDLCEdge {
  source: string;  // step id
  target: string;  // step id
  type: 'normal' | 'fail' | 'pass' | 'cross-layer';
  label?: string;
}

export interface SDLCLayerDef {
  name: LayerName;
  label: string;
  steps: SDLCStep[];
}

// ---- Helper to build step objects ----

function step(
  layer: LayerName,
  name: string,
  label: string,
  description: string,
  opts?: { isGate?: boolean; isDecision?: boolean },
): SDLCStep {
  return {
    id: `${layer}.${name}`,
    layerName: layer,
    stepName: name,
    label,
    description,
    isGate: opts?.isGate ?? false,
    isDecision: opts?.isDecision ?? false,
  };
}

// ---- Layer Definitions ----

export const SDLC_LAYERS: SDLCLayerDef[] = [
  {
    name: 'initiation',
    label: 'Initiation',
    steps: [
      step('initiation', 'identify-problem', 'Identify Problem', 'Analyze the ticket to understand the core problem'),
      step('initiation', 'define-scope', 'Define Scope', 'Write clear, testable acceptance criteria'),
      step('initiation', 'risk-assessment', 'Risk Assessment', 'Identify technical risks and potential blockers'),
      step('initiation', 'gate', 'Gate', 'Decide whether to proceed and what constraints exist', { isGate: true, isDecision: true }),
    ],
  },
  {
    name: 'planning',
    label: 'Planning',
    steps: [
      step('planning', 'infra-discovery', 'Infra Discovery', 'Discover existing infrastructure and dependencies'),
      step('planning', 'solution-options', 'Solution Options', 'Generate potential solution approaches'),
      step('planning', 'feasibility-review', 'Feasibility Review', 'Assess feasibility of each option'),
      step('planning', 'architecture-decision', 'Architecture Decision', 'Select the best architectural approach'),
      step('planning', 'publish-adr', 'Publish ADR', 'Write and publish architecture decision record'),
      step('planning', 'branching-strategy', 'Branching Strategy', 'Define the git branching strategy'),
    ],
  },
  {
    name: 'design',
    label: 'Design',
    steps: [
      step('design', 'context-gathering', 'Context Gathering', 'Gather design context and requirements'),
      step('design', 'standards-audit', 'Standards Audit', 'Audit against coding and design standards'),
      step('design', 'architecture-design', 'Architecture Design', 'Create the detailed architecture design'),
      step('design', 'security-model', 'Security Model', 'Design the security model and threat analysis'),
      step('design', 'compliance-matrix', 'Compliance Matrix', 'Build compliance requirements matrix'),
      step('design', 'publish-add', 'Publish ADD', 'Publish architecture design document'),
    ],
  },
  {
    name: 'development',
    label: 'Development',
    steps: [
      step('development', 'pre-flight', 'Pre-flight', 'Validate environment and prerequisites'),
      step('development', 'context-gathering', 'Context Gathering', 'Gather implementation context'),
      step('development', 'create-branch', 'Create Branch', 'Create feature branch from strategy'),
      step('development', 'implement', 'Implement', 'Write the code implementation'),
      step('development', 'write-tests', 'Write Tests', 'Write unit and integration tests'),
      step('development', 'commit-push', 'Commit & Push', 'Commit changes and push to remote'),
      step('development', 'create-pr', 'Create PR', 'Create pull request for review'),
      step('development', 'update-jira', 'Update Jira', 'Update Jira ticket with progress'),
    ],
  },
  {
    name: 'build',
    label: 'Build',
    steps: [
      step('build', 'wait-ci', 'Wait CI', 'Wait for CI pipeline to complete'),
      step('build', 'check-tfc', 'Check TFC', 'Check Terraform Cloud runs if applicable'),
      step('build', 'fix-failures', 'Fix Failures', 'Attempt to fix any build failures'),
      step('build', 'verify', 'Verify', 'Verify all builds pass', { isDecision: true }),
    ],
  },
  {
    name: 'ci-pipeline',
    label: 'CI Pipeline',
    steps: [
      step('ci-pipeline', 'project-analysis', 'Project Analysis', 'Analyze project structure and tech stack'),
      step('ci-pipeline', 'layer-assessment', 'Layer Assessment', 'Assess required pipeline layers'),
      step('ci-pipeline', 'pipeline-generation', 'Pipeline Generation', 'Generate CI pipeline configuration'),
      step('ci-pipeline', 'coverage-doc', 'Coverage Doc', 'Document test coverage requirements'),
      step('ci-pipeline', 'commit-and-push', 'Commit & Push', 'Commit pipeline config and push'),
      step('ci-pipeline', 'wait-for-ci', 'Wait for CI', 'Wait for CI pipeline to run'),
      step('ci-pipeline', 'gate-decision', 'Gate Decision', 'Decide if pipeline passes', { isGate: true, isDecision: true }),
    ],
  },
  {
    name: 'test',
    label: 'Test',
    steps: [
      step('test', 'context-gathering', 'Context Gathering', 'Gather test context and criteria'),
      step('test', 'ac-traceability', 'AC Traceability', 'Map tests to acceptance criteria'),
      step('test', 'security-analysis', 'Security Analysis', 'Run security vulnerability analysis'),
      step('test', 'dependency-audit', 'Dependency Audit', 'Audit project dependencies'),
      step('test', 'compliance-check', 'Compliance Check', 'Verify compliance requirements'),
      step('test', 'test-quality', 'Test Quality', 'Assess overall test quality and coverage'),
      step('test', 'infra-validation', 'Infra Validation', 'Validate infrastructure configuration'),
      step('test', 'gate-decision', 'Gate Decision', 'Final quality gate decision', { isGate: true, isDecision: true }),
    ],
  },
  {
    name: 'deploy',
    label: 'Deploy',
    steps: [
      step('deploy', 'gate-check', 'Gate Check', 'Pre-deployment gate verification'),
      step('deploy', 'merge-pr', 'Merge PR', 'Merge the pull request'),
      step('deploy', 'deploy-dev', 'Deploy Dev', 'Deploy to development environment'),
      step('deploy', 'deploy-qa', 'Deploy QA', 'Deploy to QA environment'),
      step('deploy', 'deploy-staging', 'Deploy Staging', 'Deploy to staging environment'),
      step('deploy', 'deploy-prod', 'Deploy Prod', 'Deploy to production', { isDecision: true }),
      step('deploy', 'post-deploy', 'Post Deploy', 'Run post-deployment verification'),
    ],
  },
  {
    name: 'release',
    label: 'Release',
    steps: [
      step('release', 'gate-check', 'Gate Check', 'Pre-release gate verification'),
      step('release', 'version-bump', 'Version Bump', 'Bump version numbers'),
      step('release', 'release-notes', 'Release Notes', 'Generate release notes'),
      step('release', 'changelog', 'Changelog', 'Update changelog'),
      step('release', 'git-tag', 'Git Tag', 'Create git release tag'),
      step('release', 'feature-flag', 'Feature Flag', 'Configure feature flags'),
      step('release', 'rollout-internal', 'Rollout Internal', 'Internal rollout phase'),
      step('release', 'rollout-beta', 'Rollout Beta', 'Beta rollout phase'),
      step('release', 'rollout-ga', 'Rollout GA', 'General availability rollout'),
      step('release', 'notify-jira', 'Notify Jira', 'Update Jira with release info'),
    ],
  },
  {
    name: 'close',
    label: 'Close',
    steps: [
      step('close', 'context-gathering', 'Context Gathering', 'Gather closure context'),
      step('close', 'delivery-review', 'Delivery Review', 'Review delivery against requirements'),
      step('close', 'knowledge-transfer', 'Knowledge Transfer', 'Document knowledge transfer items'),
      step('close', 'documentation-review', 'Documentation Review', 'Review and finalize documentation'),
      step('close', 'follow-up-items', 'Follow-up Items', 'Identify any follow-up items'),
      step('close', 'lessons-learned', 'Lessons Learned', 'Capture lessons learned'),
    ],
  },
  {
    name: 'maintenance',
    label: 'Maintenance',
    steps: [
      step('maintenance', 'dependency-audit', 'Dependency Audit', 'Audit dependencies for updates'),
      step('maintenance', 'code-hygiene', 'Code Hygiene', 'Check code quality and tech debt'),
      step('maintenance', 'known-issues', 'Known Issues', 'Review and triage known issues'),
      step('maintenance', 'security-review', 'Security Review', 'Security posture review'),
      step('maintenance', 'documentation-review', 'Documentation Review', 'Review documentation freshness'),
      step('maintenance', 'recommendations', 'Recommendations', 'Generate maintenance recommendations'),
    ],
  },
];

// ---- Build edges ----

function buildEdges(): SDLCEdge[] {
  const edges: SDLCEdge[] = [];

  // Intra-layer edges: sequential within each layer
  for (const layer of SDLC_LAYERS) {
    for (let i = 0; i < layer.steps.length - 1; i++) {
      edges.push({
        source: layer.steps[i].id,
        target: layer.steps[i + 1].id,
        type: 'normal',
      });
    }
  }

  // Cross-layer edges: last step of layer N → first step of layer N+1
  for (let i = 0; i < SDLC_LAYERS.length - 1; i++) {
    const fromSteps = SDLC_LAYERS[i].steps;
    const toSteps = SDLC_LAYERS[i + 1].steps;
    edges.push({
      source: fromSteps[fromSteps.length - 1].id,
      target: toSteps[0].id,
      type: 'cross-layer',
    });
  }

  // Fail edges from decision/gate nodes
  edges.push({
    source: 'initiation.gate',
    target: 'initiation.identify-problem',
    type: 'fail',
    label: 'denied',
  });
  edges.push({
    source: 'build.verify',
    target: 'build.fix-failures',
    type: 'fail',
    label: 'fail',
  });
  edges.push({
    source: 'ci-pipeline.gate-decision',
    target: 'ci-pipeline.project-analysis',
    type: 'fail',
    label: 'fail',
  });
  edges.push({
    source: 'test.gate-decision',
    target: 'test.context-gathering',
    type: 'fail',
    label: 'fail',
  });

  return edges;
}

export const SDLC_EDGES = buildEdges();

// Flat list of all steps
export const ALL_STEPS: SDLCStep[] = SDLC_LAYERS.flatMap((l) => l.steps);

// Lookup map
export const STEP_BY_ID = new Map(ALL_STEPS.map((s) => [s.id, s]));
