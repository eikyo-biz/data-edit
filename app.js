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
    if (r.data.deposit_users?.length) store.set("dedit_depositUsers", JSON.stringify(r.data.deposit_users));  // 入金担当者の選択肢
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
const ALL_COLS = [["_edit", "編集", "c", 3.5], ["date", "作業日", "c", 9], ["work_no", "作業No", "c", 6.5], ["kind", "種別", "c", 4], ["area", "地区", "c", 4.5],
  ["customer_no", "顧客番号", "c", 5], ["name", "得意先", "t", 13], ["address", "設置場所", "t", 15], ["tantou", "担当", "c", 5],
  ["persons", "人槽", "n", 3.5], ["volume", "処理量(㎥)", "n", 5], ["main", "清掃・点検", "n", 6],
  ["touyaku", "投薬", "n", 5.5], ["plate", "プレート", "n", 5.5], ["sonota", "その他", "n", 5.5], ["uriage", "売上額", "n", 6],
  ["genkin", "現金入金", "n", 6], ["inv_no", "請求No", "c", 6.5, true], ["seikyusaki_no", "請求先No", "c", 6.5, true],
  ["inv_status", "請求​ステータス", "c", 5.5, true],
  ["keiyaku", "支払契約", "t", 6.5], ["seikyu", "請求額", "n", 6], ["nyukin", "入金額", "n", 6], ["nyukin_date", "入金日", "c", 7],
  ["nyukin_tantou", "入金担当者", "c", 6.5, true], ["nyukin_status", "入金​ステータス", "c", 5.5],
  ["mishu", "未収額", "n", 5], ["maeuke", "前受金", "c", 8.5, true], ["bikou", "備考", "t", 20]];
let COLS = ALL_COLS;  // 表示中の列（renderList で詳細の表示・非表示に合わせて決める）
// 設備マスタの列（「すべて」タブのときだけ、金額の列の左に出す）。一覧には主な項目だけを出し、
// 設備No を押すと全項目（COCONA の設備の詳細画面と同じ並び）を別の画面で見せる。キーは "eq:項目名"
const EQ_SHOW = [["設備No", 7], ["設備種別", 7], ["処理方式", 8], ["対応人槽数", 5], ["実容量（㎥）", 5], ["主作業担当者", 6.5], ["特記事項", 14]];
function eqCols() { return EQ_SHOW.map(([k, w]) => ["eq:" + k, k, k === "対応人槽数" || k === "実容量（㎥）" ? "n" : "t", w, true]); }
function eqValue(r, k) {
  const it = (result.equips?.[String(r.eq ?? "")] || []).find((x) => x[0] === k.slice(3));
  return it ? it[1] : "";
}
// 列の区分（見出しの色）：基本＝水色、作業関連＝薄緑、請求関連＝薄黄。編集画面では直せる列の色を濃くする
const BILL_COLS = ["genkin", "inv_no", "seikyusaki_no", "inv_status", "keiyaku", "seikyu", "nyukin", "nyukin_date", "nyukin_tantou", "nyukin_status", "mishu", "maeuke"];
const BASIC_COLS = ["_edit", "date", "work_no", "kind", "area", "customer_no", "name", "address"];
const groupOf = (k) => BASIC_COLS.includes(k) ? "g-basic" : BILL_COLS.includes(k) ? "g-bill" : "g-work";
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
  COLS.forEach((c) => hr.appendChild(el("th", groupOf(c[0]) + (view.edit && (EDITABLE.includes(c[0]) || c[0] === "maeuke") ? " ed" : "") + (c[1].includes("​") ? " keep" : ""), c[1])));
  rows.forEach((r) => {
    const tr = t.insertRow(); if (r._new) tr.className = "new-row";
    COLS.forEach(([k, , f]) => {
      const v = k.startsWith("eq:") ? eqValue(r, k) : r[k], td = tr.insertCell();
      if (k === "_edit") { td.className = "c pen-cell"; td.appendChild(penButton(r)); return; }
      if (k === "eq:設備No" && v) {  // 設備No：押すと設備マスタの全項目を出す
        td.className = "c"; const btn = el("button", "eq-link", v); btn.type = "button"; btn.title = "設備マスタの全項目を見る";
        btn.onclick = () => showEquip(r); td.appendChild(btn); return;
      }
      td.className = f + " " + groupOf(k) + (k === "mishu" && v > 0 ? " mishu" : "") + (k === "name" ? " name" : "") + (k === "address" ? " addr" : "") + (k === "bikou" ? " bikou" : "") + (k === "keiyaku" ? " keep" : "");
      if (view.edit && canEdit(r, k)) { editCell(td, r, k, f, tr); return; }
      if (k === "maeuke") {  // 前受金：請求先の前受金の画面を開く
        if (view.edit) { td.classList.add("ed"); td.appendChild(pickButton(maeText(r), "前受金を入力する", () => openPre(r, refreshList), "c")); } else td.textContent = maeText(r);
        return;
      }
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
// 直接入れる：作業日・担当・処理量。
// 選ぶ画面から決める：金額（清掃・点検／投薬／プレート／その他）＝品目・数量、入金額・入金日＝入金の画面、備考＝備考の画面。
// 表示だけ：人槽（設備マスタの値。作業完了報告では直せない）・現金入金（入金日が作業日と同じ入金）・売上額・未収額
const PARTS = ["main", "touyaku", "plate", "sonota"];
const DIRECT = ["date", "tantou", "volume"];
const EDITABLE = [...DIRECT, ...PARTS, "nyukin", "nyukin_date", "bikou"];
// 点検の作業報告には、処理量・作業内容・その他の欄が COCONA に無いので入力できないようにする
const NO_TENKEN = ["volume", "sagyo", "sonota_text"];
const noField = (r, k) => r.kind === "点検" && NO_TENKEN.includes(k);
const canEdit = (r, k) => EDITABLE.includes(k) && !noField(r, k);
const DEP_KEYS = ["nyukin", "nyukin_date", "pay_type", "pay_bank", "nyukin_tantou", "nyukin_tantou_id", "fee", "dep_done"];
const BIKOU_KEYS = ["notes", "sagyo", "sonota_text"];
const TRACK = ["date", "tantou", "tantou_id", "volume", ...PARTS, "uriage", "genkin", "mishu", "bikou", ...DEP_KEYS, ...BIKOU_KEYS];
// COCONA の入金管理の選択肢（支払種別・振込口座）
const PAY_TYPES = [["1", "現金払い"], ["2", "銀行振込"], ["3", "自動振替（銀行）"], ["4", "自動振替（ゆうちょ）"], ["5", "コンビニ払い"], ["6", "前受金払い"], ["99", "その他"]];
const BANKS = [["2", "静岡中央銀行下田支店普通"], ["3", "静岡中央銀行南伊豆支店普通"]];
const has = (v) => v !== "" && v !== undefined && v !== null;
const slashDate = (v) => String(v ?? "").replace(/-/g, "/");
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
// 自動で決まる項目を計算し直す：売上額＝金額の合計、現金入金＝入金日が作業日と同じ入金、未収額＝請求額－入金額、備考＝内訳をつなげたもの
function recalc(r) {
  const any = PARTS.some((p) => has(r[p]));
  r.uriage = any ? PARTS.reduce((s, p) => s + (Number(r[p]) || 0), 0) : "";
  if (r._new) { r.seikyu = r.uriage; r.mishu = ""; }  // 1件追加：作業完了にすると COCONA が売上額で請求を作る
  r.genkin = Number(r.nyukin) && slashDate(r.nyukin_date) === slashDate(r.date) ? r.nyukin : "";
  if (has(r.seikyu)) r.mishu = Math.max(0, (Number(r.seikyu) || 0) - (Number(r.nyukin) || 0));
  if ("notes" in r) r.bikou = composeBikou(r);
}
// 備考の自動の注記（作業日報と同じ：その他作業・その他の品目名・単価不明・品目の登録なし）
function autoMemo(r) {
  const memo = [], unknown = [];
  if (r.kind === "その他") memo.push("その他作業");
  (r.items || []).forEach((it) => {
    if (!priceOf(r, it.name)) { unknown.push(`${it.name}${Number(it.qty)}${it.unit || ""}`); return; }
    if (partOf(it.name, r.kind) === "sonota") memo.push(it.name);
  });
  if (unknown.length) memo.push("単価不明：" + unknown.join("・"));
  if (!(r.items || []).length) memo.push("品目の登録なし");
  return memo;
}
function composeBikou(r) {
  const memo = [...autoMemo(r), ...[r.sagyo, r.sonota_text].filter(Boolean)];
  return [memo.join("　"), r.notes].filter(Boolean).join("　");
}
// 行 r に patch を入れて自動の項目を計算し直し、変わった項目の元の値を r._orig に残す
function applyChange(r, patch) {
  if (r._new) { Object.assign(r, patch); recalc(r); return; }  // 1件追加の行は、行ごと新しいので元の値は持たない
  const before = Object.fromEntries(TRACK.map((k) => [k, r[k]])), beforeItems = r.items;
  Object.assign(r, patch); recalc(r);
  r._orig = r._orig || {};
  TRACK.forEach((k) => { if (!(k in r._orig) && String(before[k] ?? "") !== String(r[k] ?? "")) r._orig[k] = before[k]; });
  if ("items" in patch && !("items" in r._orig) && linesKey(beforeItems || []) !== linesKey(r.items || [])) r._orig.items = beforeItems;
}
const diffOrig = (r, k) => !!r._orig && k in r._orig && String(r._orig[k] ?? "") !== String(r[k] ?? "");
// 直した「か所」の数：作業日・担当・処理量・金額4欄は1欄ずつ、入金と備考はそれぞれまとめて1か所
function fixedCount() {
  return result.rows.reduce((n, r) => n + (r._orig && !r._deleted ? DIRECT.filter((k) => diffOrig(r, k)).length
    + PARTS.filter((k) => partChanged(r, k)).length + (DEP_KEYS.some((k) => diffOrig(r, k)) ? 1 : 0)
    + ([...BIKOU_KEYS, "bikou"].some((k) => diffOrig(r, k)) ? 1 : 0) : 0), 0);
}
// 選ぶ画面を開く欄（金額・入金・備考）
function pickButton(text, title, onclick, cls = "") {
  const b = el("button", "amount-pick " + cls, text || "－"); b.type = "button"; b.title = title; b.onclick = onclick;
  return b;
}
// 入金の画面：入金日・入金額・支払種別・振込口座・入金担当者・自社負担振込手数料・入金完了（COCONA の入金入力と同じ項目）
function depositUsers() {
  try { const l = JSON.parse(store.get("dedit_depositUsers") || "[]"); if (l.length) return l; } catch {}
  return [...$("#workerInput").options].filter((o) => o.value).map((o) => ({ id: o.value, name: o.textContent.trim() }));
}
function openDeposit(r, onOk) {
  const d = $("#depDlg"), sp = (s) => String(s ?? "").replace(/[\s　]+/g, "");
  $("#depTitle").textContent = `入金　${r.work_no || ""}　${r.name || ""}（請求額 ${has(r.seikyu) ? Number(r.seikyu).toLocaleString("ja-JP") + "円" : "－"}）`;
  const date = $("#depDate"), amt = $("#depAmount"), pay = $("#depPay"), bank = $("#depBank"), user = $("#depUser"), fee = $("#depFee"), done = $("#depDone");
  date.max = today;
  date.value = slashDate(r.nyukin_date).replace(/\//g, "-");
  amt.value = has(r.nyukin) ? r.nyukin : has(r.seikyu) ? r.seikyu : "";
  pay.replaceChildren(new Option("", ""), ...PAY_TYPES.map(([v, t]) => new Option(t, v)));
  pay.value = r.pay_type || (PAY_TYPES.find(([, t]) => String(r.keiyaku || "").includes(t)) || [""])[0];
  bank.replaceChildren(new Option("", ""), ...BANKS.map(([v, t]) => new Option(t, v)));
  bank.value = r.pay_bank || "";
  const us = depositUsers();
  user.replaceChildren(new Option("", ""), ...us.map((u) => new Option(u.name, u.id)));
  const cur = us.find((u) => (r.nyukin_tantou_id && u.id === String(r.nyukin_tantou_id)) || (r.nyukin_tantou && sp(u.name) === sp(r.nyukin_tantou)));
  if (cur) user.value = cur.id;
  else if (r.nyukin_tantou) { user.insertBefore(new Option(r.nyukin_tantou, ""), user.options[1]); user.selectedIndex = 1; }
  fee.value = r.fee ?? "";
  // 入金完了：新しく入れるとき（入金額に請求額が入る）は入れる。入金済みは COCONA の入金ステータスか、請求額まで入金されているか
  done.checked = r.dep_done !== undefined ? !!r.dep_done : !has(r.nyukin) || /完了/.test(r.nyukin_status || "") || Number(r.nyukin) >= Number(r.seikyu);
  const syncBank = () => { bank.disabled = pay.value !== "2"; if (bank.disabled) bank.value = ""; };
  pay.onchange = syncBank; syncBank();
  const num = (s) => Number(String(s).replace(/[０-９．]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[,，円\s]/g, ""));
  $("#depCancel").onclick = () => d.close();
  $("#depClear").onclick = async () => {
    if (!(await ask("この作業の入金を消しますか？（入金日・入金額などを空にします）", "入金を消す"))) return;
    d.close();
    onOk({ nyukin: "", nyukin_date: "", pay_type: "", pay_bank: "", nyukin_tantou: "", nyukin_tantou_id: "", fee: "", dep_done: false });
  };
  $("#depOk").onclick = () => {
    const a = String(amt.value).trim() === "" ? "" : num(amt.value), f = String(fee.value).trim() === "" ? "" : num(fee.value);
    if (a === "") return note("入金額を入力してください（入金を消すときは「入金を消す」を押してください）");
    if (!Number.isFinite(a) || a <= 0) return note("入金額は0より大きい数字を入力してください");
    if (f !== "" && (!Number.isFinite(f) || f < 0)) return note("自社負担振込手数料は数字を入力してください");
    if (!date.value) return note("入金日を入力してください");
    if (!pay.value) return note("支払種別を選んでください");
    if (pay.value === "2" && !bank.value) return note("銀行振込のときは振込口座を選んでください");
    if (!user.value && !user.selectedOptions[0]?.textContent) return note("入金担当者を選んでください");
    d.close();
    onOk({ nyukin: Math.round(a), nyukin_date: slashDate(date.value), pay_type: pay.value, pay_bank: bank.value,
      nyukin_tantou: user.selectedOptions[0]?.textContent || "", nyukin_tantou_id: user.value, fee: f === "" ? "" : Math.round(f), dep_done: done.checked });
  };
  d.showModal();
}
// 前受金の画面：請求先に付く前受金を COCONA から読み、追加・修正する（ほかの欄と違い、この画面の保存ボタンですぐ COCONA に入る。
// 処理側の predeposit.py）。削除はできない
const maeText = (r) => has(r._mae) ? "残高 " + Number(r._mae).toLocaleString("ja-JP") : (r.maeuke ?? "");
async function openPre(r, onDone) {
  const d = $("#preDlg"), nl = String.fromCharCode(10), yen = (v) => has(v) ? Number(v).toLocaleString("ja-JP") + "円" : "－";
  const date = $("#preDate"), amt = $("#preAmount"), user = $("#preUser"), notes = $("#preNotes");
  const base = { mode: "predeposit", ba_no: r.seikyusaki_no || "", eq: r.eq || 0, customer_no: r.customer_no || "", name: r.name || "" };
  let data = null, cur = null, saved = false;
  const values = () => ({ date: date.value, amount: amt.value, user_id: user.value, notes: notes.value });
  let start = "";
  const dirty = () => JSON.stringify(values()) !== start;
  // 読み込み・保存（保存は二重に押せないよう、進行表示の間は画面を押せない）
  const call = async (title, text, req, fail) => {
    let got = null;
    await act(title, async () => {
      try {
        const x = await runJob(req, text, 300);
        if (x.res.error) throw new Error(x.res.error.replace(/^\w+: /, ""));
        got = x.data;
      } catch (e) { throw new Error((e.message || e) + fail); }
      return { close: true };
    });
    return got;
  };
  // 前受金の残高を、同じ請求先の行（請求先No が無い行は同じ設備の行）に表示する
  const setBalance = () => result.rows.concat(r).forEach((x) => {
    if (x === r || (x.seikyusaki_no ? x.seikyusaki_no === data.ba.no : String(x.eq) === String(r.eq))) x._mae = data.ba.balance;
  });
  const pick = (it) => {  // it＝直す前受金（null は追加）
    cur = it;
    $("#preFormTitle").textContent = it ? `${it.date} の前受金を直す` : "前受金を追加する";
    $("#preNew").classList.toggle("hidden", !it);
    date.value = it ? it.date.replace(/\//g, "-") : ""; amt.value = it ? it.amount : ""; user.value = it ? it.user_id : ""; notes.value = it ? it.notes : "";
    start = JSON.stringify(values());
    document.querySelectorAll("#preList tr").forEach((tr) => tr.classList.toggle("on", !!it && tr.dataset.id === it.id));
  };
  const move = async (it) => { if (!dirty() || await ask("入力した内容を保存していません。取り消しますか？", "取り消す")) pick(it); };
  const draw = () => {
    $("#preTitle").textContent = `前受金　${data.ba.no}　${data.ba.name}（残高 ${yen(data.ba.balance)}）`;
    user.replaceChildren(new Option("", ""), ...data.users.map((u) => new Option(u.name, u.id)));
    const box = $("#preList"); box.replaceChildren();
    if (!data.items.length) box.appendChild(el("p", "muted", "登録されている前受金はありません"));
    else {
      const t = el("table", "pre-table"), h = t.insertRow();
      ["前受日", "前受金額", "前受残高", "担当者", "備考", ""].forEach((x) => h.appendChild(el("th", "", x)));
      data.items.forEach((it) => {
        const tr = t.insertRow(); tr.dataset.id = it.id;
        [[it.date, ""], [yen(it.amount), "n"], [yen(it.balance), "n"], [it.user, ""], [it.notes, "t"]].forEach(([v, c]) => { const td = tr.insertCell(); td.className = c; td.textContent = v; });
        const td = tr.insertCell();
        if (it.editable) { const b = el("button", "small", "直す"); b.type = "button"; b.onclick = () => move(it); td.appendChild(b); }
      });
      box.appendChild(t);
    }
    pick(null);
  };
  date.max = today;
  data = await call("前受金", "COCONA から前受金を読み込んでいます…", base, "");
  if (!data) return;
  setBalance(); draw();
  const close = async () => {
    if (dirty() && !(await ask("入力した内容を保存していません。閉じますか？", "閉じる"))) return;
    d.close(); onDone(saved);
  };
  $("#preClose").onclick = close; d.oncancel = (e) => { e.preventDefault(); close(); };
  $("#preNew").onclick = () => move(null);
  $("#preSave").onclick = async () => {
    const a = readValue("seikyu", "n", amt.value);
    if (!date.value) return note("前受日を入力してください");
    if (a instanceof Error || !(a > 0)) return note("前受金額は1以上の数字を入力してください");
    if (!user.value) return note("前受担当者を選んでください");
    if (cur && !dirty()) return note("直したところがありません");
    const item = { ...values(), amount: a, id: cur ? cur.id : "" };
    if (!(await ask(`${data.ba.no}　${data.ba.name}${nl}前受日 ${slashDate(item.date)}・${yen(a)}${nl}この前受金を COCONA に${cur ? "上書き" : "追加"}しますか？`, "COCONAに保存"))) return;
    const x = await call("前受金の保存", "COCONA に前受金を保存しています…", { ...base, ba_no: data.ba.no, item }, nl + "途中まで COCONA に入っていることがあります。この画面を開き直して確かめてください");
    if (!x) return;
    if (x.error && !x.items) return note("確認が必要です：" + x.error);
    if (x.error) {  // 保存できなかった：入力した値を残す
      const keep = values(), id = cur?.id; data = x; setBalance(); draw();
      pick(data.items.find((it) => id && it.id === id) || null);
      date.value = keep.date; amt.value = keep.amount; user.value = keep.user_id; notes.value = keep.notes;
      return note("確認が必要です：" + x.error);
    }
    saved = true;
    if (!x.items) { data.ba = x.ba; setBalance(); d.close(); onDone(true); return note("前受金を COCONA に保存しました。一覧は読み直せませんでした：" + x.read_error); }
    data = x; setBalance(); draw();
    await note("前受金を COCONA に保存しました。");
  };
  d.showModal();
}
// 備考の画面：COCONA の作業報告の「備考」「作業内容」「その他」を別々に直す。自動の注記は表示だけ
function bikouFields(r, onInput, orig = r) {
  const wrap = el("div", "bikou-fields");
  [["notes", "備考"], ["sagyo", "作業内容"], ["sonota_text", "その他"]].forEach(([k, label]) => {
    const row = el("label", "bikou-f"); row.appendChild(el("span", "rf-l", label));
    const t = el("textarea"); t.rows = 2; t.value = r[k] ?? ""; t.dataset.k = k;
    if (noField(r, k)) { t.disabled = true; t.placeholder = "点検にはこの欄がありません"; }
    // 直した欄だけ背景を薄いピンクにする（orig＝直す前の値）
    const mark = () => t.classList.toggle("chg", String(orig[k] ?? "") !== String(r[k] ?? ""));
    t.oninput = () => { r[k] = t.value; mark(); onInput?.(); };
    mark();
    row.appendChild(t); wrap.appendChild(row);
  });
  const m = autoMemo(r);
  wrap.appendChild(el("p", "muted bikou-auto", "自動で付く注記（直せません）：" + (m.length ? m.join("　") : "なし")));
  return wrap;
}
function openBikou(r, onOk) {
  if (!("notes" in r)) return note("備考の内訳のデータがありません。もう一度検索してから直してください");
  const d = $("#bikouDlg"), draft = { ...r };
  $("#bikouTitle").textContent = `備考　${r.work_no || ""}　${r.name || ""}`;
  $("#bikouBody").replaceChildren(bikouFields(draft, null, r._orig ? { ...r, ...r._orig } : r));
  $("#bikouCancel").onclick = () => d.close();
  $("#bikouOk").onclick = () => { d.close(); onOk(Object.fromEntries(BIKOU_KEYS.map((k) => [k, draft[k]]))); };
  d.showModal();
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
    add.onclick = () => { const n = names.find((x) => x === r.kind + "料") || names[0], q = priceOf(r, n); lines.push({ name: n, qty: 1, unit: q?.unit || "", free: "" }); draw(); };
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
function deletedCount() { return result.rows.filter((r) => r._deleted && !r._new).length; }
function newRows() { return result.rows.filter((r) => r._new && !r._deleted); }
function changedCount() { return fixedCount() + deletedCount() + newRows().length; }
function updateEditNote() {
  const n = fixedCount(), d = deletedCount(), a = newRows().length;
  const t = [a ? `${a}件を追加しました` : "", n ? `${n}か所を直しました` : "", d ? `${d}行を削除しました` : ""].filter(Boolean).join("・");
  $("#editNote").textContent = t ? `${t}（「データ保存」で COCONA に保存します）` : "";
  $("#editNote").classList.toggle("hidden", !view.edit && !t);
  // リセット：編集画面のときだけ出し、直した値・削除した行が無いときは押せない
  $("#resetBtn").classList.toggle("hidden", !view.edit);
  $("#addBtn").classList.toggle("hidden", !view.edit);  // 1件追加もデータ編集の画面だけ
  $("#resetBtn").disabled = !(n + d + a);
}
// リセット：直した値（品目・入金・備考の内訳も）と削除した行を、検索したときの値にすべて戻す
$("#resetBtn").onclick = async () => {
  const n = fixedCount(), d = deletedCount(), a = newRows().length;
  if (!n && !d && !a) return;
  const t = [a ? `追加した${a}件（まだ COCONA に保存していないもの）` : "", n ? `直した${n}か所` : "", d ? `削除した${d}行` : ""].filter(Boolean).join("と");
  if (!(await ask(`${t}をすべて元に戻しますか？`, "元に戻す"))) return;
  result.rows = result.rows.filter((r) => !r._new);
  result.rows.forEach((r) => {
    if (r._orig) { Object.assign(r, r._orig); delete r._orig; }
    delete r._deleted;
  });
  refreshList();
};
function editCell(td, r, k, f, tr) {
  td.classList.add("ed");
  const done = (patch) => { applyChange(r, patch); refreshList(); };
  if (PARTS.includes(k)) {  // 金額：品目・数量の画面から決める
    td.classList.toggle("changed", partChanged(r, k));
    td.appendChild(amountButton(r, k, (items) => done({ items, ...Object.fromEntries(PARTS.map((p) => [p, partAmount(r, p, items)])) })));
    return;
  }
  if (k === "nyukin" || k === "nyukin_date") {  // 入金額・入金日：入金の画面から決める
    td.classList.toggle("changed", diffOrig(r, k));
    td.appendChild(pickButton(cellText(k, f, r[k]), "入金を入力する", () => openDeposit(r, done), f === "n" ? "" : "c"));
    return;
  }
  if (k === "bikou") {  // 備考：備考・作業内容・その他を別々に直す画面から決める
    td.classList.toggle("changed", diffOrig(r, k));
    td.appendChild(pickButton(r.bikou, "備考を直す", () => openBikou(r, done), "t"));
    return;
  }
  // 作業日・担当・処理量：直接入れる
  const inp = el(k === "tantou" ? "select" : "input");
  if (k === "tantou") {  // 担当：COCONA に登録されている作業員から選ぶ（表には名字を入れる）
    const sur = (n) => n.trim().split(/[\s　]+/)[0];
    const ws = [...$("#workerInput").options].filter((o) => o.value).map((o) => ({ id: o.value, name: o.textContent.trim() }));
    if (r[k] && !ws.some((w) => sur(w.name) === r[k])) inp.appendChild(new Option(r[k], r[k]));
    ws.forEach((w) => { const o = new Option(w.name, sur(w.name)); o.dataset.id = w.id; inp.appendChild(o); });
    if (!r[k]) inp.insertBefore(new Option("", ""), inp.firstChild);
  }
  else if (k === "date") { inp.type = "date"; inp.max = today; }
  else { inp.type = "text"; if (f === "n") inp.inputMode = "decimal"; }
  inp.autocomplete = "off"; inp.value = r[k] ?? "";
  const mark = () => td.classList.toggle("changed", diffOrig(r, k));
  mark();
  inp.onchange = () => {
    const v = readValue(k, f, inp.value);
    if (v instanceof Error) { note(v.message); inp.value = r[k] ?? ""; return; }
    applyChange(r, k === "tantou" ? { tantou: v, tantou_id: inp.selectedOptions[0]?.dataset.id || "" } : { [k]: v });
    inp.value = v;
    // 自動で決まる欄（作業日が変わると現金入金が変わる）は入力欄の位置を保ったまま書き直す
    ["uriage", "genkin", "mishu"].forEach((c) => {
      const i = COLS.findIndex((x) => x[0] === c); if (i < 0) return;
      const cell = tr.cells[i]; cell.textContent = cellText(c, "n", r[c]);
      cell.classList.toggle("changed", diffOrig(r, c)); if (c === "mishu") cell.classList.toggle("mishu", r.mishu > 0);
    });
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
  ["請求・入金", ["keiyaku", "inv_no", "seikyusaki_no", "inv_status", "seikyu", "nyukin", "nyukin_date", "_pay", "nyukin_tantou", "nyukin_status", "mishu", "maeuke"]],
];
// 1件編集の画面で、表示だけの項目に付ける説明
const ROW_HINT = { bikou: "備考欄", persons: "人槽（設備マスタ）", genkin: "現金入金（自動）", uriage: "売上額（自動）", mishu: "未収額（自動）" };
function openRow(r, adding = false) {
  const d = $("#rowDlg"), body = $("#rowBody");
  const draft = { ...r, items: (r.items || []).map((it) => ({ ...it })) }, inputs = {};
  $("#rowTitle").textContent = r._new ? `1件追加（${r.kind}・${r._plan ? "予定 " + r._plan.work_no + " を完了にする" : "予定外作業"}）　${r.name || ""}` : `${r.work_no || ""}　${r.name || ""}`;
  $("#rowSave").textContent = adding ? "一覧に追加" : "保存";
  $("#rowDelete").classList.toggle("hidden", adding);
  const show = (k) => { const c = ALL_COLS.find((x) => x[0] === k); return cellText(k, c ? c[2] : "", draft[k]); };
  let calc = {};
  // 自動で決まる項目の表示を書き直す（入力欄はそのまま）
  const refreshCalc = () => Object.entries(calc).forEach(([k, v]) => { v.textContent = show(k) === "" ? "－" : show(k); });
  // 選ぶ画面で直したあとは、画面全体を描き直す（入力途中の値は draft に入っている）
  function render() {
    const y = body.scrollTop;
    body.replaceChildren(); calc = {};
    // 項目は左から「基本」「作業・金額」「請求・入金」のブロックに縦に並べ、備考だけ下に横いっぱいで置く
    const blockOf = {};
    ROW_BLOCKS.forEach(([title, keys]) => {
      const b = el("section", "rf-block"); b.appendChild(el("h3", "rf-bh", title)); body.appendChild(b);
      keys.forEach((k) => { blockOf[k] = b; });
    });
    const place = (k, box) => (blockOf[k] || body).appendChild(box);
    const keys = [...ALL_COLS.filter((c) => c[0] !== "_edit").map((c) => c[0]), "_pay"];
    keys.forEach((k) => {
      const f = (ALL_COLS.find((c) => c[0] === k) || [])[2] || "";
      const box = el("div", "rf" + (k === "bikou" ? " wide" : ""));
      box.appendChild(el("span", "rf-l", ROW_HINT[k] || (k === "_pay" ? "支払種別" : colName(k))));
      if (k === "_pay") {  // 入金の画面で選んだ支払種別など（入金の画面から直す）
        const p = (PAY_TYPES.find(([v]) => v === draft.pay_type) || [])[1], b = (BANKS.find(([v]) => v === draft.pay_bank) || [])[1];
        const t = [p, b, has(draft.fee) ? `手数料${Number(draft.fee).toLocaleString("ja-JP")}円` : "", draft.dep_done === undefined ? "" : draft.dep_done ? "入金完了" : "入金完了にしない"].filter(Boolean).join("・");
        box.appendChild(el("div", "rf-v", t || "－")); place(k, box); return;
      }
      if (k === "maeuke") {  // 前受金：請求先の前受金の画面を開く
        box.appendChild(pickButton(maeText(draft), "前受金を入力する", () => openPre(draft, () => { r._mae = draft._mae; render(); refreshList(); }), "c"));
        place(k, box); return;
      }
      if (!canEdit(draft, k)) {
        const v = el("div", "rf-v" + (f === "n" ? " num" : ""), show(k) === "" ? "－" : show(k));
        if (["uriage", "mishu", "genkin"].includes(k)) calc[k] = v;
        if (k === "nyukin_tantou" || k === "genkin" || k === "uriage" || k === "mishu") box.classList.toggle("changed", String(r[k] ?? "") !== String(draft[k] ?? ""));
        box.appendChild(v); place(k, box); return;
      }
      const redrawn = (patch) => { Object.assign(draft, patch); recalc(draft); render(); };
      if (PARTS.includes(k)) {  // 金額：品目・数量の画面から決める
        box.appendChild(amountButton(draft, k, (items) => redrawn({ items, ...Object.fromEntries(PARTS.map((p) => [p, partAmount(draft, p, items)])) })));
        box.classList.toggle("changed", partChanged(r, k, draft)); place(k, box); return;
      }
      if (k === "nyukin" || k === "nyukin_date") {  // 入金額・入金日：入金の画面から決める
        box.appendChild(pickButton(show(k), "入金を入力する", () => openDeposit(draft, redrawn), f === "n" ? "" : "c"));
        box.classList.toggle("changed", String(r[k] ?? "") !== String(draft[k] ?? "")); place(k, box); return;
      }
      if (k === "bikou") {  // 備考：備考・作業内容・その他を別々に直す。自動の注記は表示だけ
        if ("notes" in draft) box.appendChild(bikouFields(draft, () => { recalc(draft); box.classList.toggle("changed", BIKOU_KEYS.some((x) => String(r[x] ?? "") !== String(draft[x] ?? ""))); }, r));
        else box.appendChild(el("div", "rf-v", (draft.bikou || "－") + "（直すにはもう一度検索してください）"));
        box.classList.toggle("changed", BIKOU_KEYS.some((x) => String(r[x] ?? "") !== String(draft[x] ?? "")));
        place(k, box); return;
      }
      // 作業日・担当・処理量：直接入れる
      let inp;
      if (k === "tantou") {  // 担当：COCONA に登録されている作業員から選ぶ（表には名字を入れる）
        inp = el("select");
        const sur = (n) => n.trim().split(/[\s　]+/)[0];
        const ws = [...$("#workerInput").options].filter((o) => o.value).map((o) => ({ id: o.value, name: o.textContent.trim() }));
        if (!draft[k]) inp.appendChild(new Option("", ""));
        if (draft[k] && !ws.some((w) => sur(w.name) === draft[k])) inp.appendChild(new Option(draft[k], draft[k]));
        ws.forEach((w) => { const o = new Option(w.name, sur(w.name)); o.dataset.id = w.id; inp.appendChild(o); });
      } else { inp = el("input"); inp.type = k === "date" ? "date" : "text"; if (inp.type === "date") inp.max = today; if (f === "n") inp.inputMode = "decimal"; }
      inp.autocomplete = "off"; inp.value = draft[k] ?? "";
      if (f === "n") inp.classList.add("num");
      inp.onchange = () => {
        const v = readValue(k, f, inp.value);
        if (v instanceof Error) { note(v.message); return; }
        draft[k] = v;
        if (k === "tantou") draft.tantou_id = inp.selectedOptions[0]?.dataset.id || "";
        recalc(draft); refreshCalc();
        box.classList.toggle("changed", String(r[k] ?? "") !== String(draft[k] ?? ""));
      };
      box.classList.toggle("changed", String(r[k] ?? "") !== String(draft[k] ?? ""));
      inputs[k] = inp; box.appendChild(inp); place(k, box);
    });
    body.scrollTop = y;
  }
  render();
  $("#rowCancel").onclick = () => d.close();
  d.oncancel = () => {};
  $("#rowSave").onclick = () => {
    // 入力欄で確定していない値（onchange 前）も読む
    for (const [k, inp] of Object.entries(inputs)) {
      if (!inp.isConnected) continue;
      const c = ALL_COLS.find((x) => x[0] === k), v = readValue(k, c[2], inp.value);
      if (v instanceof Error) return note(v.message);
      if (String(v ?? "") !== String(draft[k] ?? "")) inp.onchange();
    }
    if (r._new) {
      const bad = newRowError(draft, r);
      if (bad) return note(bad);
      Object.assign(r, draft); recalc(r);
      if (adding) { result.rows.unshift(r); view.kind = "all"; view.filter = "all"; view.edit = true; $("#editBtn").textContent = "データ保存"; }
      d.close(); refreshList(); if (adding) $("#listBody").scrollTop = 0;
      return;
    }
    const changed = TRACK.some((k) => String(r[k] ?? "") !== String(draft[k] ?? "")) || linesKey(r.items || []) !== linesKey(draft.items || []);
    if (changed) applyChange(r, { ...Object.fromEntries(TRACK.map((k) => [k, draft[k]])), items: draft.items });
    d.close(); refreshList();
  };
  $("#rowDelete").onclick = async () => {
    if (!(await ask(`${r.work_no}（${r.name || ""}）の行を削除しますか？` + String.fromCharCode(10) + "（この画面の一覧から消えます。COCONA にはまだ送られません）", "削除する"))) return;
    if (r._new) result.rows = result.rows.filter((x) => x !== r); else r._deleted = true; d.close(); refreshList();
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
    const changes = saveChanges(), adds = saveAdds(), nd = deletedCount();
    if (!changes.length && !adds.length) {
      await note("COCONA に送る値がありません（行の削除は COCONA には送りません）。");
      return setEdit(false);
    }
    const noItems = newRows().filter((r) => !(r.items || []).length);
    const msg = [changes.length ? `${changes.length}件の作業の直した値` : "", adds.length ? `追加した${adds.length}件の作業` : ""].filter(Boolean).join("と") + "をCOCONAに保存しますか？" + (adds.length ? `
（追加した作業は「作業完了」になり、COCONA が請求データを作ります）` : "") + (noItems.length ? `
（品目が空の追加が${noItems.length}件あります。COCONA が自動で請求を付けることがあります）` : "") + (nd ? `
（削除した${nd}行は COCONA では消しません）` : "");
    if (!(await ask(msg, "COCONAに保存"))) return;
    // 進行表示を出している間は画面を押せない（二度押しで二重に保存しないため）
    let res = null;
    await act("データ保存", async () => {
      try {
        const x = await runJob({ mode: "save", changes, adds }, "COCONA に保存しています…", 900);
        if (x.res.error) throw new Error(x.res.error);
        res = x;
      } catch (e) {
        throw new Error("COCONA への保存に失敗しました：" + (e.message || e) + (adds.length ? String.fromCharCode(10) + "追加した作業は、途中まで COCONA に入っていることがあります。もう一度検索して確かめてください" : ""));
      }
      return { close: true };
    });
    if (!res) return;
    const byNo = Object.fromEntries((res.data?.results || []).map((x) => [x.work_no, x]));
    const ng = [];
    result.rows.forEach((r) => {
      const x = byNo[r.work_no];
      if (!x) return;
      const bad = [x.work_ok === false ? "作業報告：" + (x.work_error || "失敗") : "", x.deposit_ok === false ? "入金：" + (x.deposit_error || "失敗") : ""].filter(Boolean);
      if (bad.length) ng.push(`${r.work_no} ${r.name || ""}　${bad.join("／")}`);
      else delete r._orig;  // 保存できた行は、今の値が COCONA の値になる
      if (x.invoice?.error) ng.push(`${r.work_no} ${r.name || ""}　請求額・未収額・入金ステータスを読み直せませんでした。もう一度検索してください`);
      else if (x.invoice) applyInvoice(r, x.invoice);
    });
    ng.push(...applyAdds(res.data?.adds || []));
    refreshList();
    if (ng.length) return note(`確認が必要な作業があります（保存できなかった値は残しています）：
` + ng.join(String.fromCharCode(10)));
    await note(`${changes.length + adds.length}件の作業を COCONA に保存しました。`);
  }
  setEdit(false);
};
// 保存後に COCONA から読み直した請求額・入金ステータスを行に入れ、未収額を計算し直す
function applyInvoice(r, iv) {
  r.seikyu = iv.seikyu; r.nyukin_status = iv.nyukin_status;
  r.mishu = has(r.seikyu) ? Math.max(0, (Number(r.seikyu) || 0) - (Number(r.nyukin) || 0)) : "";
  if (r._orig) r._orig.mishu = iv.mishu;  // 保存できなかった値が残る行：リセットで戻す値も新しくする
}
// COCONA に送る内容：直した行ごとに、直した項目だけ（行の削除は送らない）
function saveChanges() {
  const out = [];
  result.rows.forEach((r) => {
    if (!r._orig || r._deleted || r._new || !r.work_id) return;
    const set = {};
    if (diffOrig(r, "date")) set.date = slashDate(r.date);
    if (diffOrig(r, "tantou") || diffOrig(r, "tantou_id")) set.tantou_id = String(r.tantou_id || "");
    if (diffOrig(r, "volume")) set.volume = r.volume;
    BIKOU_KEYS.forEach((k) => { if (diffOrig(r, k)) set[k] = r[k] ?? ""; });
    if ("items" in r._orig && linesKey(r._orig.items || []) !== linesKey(r.items || []))
      set.items = (r.items || []).map((it) => ({ name: it.name, qty: Number(it.qty), free: it.free ?? null }));
    if (DEP_KEYS.some((k) => diffOrig(r, k))) set.deposit = Object.fromEntries(DEP_KEYS.map((k) => [k, r[k] ?? ""]));
    if (Object.keys(set).length) out.push({ work_id: r.work_id, work_no: r.work_no, eq_type: r.eq_type ?? null, set });
  });
  return out;
}
// ── 1件追加：顧客（設備）を選ぶ → 1行の画面で入力 → 一覧に加える → 「データ保存」で COCONA に保存 ──
// COCONA では、選んだ予定を作業完了にするか、予定外作業を作って作業完了にする（処理側の add_works.py）
let addFound = null, addSeq = 0;
// 点検の作業報告には、処理量・作業内容・その他の欄が無い
function newRowError(x, self) {
  if (!x.date) return "作業日を入力してください";
  if (x.date > today) return "作業日は今日までの日を入力してください";
  if (!x.tantou_id) return "担当を選んでください";
  if (x.kind === "点検" && (has(x.volume) || x.sagyo || x.sonota_text)) return "点検には処理量・作業内容・その他の欄がありません。備考に入れてください";
  const dup = result.rows.find((r) => r !== self && !r._deleted && String(r.eq) === String(x.eq) && r.kind === x.kind && r.date === x.date);
  if (dup) return `同じ日の${x.kind}がすでに一覧にあります（${dup.work_no}　${dup.name || ""}）`;
  return "";
}
function drawAdd() {
  const box = $("#addResult"), kind = $("#addKind").value; box.replaceChildren();
  if (!addFound) return;
  if (!addFound.customers.length) { box.appendChild(el("p", "muted", "該当する顧客はありません")); return; }
  if (addFound.more) box.appendChild(el("p", "warn", `件数が多いため、はじめの${addFound.customers.length}件だけ表示しています。名前を詳しく入れてください`));
  addFound.customers.forEach((c) => {
    const card = el("div", "add-item"), plan = c.plans?.[kind];
    card.appendChild(el("b", "", `${c.customer_no || "番号なし"}　${c.name}`));
    card.appendChild(el("div", "muted", [c.address, c.type, c.persons ? c.persons + "人槽" : "", c.cancelled ? "解約日 " + c.cancelled : ""].filter(Boolean).join("・")));
    const row = el("div", "row");
    if (plan) {
      const b = el("button", "small primary", `${plan.month} の${kind}予定を使う`); b.type = "button"; b.onclick = () => startAdd(c, kind, plan); row.appendChild(b);
    }
    const u = el("button", "small", "予定外作業として追加"); u.type = "button"; u.onclick = () => startAdd(c, kind, null); row.appendChild(u);
    card.appendChild(row); box.appendChild(card);
  });
}
function startAdd(c, kind, plan) {
  // 品目単価の一覧は全設備で共通（設備種別ごとの単価が入っている）なので、検索結果のものを使う
  const pl = Object.keys(result.price_lists || {}).find((k) => result.price_lists[k].length);
  if (pl === undefined) return note("品目と単価のデータがありません。もう一度検索してから追加してください");
  result.equips = result.equips || {}; result.equips[String(c.eq)] = addFound.equips[String(c.eq)] || [];
  const r = { _new: true, _key: "a" + (++addSeq), _plan: plan, work_no: "新規", work_id: 0, kind, eq: c.eq, eq_type: c.eq_type, pl, items: [],
    date: result.end && result.end <= today ? result.end : today, area: c.area, customer_no: c.customer_no, name: c.name, address: c.address, persons: c.persons,
    tantou: "", tantou_id: "", volume: "", main: "", touyaku: "", plate: "", sonota: "", notes: "", sagyo: "", sonota_text: "",
    keiyaku: "", inv_no: "", seikyusaki_no: "", inv_status: "", seikyu: "", nyukin: "", nyukin_date: "", nyukin_tantou: "", nyukin_status: "", mishu: "", maeuke: "" };
  recalc(r); $("#addDlg").close(); openRow(r, true);
}
$("#addBtn").onclick = () => {
  addFound = null; $("#addName").value = ""; if (view.kind !== "all") $("#addKind").value = view.kind;
  drawAdd(); $("#addDlg").showModal();
};
$("#addCancel").onclick = () => $("#addDlg").close();
$("#addKind").onchange = drawAdd;
$("#addName").addEventListener("keydown", (e) => { if (e.key === "Enter" && !e.isComposing) { e.preventDefault(); $("#addSearch").click(); } });
$("#addSearch").onclick = async () => {
  const keyword = $("#addName").value.trim();
  if (!keyword) return note("顧客番号か名前を入力してください");
  await act("顧客の検索", async () => {
    const r = await runJob({ mode: "customers", keyword }, "COCONAから顧客を検索中…", 300);
    if (r.res.error) throw new Error(r.res.error);
    addFound = r.data;
    return { close: true };
  }, true);
  drawAdd();
};
// ── 新規顧客登録：COCONA に無い顧客を、設備管理者・請求先・設備（設置場所つき）としてまとめて登録する（処理側の new_customer.py） ──
// 登録は「登録する」を押したときにすぐ COCONA に入る。登録できたら顧客を選ぶ画面にその顧客を出し、続けて作業を追加できる
const CUST_AREAS = [["68", "下田営業所", "下田市", "6"], ["86", "南伊豆支店", "南伊豆町", "8"], ["67", "河津支店", "河津町", "7"], ["85", "東伊豆支店", "東伊豆町", "16"],
  ["88", "伊東", "伊東市", ""], ["69", "松崎支店", "松崎町", "9"], ["87", "西伊豆支店", "西伊豆町", "10"], ["70", "地区外", "", ""]];  // [地区ID, 地区名, 市町, 事業所ID]
const CUST_TYPES = [["1", "合併浄化槽"], ["2", "単独浄化槽"], ["8", "大型浄化槽"], ["3", "非水洗便所"], ["5", "グリストラップ"]];
const CUST_CYCLES = [["", "なし"], ["4", "1ヵ月に1回"], ["5", "2ヵ月に1回"], ["6", "3ヵ月に1回"], ["7", "4ヵ月に1回"], ["9", "6ヵ月に1回"], ["15", "1年に1回"], ["16", "2年に1回"], ["17", "3年に1回"]];
const CUST_KEYS = ["name", "kana", "honor", "post1", "post2", "pref", "city", "town", "address", "building", "phone", "customer_no", "area_id", "office_id",
  "user_id", "eq_type", "persons", "contract", "pay_type", "cycle_tenken", "cycle_seisou"];
const cu = (k) => $("#cu_" + k);
let custRetry = null;  // 途中で失敗した登録（設備管理者だけ登録済み）：もう一度押したとき二重に作らないために持つ
const half = (s) => String(s ?? "").replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xFEE0)).replace(/[－ー―‐]/g, "-").trim();
const custTank = () => ["1", "2", "8"].includes(cu("eq_type").value);
function custSync() { cu("persons").disabled = !custTank(); if (!custTank()) cu("persons").value = "";
  cu("cycle_tenken").disabled = !custTank(); if (!custTank()) cu("cycle_tenken").value = ""; }  // 非水洗便所・グリストラップは人槽と定期点検が無い
$("#custBtn").onclick = () => {
  const fill = (k, list, first) => cu(k).replaceChildren(...(first ? [new Option(first, "")] : []), ...list.map(([v, t]) => new Option(t, v)));
  if (!custRetry) CUST_KEYS.forEach((k) => { if (cu(k).tagName === "INPUT") cu(k).value = ""; });
  const keep = custRetry ? Object.fromEntries(CUST_KEYS.map((k) => [k, cu(k).value])) : null;
  fill("honor", [["1", "様"], ["2", "御中"]]); fill("area_id", CUST_AREAS, "選んでください");
  fill("office_id", CUST_AREAS.filter((a) => a[3]).map((a) => [a[3], a[1]]), "選んでください");
  fill("user_id", [...$("#workerInput").options].filter((o) => o.value).map((o) => [o.value, o.textContent.trim()]), "選んでください");
  fill("eq_type", CUST_TYPES); fill("pay_type", PAY_TYPES); fill("cycle_tenken", CUST_CYCLES); fill("cycle_seisou", CUST_CYCLES);
  if (keep) CUST_KEYS.forEach((k) => { cu(k).value = keep[k]; });
  else {
    cu("pref").value = "静岡県"; cu("contract").value = today;
    const q = $("#addName").value.trim();  // 検索に入れた文字：数字だけなら顧客番号、そのほかは名前に入れておく
    if (/^\d+$/.test(half(q))) cu("customer_no").value = half(q); else cu("name").value = q;
  }
  custSync(); $("#custDlg").showModal(); $("#custBody").scrollTop = 0;
};
cu("eq_type").onchange = custSync;
// 市区町村から地区を、地区から事業所を選んでおく（変えられる。伊東・地区外は事業所を自分で選ぶ）
cu("area_id").onchange = () => { const a = CUST_AREAS.find((x) => x[0] === cu("area_id").value); cu("office_id").value = a?.[3] || ""; };
cu("city").onchange = () => { const a = CUST_AREAS.find((x) => x[2] && cu("city").value.includes(x[2])); if (a) { cu("area_id").value = a[0]; cu("area_id").onchange(); } };
$("#custCancel").onclick = () => $("#custDlg").close();
function custRead() {
  const c = Object.fromEntries(CUST_KEYS.map((k) => [k, cu(k).value.trim()]));
  ["post1", "post2", "phone", "customer_no", "persons"].forEach((k) => { c[k] = half(c[k]); });
  const need = [["name", "名前"], ["post1", "郵便番号"], ["post2", "郵便番号"], ["city", "市区町村"], ["area_id", "地区"], ["office_id", "事業所"], ["user_id", "主作業担当者"], ["contract", "契約日"]];
  if (custTank()) need.push(["persons", "対応人槽数"]);
  const miss = [...new Set(need.filter(([k]) => !c[k]).map((x) => x[1]))];
  if (miss.length) return new Error("入力してください：" + miss.join("・"));
  if (!/^\d{3}$/.test(c.post1) || !/^\d{4}$/.test(c.post2)) return new Error("郵便番号は3桁と4桁の数字で入力してください");
  if (c.persons && !/^[1-9]\d*$/.test(c.persons)) return new Error("対応人槽数は数字で入力してください");
  return c;
}
$("#custOk").onclick = async () => {
  const c = custRead();
  if (c instanceof Error) return note(c.message);
  const text = (k) => cu(k).selectedOptions[0]?.textContent || "", nl = String.fromCharCode(10);
  const retry = custRetry?.name === c.name ? custRetry.id : 0;
  if (!(await ask(["この内容で COCONA に新しい顧客を登録しますか？", "", `${c.name} ${text("honor")}${c.customer_no ? "（顧客番号 " + c.customer_no + "）" : ""}`,
    `〒${c.post1}-${c.post2} ${c.pref}${c.city}${c.town}${c.address} ${c.building}`, `${text("area_id")}・${text("eq_type")}${c.persons ? "・" + c.persons + "人槽" : ""}・担当 ${text("user_id")}`,
    `定期点検 ${text("cycle_tenken")}・定期清掃 ${text("cycle_seisou")}・${text("pay_type")}`, "", `登録したあと、続けて${$("#addKind").value}の作業を入力します。`].join(nl), "登録する"))) return;
  const send = async (force) => {
    let out = null;
    await act("新規顧客登録", async () => {
      const r = await runJob({ mode: "new_customer", customer: c, force, landlord_id: retry }, "COCONA に顧客を登録しています…", 300);
      if (r.res.error) throw new Error(r.res.error);
      out = r.data; return { close: true };
    });
    return out;
  };
  let d = await send(false);
  if (d?.dup) {
    if (!(await ask(`同じ名前の顧客がすでにあります：${nl}${d.dup.join(nl)}${nl}${nl}別の顧客として登録しますか？`, "登録する"))) return;
    d = await send(true);
  }
  if (!d) return;
  if (!d.ok) {
    custRetry = d.landlord_id ? { name: c.name, id: d.landlord_id } : null;
    return note("登録できませんでした：" + (d.error || "失敗") + (d.landlord_id ? nl + "（途中まで COCONA に登録されています。もう一度「顧客登録・続いて作業を入力」を押すと続きから登録します）" : ""));
  }
  custRetry = null; $("#custDlg").close();
  $("#addName").value = c.name; addFound = d.customers ? { customers: d.customers, equips: d.equips, more: false } : null; drawAdd();
  const added = d.customers?.[0];
  if (d.warn || !added) await note(`${c.name} を COCONA に登録しました。` + (d.warn ? nl + d.warn : "") + (added ? "" : nl + "作業を入力するには、顧客を検索してください。"));
  if (!added) return;
  // 続けて作業を入力する。定期作業の予定ができていて、作業日の月までの予定ならそれを使い、先の月の予定なら予定外作業にする
  const kind = $("#addKind").value, plan = added.plans?.[kind], month = slashDate(result.end && result.end <= today ? result.end : today).slice(0, 7);
  startAdd(added, kind, plan && plan.month <= month ? plan : null);
};
// COCONA に送る内容（追加する行）
function saveAdds() {
  return newRows().map((r) => {
    const set = { date: slashDate(r.date), tantou_id: String(r.tantou_id), notes: r.notes || "",
      items: (r.items || []).map((it) => ({ name: it.name, qty: Number(it.qty), free: it.free ?? null })) };
    if (has(r.volume)) set.volume = r.volume;
    ["sagyo", "sonota_text"].forEach((k) => { if (r[k]) set[k] = r[k]; });
    if (has(r.nyukin)) set.deposit = Object.fromEntries(DEP_KEYS.map((k) => [k, r[k] ?? ""]));
    return { key: r._key, kind: r.kind, eq: r.eq, eq_type: r.eq_type || null, plan_no: r._plan?.work_no || "", work_id: r.work_id || 0, set };
  });
}
// 追加の結果を一覧に入れる：保存できた行は COCONA から読み直した行に入れ替える。返り値＝できなかったことの説明
function applyAdds(list) {
  const ng = [];
  list.forEach((x) => {
    const i = result.rows.findIndex((r) => r._new && r._key === x.key); if (i < 0) return;
    const r = result.rows[i];
    if (!x.work_ok) {
      if (x.work_id) r.work_id = x.work_id;  // 作業は作られている：もう一度保存するときは、その作業を使う（二重に作らない）
      ng.push(`追加　${r.name || ""}　${x.work_error || "失敗"}`); return;
    }
    if (x.row) {
      const pl = "add-" + x.key; result.price_lists[pl] = x.price_lists?.[x.row.pl] || result.price_lists[r.pl];
      Object.assign(result.equips, x.equips || {}); result.rows[i] = { ...x.row, pl };
    } else { delete r._new; delete r._plan; r.work_no = x.work_no; r.work_id = x.work_id; }
    if (x.work_error) ng.push(`${x.work_no} ${r.name || ""}　作業報告：${x.work_error}`);
    if (x.deposit_ok === false) ng.push(`${x.work_no} ${r.name || ""}　作業は追加しました。入金：${x.deposit_error || "失敗"}`);
    else if (x.read_error) ng.push(`${x.work_no} ${r.name || ""}　追加しましたが、読み直せませんでした。もう一度検索してください`);
  });
  return ng;
}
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
