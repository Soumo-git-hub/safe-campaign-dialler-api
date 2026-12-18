import type { NextFunction, Request, RequestHandler, Response } from 'express';
import { randomUUID } from 'node:crypto';
import { AppError } from './errors.js';
import { query } from '../db.js';

declare global {
  // Express exposes request augmentation through this namespace in its public typings.
  // eslint-disable-next-line @typescript-eslint/no-namespace
  namespace Express {
    interface Request {
      requestId: string;
      workspaceId: string;
    }
  }
}

export const requestContext: RequestHandler = (req, res, next) => {
  req.requestId = req.header('x-request-id') ?? randomUUID();
  res.setHeader('x-request-id', req.requestId);
  next();
};

export const workspaceContext: RequestHandler = (req, _res, next) => {
  void (async () => {
    const workspaceId = req.header('x-workspace-id');
    if (!workspaceId)
      return next(new AppError('WORKSPACE_REQUIRED', 'X-Workspace-Id is required', 401));
    const exists = await query('SELECT 1 FROM workspaces WHERE id=$1', [workspaceId]);
    if (!exists.rowCount)
      return next(new AppError('WORKSPACE_NOT_FOUND', 'Workspace not found', 404));
    req.workspaceId = workspaceId;
    next();
  })().catch(next);
};

export function sendData(res: Response, req: Request, data: unknown, status = 200): void {
  res.status(status).json({ data, requestId: req.requestId });
}

export function asyncRoute(handler: RequestHandler): RequestHandler {
  return (req, res, next) => Promise.resolve(handler(req, res, next)).catch(next);
}

export function errorHandler(
  error: unknown,
  req: Request,
  res: Response,
  _next: NextFunction,
): void {
  const pgCode =
    typeof error === 'object' && error !== null && 'code' in error ? String(error.code) : undefined;
  const errorType =
    typeof error === 'object' && error !== null && 'type' in error ? String(error.type) : undefined;
  const appError =
    error instanceof AppError
      ? error
      : errorType === 'entity.parse.failed'
        ? new AppError('INVALID_JSON', 'Request body is not valid JSON', 400)
        : pgCode === '23505'
          ? new AppError('CONFLICT', 'The requested resource already exists', 409)
          : pgCode === '23503'
            ? new AppError('INVALID_REFERENCE', 'A referenced resource does not exist', 422)
            : pgCode === '22P02'
              ? new AppError('INVALID_IDENTIFIER', 'An identifier has an invalid format', 422)
              : error instanceof Error && error.name === 'MulterError'
                ? new AppError(
                    'UPLOAD_ERROR',
                    'The upload exceeded the configured safety limits',
                    413,
                  )
                : undefined;
  if (!appError)
    console.error(JSON.stringify({ requestId: req.requestId, event: 'unhandled_error' }));
  res.status(appError?.status ?? 500).json({
    error: {
      code: appError?.code ?? 'INTERNAL_ERROR',
      message: appError?.message ?? 'An unexpected error occurred',
      ...(appError?.details ? { details: appError.details } : {}),
    },
    requestId: req.requestId,
  });
}
