// Short-lived edge cache for public, expensive-to-compute answers (search, the shop directory).
// A cache hit costs no database work at all. Staleness is capped at TTL seconds.
// (Cloudflare's Cache API only stores things on your own domain, not on *.workers.dev, so before you add a custom domain
//  every request is a "MISS" and the site works exactly the same, just without the speed-up.)

export async function cachedJson(c, canonicalUrl, ttlSeconds, producer) {
  const key = new Request(canonicalUrl, { method: 'GET' });
  const bypass = /no-cache|no-store/i.test(c.request.headers.get('cache-control') || '');
  if (!bypass) {
    const hit = await caches.default.match(key);
    if (hit) {
      const res = new Response(hit.body, hit);
      res.headers.set('x-cache', 'HIT');
      return res;
    }
  }
  const res = await producer();
  if (res.status !== 200) return res;
  const out = new Response(res.body, res);
  // browsers must re-check; only Cloudflare's edge may reuse it, for a few seconds
  out.headers.set('cache-control', `public, max-age=0, s-maxage=${ttlSeconds}`);
  out.headers.set('x-cache', bypass ? 'BYPASS' : 'MISS');
  c.exec.waitUntil(caches.default.put(key, out.clone()));
  return out;
}
