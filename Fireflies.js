/**
 * Fireflies — Fireflies.ai GraphQL client that returns normalised Meeting objects
 * (docs/DESIGN.md "Meeting"). Backup source to Granola; only used when at least one Fireflies
 * account is configured (FIREFLIES_API_KEY and/or FIREFLIES_API_KEYS, see Config.firefliesAccounts).
 * Every account is listed; a meeting recorded by two accounts comes back twice (different ids,
 * same `source`, different `account`) and Dedupe.mergeMeetings merges the pair.
 * Replaces the old recap-email parser entirely.
 *
 * API reference: https://docs.fireflies.ai/ (GraphQL endpoint https://api.fireflies.ai/graphql,
 * `Authorization: Bearer <FIREFLIES_API_KEY>`).
 *   Query `transcripts(fromDate: DateTime, toDate: DateTime, limit: Int (max 50), skip: Int,
 *     user_id: String, mine: Boolean)` -- https://docs.fireflies.ai/graphql-api/query/transcripts
 *     `user_id` = "meetings that have this user ID as the organizer or participant"; `mine` =
 *     "meetings that have the API key owner as the organizer" (organizer ONLY, so it would drop
 *     meetings Alex merely attended -- not used). No sort order is documented.
 *   Query `user` without id -> the API key owner {user_id email name}
 *     https://docs.fireflies.ai/graphql-api/query/user
 *   Query `transcript(id: String!)`
 *     https://docs.fireflies.ai/graphql-api/query/transcript
 *   Transcript fields used: id title date (epoch ms) duration (minutes) organizer_email
 *     participants [String] meeting_attendees{displayName email name}
 *     summary{overview action_items} sentences{speaker_name text start_time (seconds)} transcript_url
 *     https://docs.fireflies.ai/schema/transcript
 * GraphQL errors arrive as HTTP 200 with an `errors` array; they are thrown as Errors here.
 *
 * Ownership warning: summary.action_items is grouped under speaker names (e.g. "**Alex Blundell**")
 * and is UNRELIABLE for ownership. It is passed through as actionItemsText for the extractor
 * as a hint only. Speaker mapping: identity.myNames -> "me"; identity.notMe and any other real
 * name -> "them"; no name, generic "Speaker N", or a bare first name shared with Alex
 * (e.g. just "Alex") -> "unknown".
 *
 * Whose meetings: on a team/Business key `transcripts` can include teammates' meetings, so the
 * listing is filtered server-side with `user_id` = the key owner's id (from `user`, cached 6h),
 * and client-side: a meeting that lists emails but none of identity.myEmails is dropped.
 *
 * Rate limits (https://docs.fireflies.ai/fundamentals/limits): Free 50 requests/day, Pro 500/day,
 * Business 60/min. listSince makes 1 `user` call per 6h, 1 list call per 50 meetings and 1
 * `transcript` call per meeting whose sentences it fetches; pass needTranscript/transcriptGraceMs
 * to skip sentences for meetings the caller will not process yet.
 */
const Fireflies = {
  URL: 'https://api.fireflies.ai/graphql',
  PAGE_SIZE: 50,
  MAX_PAGES: 40,
  /** Listing pages allowed after the deadline expires before the listing counts as incomplete. */
  LIST_OVERRUN_PAGES: 3,
  USER_CACHE_KEY: 'fireflies.ownerUserId',
  USER_CACHE_SECONDS: 21600,
  /** Owner user_id per API key (memory cache for this execution). */
  ownerIds_: {},

  LIST_FIELDS_: 'id title date duration organizer_email participants ' +
    'meeting_attendees { displayName email name } summary { overview action_items } transcript_url',

  /** Configured accounts [{name, key}] (Config.firefliesAccounts). */
  accounts() {
    return Config.firefliesAccounts();
  },

  /** True when at least one Fireflies account is configured. */
  enabled() {
    return Fireflies.accounts().length > 0;
  },

  /** `key` itself, else the first account's key, else the Missing Script Property error. */
  key_(key) {
    if (key) return key;
    const a = Fireflies.accounts();
    return a.length ? a[0].key : Config.require('FIREFLIES_API_KEY');
  },

  /**
   * POST a GraphQL query as `key` (default: the first account); returns `data`.
   * Throws on HTTP errors (via Http) or GraphQL `errors`.
   */
  graphql(query, variables, key) {
    const res = Http.fetchJson(Fireflies.URL, {
      method: 'post',
      headers: { Authorization: 'Bearer ' + Fireflies.key_(key) },
      payload: { query: query, variables: variables || {} }
    }) || {};
    if (res.errors && res.errors.length) {
      const msg = res.errors.map(function (e) { return e && e.message ? e.message : String(e); }).join('; ');
      const err = new Error('Fireflies GraphQL error: ' + msg);
      err.name = 'GraphQLError';
      err.errors = res.errors;
      throw err;
    }
    return res.data || {};
  },

  /**
   * The owner user_id of the account behind `key` (default: the first account), cached in memory
   * and CacheService (6h, one entry per key), or null when the `user` query fails (the
   * client-side email guard still applies then).
   */
  ownerUserId(key) {
    const k = Fireflies.key_(key);
    if (Fireflies.ownerIds_[k] !== undefined) return Fireflies.ownerIds_[k];
    let cache = null;
    try { cache = CacheService.getScriptCache(); } catch (e) { cache = null; }
    const cacheKey = Fireflies.cacheKey_(k);
    const hit = cache ? cache.get(cacheKey) : null;
    if (hit) { Fireflies.ownerIds_[k] = hit; return hit; }
    let id = null;
    try {
      const u = Fireflies.graphql('query User { user { user_id email name } }', {}, k).user;
      id = u && u.user_id ? String(u.user_id) : null;
    } catch (e) {
      console.log('[Fireflies] owner lookup failed; listing without user_id: ' + (e && e.message));
      id = null;
    }
    Fireflies.ownerIds_[k] = id;
    if (id && cache) {
      try { cache.put(cacheKey, id, Fireflies.USER_CACHE_SECONDS); } catch (e) { /* best effort */ }
    }
    return id;
  },

  /** CacheService key for an API key's owner id (the key itself is never stored). */
  cacheKey_(key) {
    return Fireflies.USER_CACHE_KEY + '.' + Util.hash(key, 12);
  },

  /**
   * Raw transcript list (no sentences) since `fromDate`, paging with limit/skip, filtered to the
   * key owner's meetings (user_id). The returned array carries `complete`: false when paging was
   * cut (deadline overrun or maxPages) and more meetings may exist.
   * @param {{fromDate?: (Date|string), toDate?: (Date|string), limit?: number, maxPages?: number,
   *          userId?: (string|null), key?: string, deadline?: {expired: function(): boolean}}} [opts]
   *   key: the account's API key (default: the first account).
   *   userId: override the owner filter (null = no server-side filter).
   *   deadline: once expired, at most LIST_OVERRUN_PAGES more pages are fetched.
   */
  listTranscripts(opts) {
    const o = opts || {};
    const limit = Math.min(Fireflies.PAGE_SIZE, o.limit || Fireflies.PAGE_SIZE);
    const maxPages = o.maxPages || Fireflies.MAX_PAGES;
    const key = Fireflies.key_(o.key);
    const userId = o.userId !== undefined ? o.userId : Fireflies.ownerUserId(key);
    const q = 'query Transcripts($fromDate: DateTime, $toDate: DateTime, $limit: Int, $skip: Int, $userId: String) {' +
      ' transcripts(fromDate: $fromDate, toDate: $toDate, limit: $limit, skip: $skip, user_id: $userId) { ' +
      Fireflies.LIST_FIELDS_ + ' } }';
    const out = [];
    const seen = {};
    let complete = false;
    let overrun = 0;
    for (let page = 0; page < maxPages; page++) {
      if (page > 0 && o.deadline && o.deadline.expired() && ++overrun > Fireflies.LIST_OVERRUN_PAGES) break;
      const vars = { limit: limit, skip: page * limit };
      const from = Fireflies.iso_(o.fromDate);
      const to = Fireflies.iso_(o.toDate);
      if (from) vars.fromDate = from;
      if (to) vars.toDate = to;
      if (userId) vars.userId = userId;
      const list = Fireflies.graphql(q, vars, key).transcripts || [];
      list.forEach(function (t) {
        if (!t || !t.id || seen[t.id]) return;
        seen[t.id] = true;
        out.push(t);
      });
      if (list.length < limit) { complete = true; break; }
    }
    out.complete = complete;
    return out;
  },

  /**
   * Client-side guard: false when the meeting lists emails (organizer, participants,
   * attendees) and none of them is one of identity.myEmails.
   */
  isMine_(raw) {
    const emails = [];
    if (raw.organizer_email) emails.push(raw.organizer_email);
    (raw.participants || []).forEach(function (p) {
      String(p || '').split(/[,;]/).forEach(function (x) { if (x.trim()) emails.push(x); });
    });
    (raw.meeting_attendees || []).forEach(function (a) { if (a && a.email) emails.push(a.email); });
    const parsed = emails.map(function (e) { return Util.parseEmail(String(e)); }).filter(Boolean);
    if (!parsed.length) return true;
    return parsed.some(function (e) { return Config.isMyEmail(e); });
  },

  /**
   * One raw transcript including sentences, or null if Fireflies returns none. With `key` the
   * query goes to that account; without it every account is tried in order.
   */
  getTranscript(id, key) {
    const q = 'query Transcript($id: String!) { transcript(id: $id) { ' + Fireflies.LIST_FIELDS_ +
      ' sentences { speaker_name text start_time } } }';
    if (key) return Fireflies.graphql(q, { id: String(id) }, key).transcript || null;
    const accounts = Fireflies.accounts();
    if (!accounts.length) return Fireflies.graphql(q, { id: String(id) }).transcript || null;
    for (let i = 0; i < accounts.length; i++) {
      const raw = Fireflies.graphql(q, { id: String(id) }, accounts[i].key).transcript;
      if (raw) return raw;
    }
    return null;
  },

  /** One transcript as a Meeting (with transcript), or null; every account is tried in order. */
  get(id) {
    const accounts = Fireflies.accounts();
    if (!accounts.length) {
      const raw = Fireflies.getTranscript(id);
      return raw ? Fireflies.toMeeting(raw) : null;
    }
    for (let i = 0; i < accounts.length; i++) {
      const raw = Fireflies.getTranscript(id, accounts[i].key);
      if (raw) return Fireflies.toMeeting(raw, accounts[i].name);
    }
    return null;
  },

  /**
   * Meetings recorded since `fromDate`, oldest first.
   * By default meetings without a summary yet (still processing) are skipped so a later run
   * picks them up, meetings that are not Alex's (isMine_) are dropped, and each meeting's
   * sentences are fetched as its transcript, OLDEST FIRST.
   *
   * Never silently short: if the listing itself is cut at the deadline, this throws
   * (name 'FirefliesIncompleteError') so the caller keeps its cursor. When the deadline expires
   * during the per-meeting sentence fetches, the remaining (newer) meetings are still returned,
   * with transcript null and `deferred: true`, `transcriptDeferred: 'deadline'`; the caller must
   * not process them this run (Meetings' own deadline check treats them as pending).
   * Meetings skipped by needTranscript/transcriptGraceMs come back with transcript null and
   * `transcriptDeferred: 'caller'` / `'grace'` (NOT `deferred`).
   * @param {(Date|string)} fromDate
   * @param {{transcripts?: boolean, includeUnsummarised?: boolean, skipIds?: function(string): boolean,
   *          needTranscript?: function(string, Date): boolean, transcriptGraceMs?: number,
   *          toDate?: (Date|string), deadline?: {expired: function(): boolean}}} [opts]
   *   skipIds(id) -> true to skip (e.g. already in the ledger) before fetching sentences.
   *   needTranscript(id, start) -> false to skip the sentences fetch for that meeting.
   *   transcriptGraceMs: skip the sentences fetch for meetings that started less than this ago
   *     (e.g. Fireflies-only recordings the caller defers while waiting for Granola).
   * @return {Object[]} Meetings
   */
  listSince(fromDate, opts) {
    const o = opts || {};
    const withTranscripts = o.transcripts !== false;
    const accounts = Fireflies.accounts();
    if (!accounts.length) Fireflies.key_(); // throws the Missing Script Property error
    const nowMs = Util.now().getTime();
    const candidates = [];
    accounts.forEach(function (acct) {
      const raws = Fireflies.listTranscripts({ fromDate: fromDate, toDate: o.toDate, deadline: o.deadline, key: acct.key });
      if (raws.complete === false && o.deadline && o.deadline.expired()) {
        const err = new Error('Fireflies listing incomplete at deadline (' + acct.name + ': ' + raws.length + ' listed); will retry');
        err.name = 'FirefliesIncompleteError';
        throw err;
      }
      raws.forEach(function (raw) {
        if (o.skipIds && o.skipIds(String(raw.id))) return;
        if (!o.includeUnsummarised && !Fireflies.hasSummary_(raw)) return;
        if (!Fireflies.isMine_(raw)) {
          console.log('[Fireflies] skipping ' + raw.id + ' (' + acct.name + '): none of my emails among its participants');
          return;
        }
        candidates.push({ raw: raw, start: Fireflies.date_(raw.date), account: acct });
      });
    });
    candidates.sort(function (a, b) {
      return (a.start ? a.start.getTime() : 0) - (b.start ? b.start.getTime() : 0);
    });
    const out = [];
    let cut = false;
    candidates.forEach(function (c) {
      const raw = c.raw;
      const name = c.account.name;
      if (!withTranscripts) { out.push(Fireflies.toMeeting(raw, name)); return; }
      let skip = null;
      if (o.transcriptGraceMs && c.start && nowMs - c.start.getTime() < o.transcriptGraceMs) skip = 'grace';
      else if (o.needTranscript && o.needTranscript(String(raw.id), c.start) === false) skip = 'caller';
      if (skip) {
        const m = Fireflies.toMeeting(raw, name);
        m.transcriptDeferred = skip;
        out.push(m);
        return;
      }
      if (!cut && o.deadline && o.deadline.expired()) cut = true;
      if (cut) {
        const m = Fireflies.toMeeting(raw, name);
        m.deferred = true;
        m.transcriptDeferred = 'deadline';
        out.push(m);
        return;
      }
      let full = raw;
      try {
        full = Fireflies.getTranscript(raw.id, c.account.key) || raw;
      } catch (e) {
        console.log('[Fireflies] transcript ' + raw.id + ' failed: ' + (e && e.message));
        full = raw;
      }
      out.push(Fireflies.toMeeting(full, name));
    });
    out.sort(function (a, b) { return a.start.getTime() - b.start.getTime(); });
    return out;
  },

  /** Raw Fireflies transcript -> Meeting; `account` is the configured account name it came from. */
  toMeeting(raw, account) {
    const start = Fireflies.date_(raw.date) || Util.now();
    const minutes = Number(raw.duration);
    const end = isFinite(minutes) && minutes > 0 ? new Date(start.getTime() + Math.round(minutes * 60000)) : null;
    const summary = raw.summary || {};
    const actionItems = Fireflies.text_(summary.action_items);
    return {
      key: 'fireflies:' + raw.id,
      source: 'fireflies',
      account: account || null,
      sourceId: String(raw.id),
      title: String(raw.title || 'Untitled meeting').trim(),
      start: start,
      end: end,
      url: raw.transcript_url || ('https://app.fireflies.ai/view/' + encodeURIComponent(raw.id)),
      attendees: Fireflies.attendees_(raw),
      organizerEmail: raw.organizer_email ? Util.parseEmail(raw.organizer_email) : null,
      calendarEventId: null,
      summaryMarkdown: Fireflies.summaryMarkdown_(summary),
      actionItemsText: actionItems || null,
      transcript: Array.isArray(raw.sentences) ? Fireflies.mapSentences(raw.sentences) : null,
      alsoRecordedBy: [],
      updatedAt: null
    };
  },

  /**
   * sentences -> [{speaker, name, text, t}], merging consecutive sentences by the same speaker
   * (keeps the first start time) to keep the prompt compact.
   */
  mapSentences(sentences) {
    const out = [];
    (sentences || []).forEach(function (s) {
      if (!s) return;
      const text = String(s.text || '').trim();
      if (!text) return;
      const name = s.speaker_name ? String(s.speaker_name).trim() || null : null;
      const t = Number(s.start_time);
      const last = out[out.length - 1];
      if (last && last.name === name) {
        last.text += ' ' + text;
        return;
      }
      out.push({
        speaker: Fireflies.speakerOf_(name),
        name: name,
        text: text,
        t: s.start_time !== null && s.start_time !== undefined && isFinite(t) ? Math.max(0, Math.round(t)) : null
      });
    });
    return out;
  },

  speakerOf_(name) {
    if (!name || /^speaker(\s*[a-z0-9]+)?$/i.test(name)) return 'unknown';
    if (Config.isNotMe(name)) return 'them';
    if (Config.isMyName(name)) return 'me';
    const n = name.trim().toLowerCase();
    const ambiguous = Config.identity().myNames.some(function (m) {
      return String(m).trim().split(/\s+/)[0].toLowerCase() === n;
    });
    return ambiguous ? 'unknown' : 'them';
  },

  hasSummary_(raw) {
    const s = raw && raw.summary;
    return !!(s && (Fireflies.text_(s.overview) || Fireflies.text_(s.action_items)));
  },

  summaryMarkdown_(summary) {
    const parts = [];
    const overview = Fireflies.text_(summary.overview);
    const items = Fireflies.text_(summary.action_items);
    if (overview) parts.push(overview);
    if (items) parts.push('### Action items\n' + items);
    return parts.join('\n\n');
  },

  /** Fireflies text fields are usually strings; tolerate arrays. */
  text_(v) {
    if (v === null || v === undefined) return '';
    if (Array.isArray(v)) return v.map(function (x) { return String(x).trim(); }).filter(Boolean).join('\n');
    return String(v).trim();
  },

  /** meeting_attendees merged with participants (emails; sometimes one comma-joined string). */
  attendees_(raw) {
    const out = [];
    const byEmail = {};
    const add = function (name, emailRaw) {
      const email = emailRaw ? Util.parseEmail(emailRaw) : null;
      const nm = name ? String(name).trim() || null : null;
      if (email) {
        if (byEmail[email]) {
          if (!byEmail[email].name && nm) byEmail[email].name = nm;
          return;
        }
        byEmail[email] = { name: nm, email: email };
        out.push(byEmail[email]);
      } else if (nm && !out.some(function (x) { return !x.email && x.name === nm; })) {
        out.push({ name: nm, email: null });
      }
    };
    (raw.meeting_attendees || []).forEach(function (a) {
      if (a) add(a.displayName || a.name, a.email);
    });
    (raw.participants || []).forEach(function (p) {
      String(p || '').split(/[,;]/).forEach(function (part) {
        if (part.trim()) add(null, part);
      });
    });
    return out;
  },

  /** `date` is epoch milliseconds (number or numeric string); ISO strings also accepted. */
  date_(v) {
    if (v === null || v === undefined || v === '') return null;
    if (typeof v === 'number' || /^\d+(\.\d+)?$/.test(String(v))) {
      const d = new Date(Number(v));
      return isNaN(d.getTime()) ? null : d;
    }
    return Util.parseDate(v);
  },

  iso_(v) {
    if (v === null || v === undefined || v === '') return null;
    const d = Util.parseDate(v);
    return d ? d.toISOString() : null;
  }
};
