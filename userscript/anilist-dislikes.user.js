// ==UserScript==
// @name         AniList Dislikes
// @namespace    aldislikes
// @author       krokshut
// @version      1.0.0
// @description  Adds privacy-preserving dislike counts and toggles to AniList activities, replies, and reviews.
// @license      MIT
// @homepageURL  https://github.com/krokshut/anilist-dislikes
// @supportURL   https://github.com/krokshut/anilist-dislikes/issues
// @updateURL    https://raw.githubusercontent.com/krokshut/anilist-dislikes/main/userscript/anilist-dislikes.user.js
// @downloadURL  https://raw.githubusercontent.com/krokshut/anilist-dislikes/main/userscript/anilist-dislikes.user.js
// @match        https://anilist.co/*
// @run-at       document-idle
// @grant        GM_xmlhttpRequest
// @grant        GM_getValue
// @grant        GM_setValue
// @grant        GM_deleteValue
// @grant        GM_registerMenuCommand
// @connect      anilist-dislikes-api.aldislikes.workers.dev
// ==/UserScript==

(function () {
  'use strict';

  const API_ORIGIN = 'https://anilist-dislikes-api.aldislikes.workers.dev';
  const AUTH_ORIGIN = 'https://al-dislikes-auth.vercel.app';
  const ANILIST_GRAPHQL_URL = 'https://graphql.anilist.co';
  const TOKENS_BY_USER_KEY = 'tokens_by_user';
  const LEGACY_JWT_KEY = 'jwt';
  const NAVBAR_WAIT_MAX_MS = 2000;
  const MAX_BATCH_SIZE = 50;
  const MAX_CACHE_ENTRIES = 2000;
  const SCAN_DEBOUNCE_MS = 250;

  /** @type {Map<string, { count: number, dislikedByMe: boolean, users: Array<{ id: number, username: string, avatar_url: string | null }> }>} */
  const targetCache = new Map();

  /** @type {Set<string>} */
  const fetchedKeys = new Set();

  /** @type {Set<string>} */
  const inFlightKeys = new Set();

  /** @type {Set<string>} */
  const pendingToggleKeys = new Set();

  /** @type {Map<number, Promise<Array<{ id: number, createdAt: number, username: string }>>>} */
  const activityRepliesCache = new Map();

  /** @type {Map<number, number>} */
  const activityRepliesFetchedAt = new Map();

  let observer = null;
  let scanTimer = null;
  let isScanning = false;
  let rescanRequested = false;
  let lastUrl = window.location.href;
  let lastKnownActiveUser;
  let activeAuthPromise = null;
  let tooltipHideTimer = null;
  let tooltipEl = null;
  let toastContainerEl = null;

  function isValidHttpsUrl(url) {
    if (typeof url !== 'string') return false;
    const trimmed = url.trim();
    if (!trimmed.startsWith('https://') || trimmed.length > 512) return false;
    try {
      return new URL(trimmed).protocol === 'https:';
    } catch {
      return false;
    }
  }

  function decodeJwtPayload(token) {
    if (typeof token !== 'string') return null;
    const parts = token.split('.');
    if (parts.length !== 3 || !parts[1]) return null;
    try {
      const base64 = parts[1].replace(/-/g, '+').replace(/_/g, '/');
      const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4);
      const binary = atob(padded);
      const bytes = new Uint8Array(binary.length);
      for (let i = 0; i < binary.length; i++) {
        bytes[i] = binary.charCodeAt(i);
      }
      const parsed = JSON.parse(new TextDecoder().decode(bytes));
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        return null;
      }
      if (typeof parsed.username !== 'string' || parsed.username.trim().length === 0) {
        return null;
      }
      return {
        ...parsed,
        username: parsed.username.trim().toLowerCase(),
      };
    } catch {
      return null;
    }
  }

  function readTokensByUser() {
    const raw = GM_getValue(TOKENS_BY_USER_KEY, {});
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
      return {};
    }
    /** @type {Record<string, string>} */
    const clean = {};
    for (const [key, val] of Object.entries(raw)) {
      if (typeof val === 'string' && val.length > 0) {
        clean[key.toLowerCase()] = val;
      }
    }
    return clean;
  }

  function writeTokensByUser(map) {
    GM_setValue(TOKENS_BY_USER_KEY, map);
  }

  function migrateLegacyJwt() {
    const legacyToken = GM_getValue(LEGACY_JWT_KEY, '');
    if (typeof legacyToken !== 'string' || legacyToken.length === 0) {
      return;
    }
    const payload = decodeJwtPayload(legacyToken);
    if (payload && payload.username) {
      const map = readTokensByUser();
      if (!map[payload.username]) {
        map[payload.username] = legacyToken;
        writeTokensByUser(map);
      }
    }
    GM_deleteValue(LEGACY_JWT_KEY);
  }

  function getNavbarRoot() {
    return document.querySelector('#nav, nav.nav, header.nav, .nav-unscoped');
  }

  function isNavbarReady() {
    const nav = getNavbarRoot();
    if (!nav) return false;
    return Boolean(
      nav.querySelector('a[href^="/user/"], a[href^="/login"], a[href^="/signup"]'),
    );
  }

  function getActiveAniListUsername() {
    const nav = getNavbarRoot();
    if (!nav) return null;

    const userLink =
      nav.querySelector('.user a[href^="/user/"]') ||
      nav.querySelector('.links a[href^="/user/"]') ||
      nav.querySelector('a.avatar[href^="/user/"]') ||
      nav.querySelector('a[href^="/user/"]');

    if (!userLink) {
      return null;
    }

    const href = userLink.getAttribute('href') || '';
    const match = /^\/user\/([^/?#]+)/.exec(href);
    if (!match || !match[1]) {
      return null;
    }

    try {
      const decoded = decodeURIComponent(match[1]).trim().toLowerCase();
      return decoded.length > 0 ? decoded : null;
    } catch {
      const fallback = match[1].trim().toLowerCase();
      return fallback.length > 0 ? fallback : null;
    }
  }

  function waitForNavbarReady(maxWaitMs = NAVBAR_WAIT_MAX_MS) {
    if (isNavbarReady()) {
      return Promise.resolve();
    }
    return new Promise((resolve) => {
      const start = Date.now();
      const interval = window.setInterval(() => {
        if (isNavbarReady() || Date.now() - start >= maxWaitMs) {
          window.clearInterval(interval);
          resolve();
        }
      }, 100);
    });
  }

  function getActiveToken() {
    const activeUser = getActiveAniListUsername();
    if (!activeUser) return null;

    const map = readTokensByUser();
    const token = map[activeUser];
    if (typeof token !== 'string' || token.length === 0) {
      return null;
    }

    const payload = decodeJwtPayload(token);
    if (!payload || payload.username !== activeUser) {
      return null;
    }

    return token;
  }

  function saveTokenForUser(token) {
    const payload = decodeJwtPayload(token);
    if (!payload || !payload.username) {
      return null;
    }
    const map = readTokensByUser();
    map[payload.username] = token;
    writeTokensByUser(map);
    return payload.username;
  }

  function removeTokenForUser(username) {
    if (!username) return;
    const normalized = username.trim().toLowerCase();
    const map = readTokensByUser();
    if (Object.prototype.hasOwnProperty.call(map, normalized)) {
      delete map[normalized];
      writeTokensByUser(map);
    }
  }

  function injectStyles() {
    if (document.getElementById('al-dislikes-styles')) return;

    const style = document.createElement('style');
    style.id = 'al-dislikes-styles';
    style.textContent = `
      .al-dislike-wrap {
        display: inline-flex;
        align-items: center;
        gap: 4px;
        line-height: 1;
        vertical-align: middle;
        position: relative;
        user-select: none;
        margin-right: 8px;
        font-size: 13px;
        flex-shrink: 0;
      }
      .al-dislike-btn {
        background: transparent;
        border: none;
        padding: 0;
        margin: 0;
        font: inherit;
        font-size: 13px;
        color: rgb(var(--color-text-lighter, 133, 150, 165));
        display: inline-flex;
        align-items: center;
        justify-content: center;
        gap: 4px;
        cursor: pointer;
        transition: color 0.2s ease, transform 0.12s ease;
        line-height: 1;
        vertical-align: middle;
      }
      .al-dislike-btn:hover {
        color: rgb(var(--color-red, 232, 93, 117));
      }
      .al-dislike-btn:active {
        transform: scale(0.92);
      }
      .al-dislike-btn.al-disliked {
        color: rgb(var(--color-red, 232, 93, 117));
      }
      .al-dislike-btn.al-pending {
        opacity: 0.7;
      }
      .al-dislike-btn svg {
        width: 13px;
        height: 13px;
        display: block;
        flex-shrink: 0;
      }
      .al-dislike-count {
        font-size: 12px;
        font-weight: 700;
        line-height: 1;
      }
      .al-dislike-count:empty {
        display: none;
      }
      .al-dislikes-tooltip {
        position: fixed;
        z-index: 99999;
        min-width: 170px;
        max-width: 260px;
        padding: 8px 10px;
        border-radius: 6px;
        background: rgb(var(--color-foreground, 255, 255, 255));
        color: rgb(var(--color-text, 92, 114, 138));
        border: 1px solid rgba(var(--color-text-lighter, 133, 150, 165), 0.25);
        box-shadow: 0 8px 24px rgba(0, 0, 0, 0.22);
        font-size: 12px;
        line-height: 1.4;
        display: none;
      }
      .al-dislikes-tooltip-title {
        font-weight: 700;
        margin-bottom: 6px;
        color: rgb(var(--color-text-lighter, 133, 150, 165));
        font-size: 11px;
        text-transform: uppercase;
        letter-spacing: 0.04em;
      }
      .al-dislikes-tooltip-list {
        display: flex;
        flex-direction: column;
        gap: 5px;
      }
      .al-dislikes-tooltip-item {
        display: flex;
        align-items: center;
        gap: 7px;
        color: inherit;
        text-decoration: none;
        padding: 2px 3px;
        border-radius: 4px;
      }
      .al-dislikes-tooltip-item:hover {
        background: rgb(var(--color-background, 237, 241, 245));
      }
      .al-dislikes-tooltip-avatar {
        width: 20px;
        height: 20px;
        border-radius: 3px;
        object-fit: cover;
        flex-shrink: 0;
        background: rgb(var(--color-background, 237, 241, 245));
      }
      .al-dislikes-tooltip-name {
        overflow: hidden;
        text-overflow: ellipsis;
        white-space: nowrap;
        font-weight: 600;
      }
      .al-dislikes-tooltip-more {
        margin-top: 5px;
        font-size: 11px;
        color: rgb(var(--color-text-lighter, 133, 150, 165));
      }
      .al-dislikes-toast-container {
        position: fixed;
        right: 18px;
        bottom: 18px;
        z-index: 100000;
        display: flex;
        flex-direction: column;
        gap: 8px;
        max-width: 320px;
      }
      .al-dislikes-toast {
        background: rgb(var(--color-foreground, 255, 255, 255));
        color: rgb(var(--color-text, 92, 114, 138));
        border: 1px solid rgba(var(--color-red, 232, 93, 117), 0.45);
        box-shadow: 0 8px 20px rgba(0, 0, 0, 0.2);
        border-radius: 6px;
        padding: 10px 12px;
        font-size: 13px;
        display: flex;
        align-items: center;
        justify-content: space-between;
        gap: 10px;
      }
      .al-dislikes-toast-btn {
        background: rgb(var(--color-red, 232, 93, 117));
        color: #ffffff;
        border: none;
        border-radius: 4px;
        padding: 4px 8px;
        font-size: 12px;
        font-weight: 600;
        cursor: pointer;
        flex-shrink: 0;
      }
    `;
    (document.head || document.documentElement).appendChild(style);
  }

  function showToast(message, actionLabel, onAction) {
    if (!toastContainerEl || !document.body.contains(toastContainerEl)) {
      toastContainerEl = document.createElement('div');
      toastContainerEl.className = 'al-dislikes-toast-container';
      document.body.appendChild(toastContainerEl);
    }

    const toast = document.createElement('div');
    toast.className = 'al-dislikes-toast';

    const textSpan = document.createElement('span');
    textSpan.textContent = message;
    toast.appendChild(textSpan);

    if (actionLabel && typeof onAction === 'function') {
      const btn = document.createElement('button');
      btn.type = 'button';
      btn.className = 'al-dislikes-toast-btn';
      btn.textContent = actionLabel;
      btn.addEventListener('click', () => {
        toast.remove();
        onAction();
      });
      toast.appendChild(btn);
    }

    toastContainerEl.appendChild(toast);
    window.setTimeout(() => {
      if (toast.parentNode) toast.remove();
    }, 5000);
  }

  function createThumbsDownSvg() {
    const svgNS = 'http://www.w3.org/2000/svg';
    const svg = document.createElementNS(svgNS, 'svg');
    svg.setAttribute('aria-hidden', 'true');
    svg.setAttribute('focusable', 'false');
    svg.setAttribute('role', 'img');
    svg.setAttribute('viewBox', '0 1 24 24');
    svg.setAttribute('class', 'svg-inline--fa fa-thumbs-down fa-sm');

    const path = document.createElementNS(svgNS, 'path');
    path.setAttribute('fill', 'currentColor');
    path.setAttribute(
      'd',
      'M15 3H6c-.83 0-1.54.5-1.84 1.22l-3.02 7.05c-.09.23-.14.47-.14.73v2c0 1.1.9 2 2 2h6.31l-.95 4.57-.03.32c0 .41.17.79.44 1.06L9.83 23l6.59-6.59c.36-.36.58-.86.58-1.41V5c0-1.1-.9-2-2-2zm4 0v12h4V3h-4z',
    );
    svg.appendChild(path);
    return svg;
  }

  function workerRequest(method, path, options = {}) {
    return new Promise((resolve, reject) => {
      const headers = {
        Accept: 'application/json',
      };
      let data;

      if (options.body !== undefined) {
        headers['Content-Type'] = 'application/json';
        data = JSON.stringify(options.body);
      }
      if (options.token) {
        headers.Authorization = `Bearer ${options.token}`;
      }

      GM_xmlhttpRequest({
        method,
        url: `${API_ORIGIN}${path}`,
        headers,
        data,
        timeout: 15_000,
        onload(response) {
          let parsed = null;
          try {
            parsed = response.responseText ? JSON.parse(response.responseText) : null;
          } catch {
            parsed = null;
          }
          resolve({ status: response.status, data: parsed });
        },
        onerror() {
          reject(new Error('Network error contacting AniList Dislikes backend'));
        },
        ontimeout() {
          reject(new Error('Request to AniList Dislikes backend timed out'));
        },
      });
    });
  }

  /**
   * Opens the OAuth popup synchronously (so browser popup blockers allow it)
   * and waits for the auth service's strict-origin postMessage JWT.
   */
  function startOAuthLogin() {
    if (activeAuthPromise) return activeAuthPromise;

    const width = 520;
    const height = 680;
    const left = Math.max(0, Math.round(window.screenX + (window.outerWidth - width) / 2));
    const top = Math.max(0, Math.round(window.screenY + (window.outerHeight - height) / 2));
    const features = `width=${width},height=${height},left=${left},top=${top},popup=yes,resizable=yes,scrollbars=yes`;

    const popup = window.open(`${AUTH_ORIGIN}/api/auth/login`, 'anilist_dislikes_oauth', features);
    if (!popup) {
      showToast('Popup blocked. Please allow popups on anilist.co to log in.');
      return Promise.reject(new Error('Popup blocked'));
    }

    activeAuthPromise = new Promise((resolve, reject) => {
      let settled = false;
      let closeCheckTimer = null;

      function cleanup() {
        window.removeEventListener('message', onMessage);
        if (closeCheckTimer !== null) {
          window.clearInterval(closeCheckTimer);
          closeCheckTimer = null;
        }
        activeAuthPromise = null;
      }

      function onMessage(event) {
        if (event.origin !== AUTH_ORIGIN) return;
        if (event.source !== popup) return;
        const msg = event.data;
        if (!msg || typeof msg !== 'object') return;
        if (msg.type !== 'ANILIST_DISLIKES_AUTH') return;
        if (typeof msg.token !== 'string' || msg.token.length === 0) return;

        const savedUsername = saveTokenForUser(msg.token);
        if (!savedUsername) return;

        try {
          popup.close();
        } catch {
          // Ignore if already closed
        }

        const activeUser = getActiveAniListUsername();
        if (activeUser && savedUsername !== activeUser) {
          settled = true;
          cleanup();
          showToast(
            `Authorized as "${savedUsername}", which does not match active AniList account "${activeUser}".`,
          );
          reject(new Error('Authorized user mismatch'));
          return;
        }

        settled = true;
        cleanup();
        resolve(msg.token);
      }

      window.addEventListener('message', onMessage);

      closeCheckTimer = window.setInterval(() => {
        if (settled) return;
        if (popup.closed) {
          settled = true;
          cleanup();
          reject(new Error('Login cancelled'));
        }
      }, 400);

      window.setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        reject(new Error('Login timed out'));
      }, 180_000);
    });

    return activeAuthPromise;
  }

  function makeKey(type, id) {
    return `${type}:${id}`;
  }

  function getCachedTarget(key) {
    return targetCache.get(key) || null;
  }

  function setCachedTarget(key, value) {
    if (targetCache.size >= MAX_CACHE_ENTRIES) {
      targetCache.clear();
    }
    targetCache.set(key, {
      count: Number(value.count) || 0,
      dislikedByMe: Boolean(value.dislikedByMe),
      users: Array.isArray(value.users) ? value.users : [],
    });
  }

  function tryGetVueId(el, expectedKind) {
    const candidates = [el, el.wrappedJSObject].filter(Boolean);
    for (const node of candidates) {
      const vm = node.__vue__;
      if (!vm) continue;
      if (typeof vm.id === 'number' && Number.isSafeInteger(vm.id) && vm.id > 0) {
        return vm.id;
      }
      if (expectedKind === 'activity' && vm.activity && Number.isSafeInteger(vm.activity.id)) {
        return vm.activity.id;
      }
      if (expectedKind === 'reply' && vm.reply && Number.isSafeInteger(vm.reply.id)) {
        return vm.reply.id;
      }
      if (expectedKind === 'review' && vm.review && Number.isSafeInteger(vm.review.id)) {
        return vm.review.id;
      }
    }
    return null;
  }

  function extractActivityId(activityEl) {
    if (activityEl) {
      const directLink = activityEl.querySelector('a.el-dropdown-menu__item[href^="/activity/"]');
      if (directLink) {
        const match = /^\/activity\/(\d+)/.exec(directLink.getAttribute('href') || '');
        if (match) return Number(match[1]);
      }

      const anyActivityLink = activityEl.querySelector('a[href^="/activity/"]');
      if (anyActivityLink) {
        const match = /^\/activity\/(\d+)/.exec(anyActivityLink.getAttribute('href') || '');
        if (match) return Number(match[1]);
      }

      const vueId = tryGetVueId(activityEl, 'activity');
      if (vueId) return vueId;
    }

    const pageMatch = /^\/activity\/(\d+)/.exec(window.location.pathname);
    if (pageMatch) return Number(pageMatch[1]);

    return null;
  }

  function extractReviewId(likeWrap) {
    const card = likeWrap.closest('.review-card, .review, [class*="review"]');
    if (card) {
      const link = card.querySelector('a[href^="/review/"]');
      if (link) {
        const match = /^\/review\/(\d+)/.exec(link.getAttribute('href') || '');
        if (match) return Number(match[1]);
      }

      const vueCardId = tryGetVueId(card, 'review');
      if (vueCardId) return vueCardId;
    }

    const vueId = tryGetVueId(likeWrap, 'review');
    if (vueId) return vueId;

    const pageMatch = /^\/review\/(\d+)/.exec(window.location.pathname);
    if (pageMatch) return Number(pageMatch[1]);

    return null;
  }

  const REPLIES_CACHE_TTL_MS = 60_000;

  async function fetchActivityRepliesIndex(activityId, forceRefresh = false) {
    const fetchedAt = activityRepliesFetchedAt.get(activityId) || 0;
    if (!forceRefresh && activityRepliesCache.has(activityId) && Date.now() - fetchedAt < REPLIES_CACHE_TTL_MS) {
      return activityRepliesCache.get(activityId);
    }

    const promise = (async () => {
      try {
        const res = await fetch(ANILIST_GRAPHQL_URL, {
          method: 'POST',
          headers: {
            'Content-Type': 'application/json',
            Accept: 'application/json',
          },
          body: JSON.stringify({
            query: `
              query ($id: Int) {
                Activity(id: $id) {
                  ... on TextActivity { replies { id createdAt user { name } } }
                  ... on ListActivity { replies { id createdAt user { name } } }
                  ... on MessageActivity { replies { id createdAt user { name } } }
                }
              }
            `,
            variables: { id: activityId },
          }),
        });
        if (!res.ok) return [];
        const json = await res.json();
        const rawReplies = json?.data?.Activity?.replies;
        if (!Array.isArray(rawReplies)) return [];
        return rawReplies
          .filter((r) => r && Number.isSafeInteger(r.id) && r.id > 0)
          .map((r) => ({
            id: r.id,
            createdAt: Number(r.createdAt) || 0,
            username: typeof r.user?.name === 'string' ? r.user.name.trim().toLowerCase() : '',
          }));
      } catch {
        return [];
      }
    })();

    activityRepliesCache.set(activityId, promise);
    activityRepliesFetchedAt.set(activityId, Date.now());
    return promise;
  }

  function extractReplyMetadata(replyEl) {
    const nameEl = replyEl.querySelector('.header a.name[href^="/user/"]');
    let username = '';
    if (nameEl) {
      const hrefMatch = /^\/user\/([^/]+)/.exec(nameEl.getAttribute('href') || '');
      if (hrefMatch) {
        try {
          username = decodeURIComponent(hrefMatch[1]).trim().toLowerCase();
        } catch {
          username = hrefMatch[1].trim().toLowerCase();
        }
      }
      if (!username) {
        username = (nameEl.textContent || '').trim().toLowerCase();
      }
    }

    const timeEl = replyEl.querySelector('.header time[datetime]');
    let createdAt = 0;
    if (timeEl) {
      const parsedMs = Date.parse(timeEl.getAttribute('datetime') || '');
      if (Number.isFinite(parsedMs)) {
        createdAt = Math.floor(parsedMs / 1000);
      }
    }

    return { username, createdAt };
  }

  async function resolveReplyIdsInContainer(activityId, replyEls) {
    let replies = await fetchActivityRepliesIndex(activityId, false);
    const resolved = new Map();
    const usedIds = new Set();

    const matchAll = (list) => {
      resolved.clear();
      usedIds.clear();
      for (const replyEl of replyEls) {
        const meta = extractReplyMetadata(replyEl);
        if (!meta.username || !meta.createdAt) continue;

        let match = list.find(
          (r) => !usedIds.has(r.id) && r.username === meta.username && r.createdAt === meta.createdAt,
        );
        if (!match) {
          match = list.find(
            (r) =>
              !usedIds.has(r.id) &&
              r.username === meta.username &&
              Math.abs(r.createdAt - meta.createdAt) <= 2,
          );
        }
        if (match) {
          usedIds.add(match.id);
          resolved.set(replyEl, match.id);
        }
      }
    };

    matchAll(replies);

    // If a new reply was just submitted locally without reload, refresh the activity's reply index once
    if (resolved.size < replyEls.length) {
      replies = await fetchActivityRepliesIndex(activityId, true);
      matchAll(replies);
    }

    return resolved;
  }

  let tooltipAnchorEl = null;

  function ensureTooltipElement() {
    if (tooltipEl && document.body.contains(tooltipEl)) return tooltipEl;
    tooltipEl = document.createElement('div');
    tooltipEl.className = 'al-dislikes-tooltip';

    tooltipEl.addEventListener('mouseenter', () => {
      if (tooltipHideTimer !== null) {
        window.clearTimeout(tooltipHideTimer);
        tooltipHideTimer = null;
      }
    });
    tooltipEl.addEventListener('mouseleave', () => {
      scheduleHideTooltip();
    });

    document.body.appendChild(tooltipEl);
    return tooltipEl;
  }

  function scheduleHideTooltip() {
    if (tooltipHideTimer !== null) {
      window.clearTimeout(tooltipHideTimer);
    }
    tooltipHideTimer = window.setTimeout(() => {
      if (tooltipEl) tooltipEl.style.display = 'none';
      tooltipAnchorEl = null;
      tooltipHideTimer = null;
    }, 120);
  }

  function showTooltip(anchorEl, key) {
    const cached = getCachedTarget(key);
    if (!cached || cached.count <= 0 || cached.users.length === 0) {
      if (tooltipEl && tooltipAnchorEl === anchorEl) {
        tooltipEl.style.display = 'none';
        tooltipAnchorEl = null;
      }
      return;
    }
    tooltipAnchorEl = anchorEl;

    if (tooltipHideTimer !== null) {
      window.clearTimeout(tooltipHideTimer);
      tooltipHideTimer = null;
    }

    const tip = ensureTooltipElement();
    tip.replaceChildren();

    const title = document.createElement('div');
    title.className = 'al-dislikes-tooltip-title';
    title.textContent = `Disliked by (${cached.count})`;
    tip.appendChild(title);

    const list = document.createElement('div');
    list.className = 'al-dislikes-tooltip-list';

    for (const user of cached.users.slice(0, 10)) {
      if (!user || typeof user.username !== 'string') continue;

      const item = document.createElement('a');
      item.className = 'al-dislikes-tooltip-item';
      item.href = `https://anilist.co/user/${encodeURIComponent(user.username)}/`;
      item.target = '_blank';
      item.rel = 'noopener noreferrer';

      if (isValidHttpsUrl(user.avatar_url)) {
        const img = document.createElement('img');
        img.className = 'al-dislikes-tooltip-avatar';
        img.src = user.avatar_url;
        img.alt = user.username;
        img.loading = 'lazy';
        item.appendChild(img);
      } else {
        const placeholder = document.createElement('span');
        placeholder.className = 'al-dislikes-tooltip-avatar';
        item.appendChild(placeholder);
      }

      const name = document.createElement('span');
      name.className = 'al-dislikes-tooltip-name';
      name.textContent = user.username;
      item.appendChild(name);

      list.appendChild(item);
    }

    tip.appendChild(list);

    if (cached.count > cached.users.length) {
      const more = document.createElement('div');
      more.className = 'al-dislikes-tooltip-more';
      more.textContent = `and ${cached.count - cached.users.length} more`;
      tip.appendChild(more);
    }

    tip.style.display = 'block';
    const rect = anchorEl.getBoundingClientRect();
    const tipRect = tip.getBoundingClientRect();

    let top = rect.top - tipRect.height - 8;
    if (top < 8) {
      top = rect.bottom + 8;
    }
    let left = rect.left + rect.width / 2 - tipRect.width / 2;
    left = Math.max(8, Math.min(left, window.innerWidth - tipRect.width - 8));

    tip.style.top = `${Math.round(top)}px`;
    tip.style.left = `${Math.round(left)}px`;
  }

  function updateButtonUi(btn, countSpan, key) {
    const cached = getCachedTarget(key);
    const count = cached ? cached.count : 0;
    const disliked = cached ? cached.dislikedByMe : false;

    countSpan.textContent = count > 0 ? String(count) : '';
    btn.classList.toggle('al-disliked', disliked);
    btn.classList.toggle('al-pending', pendingToggleKeys.has(key));
    btn.setAttribute('aria-pressed', disliked ? 'true' : 'false');
    btn.setAttribute('aria-label', disliked ? `Remove dislike (${count})` : `Dislike (${count})`);
  }

  function refreshAllVisibleButtonsForKey(key) {
    const wraps = document.querySelectorAll('.al-dislike-wrap[data-al-target-key]');
    for (const wrap of wraps) {
      if (wrap.dataset.alTargetKey !== key && wrap.dataset.targetKey !== key) {
        continue;
      }
      const btn = wrap.querySelector('.al-dislike-btn');
      const countSpan = wrap.querySelector('.al-dislike-count');
      if (btn && countSpan) {
        updateButtonUi(btn, countSpan, key);
      }
    }
  }

  function readTargetFromWrap(dislikeWrap) {
    const targetType = dislikeWrap.dataset.targetType;
    const targetId = Number(dislikeWrap.dataset.targetId);
    const targetKey = dislikeWrap.dataset.targetKey || makeKey(targetType, targetId);
    if (
      (targetType !== 'activity' && targetType !== 'reply' && targetType !== 'review') ||
      !Number.isSafeInteger(targetId) ||
      targetId <= 0
    ) {
      return null;
    }
    return { targetType, targetId, targetKey };
  }

  async function executeToggle(type, id, explicitToken = null) {
    const key = makeKey(type, id);
    if (pendingToggleKeys.has(key)) return;

    const token = explicitToken || getActiveToken();
    if (!token) return;

    const prev = getCachedTarget(key) || {
      count: 0,
      dislikedByMe: false,
      users: [],
    };

    const nextDisliked = !prev.dislikedByMe;
    const nextCount = Math.max(0, prev.count + (nextDisliked ? 1 : -1));

    pendingToggleKeys.add(key);
    setCachedTarget(key, {
      count: nextCount,
      dislikedByMe: nextDisliked,
      users: prev.users,
    });
    refreshAllVisibleButtonsForKey(key);

    try {
      const response = await workerRequest('POST', '/api/toggle', {
        token,
        body: { id, type },
      });

      if (response.status === 401) {
        setCachedTarget(key, { ...prev, dislikedByMe: false });
        const tokenPayload = decodeJwtPayload(token);
        const userToClear = tokenPayload?.username || getActiveAniListUsername();
        if (userToClear) {
          removeTokenForUser(userToClear);
        }
        for (const [cachedKey, cachedVal] of targetCache.entries()) {
          if (cachedVal.dislikedByMe) {
            targetCache.set(cachedKey, { ...cachedVal, dislikedByMe: false });
          }
        }
        pendingToggleKeys.delete(key);
        refreshAllVisibleButtonsForKey(key);
        showToast('Session expired. Log in with AniList to continue.', 'Log In', () => {
          startOAuthLogin()
            .then((newToken) => executeToggle(type, id, newToken))
            .catch(() => {});
        });
        return;
      }

      if (response.status === 429) {
        setCachedTarget(key, prev);
        pendingToggleKeys.delete(key);
        refreshAllVisibleButtonsForKey(key);
        showToast('Slow down — too many dislike toggles. Try again in a few seconds.');
        return;
      }

      if (response.status < 200 || response.status >= 300 || !response.data) {
        setCachedTarget(key, prev);
        pendingToggleKeys.delete(key);
        refreshAllVisibleButtonsForKey(key);
        showToast('Failed to update dislike. Please try again.');
        return;
      }

      setCachedTarget(key, {
        count: Number(response.data.count) || 0,
        dislikedByMe: Boolean(response.data.disliked),
        users: prev.users,
      });
      pendingToggleKeys.delete(key);
      refreshAllVisibleButtonsForKey(key);

      // Refresh preview list for this target quietly in the background
      fetchBatch([{ id, type }], true);
    } catch {
      setCachedTarget(key, prev);
      pendingToggleKeys.delete(key);
      refreshAllVisibleButtonsForKey(key);
      showToast('Network error updating dislike.');
    } finally {
      if (pendingToggleKeys.has(key)) {
        pendingToggleKeys.delete(key);
        refreshAllVisibleButtonsForKey(key);
      }
    }
  }

  function handleDislikeClick(dislikeWrap) {
    const target = readTargetFromWrap(dislikeWrap);
    if (!target) return;
    if (pendingToggleKeys.has(target.targetKey)) return;

    const existingJwt = getActiveToken();
    if (!existingJwt) {
      // Open popup synchronously inside user click gesture
      startOAuthLogin()
        .then((newToken) => {
          executeToggle(target.targetType, target.targetId, newToken);
        })
        .catch(() => {});
      return;
    }

    executeToggle(target.targetType, target.targetId);
  }

  function startObserving() {
    if (observer && document.body) {
      // Watch href attribute changes so recycled Vue activity cards rebind to their new post ID.
      observer.observe(document.body, {
        childList: true,
        subtree: true,
        attributes: true,
        attributeFilter: ['href'],
      });
    }
  }

  function stopObserving() {
    if (observer) {
      observer.disconnect();
    }
  }

  function isOurNode(node) {
    if (!(node instanceof Element)) {
      return Boolean(
        node.parentElement &&
          (node.parentElement.closest('.al-dislike-wrap') ||
            node.parentElement.closest('.al-dislikes-tooltip') ||
            node.parentElement.closest('.al-dislikes-toast-container')),
      );
    }
    return Boolean(
      node.id === 'al-dislikes-styles' ||
        node.classList.contains('al-dislike-wrap') ||
        node.classList.contains('al-dislikes-tooltip') ||
        node.classList.contains('al-dislikes-toast-container') ||
        node.closest('.al-dislike-wrap') ||
        node.closest('.al-dislikes-tooltip') ||
        node.closest('.al-dislikes-toast-container'),
    );
  }

  function isOnlyOurMutations(mutations) {
    for (const mutation of mutations) {
      if (isOurNode(mutation.target)) continue;
      if (mutation.type === 'attributes') {
        return false;
      }
      const changedNodes = [...mutation.addedNodes, ...mutation.removedNodes];
      if (changedNodes.length === 0 || !changedNodes.every(isOurNode)) {
        return false;
      }
    }
    return true;
  }

  function bindWrapDataset(dislikeWrap, type, id, key) {
    dislikeWrap.dataset.targetKey = key;
    dislikeWrap.dataset.targetId = String(id);
    dislikeWrap.dataset.targetType = type;
    dislikeWrap.dataset.alTargetKey = key;
  }

  function injectDislikeButton(likeWrap, type, id) {
    const container = likeWrap.closest('.actions') || likeWrap.parentElement;
    if (!container) return;

    const currentKey = makeKey(type, id);
    const existingWrap = container.querySelector('.al-dislike-wrap');

    if (existingWrap) {
      if (existingWrap.dataset.targetKey === currentKey) {
        return;
      }

      // Vue recycled this DOM node for a different post: rebind dataset and re-render immediately
      bindWrapDataset(existingWrap, type, id, currentKey);
      const existingBtn = existingWrap.querySelector('.al-dislike-btn');
      const existingCountSpan = existingWrap.querySelector('.al-dislike-count');
      if (existingBtn && existingCountSpan) {
        updateButtonUi(existingBtn, existingCountSpan, currentKey);
        if (tooltipEl && tooltipAnchorEl === existingBtn) {
          tooltipEl.style.display = 'none';
          tooltipAnchorEl = null;
        }
      }
      return;
    }

    const dislikeWrap = document.createElement('div');
    dislikeWrap.className = 'al-dislike-wrap';
    bindWrapDataset(dislikeWrap, type, id, currentKey);

    const btn = document.createElement('button');
    btn.type = 'button';
    btn.className = 'al-dislike-btn';

    const countSpan = document.createElement('span');
    countSpan.className = 'count al-dislike-count';

    btn.appendChild(countSpan);
    btn.appendChild(createThumbsDownSvg());
    updateButtonUi(btn, countSpan, currentKey);

    btn.addEventListener('click', (event) => {
      event.preventDefault();
      event.stopPropagation();
      handleDislikeClick(dislikeWrap);
    });

    btn.addEventListener('mouseenter', () => {
      const target = readTargetFromWrap(dislikeWrap);
      if (target) {
        showTooltip(btn, target.targetKey);
      }
    });
    btn.addEventListener('mouseleave', () => scheduleHideTooltip());

    dislikeWrap.appendChild(btn);

    const repliesAction = container.querySelector(':scope > .action.replies');
    const likesAction = container.querySelector(':scope > .action.likes');
    if (repliesAction) {
      container.insertBefore(dislikeWrap, repliesAction);
    } else if (likesAction) {
      container.insertBefore(dislikeWrap, likesAction);
    } else if (container.classList.contains('actions')) {
      container.prepend(dislikeWrap);
    } else {
      likeWrap.insertAdjacentElement('beforebegin', dislikeWrap);
    }
  }

  async function fetchBatch(items, forceRefresh = false) {
    const uniqueToFetch = [];
    const seen = new Set();

    for (const item of items) {
      const key = makeKey(item.type, item.id);
      if (seen.has(key)) continue;
      seen.add(key);
      if (!forceRefresh && (fetchedKeys.has(key) || inFlightKeys.has(key))) {
        continue;
      }
      uniqueToFetch.push(item);
      inFlightKeys.add(key);
    }

    if (uniqueToFetch.length === 0) return;

    await waitForNavbarReady();
    if (isNavbarReady()) {
      lastKnownActiveUser = getActiveAniListUsername();
    }
    const token = getActiveToken();

    for (let i = 0; i < uniqueToFetch.length; i += MAX_BATCH_SIZE) {
      const chunk = uniqueToFetch.slice(i, i + MAX_BATCH_SIZE);
      try {
        const response = await workerRequest('POST', '/api/batch', {
          body: { items: chunk },
          token,
        });

        if (response.status >= 200 && response.status < 300 && response.data && typeof response.data === 'object') {
          for (const item of chunk) {
            const key = makeKey(item.type, item.id);
            fetchedKeys.add(key);
            const entry = response.data[key];
            if (entry && typeof entry === 'object') {
              setCachedTarget(key, entry);
              refreshAllVisibleButtonsForKey(key);
            }
          }
        }
      } catch {
        // Ignore transient batch read failures so UI remains clean
      } finally {
        for (const item of chunk) {
          inFlightKeys.delete(makeKey(item.type, item.id));
        }
      }
    }
  }

  function queueIfNeeded(targetsToFetch, type, id) {
    const key = makeKey(type, id);
    if (!fetchedKeys.has(key) && !inFlightKeys.has(key)) {
      targetsToFetch.push({ id, type });
    }
  }

  async function scanAndInject() {
    if (isScanning) {
      rescanRequested = true;
      return;
    }

    isScanning = true;

    try {
      if (isNavbarReady()) {
        const currentUser = getActiveAniListUsername();
        if (lastKnownActiveUser !== undefined && currentUser !== lastKnownActiveUser) {
          fetchedKeys.clear();
          targetCache.clear();
        }
        lastKnownActiveUser = currentUser;
      }

      /** @type {Array<{ id: number, type: 'activity' | 'reply' | 'review' }>} */
      const targetsToFetch = [];

      /** @type {Map<number, Array<{ likeWrap: Element, replyEl: Element }>>} */
      const unresolvedByActivity = new Map();

      stopObserving();
      try {
        injectStyles();

        // Activities
        const activityLikeWraps = document.querySelectorAll('.like-wrap.activity');
        for (const likeWrap of activityLikeWraps) {
          const activityEl = likeWrap.closest('.activity-entry');
          const id = extractActivityId(activityEl) || tryGetVueId(likeWrap, 'activity');
          if (!id || id <= 0) continue;

          injectDislikeButton(likeWrap, 'activity', id);
          queueIfNeeded(targetsToFetch, 'activity', id);
        }

        // Reviews
        const reviewLikeWraps = document.querySelectorAll('.like-wrap.review');
        for (const likeWrap of reviewLikeWraps) {
          const id = extractReviewId(likeWrap);
          if (!id || id <= 0) continue;

          injectDislikeButton(likeWrap, 'review', id);
          queueIfNeeded(targetsToFetch, 'review', id);
        }

        // Replies
        const replyLikeWraps = document.querySelectorAll('.like-wrap.activity_reply');
        for (const likeWrap of replyLikeWraps) {
          const replyEl = likeWrap.closest('.reply');
          if (!replyEl) continue;

          const directId = tryGetVueId(likeWrap, 'reply') || tryGetVueId(replyEl, 'reply');
          if (directId && directId > 0) {
            injectDislikeButton(likeWrap, 'reply', directId);
            queueIfNeeded(targetsToFetch, 'reply', directId);
            continue;
          }

          const activityEl = replyEl.closest('.activity-entry');
          const activityId = extractActivityId(activityEl);
          if (!activityId) continue;

          const container = likeWrap.closest('.actions') || likeWrap.parentElement;
          const existingWrap = container ? container.querySelector('.al-dislike-wrap') : null;
          const meta = extractReplyMetadata(replyEl);
          const replySig = `${activityId}:${meta.username}:${meta.createdAt}`;
          if (
            existingWrap &&
            existingWrap.dataset.targetType === 'reply' &&
            existingWrap.dataset.replySig === replySig &&
            Number(existingWrap.dataset.targetId) > 0
          ) {
            queueIfNeeded(targetsToFetch, 'reply', Number(existingWrap.dataset.targetId));
            continue;
          }

          if (!unresolvedByActivity.has(activityId)) {
            unresolvedByActivity.set(activityId, []);
          }
          unresolvedByActivity.get(activityId).push({ likeWrap, replyEl, replySig });
        }
      } finally {
        startObserving();
      }

      if (unresolvedByActivity.size > 0) {
        const resolvedBatches = await Promise.all(
          Array.from(unresolvedByActivity.entries()).map(async ([activityId, entries]) => ({
            entries,
            idMap: await resolveReplyIdsInContainer(
              activityId,
              entries.map((e) => e.replyEl),
            ),
          })),
        );

        stopObserving();
        try {
          for (const { entries, idMap } of resolvedBatches) {
            for (const entry of entries) {
              const replyId = idMap.get(entry.replyEl);
              if (!replyId || replyId <= 0) continue;
              injectDislikeButton(entry.likeWrap, 'reply', replyId);
              const container = entry.likeWrap.closest('.actions') || entry.likeWrap.parentElement;
              const wrap = container ? container.querySelector('.al-dislike-wrap') : null;
              if (wrap) {
                wrap.dataset.replySig = entry.replySig;
              }
              queueIfNeeded(targetsToFetch, 'reply', replyId);
            }
          }
        } finally {
          startObserving();
        }
      }

      if (targetsToFetch.length > 0) {
        fetchBatch(targetsToFetch);
      }
    } finally {
      isScanning = false;
      if (rescanRequested) {
        rescanRequested = false;
        scheduleScan(SCAN_DEBOUNCE_MS);
      }
    }
  }

  function scheduleScan(delayMs = SCAN_DEBOUNCE_MS) {
    if (scanTimer !== null) {
      window.clearTimeout(scanTimer);
    }
    scanTimer = window.setTimeout(() => {
      scanTimer = null;
      scanAndInject();
    }, delayMs);
  }

  function registerMenuCommands() {
    GM_registerMenuCommand('Log In with AniList', () => {
      startOAuthLogin()
        .then(() => {
          fetchedKeys.clear();
          targetCache.clear();
          showToast('Logged in to AniList Dislikes.');
          scheduleScan(50);
        })
        .catch(() => {});
    });

    GM_registerMenuCommand('Log Out (Clear Local Token)', () => {
      const activeUser = getActiveAniListUsername();
      if (!activeUser) {
        showToast('No active AniList account detected on this page.');
        return;
      }

      removeTokenForUser(activeUser);
      for (const [key, val] of targetCache.entries()) {
        if (val.dislikedByMe) {
          targetCache.set(key, { ...val, dislikedByMe: false });
          refreshAllVisibleButtonsForKey(key);
        }
      }
      showToast(`Logged out locally for "${activeUser}".`);
    });

    GM_registerMenuCommand('Delete All My Dislike Data', async () => {
      const activeUser = getActiveAniListUsername();
      const token = getActiveToken();
      if (!activeUser || !token) {
        window.alert(
          'No active AniList Dislikes login found for the current AniList account. Please log in to AniList and use "Log In with AniList" first.',
        );
        return;
      }

      const confirmed = window.confirm(
        `Permanently delete all dislike data for "${activeUser}" from the server and clear its local token? This cannot be undone.`,
      );
      if (!confirmed) return;

      try {
        const res = await workerRequest('DELETE', '/api/me', { token });
        if (res.status === 401) {
          removeTokenForUser(activeUser);
          window.alert(
            `Your login session for "${activeUser}" has expired. Please log in again and retry deleting your server data.`,
          );
          return;
        }
        if (res.status < 200 || res.status >= 300) {
          window.alert('Failed to delete server data. Please try again later.');
          return;
        }

        removeTokenForUser(activeUser);
        fetchedKeys.clear();
        targetCache.clear();
        for (const wrap of document.querySelectorAll('.al-dislike-wrap[data-al-target-key]')) {
          const btn = wrap.querySelector('.al-dislike-btn');
          const countSpan = wrap.querySelector('.al-dislike-count');
          const targetKey = wrap.dataset.alTargetKey || wrap.dataset.targetKey;
          if (btn && countSpan && targetKey) {
            updateButtonUi(btn, countSpan, targetKey);
          }
        }
        scheduleScan(50);
        window.alert(
          `All dislike data for "${activeUser}" has been permanently erased from the server and locally.`,
        );
      } catch {
        window.alert('Network error while contacting the server. Please try again.');
      }
    });
  }

  function initObserverAndNavigation() {
    observer = new MutationObserver((mutations) => {
      if (window.location.href !== lastUrl) {
        lastUrl = window.location.href;
        if (tooltipEl) tooltipEl.style.display = 'none';
        scheduleScan();
        return;
      }
      if (isOnlyOurMutations(mutations)) {
        return;
      }
      scheduleScan();
    });

    startObserving();

    window.addEventListener('popstate', () => {
      lastUrl = window.location.href;
      if (tooltipEl) tooltipEl.style.display = 'none';
      scheduleScan(100);
    });
  }

  migrateLegacyJwt();
  registerMenuCommands();
  initObserverAndNavigation();
  scheduleScan(0);
})();
