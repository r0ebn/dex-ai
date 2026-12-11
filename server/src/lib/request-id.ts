import { randomUUID } from 'node:crypto';
import type { NextFunction, Request, Response } from 'express';
import type { Logger } from './logger.js';

/** A caller-supplied id is honoured only when it is a plain token: it lands in logs and headers. */
const ACCEPTED_ID = /^[A-Za-z0-9._:-]{8,128}$/;

/**
 * One id per request, echoed as `x-request-id` and attached to every error line about that request.
 * Without it an incident report ("the app returned 500 at 14:32") cannot be matched to a log row
 * when several requests are in flight, which is exactly when it matters.
 */
export function requestId(logger: Logger) {
  return (req: Request, res: Response, next: NextFunction): void => {
    const inbound = req.get('x-request-id');
    const id = inbound && ACCEPTED_ID.test(inbound) ? inbound : randomUUID();
    res.locals.requestId = id;
    res.setHeader('x-request-id', id);
    const startedAt = process.hrtime.bigint();
    res.on('finish', () => {
      // The error handler logs its own failures with the stack; this covers a 5xx that a route
      // returned directly, and adds the timing no route handler can see. 4xx stays quiet.
      if (res.statusCode < 500 || res.locals.errorLogged === true) return;
      const durationMs = Number(process.hrtime.bigint() - startedAt) / 1e6;
      logger.warn('api', 'Request failed without a thrown error', {
        requestId: id,
        method: req.method,
        path: req.path,
        status: res.statusCode,
        durationMs: Math.round(durationMs),
      });
    });
    next();
  };
}
