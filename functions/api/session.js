/*
  /api/session: GET says whether this browser is signed in, POST signs in with the
  staff password, DELETE signs out. The work is in lib/signin.js (kept outside
  functions/ so only this file becomes a route, and so tests can call it directly).
*/
import { sessionRoute } from '../../lib/signin.js';

export function onRequest({ request, env }) {
  return sessionRoute(request, env);
}
