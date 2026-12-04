"""Settings panel: calendar accounts (the Calendars group).

Add a calendar source (Google Calendar, Microsoft 365, an iCloud or other CalDAV server, Apple Calendar on this Mac) with
the capability each path really has, pick its credential by binding id (never a password or token), refresh the calendar
list, choose which calendars VOOL reads and which one takes new events, opt in to sync and alerts, set the default lead
time, sync now, disconnect, reconnect and remove. Every state an attempt proved is shown with its recovery step.

The panel only calls the account routes (core/web/api/service.py -> core/operator/calendar_accounts.py) and renders what
they return; calendar names and account labels are provider data and are always written as text, never as markup.
Namespace ``window.VoolCalendarSettings``; prefix ``vcs-``.
"""
from __future__ import annotations

_CSS = """
.vcs-root{display:flex;flex-direction:column;gap:10px}
.vcs-note,.vcs-detail{font-size:12px;color:var(--muted,#9aa1af)}
.vcs-status{font-size:12px;min-height:16px;color:var(--muted,#9aa1af)}
.vcs-bad{color:var(--bad,#f2545b)}
.vcs-card,.vcs-add{border:1px solid var(--border,#262b35);border-radius:10px;padding:10px 12px;display:flex;flex-direction:column;gap:8px}
.vcs-head{display:flex;align-items:center;gap:8px;flex-wrap:wrap}
.vcs-chip{font-size:11px;padding:2px 8px;border-radius:999px;border:1px solid var(--border,#262b35);color:var(--muted,#9aa1af)}
.vcs-connected{color:var(--ok,#3ecf8e);border-color:var(--ok,#3ecf8e)}
.vcs-revoked,.vcs-denied,.vcs-unreadable,.vcs-provider_error,.vcs-unsupported,.vcs-egress_refused{color:var(--bad,#f2545b);border-color:var(--bad,#f2545b)}
.vcs-recovery{font-size:12px;color:var(--ink,#e8eaf0)}
.vcs-card>.vcs-btn{align-self:flex-start}
.vcs-row{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px}
.vcs-cals{display:flex;flex-direction:column;gap:4px}
.vcs-cal{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px}
.vcs-gone{opacity:.6}
.vcs-toggle{display:inline-flex;align-items:center;gap:6px;font-size:13px}
.vcs-input{font-size:13px}
.vcs-title{font-weight:600;font-size:13px}
.vcs-form{display:flex;flex-direction:column;gap:8px}
.vcs-field{display:flex;align-items:center;gap:8px;flex-wrap:wrap;font-size:13px}
.vcs-field[hidden]{display:none}
.vcs-empty{font-size:12px;color:var(--muted,#9aa1af);padding:4px 0}
"""

_JS = r"""
(function(){
if (window.VoolCalendarSettings) return;
// Strings resolve through the page's i18n catalog (VOOLT, defined before this fragment
// loads); the fallback literals are the English catalog source. Calendar names, account
// labels, provider names and ids are PROVIDER DATA and always pass through untranslated.
function CT(key, fallback){
  try { if (typeof VOOLT === 'function') { var t = VOOLT(key); if (t && t !== key) return t; } } catch (e) {}
  return fallback;
}
/* The {param}-carrying twin: the page's formatter resolves the locale's placeholders; the
   inline English fallback formats identically when no bundle ships, so a placeholder never
   reaches the panel raw. */
function CTF(key, fallback, params){
  var t = CT(key, fallback);
  try {
    if (typeof VOOLFMT === 'function') return VOOLFMT(t, params || {});
  } catch (e) {}
  return String(t).replace(/\{(\w+)\}/g, function(m, name){ return (params && params[name] != null) ? String(params[name]) : m; });
}
// English pages show the corrected English for keys whose catalog text is out of date (developer words such
// as "binding", a pointer to "Keys" for a section called Connections); other locales keep their translation
// through CT until the catalog carries the corrected source.
function pageIsEnglish(){
  /* English only when the page says so; an unknown language keeps the catalog text. */
  var lang = String((document.documentElement && document.documentElement.lang)
    || (window.VOOL_I18N && window.VOOL_I18N.locale) || '').toLowerCase();
  return lang === 'en' || lang.indexOf('en-') === 0;
}
function CE(key, english){ return pageIsEnglish() ? english : CT(key, english); }
function isMacPlatform(){
  var p = String((navigator.userAgentData && navigator.userAgentData.platform) || navigator.platform || '');
  return /mac/i.test(p);
}
function stateText(status, raw){
  var key = {configured: 'vcs.state.configured', connected: 'vcs.state.connected', stale: 'vcs.state.stale',
             revoked: 'vcs.state.revoked', denied: 'vcs.state.denied', rate_limited: 'vcs.state.rate_limited',
             offline: 'vcs.state.offline', egress_refused: 'vcs.state.egress_refused', unreadable: 'vcs.state.unreadable',
             calendar_missing: 'vcs.state.calendar_missing', unsupported: 'vcs.state.unsupported',
             provider_error: 'vcs.state.provider_error', disconnected: 'vcs.state.disconnected'}[status];
  return key ? CT(key, raw) : raw;
}
/* The next step for an account's state, in the page's language. It names what is on this card (Refresh
   calendar list, Reconnect, Remove account) rather than sending the reader to "Settings", where they already are.
   The server's English text is the fallback for a state the catalog does not know. */
function recoveryText(status, raw){
  var key = {configured: 'vcs.recovery.configured', stale: 'vcs.recovery.stale', revoked: 'vcs.recovery.revoked',
             denied: 'vcs.recovery.denied', rate_limited: 'vcs.recovery.rate_limited', offline: 'vcs.recovery.offline',
             egress_refused: 'vcs.recovery.egress_refused', unreadable: 'vcs.recovery.unreadable',
             calendar_missing: 'vcs.recovery.calendar_missing', unsupported: 'vcs.recovery.unsupported',
             provider_error: 'vcs.recovery.provider_error', disconnected: 'vcs.recovery.disconnected'}[status];
  return key ? CT(key, raw) : raw;
}
function h(tag, cls, text){ var n = document.createElement(tag); if (cls) n.className = cls; if (text != null) n.textContent = text; return n; }
function request(method, url, body){
  var options = {method: method, headers: {'Accept': 'application/json'}};
  if (body !== undefined) { options.headers['Content-Type'] = 'application/json'; options.body = JSON.stringify(body); }
  return fetch(url, options).then(function(r){
    return r.json().catch(function(){ return {}; }).then(function(j){ j = j || {}; if (j.ok === undefined) j.ok = r.ok; j.http_status = r.status; return j; });
  });
}
function button(text, onClick){ var b = h('button', 'btn vcs-btn', text); b.type = 'button'; b.addEventListener('click', onClick); return b; }
function toggle(text, on, onChange){
  var label = h('label', 'vcs-toggle'); var box = h('input'); box.type = 'checkbox'; box.checked = !!on;
  if (onChange) box.addEventListener('change', function(){ onChange(box.checked); });
  label.appendChild(box); label.appendChild(h('span', null, text)); return label;
}
function parseMinutes(raw){
  var parts = String(raw || '').split(',').map(function(p){ return p.trim(); }).filter(Boolean);
  var values = parts.map(Number);
  if (values.some(function(v){ return !isFinite(v) || v < 0 || Math.floor(v) !== v; })) return null;
  return values;
}
function mountInto(host){
  host.textContent = '';
  var root = h('div', 'vcs-root');
  host.appendChild(root);
  root.appendChild(h('div', 'vcs-note', CE('vcs.note.intro', 'VOOL reads only the calendars you choose, and only after you turn sync on. No password or token is typed or shown here.')));
  var status = h('div', 'vcs-status', CT('vcs.status.loading', 'Loading calendar accounts…'));
  var list = h('div', 'vcs-list');
  var addBox = h('div', 'vcs-add');
  root.appendChild(status); root.appendChild(list); root.appendChild(addBox);
  var view = null;
  function say(text, bad){ status.textContent = text || ''; status.className = 'vcs-status' + (bad ? ' vcs-bad' : ''); }
  function load(){
    return request('GET', '/api/calendar/accounts').then(function(j){
      if (!j.ok) { say(CTF('vcs.status.unavailable', 'Calendar accounts are unavailable: {reason}', {reason: (j.error || j.detail || ('HTTP ' + j.http_status))}), true); return; }
      view = j; paint();
      /* Settings' status card reads the same answer. */
      try { document.dispatchEvent(new CustomEvent('vool:source-read', {detail: {url: '/api/calendar/accounts', data: j}})); } catch (e) {}
      say('');   /* loaded: the "Loading…" line must not stay above a list that is already drawn */
    }).catch(function(){ say(CT('notif.no_answer', 'VOOL did not answer; nothing was changed.'), true); });
  }
  /* The outbound switch is the master over online calendars: while it is off nothing is fetched (not the
     background sync, not Sync now, not Refresh calendar list), and the panel says so with the way to the switch. */
  function onlineOffText(){ return CT('vcs.online_off', 'Online access is off, so VOOL does not read calendars from the internet. Calendars on this computer keep working.'); }
  function isOnlineOff(j){ return !!j && (j.reason === 'online_access_off' || j.status === 'online_access_off'); }
  function onlineSwitchLink(){
    var go = button(CT('online_access.open_setting', 'Open \u201cGo online on its own\u201d'), function(){ location.hash = '#permissions/automatic_checks'; });
    go.setAttribute('data-testid', 'vcs-online-setting');
    return go;
  }
  function act(url, body, done){
    say(CT('vns.status.working', 'Working…'));
    return request('POST', url, body).then(function(j){
      return load().then(function(){
        if (isOnlineOff(j)) say(onlineOffText());
        else if (!j.ok) say(j.detail || j.recovery || j.reason || CT('vns.status.failed', 'That did not work.'), true);
        else say(done || CT('vcs.status.done', 'Done.'));
        return j;
      });
    }).catch(function(){ say(CT('notif.no_answer', 'VOOL did not answer; nothing was changed.'), true); });
  }
  function paint(){
    list.textContent = '';
    if (view.online_access === false) {
      var off = h('div', 'vcs-row');
      off.setAttribute('data-testid', 'vcs-online-off');
      off.appendChild(h('span', 'vcs-note', onlineOffText()));
      off.appendChild(onlineSwitchLink());
      list.appendChild(off);
    }
    var accounts = view.accounts || [];
    if (!accounts.length) list.appendChild(h('div', 'vcs-empty', CT('vcs.empty.accounts', 'No calendar accounts yet. Add one below.')));
    accounts.forEach(function(account){ list.appendChild(accountCard(account)); });
    paintAdd();
  }
  function accountCard(account){
    var capability = account.capability || {};
    var card = h('div', 'vcs-card');
    var head = h('div', 'vcs-head');
    head.appendChild(h('strong', null, account.label || capability.label || account.provider));
    /* "Connected" and "Last good sync" are said only once VOOL has really read this account: a sync
       with nothing chosen reports success without contacting the server, so an address that does not
       answer would otherwise look connected. */
    var readCals = (account.calendars || []).filter(function(c){ return c.present !== false; });
    var unconfirmed = account.status === 'connected' && !readCals.length;
    head.appendChild(unconfirmed
      ? h('span', 'vcs-chip vcs-configured', CE('vcs.state.unconfirmed', 'Not confirmed yet'))
      : h('span', 'vcs-chip vcs-' + account.status, stateText(account.status, account.status)));
    card.appendChild(head);
    /* The source line, without repeating the title when the account has no name of its own; the sign-in is
       named as provider data through CTF (CT would leave a literal "{binding}" in the line). */
    var title = account.label || capability.label || account.provider;
    var source = capability.label || account.provider;
    var detail = (source !== title ? source : '') + (account.credential_binding ? (source !== title ? ' · ' : '') + CTF('vcs.detail.binding', 'credential binding {binding}', {binding: account.credential_binding}) : '');
    if (detail) card.appendChild(h('div', 'vcs-detail', detail));
    if (account.recovery) card.appendChild(h('div', 'vcs-recovery', recoveryText(account.status, account.recovery)));
    if (account.status_detail) card.appendChild(h('div', 'vcs-detail', account.status_detail));
    /* A Mac permission step opens the Mac's own System Settings on the Calendars pane: the words alone
       sent the owner looking for "Privacy & Security" inside VOOL. */
    if (account.provider === 'eventkit' && account.status_detail && account.status !== 'connected') {
      var macBtn = button(CT('vcs.btn.mac_settings', 'Open Mac settings'), function(){
        request('POST', '/api/system/open-mac-settings', {pane: 'calendars'}).then(function(j){
          if (j && j.ok) say(CT('vcs.saved.mac_settings', 'System Settings is open on Calendars. Turn VOOL on there, then choose Refresh calendar list.'));
          else say(CT('vns.status.failed', 'That did not work.'), true);
        }).catch(function(){ say(CT('notif.no_answer', 'VOOL did not answer; nothing was changed.'), true); });
      });
      macBtn.setAttribute('data-testid', 'vcs-mac-settings');
      card.appendChild(macBtn);
    }
    if (account.status === 'disconnected') {
      card.appendChild(button(CT('vcs.btn.reconnect', 'Reconnect'), function(){ act('/api/calendar/accounts/reconnect', {account_id: account.account_id}, CT('vcs.saved.reconnected', 'Reconnected. Choose calendars and turn sync on to fetch again.')); }));
      card.appendChild(removeButton(account, title));
      return card;
    }
    var toggles = h('div', 'vcs-row');
    toggles.appendChild(toggle(CT('vcs.toggle.sync', 'Sync this account'), account.sync_enabled, function(on){
      act('/api/calendar/accounts/opt-in', {account_id: account.account_id, sync_enabled: on}, on ? CT('vcs.saved.sync_on', 'Sync is on.') : CT('vcs.saved.sync_off', 'Sync is off.'));
    }));
    toggles.appendChild(toggle(CT('vcs.toggle.alerts', 'Alerts from this account'), account.alerts_enabled, function(on){
      act('/api/calendar/accounts/opt-in', {account_id: account.account_id, alerts_enabled: on}, on ? CT('vcs.saved.alerts_on', 'Alerts are on.') : CT('vcs.saved.alerts_off', 'Alerts are off; pending alerts from this account were cancelled.'));
    }));
    card.appendChild(toggles);
    var lead = h('div', 'vcs-row');
    lead.appendChild(h('span', null, CT('vcs.lead.label', 'Alert')));
    var leadInput = h('input', 'vcs-input');
    leadInput.size = 8;
    leadInput.value = (account.default_lead_minutes || []).join(', ');
    leadInput.setAttribute('aria-label', CT('vcs.lead.aria', 'Minutes before each event, separated by commas'));
    lead.appendChild(leadInput);
    lead.appendChild(h('span', null, CT('vcs.lead.after', 'minutes before each event')));
    lead.appendChild(button(CT('vns.btn.save', 'Save'), function(){
      var values = parseMinutes(leadInput.value);
      if (values === null) { say(CT('vcs.lead.invalid', 'Enter whole minutes, for example 15 or 30, 5; leave it empty for no alerts.'), true); return; }
      act('/api/calendar/alerts/policy', {account_id: account.account_id, lead_minutes: values, apply_now: true},
          values.length ? CTF('vcs.saved.lead_set', 'Alerts: {minutes} min before each event.', {minutes: values.join(', ')}) : CT('vcs.saved.lead_none', 'No alerts by default for this account.'));
    }));
    card.appendChild(lead);
    var calendars = account.calendars || [];
    var table = h('div', 'vcs-cals');
    if (!calendars.length) table.appendChild(h('div', 'vcs-empty', CT('vcs.empty.calendars', 'No calendars read yet. Refresh the calendar list.')));
    calendars.forEach(function(calendar){ table.appendChild(calendarRow(account, calendar)); });
    card.appendChild(table);
    var actions = h('div', 'vcs-row');
    actions.appendChild(button(CT('vcs.btn.refresh', 'Refresh calendar list'), function(){ act('/api/calendar/accounts/discover', {account_id: account.account_id}, CT('vcs.saved.refreshed', 'Calendar list refreshed.')); }));
    /* "Synced" only when calendars were really read: a sync with nothing chosen, sync off or no working
       sign-in is said as what it is. */
    var syncBtn = button(CT('vcs.btn.sync_now', 'Sync now'), function(){
      say(CT('vns.status.working', 'Working…'));
      request('POST', '/api/calendar/sync', {account_id: account.account_id}).then(function(j){
        var report = (j.reports || [])[0] || {};
        var read = (report.calendars || []).filter(function(c){ return c.ok; }).length;
        return load().then(function(){
          if (isOnlineOff(j) || isOnlineOff(report)) say(onlineOffText());
          else if (!account.sync_enabled) say(CE('vcs.sync.off', 'Nothing synced: turn on \u201cSync this account\u201d first.'), true);
          else if (!j.ok) say(report.detail || CT('vns.status.failed', 'That did not work.'), true);
          else if (!read) say(CE('vcs.sync.nothing', 'Nothing synced: no calendars are chosen for this account yet. Tick the calendars VOOL should read.'), true);
          else say(read === 1 ? CTF('vcs.sync.done_one', 'Synced 1 calendar, {events} events read.', {events: report.events_seen || 0})
                              : CTF('vcs.sync.done_many', 'Synced {count} calendars, {events} events read.', {count: read, events: report.events_seen || 0}));
        });
      }).catch(function(){ say(CT('notif.no_answer', 'VOOL did not answer; nothing was changed.'), true); });
    });
    actions.appendChild(syncBtn);
    actions.appendChild(button(CT('vcs.btn.disconnect', 'Disconnect'), function(){
      if (!window.confirm(CE('vcs.disconnect.confirm', 'Disconnect this calendar account? VOOL stops reading it, and its pending alerts are cancelled. You can reconnect it later.'))) return;
      act('/api/calendar/accounts/disconnect', {account_id: account.account_id}, CT('vcs.saved.disconnected', 'Disconnected. Pending alerts from this account were cancelled; alerts already shown stay in the bell.'));
    }));
    actions.appendChild(removeButton(account, title));
    card.appendChild(actions);
    if (account.last_sync_ok_at && !unconfirmed && readCals.some(function(c){ return c.selected; })) card.appendChild(h('div', 'vcs-detail', CTF('vcs.detail.last_sync', 'Last good sync: {when}', {when: readWhen(account.last_sync_ok_at)})));
    return card;
  }
  /* Remove account: VOOL forgets its own copy (the account, its calendar choices, the events it copied and its
     pending alerts). The calendar itself and the sign-in under Connections are not touched, and the confirm says so. */
  function removeButton(account, name){
    var b = button(CT('vcs.btn.remove', 'Remove account'), function(){
      if (b.disabled) return;
      if (!window.confirm(CTF('vcs.remove.confirm', 'Remove “{name}” from VOOL? VOOL forgets the calendars you chose and the events it copied, and cancels its pending alerts. Nothing changes in the calendar itself, and alerts already shown stay in the bell.', {name: name}))) return;
      b.disabled = true;
      say(CT('vns.status.working', 'Working…'));
      request('POST', '/api/calendar/accounts/remove', {account_id: account.account_id}).then(function(j){
        return load().then(function(){
          if (j.ok) say(CTF('vcs.saved.removed', 'Removed “{name}”. Nothing changed in the calendar itself.', {name: name}));
          else if (j.reason === 'unknown_account') say(CT('vcs.remove.gone', 'That account was already removed.'));
          else if (j.reason === 'sync_in_progress') { b.disabled = false; say(CT('vcs.remove.busy', 'This account is syncing right now. Try again in a moment.'), true); }
          else { b.disabled = false; say(CT('vns.status.failed', 'That did not work.'), true); }
        });
      }).catch(function(){ b.disabled = false; say(CT('notif.no_answer', 'VOOL did not answer; nothing was changed.'), true); });
    });
    return b;
  }
  /* When a read happened, the way a person says it: the time alone today, the day and time before that; no seconds. */
  function readWhen(iso){
    var d = new Date(iso);
    if (isNaN(d.getTime())) return '';
    var today = new Date();
    var sameDay = d.getFullYear() === today.getFullYear() && d.getMonth() === today.getMonth() && d.getDate() === today.getDate();
    try {
      return sameDay ? d.toLocaleTimeString(undefined, {hour: '2-digit', minute: '2-digit'})
                     : d.toLocaleString(undefined, {day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit'});
    } catch (e) { return d.toLocaleString(); }
  }
  function calendarRow(account, calendar){
    var row = h('div', 'vcs-cal' + (calendar.present ? '' : ' vcs-gone'));
    row.appendChild(toggle(calendar.display_name, calendar.selected, function(on){
      act('/api/calendar/accounts/select', {account_id: account.account_id, calendar_id: calendar.calendar_id, selected: on},
          on ? CTF('vcs.saved.reads', 'VOOL reads {name}.', {name: calendar.display_name})
             : CTF('vcs.saved.unreads', 'VOOL no longer reads {name}; its pending alerts were cancelled.', {name: calendar.display_name}));
    }));
    var access = calendar.can_write === true ? CT('vcs.access.write', 'can write') : calendar.can_write === false ? CT('vcs.access.read_only', 'read-only') : CT('vcs.access.unknown', 'write access not stated');
    row.appendChild(h('span', 'vcs-detail', access + (calendar.provider_default ? ' · ' + CT('vcs.detail.provider_default', 'provider default') : '') + (calendar.present ? '' : ' · ' + CT('vcs.detail.gone', 'no longer on the account'))));
    /* Each chosen calendar says when VOOL last read it: every chosen calendar is read together, and a read that
       fails on one of them leaves the account in that failure's state instead of Connected. */
    if (calendar.selected && calendar.present && account.status === 'connected' && account.last_sync_ok_at) {
      var read = h('span', 'vcs-detail vcs-read', CTF('vcs.detail.calendar_read', 'Read {when}', {when: readWhen(account.last_sync_ok_at)}));
      read.setAttribute('data-testid', 'vcs-calendar-read');
      row.appendChild(read);
    }
    if (calendar.is_default_write) row.appendChild(h('span', 'vcs-chip vcs-connected', CT('vcs.chip.default_write', 'New events go here')));
    else if (calendar.can_write !== false && calendar.present) {
      row.appendChild(button(CT('vcs.btn.default_write', 'Use for new events'), function(){
        act('/api/calendar/accounts/select', {account_id: account.account_id, calendar_id: calendar.calendar_id, selected: true, default_write: true},
            CTF('vcs.saved.default_write', 'New events go to {name}.', {name: calendar.display_name}));
      }));
    }
    return row;
  }
  var draft = {provider: '', label: '', base_url: '', auth_binding: ''};   /* what was typed survives a redraw */
  function paintAdd(){
    addBox.textContent = '';
    addBox.appendChild(h('div', 'vcs-title', CT('vcs.add.title', 'Add a calendar account')));
    var providers = view.providers || {};
    var form = h('form', 'vcs-form');
    var sourceRow = h('label', 'vcs-field'); sourceRow.appendChild(h('span', null, CT('vcs.add.source', 'Source')));
    var providerSelect = h('select', 'vcs-input'); providerSelect.setAttribute('aria-label', CT('vcs.add.source_aria', 'Calendar source'));
    Object.keys(providers).forEach(function(key){
      /* A source this computer cannot use is shown, but not offered: Apple Calendar works only on a Mac. */
      var unusable = key === 'eventkit' && !isMacPlatform();
      var label = unusable ? String(providers[key].label || '').replace(/ on this Mac$/, '') : providers[key].label;
      var option = h('option', null, label + (unusable ? ' ' + CE('vcs.add.mac_only', '(only on a Mac)') : ''));
      option.value = key; option.disabled = unusable; providerSelect.appendChild(option);
    });
    if (draft.provider && providers[draft.provider]) providerSelect.value = draft.provider;
    sourceRow.appendChild(providerSelect);
    var capability = h('div', 'vcs-detail');
    var nameRow = h('label', 'vcs-field'); nameRow.appendChild(h('span', null, CT('vcs.add.name', 'Name in VOOL')));
    var nameInput = h('input', 'vcs-input'); nameInput.setAttribute('aria-label', CT('vcs.add.name_aria', 'Account name shown in VOOL')); nameRow.appendChild(nameInput);
    var addressRow = h('label', 'vcs-field'); addressRow.appendChild(h('span', null, CT('vcs.add.address', 'Server address')));
    var addressInput = h('input', 'vcs-input'); addressInput.setAttribute('aria-label', CT('vcs.add.address_aria', 'CalDAV server address')); addressRow.appendChild(addressInput);
    var bindingRow = h('label', 'vcs-field'); bindingRow.appendChild(h('span', null, CE('vcs.add.binding', 'Sign-in')));
    var bindingSelect = h('select', 'vcs-input'); bindingSelect.setAttribute('aria-label', CE('vcs.add.binding_aria', 'Sign-in for this account')); bindingRow.appendChild(bindingSelect);
    nameInput.value = draft.label; addressInput.value = draft.base_url;
    addressInput.placeholder = 'https://';
    var why = h('div', 'vcs-detail');
    /* The sign-ins this source can use: a Google calendar takes a Google sign-in, never a model or search key. Offered
       every key, the Google list showed OpenRouter and Brave Search (sls on fe98e849, 2026-11-22). */
    function fitting(key){
      var allowed = String((providers[key] || {}).binding_providers || '').split(',').filter(Boolean);
      // By the service the sign-in's provider id names as one of its words (google, google_calendar, work-gmail).
      return (view.bindings || []).filter(function(b){
        return !allowed.length || String(b.provider_id || '').toLowerCase().split(/[^a-z0-9]+/).some(function(w){ return allowed.indexOf(w) >= 0; });
      });
    }
    function viaMacCalendar(key){ return (key === 'google' || key === 'graph') && isMacPlatform() && !!providers.eventkit; }
    function refreshFields(){
      var key = providerSelect.value; var provider = providers[key] || {};
      capability.textContent = CTF('vcs.add.capability', 'Connects with {connection}. Reads: {events}. Links: {links}.', {connection: (provider.connection || ''), events: (provider.events || ''), links: (provider.links || '')});
      if (viaMacCalendar(key)) capability.textContent += ' ' + (key === 'google'
        ? CE('vcs.add.google_via_mac', 'Google calendars you already have in the Mac’s Calendar app show up under “Apple Calendar on this Mac”, so most people don’t need this.')
        : CE('vcs.add.outlook_via_mac', 'Outlook calendars you already have in the Mac’s Calendar app show up under “Apple Calendar on this Mac”, so most people don’t need this.'));
      addressRow.hidden = key !== 'caldav';
      var usable = fitting(key);
      bindingRow.hidden = key === 'eventkit' || ((key === 'google' || key === 'graph') && !usable.length);
      bindingSelect.textContent = '';
      var none = h('option', null, key === 'caldav' ? CE('vcs.add.binding_none_caldav', 'No sign-in (a server that does not need one)') : CE('vcs.add.binding_none', 'Choose a sign-in'));
      none.value = ''; bindingSelect.appendChild(none);
      usable.forEach(function(binding){
        var option = h('option', null, (binding.account || binding.provider_label || binding.provider_id) + (binding.account ? ' — ' + (binding.provider_label || binding.provider_id) : '') + (binding.status === 'verified' ? '' : ' · ' + CE('vcs.add.binding_unverified', 'not checked yet, cannot be used')));
        option.value = binding.binding_id; option.disabled = binding.status !== 'verified'; bindingSelect.appendChild(option);
      });
      if (draft.auth_binding) bindingSelect.value = draft.auth_binding;
      checkReady();
    }
    /* "Add account" is offered only when the source has what it needs; otherwise it says what is missing.
       Before, an add with nothing chosen made a broken account that blamed a credential nobody gave. */
    function missing(){
      var key = providerSelect.value;
      var opt = providerSelect.selectedOptions && providerSelect.selectedOptions[0];
      if (opt && opt.disabled) return CE('vcs.add.need_mac', 'Apple Calendar can be added only in VOOL on a Mac.');
      if (key === 'caldav') {
        var url = addressInput.value.trim();
        if (!url) return CE('vcs.add.need_address', 'Enter the full server address, starting with https://');
        if (!/^https:\/\/[^\s\/]+/i.test(url) && !/^http:\/\/(127\.0\.0\.1|localhost|\[::1\])(:|\/|$)/i.test(url)) return CE('vcs.add.bad_address', 'That server address doesn\u2019t work. Enter the full address, starting with https://');
        return '';
      }
      if ((key === 'google' || key === 'graph') && !bindingSelect.value) {
        if (fitting(key).some(function(b){ return b.status === 'verified'; })) return CE('vcs.add.need_binding', 'Choose the sign-in for this account first.');
        if (viaMacCalendar(key)) return key === 'google'
          ? CE('vcs.add.no_google_signin_mac', 'There is no Google sign-in on this computer. To use your Google calendars, add them in the Mac’s Calendar app (Calendar, Settings, Accounts), then pick “Apple Calendar on this Mac” here.')
          : CE('vcs.add.no_outlook_signin_mac', 'There is no Microsoft sign-in on this computer. To use your Outlook calendars, add them in the Mac’s Calendar app (Calendar, Settings, Accounts), then pick “Apple Calendar on this Mac” here.');
        return CE('vcs.add.need_connect', 'This calendar kind needs a connected account sign-in first, and there is none yet. Pick a different Source (for example \u2018iCloud or another CalDAV server\u2019, which needs only a server address), or connect that account\u2019s sign-in on this computer first, then pick it here.');
      }
      return '';
    }
    function checkReady(){ var m = missing(); submit.disabled = !!m; why.textContent = m; why.hidden = !m; }
    function keepDraft(){ draft = {provider: providerSelect.value, label: nameInput.value, base_url: addressInput.value, auth_binding: bindingSelect.value}; }
    providerSelect.addEventListener('change', function(){ draft.auth_binding = ''; refreshFields(); keepDraft(); });
    [nameInput, addressInput].forEach(function(i){ i.addEventListener('input', function(){ keepDraft(); checkReady(); }); });
    bindingSelect.addEventListener('change', function(){ keepDraft(); checkReady(); });
    var submit = h('button', 'btn vcs-btn', CT('vcs.btn.add', 'Add account')); submit.type = 'submit';
    [sourceRow, capability, nameRow, addressRow, bindingRow, why, submit].forEach(function(node){ form.appendChild(node); });
    form.addEventListener('submit', function(ev){
      ev.preventDefault();
      var stop = missing();
      if (stop) { say(stop, true); return; }
      var body = {provider: providerSelect.value, label: nameInput.value.trim(), base_url: addressRow.hidden ? '' : addressInput.value.trim(),
                  auth_binding: bindingRow.hidden ? '' : bindingSelect.value};
      say(CT('vcs.status.adding', 'Adding…'));
      request('POST', '/api/calendar/accounts/add', body).then(function(j){
        if (!j.ok) { say(j.detail || j.reason || CT('vcs.status.not_added', 'The account was not added.'), true); return; }
        draft = {provider: '', label: '', base_url: '', auth_binding: ''};
        return act('/api/calendar/accounts/discover', {account_id: j.account_id}, CT('vcs.saved.added', 'Added. Choose the calendars VOOL should read, then turn sync on.'));
      }).catch(function(){ say(CT('notif.no_answer', 'VOOL did not answer; nothing was changed.'), true); });
    });
    addBox.appendChild(form);
    if (view.bindings_error) addBox.appendChild(h('div', 'vcs-bad', CTF('vcs.bindings_error', 'The credential binding list could not be read ({error}).', {error: view.bindings_error})));
    refreshFields();
  }
  load();
  return true;
}
window.VoolCalendarSettings = Object.freeze({mountInto: mountInto});
})();
"""


def render_calendar_settings_fragment() -> str:
    """The calendar accounts panel, mounted by the Settings page's Calendars group."""
    return "<style>" + _CSS + "</style><script>" + _JS + "</script>"


__all__ = ["render_calendar_settings_fragment"]
