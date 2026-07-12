// Claude Navigate v0.6.4 (Chrome拡張 content script)
// claude.aiの長い会話にナビパネルを追加: 右カラムに質問一覧(ジャンプ可)、
// 左パネルに「今読んでる回答に対応する質問」、任意メッセージの浮動パネル。
// 読み取り専用・サーバー不要。userscript版v0.5.1からの変更:
//   - 独立拡張機能化(manifest.json / options / service worker)
//   - パネルタイトル「質問一覧」→「ナビ」、🔗の右に⚙(設定ページを開く)
//   - Q/A行をインラインフロー化(番号は1行目だけ、2行目以降は左端まで回り込む)
//   - Q/Aの表示文字数を設定ページのスライダーで調整(chrome.storage.sync、開いたタブへ即反映)
// v0.6.1: 行間(line-height)と行の上下余白もスライダーで調整可能に(CSS変数で即反映)。
// v0.6.3: 行間スカスカの根治(行ボックスのstrut: .ccn-rowがclaude.aiの大きなline-heightを
//   継承し、ラベルに小さい値を指定しても各行が縮まなかった→rowに明示指定)。
//   表示量を文字数指定から「行数指定」(line-clamp)に変更=カラム幅に応じて表示文字数が
//   動的に変わる。ナビの文字サイズを0.1px刻みで調整可能に。行間0.9〜/余白0〜0.1px刻み。
//   浮動パネル: 短文は内容に合わせて自動で低く、ヘッダに🔍+/🔍-(窓ごとの文字サイズ)。
// 注釈スクリプト(userscript)とはDOM属性タグの規約(data-cca-message-uuid)のみ共有。
// 表・フェッチは各自独立なので共存に順序依存なし。

(function () {
  'use strict';

  // ========================================================================
  // ==== CORE SECTION ======================================================
  // このセクションは携帯版スクリプトと完全に同一に保つ(修正時は両方に同じ
  // 差分を当てる)。UI固有の処理を混ぜないこと。
  //
  // 役割:
  //   - org_id / conv_id の検出
  //   - 会話JSON(API)の取得
  //   - signature照合によるDOM要素への data-cca-message-uuid 属性付与
  //     (注釈スクリプトと同一アルゴリズム・同一属性名。どちらが先に実行
  //      されても同じ値になるため冪等に共存できる)
  //   - 現在ブランチ(表示中の枝)のメッセージ列と質問一覧の構築
  //   - uuid → 直前のhumanメッセージ(=対応プロンプト)の解決
  // ========================================================================

  const ORG_ID_RE  = /\/organizations\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\//;
  const CONV_ID_RE = /\/chat\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})/;
  const LS_ORG_ID  = 'cca_org_id_cache'; // 注釈スクリプトとキャッシュを共有
  const ROOT_UUID  = '00000000-0000-4000-8000-000000000000';

  let orgId = null;
  try { orgId = localStorage.getItem(LS_ORG_ID); } catch (e) {}

  // org_id検出(自動保存・注釈スクリプトと同じ仕組み)
  try {
    const obs = new PerformanceObserver((list) => {
      for (const entry of list.getEntries()) {
        if (entry.entryType !== 'resource') continue;
        const m = entry.name.match(ORG_ID_RE);
        if (m && m[1] && m[1] !== orgId) {
          orgId = m[1];
          try { localStorage.setItem(LS_ORG_ID, orgId); } catch (e) {}
        }
      }
    });
    obs.observe({ type: 'resource', buffered: true });
  } catch (e) {}

  function getConvId() {
    const m = location.pathname.match(CONV_ID_RE);
    return m ? m[1] : null;
  }

  async function fetchConversationJSON(convId) {
    if (!orgId) throw new Error('org_id未検出');
    const url = `https://claude.ai/api/organizations/${orgId}/chat_conversations/${convId}`
      + `?tree=True&rendering_mode=messages&render_all_tools=true&consistency=strong`;
    const res = await fetch(url, { credentials: 'same-origin' });
    if (!res.ok) throw new Error('API HTTP ' + res.status);
    return res.json();
  }

  // ---- メッセージテキスト抽出 ----
  function getMessageText(m) {
    if (!m) return '';
    if (m.sender === 'human') {
      let raw = m.text || '';
      if (!raw) {
        raw = (m.content || []).filter((c) => c.type === 'text').map((c) => c.text || '').join('\n');
      }
      return raw;
    }
    // assistant: textブロックを連結(tool_use等は除外)
    const parts = (m.content || [])
      .filter((c) => c.type === 'text')
      .map((c) => c.text || '')
      .filter(Boolean);
    if (parts.length === 0 && m.text) return m.text;
    return parts.join('\n\n');
  }

  // ---- signature照合(注釈スクリプトから移植・同一アルゴリズム) ----
  function normalizeForMatch(s) {
    return (s || '').replace(/[`#*_]/g, '').replace(/\s+/g, ' ').trim();
  }

  const SIGNATURE_LEN = 40;

  // 【v0.5.1】正規化キャッシュ(注釈スクリプトから移植)。スクロールのたびに全候補の
  // textContentを正規化し直していたのをやめる。指紋は文字数(変化=再計算)。
  // ※CORE変更: 携帯版にも同じ差分を当てること。
  const normCache = new WeakMap(); // element → { fp, norm }
  function normTextOf(el) {
    const fp = el.textContent.length;
    const hit = normCache.get(el);
    if (hit && hit.fp === fp) return hit.norm;
    const norm = normalizeForMatch(el.textContent);
    normCache.set(el, { fp, norm });
    return norm;
  }

  function buildSignaturesFromConv(data) {
    const items = [];
    const msgs = data.chat_messages || [];
    for (const m of msgs) {
      if (m.sender === 'human') {
        let raw = m.text || '';
        if (!raw) {
          raw = (m.content || []).filter((c) => c.type === 'text').map((c) => c.text || '').join(' ');
        }
        const text = normalizeForMatch(raw);
        if (text) {
          items.push({ message_uuid: m.uuid, content_index: 0, type: 'text', signature: text.slice(0, SIGNATURE_LEN) });
        }
        continue;
      }
      const content = m.content || [];
      content.forEach((c, idx) => {
        let raw = '';
        if (c.type === 'text') raw = c.text || '';
        else if (c.type === 'thinking') raw = c.thinking || c.text || '';
        else return; // tool_use/tool_result等はDOM対応が不安定なので対象外
        const text = normalizeForMatch(raw);
        if (!text) return;
        items.push({ message_uuid: m.uuid, content_index: idx, type: c.type, signature: text.slice(0, SIGNATURE_LEN) });
      });
    }
    return items;
  }

  function getCandidateElements() {
    const assistantEls = Array.from(document.querySelectorAll('div.standard-markdown'))
      .filter((el) => !el.closest('[contenteditable]'));
    const humanParents = new Map();
    document.querySelectorAll('p.whitespace-pre-wrap').forEach((p) => {
      if (p.closest('div.standard-markdown')) return;
      if (p.closest('[contenteditable]')) return;
      const parent = p.parentElement;
      if (parent && !humanParents.has(parent)) humanParents.set(parent, true);
    });
    const all = [...assistantEls, ...Array.from(humanParents.keys())];
    all.sort((a, b) => {
      const pos = a.compareDocumentPosition(b);
      if (pos & Node.DOCUMENT_POSITION_FOLLOWING) return -1;
      if (pos & Node.DOCUMENT_POSITION_PRECEDING) return 1;
      return 0;
    });
    return all;
  }

  let lastAttachLog = ''; // 【v0.5.1】スクロールごとのログ洪水を止める(変化時のみ出す)
  function attachMessageUUIDs(data) {
    // 【v0.5.1】照合対象を現在ブランチに限定(注釈スクリプトと同じ原理)。
    // 従来は全ブランチのitemsを線形照合しており、編集分岐で新旧の署名が酷似すると
    // DOM要素に旧ブランチのuuidが付く誤タグが構造的に起きえた(🔗の対応Q解決や
    // ジャンプが静かに狂う)。buildIndexが作る state.branch をそのまま使う。
    // ※CORE変更: 携帯版にも同じ差分を当てること。
    const msgs = (state.branch && state.branch.length) ? state.branch : (data.chat_messages || []);
    const items = buildSignaturesFromConv({ chat_messages: msgs });
    const candidates = getCandidateElements();

    // 【v0.5.1】タグ再検証(注釈スクリプトの第3層を移植): 仮想化で使い回された要素の
    // 陳腐タグ・現ブランチ署名と矛盾するタグを剥がしてから照合する。
    const sigByKey = new Map();
    items.forEach((it) => sigByKey.set(it.message_uuid + '#' + it.content_index, it.signature));
    for (const c of candidates) {
      if (!c.hasAttribute('data-cca-message-uuid')) continue;
      const key = c.getAttribute('data-cca-message-uuid') + '#' + c.getAttribute('data-cca-content-index');
      const sig = sigByKey.get(key);
      if (!sig || !normTextOf(c).includes(sig)) {
        c.removeAttribute('data-cca-message-uuid');
        c.removeAttribute('data-cca-content-index');
        c.removeAttribute('data-cca-content-type');
      }
    }

    let searchFrom = 0;
    let attached = 0;
    for (const item of items) {
      let found = -1;
      for (let i = searchFrom; i < candidates.length; i++) {
        if (normTextOf(candidates[i]).includes(item.signature)) { found = i; break; }
      }
      if (found === -1) continue; // DOM未描画(仮想化で画面外・中断応答等) → skip
      const el = candidates[found];
      el.setAttribute('data-cca-message-uuid', item.message_uuid);
      el.setAttribute('data-cca-content-index', String(item.content_index));
      el.setAttribute('data-cca-content-type', item.type);
      attached++;
      searchFrom = found; // 同一要素に複数signatureがマッチしうるため+1しない
    }
    const logKey = attached + '/' + items.length + '/' + candidates.length;
    if (logKey !== lastAttachLog) {
      lastAttachLog = logKey;
      console.log('[ccn] attached via signature match:', attached,
        '/ items:', items.length, '/ candidates:', candidates.length);
    }
    return attached;
  }

  function getContainersByUUID(uuid) {
    return Array.from(document.querySelectorAll(`[data-cca-message-uuid="${CSS.escape(uuid)}"]`));
  }

  // ---- 会話データのインデックスと現在ブランチの構築 ----
  // tree=Trueで取得したchat_messagesには破棄ブランチも含まれるため、
  // current_leaf_message_uuid から parent_message_uuid を遡って
  // 「いま表示されている枝」だけを取り出す。
  const state = {
    convId: null,
    data: null,
    msgByUuid: new Map(),
    branch: [],        // 現在ブランチのメッセージ(古→新)
    branchHumans: [],  // 現在ブランチのhumanメッセージ(古→新)
    branchIndexByUuid: new Map(), // uuid→現在ブランチ内index(ジャンプ探索用)
    lastFetchAt: 0,
    lastError: null,
  };

  function buildIndex(data) {
    const msgs = data.chat_messages || [];
    state.msgByUuid = new Map();
    for (const m of msgs) state.msgByUuid.set(m.uuid, m);

    let leafUuid = data.current_leaf_message_uuid;
    if (!leafUuid && msgs.length > 0) leafUuid = msgs[msgs.length - 1].uuid;

    const branch = [];
    let cur = leafUuid ? state.msgByUuid.get(leafUuid) : null;
    const guard = new Set(); // 万一の循環参照対策
    while (cur && !guard.has(cur.uuid)) {
      guard.add(cur.uuid);
      branch.push(cur);
      const p = cur.parent_message_uuid;
      if (!p || p === ROOT_UUID) break;
      cur = state.msgByUuid.get(p);
    }
    branch.reverse();
    state.branch = branch;
    state.branchHumans = branch.filter((m) => m.sender === 'human');
    state.branchIndexByUuid = new Map();
    branch.forEach((m, i) => state.branchIndexByUuid.set(m.uuid, i));

    // 【v0.5.1】ジャンプ目星用の累積文字数(高さは概ね文字数に比例、注釈スクリプトと
    // 同じ原理)。各メッセージにヘッダ・余白ぶんの下駄120を足し、畳まれがちな
    // thinkingは1/8だけ算入。※CORE変更: 携帯版にも同じ差分を当てること。
    state.branchCumMid = [];
    state.branchTotalW = 0;
    let acc = 0;
    for (const m of branch) {
      let w = 120 + getMessageText(m).length;
      for (const c of (m.content || [])) {
        if (c.type === 'thinking') w += Math.round((c.thinking || '').length / 8);
      }
      state.branchCumMid.push(acc + w / 2);
      acc += w;
    }
    state.branchTotalW = acc;
  }

  // uuidのメッセージ自身がhumanならそれを、assistantなら親を遡って
  // 最初のhumanメッセージ(=対応プロンプト)を返す
  function findPrecedingHuman(uuid) {
    let cur = state.msgByUuid.get(uuid);
    const guard = new Set();
    while (cur && !guard.has(cur.uuid)) {
      guard.add(cur.uuid);
      if (cur.sender === 'human') return cur;
      const p = cur.parent_message_uuid;
      if (!p || p === ROOT_UUID) return null;
      cur = state.msgByUuid.get(p);
    }
    return null;
  }

  // ---- ジャンプエンジン(2段階ジャンプ+フォールバック連鎖) ----
  // claude.aiは長い会話で画面外のターンをDOMから外す(仮想化)ため、目的の
  // メッセージ要素が存在しないことがある。その場合はスクロール位置を
  // ブランチ内位置比率から推定して移動→描画待ち→再照合、を二分探索で
  // 繰り返して目的要素を出現させる。smoothスクロールは使わない
  // (スクロール中に仮想化でDOMが入れ替わり着地がズレるため)。
  // 着地種別(kind):
  //   direct       … 質問本体に着地
  //   above-answer … 質問本体が照合不能(折りたたみ等)のため、回答ターンの
  //                  一つ上の要素(=質問カード自体)に着地
  //   answer       … 上記も取れず回答先頭に着地
  //   nearest      … 探索収束後も未検出、ブランチ上最寄りのマッチ済み要素に着地
  function sleep(ms) { return new Promise((r) => setTimeout(r, ms)); }

  function findScrollContainer() {
    let el = document.querySelector('[data-cca-message-uuid]');
    if (!el) {
      const c = getCandidateElements();
      el = c.length > 0 ? c[0] : null;
    }
    while (el && el !== document.body) {
      const p = el.parentElement;
      if (!p) break;
      let st = null;
      try { st = getComputedStyle(p); } catch (e) {}
      if (st && p.scrollHeight > p.clientHeight + 10 && /(auto|scroll)/.test(st.overflowY)) return p;
      el = p;
    }
    return document.scrollingElement || document.documentElement;
  }

  // 兄弟要素に別メッセージを含む高さ(=ターン単位の包み)まで親を遡る
  function getTurnWrapper(el) {
    let cur = el;
    while (cur.parentElement && cur.parentElement !== document.body) {
      const p = cur.parentElement;
      for (const sib of p.children) {
        if (sib === cur) continue;
        if (sib.nodeType !== 1 || !sib.querySelector) continue;
        if ((sib.matches && sib.matches('[data-cca-message-uuid]')) || sib.querySelector('[data-cca-message-uuid]')) {
          return cur;
        }
      }
      cur = p;
    }
    return el;
  }

  // 高さゼロの装飾要素を飛ばして直前の実体ある兄弟要素を返す
  function getPrevVisibleSibling(el) {
    let sib = el.previousElementSibling;
    while (sib) {
      let h = 0;
      try { h = sib.getBoundingClientRect().height; } catch (e) {}
      if (h > 8) return sib;
      sib = sib.previousElementSibling;
    }
    return null;
  }

  // 現在のDOMで到達可能な着地先を解決(①本人 → ②回答の一つ上 → ③回答)
  function resolveJumpTarget(uuid) {
    const direct = getContainersByUUID(uuid);
    if (direct.length > 0) return { el: direct[0], kind: 'direct' };
    const idx = state.branchIndexByUuid.has(uuid) ? state.branchIndexByUuid.get(uuid) : -1;
    if (idx >= 0) {
      for (let i = idx + 1; i < state.branch.length; i++) {
        const m = state.branch[i];
        if (m.sender !== 'assistant') break; // 直後の回答までが対象
        const els = getContainersByUUID(m.uuid);
        if (els.length > 0) {
          const wrap = getTurnWrapper(els[0]);
          const prev = getPrevVisibleSibling(wrap);
          if (prev) return { el: prev, kind: 'above-answer' };
          return { el: els[0], kind: 'answer' };
        }
      }
    }
    return null;
  }

  // 現在DOMに描画されているメッセージのブランチindex範囲(探索の方向判定用)
  function getVisibleBranchIndexRange() {
    let min = Infinity, max = -Infinity;
    document.querySelectorAll('[data-cca-message-uuid]').forEach((el) => {
      const u = el.getAttribute('data-cca-message-uuid');
      if (!state.branchIndexByUuid.has(u)) return;
      const i = state.branchIndexByUuid.get(u);
      if (i < min) min = i;
      if (i > max) max = i;
    });
    return (max < 0) ? null : { min, max };
  }

  function findNearestMatchedElement(targetIdx) {
    let best = null, bd = Infinity;
    document.querySelectorAll('[data-cca-message-uuid]').forEach((el) => {
      const u = el.getAttribute('data-cca-message-uuid');
      if (!state.branchIndexByUuid.has(u)) return;
      const d = Math.abs(state.branchIndexByUuid.get(u) - targetIdx);
      if (d < bd) { bd = d; best = el; }
    });
    return best;
  }

  const JUMP_MAX_PROBES = 12;
  const JUMP_RENDER_WAIT_MS = 350;
  let jumpBusy = false;

  // 戻り値: { el, kind } または null。スクロール自体もここで行う。
  async function jumpToMessage(uuid, onStatus) {
    if (jumpBusy) return null;
    jumpBusy = true;
    try {
      if (state.data) attachMessageUUIDs(state.data);
      let t = resolveJumpTarget(uuid);
      if (t) {
        t.el.scrollIntoView({ behavior: 'auto', block: 'start' });
        return t;
      }
      const container = findScrollContainer();
      const targetIdx = state.branchIndexByUuid.has(uuid) ? state.branchIndexByUuid.get(uuid) : -1;
      if (!container || targetIdx < 0 || state.branch.length < 2) return null;

      // 二分探索: lo/hiはscrollTopの探索範囲。
      // 【v0.5.1】初期推定をindex比率から累積文字数比率に変更(目星の精密化)。
      // 二分探索自体は優秀なので初期値だけ改善する。
      let lo = 0;
      let hi = Math.max(0, container.scrollHeight - container.clientHeight);
      const ratio = (state.branchTotalW > 0 && state.branchCumMid[targetIdx] !== undefined)
        ? state.branchCumMid[targetIdx] / state.branchTotalW
        : targetIdx / (state.branch.length - 1);
      let guess = Math.floor(hi * ratio);

      for (let probe = 0; probe < JUMP_MAX_PROBES; probe++) {
        if (onStatus) onStatus(`探索中… ${probe + 1}/${JUMP_MAX_PROBES}`);
        container.scrollTop = guess;
        await sleep(JUMP_RENDER_WAIT_MS); // 仮想化の再描画待ち
        if (state.data) attachMessageUUIDs(state.data);
        t = resolveJumpTarget(uuid);
        if (t) {
          t.el.scrollIntoView({ behavior: 'auto', block: 'start' });
          return t;
        }
        const range = getVisibleBranchIndexRange();
        if (!range) {
          guess = Math.min(hi, guess + Math.floor(container.clientHeight / 2));
          continue;
        }
        if (targetIdx < range.min) {
          hi = Math.min(hi, guess);
          guess = Math.floor((lo + guess) / 2);
        } else if (targetIdx > range.max) {
          lo = Math.max(lo, guess);
          guess = Math.floor((guess + hi) / 2);
        } else {
          // 目標indexは可視範囲内のはずだが要素が取れない(照合不能な折りたたみ等)
          // → 少し上へずらして回答側からのフォールバックを狙う
          guess = Math.max(lo, guess - Math.floor(container.clientHeight / 3));
        }
        if (probe > 2 && hi - lo < 40) break; // 収束したのに未検出
      }
      const near = findNearestMatchedElement(targetIdx);
      if (near) {
        near.scrollIntoView({ behavior: 'auto', block: 'start' });
        return { el: near, kind: 'nearest' };
      }
      return null;
    } finally {
      jumpBusy = false;
    }
  }

  // ---- 更新処理(取得→インデックス→属性付与) ----
  let refreshing = false;
  async function refresh(reason) {
    if (refreshing) return false;
    const convId = getConvId();
    if (!convId) return false;
    refreshing = true;
    try {
      const data = await fetchConversationJSON(convId);
      state.convId = convId;
      state.data = data;
      state.lastFetchAt = Date.now();
      state.lastError = null;
      buildIndex(data);
      attachMessageUUIDs(data);
      console.log('[ccn] refreshed (' + (reason || 'manual') + '): branch=' + state.branch.length
        + ' humans=' + state.branchHumans.length);
      return true;
    } catch (e) {
      state.lastError = e.message || String(e);
      console.warn('[ccn] refresh failed:', e);
      return false;
    } finally {
      refreshing = false;
    }
  }

  // ========================================================================
  // ==== UI SECTION (PC専用) ===============================================
  // 携帯版はこのセクションだけを差し替える。
  //
  // 構成:
  //   - 右カラム: 質問一覧(クリックでジャンプ / 行の「+」で全文パネル)
  //     ヘッダーに [＋表示](最後にクリックしたメッセを全文パネルで開く)
  //     [↻](手動更新) [－](collapse)。collapse中は右端に「❮ 質問」タブ。
  //   - 左コンテキストパネル: 画面中央のClaude回答に対応するプロンプト全文。
  //     ドラッグ移動可・collapse可・位置は保存。
  //   - 浮動テキストパネル: 複数枚、ドラッグ移動可、右上✕で閉じる。
  // ========================================================================

  const LS_LIST_COLLAPSED = 'ccn_pc_list_collapsed';
  const LS_CTX_CLOSED     = 'ccn_pc_ctx_closed';
  const LS_CTX_POS        = 'ccn_pc_ctx_pos';
  const LS_CTX_SIZE       = 'ccn_pc_ctx_size';
  const LS_VISIBLE        = 'ccn_pc_visible';
  const LS_MASTER_POS     = 'ccn_pc_master_pos';
  const LS_LINK           = 'ccn_pc_link';
  const LS_QA             = 'ccn_pc_qa_mode';   // 【v0.5.1】Q&A表示モード
  const LS_LIST_SIZE      = 'ccn_pc_list_size'; // 【v0.5.1】一覧パネルのサイズ

  // 【v0.6.0】表示文字数設定。拡張機能環境ではchrome.storage.syncに保存し、
  // 設定ページ(⚙)での変更を storage.onChanged で開いたままのタブへ即反映する。
  // 拡張でない実行環境(userscriptとして流用した場合)は既定値で動く。
  // 【v0.6.3】表示量は文字数(qChars/aChars)をやめ行数(qLines/aLines)指定に。
  // -webkit-line-clampで切るので、カラム幅を変えると表示文字数が動的に追従する。
  // fontSize(px)追加。全部CSS変数でパネルに即反映される。旧キー(qChars等)は放置(無害)。
  const SETTINGS_DEFAULTS = { qLines: 3, aLines: 2, lineHeight: 1.3, rowPad: 2, fontSize: 11.5, letterSpacing: 0 };
  let settings = { ...SETTINGS_DEFAULTS };
  const IS_EXT = (typeof chrome !== 'undefined') && !!(chrome.storage && chrome.storage.sync);

  // 設定のうちレイアウト系をCSS変数としてパネルに流し込む。
  // renderListと違いDOM再構築なし=スライダー操作中も滑らかに追従する。
  function applyDisplaySettings() {
    if (!listCol) return;
    listCol.style.setProperty('--ccn-lh', String(settings.lineHeight));
    listCol.style.setProperty('--ccn-row-pad', settings.rowPad + 'px');
    listCol.style.setProperty('--ccn-fs', settings.fontSize + 'px');
    listCol.style.setProperty('--ccn-q-lines', String(settings.qLines));
    listCol.style.setProperty('--ccn-a-lines', String(settings.aLines));
    listCol.style.setProperty('--ccn-ls', settings.letterSpacing + 'px');
  }

  if (IS_EXT) {
    chrome.storage.sync.get(SETTINGS_DEFAULTS, (v) => {
      settings = { ...SETTINGS_DEFAULTS, ...v };
      applyDisplaySettings();
      renderList(); // 起動直後の描画が既定値だった場合の上書き(listBody未生成ならno-op)
    });
    chrome.storage.onChanged.addListener((changes, area) => {
      if (area !== 'sync') return;
      let touched = false;
      for (const k of Object.keys(SETTINGS_DEFAULTS)) {
        if (changes[k]) { settings[k] = changes[k].newValue; touched = true; }
      }
      if (touched) { applyDisplaySettings(); renderList(); }
    });
  }

  // lucide (ISC) lightbulb / lightbulb-off / app-window / link-2 / link-2-off v1.23.0
  const ICON_SVG_ATTRS = 'xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"';
  const ICON_LIGHTBULB = `<svg ${ICON_SVG_ATTRS}><path d="M15 14c.2-1 .7-1.7 1.5-2.5 1-.9 1.5-2.2 1.5-3.5A6 6 0 0 0 6 8c0 1 .2 2.2 1.5 3.5.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg>`;
  const ICON_LIGHTBULB_OFF = `<svg ${ICON_SVG_ATTRS}><path d="M16.8 11.2c.8-.9 1.2-2 1.2-3.2a6 6 0 0 0-9.3-5"/><path d="m2 2 20 20"/><path d="M6.3 6.3a4.67 4.67 0 0 0 1.2 5.2c.7.7 1.3 1.5 1.5 2.5"/><path d="M9 18h6"/><path d="M10 22h4"/></svg>`;
  const ICON_APP_WINDOW = `<svg ${ICON_SVG_ATTRS}><rect x="2" y="4" width="20" height="16" rx="2"/><path d="M10 4v4"/><path d="M2 8h20"/><path d="M6 4v4"/></svg>`;
  const ICON_LINK = `<svg ${ICON_SVG_ATTRS}><path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" x2="16" y1="12" y2="12"/></svg>`;
  const ICON_LINK_OFF = `<svg ${ICON_SVG_ATTRS}><path d="M9 17H7A5 5 0 0 1 7 7"/><path d="M15 7h2a5 5 0 0 1 4 8"/><line x1="8" x2="12" y1="12" y2="12"/><line x1="2" x2="22" y1="2" y2="22"/></svg>`;
  // 【v0.6.0】⚙(設定)
  const ICON_GEAR = `<svg ${ICON_SVG_ATTRS}><circle cx="12" cy="12" r="3"/><path d="M12 1v3M12 20v3M4.2 4.2l2.1 2.1M17.7 17.7l2.1 2.1M1 12h3M20 12h3M4.2 19.8l2.1-2.1M17.7 6.3l2.1-2.1"/></svg>`;

  // 一括表示状態(全窓・全カラム)
  let uiVisible = true;
  try { uiVisible = localStorage.getItem(LS_VISIBLE) !== '0'; } catch (e) {}
  let masterBtn = null, ctxWindowBtn = null, linkBtn = null;
  let qaBtn = null; // 【v0.5.1】
  let qaMode = false;
  try { qaMode = localStorage.getItem(LS_QA) === '1'; } catch (e) {}

  // 🔗: 画面上のメッセージクリックでリスト・対応プロンプト窓を同期させるか
  let linkOn = true;
  try { linkOn = localStorage.getItem(LS_LINK) !== '0'; } catch (e) {}

  // Ctrl+F中の一時退避(検索対象からパネル内テキストを外すための回避策)
  let findHidden = false;

  const STYLE = `
    .ccn-ui { box-sizing: border-box; font-family: -apple-system, "Segoe UI", "Hiragino Sans", "Noto Sans JP", sans-serif; }
    .ccn-ui * { box-sizing: border-box; }
    .ccn-ui button {
      cursor: pointer; border: 1px solid #bbb; background: #f7f7f7; color: #333;
      border-radius: 4px; font-size: 11px; padding: 2px 7px; line-height: 1.5;
    }
    .ccn-ui button:hover { background: #eaeaea; }

    /* ---- 右カラム(質問一覧) ---- */
    .ccn-list-col {
      /* 【v0.5.1】bottom固定をやめheight指定に(リサイズ可能にするため)。
         右アンカーなので幅を広げると左方向に展開する。 */
      position: fixed; top: 64px; right: 8px; width: 272px;
      height: calc(100vh - 160px); min-width: 200px; min-height: 140px;
      max-width: 80vw; max-height: calc(100vh - 80px);
      z-index: 99990; display: flex; flex-direction: column;
      background: #fdfdfc; border: 1px solid #ccc; border-radius: 8px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.18); overflow: hidden;
    }
    /* 【v0.5.1】左下リサイズつまみ(右アンカーのパネルは左方向へ広がる) */
    .ccn-resize-bl {
      position: absolute; left: 0; bottom: 0; width: 16px; height: 16px;
      cursor: nesw-resize; z-index: 2;
      background: linear-gradient(45deg, #bbb 0 2px, transparent 2px 5px,
        #bbb 5px 7px, transparent 7px 10px, #bbb 10px 12px, transparent 12px);
      opacity: 0.6;
    }
    .ccn-resize-bl:hover { opacity: 1; }
    .ccn-list-head {
      display: flex; align-items: center; gap: 4px; padding: 6px 8px;
      background: #f0efe9; border-bottom: 1px solid #ddd;
      font-size: 12px; font-weight: 600; color: #444; flex: 0 0 auto;
    }
    .ccn-list-head .ccn-title { flex: 0 0 auto; }
    .ccn-head-spacer { flex: 1 1 auto; }
    .ccn-list-status { font-size: 10px; color: #999; font-weight: 400; padding: 2px 8px; flex: 0 0 auto; }
    .ccn-list-body { flex: 1 1 auto; overflow-y: auto; padding: 4px; }
    /* インラインフロー: Qxxをテキスト先頭のインラインspanに。2行目以降は左端まで回り込む。
       【v0.6.3】スカスカの根治: 行ボックスには「ブロック自身のfont-size×line-height」が
       strutとして必ず参加する。rowがclaude.ai側の大きなline-heightを継承していたため、
       ラベルに小さい値を指定しても各行がstrutより縮まなかった。rowに明示指定して解決。
       表示量は行数クランプ(-webkit-line-clamp)=カラム幅に応じて文字数が動的に変わる。 */
    .ccn-row {
      position: relative; display: block;
      padding: var(--ccn-row-pad, 2px) 24px var(--ccn-row-pad, 2px) 6px;
      letter-spacing: var(--ccn-ls, 0px);
      border-radius: 5px; cursor: pointer;
      border-bottom: 1px solid #eee;
      font-size: var(--ccn-fs, 11.5px);
      line-height: var(--ccn-lh, 1.3); /* strutをラベルと一致させる(スカスカ根治の本体) */
      color: #333;
    }
    .ccn-row:hover { background: #f1efe7; }
    .ccn-row.ccn-active { background: #eae4d3; }
    /* クランプ対象のラッパ。中はインラインフローのまま行数で切る */
    .ccn-row-text {
      display: -webkit-box; -webkit-box-orient: vertical;
      -webkit-line-clamp: var(--ccn-q-lines, 3);
      overflow: hidden; word-break: break-word;
    }
    .ccn-row-num {
      display: inline; font-size: calc(var(--ccn-fs, 11.5px) - 1.5px);
      color: #999; margin-right: 4px; font-weight: 600; line-height: inherit;
    }
    .ccn-row-label { display: inline; font-size: inherit; line-height: inherit; color: inherit; }
    .ccn-row-add { position: absolute; top: 3px; right: 1px; padding: 0 4px !important; box-sizing: border-box; aspect-ratio: 1; display: flex; align-items: center; justify-content: center; }
    /* Q&Aモードの回答行: 小さめ+インデント+控えめ配色 */
    .ccn-row-a {
      padding-left: 22px; border-bottom: 1px dotted #eee;
      font-size: calc(var(--ccn-fs, 11.5px) - 1px); color: #666;
    }
    .ccn-row-a .ccn-row-text { -webkit-line-clamp: var(--ccn-a-lines, 2); }
    .ccn-row-a .ccn-row-num { color: #b9ae8c; }

    /* collapse中の右端タブ */
    .ccn-list-tab {
      position: fixed; top: 45%; right: 0; z-index: 99990;
      writing-mode: vertical-rl; padding: 10px 4px;
      background: #f0efe9; border: 1px solid #ccc; border-right: none;
      border-radius: 8px 0 0 8px; font-size: 12px; color: #444; cursor: pointer;
      box-shadow: -1px 1px 6px rgba(0,0,0,0.15);
    }

    /* ---- 左コンテキストパネル ---- */
    .ccn-ctx {
      position: fixed; top: 72px; left: 8px; width: 300px; max-height: 46vh;
      min-width: 220px; min-height: 40px; resize: both;
      z-index: 99991; display: flex; flex-direction: column;
      background: #fffef8; border: 1px solid #ccc; border-radius: 8px;
      box-shadow: 0 2px 10px rgba(0,0,0,0.18); overflow: hidden;
    }
    .ccn-ctx-head {
      display: flex; align-items: center; gap: 4px; padding: 5px 8px;
      background: #d7eaf6; border-bottom: 1px solid #bcd6e8; cursor: move;
      font-size: 12px; font-weight: 600; color: #35566b; flex: 0 0 auto;
      user-select: none;
    }
    .ccn-ctx-head .ccn-title { flex: 1 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ccn-ctx-body {
      flex: 1 1 auto; overflow-y: auto; padding: 8px 10px;
      font-size: 12px; line-height: 1.65; color: #333;
      white-space: pre-wrap; word-break: break-word;
    }

    /* ---- 浮動テキストパネル ---- */
    .ccn-float {
      position: fixed; width: 360px; height: 300px; min-width: 220px; min-height: 120px;
      z-index: 99992; display: flex; flex-direction: column;
      background: #fdf6c9; border: 1px solid #e0d089; border-radius: 6px;
      box-shadow: 2px 5px 14px rgba(90, 75, 0, 0.3); overflow: hidden; resize: both;
    }
    .ccn-float-head {
      display: flex; align-items: center; gap: 4px; padding: 5px 8px;
      background: #f4e58c; border-bottom: 1px solid #e0d089; cursor: move;
      font-size: 12px; font-weight: 600; color: #6b5d1a; flex: 0 0 auto;
      user-select: none;
    }
    .ccn-float-head .ccn-title { flex: 1 1 auto; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .ccn-float-body {
      flex: 1 1 auto; overflow-y: auto; padding: 8px 10px;
      font-size: 12px; line-height: 1.65; color: #333;
      white-space: pre-wrap; word-break: break-word;
    }

    /* ---- 一括表示トグル ---- */
    .ccn-master-btn {
      position: fixed; right: 6px; top: 62%; z-index: 99993;
      width: 30px; height: 30px; padding: 0; display: flex;
      align-items: center; justify-content: center;
      background: #f7f7f7; border: 1px solid #bbb; border-radius: 50%;
      color: #666; cursor: pointer; opacity: 0.7;
      box-shadow: 0 1px 5px rgba(0,0,0,0.2);
    }
    .ccn-master-btn:hover { opacity: 1; background: #eee; }
    .ccn-master-btn svg { width: 16px; height: 16px; }
    .ccn-icon-btn svg { width: 13px; height: 13px; vertical-align: -2px; }

    /* ジャンプ先の一時ハイライト(橙=本命着地 / 青=代替着地) */
    .ccn-jump-flash { outline: 3px solid rgba(230, 160, 30, 0.85) !important; outline-offset: 4px; border-radius: 6px; transition: outline-color 1.2s ease; }
    .ccn-jump-flash.ccn-fade { outline-color: rgba(230, 160, 30, 0) !important; }
    .ccn-jump-flash-alt { outline: 3px solid rgba(60, 140, 220, 0.85) !important; outline-offset: 4px; border-radius: 6px; transition: outline-color 1.2s ease; }
    .ccn-jump-flash-alt.ccn-fade { outline-color: rgba(60, 140, 220, 0) !important; }

    /* ---- ダークモード ---- */
    html.dark .ccn-list-col, [data-mode="dark"] .ccn-list-col,
    html.dark .ccn-ctx,      [data-mode="dark"] .ccn-ctx {
      background: #26241f; border-color: #4a463d; color: #ddd;
    }
    html.dark .ccn-float, [data-mode="dark"] .ccn-float {
      background: #383420; border-color: #565030; color: #ddd;
    }
    html.dark .ccn-list-head, [data-mode="dark"] .ccn-list-head,
    html.dark .ccn-list-tab,  [data-mode="dark"] .ccn-list-tab {
      background: #3a372f; border-color: #4a463d; color: #ddd;
    }
    html.dark .ccn-ctx-head, [data-mode="dark"] .ccn-ctx-head {
      background: #2c3e4c; border-color: #3d5261; color: #b8d4e6;
    }
    html.dark .ccn-float-head, [data-mode="dark"] .ccn-float-head {
      background: #4c4526; border-color: #565030; color: #e0d089;
    }
    html.dark .ccn-master-btn, [data-mode="dark"] .ccn-master-btn {
      background: #3a372f; border-color: #5a5548; color: #bbb;
    }
    html.dark .ccn-row-label, [data-mode="dark"] .ccn-row-label,
    html.dark .ccn-ctx-body,  [data-mode="dark"] .ccn-ctx-body,
    html.dark .ccn-float-body,[data-mode="dark"] .ccn-float-body { color: #ddd; }
    html.dark .ccn-row,       [data-mode="dark"] .ccn-row { border-color: #3a372f; }
    html.dark .ccn-row:hover, [data-mode="dark"] .ccn-row:hover { background: #34312a; }
    html.dark .ccn-row.ccn-active, [data-mode="dark"] .ccn-row.ccn-active { background: #48432f; }
    html.dark .ccn-ui button, [data-mode="dark"] .ccn-ui button {
      background: #3a372f; border-color: #5a5548; color: #ddd;
    }
  `;

  function injectStyles() {
    const s = document.createElement('style');
    s.textContent = STYLE;
    document.head.appendChild(s);
  }

  // ---- 汎用: ドラッグ移動(ヘッダー把持) ----
  function makeDraggable(panel, handle, onEnd) {
    handle.addEventListener('mousedown', (e) => {
      if (e.target.closest('button')) return; // ボタン操作はドラッグにしない
      e.preventDefault();
      const startX = e.clientX, startY = e.clientY;
      const rect = panel.getBoundingClientRect();
      const origLeft = rect.left, origTop = rect.top;
      panel.style.left = origLeft + 'px';
      panel.style.top = origTop + 'px';
      panel.style.right = 'auto';
      panel.style.bottom = 'auto';
      function onMove(ev) {
        const nl = Math.max(0, Math.min(window.innerWidth - 60, origLeft + ev.clientX - startX));
        const nt = Math.max(0, Math.min(window.innerHeight - 32, origTop + ev.clientY - startY));
        panel.style.left = nl + 'px';
        panel.style.top = nt + 'px';
      }
      function onUp() {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (onEnd) onEnd(panel.getBoundingClientRect());
      }
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
  }

  // ---- 浮動テキストパネル ----
  let floatCount = 0;
  function openTextPanel(title, text) {
    const panel = document.createElement('div');
    panel.className = 'ccn-ui ccn-float';
    const offset = (floatCount % 8) * 26;
    floatCount++;
    panel.style.top = (90 + offset) + 'px';
    panel.style.left = (Math.max(20, window.innerWidth / 2 - 180) + offset) + 'px';

    const head = document.createElement('div');
    head.className = 'ccn-float-head';
    const titleEl = document.createElement('span');
    titleEl.className = 'ccn-title';
    titleEl.textContent = title;
    // 【v0.6.3】🔍+/🔍-: この窓の本文文字サイズを1px刻みで変更(窓ごと独立・保存なし)
    let floatFs = 12;
    const body = document.createElement('div');
    body.className = 'ccn-float-body';
    body.textContent = text || '(本文なし)';
    const mkZoom = (label, delta) => {
      const b = document.createElement('button');
      b.textContent = label;
      b.title = '文字サイズ' + (delta > 0 ? '拡大' : '縮小');
      b.style.cssText = 'font-size:10px;padding:1px 4px;white-space:nowrap;width:32px;';
      b.addEventListener('click', () => {
        floatFs = Math.min(20, Math.max(8, floatFs + delta));
        body.style.fontSize = floatFs + 'px';
      });
      return b;
    };
    const zoomIn = mkZoom('🔍+', 1);
    const zoomOut = mkZoom('🔍-', -1);
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.style.marginLeft = '24px'; // ✕の左にボタン一つ分の空白
    closeBtn.addEventListener('click', () => panel.remove());
    head.appendChild(titleEl);
    head.appendChild(zoomIn);
    head.appendChild(zoomOut);
    head.appendChild(closeBtn);

    panel.appendChild(head);
    panel.appendChild(body);
    panel.style.display = uiVisible ? 'flex' : 'none';
    document.body.appendChild(panel);
    // 【v0.6.3】短文は内容に合わせて縦を自動で詰める(長文は従来の既定300pxのまま)。
    // display:noneだと測れないので、非表示時は一時的にvisibility切替で測る。
    const wasHidden = panel.style.display === 'none';
    if (wasHidden) { panel.style.visibility = 'hidden'; panel.style.display = 'flex'; }
    const needed = head.offsetHeight + body.scrollHeight + 2; // +2=上下border
    if (needed < 300) panel.style.height = Math.max(90, needed) + 'px';
    if (wasHidden) { panel.style.display = 'none'; panel.style.visibility = ''; }
    makeDraggable(panel, head, null);
    return panel;
  }

  function panelTitleFor(msg) {
    if (!msg) return '(不明なメッセージ)';
    if (msg.sender === 'human') {
      const idx = state.branchHumans.findIndex((m) => m.uuid === msg.uuid);
      return (idx >= 0 ? `Q${idx + 1}: ` : 'Q: ') + firstChars(getMessageText(msg), 30);
    }
    return 'Claude: ' + firstChars(getMessageText(msg), 30);
  }

  function openPanelForUuid(uuid) {
    const msg = state.msgByUuid.get(uuid);
    if (!msg) return;
    openTextPanel(panelTitleFor(msg), getMessageText(msg));
  }

  function firstChars(s, n) {
    const t = (s || '').replace(/\s+/g, ' ').trim();
    return t.length > n ? t.slice(0, n) + '…' : t;
  }

  // ---- 右カラム(質問一覧) ----
  let listCol = null, listBody = null, listTab = null, listStatus = null;
  let listCollapsed = false;
  try { listCollapsed = localStorage.getItem(LS_LIST_COLLAPSED) === '1'; } catch (e) {}

  function buildListColumn() {
    listCol = document.createElement('div');
    listCol.className = 'ccn-ui ccn-list-col';
    applyDisplaySettings(); // 【v0.6.1】行間・余白のCSS変数を適用

    const head = document.createElement('div');
    head.className = 'ccn-list-head';
    const title = document.createElement('span');
    title.className = 'ccn-title';
    title.textContent = 'ナビ';
    // 【v0.5.1】＋表示ボタンは廃止(各行の+に役割を移譲)。
    // Q&Aトグル: ON=各質問の下に回答をインデント表示。
    qaBtn = document.createElement('button');
    qaBtn.textContent = 'Q&A';
    qaBtn.addEventListener('click', () => setQaMode(!qaMode));
    const refreshBtn = document.createElement('button');
    refreshBtn.textContent = '↻';
    refreshBtn.title = '手動更新';
    refreshBtn.addEventListener('click', async () => {
      setStatus('更新中…');
      const ok = await refresh('manual');
      renderList();
      updateContextPanel(true);
      setStatus(ok ? '' : 'エラー: ' + (state.lastError || '不明'));
    });
    const collapseBtn = document.createElement('button');
    collapseBtn.textContent = '－';
    collapseBtn.title = '折りたたむ';
    collapseBtn.addEventListener('click', () => setListCollapsed(true));
    ctxWindowBtn = document.createElement('button');
    ctxWindowBtn.className = 'ccn-icon-btn';
    ctxWindowBtn.innerHTML = ICON_APP_WINDOW;
    ctxWindowBtn.style.marginLeft = '6px';
    ctxWindowBtn.addEventListener('click', () => setCtxClosed(!ctxClosed));
    linkBtn = document.createElement('button');
    linkBtn.className = 'ccn-icon-btn';
    linkBtn.addEventListener('click', () => setLinkOn(!linkOn));
    // 【v0.6.0】⚙: 拡張の設定ページを開く(content scriptからは直接開けないためSW経由)
    const gearBtn = document.createElement('button');
    gearBtn.className = 'ccn-icon-btn';
    gearBtn.innerHTML = ICON_GEAR;
    gearBtn.title = '設定(表示文字数など)';
    gearBtn.addEventListener('click', () => {
      if (IS_EXT && chrome.runtime && chrome.runtime.sendMessage) {
        chrome.runtime.sendMessage({ type: 'open-options' });
      } else {
        setStatus('設定ページは拡張機能版のみ');
      }
    });
    const spacer = document.createElement('span');
    spacer.className = 'ccn-head-spacer';
    head.appendChild(title);
    head.appendChild(ctxWindowBtn); // 左寄り・他ボタン群から分離
    head.appendChild(spacer);
    head.appendChild(qaBtn);
    head.appendChild(refreshBtn);
    head.appendChild(linkBtn);
    head.appendChild(gearBtn);
    head.appendChild(collapseBtn);

    listStatus = document.createElement('div');
    listStatus.className = 'ccn-list-status';

    listBody = document.createElement('div');
    listBody.className = 'ccn-list-body';

    listCol.appendChild(head);
    listCol.appendChild(listStatus);
    listCol.appendChild(listBody);

    // 【v0.5.1】左下リサイズ: 右アンカーなのでポインタ位置から
    // 幅=右端-x / 高さ=y-上端 を計算する(ネイティブresizeは右下つまみしか無い)。
    const grip = document.createElement('div');
    grip.className = 'ccn-resize-bl';
    grip.title = 'ドラッグでサイズ変更';
    grip.addEventListener('pointerdown', (e) => {
      e.preventDefault();
      e.stopPropagation();
      grip.setPointerCapture(e.pointerId);
      const rect = listCol.getBoundingClientRect();
      const rightEdge = rect.right;
      const topEdge = rect.top;
      const onMove = (ev) => {
        const w = Math.min(window.innerWidth * 0.8, Math.max(200, rightEdge - ev.clientX));
        const h = Math.min(window.innerHeight - topEdge - 12, Math.max(140, ev.clientY - topEdge));
        listCol.style.width = w + 'px';
        listCol.style.height = h + 'px';
      };
      const onUp = () => {
        grip.removeEventListener('pointermove', onMove);
        grip.removeEventListener('pointerup', onUp);
        try {
          localStorage.setItem(LS_LIST_SIZE,
            JSON.stringify({ w: listCol.style.width, h: listCol.style.height }));
        } catch (ex) {}
      };
      grip.addEventListener('pointermove', onMove);
      grip.addEventListener('pointerup', onUp);
    });
    listCol.appendChild(grip);

    // サイズ復元
    try {
      const sz = JSON.parse(localStorage.getItem(LS_LIST_SIZE) || '{}');
      if (sz.w) listCol.style.width = sz.w;
      if (sz.h) listCol.style.height = sz.h;
    } catch (e) {}

    document.body.appendChild(listCol);

    listTab = document.createElement('div');
    listTab.className = 'ccn-ui ccn-list-tab';
    listTab.textContent = '❮ ナビ';
    listTab.addEventListener('click', () => setListCollapsed(false));
    document.body.appendChild(listTab);

    applyListCollapsed();
  }

  function setListCollapsed(v) {
    listCollapsed = v;
    try { localStorage.setItem(LS_LIST_COLLAPSED, v ? '1' : '0'); } catch (e) {}
    applyListCollapsed();
  }
  function applyListCollapsed() {
    if (!listCol) return;
    const show = uiVisible && !findHidden;
    if (!show) {
      listCol.style.display = 'none';
      listTab.style.display = 'none';
      return;
    }
    listCol.style.display = listCollapsed ? 'none' : 'flex';
    listTab.style.display = listCollapsed ? 'block' : 'none';
  }

  // 【v0.5.1】Q&A表示モード切替
  function setQaMode(v) {
    qaMode = v;
    try { localStorage.setItem(LS_QA, v ? '1' : '0'); } catch (e) {}
    applyGlobalVisibility();
    renderList();
  }

  // ---- 🔗トグル(本文スクロール/クリックに一覧・窓を追従させる) ----
  function setLinkOn(v) {
    linkOn = v;
    try { localStorage.setItem(LS_LINK, v ? '1' : '0'); } catch (e) {}
    applyGlobalVisibility();
  }

  // ---- 一括表示トグル ----
  // 全窓をdisplay:noneにするだけでDOMからは消さないので、復帰すると
  // 浮動パネルも位置・内容そのままで戻る。非表示中は定期更新も停止し、
  // 復帰時に1回だけ即refreshする。
  // 対応プロンプト窓は個別の閉状態(ctxClosed)が一括トグルより優先。
  function setUiVisible(v) {
    uiVisible = v;
    try { localStorage.setItem(LS_VISIBLE, v ? '1' : '0'); } catch (e) {}
    applyGlobalVisibility();
    if (v && getConvId()) {
      refresh('reshow').then((ok) => {
        if (ok) { renderList(); updateContextPanel(true); }
      });
    }
  }

  function applyGlobalVisibility() {
    applyListCollapsed();
    const show = uiVisible && !findHidden;
    if (ctxPanel) ctxPanel.style.display = (show && !ctxClosed) ? 'flex' : 'none';
    document.querySelectorAll('.ccn-float').forEach((p) => {
      p.style.display = show ? 'flex' : 'none';
    });
    if (masterBtn) {
      masterBtn.style.display = findHidden ? 'none' : 'flex';
      masterBtn.innerHTML = uiVisible ? ICON_LIGHTBULB : ICON_LIGHTBULB_OFF;
      masterBtn.title = uiVisible ? '全パネルを非表示' : '全パネルを表示';
    }
    if (ctxWindowBtn) {
      ctxWindowBtn.style.opacity = ctxClosed ? '1' : '0.45';
      ctxWindowBtn.title = ctxClosed ? '対応プロンプト窓を表示' : '対応プロンプト窓を閉じる';
    }
    if (linkBtn) {
      linkBtn.innerHTML = linkOn ? ICON_LINK : ICON_LINK_OFF;
      linkBtn.style.opacity = linkOn ? '1' : '0.45';
      // 【v0.5.1】実挙動に合わせて文言修正(スクロール追従+クリック同期)
      linkBtn.title = linkOn
        ? '追従ON: 本文スクロール/クリックで一覧が該当Qへ自動スクロール(クリックで解除)'
        : '追従OFF(クリックで有効化)';
    }
    if (qaBtn) {
      qaBtn.style.opacity = qaMode ? '1' : '0.45';
      qaBtn.title = qaMode
        ? 'Q&A表示ON: 各質問の下に回答をインデント表示(クリックでQのみに)'
        : 'Q&A表示OFF: 質問のみ表示(クリックで回答も表示)';
    }
  }

  // ---- ボタンのドラッグ移動(クリックと区別: 5px以上動いたらドラッグ) ----
  function makeButtonDraggable(btn, lsKey) {
    let dragged = false;
    btn.addEventListener('mousedown', (e) => {
      e.preventDefault();
      dragged = false;
      const startX = e.clientX, startY = e.clientY;
      const rect = btn.getBoundingClientRect();
      const origLeft = rect.left, origTop = rect.top;
      function onMove(ev) {
        if (!dragged && Math.abs(ev.clientX - startX) + Math.abs(ev.clientY - startY) < 5) return;
        dragged = true;
        const nl = Math.max(0, Math.min(window.innerWidth - rect.width, origLeft + ev.clientX - startX));
        const nt = Math.max(0, Math.min(window.innerHeight - rect.height, origTop + ev.clientY - startY));
        btn.style.left = nl + 'px';
        btn.style.top = nt + 'px';
        btn.style.right = 'auto';
        btn.style.bottom = 'auto';
      }
      function onUp() {
        document.removeEventListener('mousemove', onMove);
        document.removeEventListener('mouseup', onUp);
        if (dragged && lsKey) {
          const r = btn.getBoundingClientRect();
          try { localStorage.setItem(lsKey, JSON.stringify({ left: Math.round(r.left), top: Math.round(r.top) })); } catch (e) {}
        }
      }
      document.addEventListener('mousemove', onMove);
      document.addEventListener('mouseup', onUp);
    });
    // ドラッグ直後のclick発火を1回だけ握りつぶすための判定関数を返す
    return { consumeDrag: () => { const d = dragged; dragged = false; return d; } };
  }

  function buildMasterButton() {
    masterBtn = document.createElement('button');
    masterBtn.className = 'ccn-ui ccn-master-btn';
    // 保存済み位置の復元(画面外に出ないようclamp)
    try {
      const pos = JSON.parse(localStorage.getItem(LS_MASTER_POS) || 'null');
      if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') {
        masterBtn.style.left = Math.max(0, Math.min(window.innerWidth - 32, pos.left)) + 'px';
        masterBtn.style.top  = Math.max(0, Math.min(window.innerHeight - 32, pos.top)) + 'px';
        masterBtn.style.right = 'auto';
      }
    } catch (e) {}
    const drag = makeButtonDraggable(masterBtn, LS_MASTER_POS);
    masterBtn.addEventListener('click', () => {
      if (drag.consumeDrag()) return; // ドラッグ終了時のclickはトグルしない
      setUiVisible(!uiVisible);
    });
    document.body.appendChild(masterBtn);
  }

  function setStatus(msg) {
    if (listStatus) listStatus.textContent = msg || '';
  }

  function renderList() {
    if (!listBody) return;
    listBody.textContent = '';

    // 【v0.5.1】Q&Aモード用: 各humanの直後に続くassistantメッセージ群を先に索引化
    const answersByHuman = new Map();
    if (qaMode) {
      let curHumanUuid = null;
      for (const m of state.branch) {
        if (m.sender === 'human') { curHumanUuid = m.uuid; continue; }
        if (!curHumanUuid) continue;
        if (!answersByHuman.has(curHumanUuid)) answersByHuman.set(curHumanUuid, []);
        answersByHuman.get(curHumanUuid).push(m);
      }
    }

    // 行を作る共通処理(Q行/A行)。ラベルは文字数カットせず長め(300字)に渡し、
    // CSSの2行クランプに切らせる=パネルを広げるほど多く読める。【v0.5.1】
    const makeRow = (m, numText, isAnswer) => {
      const row = document.createElement('div');
      row.className = isAnswer ? 'ccn-row ccn-row-a' : 'ccn-row';
      if (!isAnswer) row.setAttribute('data-ccn-human-uuid', m.uuid);

      const num = document.createElement('span');
      num.className = 'ccn-row-num';
      num.textContent = numText;

      const label = document.createElement('span');
      label.className = 'ccn-row-label';
      // 【v0.6.3】切り詰めは行数クランプ(CSS)が担う。ソースはDOM肥大防止の上限だけ。
      label.textContent = firstChars(getMessageText(m), 500);

      const add = document.createElement('button');
      add.className = 'ccn-row-add';
      add.textContent = '+';
      add.title = (isAnswer ? 'この回答' : 'この質問') + 'の全文を浮動パネルで開く';
      add.addEventListener('click', (e) => {
        e.stopPropagation();
        openPanelForUuid(m.uuid);
      });

      // 【v0.6.3】num+labelをクランプ用ラッパに入れる(内部はインラインフローのまま)
      const textWrap = document.createElement('div');
      textWrap.className = 'ccn-row-text';
      textWrap.appendChild(num);
      textWrap.appendChild(label);
      row.appendChild(textWrap);
      row.appendChild(add);
      row.addEventListener('click', () => jumpToUuid(m.uuid));
      return row;
    };

    state.branchHumans.forEach((m, i) => {
      listBody.appendChild(makeRow(m, 'Q' + (i + 1), false));
      if (qaMode) {
        const answers = answersByHuman.get(m.uuid) || [];
        answers.forEach((a) => {
          if (!getMessageText(a)) return; // tool専用ターン等、本文が無ければ出さない
          listBody.appendChild(makeRow(a, 'A', true));
        });
      }
    });
    if (state.branchHumans.length === 0) {
      const empty = document.createElement('div');
      empty.style.cssText = 'padding:10px;font-size:11px;color:#999;';
      empty.textContent = state.lastError ? ('取得エラー: ' + state.lastError) : '質問がありません';
      listBody.appendChild(empty);
    }
  }

  const JUMP_KIND_MSG = {
    'above-answer': '折りたたみのため質問カード位置へ着地',
    'answer': '質問本体が見つからず回答位置へ着地',
    'nearest': '対象が描画されないため近接位置へ着地',
  };

  async function jumpToUuid(uuid) {
    setStatus('');
    const res = await jumpToMessage(uuid, (msg) => setStatus(msg));
    if (!res) {
      setStatus('見つかりませんでした(探索失敗)');
      return;
    }
    flashEl(res.el, res.kind === 'direct' ? 'ccn-jump-flash' : 'ccn-jump-flash-alt');
    setStatus(JUMP_KIND_MSG[res.kind] || '');
  }
  function flashEl(el, cls) {
    el.classList.add(cls);
    setTimeout(() => el.classList.add('ccn-fade'), 400);
    setTimeout(() => el.classList.remove(cls, 'ccn-fade'), 1800);
  }

  // ---- 左コンテキストパネル ----
  let ctxPanel = null, ctxTitle = null, ctxBody = null;
  let ctxClosed = false;
  let ctxCurrentHumanUuid = null;
  try { ctxClosed = localStorage.getItem(LS_CTX_CLOSED) === '1'; } catch (e) {}

  function setCtxClosed(v) {
    ctxClosed = v;
    try { localStorage.setItem(LS_CTX_CLOSED, v ? '1' : '0'); } catch (e) {}
    applyGlobalVisibility();
    if (!v) updateContextPanel(true); // 再表示時に内容を即更新
  }

  function buildContextPanel() {
    ctxPanel = document.createElement('div');
    ctxPanel.className = 'ccn-ui ccn-ctx';

    const head = document.createElement('div');
    head.className = 'ccn-ctx-head';
    ctxTitle = document.createElement('span');
    ctxTitle.className = 'ccn-title';
    ctxTitle.textContent = '対応プロンプト';
    const closeBtn = document.createElement('button');
    closeBtn.textContent = '✕';
    closeBtn.title = '閉じる(質問一覧ヘッダの窓アイコンで再表示)';
    closeBtn.addEventListener('click', () => setCtxClosed(true));
    head.appendChild(ctxTitle);
    head.appendChild(closeBtn);

    ctxBody = document.createElement('div');
    ctxBody.className = 'ccn-ctx-body';
    ctxBody.textContent = '(スクロールすると表示中の回答に対応する質問が出ます)';

    ctxPanel.appendChild(head);
    ctxPanel.appendChild(ctxBody);
    document.body.appendChild(ctxPanel);

    // 保存済み位置の復元
    try {
      const pos = JSON.parse(localStorage.getItem(LS_CTX_POS) || 'null');
      if (pos && typeof pos.left === 'number' && typeof pos.top === 'number') {
        ctxPanel.style.left = Math.max(0, Math.min(window.innerWidth - 80, pos.left)) + 'px';
        ctxPanel.style.top  = Math.max(0, Math.min(window.innerHeight - 40, pos.top)) + 'px';
      }
    } catch (e) {}

    // 保存済みサイズの復元(手動リサイズ済みならmax-height制限を外す)
    try {
      const size = JSON.parse(localStorage.getItem(LS_CTX_SIZE) || 'null');
      if (size && size.w > 0 && size.h > 0) {
        ctxPanel.style.width = size.w + 'px';
        ctxPanel.style.height = size.h + 'px';
        ctxPanel.style.maxHeight = 'none';
      }
    } catch (e) {}

    // リサイズの永続化(初回発火と非表示中のサイズ0はスキップ)
    try {
      let firstRO = true, roTimer = null;
      const ro = new ResizeObserver(() => {
        if (firstRO) { firstRO = false; return; }
        if (roTimer) clearTimeout(roTimer);
        roTimer = setTimeout(() => {
          const r = ctxPanel.getBoundingClientRect();
          if (r.width < 50 || r.height < 30) return;
          ctxPanel.style.maxHeight = 'none';
          try { localStorage.setItem(LS_CTX_SIZE, JSON.stringify({ w: Math.round(r.width), h: Math.round(r.height) })); } catch (e) {}
        }, 400);
      });
      ro.observe(ctxPanel);
    } catch (e) {}

    makeDraggable(ctxPanel, head, (rect) => {
      try { localStorage.setItem(LS_CTX_POS, JSON.stringify({ left: rect.left, top: rect.top })); } catch (e) {}
    });
  }

  // 画面中央にあるメッセージのuuidを特定する。
  // まずelementsFromPointで中央点の要素を直接取り、自前UIは除外。
  // 空振り(メッセージ間の余白等)なら全タグ付き要素から中央線に最も近いものを採用。
  function findCenterUuid() {
    const x = Math.floor(window.innerWidth / 2);
    const y = Math.floor(window.innerHeight / 2);
    try {
      const els = document.elementsFromPoint(x, y);
      for (const el of els) {
        if (!el.closest) continue;
        if (el.closest('.ccn-ui')) continue;
        const t = el.closest('[data-cca-message-uuid]');
        if (t) return t.getAttribute('data-cca-message-uuid');
      }
    } catch (e) {}
    let best = null, bestDist = Infinity;
    document.querySelectorAll('[data-cca-message-uuid]').forEach((el) => {
      const r = el.getBoundingClientRect();
      if (r.width === 0 && r.height === 0) return;
      const d = y < r.top ? r.top - y : (y > r.bottom ? y - r.bottom : 0);
      if (d < bestDist) { bestDist = d; best = el; }
    });
    return best ? best.getAttribute('data-cca-message-uuid') : null;
  }

  // 「現在の対応質問」の表示反映(窓の本文・一覧のハイライト・任意で一覧スクロール)。
  // スクロール由来(updateContextPanel)とクリック同期の両方から使う。
  function applyActiveHuman(human, scrollList) {
    const idx = state.branchHumans.findIndex((m) => m.uuid === human.uuid);
    if (!ctxClosed && ctxTitle && ctxBody) {
      ctxTitle.textContent = (idx >= 0 ? `Q${idx + 1} ` : '') + '対応プロンプト';
      ctxBody.textContent = getMessageText(human) || '(本文なし)';
      ctxBody.scrollTop = 0;
    }
    if (listBody) {
      listBody.querySelectorAll('.ccn-row').forEach((row) => {
        row.classList.toggle('ccn-active', row.getAttribute('data-ccn-human-uuid') === human.uuid);
      });
      if (scrollList) {
        const row = listBody.querySelector(`[data-ccn-human-uuid="${CSS.escape(human.uuid)}"]`);
        if (row) row.scrollIntoView({ block: 'nearest' });
      }
    }
  }

  function updateContextPanel(force) {
    if (!ctxPanel || state.msgByUuid.size === 0) return;
    if (!uiVisible) return;
    const uuid = findCenterUuid();
    if (!uuid) return;
    const human = findPrecedingHuman(uuid);
    if (!human) return;
    if (!force && human.uuid === ctxCurrentHumanUuid) return;
    ctxCurrentHumanUuid = human.uuid;
    // 【v0.5.1】🔗ON時は一覧も該当Qへ自動スクロールする。従来はここが常にfalseで、
    // 🔗はクリック同期にしか配線されておらず「押しても追従しない」状態だった。
    applyActiveHuman(human, linkOn);
  }

  // ---- イベント配線 ----
  // claude.aiはwindowではなく内部コンテナがスクロールするため、captureで拾う
  let scrollTimer = null;
  document.addEventListener('scroll', (e) => {
    if (e.target && e.target.closest && e.target.closest('.ccn-ui')) return; // 自前パネル内スクロールは無視
    if (scrollTimer) return;
    scrollTimer = setTimeout(() => {
      scrollTimer = null;
      if (state.data && !jumpBusy) attachMessageUUIDs(state.data); // 仮想化でDOMが入れ替わるため再照合
      updateContextPanel(false);
    }, 200);
  }, true);

  // 最後にクリックしたメッセージの追跡(＋表示ボタン用)と🔗クリック同期
  let lastClickedUuid = null;
  document.addEventListener('click', (e) => {
    if (!e.target || !e.target.closest) return;
    if (e.target.closest('.ccn-ui')) return;
    let t = e.target.closest('[data-cca-message-uuid]');
    if (!t && state.data && !jumpBusy) {
      attachMessageUUIDs(state.data); // 仮想化直後で名札未付与の可能性
      t = e.target.closest('[data-cca-message-uuid]');
    }
    if (!t) return;
    lastClickedUuid = t.getAttribute('data-cca-message-uuid');
    if (linkOn && uiVisible && state.msgByUuid.size > 0) {
      const human = findPrecedingHuman(lastClickedUuid);
      if (human) {
        ctxCurrentHumanUuid = human.uuid;
        applyActiveHuman(human, true); // 一覧も該当行までスクロール
      }
    }
  }, true);

  // Ctrl+F / Cmd+F: パネル内テキストが画面内検索にヒットしないよう一時退避。
  // ネイティブのfind-in-pageに除外指定は存在しないため、検索開始を検知して
  // 全UIを隠し、ページのどこかをクリック(またはEscがページに届いたら)復帰する。
  document.addEventListener('keydown', (e) => {
    if ((e.ctrlKey || e.metaKey) && !e.altKey && (e.key === 'f' || e.key === 'F')) {
      if (!findHidden) { findHidden = true; applyGlobalVisibility(); }
    } else if (e.key === 'Escape' && findHidden) {
      findHidden = false;
      applyGlobalVisibility();
    }
  }, true);
  document.addEventListener('pointerdown', () => {
    if (findHidden) {
      findHidden = false;
      applyGlobalVisibility();
    }
  }, true);

  // ---- 起動・SPA遷移・定期更新 ----
  const REFRESH_INTERVAL_MS = 10000;

  async function loadConversation(reason) {
    setStatus('読込中…');
    const ok = await refresh(reason);
    renderList();
    updateContextPanel(true);
    setStatus(ok ? '' : 'エラー: ' + (state.lastError || 'org_id未検出?'));
  }

  function boot() {
    injectStyles();
    buildListColumn();
    buildContextPanel();
    buildMasterButton();
    applyGlobalVisibility();

    let knownConvId = null;
    setInterval(() => {
      const convId = getConvId();
      if (convId !== knownConvId) {
        knownConvId = convId;
        ctxCurrentHumanUuid = null;
        if (convId) {
          loadConversation('nav');
        } else {
          state.convId = null;
          state.branch = [];
          state.branchHumans = [];
          state.msgByUuid = new Map();
          renderList();
        }
      }
    }, 1200);

    setInterval(() => {
      if (!uiVisible) return; // 一括非表示中は更新停止
      if (document.visibilityState !== 'visible') return;
      if (!getConvId()) return;
      refresh('periodic').then((ok) => {
        if (ok) {
          renderList();
          updateContextPanel(false);
        }
      });
    }, REFRESH_INTERVAL_MS);
  }

  boot();
})();
