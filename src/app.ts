import express from 'express';
import { query } from './db.js';
import { requestContext, errorHandler, sendData } from './common/http.js';
import { apiRouter } from './modules/api.js';
import { twilioVoiceRouter } from './modules/twilio-voice.js';

export function createApp() {
  const app = express();
  app.disable('x-powered-by');
  app.use(requestContext);
  app.use(express.json({ limit: '256kb' }));
  app.get('/health', (req, res) => sendData(res, req, { status: 'ok' }));
  app.get('/ready', async (req, res, next) => {
    try {
      await query('SELECT 1');
      sendData(res, req, { status: 'ready', database: 'ok' });
    } catch {
      next(new Error('database unavailable'));
    }
  });
  app.use('/v1/twilio', twilioVoiceRouter());
  app.use('/v1', apiRouter());
  app.use((req, res) =>
    res
      .status(404)
      .json({ error: { code: 'NOT_FOUND', message: 'Route not found' }, requestId: req.requestId }),
  );
  app.use(errorHandler);
  return app;
}
