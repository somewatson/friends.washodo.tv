/* Activity Feed ("For You") — filter chips, load-more, and auto-refresh.
   The page is server-rendered; this script only enhances it:
   1. Filter chips re-request /api/feed with a type filter and rebuild the list.
   2. "Load more" appends the next cursor page into the correct day groups.
   3. A light poll prepends new items without disturbing scroll position. */
(function () {
    'use strict';

    var timeline = document.getElementById('feed-timeline');
    var loadMoreBtn = document.getElementById('feed-load-more');
    var loadStatus = document.getElementById('feed-load-status');
    var newPill = document.getElementById('feed-new-pill');
    var newCountEl = document.getElementById('feed-new-count');
    var chips = Array.prototype.slice.call(document.querySelectorAll('.feed-chip'));

    if (!timeline || !loadMoreBtn) return;

    var state = {
        type: '',
        actor: (function () {
            try { return new URL(window.location.href).searchParams.get('actor') || ''; } catch (e) { return ''; }
        })(),
        pending: [],
        nextBefore: loadMoreBtn.getAttribute('data-next-before') || null,
        busy: false,
    };

    function apiUrl(params) {
        var q = new URLSearchParams();
        Object.keys(params).forEach(function (k) {
            if (params[k] !== null && params[k] !== undefined && params[k] !== '') q.set(k, params[k]);
        });
        return '/api/feed?' + q.toString();
    }

    function esc(s) {
        return String(s == null ? '' : s).replace(/[&<>"']/g, function (c) {
            return { '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' }[c];
        });
    }

    function fallbackAvatar(actor) {
        return 'https://api.dicebear.com/7.x/bottts/svg?seed=' + encodeURIComponent(actor || 'x');
    }

    // Real avatars come from the server-rendered page (window.FEED_AVATARS) and
    // from the twitch_live payload; anything else falls back to a dicebear SVG.
    function avatarFor(item) {
        if (item.profilePic) return item.profilePic;
        var map = (typeof window.FEED_AVATARS === 'object' && window.FEED_AVATARS) || {};
        if (map[String(item.actor).toLowerCase()]) return map[String(item.actor).toLowerCase()];
        return fallbackAvatar(item.actor);
    }

    function badgeFor(item) {
        var type = item.type;
        if (type === 'twitch_live' || type === 'youtube_live') return ['LIVE', 'feed-badge-live'];
        if (type === 'youtube_upload') return [item.payload.is_short ? 'SHORT' : 'VIDEO', 'feed-badge-yt'];
        if (type === 'milestone') return ['MILESTONE', 'feed-badge-milestone'];
        if (type === 'twitch_offline') return ['ENDED', 'feed-badge-off'];
        if (type === 'admin_post') return ['NOTE', 'feed-badge-post'];
        return ['', ''];
    }

    function durationLabel(seconds) {
        var s = Number(seconds) || 0;
        if (!s) return '';
        var h = Math.floor(s / 3600);
        var m = String(Math.floor((s % 3600) / 60)).padStart(2, '0');
        return h + 'h ' + m + 'm';
    }

    function cardHtml(item) {
        var type = item.type;
        var p = item.payload || {};
        var badge = badgeFor(item);
        var avatar = avatarFor(item);
        var profileHref = '/streamer/' + esc(item.actor);
        var body = '';
        var isPost = type === 'admin_post';

        if (isPost) {
            var pm = p.meta || null;
            var host = String(p.url || '');
            try { host = new URL(host).host; } catch (e) { /* keep the raw URL as the host fallback */ }
            var hasPreview = !!(pm && (pm.title || pm.description || pm.imageUrl || pm.iconUrl));
            // textHtml comes pre-escaped + mention-linked from the server.
            var postText = item.textHtml || esc(p.text || '');
            body =
                '<div class="feed-card-text feed-card-post-text">' +
                    '<span class="feed-card-title">' + postText + '</span>' +
                    (p.url
                        ? (hasPreview
                            ? '<a class="feed-post-preview social-link-card" href="' + esc(p.url) + '" target="_blank" rel="noopener">' +
                                '<span class="social-link-icon-wrap">' +
                                    ((pm.imageUrl || pm.iconUrl) ? '<img src="' + esc(pm.imageUrl || pm.iconUrl) + '" alt="" class="social-link-icon" loading="lazy" onerror="this.style.display=\'none\';this.nextElementSibling.style.display=\'inline-flex\';">' : '') +
                                    '<span class="social-link-icon social-link-fallback" aria-hidden="true">🔗</span>' +
                                '</span>' +
                                '<span class="social-link-body">' +
                                    '<span class="social-link-title">' + esc(pm.title || host) + '</span>' +
                                    (pm.description ? '<span class="social-link-desc">' + esc(pm.description) + '</span>' : '') +
                                    '<span class="social-link-host">' + esc(host) + '</span>' +
                                '</span>' +
                            '</a>'
                            : '<a class="btn-outline-primary feed-card-post-link" href="' + esc(p.url) + '" target="_blank" rel="noopener" style="margin-top:8px;padding:6px 14px;font-size:0.9rem;display:inline-flex;">Open link ↗</a>')
                        : '') +
                '</div>';
        } else if (type === 'twitch_live') {
            var viewers = Number(p.viewer_count) || 0;
            body =
                '<div class="feed-card-text">' +
                    '<a class="feed-card-title" href="https://twitch.tv/' + esc(item.actor) + '" target="_blank" rel="noopener">' + esc(p.title || 'Now streaming') + '</a>' +
                    (p.game || viewers > 0
                        ? '<div class="feed-card-meta">' +
                            (p.game ? '<span class="feed-meta-game">' + esc(p.game) + '</span>' : '') +
                            (viewers > 0 ? '<span>' + viewers.toLocaleString() + ' viewers</span>' : '') +
                          '</div>'
                        : '') +
                '</div>' +
                (item.thumb
                    ? '<a class="feed-card-media" href="https://twitch.tv/' + esc(item.actor) + '" target="_blank" rel="noopener">' +
                        '<img src="' + esc(item.thumb) + '" alt="" loading="lazy">' +
                        '<span class="feed-media-badge feed-media-badge-live">Watch on Twitch</span>' +
                      '</a>'
                    : '');
        } else if (type === 'youtube_live' || type === 'youtube_upload') {
            var views = Number(p.view_count) || 0;
            body =
                '<div class="feed-card-text">' +
                    '<a class="feed-card-title" href="' + esc(p.url) + '" target="_blank" rel="noopener">' + esc(p.title) + '</a>' +
                    (p.channel_name || views > 0
                        ? '<div class="feed-card-meta">' +
                            (p.channel_name ? '<span>' + esc(p.channel_name) + '</span>' : '') +
                            (views > 0 ? '<span>' + views.toLocaleString() + ' views</span>' : '') +
                          '</div>'
                        : '') +
                '</div>' +
                (item.thumb
                    ? '<a class="feed-card-media" href="' + esc(p.url) + '" target="_blank" rel="noopener">' +
                        '<img src="' + esc(item.thumb) + '" alt="" loading="lazy">' +
                        '<span class="feed-media-badge">Watch on YouTube</span>' +
                      '</a>'
                    : '');
        } else if (type === 'milestone') {
            var value = Number(p.value) || 0;
            body =
                '<div class="feed-card-text">' +
                    '<span class="feed-card-title">' + esc(item.displayName) + ' reached <b>' + value.toLocaleString() + '</b> ' +
                    (p.source === 'youtube' ? 'YouTube subscribers' : 'Twitch followers') + ' 🏆</span>' +
                '</div>';
        } else if (type === 'twitch_offline') {
            var dur = durationLabel(p.duration_seconds);
            body =
                '<div class="feed-card-text">' +
                    '<span class="feed-card-title">Ended stream' + (dur ? ' · streamed for ' + dur : '') + '</span>' +
                '</div>';
        }

        return (
            '<article class="feed-card' + (isPost ? ' feed-card-post' : '') + '" data-event-type="' + esc(type) + '" data-event-id="' + Number(item.id) + '" data-actor="' + esc(item.actor) + '">' +
                (isPost
                    ? '<span class="feed-card-avatar feed-card-avatar-post" aria-hidden="true">📣</span>'
                    : '<a class="feed-card-avatar" href="/feed?actor=' + encodeURIComponent(item.actor) + '" title="View ' + esc(item.actor) + "'s activity" + '" aria-label="' + esc(item.displayName) + '">' +
                        '<img src="' + esc(avatar) + '" alt="" loading="lazy">' +
                      '</a>') +
                '<div class="feed-card-body">' +
                    '<div class="feed-card-head">' +
                        (isPost
                            ? '<span class="feed-card-actor">' + esc(item.displayName) + '</span>'
                            : '<a class="feed-card-actor" href="' + profileHref + '">' + esc(item.displayName) + '</a>') +
                        (badge[0] ? '<span class="feed-badge ' + badge[1] + '">' + badge[0] + '</span>' : '') +
                        '<span class="feed-card-time" title="' + esc(item.occurredAt) + '">' + esc(item.relative) + '</span>' +
                    '</div>' +
                    body +
                '</div>' +
            '</article>'
        );
    }

    function dayGroup(label, create) {
        var existing = Array.prototype.filter.call(timeline.children, function (el) {
            return el.classList.contains('feed-day') && el.getAttribute('data-day') === label;
        })[0];
        if (existing) return existing;
        if (!create) return null;

        var day = document.createElement('div');
        day.className = 'feed-day';
        day.setAttribute('data-day', label);
        var heading = document.createElement('div');
        heading.className = 'feed-day-label';
        heading.textContent = label;
        var items = document.createElement('div');
        items.className = 'feed-day-items';
        day.appendChild(heading);
        day.appendChild(items);
        return day;
    }

    function emptyState() {
        var p = document.createElement('p');
        p.className = 'feed-empty';
        p.textContent = 'No activity here yet — new streams, uploads, and milestones will show up as they happen.';
        return p;
    }

    function renderItems(items, prepend) {
        items.forEach(function (item) {
            var day = dayGroup(item.day, true);
            var itemsWrap = day.querySelector('.feed-day-items');
            var placeholder = timeline.querySelector('.feed-empty');
            if (placeholder) placeholder.remove();

            // Insert day groups in chronological order (newest day first).
            if (!day.parentNode) {
                var firstDay = timeline.querySelector('.feed-day');
                if (prepend && firstDay) timeline.insertBefore(day, firstDay);
                else timeline.appendChild(day);
            }

            var card = document.createElement('div');
            card.innerHTML = cardHtml(item);
            var node = card.firstElementChild;
            if (prepend) itemsWrap.insertBefore(node, itemsWrap.firstChild);
            else itemsWrap.appendChild(node);
        });
    }

    function setStatus(text) {
        if (loadStatus) loadStatus.textContent = text || '';
    }

    function setBusy(busy) {
        state.busy = busy;
        loadMoreBtn.disabled = busy || !state.nextBefore;
    }

    function fetchFeed(params) {
        return fetch(apiUrl(params), { headers: { 'Accept': 'application/json' } })
            .then(function (res) {
                if (!res.ok) throw new Error('bad status ' + res.status);
                return res.json();
            });
    }

    function applyFilter(type) {
        state.type = type || '';
        state.pending = [];
        if (newPill) newPill.hidden = true;
        setStatus('Loading…');
        setBusy(true);
        fetchFeed({ type: state.type, actor: state.actor, limit: 30 })
            .then(function (data) {
                timeline.innerHTML = '';
                state.nextBefore = data.nextBefore || null;
                if (data.items && data.items.length) renderItems(data.items, false);
                else timeline.appendChild(emptyState());
                setStatus('');
            })
            .catch(function () {
                setStatus('Could not load the feed. Try again in a moment.');
            })
            .finally(function () {
                setBusy(false);
            });
    }

    function loadMore() {
        if (state.busy || !state.nextBefore) return;
        setBusy(true);
        setStatus('Loading…');
        fetchFeed({ type: state.type, actor: state.actor, limit: 30, before: state.nextBefore })
            .then(function (data) {
                state.nextBefore = data.nextBefore || null;
                renderItems(data.items || [], false);
                setStatus('');
            })
            .catch(function () {
                setStatus('Could not load more. Try again in a moment.');
            })
            .finally(function () {
                setBusy(false);
            });
    }

    // ---- live-now strip refresh --------------------------------------------

    function liveStripHtml(list) {
        if (!list || !list.length) return '';
        var cards = list.map(function (s) {
            return '<a class="live-strip-card" href="/streamer/' + esc(s.user_login) + '" data-user-login="' + esc(s.user_login) + '">' +
                '<span class="live-strip-avatar">' +
                    (s.profile_image_url ? '<img src="' + esc(s.profile_image_url) + '" alt="">' : '') +
                    '<span class="live-strip-dot" aria-hidden="true"></span>' +
                '</span>' +
                '<span class="live-strip-name">' + esc(s.displayName) + '</span>' +
                '<span class="live-strip-title">' + esc(s.title) + '</span>' +
            '</a>';
        }).join('');
        return '<section class="feed-live-strip" id="feed-live-now" aria-label="Live now">' +
                '<h2 class="feed-section-title">Live now</h2>' +
                '<div class="live-strip-scroll">' + cards + '</div>' +
            '</section>';
    }

    function updateLiveStrip(list) {
        var section = document.getElementById('feed-live-now');
        if (list && list.length) {
            if (section) {
                section.innerHTML = '<h2 class="feed-section-title">Live now</h2><div class="live-strip-scroll">' +
                    list.map(function (s) {
                        return '<a class="live-strip-card" href="/streamer/' + esc(s.user_login) + '" data-user-login="' + esc(s.user_login) + '">' +
                            '<span class="live-strip-avatar">' +
                                (s.profile_image_url ? '<img src="' + esc(s.profile_image_url) + '" alt="">' : '') +
                                '<span class="live-strip-dot" aria-hidden="true"></span>' +
                            '</span>' +
                            '<span class="live-strip-name">' + esc(s.displayName) + '</span>' +
                            '<span class="live-strip-title">' + esc(s.title) + '</span>' +
                        '</a>';
                    }).join('') + '</div>';
            } else {
                var hero = document.querySelector('.hero-section');
                var wrapper = document.createElement('div');
                wrapper.innerHTML = liveStripHtml(list);
                var node = wrapper.firstElementChild;
                if (hero && hero.nextSibling) hero.parentNode.insertBefore(node, hero.nextSibling);
                else document.querySelector('.page-content').appendChild(node);
            }
            return true;
        }
        if (section) section.remove();
        return false;
    }

    // ---- auto-refresh: buffer new items behind a pill, refresh the live strip ----

    function autoRefresh() {
        if (state.busy) return;
        fetchFeed({ type: state.type, actor: state.actor, limit: 5, live: 1 })
            .then(function (data) {
                if (typeof data.liveNow !== 'undefined') updateLiveStrip(data.liveNow);

                var existing = {};
                Array.prototype.forEach.call(timeline.querySelectorAll('.feed-card'), function (el) {
                    existing[el.getAttribute('data-event-id')] = true;
                });
                // Items already buffered behind the pill are "pending", not yet in
                // the DOM — without this check every poll would re-add them and the
                // count would snowball (and "load" would repeat them on click).
                var pendingIds = {};
                if (state.pending && state.pending.length) {
                    state.pending.forEach(function (it) { pendingIds[String(it.id)] = true; });
                }
                var fresh = (data.items || []).filter(function (item) {
                    return !existing[String(item.id)] && !pendingIds[String(item.id)];
                });
                // Buffer instead of prepending: show a "load new items" pill so
                // the page never jars the reader or swallows what changed.
                if (fresh.length) {
                    state.pending = state.pending.concat(fresh);
                    if (newPill && newCountEl) {
                        newCountEl.textContent = String(state.pending.length);
                        newPill.hidden = false;
                    }
                }
            })
            .catch(function () { /* silent: the next poll will retry */ });
    }

    function loadPending() {
        if (!state.pending.length) return;
        renderItems(state.pending, true);
        state.pending = [];
        if (newPill) newPill.hidden = true;
    }

    // Wire up the UI
    chips.forEach(function (chip) {
        chip.addEventListener('click', function () {
            chips.forEach(function (c) { c.classList.remove('active'); });
            chip.classList.add('active');
            var type = chip.getAttribute('data-feed-type') || '';
            var url = new URL(window.location.href);
            if (type) url.searchParams.set('type', type);
            else url.searchParams.delete('type');
            window.history.replaceState(null, '', url.toString());
            applyFilter(type);
        });
    });

    // Sync with a shareable ?type= deep link. The server already rendered the
    // matching list, so we only record the active filter for load-more/refresh.
    var initialType = new URL(window.location.href).searchParams.get('type') || '';
    if (initialType) {
        state.type = initialType;
        chips.forEach(function (c) {
            c.classList.toggle('active', c.getAttribute('data-feed-type') === initialType);
        });
    }

    loadMoreBtn.addEventListener('click', loadMore);
    if (newPill) newPill.addEventListener('click', loadPending);

    // Light auto-refresh: buffer new items behind a pill every 60 seconds.
    setInterval(autoRefresh, 60000);
})();
