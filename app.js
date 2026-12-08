"use strict";
// COCONA とのデータの出し入れは、作業日報アプリと同じ処理用リポジトリ（cocona-report）の処理（nippo.yml）で行う
const API = "https://api.github.com";
const WORKFLOW = "nippo.yml";
const DEFAULT_REPO = "eikyo-biz/cocona-report";
const $ = (s) => document.querySelector(s);
const el = (tag, cls, text) => { const x = document.createElement(tag); if (cls) x.className = cls; if (text !== undefined) x.textContent = text; return x; };
// 確認・お知らせはアプリ内の画面で出す（アプリ内ブラウザ等では confirm が出ないため）
function ask(msg, yes = "OK", one = false) {
  return new Promise((resolve) => {
    const d = $("#askDlg"), done = (v) => { d.close(); resolve(v); };
    $("#askMsg").textContent = msg; $("#askYes").textContent = yes; $("#askNo").classList.toggle("hidden", one);
    $("#askYes").onclick = () => done(true); $("#askNo").onclick = () => done(false);
    d.oncancel = (e) => { e.preventDefault(); done(false); };
    d.showModal();
  });
}
const note = (msg) => ask(msg, "OK", true);

// ── 設定：同じサイトの作業日報アプリと混ざらないよう dedit_ を付けて保存。
//    トークンが未設定なら作業日報アプリのトークン（nippo_token）を読むだけ使う（書き換えない） ──
const mem = {};
let storageOk = true;
const store = {
  get(k) { try { const v = localStorage.getItem(k); if (v !== null) return v; } catch {} return mem[k] || ""; },
  set(k, v) { mem[k] = v; try { localStorage.setItem(k, v); } catch { storageOk = false; } },
};
navigator.storage?.persist?.().catch(() => {});
function cfg() { return { repo: store.get("dedit_repo") || DEFAULT_REPO, token: store.get("dedit_token") || store.get("nippo_token") }; }
$("#openSettings").onclick = () => { const c = cfg(); $("#repo").value = c.repo; $("#token").value = c.token; $("#mailInput").value = ""; renderMail(); $("#settingsDlg").showModal(); };
// 送信先メールアドレス：登録・削除はその場で保存する
function mailTo() { try { return JSON.parse(store.get("dedit_mailTo") || "[]"); } catch { return []; } }
function renderMail() {
  $("#mailList").replaceChildren();
  mailTo().forEach((addr, i) => {
    const li = el("li"); li.appendChild(el("span", "", addr));
    const b = el("button", "small", "削除");
    b.onclick = () => { const l = mailTo(); l.splice(i, 1); store.set("dedit_mailTo", JSON.stringify(l)); renderMail(); };
    li.appendChild(b); $("#mailList").appendChild(li);
  });
}
$("#mailAdd").onclick = () => {
  const a = $("#mailInput").value.trim();
  if (!/^[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}$/.test(a)) return note("メールアドレスの形式が正しくありません");
  const l = mailTo(); if (l.includes(a)) return note("このアドレスは登録済みです");
  l.push(a); store.set("dedit_mailTo", JSON.stringify(l)); $("#mailInput").value = ""; renderMail();
};
$("#closeSettings").onclick = $("#cancelCfg").onclick = () => $("#settingsDlg").close();
$("#saveCfg").onclick = () => {
  const repo = $("#repo").value.trim(), token = $("#token").value.trim();
  if (!/^[\w.-]+\/[\w.-]+$/.test(repo)) return note("処理用リポジトリは「ユーザー名/リポジトリ名」の形で入力してください");
  if (!token) return note("GitHub アクセストークンを入力してください");
  store.set("dedit_repo", repo); store.set("dedit_token", token);
  if (!storageOk) note("このブラウザでは設定を保存できません。シークレットモードを使っていないか確認してください。");
  $("#settingsDlg").close(); updateUI();
  if ($("#workerInput").disabled) loadWorkers();
};

// ── サーバー通信（応答に顧客データが入るので no-store でキャッシュに残さない） ──
async function gh(path, opt = {}) {
  const c = cfg(), ctl = new AbortController(), timer = setTimeout(() => ctl.abort(), 90000);
  const headers = { Authorization: "Bearer " + c.token, Accept: "application/vnd.github+json", "X-GitHub-Api-Version": "2022-11-28" };
  if (opt.body) headers["Content-Type"] = "application/json";
  let r, text;
  try {
    r = await fetch(API + `/repos/${c.repo}` + path, { method: opt.method || "GET", headers, body: opt.body ? JSON.stringify(opt.body) : undefined, cache: "no-store", signal: ctl.signal });
    text = await r.text();
  } catch (e) {
    throw new Error(e.name === "AbortError" ? "通信が応答しません（電波・Wi-Fiを確認）" : "通信できません（電波・Wi-Fi・設定を確認）");
  } finally { clearTimeout(timer); }
  if (r.ok) return r.status === 204 || !text ? null : JSON.parse(text);
  if (opt.allow404 && r.status === 404) return null;
  throw new Error(`サーバーエラー ${r.status}: ${text.slice(0, 160)}`);
}
function unb64(s) {
  const bin = atob(s.replace(/\s/g, "")), u8 = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) u8[i] = bin.charCodeAt(i);
  return u8;
}
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const prog = {
  t0: 0, timer: null, stoppable: false,
  open(title, stoppable) {
    this.t0 = Date.now(); $("#progTitle").textContent = title; $("#bar").className = "bar"; $("#errMsg").classList.add("hidden");
    this.stoppable = stoppable; $("#closeProg").disabled = !stoppable; $("#closeProg").textContent = stoppable ? "キャンセル" : "処理中…"; this.set(3, "準備中…");
    this.timer = setInterval(() => $("#elapsed").textContent = `${Math.round((Date.now() - this.t0) / 1000)}秒`, 1000);
    $("#progDlg").showModal();
  },
  set(p, stage) { $("#barFill").style.width = Math.min(100, p) + "%"; if (stage) $("#stage").textContent = stage; },
  noStop() { this.stoppable = false; $("#closeProg").disabled = true; },
  abort() { clearInterval(this.timer); this.stoppable = false; $("#progDlg").close(); },
  finish(ok, msg, nextLabel, nextFn) {
    clearInterval(this.timer); this.stoppable = false;
    progNext = nextFn || null;
    if (ok) { this.set(100, msg); $("#bar").className = "bar ok"; }
    else { $("#bar").className = "bar err"; $("#stage").textContent = "エラーで中断しました"; $("#errMsg").textContent = msg; $("#errMsg").classList.remove("hidden"); }
    $("#closeProg").disabled = false; $("#closeProg").textContent = nextLabel || "閉じる";
  },
};
let progNext = null;
$("#closeProg").onclick = () => {
  if (prog.stoppable) { cancelJob = true; prog.noStop(); $("#closeProg").textContent = "キャンセル中…"; $("#stage").textContent = "キャンセル中…"; return; }
  $("#progDlg").close(); if (progNext) { const f = progNext; progNext = null; f(); }
};
$("#progDlg").addEventListener("cancel", (e) => { if (busy) e.preventDefault(); });

const CANCELLED = new Error("キャンセルしました");
let cancelJob = false, busy = false;
// 実行中の処理を止める（COCONA は処理側でログアウトする）。止まったら処理記録と送信データを消す
async function stopRun(branch) {
  const find = async () => (await gh(`/actions/workflows/${WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&per_page=5`)).workflow_runs[0];
  let run = null;
  for (let i = 0; i < 10 && !run; i++) { run = await find(); if (!run) await sleep(2000); }
  if (run && run.status !== "completed") { try { await gh(`/actions/runs/${run.id}/cancel`, { method: "POST" }); } catch {} }
  (async () => {
    try {
      for (let i = 0; i < 60; i++) {
        run = await find();
        if (run?.status === "completed") { await gh(`/actions/runs/${run.id}`, { method: "DELETE", allow404: true }); break; }
        await sleep(3000);
      }
    } catch {}
    try { await gh(`/git/refs/heads/${branch}`, { method: "DELETE", allow404: true }); } catch {}
  })();
}
// 一時ブランチに依頼を置いて処理を起動し、結果を受け取って、送信データと処理記録を消す
// quiet=true は裏で動かす処理（進行表示・キャンセルボタンと連動しない）
async function runJob(request, stageText, limitSec = 900, quiet = false) {
  const P = quiet ? { set() {}, noStop() {} } : prog, stop = () => !quiet && cancelJob;
  const n = new Date(), p2 = (x) => String(x).padStart(2, "0");
  const jobId = `${n.getFullYear()}${p2(n.getMonth() + 1)}${p2(n.getDate())}${p2(n.getHours())}${p2(n.getMinutes())}${p2(n.getSeconds())}-` + Math.random().toString(36).slice(2, 6).padEnd(4, "0");
  const branch = `job/${jobId}`;
  let runId = null, sent = false, wake = null;
  try { wake = await navigator.wakeLock?.request("screen"); } catch {}
  try {
    P.set(8, stageText);
    const main = await gh("/git/ref/heads/main");
    const base = await gh(`/git/commits/${main.object.sha}`);
    const tree = [{ path: "in/request.json", mode: "100644", type: "blob", content: JSON.stringify(request) }];
    const t = await gh("/git/trees", { method: "POST", body: { base_tree: base.tree.sha, tree } });
    const c = await gh("/git/commits", { method: "POST", body: { message: `job ${jobId}`, tree: t.sha, parents: [main.object.sha] } });
    await gh("/git/refs", { method: "POST", body: { ref: `refs/heads/${branch}`, sha: c.sha } });
    sent = true;
    if (stop()) throw CANCELLED;
    await gh(`/actions/workflows/${WORKFLOW}/dispatches`, { method: "POST", body: { ref: branch, inputs: { job_id: jobId } } });
    const r0 = Date.now(); let run = null;
    while (true) {
      await sleep(3000);
      if (stop()) throw CANCELLED;
      const sec = (Date.now() - r0) / 1000;
      if (sec > limitSec) throw new Error(`時間切れ（${Math.round(limitSec / 60)}分）`);
      P.set(15 + 70 * (1 - Math.exp(-sec / 90)), stageText);
      const rs = await gh(`/actions/workflows/${WORKFLOW}/runs?branch=${encodeURIComponent(branch)}&per_page=5`);
      run = rs.workflow_runs[0];
      if (!run) continue;
      runId = run.id;
      if (run.status === "completed") break;
    }
    if (stop()) throw CANCELLED;
    P.noStop();
    if (run.conclusion !== "success") throw new Error(`処理に失敗しました（${run.conclusion}）。\nしばらくしてからもう一度お試しください。続く場合は管理者に連絡してください。`);
    P.set(90, "結果を受信中…");
    const ref = await gh(`/git/ref/heads/${branch}`);
    const head = await gh(`/git/commits/${ref.object.sha}`);
    const files = (await gh(`/git/trees/${head.tree.sha}?recursive=1`)).tree.filter((x) => x.path.startsWith("out/"));
    const get = async (sha) => unb64((await gh(`/git/blobs/${sha}`)).content);
    const json = async (name) => JSON.parse(new TextDecoder().decode(await get(files.find((x) => x.path === name).sha)));
    const out = { res: await json("out/result.json") };
    if (files.some((x) => x.path === "out/data.json")) out.data = await json("out/data.json");
    P.set(97, "送信データを削除中…");
    await gh(`/actions/runs/${runId}`, { method: "DELETE", allow404: true });
    await gh(`/git/refs/heads/${branch}`, { method: "DELETE", allow404: true });
    return out;
  } catch (e) {
    if (sent && e === CANCELLED) { try { await stopRun(branch); } catch {} throw e; }
    if (sent) { try { await gh(`/git/refs/heads/${branch}`, { method: "DELETE", allow404: true }); } catch {} }
    throw e;
  } finally {
    try { await wake?.release(); } catch {}
  }
}
// 起動時の後片付け：前回、画面を閉じた・電波が切れた等で消し損ねた一時データ（job/ ブランチ）と処理記録を消す。
// 同じ処理用リポジトリを作業日報アプリや他の端末も使うので、実行中かもしれない新しいもの（1時間以内）には触らない
const LEFTOVER_MIN = 60;
async function cleanupLeftovers() {
  if (!cfg().token) return;
  const old = (t) => Number.isFinite(t) && Date.now() - t > LEFTOVER_MIN * 60000;
  // ジョブID（job/YYYYMMDDHHMMSS-xxxx・端末の時刻）から作成時刻を読む
  const jobTime = (name) => {
    const m = /^job\/(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})-/.exec(name);
    return m ? new Date(+m[1], m[2] - 1, +m[3], +m[4], +m[5], +m[6]).getTime() : NaN;
  };
  try {
    const rs = await gh(`/actions/workflows/${WORKFLOW}/runs?status=completed&per_page=100`);
    for (const run of rs?.workflow_runs || []) {
      if (!run.head_branch?.startsWith("job/") || !old(Date.parse(run.created_at))) continue;
      try { await gh(`/actions/runs/${run.id}`, { method: "DELETE", allow404: true }); } catch {}
    }
  } catch {}
  try {
    const refs = await gh("/git/matching-refs/heads/job/");
    for (const r of refs || []) {
      const name = r.ref.replace("refs/heads/", "");
      if (!old(jobTime(name))) continue;
      try { await gh(`/git/refs/heads/${name}`, { method: "DELETE", allow404: true }); } catch {}
    }
  } catch {}
}
async function act(title, fn, stoppable = false) {
  busy = true; cancelJob = false; updateUI(); prog.open(title, stoppable);
  try {
    const r = await fn();
    if (r?.close) prog.abort(); // 次の確認画面へ進むときは進行表示を閉じる
    else if (typeof r === "string") prog.finish(true, r); else prog.finish(true, r.msg, r.next, r.after);
  } catch (e) { if (e === CANCELLED) prog.abort(); else prog.finish(false, e.message); }
  finally { busy = false; updateUI(); }
}

// ── データ検索（初期画面）：期間・名前・担当のどれか1つでも入力されたら「検索する」を押せる ──
function filled() { return !!($("#fromDate").value || $("#toDate").value || $("#nameInput").value.trim() || $("#workerInput").value); }
function updateUI() {
  const c = cfg();
  $("#searchBtn").disabled = busy || !c.token || !filled();
  $("#why").textContent = c.token ? "" : "※ 右上の歯車から「GitHub アクセストークン」を入力して保存してください";
}
$("#nameInput").addEventListener("input", updateUI);
$("#workerInput").addEventListener("change", updateUI);
// 作業員のプルダウン：処理用リポジトリの workers.json（前回の一覧）をすぐに表示し、
// 裏で COCONA の作業担当者の一覧を読み込んで、変わっていたらプルダウンと workers.json を更新する
const WORKERS = "workers.json";
function setWorkers(list) {
  const sel = $("#workerInput"), cur = sel.value;
  sel.replaceChildren(new Option("（指定しない）", ""), ...list.map((w) => new Option(w.name, w.id)));
  if (list.some((w) => w.id === cur)) sel.value = cur;
  sel.disabled = false; updateUI();
}
async function loadWorkers() {
  const sel = $("#workerInput");
  if (!cfg().token) { sel.replaceChildren(new Option("（設定のあとで読み込みます）", "")); sel.disabled = true; return; }
  let saved = null, sha;
  try {
    const f = await gh(`/contents/${WORKERS}?ref=main`, { allow404: true });
    if (f) { saved = JSON.parse(new TextDecoder().decode(unb64(f.content))); sha = f.sha; setWorkers(saved); }
  } catch {}
  if (!saved) { sel.replaceChildren(new Option("読み込み中…", "")); sel.disabled = true; }
  try {
    const r = await runJob({ mode: "workers" }, "", 300, true);
    if (r.res.error) throw new Error(r.res.error);
    const latest = r.data.workers;
    if (JSON.stringify(latest) === JSON.stringify(saved)) return;
    setWorkers(latest);
    const body = JSON.stringify(latest, null, 1) + String.fromCharCode(10);
    await gh(`/contents/${WORKERS}`, { method: "PUT", body: { message: "作業員の一覧を更新", branch: "main", sha,
      content: btoa(String.fromCharCode(...new TextEncoder().encode(body))) } });
  } catch (e) {
    if (!saved) sel.replaceChildren(new Option("読み込めませんでした（開き直してください）", ""));
  }
}
$("#clearPeriod").onclick = () => { $("#fromDate").value = ""; $("#toDate").value = ""; updateUI(); };
const slash = (d) => (d || "").replace(/-/g, "/");
let result = null; // 検索結果（この画面の中だけで持ち、端末には保存しない）
const view = { kind: "all", filter: "all" };
function condText(d) {
  const p = [`期間 ${slash(d.start)}～${slash(d.end)}`];
  if (d.name) p.push(`名前「${d.name}」`);
  if (d.kind) p.push(`種別「${d.kind}」`);
  if (d.worker) p.push(`担当「${d.worker}」`);
  return p.join("・");
}
// 検索してそのまま一覧を表示する
$("#searchBtn").onclick = async () => {
  let a = $("#fromDate").value, b = $("#toDate").value;
  if (a && b && a > b) [a, b] = [b, a];
  const ws = $("#workerInput"), wid = ws.value;
  const req = { mode: "search", start: a, end: b, name: $("#nameInput").value.trim(),
    worker: wid ? ws.selectedOptions[0].text : "", worker_id: wid, kind: $("#kindInput").value };
  let found = null;
  await act("データ検索", async () => {
    const r = await runJob(req, "COCONAからデータ取得中...");
    if (r.res.error) throw new Error(r.res.error);
    found = r.data;
    return { close: true };
  }, true);
  if (!found) return;
  if (!found.rows.length) return note(`該当するデータはありません
（${condText(found)}）`);
  result = found; view.kind = "all"; view.filter = "all"; view.detail = false; view.edit = false; openList();
};

// ── 検索結果の一覧（売掛台帳の形） ──
// 作業日報の全項目＋売掛台帳の項目（[キー, 見出し, 書式] n=数値 c=中央 t=折り返し）
// [キー, 見出し, 書式, 列幅(em), 詳細]：列幅を決めておき、タブや編集の切り替えで列の幅が変わらないようにする
// 詳細=true の列（請求No・請求先No・請求ステータス・入金担当者・前受金）は「すべて」タブのときだけ出す（「概要」では隠す）
const ALL_COLS = [["_edit", "編集", "c", 3.5], ["date", "作業日", "c", 7], ["work_no", "作業No", "c", 6.5], ["kind", "種別", "c", 4], ["area", "地区", "c", 4.5],
  ["customer_no", "顧客番号", "c", 5], ["name", "得意先", "t", 13], ["address", "設置場所", "t", 15], ["tantou", "担当", "c", 5],
  ["persons", "人槽", "n", 3.5], ["volume", "処理量(㎥)", "n", 5], ["main", "清掃・点検", "n", 6],
  ["touyaku", "投薬", "n", 5.5], ["plate", "プレート", "n", 5.5], ["sonota", "その他", "n", 5.5], ["uriage", "売上額", "n", 6],
  ["genkin", "現金入金", "n", 6], ["inv_no", "請求No", "c", 6.5, true], ["seikyusaki_no", "請求先No", "c", 6.5, true],
  ["inv_status", "請求​ステータス", "c", 5.5, true],
  ["keiyaku", "支払契約", "t", 6.5], ["seikyu", "請求額", "n", 6], ["nyukin", "入金額", "n", 6], ["nyukin_date", "入金日", "c", 7],
  ["nyukin_tantou", "入金担当者", "c", 6.5, true], ["nyukin_status", "入金​ステータス", "c", 5.5],
  ["mishu", "未収額", "n", 5], ["maeuke", "前受金", "c", 6, true], ["bikou", "備考", "t", 20]];
let COLS = ALL_COLS;  // 表示中の列（renderList で詳細の表示・非表示に合わせて決める）
// 設備マスタの列（「すべて」タブのときだけ、金額の列の左に出す）。一覧には主な項目だけを出し、
// 設備No を押すと全項目（COCONA の設備の詳細画面と同じ並び）を別の画面で見せる。キーは "eq:項目名"
const EQ_SHOW = [["設備No", 7], ["設備種別", 7], ["処理方式", 8], ["対応人槽数", 5], ["実容量（㎥）", 5], ["主作業担当者", 6.5], ["特記事項", 14]];
function eqCols() { return EQ_SHOW.map(([k, w]) => ["eq:" + k, k, k === "対応人槽数" || k === "実容量（㎥）" ? "n" : "t", w, true]); }
function eqValue(r, k) {
  const it = (result.equips?.[String(r.eq ?? "")] || []).find((x) => x[0] === k.slice(3));
  return it ? it[1] : "";
}
const SUMS = ["main", "touyaku", "plate", "sonota", "uriage", "genkin", "seikyu", "nyukin", "mishu"];
function listRows() {
  return result.rows.filter((r) => !r._deleted && (view.kind === "all" || r.kind === view.kind)
    && (view.filter === "all" || (view.filter === "mishu" ? r.mishu > 0 : r.nyukin > 0)));
}
function renderList() {
  document.querySelectorAll("#kindTabs button").forEach((b) => b.classList.toggle("on", b.dataset.v === view.kind));
  document.querySelectorAll("#filterTabs button").forEach((b) => b.classList.toggle("on", b.dataset.v === view.filter));
  document.querySelectorAll("#detailTabs button").forEach((b) => b.classList.toggle("on", (b.dataset.v === "all") === !!view.detail));
  const rows = listRows(), body = $("#listBody");
  $("#listCount").textContent = `${rows.length}件`;
  body.replaceChildren(el("p", "muted", condText(result)));
  if (!result.invoices_ok) body.appendChild(el("p", "warn", "COCONA の入金管理を開けなかったため、請求額・入金額は空欄です（アカウントの権限を確認してください）"));
  if (!rows.length) { body.appendChild(el("p", "ledger-empty", "該当するデータはありません")); return; }
  if (view.detail) {  // 設備マスタの列は金額の列（清掃・点検〜）の左に入れる
    const i = ALL_COLS.findIndex((c) => c[0] === "main");
    COLS = [...ALL_COLS.slice(0, i), ...eqCols(), ...ALL_COLS.slice(i)];
  } else COLS = ALL_COLS.filter((c) => !c[4]);
  const t = el("table", "ledger" + (view.edit ? " editing" : "")), cg = el("colgroup");
  COLS.forEach((c) => { const col = el("col"); col.style.width = c[3] + "em"; cg.appendChild(col); });
  t.appendChild(cg); t.style.width = COLS.reduce((a, c) => a + c[3], 0) + "em";
  const hr = t.insertRow();
  // 見出し・値の ​（ゼロ幅スペース）の位置でだけ折り返す（keep：文字の途中で折り返さない）
  COLS.forEach((c) => hr.appendChild(el("th", (view.edit && EDITABLE.includes(c[0]) ? "ed" : "") + (c[1].includes("​") ? " keep" : "") + (c[0].startsWith("eq:") ? " eq" : ""), c[1])));
  rows.forEach((r) => {
    const tr = t.insertRow();
    COLS.forEach(([k, , f]) => {
      const v = k.startsWith("eq:") ? eqValue(r, k) : r[k], td = tr.insertCell();
      if (k === "_edit") { td.className = "c pen-cell"; td.appendChild(penButton(r)); return; }
      if (k === "eq:設備No" && v) {  // 設備No：押すと設備マスタの全項目を出す
        td.className = "c"; const btn = el("button", "eq-link", v); btn.type = "button"; btn.title = "設備マスタの全項目を見る";
        btn.onclick = () => showEquip(r); td.appendChild(btn); return;
      }
      td.className = f + (k === "mishu" && v > 0 ? " mishu" : "") + (k === "name" ? " name" : "") + (k === "address" ? " addr" : "") + (k === "bikou" ? " bikou" : "") + (k === "keiyaku" ? " keep" : "");
      if (view.edit && EDITABLE.includes(k)) { editCell(td, r, k, f, tr); return; }
      if (view.edit && k === "uriage") td.classList.add("uriage-calc");
      td.textContent = cellText(k, f, v);
      if (r._orig && k in r._orig && String(r._orig[k] ?? "") !== String(r[k] ?? "")) td.classList.add("changed");
    });
  });
  const tot = t.insertRow(); tot.className = "total";
  const first = COLS.findIndex((c) => SUMS.includes(c[0]));
  const lab = tot.insertCell(); lab.colSpan = first; lab.textContent = `合　計（${rows.length}件）`;
  COLS.slice(first).forEach(([k]) => { const c = tot.insertCell(); c.className = "n"; c.dataset.k = k; });
  body.appendChild(t);
  updateTotals(rows);
}
function cellText(k, f, v) {
  if (f === "n") return v === "" || v === undefined || v === null ? "" : SUMS.includes(k) ? Number(v).toLocaleString("ja-JP") : String(v);
  if (k === "keiyaku") return String(v ?? "").replace("(", "​(");  // 支払契約は「現金払い／(随時請求)」のように括弧の前で折り返す
  if (k === "area") return String(v ?? "").trim().replace(/(営業所|支店)$/, "");  // 地区は列からはみ出さないよう「◯◯営業所」「◯◯支店」の「営業所」「支店」を表示しない
  return k === "date" ? slash(v) : (v ?? "");
}
function updateTotals(rows = listRows()) {
  document.querySelectorAll("#listBody tr.total td[data-k]").forEach((c) => {
    const k = c.dataset.k;
    c.textContent = SUMS.includes(k) ? rows.reduce((s, r) => s + (Number(r[k]) || 0), 0).toLocaleString("ja-JP") : "";
  });
}
// ── データ編集：COCONA の作業で直せる項目だけ入力欄にする。直した値はこの画面の中だけで持つ（COCONA への入力はまだ） ──
// 作業日・担当・人槽・処理量・金額（清掃・点検／投薬／プレート／その他）・現金入金・入金額・入金日・備考。
// 売上額は金額の合計、未収額は請求額－入金額で自動計算
const EDITABLE = ["date", "tantou", "persons", "volume", "main", "touyaku", "plate", "sonota", "genkin", "nyukin", "nyukin_date", "bikou"];
const PARTS = ["main", "touyaku", "plate", "sonota"];
// ── 金額（清掃・点検／投薬／プレート／その他）は数字を直接入れず、品目（単価）・数量を選んで決める ──
// 金額＝品目の単価×数量（課税は×1.1・1円未満切捨て）の合計。品目の振り分けは作業日報（fetch_works.to_row）と同じ
const PLATE_ITEMS = ["殺虫プレート料", "プレート"];
function partOf(name, kind) {
  if (["清掃料", "点検料", "グリストラップ"].includes(name) && kind !== "その他") return "main";
  if (name === "投薬料") return "touyaku";
  if (PLATE_ITEMS.includes(name)) return "plate";
  return "sonota";
}
function priceList(r) { return result.price_lists?.[r.pl] || []; }
// 品目の単価：設備種別が同じものを優先（無ければ同じ品目名の最初のもの）
function priceOf(r, name) { const c = priceList(r).filter((p) => p.itemName === name); return c.find((p) => p.equipmentTypeId === r.eq_type) || c[0] || null; }
function lineYen(p, qty) { return p ? Math.floor(Number((p.unitPrice * qty * (p.isTaxable ? 1.1 : 1)).toFixed(6))) : 0; }
function partLines(r, part, items = r.items) { return (items || []).filter((it) => partOf(it.name, r.kind) === part); }
function partAmount(r, part, items = r.items) {
  const ls = partLines(r, part, items).filter((it) => priceOf(r, it.name));
  return ls.length ? ls.reduce((s, it) => s + lineYen(priceOf(r, it.name), it.qty), 0) : "";
}
const linesKey = (ls) => JSON.stringify(ls.map((it) => [it.name, Number(it.qty)]));
// 金額の欄が直されたか：金額か、その欄の品目・数量が変わったか。
// cur を省くと行 r を元の値（r._orig）と比べ、cur（編集中の下書き）を渡すと行 r と比べる
function partChanged(r, k, cur = r) {
  const self = cur === r, o = self ? r._orig : r;
  if (!o) return false;
  const amt = self && !(k in o) ? r[k] : o[k], items = self && !("items" in o) ? r.items : o.items;
  return String(amt ?? "") !== String(cur[k] ?? "") || linesKey(partLines(r, k, items)) !== linesKey(partLines(r, k, cur.items));
}
function fixedCount() {
  return result.rows.reduce((n, r) => n + (r._orig && !r._deleted ? EDITABLE.filter((k) => PARTS.includes(k) ? partChanged(r, k)
    : k in r._orig && String(r._orig[k] ?? "") !== String(r[k] ?? "")).length : 0), 0);
}
// 品目・数量の選択画面。r（行または編集中の下書き）の part の品目を出し、OK で onOk(品目の一覧すべて) を呼ぶ
function openItems(r, part, onOk) {
  if (!priceList(r).length) return note("品目と単価のデータがありません。もう一度検索してから直してください");
  const d = $("#itemDlg"), body = $("#itemBody");
  let lines = partLines(r, part).map((it) => ({ ...it }));
  // この欄で選べる品目（同じ品目名は1つ・設備種別が同じ単価を出す）
  const names = [...new Set(priceList(r).map((p) => p.itemName))].filter((n) => partOf(n, r.kind) === part);
  const yen = (n) => Number(n).toLocaleString("ja-JP");
  function draw() {
    body.replaceChildren();
    const t = el("table", "item-table"), hr = t.insertRow();
    ["品目", "数量", "単位", "単価（税抜）", "金額（税込）", ""].forEach((h) => hr.appendChild(el("th", "", h)));
    lines.forEach((it, i) => {
      const tr = t.insertRow(), p = priceOf(r, it.name);
      const sel = el("select");
      if (!names.includes(it.name)) sel.appendChild(new Option(it.name, it.name));
      names.forEach((n) => { const q = priceOf(r, n); sel.appendChild(new Option(`${n}（${yen(q.unitPrice)}円/${q.unit}）`, n)); });
      sel.value = it.name;
      sel.onchange = () => { it.name = sel.value; it.unit = priceOf(r, it.name)?.unit || it.unit; draw(); };
      const qty = el("input"); qty.type = "text"; qty.inputMode = "decimal"; qty.value = it.qty; qty.className = "num";
      qty.onchange = () => {
        const x = Number(String(qty.value).replace(/[０-９．]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[,\s]/g, ""));
        if (!Number.isFinite(x) || x <= 0) { note("数量は0より大きい数字を入力してください"); qty.value = it.qty; return; }
        if (p && !p.isQuantityDecimalAllowed && !Number.isInteger(x)) { note(`${it.name}の数量は整数で入力してください`); qty.value = it.qty; return; }
        it.qty = x; draw();
      };
      const del = el("button", "small danger", "削除"); del.type = "button"; del.onclick = () => { lines.splice(i, 1); draw(); };
      [sel, qty].forEach((x) => { const c = tr.insertCell(); c.appendChild(x); });
      tr.insertCell().textContent = p?.unit || it.unit || "";
      const c3 = tr.insertCell(); c3.className = "num"; c3.textContent = p ? yen(p.unitPrice) : "単価不明";
      const c4 = tr.insertCell(); c4.className = "num"; c4.textContent = p ? yen(lineYen(p, it.qty)) : "－";
      tr.insertCell().appendChild(del);
    });
    if (!lines.length) { const tr = t.insertRow(), c = tr.insertCell(); c.colSpan = 6; c.className = "muted"; c.textContent = "品目がありません（金額は空欄になります）"; }
    body.appendChild(t);
    const add = el("button", "small", "＋ 品目を追加"); add.type = "button"; add.disabled = !names.length;
    add.onclick = () => { const n = names[0], q = priceOf(r, n); lines.push({ name: n, qty: 1, unit: q?.unit || "", free: "" }); draw(); };
    body.appendChild(add);
    const total = partAmount(r, part, lines);
    $("#itemTotal").textContent = `合計（税込）：${total === "" ? "－" : yen(total) + "円"}`;
  }
  $("#itemTitle").textContent = `${colName(part)}の品目・数量　${r.work_no || ""}　${r.name || ""}`;
  draw();
  $("#itemCancel").onclick = () => d.close();
  $("#itemOk").onclick = () => {
    d.close();
    // この欄の品目だけ入れ替える（ほかの欄の品目はそのまま）
    const rest = (r.items || []).filter((it) => partOf(it.name, r.kind) !== part);
    onOk([...rest, ...lines]);
  };
  d.showModal();
}
// 金額の欄の表示（押すと品目・数量の選択画面を開く）
function amountButton(r, k, onChange) {
  const b = el("button", "amount-pick", cellText(k, "n", r[k]) || "－"); b.type = "button"; b.title = "品目・数量を選ぶ";
  b.onclick = () => openItems(r, k, (items) => onChange(items));
  return b;
}
function deletedCount() { return result.rows.filter((r) => r._deleted).length; }
function changedCount() { return fixedCount() + deletedCount(); }
function updateEditNote() {
  const n = fixedCount(), d = deletedCount();
  const t = [n ? `${n}か所を直しました` : "", d ? `${d}行を削除しました` : ""].filter(Boolean).join("・");
  $("#editNote").textContent = t ? `${t}（COCONA にはまだ入力されません）` : "";
  $("#editNote").classList.toggle("hidden", !view.edit && !t);
}
function editCell(td, r, k, f, tr) {
  td.classList.add("ed");
  if (PARTS.includes(k)) {  // 金額：品目・数量の選択画面から決める
    td.classList.toggle("changed", partChanged(r, k));
    td.appendChild(amountButton(r, k, (items) => {
      r._orig = r._orig || {};
      if (!("items" in r._orig)) r._orig.items = (r.items || []).map((it) => ({ ...it }));
      PARTS.forEach((p) => { if (!(p in r._orig)) r._orig[p] = r[p]; });
      if (!("uriage" in r._orig)) r._orig.uriage = r.uriage;
      r.items = items;
      PARTS.forEach((p) => { r[p] = partAmount(r, p); });
      const any = PARTS.some((p) => r[p] !== "");
      r.uriage = any ? PARTS.reduce((s, p) => s + (Number(r[p]) || 0), 0) : "";
      refreshList();
    }));
    return;
  }
  const inp = el(k === "tantou" ? "select" : "input");
  if (k === "tantou") {  // 担当：COCONA に登録されている作業員から選ぶ（表には名字を入れる）
    const sur = (n) => n.trim().split(/[\s　]+/)[0];
    const ws = [...$("#workerInput").options].filter((o) => o.value).map((o) => ({ id: o.value, name: o.textContent.trim() }));
    if (r[k] && !ws.some((w) => sur(w.name) === r[k])) inp.appendChild(new Option(r[k], r[k]));
    ws.forEach((w) => { const o = new Option(w.name, sur(w.name)); o.dataset.id = w.id; inp.appendChild(o); });
    if (!r[k]) inp.insertBefore(new Option("", ""), inp.firstChild);
  }
  else if (k === "date" || k === "nyukin_date") { inp.type = "date"; inp.max = today; }
  else { inp.type = "text"; if (f === "n") inp.inputMode = "decimal"; }
  inp.autocomplete = "off"; inp.value = k === "nyukin_date" ? String(r[k] ?? "").replace(/\//g, "-") : r[k] ?? "";
  const mark = () => td.classList.toggle("changed", !!r._orig && k in r._orig && String(r._orig[k] ?? "") !== String(r[k] ?? ""));
  mark();
  inp.onchange = () => {
    let v = readValue(k, f, inp.value);
    if (v instanceof Error) { note(v.message); inp.value = k === "nyukin_date" ? String(r[k] ?? "").replace(/\//g, "-") : r[k] ?? ""; return; }
    r._orig = r._orig || {};
    if (!(k in r._orig)) r._orig[k] = r[k];
    if (PARTS.includes(k) && !("uriage" in r._orig)) r._orig.uriage = r.uriage;
    if (k === "nyukin" && !("mishu" in r._orig)) r._orig.mishu = r.mishu;
    r[k] = v; inp.value = k === "nyukin_date" ? v.replace(/\//g, "-") : v;
    if (k === "tantou") r.tantou_id = inp.selectedOptions[0]?.dataset.id || "";
    if (PARTS.includes(k)) {  // 売上額＝4つの金額の合計
      const sum = PARTS.reduce((s, p) => s + (Number(r[p]) || 0), 0), any = PARTS.some((p) => r[p] !== "" && r[p] !== undefined && r[p] !== null);
      r.uriage = any ? sum : "";
      const uc = tr.cells[COLS.findIndex((c) => c[0] === "uriage")];
      uc.textContent = cellText("uriage", "n", r.uriage);
      uc.classList.toggle("changed", String(r._orig.uriage ?? "") !== String(r.uriage ?? ""));
    }
    if (k === "nyukin" && r.seikyu !== "" && r.seikyu !== undefined && r.seikyu !== null) {  // 未収額＝請求額－入金額
      r.mishu = Math.max(0, (Number(r.seikyu) || 0) - (Number(r.nyukin) || 0));
      const mc = tr.cells[COLS.findIndex((c) => c[0] === "mishu")];
      mc.textContent = cellText("mishu", "n", r.mishu);
      mc.classList.toggle("mishu", r.mishu > 0);
      mc.classList.toggle("changed", String(r._orig.mishu ?? "") !== String(r.mishu ?? ""));
    }
    mark(); updateTotals(); updateEditNote();
  };
  td.appendChild(inp);
}
// 入力欄の文字 → 持つ値（数字の列は数値、入金日は COCONA の形 yyyy/mm/dd）。入力が正しくないときは Error
function readValue(k, f, raw) {
  let v = String(raw ?? "").trim();
  if (f === "n" && v !== "") {
    const x = Number(v.replace(/[,，円\s]/g, "").replace(/[０-９．]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)));
    if (!Number.isFinite(x) || x < 0) return new Error(`${colName(k)}：数字を入力してください`);
    v = SUMS.includes(k) ? Math.round(x) : x;
  }
  if (k === "date" && !v) return new Error("作業日は空にできません");
  if (k === "nyukin_date") v = v.replace(/-/g, "/");
  return v;
}
const colName = (k) => (ALL_COLS.find((c) => c[0] === k) || [k, k])[1].replace(/\u200b/g, "");

// ── 1行の編集ダイアログ：一覧の「編集」列の鉛筆から開き、1行の全項目を見ながら直す ──
// 保存・削除はこの画面の中だけ（COCONA への送信はまだ）。キャンセルは何も変えずに閉じる
// 設備マスタの全項目：設備／定期作業／作業別請求先設定 のブロックに分けて、項目名と値を並べる
function showEquip(r) {
  const items = result.equips?.[String(r.eq ?? "")] || [], body = $("#eqBody"), blocks = [];
  for (const [k, v] of items) {
    const m = /^(定期作業|作業別請求先設定)・(.+)$/.exec(k), sec = m ? m[1] : "設備", label = m ? m[2] : k;
    let b = blocks.find((x) => x.sec === sec);
    if (!b) blocks.push(b = { sec, rows: [] });
    b.rows.push([label.replace(/・/g, " "), v]);
  }
  body.replaceChildren();
  for (const b of blocks) {
    body.appendChild(el("h3", "eq-sec", b.sec));
    const t = el("table", "eq-table");
    b.rows.forEach(([k, v]) => { const tr = t.insertRow(); tr.appendChild(el("th", "", k)); tr.appendChild(el("td", "", v)); });
    body.appendChild(t);
  }
  if (!blocks.length) body.appendChild(el("p", "muted", "設備マスタを読み込めていません"));
  $("#eqTitle").textContent = `設備マスタ　${eqValue(r, "eq:設備No")}　${r.name || ""}`;
  $("#eqDlg").showModal();
}
$("#eqClose").onclick = () => $("#eqDlg").close();
function penButton(r) {
  const b = el("button", "pen"); b.type = "button"; b.title = "この行を編集"; b.setAttribute("aria-label", "この行を編集");
  const ns = "http://www.w3.org/2000/svg", svg = document.createElementNS(ns, "svg"), p = document.createElementNS(ns, "path");
  svg.setAttribute("viewBox", "0 0 24 24"); svg.setAttribute("width", "18"); svg.setAttribute("height", "18");
  p.setAttribute("d", "M3 17.25V21h3.75L17.81 9.94l-3.75-3.75L3 17.25zM20.71 7.04a1 1 0 0 0 0-1.41l-2.34-2.34a1 1 0 0 0-1.41 0l-1.83 1.83 3.75 3.75 1.83-1.83z");
  p.setAttribute("fill", "currentColor"); svg.appendChild(p); b.appendChild(svg);
  b.onclick = () => openRow(r);
  return b;
}
const ROW_BLOCKS = [
  ["基本", ["date", "work_no", "kind", "area", "customer_no", "name", "address"]],
  ["作業・金額", ["tantou", "persons", "volume", "main", "touyaku", "plate", "sonota", "uriage", "genkin"]],
  ["請求・入金", ["keiyaku", "inv_no", "seikyusaki_no", "inv_status", "seikyu", "nyukin", "nyukin_date", "nyukin_tantou", "nyukin_status", "mishu", "maeuke"]],
];
function openRow(r) {
  const d = $("#rowDlg"), body = $("#rowBody"), draft = { ...r, items: (r.items || []).map((it) => ({ ...it })) }, inputs = {};
  $("#rowTitle").textContent = `${r.work_no || ""}　${r.name || ""}`;
  body.replaceChildren();
  const show = (k) => { const c = ALL_COLS.find((x) => x[0] === k); return cellText(k, c[2], draft[k]); };
  const calc = {}, partBox = {};  // 自動計算の項目（売上額・未収額）の表示欄・金額の欄
  // 項目は左から「基本」「作業・金額」「請求・入金」のブロックに縦に並べ、備考だけ下に横いっぱいで置く
  const blockOf = {};
  ROW_BLOCKS.forEach(([title, keys]) => {
    const b = el("section", "rf-block"); b.appendChild(el("h3", "rf-bh", title)); body.appendChild(b);
    keys.forEach((k) => { blockOf[k] = b; });
  });
  const place = (k, box) => (blockOf[k] || body).appendChild(box);
  ALL_COLS.filter((c) => c[0] !== "_edit").forEach(([k, , f]) => {
    const box = el("div", "rf" + (k === "bikou" ? " wide" : ""));
    box.appendChild(el("span", "rf-l", colName(k)));
    if (!EDITABLE.includes(k)) {
      const v = el("div", "rf-v" + (f === "n" ? " num" : ""), show(k) === "" ? "－" : show(k));
      if (k === "uriage" || k === "mishu") calc[k] = v;
      box.appendChild(v); place(k, box); return;
    }
    if (PARTS.includes(k)) {  // 金額：品目・数量の選択画面から決める
      const redraw = () => {
        box.querySelector(".amount-pick")?.remove();
        box.appendChild(amountButton(draft, k, (items) => {
          draft.items = items;
          PARTS.forEach((p) => { draft[p] = partAmount(draft, p); });
          const any = PARTS.some((p) => draft[p] !== "");
          draft.uriage = any ? PARTS.reduce((s, p) => s + (Number(draft[p]) || 0), 0) : "";
          calc.uriage.textContent = show("uriage") || "－";
          PARTS.forEach((p) => partBox[p]?.redraw());
        }));
        box.classList.toggle("changed", partChanged(r, k, draft));
      };
      partBox[k] = { redraw };
      redraw(); place(k, box); return;
    }
    let inp;
    if (k === "tantou") {  // 担当：COCONA に登録されている作業員から選ぶ（表には名字を入れる）
      inp = el("select");
      const sur = (n) => n.trim().split(/[\s　]+/)[0];
      const ws = [...$("#workerInput").options].filter((o) => o.value).map((o) => ({ id: o.value, name: o.textContent.trim() }));
      if (!draft[k]) inp.appendChild(new Option("", ""));
      if (draft[k] && !ws.some((w) => sur(w.name) === draft[k])) inp.appendChild(new Option(draft[k], draft[k]));
      ws.forEach((w) => { const o = new Option(w.name, sur(w.name)); o.dataset.id = w.id; inp.appendChild(o); });
    } else if (k === "bikou") { inp = el("textarea"); inp.rows = 1; }
    else { inp = el("input"); inp.type = k === "date" || k === "nyukin_date" ? "date" : "text"; if (inp.type === "date") inp.max = today; if (f === "n") inp.inputMode = "decimal"; }
    inp.autocomplete = "off";
    inp.value = k === "date" || k === "nyukin_date" ? String(draft[k] ?? "").replace(/\//g, "-") : draft[k] ?? "";
    if (f === "n") inp.classList.add("num");
    inp.onchange = () => {
      const v = readValue(k, f, inp.value);
      if (v instanceof Error) { note(v.message); return; }
      draft[k] = v;
      if (k === "tantou") draft.tantou_id = inp.selectedOptions[0]?.dataset.id || "";
      if (PARTS.includes(k)) {  // 売上額＝4つの金額の合計
        const any = PARTS.some((p) => draft[p] !== "" && draft[p] !== undefined && draft[p] !== null);
        draft.uriage = any ? PARTS.reduce((s, p) => s + (Number(draft[p]) || 0), 0) : "";
        calc.uriage.textContent = show("uriage") || "－";
      }
      if (k === "nyukin" && draft.seikyu !== "" && draft.seikyu !== undefined && draft.seikyu !== null) {  // 未収額＝請求額－入金額
        draft.mishu = Math.max(0, (Number(draft.seikyu) || 0) - (Number(draft.nyukin) || 0));
        calc.mishu.textContent = show("mishu") || "－";
      }
      box.classList.toggle("changed", String(r[k] ?? "") !== String(draft[k] ?? ""));
    };
    inputs[k] = inp; box.appendChild(inp); place(k, box);
  });
  $("#rowCancel").onclick = () => d.close();
  d.oncancel = () => {};
  $("#rowSave").onclick = () => {
    // 入力欄で確定していない値（onchange 前）も読む
    for (const [k, inp] of Object.entries(inputs)) {
      const c = ALL_COLS.find((x) => x[0] === k), v = readValue(k, c[2], inp.value);
      if (v instanceof Error) return note(v.message);
      if (String(v ?? "") !== String(draft[k] ?? "")) { inp.onchange(); }
    }
    const keys = [...EDITABLE, "uriage", "mishu"].filter((k) => String(r[k] ?? "") !== String(draft[k] ?? ""));
    const itemsChanged = linesKey(r.items || []) !== linesKey(draft.items || []);
    if (keys.length || itemsChanged) {
      r._orig = r._orig || {};
      keys.forEach((k) => { if (!(k in r._orig)) r._orig[k] = r[k]; r[k] = draft[k]; });
      if (itemsChanged) { if (!("items" in r._orig)) r._orig.items = r.items; r.items = draft.items; }
      if ("tantou_id" in draft) r.tantou_id = draft.tantou_id;
    }
    d.close(); refreshList();
  };
  $("#rowDelete").onclick = async () => {
    if (!(await ask(`${r.work_no}（${r.name || ""}）の行を削除しますか？` + String.fromCharCode(10) + "（この画面の一覧から消えます。COCONA にはまだ送られません）", "削除する"))) return;
    r._deleted = true; d.close(); refreshList();
  };
  d.showModal(); body.scrollTop = 0;
}
function refreshList() {
  const y = $("#listBody").scrollTop, x = $("#listBody").scrollLeft;
  $("#listTitle").textContent = `検索結果（${result.rows.filter((r) => !r._deleted).length}件）`;
  renderList(); updateEditNote(); $("#listBody").scrollTop = y; $("#listBody").scrollLeft = x;
}
function setEdit(on) {
  view.edit = on;
  $("#editBtn").textContent = on ? "データ保存" : "データ編集";
  updateEditNote();
  const y = $("#listBody").scrollTop, x = $("#listBody").scrollLeft;
  renderList(); $("#listBody").scrollTop = y; $("#listBody").scrollLeft = x;
}
// データ保存：直した値があれば、COCONA へ送るか確認する（キャンセルなら編集を続ける）
$("#editBtn").onclick = async () => {
  if (!view.edit) return setEdit(true);
  if (changedCount()) {
    if (!(await ask("この内容でCOCONAにデータ送信しますか？", "データ送信"))) return;
    await note("COCONA へのデータ送信はまだ作っていません。" + String.fromCharCode(10) + "直した値はこの画面の中にだけ残ります。");
  }
  setEdit(false);
};
function openList() {
  $("#listTitle").textContent = `検索結果（${result.rows.filter((r) => !r._deleted).length}件）`;
  $("#editBtn").textContent = view.edit ? "データ保存" : "データ編集"; updateEditNote();
  renderList(); $("#listScreen").classList.remove("hidden"); $("#listBody").scrollTop = 0;
}
document.querySelectorAll("#kindTabs button").forEach((b) => b.onclick = () => { view.kind = b.dataset.v; renderList(); $("#listBody").scrollTop = 0; });
document.querySelectorAll("#filterTabs button").forEach((b) => b.onclick = () => { view.filter = b.dataset.v; renderList(); $("#listBody").scrollTop = 0; });
// 概要／すべて：請求の詳細（請求No・請求先No・請求ステータス・入金担当者・前受金）と設備マスタの列を出す・隠す
document.querySelectorAll("#detailTabs button").forEach((b) => b.onclick = () => { view.detail = b.dataset.v === "all"; const y = $("#listBody").scrollTop; renderList(); $("#listBody").scrollTop = y; });
// 検索に戻る：直した値があれば、保存されていない（COCONA に入っていない）ことを確認してから戻る
$("#listClose").onclick = async () => {
  if (result && changedCount() && !(await ask("データは保存されていません" + String.fromCharCode(10) + "検索に戻りますか？", "検索に戻る"))) return;
  $("#listScreen").classList.add("hidden");
};
// メール送信：表示中（タブで絞り込んだ）の一覧を Excel にして、設定の送信先へ送る
$("#listMail").onclick = async () => {
  const to = mailTo();
  if (!to.length) return note("右上の歯車（設定）から送信先メールアドレスを登録してください");
  const rows = listRows();
  if (!rows.length) return note("表示中のデータがありません");
  const kind = view.kind === "all" ? "すべて" : view.kind, flt = { all: "すべて", mishu: "未収のみ", nyukin: "入金のみ" }[view.filter];
  if (!(await ask(`表示中の検索結果（${kind}・${flt} ${rows.length}件）を Excel ファイルにして送信します。

送信先：${to.join("、")}`, "送信"))) return;
  act("メール送信", async () => {
    const r = await runJob({ mode: "search_mail", mail_to: to, search: { start: result.start, end: result.end, name: result.name,
      worker: result.worker, kind: view.kind, filter: view.filter, rows } }, "メールを送信中…");
    if (r.res.error) throw new Error(r.res.error);
    return `メールを送信しました（${r.res.mail_sent}件）`;
  });
};
// 閉じる：検索結果を消して終了画面にする（設定・作業員の一覧は残す）
$("#closeApp").onclick = () => {
  if (busy) return;
  result = null; $("#listBody").replaceChildren(); $("#listScreen").classList.add("hidden");
  $("#quitScreen").classList.remove("hidden");
  try { window.close(); } catch {}
};
$("#restart").onclick = () => location.reload();

// ── 日付の欄：押すとアプリ独自のカレンダーを開く ──
const today = new Date(Date.now() - new Date().getTimezoneOffset() * 60000).toISOString().slice(0, 10);
const cal = { y: 0, m: 0, sel: "" };
const ymd = (y, m, d) => `${y}-${String(m + 1).padStart(2, "0")}-${String(d).padStart(2, "0")}`;
function renderCal() {
  $("#calTitle").textContent = `${cal.y}年${cal.m + 1}月`;
  const g = $("#calGrid"); g.replaceChildren();
  ["日", "月", "火", "水", "木", "金", "土"].forEach((w, i) => g.appendChild(el("div", "wd" + (i === 0 ? " sun" : i === 6 ? " sat" : ""), w)));
  const first = new Date(cal.y, cal.m, 1).getDay(), days = new Date(cal.y, cal.m + 1, 0).getDate();
  for (let i = 0; i < first; i++) g.appendChild(el("div"));
  for (let d = 1; d <= days; d++) {
    const v = ymd(cal.y, cal.m, d), wd = (first + d - 1) % 7;
    // 終了日を選ぶときは、開始日と終了日を青の塗りつぶし、その間の日を青い枠で表示する
    const from = calTarget === "#toDate" ? $("#fromDate").value : "";
    const inRange = from && cal.sel && v > from && v < cal.sel, isEnd = v === cal.sel || (from && v === from);
    const b = el("button", (wd === 0 ? "sun" : wd === 6 ? "sat" : "") + (inRange ? " range" : "") + (v === today ? " today" : "") + (isEnd ? " sel" : ""), String(d));
    if (v > today) b.disabled = true; // 明日以降の日は選べない（グレー表示）。今日は選べる
    else b.onclick = () => { cal.sel = v; renderCal(); };
    g.appendChild(b);
  }
}
function moveCal(n) { const d = new Date(cal.y, cal.m + n, 1); cal.y = d.getFullYear(); cal.m = d.getMonth(); renderCal(); }
$("#calPrev").onclick = () => moveCal(-1);
$("#calNext").onclick = () => moveCal(1);
$("#calCancel").onclick = () => $("#dateDlg").close();
let calTarget = "#fromDate";
// 開始日を選ぶと終了日も同じ日にする（終了日は必要なら後の日に変える）。終了日は開始日より前にできない
$("#calOk").onclick = () => {
  if (!cal.sel) { $("#dateDlg").close(); return; }
  if (calTarget === "#toDate" && $("#fromDate").value && cal.sel < $("#fromDate").value) return note("終了日は開始日以降の日を選んでください");
  $(calTarget).value = cal.sel;
  if (calTarget === "#fromDate") $("#toDate").value = cal.sel;
  $("#dateDlg").close(); updateUI();
};
[["#fromDate", "開始日を選ぶ"], ["#toDate", "終了日を選ぶ"]].forEach(([q, head]) => {
  $(q).addEventListener("mousedown", (e) => e.preventDefault());
  $(q).onclick = (e) => {
    e.preventDefault(); calTarget = q; $("#calHead").textContent = head;
    cal.sel = $(q).value || today;
    const [y, m] = cal.sel.split("-").map(Number); cal.y = y; cal.m = m - 1;
    renderCal(); $("#dateDlg").showModal();
  };
});
updateUI();
loadWorkers();
cleanupLeftovers();
