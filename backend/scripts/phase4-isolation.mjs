// Fixed, previously approved Phase 3 target. No discovery or production fallback.
export const approved = Object.freeze({
  project: 'green-boat-24535524', branch: 'br-lingering-forest-bine2jnz',
  name: 'oroconnect-phase3-auth-20261218', endpoint: 'ep-wild-tooth-bigscpcg',
  host: 'ep-wild-tooth-bigscpcg.c-5.ap-southeast-1.aws.neon.tech',
  expires: '2026-12-25T12:00:00Z',
});
export function validateTarget(connection, operational, receipt, live, now = Date.now()) {
  const fail = () => { throw new Error('Isolated target verification failed; no database connection permitted.'); };
  let url, original;
  try { url = new URL(connection); original = new URL(operational); } catch { fail(); }
  const host = value => value.replace('-pooler.', '.');
  if (!['postgres:', 'postgresql:'].includes(url.protocol)
    || host(url.hostname) !== approved.host || host(url.hostname) === host(original.hostname)
    || url.port && url.port !== '5432' || url.pathname !== '/neondb'
    || !url.username || !url.password || url.hash
    || [...url.searchParams.keys()].some(key => !['sslmode', 'channel_binding'].includes(key))
    || !['require', 'verify-full'].includes(url.searchParams.get('sslmode'))
    || receipt?.schema_only !== true || receipt.approval !== 'phase3-isolated-only'
    || receipt.branch_id !== approved.branch || receipt.project_id !== approved.project
    || receipt.endpoint_id !== approved.endpoint || receipt.host !== approved.host
    || receipt.init_source !== 'parent-schema' || receipt.expires_at !== approved.expires
    || live?.id !== approved.branch || live.project_id !== approved.project || live.name !== approved.name
    || live.primary !== false || live.default !== false || live.init_source !== 'parent-schema'
    || live.current_state !== 'ready' || live.expires_at !== approved.expires
    || now >= Date.parse(approved.expires)) fail();
  url.searchParams.set('sslmode', 'verify-full');
  return url.toString();
}
