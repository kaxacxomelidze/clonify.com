// Self-hosted product analytics for the admin panel (a small Mixpanel): visitors, sessions,
// sources, devices, events, funnels, retention, live feed and per-person timelines.
//
// Data: the `events` table (browser events from /api/track + server events) joined with
// users, clones and payments. A person ("pid") is the user id when known, otherwise the
// browser's anonymous id ("a:<anon>"); an anonymous id seen together with a user id once
// is folded into that user, so pre-signup visits land on the right person.

const DAY = 24 * 60 * 60 * 1000;
const EXCLUDED_KEY = 'analytics_excluded_users';

// Country from IP with an offline database (geoip-country, MaxMind GeoLite2 data): no
// visitor address ever leaves the server. Loaded lazily; analytics work without it.
let geoip = null;
let geoipLoading = null;
function loadGeoip() {
  if (!geoipLoading) {
    geoipLoading = import('geoip-country')
      .then((m) => { geoip = m.default || m; })
      .catch((err) => { console.error('[analytics] geoip unavailable:', err.message); });
  }
  return geoipLoading;
}
void loadGeoip();

export function countryOf(ip) {
  try {
    if (!geoip || !ip || ip === 'unknown') return null;
    return geoip.lookup(String(ip).replace(/^::ffff:/, ''))?.country || null;
  } catch {
    return null;
  }
}

/** Adds the visitor's country (ISO code) to event props. */
export function withCountry(props, ip) {
  const country = countryOf(ip);
  if (!country) return props;
  return { ...(props || {}), country };
}

const BOT_UA = /bot|crawl|spider|slurp|headless|lighthouse|pagespeed|preview|facebookexternalhit|embedly|quora link|whatsapp|telegram|discord|curl|wget|python-requests|axios|node-fetch|go-http|phantom|selenium|puppeteer|playwright/i;
/** Crawlers, link previews and automation never count as visitors. */
export function isBotUserAgent(ua) {
  const s = String(ua || '');
  return !s || BOT_UA.test(s);
}

/** DB triggers: logins (sessions) and finished clones become events without touching server code. */
export async function ensureAnalyticsSchema(pool) {
  await pool.query(`
    CREATE INDEX IF NOT EXISTS events_created_idx ON events (created_at);
    CREATE INDEX IF NOT EXISTS events_user_idx ON events (user_id);
    CREATE INDEX IF NOT EXISTS events_anon_idx ON events (anon_id);

    CREATE OR REPLACE FUNCTION clonyfy_session_login_event() RETURNS trigger AS $$
    BEGIN
      IF NEW.impersonated_by IS NULL AND NEW.user_id IS NOT NULL THEN
        INSERT INTO events (id, user_id, name, props)
        VALUES ('login:' || md5(NEW.token), NEW.user_id, 'login', NULL)
        ON CONFLICT (id) DO NOTHING;
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS clonyfy_session_login ON sessions;
    CREATE TRIGGER clonyfy_session_login AFTER INSERT ON sessions
      FOR EACH ROW EXECUTE FUNCTION clonyfy_session_login_event();

    CREATE OR REPLACE FUNCTION clonyfy_clone_status_event() RETURNS trigger AS $$
    BEGIN
      IF NEW.status IN ('done', 'error') AND (OLD.status IS DISTINCT FROM NEW.status)
         AND NEW.user_id IS NOT NULL AND COALESCE(NEW.url, '') NOT LIKE 'builder:%' THEN
        INSERT INTO events (id, user_id, name, props)
        VALUES ('clone:' || NEW.status || ':' || NEW.id, NEW.user_id,
                CASE WHEN NEW.status = 'done' THEN 'clone_completed' ELSE 'clone_failed' END,
                jsonb_build_object('url', left(COALESCE(NEW.url, ''), 200), 'pages', COALESCE(NEW.pages, 0)))
        ON CONFLICT (id) DO NOTHING;
      END IF;
      RETURN NEW;
    END $$ LANGUAGE plpgsql;
    DROP TRIGGER IF EXISTS clonyfy_clone_status ON clones;
    CREATE TRIGGER clonyfy_clone_status AFTER UPDATE OF status ON clones
      FOR EACH ROW EXECUTE FUNCTION clonyfy_clone_status_event();
  `);
  // Countries for events recorded before the lookup existed (once; new events get it on insert).
  await loadGeoip();
  if (!geoip) return;
  const old = await rows(pool, `SELECT id, ip FROM events
    WHERE ip IS NOT NULL AND ip <> 'unknown' AND (props IS NULL OR NOT (props ? 'country')) LIMIT 50000`);
  const ids = [];
  const countries = [];
  for (const r of old) {
    const c = countryOf(r.ip);
    if (c) { ids.push(r.id); countries.push(c); }
  }
  for (let i = 0; i < ids.length; i += 2000) {
    await pool.query(`UPDATE events e SET props = COALESCE(e.props, '{}'::jsonb) || jsonb_build_object('country', v.c)
      FROM unnest($1::text[], $2::text[]) AS v(id, c) WHERE e.id = v.id`, [ids.slice(i, i + 2000), countries.slice(i, i + 2000)]);
  }
  if (ids.length) console.log(`[analytics] countries added to ${ids.length} older events`);
}

/** People left out of the numbers: the admin's list plus test accounts (@clonyfy.test). */
async function excludedUsers(pool) {
  const raw = (await rows(pool, `SELECT value FROM settings WHERE key = $1`, [EXCLUDED_KEY]))[0]?.value || '[]';
  let manual = [];
  try {
    manual = JSON.parse(raw).filter((x) => typeof x === 'string');
  } catch {
    manual = [];
  }
  const found = await rows(pool, `SELECT id, email, name FROM users
    WHERE id = ANY($1::text[]) OR lower(email) LIKE '%@clonyfy.test'`, [manual]);
  return { manual, users: found };
}

async function context(pool, includeInternal) {
  const { users } = includeInternal ? { users: [] } : await excludedUsers(pool);
  const ids = users.map((u) => u.id).filter((id) => /^[\w-]+$/.test(id));
  const arr = `'{${ids.join(',')}}'::text[]`;
  return { arr, ev: evSql(arr), excluded: ids };
}

const clampDays = (v, d = 30) => Math.min(365, Math.max(1, parseInt(v || String(d), 10) || d));

// Events of the window with a resolved person id; /admin traffic and excluded (internal/test)
// people are never counted. `arr` is a sanitised SQL text[] literal of excluded user ids.
function evSql(arr, upperIso = null) {
  const upper = upperIso ? ` AND e.created_at < '${upperIso.replace(/[^0-9TZ:.+-]/g, '')}'::timestamptz` : '';
  return `
  idmap AS (
    SELECT anon_id, MAX(user_id) AS uid FROM events
     WHERE anon_id IS NOT NULL AND user_id IS NOT NULL GROUP BY anon_id
  ),
  ev AS (
    SELECT e.*, COALESCE(e.user_id, m.uid, 'a:' || e.anon_id) AS pid
      FROM events e LEFT JOIN idmap m ON m.anon_id = e.anon_id
     WHERE e.created_at >= $1${upper} AND COALESCE(e.path, '') NOT LIKE '/admin%'
       AND COALESCE(e.props->>'pathname', '') NOT LIKE '/admin%'
       AND (e.user_id IS NOT NULL OR e.anon_id IS NOT NULL)
       AND NOT (COALESCE(e.user_id, m.uid, '') = ANY(${arr}))
  )`;
}
const VIEW = `name IN ('page_view', 'landing_view')`;
const REF = `NULLIF(COALESCE(props->>'ref_domain', lower(substring(referrer from '^https?://(?:www\\.)?([^/:?#]+)'))), '')`;
// Sign-in and checkout round trips (Google/GitHub OAuth, Whop) are not where people came from.
const NOT_SOURCE = `('accounts.google.com', 'github.com', 'whop.com', 'checkout.stripe.com', 'clonyfy.com', 'preview.clonyfy.com')`;

async function rows(pool, sql, params = []) {
  return (await pool.query(sql, params)).rows;
}

async function overview(pool, days, X) {
  const since = new Date(Date.now() - days * DAY);
  const p = [since.toISOString()];
  const breakdown = (expr, where = VIEW, limit = 15) => rows(pool, `WITH ${X.ev}
    SELECT ${expr} AS key, COUNT(*)::int AS total, COUNT(DISTINCT pid)::int AS uniques
      FROM ev WHERE ${where} GROUP BY 1 ORDER BY uniques DESC, total DESC LIMIT ${limit}`, p);

  const prevSince = new Date(since.getTime() - days * DAY);
  const prevEv = evSql(X.arr, since.toISOString());
  const [kpi, active, series, signups, clones, buys, pages, refs, utm, campaigns, devices, browsers, os, tz, lang, eventsList, clicks, countries, sess, prev, prevOther, hours] = await Promise.all([
    rows(pool, `WITH ${X.ev} SELECT
        COUNT(DISTINCT pid) FILTER (WHERE ${VIEW})::int AS visitors,
        COUNT(*) FILTER (WHERE name = 'page_view')::int AS pageviews,
        COUNT(DISTINCT props->>'session_id')::int AS sessions,
        COUNT(DISTINCT pid)::int AS people,
        COUNT(*)::int AS events
      FROM ev`, p),
    rows(pool, `WITH ${X.ev} SELECT
        COUNT(DISTINCT pid) FILTER (WHERE created_at >= now() - interval '1 day')::int AS dau,
        COUNT(DISTINCT pid) FILTER (WHERE created_at >= now() - interval '7 days')::int AS wau,
        COUNT(DISTINCT pid) FILTER (WHERE created_at >= now() - interval '30 days')::int AS mau,
        COUNT(DISTINCT pid) FILTER (WHERE created_at >= now() - interval '5 minutes')::int AS online
      FROM ev`, [new Date(Date.now() - 30 * DAY).toISOString()]),
    rows(pool, `WITH ${X.ev}, d AS (
        SELECT generate_series(date_trunc('day', $1::timestamptz), date_trunc('day', now()), interval '1 day') AS day)
      SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
        (SELECT COUNT(DISTINCT pid) FROM ev WHERE ${VIEW} AND date_trunc('day', created_at) = d.day)::int AS visitors,
        (SELECT COUNT(*) FROM ev WHERE name = 'page_view' AND date_trunc('day', created_at) = d.day)::int AS pageviews,
        (SELECT COUNT(DISTINCT pid) FROM ev WHERE date_trunc('day', created_at) = d.day)::int AS active
      FROM d ORDER BY d.day`, p),
    rows(pool, `SELECT substr(created_at, 1, 10) AS day, COUNT(*)::int AS n FROM users WHERE created_at >= $1 AND NOT (id = ANY(${X.arr})) GROUP BY 1`, p),
    rows(pool, `SELECT substr(started_at, 1, 10) AS day, COUNT(*)::int AS n,
        COUNT(*) FILTER (WHERE status = 'done')::int AS done, COUNT(*) FILTER (WHERE status = 'error')::int AS failed
      FROM clones WHERE started_at >= $1 AND url NOT LIKE 'builder:%' AND NOT (COALESCE(user_id, '') = ANY(${X.arr})) GROUP BY 1`, p),
    rows(pool, `SELECT substr(COALESCE(processed_at, submitted_at), 1, 10) AS day, status, COUNT(*)::int AS n, COALESCE(SUM(amount), 0)::float AS amount
      FROM payments WHERE COALESCE(processed_at, submitted_at) >= $1 AND NOT (COALESCE(user_id, '') = ANY(${X.arr})) GROUP BY 1, 2`, p),
    breakdown(`COALESCE(props->>'pathname', path)`, `name = 'page_view'`, 20),
    breakdown(`CASE WHEN ${REF} IS NULL OR ${REF} IN ${NOT_SOURCE} THEN '(direct)' ELSE ${REF} END`, VIEW),
    breakdown(`COALESCE(NULLIF(props->>'utm_source', ''), '(none)')`),
    breakdown(`COALESCE(NULLIF(props->>'utm_campaign', ''), '(none)')`),
    breakdown(`COALESCE(props->>'device', '(unknown)')`),
    breakdown(`COALESCE(props->>'browser', '(unknown)')`),
    breakdown(`COALESCE(props->>'os', '(unknown)')`),
    breakdown(`COALESCE(props->>'tz', '(unknown)')`),
    breakdown(`COALESCE(props->>'lang', '(unknown)')`),
    breakdown('name', 'true', 60),
    breakdown(`left(COALESCE(props->>'text', props->>'href', '?'), 60)`, `name = 'click'`, 20),
    breakdown(`COALESCE(props->>'country', '(unknown)')`, 'true', 25),
    // Visits: length, pages per visit, bounce (one page and nothing else).
    rows(pool, `WITH ${X.ev}, s AS (
        SELECT props->>'session_id' AS sid, MIN(created_at) AS a, MAX(created_at) AS b,
               COUNT(*) FILTER (WHERE name = 'page_view')::int AS pv, COUNT(*)::int AS n,
               COUNT(*) FILTER (WHERE name NOT IN ('page_view', 'landing_view', 'signup_view'))::int AS actions
          FROM ev WHERE props->>'session_id' IS NOT NULL GROUP BY 1)
      SELECT COUNT(*)::int AS sessions,
             COALESCE(AVG(EXTRACT(EPOCH FROM (b - a))), 0)::float AS avg_seconds,
             COALESCE(AVG(pv), 0)::float AS pages_per_session,
             COUNT(*) FILTER (WHERE pv <= 1 AND actions = 0)::int AS bounces
        FROM s`, p),
    rows(pool, `WITH ${prevEv} SELECT
        COUNT(DISTINCT pid) FILTER (WHERE ${VIEW})::int AS visitors,
        COUNT(*) FILTER (WHERE name = 'page_view')::int AS pageviews,
        COUNT(DISTINCT props->>'session_id')::int AS sessions
      FROM ev`, [prevSince.toISOString()]),
    rows(pool, `SELECT
        (SELECT COUNT(*) FROM users WHERE created_at >= $1 AND created_at < $2 AND NOT (id = ANY(${X.arr})))::int AS signups,
        (SELECT COUNT(*) FROM clones WHERE started_at >= $1 AND started_at < $2 AND url NOT LIKE 'builder:%' AND NOT (COALESCE(user_id, '') = ANY(${X.arr})))::int AS clones,
        (SELECT COUNT(*) FROM payments WHERE status = 'confirmed' AND COALESCE(processed_at, submitted_at) >= $1 AND COALESCE(processed_at, submitted_at) < $2 AND NOT (COALESCE(user_id, '') = ANY(${X.arr})))::int AS purchases,
        (SELECT COALESCE(SUM(amount), 0) FROM payments WHERE status = 'confirmed' AND COALESCE(processed_at, submitted_at) >= $1 AND COALESCE(processed_at, submitted_at) < $2 AND NOT (COALESCE(user_id, '') = ANY(${X.arr})))::float AS revenue`,
      [prevSince.toISOString(), since.toISOString()]),
    // When people use the product (Tbilisi time), for scheduling launches and emails.
    rows(pool, `WITH ${X.ev} SELECT EXTRACT(ISODOW FROM created_at AT TIME ZONE 'Asia/Tbilisi')::int AS dow,
        EXTRACT(HOUR FROM created_at AT TIME ZONE 'Asia/Tbilisi')::int AS hour, COUNT(DISTINCT pid)::int AS people
      FROM ev GROUP BY 1, 2`, p),
  ]);

  const byDay = (list, field = 'n') => Object.fromEntries(list.map((r) => [r.day, r[field]]));
  const su = byDay(signups);
  const cl = byDay(clones);
  const cf = byDay(clones, 'failed');
  const buyDays = {};
  for (const b of buys) {
    if (b.status !== 'confirmed') continue;
    const cur = buyDays[b.day] || { n: 0, amount: 0 };
    buyDays[b.day] = { n: cur.n + b.n, amount: cur.amount + b.amount };
  }
  const daily = series.map((s) => ({
    ...s, signups: su[s.day] || 0, clones: cl[s.day] || 0, clonesFailed: cf[s.day] || 0,
    purchases: buyDays[s.day]?.n || 0, revenue: Math.round((buyDays[s.day]?.amount || 0) * 100) / 100,
  }));
  const sum = (k) => daily.reduce((a, d) => a + (d[k] || 0), 0);
  const k = kpi[0] || {};
  const signupsN = sum('signups');
  const clonesN = clones.reduce((a, c) => a + c.n, 0);
  const clonesDone = clones.reduce((a, c) => a + c.done, 0);
  const checkouts = buys.filter((b) => b.status === 'pending').reduce((a, b) => a + b.n, 0);
  const sm = sess[0] || {};
  const pv = prev[0] || {};
  const po = prevOther[0] || {};
  return {
    days, since: since.toISOString(),
    kpis: {
      visitors: k.visitors || 0, pageviews: k.pageviews || 0, sessions: k.sessions || 0, people: k.people || 0, events: k.events || 0,
      signups: signupsN,
      signupRate: k.visitors ? Math.round((signupsN / k.visitors) * 1000) / 10 : 0,
      clones: clonesN, cloneSuccessRate: clonesN ? Math.round((clonesDone / clonesN) * 1000) / 10 : 0,
      purchases: sum('purchases'), revenue: Math.round(sum('revenue') * 100) / 100, checkoutsOpened: checkouts,
      ...(active[0] || {}),
      avgSessionSeconds: Math.round(sm.avg_seconds || 0),
      pagesPerSession: Math.round((sm.pages_per_session || 0) * 10) / 10,
      bounceRate: sm.sessions ? Math.round((sm.bounces / sm.sessions) * 1000) / 10 : 0,
    },
    // Same KPIs for the period right before, to show the change.
    previous: {
      visitors: pv.visitors || 0, pageviews: pv.pageviews || 0, sessions: pv.sessions || 0,
      signups: po.signups || 0, clones: po.clones || 0, purchases: po.purchases || 0,
      revenue: Math.round((po.revenue || 0) * 100) / 100,
    },
    hours,
    excludedPeople: X.excluded.length,
    daily,
    breakdowns: { pages, referrers: refs, utmSources: utm, campaigns, devices, browsers, os, timezones: tz, languages: lang, clicks, countries },
    events: eventsList,
  };
}

async function eventDetail(pool, name, days, X) {
  const since = new Date(Date.now() - days * DAY).toISOString();
  const [series, recent] = await Promise.all([
    rows(pool, `WITH ${X.ev}, d AS (
        SELECT generate_series(date_trunc('day', $1::timestamptz), date_trunc('day', now()), interval '1 day') AS day)
      SELECT to_char(d.day, 'YYYY-MM-DD') AS day,
        COUNT(ev.id)::int AS total, COUNT(DISTINCT ev.pid)::int AS uniques
      FROM d LEFT JOIN ev ON ev.name = $2 AND date_trunc('day', ev.created_at) = d.day
      GROUP BY d.day ORDER BY d.day`, [since, name]),
    rows(pool, `WITH ${X.ev} SELECT props, COALESCE(props->>'pathname', path) AS path FROM ev WHERE name = $2
      ORDER BY created_at DESC LIMIT 5000`, [since, name]),
  ]);
  // Top values for each property (what was clicked, which plan, which page…).
  const counts = {};
  for (const r of recent) {
    const all = { path: r.path, ...(r.props || {}) };
    for (const [key, v] of Object.entries(all)) {
      if (v === null || v === undefined || v === '' || ['session_id', 'source'].includes(key)) continue;
      const val = String(v).slice(0, 80);
      counts[key] = counts[key] || {};
      counts[key][val] = (counts[key][val] || 0) + 1;
    }
  }
  const properties = Object.entries(counts)
    .map(([key, vals]) => ({
      key,
      values: Object.entries(vals).sort((a, b) => b[1] - a[1]).slice(0, 10).map(([value, n]) => ({ value, n })),
      distinct: Object.keys(vals).length,
    }))
    .sort((a, b) => b.values.reduce((s, v) => s + v.n, 0) - a.values.reduce((s, v) => s + v.n, 0))
    .slice(0, 12);
  return { name, days, series, properties };
}

/** Ordered funnel: each step counts people who did it after reaching the previous step. */
async function funnel(pool, steps, days, X) {
  const since = new Date(Date.now() - days * DAY).toISOString();
  const list = await rows(pool, `WITH ${X.ev}
    SELECT pid, name, array_agg(created_at ORDER BY created_at) AS times
      FROM ev WHERE name = ANY($2) GROUP BY pid, name`, [since, steps]);
  const people = new Map();
  for (const r of list) {
    if (!people.has(r.pid)) people.set(r.pid, {});
    people.get(r.pid)[r.name] = r.times.map((t) => new Date(t).getTime());
  }
  const out = steps.map((name) => ({ name, people: 0 }));
  for (const byName of people.values()) {
    let at = -Infinity;
    for (let i = 0; i < steps.length; i++) {
      const t = (byName[steps[i]] || []).find((x) => x >= at);
      if (t === undefined) break;
      out[i].people++;
      at = t;
    }
  }
  return { days, steps: out };
}

async function live(pool, limit, X) {
  return rows(pool, `WITH ${X.ev}
    SELECT ev.id, ev.name, ev.pid, ev.props, COALESCE(ev.props->>'pathname', ev.path) AS path, ev.referrer,
           ev.created_at, u.name AS user_name, u.email AS user_email, u.plan
      FROM ev LEFT JOIN users u ON u.id = ev.pid
     ORDER BY ev.created_at DESC LIMIT $2`, [new Date(Date.now() - 30 * DAY).toISOString(), limit]);
}

async function people(pool, days, q, X) {
  const since = new Date(Date.now() - days * DAY).toISOString();
  const search = q ? `%${q.toLowerCase()}%` : null;
  return rows(pool, `WITH ${X.ev}, agg AS (
      SELECT pid, MIN(created_at) AS first_seen, MAX(created_at) AS last_seen, COUNT(*)::int AS events,
             COUNT(DISTINCT props->>'session_id')::int AS sessions,
             COUNT(*) FILTER (WHERE name = 'page_view')::int AS pageviews,
             (array_agg(COALESCE(props->>'pathname', path) ORDER BY created_at DESC))[1] AS last_path,
             (array_agg(${REF} ORDER BY created_at) FILTER (WHERE ${REF} IS NOT NULL AND ${REF} NOT IN ${NOT_SOURCE}))[1] AS ref,
             (array_agg(props->>'utm_source' ORDER BY created_at) FILTER (WHERE props->>'utm_source' IS NOT NULL))[1] AS utm_source,
             (array_agg(props->>'device' ORDER BY created_at DESC) FILTER (WHERE props->>'device' IS NOT NULL))[1] AS device,
             (array_agg(props->>'tz' ORDER BY created_at DESC) FILTER (WHERE props->>'tz' IS NOT NULL))[1] AS tz,
             (array_agg(props->>'country' ORDER BY created_at DESC) FILTER (WHERE props->>'country' IS NOT NULL))[1] AS country
        FROM ev GROUP BY pid)
    SELECT agg.*, u.name AS user_name, u.email AS user_email, u.plan, u.created_at AS signed_up
      FROM agg LEFT JOIN users u ON u.id = agg.pid
     WHERE ($2::text IS NULL OR lower(COALESCE(u.email, '') || ' ' || COALESCE(u.name, '') || ' ' || agg.pid) LIKE $2)
     ORDER BY agg.last_seen DESC LIMIT 300`, [since, search]);
}

async function person(pool, pid) {
  const isAnon = pid.startsWith('a:');
  const anon = isAnon ? pid.slice(2) : null;
  let userId = isAnon ? null : pid;
  if (isAnon) {
    const m = await rows(pool, `SELECT MAX(user_id) AS uid FROM events WHERE anon_id = $1 AND user_id IS NOT NULL`, [anon]);
    userId = m[0]?.uid || null;
  }
  const anonIds = userId
    ? (await rows(pool, `SELECT DISTINCT anon_id FROM events WHERE user_id = $1 AND anon_id IS NOT NULL`, [userId])).map((r) => r.anon_id)
    : [anon];
  const [user, events, clones, payments] = await Promise.all([
    userId ? rows(pool, `SELECT id, name, email, plan, billing_interval, plan_renews_at, created_at, blocked, clone_credits,
                                whop_membership_id IS NOT NULL AS whop_member FROM users WHERE id = $1`, [userId]) : [],
    rows(pool, `SELECT id, name, props, COALESCE(props->>'pathname', path) AS path, referrer, created_at FROM events
                 WHERE (user_id = $1 OR anon_id = ANY($2)) ORDER BY created_at DESC LIMIT 1000`, [userId, anonIds]),
    userId ? rows(pool, `SELECT id, url, status, pages, started_at FROM clones WHERE user_id = $1 ORDER BY started_at DESC LIMIT 100`, [userId]) : [],
    userId ? rows(pool, `SELECT id, plan, interval, amount, currency, status, note, submitted_at, processed_at FROM payments
                          WHERE user_id = $1 ORDER BY submitted_at DESC LIMIT 50`, [userId]) : [],
  ]);
  return { pid, userId, anonIds, user: user[0] || null, events, clones, payments };
}

/** Weekly sign-up cohorts: share of each cohort active (any event or clone) N weeks later. */
async function retention(pool, weeks, X) {
  const since = new Date(Date.now() - weeks * 7 * DAY);
  const [users, act] = await Promise.all([
    rows(pool, `SELECT id, created_at FROM users WHERE created_at >= $1 AND NOT (id = ANY(${X.arr}))`, [since.toISOString()]),
    rows(pool, `WITH idmap AS (
        SELECT anon_id, MAX(user_id) AS uid FROM events WHERE anon_id IS NOT NULL AND user_id IS NOT NULL GROUP BY anon_id)
      SELECT DISTINCT COALESCE(e.user_id, m.uid) AS uid, date_trunc('day', e.created_at) AS day
        FROM events e LEFT JOIN idmap m ON m.anon_id = e.anon_id
       WHERE e.created_at >= $1 AND COALESCE(e.user_id, m.uid) IS NOT NULL
      UNION
      SELECT DISTINCT user_id, date_trunc('day', started_at::timestamptz) FROM clones
       WHERE started_at >= $2 AND user_id IS NOT NULL`, [since.toISOString(), since.toISOString()]),
  ]);
  const activeDays = new Map();
  for (const a of act) {
    if (!activeDays.has(a.uid)) activeDays.set(a.uid, []);
    activeDays.get(a.uid).push(new Date(a.day).getTime());
  }
  const weekStart = (t) => {
    const d = new Date(t);
    d.setUTCHours(0, 0, 0, 0);
    d.setUTCDate(d.getUTCDate() - ((d.getUTCDay() + 6) % 7)); // Monday
    return d.getTime();
  };
  const cohorts = new Map();
  for (const u of users) {
    const created = new Date(u.created_at).getTime();
    if (Number.isNaN(created)) continue;
    const ws = weekStart(created);
    if (!cohorts.has(ws)) cohorts.set(ws, []);
    cohorts.get(ws).push({ id: u.id, created });
  }
  const now = Date.now();
  const out = [...cohorts.entries()].sort((a, b) => a[0] - b[0]).map(([ws, members]) => {
    const maxWeeks = Math.floor((now - ws) / (7 * DAY));
    const counts = [];
    for (let w = 0; w <= Math.min(maxWeeks, weeks); w++) {
      const lo = ws + w * 7 * DAY;
      const hi = lo + 7 * DAY;
      counts.push(members.filter((m) => (activeDays.get(m.id) || []).some((t) => t >= lo && t < hi)).length);
    }
    return { week: new Date(ws).toISOString().slice(0, 10), size: members.length, active: counts };
  });
  return { weeks, cohorts: out };
}

/** Routes under /api/admin/analytics/* (except the older /funnel). Returns true when handled. */
export async function handleAdminAnalytics(req, res, url, { isAdmin, json, pool, readJsonBody }) {
  if (!url.pathname.startsWith('/api/admin/analytics/')) return false;
  const route = url.pathname.slice('/api/admin/analytics/'.length);
  const q = (k) => url.searchParams.get(k);
  const days = () => clampDays(q('days'));
  const withX = (fn) => async () => fn(await context(pool, q('internal') === '1'));
  const get = {
    overview: withX((X) => overview(pool, days(), X)),
    event: withX((X) => eventDetail(pool, String(q('name') || '').slice(0, 80), days(), X)),
    steps: withX((X) => {
      const steps = String(q('steps') || '').split(',').map((s) => s.trim()).filter(Boolean).slice(0, 10);
      return funnel(pool, steps, days(), X);
    }),
    live: withX((X) => live(pool, Math.min(300, Math.max(10, parseInt(q('limit') || '100', 10) || 100)), X)),
    people: withX((X) => people(pool, days(), String(q('q') || '').trim().slice(0, 80) || null, X)),
    person: async () => {
      const out = await person(pool, String(q('pid') || '').slice(0, 120));
      const { users } = await excludedUsers(pool);
      return { ...out, excluded: !!out.userId && users.some((u) => u.id === out.userId) };
    },
    retention: withX((X) => retention(pool, Math.min(26, Math.max(2, parseInt(q('weeks') || '8', 10) || 8)), X)),
    exclusions: async () => (await excludedUsers(pool)).users,
  };
  // PUT /api/admin/analytics/exclusions {userId, excluded} — leave a person out of the numbers.
  const put = {
    exclusions: async () => {
      const body = (await readJsonBody(req).catch(() => ({}))) || {};
      const userId = String(body.userId || '').slice(0, 80);
      if (!/^[\w-]+$/.test(userId)) throw Object.assign(new Error('Bad user id'), { status: 400 });
      const { manual } = await excludedUsers(pool);
      const next = body.excluded ? [...new Set([...manual, userId])] : manual.filter((id) => id !== userId);
      await pool.query(`INSERT INTO settings (key, value) VALUES ($1, $2)
        ON CONFLICT (key) DO UPDATE SET value = EXCLUDED.value`, [EXCLUDED_KEY, JSON.stringify(next)]);
      return { ok: true, excluded: !!body.excluded };
    },
  };
  const handler = req.method === 'GET' ? get[route] : req.method === 'PUT' ? put[route] : null;
  if (!handler) return false;
  if (!isAdmin(req)) { json(res, { error: 'Unauthorized' }, 401); return true; }
  try {
    json(res, await handler());
  } catch (err) {
    if (!err.status) console.error('[admin analytics]', route, err.message);
    json(res, { error: err.status ? err.message : 'Analytics query failed: ' + err.message }, err.status || 500);
  }
  return true;
}
