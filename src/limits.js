import { fault } from './auth.js';

const windowMs = 60_000;

export function limitRequests(store, scope, identity, maximum) {
  const window = Math.floor(Date.now() / windowMs);
  const result = store.get(`INSERT INTO request_limits VALUES (?,?,?,1)
    ON CONFLICT(scope,identity) DO UPDATE SET
      count=CASE WHEN request_limits.window=excluded.window THEN request_limits.count+1 ELSE 1 END,
      window=excluded.window
    WHERE request_limits.window<>excluded.window OR request_limits.count<?
    RETURNING count`, scope, identity, window, maximum);
  if (!result) throw fault(429, 'Too many requests. Try again in a minute.');
  if (result.count === 1) store.run('DELETE FROM request_limits WHERE window<?', window - 1);
}
