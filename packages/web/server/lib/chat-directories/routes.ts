import { z } from 'zod';
import express from 'express';
import path from 'node:path';
import type { Application } from '../shared/http-contracts.js';
import type { createChatDirectoryCleanupRuntime } from './runtime.js';

export function registerChatDirectoryRoutes(app: Application, runtime: Pick<ReturnType<typeof createChatDirectoryCleanupRuntime>, 'cleanup'>) {
  app.post('/api/chat-directories/cleanup', express.json(), async (req, res) => {
    const input = z.object({ directory: z.string().refine(path.isAbsolute) }).safeParse(req.body);
    if (!input.success) return res.status(400).json({ error: 'An absolute directory is required' });
    await runtime.cleanup(input.data.directory);
    return res.json({ accepted: true });
  });
}
