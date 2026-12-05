/**
 * Later — mirror of Slack's "Later" list (saved messages) into Todoist (docs/DESIGN.md "Slack").
 *
 *  - Slack -> Todoist: a message saved to Later becomes a task straight away in the workspace's
 *    project (label from-slack, permalink, message text; the LLM may tidy the title). Machine and
 *    ledger key slack-later:<ws>:<channel>:<ts>.
 *  - Todoist -> Slack: when that task is completed, the message is removed from Later (stars.remove).
 *  - Slack -> Todoist: when the message leaves Later (removed, or completed there if Slack drops it
 *    from the list), the task is closed.
 *  - kv later.<ws>.items = {"<channel>:<ts>": {taskId, savedAt}}; {ignored: true} marks first-run
 *    items saved more than LATER_BASELINE_DAYS ago, which are left alone on both sides.
 *
 * Slack's public API sees Later as the legacy "stars" (saved items):
 *   stars.list   https://docs.slack.dev/reference/methods/stars.list/   ?limit&cursor (scope stars:read)
 *                -> {items: [{type: "message", channel, date_create, message: {ts, user, text, permalink}}],
 *                    response_metadata: {next_cursor}}
 *   stars.remove https://docs.slack.dev/reference/methods/stars.remove/ channel&timestamp (scope stars:write)
 * It does not expose Later's In progress / Archived / Completed states or its due dates, so the
 * mirror is on "is it on the list", not on "is it done".
 *
 * Runs inside runSlack (every 10 min), per workspace, after the reaction and mention captures.
 * A missing scope turns the mirror off for that workspace for SCOPE_RETRY_S (noted once in the run
 * log); everything else in runSlack carries on.
 */
const Later = {
  PAGE_SIZE: 100,
  MAX_PAGES: 10,
  /** New tasks per workspace per run (the rest wait for the next run). */
  MAX_CREATE: 20,
  /** Completed tasks this old are still matched back to saved messages. */
  DONE_DAYS: 14,
  /** After missing_scope, leave the workspace alone for this long. */
  SCOPE_RETRY_S: 21600,
  DEFAULT_BASELINE_DAYS: 30,

  /** First run: saved messages older than this many days are left alone (LATER_BASELINE_DAYS). */
  baselineDays() {
    const n = Number(Config.get('LATER_BASELINE_DAYS', Later.DEFAULT_BASELINE_DAYS));
    return isFinite(n) && n >= 0 ? n : Later.DEFAULT_BASELINE_DAYS;
  },

  kvKey_(ws) { return 'later.' + ws.name + '.items'; },
  offKey_(ws) { return 'later.' + ws.name + '.offUntil'; },
  prefix_(ws) { return 'slack-later:' + ws.name + ':'; },
  key_(ws, id) { return Later.prefix_(ws) + id; },

  /**
   * Saved messages (type "message" only), in Slack's order (newest save first).
   * @return {Array<{id, channel, message, savedAt}>} with `.truncated` when pages were left unread
   */
  listSaved(ws, deadline) {
    const out = [];
    let cursor = null;
    let truncated = false;
    for (let page = 0; page < Later.MAX_PAGES; page++) {
      if (page > 0 && deadline && Slack.outOfTime_(deadline)) { truncated = true; break; }
      const res = Slack.api(ws, 'stars.list', { limit: Later.PAGE_SIZE, cursor: cursor || undefined });
      (res.items || []).forEach(function (it) {
        if (!it || it.type !== 'message' || !it.message || !it.channel || !it.message.ts) return;
        const id = it.channel + ':' + it.message.ts;
        if (out.some(function (x) { return x.id === id; })) return;
        out.push({ id: id, channel: it.channel, message: it.message, savedAt: Number(it.date_create) || null });
      });
      cursor = res.response_metadata && res.response_metadata.next_cursor;
      if (!cursor) break;
      if (page === Later.MAX_PAGES - 1) truncated = true;
    }
    out.truncated = truncated;
    return out;
  },

  /**
   * One mirror pass for a workspace.
   * @param {{name, token, project}} ws
   * @param {{userId}} me Slack.me(ws)
   * @param {{deadline, stats}} ctx Slack.run context
   * @return {{created: number, closed: number, unsaved: number, ignored: number, off?: string}}
   */
  run(ws, me, ctx) {
    const r = { created: 0, closed: 0, unsaved: 0, ignored: 0 };
    const offUntil = Number(Store.kvGet(Later.offKey_(ws), 0)) || 0;
    if (offUntil > Util.now().getTime()) return r;

    let saved;
    try {
      saved = Later.listSaved(ws, ctx.deadline);
    } catch (e) {
      const code = e && e.slackError;
      if (code === 'missing_scope' || code === 'not_allowed_token_type' || code === 'method_not_supported_for_channel_type') {
        Store.kvSet(Later.offKey_(ws), Util.now().getTime() + Later.SCOPE_RETRY_S * 1000);
        r.off = 'Later mirror off for ' + ws.name + ' (' + code + '): add the stars:read and stars:write user scopes and reinstall the app';
        console.log('[later] ' + r.off);
        return r;
      }
      throw e;
    }

    const kvKey = Later.kvKey_(ws);
    const stored = Store.kvGet(kvKey, null);
    const firstRun = !stored || typeof stored !== 'object';
    const items = firstRun ? {} : stored;
    const byId = {};
    saved.forEach(function (s) { byId[s.id] = s; });

    // 1. Newly saved -> tasks (oldest save first, capped per run; first run leaves old saves alone).
    const baselineBefore = firstRun ? Util.addDays(Util.now(), -Later.baselineDays()).getTime() / 1000 : null;
    const when = function (s) { return s.savedAt || Number(s.message.ts) || 0; };
    const fresh = saved.filter(function (s) { return !items[s.id]; }).sort(function (a, b) { return when(a) - when(b); });
    const toCreate = [];
    fresh.forEach(function (s) {
      if (baselineBefore !== null && when(s) < baselineBefore) {
        items[s.id] = { ignored: true, savedAt: s.savedAt };
        r.ignored++;
        return;
      }
      if (toCreate.length < Later.MAX_CREATE) toCreate.push(s);
    });
    const list = toCreate.map(function (s) {
      return { key: Later.key_(ws, s.id), channel: s.channel, message: s.message, note: 'saved to Later' };
    });
    const suggestions = Slack.suggestTitles_(ws, me, list, ctx);
    for (let i = 0; i < list.length; i++) {
      if (Slack.outOfTime_(ctx.deadline)) { ctx.stats.stoppedEarly = true; break; }
      const f = list[i];
      try {
        const made = Slack.createTodoTask_(ws, me, f, suggestions[f.key] || null);
        if (made.taskId) items[toCreate[i].id] = { taskId: made.taskId, savedAt: toCreate[i].savedAt };
        if (made.created) { r.created++; ctx.stats.created++; }
        ctx.stats.seen++;
      } catch (e) {
        Slack.recordError_(f.key, e, ctx.stats);
      }
    }

    // 2. Completed in Todoist -> remove from Later.
    const prefix = Later.prefix_(ws);
    let done = [];
    try {
      done = Todoist.completedTasks(Later.DONE_DAYS) || [];
    } catch (e) {
      console.log('[later] completed tasks unavailable for ' + ws.name + ': ' + Slack.errText_(e));
    }
    done.forEach(function (t) {
      const m = t ? Todoist.parseMachineLine(t.description) : null;
      if (!m || typeof m.key !== 'string' || m.key.indexOf(prefix) !== 0) return;
      const id = m.key.slice(prefix.length);
      const entry = items[id];
      if (entry && entry.taskId && String(entry.taskId) !== String(t.id)) return; // another task owns it now
      if (byId[id]) {
        if (Slack.outOfTime_(ctx.deadline)) { ctx.stats.stoppedEarly = true; return; }
        if (!Later.unsave_(ws, byId[id])) return;
        r.unsaved++;
        delete byId[id];
        Later.ledger_(m.key, t.id, 'completed in Todoist; removed from Later');
      }
      if (entry) delete items[id];
    });

    // 3. Gone from Later -> close the task. Only when the whole list was read.
    if (!saved.truncated) {
      Object.keys(items).forEach(function (id) {
        if (byId[id]) return;
        const entry = items[id];
        if (!entry || entry.ignored || !entry.taskId) { delete items[id]; return; }
        if (Slack.outOfTime_(ctx.deadline)) { ctx.stats.stoppedEarly = true; return; }
        try {
          Todoist.closeTask(entry.taskId);
          r.closed++;
          Later.ledger_(Later.key_(ws, id), entry.taskId, 'removed from Later; task closed');
          delete items[id];
        } catch (e) {
          if (e && e.status === 404) { delete items[id]; return; } // task deleted by hand
          console.log('[later] could not close task ' + entry.taskId + ' (' + ws.name + ' ' + id + '): ' + Slack.errText_(e));
        }
      });
    }

    Store.kvSet(kvKey, items);
    return r;
  },

  /** stars.remove; an item that is already gone counts as removed. */
  unsave_(ws, s) {
    try {
      Slack.api(ws, 'stars.remove', { channel: s.channel, timestamp: s.message.ts }, 'post');
      return true;
    } catch (e) {
      const code = e && e.slackError;
      if (code === 'not_starred' || code === 'message_not_found' || code === 'no_item_specified') return true;
      console.log('[later] could not remove from Later (' + ws.name + ' ' + s.id + '): ' + Slack.errText_(e));
      return false;
    }
  },

  ledger_(key, taskId, note) {
    try {
      Store.ledgerPut({ key: key, source: 'slack', outcome: 'tasks', taskIds: [String(taskId)], note: note });
    } catch (e) {
      console.log('[later] ledger write failed: ' + Slack.errText_(e));
    }
  },

  /** "ISC Later: 2 task(s) created, 1 closed, 1 removed from Later" or null when nothing happened. */
  summary(ws, r) {
    const parts = [];
    if (r.created) parts.push(r.created + ' task(s) created');
    if (r.closed) parts.push(r.closed + ' closed');
    if (r.unsaved) parts.push(r.unsaved + ' removed from Later');
    if (r.ignored) parts.push(r.ignored + ' older save(s) left alone');
    return parts.length ? ws.name + ' Later: ' + parts.join(', ') : null;
  }
};
