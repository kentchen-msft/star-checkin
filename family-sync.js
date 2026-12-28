'use strict';

function startFamilySync({ plan, taskGroups, weeklyGoal, getLocalMarks, showMarks, showNames }) {
  const byId = id => document.getElementById(id);
  const cacheKey = `${plan}:family-sync-v1`;
  const encoder = new TextEncoder();
  const decoder = new TextDecoder('utf-8', { fatal: true });
  const prefix = 'star-checkin:sync:v1:';
  const syncCodePattern = /^STAR1\.([a-z0-9]{20})\.(sb_publishable_[A-Za-z0-9_-]{20,96})\.([0-9a-f]{64})$/;
  const rpcUrl = ref => `https://${ref}.supabase.co/rest/v1/rpc/`;
  const hex = bytes => Array.from(new Uint8Array(bytes), byte => byte.toString(16).padStart(2, '0')).join('');
  const unhex = string => Uint8Array.from(string.match(/../g), byte => parseInt(byte, 16));
  const hash = text => window.crypto.subtle.digest('SHA-256', encoder.encode(text));
  const sameMarks = (left, right) => left.size === right.size && Array.from(left).every(key => right.has(key));
  const sameNames = (left, right) => left === right ||
    (left !== null && right !== null && left.every((name, index) => name === right[index]));

  const pane = byId('family-sync');
  const status = byId('sync-status');
  const notice = byId('sync-notice');
  const connectForm = byId('sync-connect');
  const controls = byId('sync-controls');
  const setup = byId('sync-setup');
  let session = null;
  let connecting = false;
  let syncing = false;
  let autoPaused = false;
  let cacheFailed = false;

  class SyncError extends Error {
    constructor(message, pause = false) {
      super(message);
      this.pause = pause;
    }
  }

  function announce(text) {
    const message = cacheFailed ? `${text} 浏览器未能保存本机同步设置或待同步记录。` : text;
    if (status.textContent !== message) status.textContent = message;
  }

  function showError(error, fallback) {
    announce(error instanceof SyncError ? error.message : fallback);
  }

  function showControls() {
    connectForm.hidden = Boolean(session);
    setup.hidden = Boolean(session);
    controls.hidden = !session;
  }

  function validateMarks(value) {
    if (!Array.isArray(value) || value.length > taskGroups.size || value.some(key => !taskGroups.has(key))) {
      throw new SyncError('共享记录与当前打卡计划不匹配，未覆盖任何记录。');
    }
    const marks = new Set(value);
    if (marks.size !== value.length) throw new SyncError('共享记录格式有误，未覆盖任何记录。');
    return marks;
  }

  function validateNames(value) {
    if (!Array.isArray(value) || value.length !== 2 || value.some(name => typeof name !== 'string' || name.length > 16)) {
      throw new SyncError('共享显示名格式有误，未覆盖任何记录。', true);
    }
    return value.slice();
  }

  async function openRoom(code) {
    const fields = syncCodePattern.exec(code);
    if (!fields) throw new SyncError('同步码格式不正确，请完整复制以 STAR1 开头的同步码。');
    const [, ref, apiKey, secret] = fields;
    const [id, proof, rawKey] = await Promise.all([
      hash(`${prefix}room:${secret}`).then(hex),
      hash(`${prefix}access:${secret}`).then(hex),
      hash(`${prefix}encrypt:${secret}`)
    ]);
    return {
      url: rpcUrl(ref),
      apiKey,
      id,
      proof,
      binding: `${prefix}${id}:${plan}`,
      key: await window.crypto.subtle.importKey('raw', rawKey, 'AES-GCM', false, ['encrypt', 'decrypt'])
    };
  }

  async function rpc(room, operation, fields) {
    const deadline = new AbortController();
    const timer = setTimeout(() => deadline.abort(), 10000);
    try {
      const response = await window.fetch(`${room.url}star_checkin_${operation}`, {
        method: 'POST',
        headers: { apikey: room.apiKey, 'Content-Type': 'application/json' },
        body: JSON.stringify({ p_room: room.id, p_proof: room.proof, ...fields }),
        credentials: 'omit',
        cache: 'no-store',
        redirect: 'error',
        referrerPolicy: 'no-referrer',
        signal: deadline.signal
      });
      if (response.status === 401 || response.status === 403) {
        throw new SyncError('Supabase 拒绝访问，请检查配置后点「立即同步」。', true);
      }
      if (response.status === 404) throw new SyncError('Supabase 找不到同步接口，请运行数据库配置脚本后点「立即同步」。', true);
      if (!response.ok) throw new SyncError(`Supabase 暂时无法同步（HTTP ${response.status}）。`);
      return await response.json().catch(() => {
        throw new SyncError('同步接口返回了无法读取的响应。', true);
      });
    } catch (error) {
      if (error instanceof SyncError) throw error;
      throw new SyncError('无法连接同步空间，请检查网络后重试。');
    } finally {
      clearTimeout(timer);
    }
  }

  async function readRoom(room) {
    const record = await rpc(room, 'read');
    if (record === null) throw new SyncError('同步码未开通或已失效，请确认已在 Supabase 执行本码的绑定 SQL。', true);
    if (!record || !Number.isInteger(record.revision) || record.revision < 0 || record.revision > 2147483647) {
      throw new SyncError('同步空间返回了无效记录。', true);
    }
    if (record.revision === 0 && record.iv === null && record.payload === null) {
      return { revision: 0, marks: new Set(), names: null };
    }
    if (record.revision === 0 || typeof record.iv !== 'string' || !/^[0-9a-f]{24}$/.test(record.iv) ||
      typeof record.payload !== 'string' || record.payload.length < 32 || record.payload.length > 24000 ||
      record.payload.length % 2 !== 0 || !/^[0-9a-f]+$/.test(record.payload)) {
      throw new SyncError('共享记录格式有误，未覆盖任何记录。', true);
    }
    let plain;
    try {
      const data = await window.crypto.subtle.decrypt({
        name: 'AES-GCM', iv: unhex(record.iv), additionalData: encoder.encode(`${room.binding}:${record.revision}`)
      }, room.key, unhex(record.payload));
      plain = JSON.parse(decoder.decode(data));
    } catch (error) {
      throw new SyncError('共享记录无法解密，可能属于不同计划或已损坏。', true);
    }
    if (Array.isArray(plain)) {
      return { revision: record.revision, marks: validateMarks(plain), names: null };
    }
    if (!plain || plain.version !== 2) {
      throw new SyncError('无法识别共享记录的版本，未覆盖任何记录。', true);
    }
    return { revision: record.revision, marks: validateMarks(plain.marks), names: validateNames(plain.names) };
  }

  async function writeRoom(room, revision, marks, names) {
    const iv = window.crypto.getRandomValues(new Uint8Array(12));
    const sorted = Array.from(marks).sort();
    // Keep the original array format until a family explicitly saves display names.
    const payload = names === null ? sorted : { version: 2, marks: sorted, names };
    const encrypted = await window.crypto.subtle.encrypt({
      name: 'AES-GCM', iv, additionalData: encoder.encode(`${room.binding}:${revision + 1}`)
    }, room.key, encoder.encode(JSON.stringify(payload)));
    const saved = await rpc(room, 'write', { p_revision: revision, p_iv: hex(iv), p_payload: hex(encrypted) });
    if (typeof saved !== 'boolean') throw new SyncError('同步空间没有确认写入。');
    return saved;
  }

  function applyChanges(base, changes) {
    const marks = new Set(base);
    const totals = new Map();
    let skipped = 0;
    // Apply removals first so changing the day of a completed task frees its weekly slot.
    for (const [key, checked] of changes) {
      if (!checked) marks.delete(key);
    }
    for (const key of marks) {
      const group = taskGroups.get(key);
      if (group !== null) totals.set(group, (totals.get(group) || 0) + 1);
    }
    for (const [key, checked] of changes) {
      if (!checked || marks.has(key)) continue;
      const group = taskGroups.get(key);
      const count = totals.get(group) || 0;
      if (group !== null && count >= weeklyGoal) {
        skipped += 1;
        continue;
      }
      marks.add(key);
      if (group !== null) totals.set(group, count + 1);
    }
    return { marks, skipped };
  }

  function persist() {
    try {
      localStorage.setItem(cacheKey, JSON.stringify({
        code: session.code,
        marks: Array.from(session.marks),
        pending: Array.from(session.pending),
        names: session.names,
        pendingNames: session.pendingNames
      }));
      cacheFailed = false;
    } catch (error) {
      cacheFailed = true;
    }
  }

  function hasPendingChanges() {
    return session.pending.size > 0 || session.pendingNames !== null;
  }

  function showSharedState() {
    showMarks(applyChanges(session.marks, session.pending).marks);
    if (showNames) showNames(session.pendingNames || session.names);
  }

  async function syncNow() {
    if (!session || syncing) return;
    syncing = true;
    let skipped = 0;
    try {
      if (hasPendingChanges()) announce('正在同步家庭记录…');
      if (!session.room) session.room = await openRoom(session.code);
      for (let attempt = 0; attempt < 4; attempt++) {
        const remote = await readRoom(session.room);
        const sent = new Map(session.pending);
        const sentNames = session.pendingNames;
        const names = sentNames === null ? remote.names : sentNames;
        const result = applyChanges(remote.marks, sent);
        if ((!sameMarks(remote.marks, result.marks) || !sameNames(remote.names, names)) &&
          !await writeRoom(session.room, remote.revision, result.marks, names)) continue;
        skipped += result.skipped;
        session.marks = result.marks;
        session.names = names;
        for (const [key, checked] of sent) {
          if (session.pending.get(key) === checked) session.pending.delete(key);
        }
        if (session.pendingNames === sentNames) session.pendingNames = null;
        persist();
        showSharedState();
        if (!hasPendingChanges()) {
          if (skipped) notice.textContent = `有 ${skipped} 次未加入共享记录：另一台设备已完成对应的每周目标。`;
          announce('家庭记录已同步。');
          return;
        }
      }
      announce('其他设备也在更新，本机改动已保留，将再试。');
    } catch (error) {
      if (error instanceof SyncError && error.pause) autoPaused = true;
      showError(error, '暂时无法同步，当前页面上的改动仍保留。');
    } finally {
      syncing = false;
    }
  }

  async function connect(event) {
    event.preventDefault();
    if (connecting || session) return;
    connecting = true;
    const submit = byId('sync-connect-button');
    submit.disabled = true;
    notice.textContent = '';
    announce('正在连接家庭记录…');
    try {
      const code = byId('sync-code').value.trim();
      const room = await openRoom(code);
      let remote = await readRoom(room);
      if (byId('sync-seed').checked) {
        const existing = new Set(getLocalMarks());
        if (remote.revision > 0) {
          notice.textContent = '共享空间已有记录；本机的独立记录保留，没有自动合并。';
        } else if (existing.size) {
          if (await writeRoom(room, 0, existing, null)) {
            remote = { marks: existing, names: null };
          } else {
            remote = await readRoom(room);
            notice.textContent = '另一台设备已建立共享记录；本机的独立记录仍保留。';
          }
        }
      }
      session = { code, room, marks: remote.marks, pending: new Map(), names: remote.names, pendingNames: null };
      autoPaused = false;
      persist();
      showSharedState();
      showControls();
      connectForm.reset();
      byId('sync-generated-code').value = '';
      byId('sync-binding-sql').value = '';
      byId('sync-setup-result').hidden = true;
      announce('家庭记录已连接。');
    } catch (error) {
      showError(error, '连接失败，本机原有记录没有更改。');
    } finally {
      connecting = false;
      submit.disabled = false;
    }
  }

  function disconnect() {
    if (syncing || hasPendingChanges()) {
      announce('仍有正在同步或未同步的记录，请联网同步后再断开。');
      return;
    }
    try {
      localStorage.removeItem(cacheKey);
    } catch (error) {
      announce('浏览器未能删除同步设置，当前没有断开。');
      return;
    }
    session = null;
    autoPaused = false;
    cacheFailed = false;
    byId('sync-shared-code').value = '';
    byId('sync-shared-code').hidden = true;
    notice.textContent = '';
    showMarks(getLocalMarks());
    if (showNames) showNames(null);
    showControls();
    announce('已断开本机同步，当前显示本机的独立记录。');
  }

  async function generateCode(event) {
    event.preventDefault();
    const submit = byId('sync-generate-button');
    submit.disabled = true;
    try {
      const ref = /^https:\/\/([a-z0-9]{20})\.supabase\.co\/?$/.exec(byId('sync-project-url').value.trim());
      const apiKey = byId('sync-public-key').value.trim();
      if (!ref || !/^sb_publishable_[A-Za-z0-9_-]{20,96}$/.test(apiKey)) {
        throw new SyncError('请填写 Supabase 的项目 HTTPS 地址和 sb_publishable_ 开头的公开密钥。不要填写 Secret Key。');
      }
      const code = `STAR1.${ref[1]}.${apiKey}.${hex(window.crypto.getRandomValues(new Uint8Array(32)))}`;
      const room = await openRoom(code);
      const proofHash = hex(await hash(room.proof));
      byId('sync-generated-code').value = code;
      byId('sync-binding-sql').value = `insert into star_checkin_private.rooms (room_id, proof_hash)\nvalues ('${room.id}', '${proofHash}');`;
      byId('sync-setup-result').hidden = false;
      announce('已生成同步码。请先在 SQL Editor 执行下方绑定 SQL，然后用同步码连接。');
    } catch (error) {
      showError(error, '无法生成同步码，请确认浏览器支持 Web Crypto。');
    } finally {
      submit.disabled = false;
    }
  }

  connectForm.addEventListener('submit', connect);
  byId('sync-generate').addEventListener('submit', generateCode);
  byId('sync-refresh').addEventListener('click', () => {
    autoPaused = false;
    return syncNow();
  });
  byId('sync-disconnect').addEventListener('click', disconnect);
  byId('sync-reveal').addEventListener('click', () => {
    const code = byId('sync-shared-code');
    code.value = session.code;
    code.hidden = false;
    code.focus();
    code.select();
    notice.textContent = '持有同步码即可读写记录，仅分享给家人。';
  });
  const syncAutomatically = () => {
    if (!autoPaused && !document.hidden) return syncNow();
  };
  window.addEventListener('online', syncAutomatically);
  document.addEventListener('visibilitychange', syncAutomatically);
  setInterval(syncAutomatically, 15000);

  const cachedNames = value => value === null || value === undefined ? null : validateNames(value);
  try {
    const stored = localStorage.getItem(cacheKey);
    if (stored) {
      const saved = JSON.parse(stored);
      if (!syncCodePattern.test(saved.code) || !Array.isArray(saved.pending) ||
        saved.pending.some(pair => !Array.isArray(pair) || pair.length !== 2 ||
          !taskGroups.has(pair[0]) || typeof pair[1] !== 'boolean')) {
        throw new SyncError('本机的同步设置格式有误。');
      }
      session = {
        code: saved.code,
        room: null,
        marks: validateMarks(saved.marks),
        pending: new Map(saved.pending),
        names: cachedNames(saved.names),
        pendingNames: cachedNames(saved.pendingNames)
      };
      showSharedState();
      pane.open = true;
      announce('已加载本机的共享记录，正在检查更新…');
      syncNow();
    } else {
      announce('未连接家庭同步，记录只保存在这个浏览器。');
    }
  } catch (error) {
    announce('本机共享记录无法读取，仍显示独立记录。需要时可重新输入家庭同步码。');
  }
  showControls();

  function queueChanges() {
    persist();
    announce(autoPaused ? '改动已留在本机，请检查连接后点「立即同步」。' : '改动已记录，等待家庭同步。');
    syncAutomatically();
    return true;
  }

  return {
    record(key, checked) {
      if (!session) return false;
      session.pending.set(key, checked);
      return queueChanges();
    },
    recordNames(names) {
      if (!session) return false;
      session.pendingNames = validateNames(names);
      if (showNames) showNames(session.pendingNames);
      return queueChanges();
    }
  };
}
