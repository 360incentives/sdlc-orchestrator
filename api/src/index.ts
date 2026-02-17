import express from 'express';
import cors from 'cors';
import { createLogger, format, transports } from 'winston';
import { createRunRoutes } from './routes/runs.js';
import { createConfigRoutes } from './routes/config.js';
import { createLookupRoutes } from './routes/lookups.js';
import { requestLogger } from './middleware/logging.js';
import { RunManager } from './services/run-manager.js';

const PORT = parseInt(process.env.PORT || '8082', 10);
const SDLC_CONFIG_PATH = process.env.SDLC_CONFIG_PATH;

export const logger = createLogger({
  level: process.env.LOG_LEVEL || 'info',
  format: format.combine(
    format.timestamp(),
    format.json(),
  ),
  transports: [new transports.Console()],
});

const app = express();

app.use(cors());
app.use(express.json());
app.use(requestLogger(logger));

// Health check
app.get('/health', (_req, res) => {
  res.json({ status: 'healthy', service: 'sdlc-orchestrator-api' });
});

// Initialize services
const runManager = new RunManager(logger, SDLC_CONFIG_PATH);

// Mount routes
app.use('/api/sdlc-orchestrator', createRunRoutes(runManager, logger, SDLC_CONFIG_PATH));
app.use('/api/sdlc-orchestrator', createConfigRoutes(logger, SDLC_CONFIG_PATH));
app.use('/api/sdlc-orchestrator', createLookupRoutes(logger, SDLC_CONFIG_PATH));

app.listen(PORT, '0.0.0.0', () => {
  logger.info(`SDLC Orchestrator API listening on port ${PORT}`);
});
