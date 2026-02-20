import type { LayerName } from '../types.js';
import type { Layer } from './base.js';
import { InitiationLayer } from './01-initiation.js';
import { PlanningLayer } from './02-planning.js';
import { DesignLayer } from './03-design.js';
import { DevelopmentLayer } from './04-development.js';
import { BuildLayer } from './05-build.js';
import { CiPipelineLayer } from './ci-pipeline.js';
import { TestLayer } from './06-test.js';
import { DeployLayer } from './07-deploy.js';
import { ReleaseLayer } from './08-release.js';
import { CloseLayer } from './09-close.js';
import { MaintenanceLayer } from './10-maintenance.js';

const LAYER_INSTANCES: Record<LayerName, Layer> = {
  initiation: new InitiationLayer(),
  planning: new PlanningLayer(),
  design: new DesignLayer(),
  development: new DevelopmentLayer(),
  build: new BuildLayer(),
  'ci-pipeline': new CiPipelineLayer(),
  test: new TestLayer(),
  deploy: new DeployLayer(),
  release: new ReleaseLayer(),
  close: new CloseLayer(),
  maintenance: new MaintenanceLayer(),
};

export function getLayer(name: LayerName): Layer {
  return LAYER_INSTANCES[name];
}

export function getAllLayers(): Layer[] {
  return Object.values(LAYER_INSTANCES);
}

export { Layer } from './base.js';
