import { z } from 'zod';
import type { Application, ExpressFactory, Request } from '../shared/http-contracts.js';
import { turnContext, type createTurnDiffRuntime } from './runtime.js';

const session = z.object({ sessionID: z.string().min(1) });
const selection = session.extend({ turnID: z.string().min(1) });
export function registerTurnDiffRoutes(app: Application, express: Pick<ExpressFactory, 'json'>, runtime: ReturnType<typeof createTurnDiffRuntime>, authorize: (request: Pick<Request, 'headers' | 'socket'>) => boolean) {
  const base = '/api/openchamber/turn-diffs';
  app.get(base, async (req, res) => {
    const input = selection.extend({ entryID: z.string().optional() }).parse(req.query);
    res.json(input.entryID ? await runtime.entry(input.sessionID, input.turnID, input.entryID) : await runtime.read(input.sessionID, input.turnID));
  });
  app.post(`${base}/apply`, express.json(), async (req, res) => {
    const input = selection.extend({ action: z.enum(['undo', 'reapply']) }).parse(req.body);
    res.json(await runtime.apply(input.sessionID, input.turnID, input.action));
  });
  app.post<unknown, { action: string }>(`${base}/:action`, express.json({ limit: '50mb' }), async (req, res) => {
    if (!authorize(req)) return res.status(401).json({ error: 'Unauthorized' });
    switch (req.params.action) {
      case 'begin': await runtime.begin(turnContext.parse(req.body)); break;
      case 'finish': await runtime.finish(session.parse(req.body).sessionID); break;
      case 'remove': await runtime.remove(session.parse(req.body).sessionID); break;
      case 'reference': {
        const input = selection.parse(req.body);
        return res.json(runtime.reference(input.sessionID, input.turnID));
      }
      default: return res.status(404).json({ error: 'Unknown turn diff action' });
    }
    return res.json({});
  });
}
