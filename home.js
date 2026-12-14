// 로그인한 뒤 화면: 둘러보기 / 내 요청 / 내 제안 / 랭킹 / 설정
import {
  collection, query, where, onSnapshot, addDoc, getDocs, getDoc, doc,
  writeBatch, updateDoc, deleteDoc, setDoc, serverTimestamp, Timestamp, orderBy, limit
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { signOut, reauthenticateWithCredential, EmailAuthProvider, deleteUser, updatePassword }
  from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { BUILDINGS, MAP_SRC, buildingAt, centerOf } from "./campus.js";

const CATEGORIES = ["전공책", "전자기기", "생활용품", "의류·잡화", "기타"];
const WANT_STATUS = {
  open: ["구하는 중", "seek"],
  matched: ["진행 중", "ok"],
  done: ["거래 완료", "muted"],
  cancelled: ["취소됨", "muted"]
};
const OFFER_STATUS = {
  pending: ["대기 중", "warn"],
  accepted: ["수락됨", "ok"],
  declined: ["거절됨", "danger"],
  withdrawn: ["철회함", "muted"]
};
const REDEEM_STATUS = {
  pending: ["확인 중", "warn"],
  done: ["지급 완료", "ok"],
  rejected: ["반려됨", "danger"]
};
const GOAL = 30;                       // 예전 쿠폰 교환에 쓰던 점수 (이미 신청한 교환을 마일리지에서 빼는 데만 씁니다)
const MAX_PHOTOS = 3;
const MAX_PHOTO_CHARS = 190000;        // 사진 한 장당 글자 수 (약 140KB)

const $ = (id) => document.getElementById(id);

class AppError extends Error {}

let ctx = null;      // { auth, db, user }
let unsubs = [];     // 실시간 구독 해제 함수들
let state = freshState();

function freshState() {
  // null 은 "아직 불러오는 중"
  return {
    wants: null, mine: null, joined: null, offersIn: null, offersOut: null, events: null, redemptions: null,
    profile: null, category: "", kind: "", q: "", sort: "recent",
    lastMsg: {}, recent: {}, reads: {}, left: {}, noti: {}, notiDel: {}, photoDone: new Set(), readsLoaded: false,
    chatsOwn: null, chatsApp: null,
    ranks: null, myRank: undefined, rankTried: new Set(), rankBusy: false
  };
}

/* ===== 작은 도우미 ===== */
// 글자는 모두 textContent 로 넣어서, 입력한 내용이 HTML로 해석되지 않습니다.
function el(tag, props = {}, ...children) {
  const n = document.createElement(tag);
  for (const [k, v] of Object.entries(props)) {
    if (k === "class") n.className = v;
    else if (k === "text") n.textContent = v;
    else if (k.startsWith("on")) n.addEventListener(k.slice(2), v);
    else if (v === true) n.setAttribute(k, "");
    else if (v !== false && v != null) n.setAttribute(k, v);
  }
  for (const c of children.flat()) if (c != null) n.append(c);
  return n;
}

let toastTimer = null;
function toast(message) {
  const t = $("toast");
  t.textContent = message;
  t.hidden = false;
  clearTimeout(toastTimer);
  toastTimer = setTimeout(() => { t.hidden = true; }, 4200);
}

function errText(e) {
  if (e instanceof AppError) return e.message;
  const c = e && e.code;
  if (c === "permission-denied") return "권한이 없습니다. 이메일 인증을 마쳤는지, 보안 규칙을 배포했는지 확인해 주세요.";
  if (c === "unavailable" || c === "auth/network-request-failed") return "네트워크 연결을 확인해 주세요.";
  if (c === "invalid-argument" || c === "resource-exhausted") return "내용이 너무 커요. 사진을 줄이거나 장수를 줄여 주세요.";
  return "문제가 생겼습니다. 잠시 후 다시 시도해 주세요.";
}

function showError(e) {
  const box = $("home-error");
  box.textContent = errText(e);
  box.hidden = false;
}

function chip(label, kind) {
  return el("span", { class: "chip " + kind, text: label });
}

function millis(ts) {
  return ts && typeof ts.toMillis === "function" ? ts.toMillis() : Date.now();
}
const byNewest = (a, b) => millis(b.createdAt) - millis(a.createdAt);

function fmtDate(ts) {
  const d = ts && typeof ts.toDate === "function" ? ts.toDate() : null;
  if (!d) return "";
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

/* ===== 날짜 (필요한 날짜) ===== */
const pad = (n) => String(n).padStart(2, "0");
function todayStr() {
  const d = new Date();
  return d.getFullYear() + "-" + pad(d.getMonth() + 1) + "-" + pad(d.getDate());
}
function parseDay(s) {            // "2026-11-30" → 그 날 0시(로컬)
  const m = /^(\d{4})-(\d{2})-(\d{2})$/.exec(s || "");
  return m ? new Date(+m[1], +m[2] - 1, +m[3]) : null;
}
function daysUntil(s) {
  const d = parseDay(s);
  if (!d) return null;
  const t = parseDay(todayStr());
  return Math.round((d - t) / 86400000);
}
function prettyDay(s) {
  const d = parseDay(s);
  return d ? (d.getMonth() + 1) + "월 " + d.getDate() + "일" : "";
}
// 글 종류: want = "빌려주세요"(필요한 사람이 올림), lend = "빌려드려요"(빌려줄 사람이 올림). 예전 글은 kind가 없어서 want로 봅니다.
// lenderUid/lenderName 칸은 "글쓴이의 거래 상대"입니다. (want: 빌려주는 사람, lend: 빌리는 사람)
const isLend = (w) => w && (w.kind === "lend" || w.wantKind === "lend");
const kindName = (w) => (isLend(w) ? "빌려드려요" : "빌려주세요");
const hasPlace = (w) => w && typeof w.place === "string" && w.place !== "";
const placeLine = (w) => (hasPlace(w) ? "거래 장소 · " + w.place : "");
const PIN_SVG = '<svg viewBox="0 0 24 32" width="100%" height="100%" aria-hidden="true"><path d="M12 1C6 1 1.500 5.500 1.500 11.500 1.500 19 12 31 12 31s10.500-12 10.500-19.500C22.500 5.500 18 1 12 1z" fill="#e5484d" stroke="#fff" stroke-width="2"/><circle cx="12" cy="11.500" r="4" fill="#fff"/></svg>'; // 고정된 그림 글자만 넣습니다
function pinEl(x, y) {
  const p = document.createElement("span");
  p.className = "map-pin";
  p.style.left = x + "%";
  p.style.top = y + "%";
  p.innerHTML = PIN_SVG;
  return p;
}
function mapView(x, y) {
  const box = el("div", { class: "map-box" }, el("img", { class: "map-img", src: MAP_SRC, alt: "캠퍼스 지도" }));
  box.append(pinEl(x, y));
  return box;
}

// 지도에서 거래 장소 고르기. 결과: { place, x, y } (장소를 지우면 place가 "")
function pickPlace(cur) {
  return openDialog((dlg, close) => {
    let sel = hasPlace(cur) ? { place: cur.place, x: cur.x, y: cur.y } : null;
    const map = el("div", { class: "map-box pick", role: "button", tabindex: "0", "aria-label": "지도에서 거래할 곳을 눌러 주세요" },
      el("img", { class: "map-img", src: MAP_SRC, alt: "캠퍼스 지도", draggable: "false" }));
    const status = el("p", { class: "place-status" });
    const select = el("select", { id: "pp-sel", "aria-label": "건물 이름으로 고르기" },
      el("option", { value: "", text: "건물 이름으로 고르기" }),
      BUILDINGS.map((b) => el("option", { value: b.name, text: b.name })));
    let pin = null;
    const draw = () => {
      if (pin) pin.remove();
      pin = null;
      if (sel) { pin = pinEl(sel.x, sel.y); map.append(pin); }
      status.textContent = sel ? "거래 장소: " + sel.place : "지도에서 거래할 곳을 눌러 주세요.";
      ok.disabled = !sel;
    };
    const setAt = (x, y) => {
      x = Math.round(x * 10) / 10; y = Math.round(y * 10) / 10;
      sel = { place: buildingAt(x, y), x, y };
      draw();
    };
    map.addEventListener("click", (e) => {
      const r = map.getBoundingClientRect();
      setAt(Math.min(100, Math.max(0, ((e.clientX - r.left) / r.width) * 100)), Math.min(100, Math.max(0, ((e.clientY - r.top) / r.height) * 100)));
    });
    select.addEventListener("change", () => {
      const c = centerOf(select.value);
      if (c) { sel = { place: select.value, x: c.x, y: c.y }; draw(); }
    });
    const ok = el("button", { class: "btn primary", type: "button", text: "이 장소로 정하기", onclick: () => sel && close(sel) });
    dlg.classList.add("wide");
    dlg.append(
      el("h3", { text: "거래 장소 고르기" }),
      el("p", { class: "muted small", text: "지도를 눌러 핀을 꽂으면 가까운 건물 이름이 함께 저장돼요. 휴대폰에서는 지도를 옆으로 밀어서 볼 수 있어요." }),
      select, el("div", { class: "map-scroll" }, map), status,
      el("div", { class: "modal-actions" },
        el("button", { class: "btn", type: "button", text: "취소", onclick: () => close(null) }),
        el("button", { class: "btn", type: "button", text: "장소 없애기", onclick: () => close({ place: "", x: -1, y: -1 }) }),
        ok));
    draw();
  });
}

function statusOf(w) {
  if (isLend(w) && w.status === "open") return ["빌려드려요", "ok"];
  return WANT_STATUS[w.status] || [w.status, "muted"];
}
// 기한이 지난 글: 요청은 필요한 날짜, 빌려드려요는 돌려받을 날짜(적었다면)가 지난 경우
function isExpired(w) {
  const n = daysUntil(isLend(w) ? w.returnDate : w.neededDate);
  return n !== null && n < 0;
}
function neededLabel(w) {
  if (isLend(w)) return prettyDay(w.neededDate) + "부터 빌려줄 수 있어요";
  const n = daysUntil(w.neededDate);
  const base = prettyDay(w.neededDate) + " 필요";
  if (n === null) return base;
  if (n < 0) return base + " · 기한 지남";
  if (n === 0) return base + " · 오늘";
  return base + " · D-" + n;
}
function neededChip(w) {
  if (isLend(w)) return chip(prettyDay(w.neededDate) + "부터", "ok");
  const n = daysUntil(w.neededDate);
  const kind = n === null ? "muted" : n < 0 ? "muted" : n <= 2 ? "danger" : "ok";
  return chip(prettyDay(w.neededDate) + " 필요" + (n === null ? "" : n < 0 ? " · 지남" : n === 0 ? " · 오늘" : " · D-" + n), kind);
}

/* ===== 이름 옆 학번 =====
   노쇼·파손·약속 어김 같은 문제가 생겼을 때 상대를 확인할 수 있도록, 이름 옆에 학번을 함께 보여 줍니다. 예) 김한결(22600214)
   학번은 공개 프로필(profiles/{uid})에서 한 번만 가져와 기억해 둡니다. */
const sidCache = new Map(); // uid → 학번 ("" = 없음, Promise = 가져오는 중)
let sidRedraw = 0;
function who(uid, name) {
  const n = name || "";
  if (!uid || !ctx || n === GONE_NAME || uid === "admin") return n;
  const v = sidCache.get(uid);
  if (typeof v === "string") return v ? n + "(" + v + ")" : n;
  if (v === undefined) {
    const c = ctx;
    sidCache.set(uid, getDoc(doc(c.db, "profiles", uid)).then((snap) => {
      const sid = snap.exists() ? String(snap.data().studentId || "") : "";
      sidCache.set(uid, /^[0-9]{8}$/.test(sid) ? sid : "");
      if (ctx !== c) return;
      // 학번이 도착하면 화면을 한 번 다시 그립니다 (여러 개가 한꺼번에 오면 한 번만)
      clearTimeout(sidRedraw);
      sidRedraw = setTimeout(() => { if (ctx === c) { renderAll(); if (nav.tab === "rank") renderRank(); } }, 60);
    }).catch(() => sidCache.set(uid, "")));
  }
  return n;
}
// 내 공개 프로필(이름·학번)을 저장해 둡니다. 바뀐 게 없으면 다시 쓰지 않아요.
let profilePublished = "";
function publishProfile() {
  if (!ctx || !state.profile) return;
  const name = String(state.profile.name || ""), studentId = String(state.profile.studentId || "");
  if (!name || !/^[0-9]{8}$/.test(studentId)) return;
  const key = ctx.user.uid + "|" + name + "|" + studentId;
  if (profilePublished === key) return;
  profilePublished = key;
  sidCache.set(ctx.user.uid, studentId);
  setDoc(doc(ctx.db, "profiles", ctx.user.uid), { name, studentId }).catch(() => { profilePublished = ""; });
}

function myName() {
  const u = ctx.user;
  return (state.profile && state.profile.name) || u.displayName || (u.email || "").split("@")[0];
}

/* ===== 마일리지 ===== */
const pointsOf = (e) => (Number.isInteger(e.points) && e.points > 0 ? e.points : 1);
function balance() {
  const earned = (state.events || []).reduce((n, e) => n + pointsOf(e), 0);
  const used = (state.redemptions || []).filter((r) => r.status !== "rejected").length * GOAL;
  return { earned, used, points: earned - used };
}

/* ===== 대화상자 (<dialog>) ===== */
// 창이 열려 있을 때 브라우저 '뒤로 가기'를 누르면 창만 닫히도록, 창마다 기록(history)을 하나씩 쌓습니다.
const dialogStack = [];   // 지금 열려 있는 창들 (맨 뒤가 가장 위)
let skipPops = 0;         // 우리가 직접 history.back() 한 뒤 오는 popstate는 건너뜁니다
let backWait = Promise.resolve();
let backDone = null;

function backOne() {
  skipPops++;
  backWait = new Promise((res) => {
    backDone = res;
    setTimeout(() => { if (backDone === res) { skipPops = 0; backDone = null; res(); } }, 400); // 혹시 popstate가 안 와도 멈추지 않게
  });
  history.back();
}

function openDialog(build) {
  return new Promise((resolve) => {
    backWait.then(() => {
      const dlg = document.createElement("dialog");
      dlg.className = "modal";
      let result = null;
      let byBack = false;
      const entry = { closeFromBack: () => { byBack = true; dlg.close(); } };
      const close = (value) => { result = value === undefined ? null : value; dlg.close(); };
      dlg.addEventListener("close", () => {
        dlg.remove();
        const i = dialogStack.indexOf(entry);
        if (i >= 0) dialogStack.splice(i, 1);
        if (!byBack && ctx) backOne(); // 버튼이나 Esc로 닫았으면 쌓아 둔 기록도 되돌립니다
        resolve(result);
      });
      build(dlg, close);
      document.body.appendChild(dlg);
      if (ctx) history.pushState({ bilim: 1, tab: nav.tab, set: nav.set, dlg: 1 }, "");
      dialogStack.push(entry);
      dlg.showModal();
    });
  });
}

window.addEventListener("popstate", (e) => {
  if (skipPops > 0) {
    skipPops--;
    if (skipPops === 0 && backDone) { const d = backDone; backDone = null; d(); }
    return;
  }
  if (!ctx) {
    // 로그아웃한 뒤에 남은 BILIM 기록이면 한 칸 더 뒤로 가서 건너뜁니다.
    if (e.state && e.state.bilim) history.back();
    return;
  }
  if (dialogStack.length) { dialogStack[dialogStack.length - 1].closeFromBack(); return; }
  if (e.state && e.state.bilim) applyNav(e.state);
});

function confirmBox(title, message, opts = {}) {
  return openDialog((dlg, close) => {
    dlg.append(
      el("h3", { text: title }),
      el("p", { class: "pre", text: message }),
      el("div", { class: "modal-actions" },
        el("button", { class: "btn", type: "button", text: "취소", onclick: () => close(false) }),
        el("button", { class: "btn " + (opts.danger ? "danger" : "primary"), type: "button", text: opts.confirmLabel || "확인", onclick: () => close(true) }))
    );
  }).then((v) => v === true);
}

// 글자를 입력받습니다. 취소하면 null.
function promptBox(title, opts = {}) {
  return openDialog((dlg, close) => {
    const input = opts.multiline
      ? el("textarea", { rows: 3 })
      : el("input", { type: opts.password ? "password" : "text", autocomplete: opts.password ? "current-password" : "off" });
    if (opts.maxlength) input.setAttribute("maxlength", String(opts.maxlength));
    if (opts.placeholder) input.setAttribute("placeholder", opts.placeholder);
    dlg.append(
      el("form", { onsubmit: (e) => { e.preventDefault(); close(input.value); } },
        el("h3", { text: title }),
        opts.description ? el("p", { class: "muted", text: opts.description }) : null,
        input,
        el("div", { class: "modal-actions" },
          el("button", { class: "btn", type: "button", text: "취소", onclick: () => close(null) }),
          el("button", { class: "btn " + (opts.danger ? "danger" : "primary"), type: "submit", text: opts.confirmLabel || "확인" })))
    );
    setTimeout(() => input.focus(), 0);
  });
}

/* ===== 실시간 구독 ===== */
function toList(snap) {
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

function startListening() {
  const { db, user } = ctx;
  const watch = (q, key, sort) => {
    unsubs.push(onSnapshot(q, (snap) => {
      const list = toList(snap);
      state[key] = sort ? list.sort(byNewest) : list;
      $("home-error").hidden = true;
      renderAll();
    }, showError));
  };
  // 한 가지 조건으로만 찾아서 따로 색인을 만들 필요가 없습니다.
  watch(query(collection(db, "wants"), where("status", "==", "open")), "wants", true);
  watch(query(collection(db, "wants"), where("ownerUid", "==", user.uid)), "mine", true);
  watch(query(collection(db, "wants"), where("lenderUid", "==", user.uid)), "joined", true);
  watch(query(collection(db, "offers"), where("wantOwnerUid", "==", user.uid)), "offersIn", true);
  watch(query(collection(db, "offers"), where("lenderUid", "==", user.uid)), "offersOut", true);
  watch(query(collection(db, "mileageEvents"), where("lenderUid", "==", user.uid)), "events", true);
  watch(query(collection(db, "redemptions"), where("uid", "==", user.uid)), "redemptions", true);
  // 거래 전 채팅방: 내 글에 온 대화방, 내가 건 대화방 (못 불러와도 다른 화면은 그대로 쓸 수 있게 빈 목록으로 둡니다)
  const watchChats = (field, key) => unsubs.push(onSnapshot(query(collection(db, "chats"), where(field, "==", user.uid)), (snap) => {
    state[key] = toList(snap);
    renderAll();
  }, () => { state[key] = []; renderAll(); }));
  watchChats("ownerUid", "chatsOwn");
  watchChats("applicantUid", "chatsApp");
  // 채팅 '읽은 시각'은 계정에 저장해서 휴대폰·컴퓨터에서 똑같이 보입니다.
  // 내 랭킹 기록 (빌려준 횟수). 빠진 거래가 있으면 syncMyRank 가 하나씩 채워 넣어요.
  unsubs.push(onSnapshot(doc(db, "lendRanks", user.uid), (snap) => {
    state.myRank = snap.exists() ? snap.data() : null;
    syncMyRank();
    if (nav.tab === "rank") renderRank();
  }, () => { state.myRank = null; }));
  unsubs.push(onSnapshot(doc(db, "chatReads", user.uid), (snap) => {
    const r = snap.exists() && snap.data().r && typeof snap.data().r === "object" ? snap.data().r : {};
    state.reads = { ...r, ...Object.fromEntries(Object.entries(state.reads).filter(([k, v]) => v > (Number(r[k]) || 0))) };
    const lf = snap.exists() && snap.data().left && typeof snap.data().left === "object" ? snap.data().left : {};
    state.left = { ...lf, ...state.left };
    const nf = snap.exists() && snap.data().n && typeof snap.data().n === "object" ? snap.data().n : {};
    state.noti = { ...nf, ...state.noti };
    const df = snap.exists() && snap.data().d && typeof snap.data().d === "object" ? snap.data().d : {};
    state.notiDel = { ...df, ...state.notiDel };
    state.readsLoaded = true;
    renderMine(); renderOffers(); renderBadges();
  }, () => { state.readsLoaded = true; })); // 못 불러와도 채팅은 쓸 수 있습니다.
  unsubs.push(onSnapshot(doc(db, "users", user.uid), (snap) => {
    state.profile = snap.exists() ? snap.data() : {};
    publishProfile();
    renderProfile();
  }, showError));
}

function stopListening() {
  closeRank();
  chatWatch.forEach((f) => { try { f(); } catch (e) { /* 무시 */ } });
  chatWatch.clear(); chatWatchTries.clear();
  unsubs.forEach((f) => { try { f(); } catch (e) { /* 무시 */ } });
  unsubs = [];
}

/* ===== 시작 / 끝 ===== */
export function mountHome(c) {
  if (ctx && ctx.user.uid === c.user.uid) { ctx = c; return; } // 이미 열려 있음
  unmountHome();
  ctx = c;
  state = freshState();
  $("home-user").textContent = c.user.displayName || c.user.email;
  $("home-search").value = "";
  $("home-sort").value = "recent";
  buildChips();
  history.replaceState({ bilim: 1, tab: "browse", set: "menu" }, "");
  applyNav({ tab: "browse", set: "menu" });
  renderAll();
  startListening();
}

export function unmountHome() {
  stopListening();
  dialogStack.length = 0;
  thumbCache.clear(); thumbLoading.clear(); wantInfoCache.clear(); sidCache.clear(); profilePublished = "";
  chatPanels.forEach((p) => p.reset());
  ctx = null;
  state = freshState();
  document.querySelectorAll("dialog.modal:not(#terms-dialog)").forEach((d) => d.close());
  $("home-error").hidden = true;
  ["browse-list", "mine-list", "offers-list"].forEach((id) => $(id).replaceChildren());
}

/* ===== 탭과 설정 안의 화면 (뒤로 가기로 되돌아갈 수 있어요) ===== */
let nav = { tab: "browse", set: "menu" };
function applyNav(n) {
  nav = { tab: n.tab, set: n.set || "menu" };
  document.querySelectorAll("[data-home-tab]").forEach((b) => {
    b.setAttribute("aria-selected", b.dataset.homeTab === nav.tab ? "true" : "false");
  });
  document.querySelectorAll("[data-pane]").forEach((p) => { p.hidden = p.dataset.pane !== nav.tab; });
  document.querySelectorAll("[data-set-view]").forEach((v) => { v.hidden = v.dataset.setView !== nav.set; });
  $("chat-fab").hidden = nav.tab === "chat";
  if (nav.tab === "chat") panePanel.refresh(); else panePanel.leave();
  if (nav.tab === "rank") openRank(); else closeRank();
  if (nav.tab === "settings" && nav.set === "terms") {
    const box = $("terms-view");
    if (!box.firstChild) box.append($("terms-tpl").content.cloneNode(true));
  }
  window.scrollTo(0, 0);
}
let navTimer = null;
const reduceMotion = () => window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
function go(n) {
  const next = { tab: n.tab, set: n.set || "menu" };
  if (next.tab === nav.tab && next.set === nav.set) return;
  history.pushState({ bilim: 1, ...next }, "");
  if (navTimer) { clearTimeout(navTimer.t); navTimer.fn(); }
  // 지금 보이는 화면을 살짝 흐리게 한 뒤 바꿉니다 (바뀐 화면은 CSS로 서서히 나타나요)
  const cur = document.querySelector("[data-set-view]:not([hidden])") && nav.tab === next.tab
    ? document.querySelector("[data-set-view]:not([hidden])")
    : document.querySelector("[data-pane]:not([hidden])");
  if (!cur || reduceMotion()) { applyNav(next); return; }
  cur.classList.add("fade-out");
  const fn = () => { navTimer = null; cur.classList.remove("fade-out"); applyNav(next); };
  navTimer = { t: setTimeout(fn, 100), fn };
}
// 목록을 흐리게 했다가 다시 그리며 나타냅니다
function fadeList(box, redraw) {
  if (reduceMotion()) { redraw(); return; }
  box.classList.add("fade-out");
  setTimeout(() => {
    box.classList.remove("fade-out", "fade-in");
    redraw();
    void box.offsetWidth;
    box.classList.add("fade-in");
  }, 100);
}
document.querySelectorAll("[data-home-tab]").forEach((b) => {
  b.addEventListener("click", () => { if (ctx) go({ tab: b.dataset.homeTab, set: "menu" }); });
});
document.querySelectorAll("[data-set-go]").forEach((b) => {
  b.addEventListener("click", () => { if (ctx) go({ tab: "settings", set: b.dataset.setGo }); });
});

/* ===== 화면 모드 (자동 / 화이트 / 다크) ===== */
const THEME_HINT = { system: "기기 설정을 따라요", light: "화이트 모드", dark: "다크 모드" };
function savedTheme() {
  try { const t = localStorage.getItem("bilim-theme"); return t === "light" || t === "dark" ? t : "system"; }
  catch (e) { return "system"; }
}
function applyTheme(mode, save) {
  const root = document.documentElement;
  if (mode === "light" || mode === "dark") root.setAttribute("data-theme", mode);
  else root.removeAttribute("data-theme");
  if (save) { try { mode === "system" ? localStorage.removeItem("bilim-theme") : localStorage.setItem("bilim-theme", mode); } catch (e) { /* 저장 못 해도 이번엔 적용됨 */ } }
  document.querySelectorAll("[data-theme-set]").forEach((b) => b.setAttribute("aria-pressed", b.dataset.themeSet === mode ? "true" : "false"));
  $("theme-hint").textContent = THEME_HINT[mode];
}
document.querySelectorAll("[data-theme-set]").forEach((b) => b.addEventListener("click", () => applyTheme(b.dataset.themeSet, true)));
applyTheme(savedTheme(), false);

/* ===== 그리기 ===== */
function renderAll() {
  if (!ctx) return;
  renderBrowse();
  renderMine();
  renderOffers();
  renderProfile();
  syncMyRank();
  syncChatWatchers();
  cleanupFinishedPhotos();
  renderBadges();
}
// 끝난 글(거래 완료·취소)의 사진은 더 쓸 일이 없어서 글쓴이 화면이 지워 줍니다. (Firestore 용량 아끼기)
// 서버 프로그램이 없는 무료 플랜이라, 글쓴이가 앱을 열었을 때 한 번씩 정리돼요.
function cleanupFinishedPhotos() {
  if (!ctx) return;
  const { db } = ctx;
  (state.mine || []).filter((w) => (w.status === "done" || w.status === "cancelled") && (w.photoCount || 0) > 0 && !state.photoDone.has(w.id)).forEach((w) => {
    state.photoDone.add(w.id); // 실패해도 이번 접속에서는 다시 시도하지 않아요
    const b = writeBatch(db);
    b.update(doc(db, "wants", w.id), { photoCount: 0 });
    b.delete(doc(db, "wantPhotos", w.id));
    b.commit().catch(() => { /* 규칙이 아직 배포되지 않았거나 연결이 끊긴 경우: 다음 접속 때 다시 시도합니다 */ });
  });
}
function renderBadges() {
  const pending = (state.offersIn || []).filter((o) => o.status === "pending").length;
  const items = chatItems();
  const cnt = (owner) => items.filter((t) => t.owner === owner).reduce((n, t) => n + chatUnreadCount(t.key), 0);
  const unreadMine = cnt(true);     // 내 글의 대화 (거래 전 대화 포함)
  const unreadJoined = cnt(false);  // 내가 건 대화
  const set = (id, n) => { const b = $(id); b.textContent = countText(n); b.hidden = n === 0; };
  set("badge-mine", pending + unreadMine);
  const asks = (state.joined || []).filter((w) => w.status === "matched" && w.cancelAsk === "asked").length;
  set("badge-offers", unreadJoined + asks);
  const fab = $("chat-fab-badge"); const n = unreadMine + unreadJoined;
  fab.textContent = countText(n); fab.hidden = n === 0;
  chatPanels.forEach((p) => p.refresh());
  const nb = $("badge-noti"); const nn = notiItems().filter(notiUnread).length;
  nb.textContent = String(nn); nb.hidden = nn === 0;
  $("btn-noti").setAttribute("aria-label", nn ? "알림함 (새 알림 " + nn + "건)" : "알림함");
}

function emptyText(text) {
  return el("p", { class: "empty", text });
}

function buildChips() {
  const box = $("browse-chips");
  box.replaceChildren();
  const make = (label, value) => el("button", {
    type: "button",
    class: "pill",
    "aria-pressed": state.category === value ? "true" : "false",
    text: label,
    onclick: () => {
      state.category = value;
      box.querySelectorAll(".pill").forEach((p) => p.setAttribute("aria-pressed", p.dataset.value === value ? "true" : "false"));
      fadeList($("browse-list"), renderBrowse);
    },
    "data-value": value
  });
  box.append(make("전체", ""), ...CATEGORIES.map((c) => make(c, c)));
  const kb = $("browse-kinds");
  kb.replaceChildren(...[["전체", ""], ["빌려주세요", "want"], ["빌려드려요", "lend"]].map(([label, value]) => el("button", {
    type: "button", class: "pill", text: label, "data-value": value,
    "aria-pressed": state.kind === value ? "true" : "false",
    onclick: () => {
      state.kind = value;
      kb.querySelectorAll(".pill").forEach((p) => p.setAttribute("aria-pressed", p.dataset.value === value ? "true" : "false"));
      fadeList($("browse-list"), renderBrowse);
    }
  })));
}

// 카드에 보여 줄 첫 사진은 따로 한 번만 불러와서 기억해 둡니다.
const thumbCache = new Map();   // 글 id → 사진 글자 데이터(또는 "")
const thumbLoading = new Map(); // 글 id → 불러오는 중인 약속
// 글을 방금 올렸을 때는 글이 먼저 보이고 사진은 몇 초 뒤에 읽힐 수 있어서,
// 사진이 있어야 하는 글(photoCount > 0)인데 못 찾으면 잠시 뒤 다시 시도하고 "없음"으로 기억하지 않습니다.
function loadThumb(w) {
  if (thumbCache.has(w.id)) return Promise.resolve(thumbCache.get(w.id));
  if (!thumbLoading.has(w.id)) {
    const c = ctx;
    const expect = w.photoCount > 0;
    const once = () => getDoc(doc(c.db, "wantPhotos", w.id))
      .then((snap) => (snap.exists() ? (snap.data().photos || []).find(isGoodPhoto) || "" : ""))
      .catch(() => "");
    const run = async () => {
      let src = await once();
      for (let i = 0; expect && !src && ctx === c && i < 4; i++) {
        await new Promise((r) => setTimeout(r, 1200));
        src = await once();
      }
      if (src || !expect) thumbCache.set(w.id, src);
      return src;
    };
    thumbLoading.set(w.id, run().finally(() => thumbLoading.delete(w.id)));
  }
  return thumbLoading.get(w.id);
}

// 사진이 없을 때 보여 줄 종류별 그림 (선으로 그린 간단한 아이콘)
const CAT_ICONS = {
  "전공책": '<path d="M4 5.5A2.5 2.5 0 0 1 6.5 3H20v15H6.5A2.5 2.5 0 0 0 4 20.5z"/><path d="M4 20.5A2.5 2.5 0 0 0 6.5 23H20v-5"/><path d="M9 8h7M9 12h5"/>',
  "전자기기": '<rect x="4" y="4.5" width="16" height="11" rx="1.5"/><path d="M2 19.5h20M9.500 15.500v4M14.500 15.500v4"/>',
  "생활용품": '<path d="M3 11l9-7.500 9 7.500"/><path d="M5.500 9.500V20h13V9.500"/><path d="M10 20v-5.500h4V20"/>',
  "의류·잡화": '<path d="M8.500 3.500L3 7l2.500 4 2.500-1.200V20h8V9.800L18.500 11 21 7l-5.500-3.500a3.500 3.500 0 0 1-7 0z"/>',
  "기타": '<path d="M3.500 7.500L12 3l8.500 4.500v9L12 21l-8.500-4.500z"/><path d="M3.500 7.500L12 12l8.500-4.500M12 12v9"/>'
};
function catIcon(cat) {
  const wrap = document.createElement("span");
  wrap.className = "cat-ico";
  wrap.innerHTML = '<svg viewBox="0 0 24 24" width="100%" height="100%" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">' + (CAT_ICONS[cat] || CAT_ICONS["기타"]) + "</svg>"; // 고정된 그림 글자만 넣습니다
  return wrap;
}

// 사진 칸: 첫 사진을 보여 주고, 더 있으면 오른쪽 위에 +N, 없으면 종류별 아이콘만 보여 줍니다.
// 제안 카드처럼 글 정보가 일부만 있을 때는 photoCount가 비어 있어도 사진을 찾아봅니다.
function makePhotoBox(w, onClick) {
  const photo = el("span", { class: "card-photo" });
  if (onClick) { photo.classList.add("click"); photo.addEventListener("click", onClick); }
  photo.append(catIcon(w.category));
  if (w.photoCount === undefined || w.photoCount > 0) {
    loadThumb(w).then((src) => {
      if (!src) return;
      photo.replaceChildren(el("img", { class: "thumb-img", src, alt: (w.title || "글") + " 사진", loading: "lazy" }));
      if (w.photoCount > 1) photo.append(el("span", { class: "more", text: "+" + (w.photoCount - 1) }));
    });
  }
  return photo;
}

function wantCard(w, onClick) {
  const mine = w.ownerUid === ctx.user.uid;
  return el("button", { class: "card click has-photo", type: "button", onclick: onClick },
    el("span", { class: "card-head" },
      el("strong", { class: "card-title", text: w.title }),
      mine ? chip("내 글", "muted") : neededChip(w)),
    el("span", { class: "muted" }, el("span", { class: "ktag " + (isLend(w) ? "lend" : "want"), text: kindName(w) }), w.category + " · " + who(w.ownerUid, w.ownerName)),
    w.description ? el("span", { class: "clip", text: w.description }) : null,
    mine ? el("span", { class: "muted small", text: neededLabel(w) }) : null,
    hasPlace(w) ? el("span", { class: "muted small place-line", text: placeLine(w) }) : null,
    makePhotoBox(w));
}

/* ===== 검색: 글 제목에서만 찾고, 띄어쓰기·대소문자와 작은 오타는 무시합니다 ===== */
const squash = (s) => String(s || "").toLowerCase().normalize("NFC").replace(/[\s\p{P}\p{S}]+/gu, "");
function editDistance(a, b, max) {
  if (Math.abs(a.length - b.length) > max) return max + 1;
  let prev = Array.from({ length: b.length + 1 }, (_, i) => i);
  for (let i = 1; i <= a.length; i++) {
    const cur = [i];
    let rowMin = i;
    for (let j = 1; j <= b.length; j++) {
      cur[j] = Math.min(prev[j] + 1, cur[j - 1] + 1, prev[j - 1] + (a[i - 1] === b[j - 1] ? 0 : 1));
      rowMin = Math.min(rowMin, cur[j]);
    }
    if (rowMin > max) return max + 1;
    prev = cur;
  }
  return prev[b.length];
}
// 제목 안에 검색어와 한두 글자만 다른 부분이 있으면 찾은 것으로 봅니다.
// 두 글자 이하 검색어는 엉뚱한 글이 섞이지 않게 오타를 봐주지 않아요. (6글자 이상은 두 글자까지)
function fuzzyIn(text, tok) {
  const max = tok.length >= 6 ? 2 : tok.length >= 3 ? 1 : 0;
  if (!max) return false;
  for (let len = Math.max(2, tok.length - max); len <= tok.length + max; len++) {
    for (let i = 0; i + len <= text.length; i++) {
      if (editDistance(text.slice(i, i + len), tok, max) <= max) return true;
    }
  }
  return false;
}
// 0이면 보여 주지 않고, 높을수록 위에 보여 줍니다. (그대로 들어간 제목 → 오타를 봐준 제목)
function searchScore(w, rawQuery) {
  const q = squash(rawQuery);
  if (!q) return 1;
  const title = squash(w.title);
  if (title.includes(q)) return 2;
  return fuzzyIn(title, q) ? 1 : 0;
}

function renderBrowse() {
  const box = $("browse-list");
  box.replaceChildren();
  if (state.wants === null) { box.append(emptyText("불러오는 중…")); return; }
  const q = state.q.trim();
  const scores = new Map();
  let list = state.wants.filter((w) => {
    if (isExpired(w) || (state.category && w.category !== state.category) || (state.kind && (state.kind === "lend") !== isLend(w))) return false;
    if (!q) return true;
    const sc = searchScore(w, q);
    scores.set(w.id, sc);
    return sc > 0;
  });
  if (state.sort === "needed") list = list.slice().sort((a, b) => String(a.neededDate).localeCompare(String(b.neededDate)));
  // 검색할 때는 더 잘 맞는 글이 위로 (점수가 같으면 고른 정렬 순서대로)
  if (q) list = list.map((w, i) => [w, i]).sort((a, b) => (scores.get(b[0].id) - scores.get(a[0].id)) || a[1] - b[1]).map((x) => x[0]);
  if (!list.length) {
    box.append(emptyText(state.wants.length ? "검색 결과가 없어요." : "아직 올라온 글이 없어요. '내 글' 탭에서 필요한 물건을 요청하거나 빌려줄 물건을 올려 보세요."));
    return;
  }
  list.forEach((w) => box.append(wantCard(w, () => openDetail(w))));
}

function renderMine() {
  const box = $("mine-list");
  box.replaceChildren();
  if (state.mine === null || state.offersIn === null) { box.append(emptyText("불러오는 중…")); return; }
  if (!state.mine.length) { box.append(emptyText("아직 올린 글이 없어요. 위의 버튼으로 빌리고 싶은 물건을 요청하거나, 빌려줄 물건을 올려 보세요.")); return; }
  state.mine.forEach((w) => {
    const lend = isLend(w);
    const [label, kind] = statusOf(w);
    const offers = state.offersIn.filter((o) => o.wantId === w.id);
    const pending = offers.filter((o) => o.status === "pending");
    const open = () => openDetail(w);
    const parts = [
      el("div", { class: "card-head" }, el("strong", { class: "card-title", text: w.title }), chip(label, kind)),
      el("p", { class: "muted" }, el("span", { class: "ktag " + (lend ? "lend" : "want"), text: kindName(w) }), w.category + " · " + who(w.ownerUid, w.ownerName)),
      el("p", { class: "muted small", text: neededLabel(w) + (w.returnDate ? " · " + prettyDay(w.returnDate) + "까지" : "") + (hasPlace(w) ? " · " + w.place : "") }),
      el("p", { class: "clip desc", text: w.description || "" }),
      makePhotoBox(w, open)
    ];
    if (w.status === "open") {
      parts.push(el("p", { class: "muted small", text: pending.length ? "받은 제안 " + pending.length + "건" : "아직 제안이 없어요." }));
      pending.forEach((o) => parts.push(el("div", { class: "sub-card" },
        el("p", { class: "sub-name", text: who(o.lenderUid, o.lenderName) + (lend ? " 님이 빌리고 싶대요" : " 님이 빌려주겠대요") }),
        o.message ? el("p", { class: "pre", text: "“" + o.message + "”" }) : null,
        el("div", { class: "card-actions" },
          el("button", { class: "btn small", type: "button", text: "채팅", onclick: () => chatWithApplicant(w, o.lenderUid, o.lenderName) }),
          el("button", { class: "btn small", type: "button", text: "거절", onclick: () => declineOffer(o) }),
          el("button", { class: "btn small primary", type: "button", text: "수락", onclick: () => acceptOffer(o, w) })))));
      const talks = allChats().filter((c) => c.wantId === w.id && c.ownerUid === ctx.user.uid && !state.left[c.id]);
      if (talks.length) {
        const unread = talks.reduce((n, c) => n + chatUnreadCount(c.id), 0);
        parts.push(el("div", { class: "sub-card talk-line" },
          el("p", { class: "sub-name", text: "거래 전 대화 " + talks.length + "건" + (unread ? " · 새 메시지 " + countText(unread) + "개" : "") }),
          el("p", { class: "muted small", text: "채팅에서 이야기를 나눈 뒤 '거래 확정'을 누르면 거래가 시작돼요." }),
          el("div", { class: "card-actions" },
            el("button", { class: "btn small" + (unread ? " primary" : ""), type: "button", text: "채팅 보기", onclick: () => go({ tab: "chat", set: "menu" }) }))));
      }
    }
    if (w.status === "matched") {
      parts.push(el("p", { class: "ok-line", text: who(w.lenderUid, w.lenderName) + (lend ? " 님에게 빌려주기로 했어요." : " 님이 빌려주기로 했어요.") }));
      parts.push(el("p", { class: "muted small", text: lend
        ? "물건을 잘 빌려줬다면, 빌린 분이 '거래 완료'를 누르면 내게 마일리지 1점이 쌓여요."
        : "물건을 잘 빌리고 돌려줬다면 '거래 완료'를 눌러 주세요. 빌려준 분께 마일리지 1점이 쌓여요." }));
    }
    if (w.status === "open" && isExpired(w)) {
      parts.push(el("p", { class: "warn-line", text: "기한이 지나서 둘러보기에서 숨겨졌어요. 날짜를 고치거나 글을 내려 주세요." }));
    }
    if (w.status === "matched") {
      const ask = w.cancelAsk || "";
      if (ask === "asked") parts.push(el("p", { class: "warn-line", text: who(w.lenderUid, w.lenderName) + " 님의 동의를 기다리고 있어요. 동의해야 " + (lend ? "글이 내려가요." : "요청이 취소돼요.") }));
      else if (ask === "refused") parts.push(el("p", { class: "warn-line", text: who(w.lenderUid, w.lenderName) + " 님이 " + (lend ? "글 내리기" : "요청 취소") + "에 동의하지 않았어요. 거래가 계속돼요." }));
    }
    const actions = [];
    if (chatable(w)) actions.push(chatButton(w));
    if (w.status === "open") actions.push(el("button", { class: "btn small", type: "button", text: "수정", "aria-label": w.title + " 수정", onclick: () => openNewWant(lend ? "lend" : "want", w) }));
    if (w.status === "matched" && !lend) actions.push(el("button", { class: "btn small primary", type: "button", text: "거래 완료", onclick: () => completeWant(w) }));
    if (w.status === "matched" && w.cancelAsk === "asked") actions.push(el("button", { class: "btn small", type: "button", text: "취소 요청 철회", onclick: () => askCancel(w, false) }));
    else if (w.status === "open" || w.status === "matched") actions.push(el("button", { class: "btn small", type: "button", text: (w.status === "matched" ? (lend ? "글 내리기 요청" : "취소 요청") : (lend ? "글 내리기" : "요청 취소")), onclick: () => cancelWant(w) }));
    if (w.status === "done" || w.status === "cancelled") actions.push(el("button", { class: "btn small", type: "button", text: "삭제", "aria-label": w.title + " 삭제", onclick: () => deleteWant(w) }));
    if (actions.length) parts.push(el("div", { class: "card-actions" }, actions));
    box.append(el("article", { class: "card has-photo stacked" }, parts));
  });
}

// 제안 카드에 보여 줄 글 정보(종류, 사진 수 등): 이미 불러온 목록에서 찾고, 없으면 한 번만 가져옵니다.
const wantInfoCache = new Map(); // 글 id → { at, p }  (30초가 지나면 다시 가져와 취소·삭제를 알아챕니다)
function wantInfo(id) {
  const known = [state.wants, state.joined, state.mine].flatMap((l) => l || []).find((x) => x.id === id);
  if (known) return Promise.resolve(known);
  const hit = wantInfoCache.get(id);
  if (hit && Date.now() - hit.at < 30000) return hit.p;
  const c = ctx;
  // 글이 없으면 null, 읽기에 실패하면 undefined
  const p = getDoc(doc(c.db, "wants", id)).then((s) => (s.exists() ? { id, ...s.data() } : null)).catch(() => undefined);
  wantInfoCache.set(id, { at: Date.now(), p });
  return p;
}

function renderOffers() {
  const box = $("offers-list");
  box.replaceChildren();
  if (state.offersOut === null) { box.append(emptyText("불러오는 중…")); return; }
  if (!state.offersOut.length) { box.append(emptyText("아직 보낸 제안이 없어요. '둘러보기'에서 도와줄 수 있는 요청이나 빌리고 싶은 물건을 찾아 보세요.")); return; }
  const finished = state.offersOut.filter((o) => o.status === "withdrawn" || o.status === "declined");
  if (finished.length) {
    box.append(el("div", { class: "list-tools" },
      el("button", { class: "btn small", type: "button", text: "철회·거절된 제안 모두 지우기 (" + finished.length + ")", onclick: () => clearFinishedOffers(finished) })));
  }
  state.offersOut.forEach((o) => {
    const lend = isLend(o);
    const [label, kind] = OFFER_STATUS[o.status] || [o.status, "muted"];
    const w = (state.joined || []).find((x) => x.id === o.wantId);
    const canFinish = lend && o.status === "accepted" && w && w.status === "matched" && w.lenderUid === ctx.user.uid;
    const titleEl = el("strong", { class: "card-title", text: o.wantTitle });
    const photoSlot = el("div", { class: "photo-slot" }, makePhotoBox({ id: o.wantId, title: o.wantTitle, category: "기타" }));
    const metaSlot = el("span", {});
    const noteSlot = el("p", { class: "muted small" });
    const actionSlot = el("div", { class: "card-actions" });
    const delBtn = () => el("button", { class: "btn small", type: "button", text: "삭제", "aria-label": o.wantTitle + " 제안 삭제", onclick: () => deleteOffer(o) });
    const finishedOffer = o.status === "withdrawn" || o.status === "declined";
    if (finishedOffer) actionSlot.append(delBtn());
    else if (o.status === "pending") {
      const ow = (state.wants || []).find((x) => x.id === o.wantId);
      if (ow) actionSlot.append(el("button", { class: "btn small", type: "button", text: "채팅하기", onclick: () => startChat(ow) }));
      actionSlot.append(el("button", { class: "btn small", type: "button", text: "제안 철회", onclick: () => withdrawOffer(o) }));
    }
    else if (canFinish) actionSlot.append(el("button", { class: "btn small primary", type: "button", text: "거래 완료", onclick: () => completeWant(w) }));
    const cancelAsked = o.status === "accepted" && w && w.status === "matched" && w.cancelAsk === "asked" && w.lenderUid === ctx.user.uid;
    if (cancelAsked) {
      noteSlot.textContent = who(w.ownerUid, w.ownerName) + " 님이 거래 " + (lend ? "글 내리기" : "취소") + "를 요청했어요. 동의하면 " + (lend ? "글이 내려가요." : "요청이 취소돼요.");
      noteSlot.classList.add("warn-line");
      actionSlot.append(
        el("button", { class: "btn small", type: "button", text: "거절", onclick: () => answerCancel(w, false) }),
        el("button", { class: "btn small primary", type: "button", text: "동의", onclick: () => answerCancel(w, true) }));
    }
    if (o.status === "accepted" && chatable(w)) actionSlot.prepend(chatButton(w));
    wantInfo(o.wantId).then((info) => {
      if (!ctx || !photoSlot.isConnected) return;
      // 글이 지워졌거나 취소된 경우에는 안내하고 제안 기록을 지울 수 있게 합니다
      if (info === null || (info && info.status === "cancelled")) {
        noteSlot.textContent = info ? "글쓴이가 글을 내렸어요." : "글이 삭제됐어요.";
        if (!finishedOffer && !actionSlot.querySelector("[aria-label$='제안 삭제']")) { actionSlot.replaceChildren(delBtn()); }
      }
      if (!info) return;
      if (info.title) titleEl.textContent = info.title; // 글쓴이가 제목을 고쳤으면 최신 제목으로 보여 줍니다
      photoSlot.replaceChildren(makePhotoBox(info, () => openDetail(info)));
      metaSlot.textContent = info.category + " · " + who(info.ownerUid, info.ownerName) + (hasPlace(info) ? " · " + info.place : "");
    });
    box.append(el("article", { class: "card has-photo stacked" },
      el("div", { class: "card-head" }, titleEl, chip(label, kind)),
      el("p", { class: "muted" }, el("span", { class: "ktag " + (lend ? "lend" : "want"), text: kindName(o) }), metaSlot),
      el("p", { class: "muted small", text: lend ? "빌려드려요 글에 보낸 '빌릴게요'" : "빌려주세요 요청에 보낸 '빌려드릴게요'" }),
      el("p", { class: "clip desc", text: o.message ? "“" + o.message + "”" : "" }),
      photoSlot,
      o.status === "accepted" ? el("p", { class: "ok-line", text: lend
        ? (w && w.status === "done" ? "거래가 끝났어요." : "수락됐어요! 물건을 받아 쓰고 돌려준 뒤 '거래 완료'를 눌러 주세요. 빌려준 분께 마일리지 1점이 쌓여요.")
        : "수락됐어요! 물건을 전해 주세요. 요청자가 거래 완료를 누르면 마일리지 1점이 쌓여요." }) : null,
      el("p", { class: "muted small", text: fmtDate(o.createdAt) }),
      noteSlot,
      actionSlot));
  });
}



function renderStats() {
  const box = $("pf-stats");
  if (!box) return;
  const ready = [state.mine, state.offersOut, state.events, state.redemptions].every((x) => x !== null);
  box.replaceChildren();
  if (!ready) return;
  const mine = state.mine, offers = state.offersOut;
  const lent = state.events.filter((e) => e.requesterUid !== "admin").length;
  const tiles = [
    [mine.length, "올린 요청"],
    [mine.filter((w) => w.status === "done").length, "거래 완료한 요청"],
    [lent, "빌려준 횟수"],
    [offers.length, "보낸 제안"],
    [offers.filter((o) => o.status === "accepted").length, "수락된 제안"],
    [balance().points, "내 마일리지"]
  ];
  tiles.forEach(([n, label]) => box.append(el("div", { class: "stat" }, el("b", { text: String(n) }), el("span", { text: label }))));
}

function renderProfile() {
  if (!ctx) return;
  renderStats();
  const p = state.profile || {};
  const u = ctx.user;
  $("pf-name").textContent = p.name || u.displayName || "";
  $("pf-sid").textContent = p.studentId || "";
  $("pf-email").textContent = p.email || u.email || "";
}

/* ===== 요청 자세히 보기 + 사진 ===== */
const isGoodPhoto = (s) => typeof s === "string" && s.startsWith("data:image/jpeg;base64,");

async function openDetail(w) {
  const mine = w.ownerUid === ctx.user.uid;
  const already = (state.offersOut || []).some((o) => o.wantId === w.id && (o.status === "pending" || o.status === "accepted"));
  const photoBox = el("div", { class: "photos" });
  if (w.photoCount > 0) photoBox.append(el("p", { class: "muted small", text: "사진을 불러오는 중…" }));
  const action = await openDialog((dlg, close) => {
    dlg.append(
      el("div", { class: "modal-head" }, el("h3", { text: w.title }), mine ? chip("내 글", "muted") : neededChip(w)),
      el("p", { class: "muted", text: kindName(w) + " · " + w.category + " · " + who(w.ownerUid, w.ownerName) }),
      el("p", { class: "need-line", text: neededLabel(w) + (w.returnDate ? (isLend(w) ? " · " + prettyDay(w.returnDate) + "까지 빌려드릴 수 있어요" : " · " + prettyDay(w.returnDate) + "까지 쓰고 돌려줄게요") : "") }),
      el("p", { class: "pre", text: w.description || "설명이 없어요." }),
      ...(hasPlace(w) ? [el("div", { class: "place-box" }, el("p", { class: "need-line", text: placeLine(w) }), mapView(w.placeX, w.placeY))] : []),
      photoBox,
      el("div", { class: "modal-actions" },
        el("button", { class: "btn", type: "button", text: "닫기", onclick: () => close(null) }),
        mine || w.status !== "open" ? null : el("button", { class: "btn", type: "button", text: "채팅하기", onclick: () => close("chat") }),
        mine ? null : el("button", {
          class: "btn primary", type: "button", disabled: already,
          text: already ? "이미 제안했어요" : (isLend(w) ? "빌릴게요" : "빌려드릴게요"),
          onclick: () => close("offer")
        })));
    if (w.photoCount > 0) loadPhotos(w, photoBox);
  });
  if (action === "offer" && ctx) await sendOffer(w);
  if (action === "chat" && ctx) { await backWait; await startChat(w); }
}

async function loadPhotos(w, box) {
  try {
    const snap = await getDoc(doc(ctx.db, "wantPhotos", w.id));
    box.replaceChildren();
    const photos = snap.exists() ? (snap.data().photos || []).filter(isGoodPhoto) : [];
    if (!photos.length) { box.append(el("p", { class: "muted small", text: "사진이 없어요." })); return; }
    photos.forEach((src, i) => {
      const img = el("img", { src, alt: w.title + " 사진 " + (i + 1), class: "photo", loading: "lazy" });
      img.addEventListener("click", () => img.classList.toggle("big"));
      box.append(img);
    });
  } catch (e) {
    box.replaceChildren(el("p", { class: "muted small", text: "사진을 불러오지 못했어요." }));
  }
}

// 사진을 작은 JPEG 글자 데이터로 줄입니다. (무료 요금제에서는 사진 저장소를 쓸 수 없어서 문서에 직접 담아요)
async function shrinkImage(file) {
  if (!file || !/^image\//.test(file.type)) throw new AppError("사진 파일만 올릴 수 있어요.");
  const url = URL.createObjectURL(file);
  try {
    const img = new Image();
    await new Promise((res, rej) => { img.onload = res; img.onerror = () => rej(new AppError("이 사진은 열 수 없어요. 다른 사진을 골라 주세요.")); img.src = url; });
    const w0 = img.naturalWidth, h0 = img.naturalHeight;
    if (!w0 || !h0) throw new AppError("이 사진은 열 수 없어요. 다른 사진을 골라 주세요.");
    for (const side of [1024, 800, 640, 480, 360]) {
      const scale = Math.min(1, side / Math.max(w0, h0));
      const c = document.createElement("canvas");
      c.width = Math.max(1, Math.round(w0 * scale));
      c.height = Math.max(1, Math.round(h0 * scale));
      const g = c.getContext("2d");
      g.fillStyle = "#fff"; g.fillRect(0, 0, c.width, c.height);
      g.drawImage(img, 0, 0, c.width, c.height);
      for (const q of [0.8, 0.65, 0.5]) {
        const data = c.toDataURL("image/jpeg", q);
        if (data.length <= MAX_PHOTO_CHARS) return data;
      }
    }
    throw new AppError("사진을 충분히 줄이지 못했어요. 다른 사진을 골라 주세요.");
  } finally {
    URL.revokeObjectURL(url);
  }
}

/* ===== 요청 올리기 ===== */
const GONE_NAME = "탈퇴한 계정";
async function openNewWant(kind, existing) {
  const lend = kind === "lend";
  const editing = !!existing;
  await openDialog((dlg, close) => {
    const photos = []; // 줄여 둔 사진 글자 데이터
    const title = el("input", { type: "text", id: "nw-title", maxlength: 60, placeholder: lend ? "예: 공학용 계산기 빌려드려요" : "예: 공학용 계산기 빌려주세요", autocomplete: "off" });
    const category = el("select", { id: "nw-cat" }, CATEGORIES.map((c) => el("option", { value: c, text: c })));
    const description = el("textarea", { id: "nw-desc", rows: 4, maxlength: 500, placeholder: lend ? "어떤 물건인지, 어디서 전해 줄 수 있는지 등을 적어 주세요." : "어떤 물건인지, 어디서 받을 수 있는지 등을 적어 주세요." });
    const minDay = editing && existing.neededDate < todayStr() ? existing.neededDate : todayStr();
    const needed = el("input", { type: "date", id: "nw-date", min: minDay, value: editing ? existing.neededDate : todayStr() });
    const ret = el("input", { type: "date", id: "nw-ret", min: minDay, value: editing ? (existing.returnDate || "") : "" });
    const placeSel = { place: editing && hasPlace(existing) ? existing.place : "", x: editing && hasPlace(existing) ? existing.placeX : -1, y: editing && hasPlace(existing) ? existing.placeY : -1 };
    const placeText = el("p", { class: "muted small" });
    const drawPlace = () => { placeText.textContent = placeSel.place ? "거래 장소: " + placeSel.place : "장소를 고르지 않았어요. (선택)"; };
    const placeBtn = el("button", { type: "button", class: "btn", text: "지도에서 장소 고르기", onclick: async () => {
      const r = await pickPlace({ place: placeSel.place, x: placeSel.x, y: placeSel.y });
      if (r) { Object.assign(placeSel, r); drawPlace(); }
    } });
    drawPlace();
    const file = el("input", { type: "file", id: "nw-file", accept: "image/*", multiple: true, class: "file-hidden" });
    const thumbs = el("div", { class: "thumbs" });
    const photoMsg = el("p", { class: "muted small", text: "사진은 최대 " + MAX_PHOTOS + "장까지 올릴 수 있어요." });
    const err = el("p", { class: "err", role: "alert" });
    const label0 = editing ? "수정 완료" : (lend ? "글 올리기" : "요청 올리기");
    const save = el("button", { class: "btn primary", type: "submit", text: label0 });

    const drawThumbs = () => {
      thumbs.replaceChildren(...photos.map((src, i) => el("div", { class: "thumb" },
        el("img", { src, alt: "첨부 사진 " + (i + 1) }),
        el("button", { type: "button", class: "thumb-x", "aria-label": "사진 " + (i + 1) + " 빼기", text: "×", onclick: () => { photos.splice(i, 1); err.textContent = ""; drawThumbs(); } }))));
      addBtn.hidden = photos.length >= MAX_PHOTOS;
      photoMsg.textContent = "사진은 최대 " + MAX_PHOTOS + "장까지 올릴 수 있어요. (" + photos.length + "/" + MAX_PHOTOS + ")";
    };
    const addBtn = el("button", { type: "button", class: "btn", text: "+ 사진 추가", onclick: () => file.click() });
    if (editing) {
      title.value = existing.title; category.value = existing.category; description.value = existing.description || "";
      if (existing.photoCount > 0) {
        photoMsg.textContent = "사진을 불러오는 중…"; addBtn.disabled = true; save.disabled = true;
        getDoc(doc(ctx.db, "wantPhotos", existing.id)).then((snap) => {
          if (snap.exists()) photos.push(...(snap.data().photos || []).filter(isGoodPhoto));
        }).catch(() => { err.textContent = "사진을 불러오지 못했어요. 사진은 그대로 두고 글만 고칠 수 있어요."; })
          .finally(() => { addBtn.disabled = false; save.disabled = false; drawThumbs(); });
      }
    }
    file.addEventListener("change", async () => {
      err.textContent = "";
      const picked = Array.from(file.files || []);
      file.value = "";
      if (!picked.length) return;
      photoMsg.textContent = "사진을 줄이는 중…";
      for (const f of picked) {
        if (photos.length >= MAX_PHOTOS) { err.textContent = "사진은 최대 " + MAX_PHOTOS + "장까지예요."; break; }
        try { photos.push(await shrinkImage(f)); } catch (e) { err.textContent = errText(e); }
      }
      drawThumbs();
    });

    dlg.append(el("form", {
      novalidate: true,
      class: "post-form",
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = "";
        const t = title.value.trim();
        if (!t) { err.textContent = lend ? "어떤 물건을 빌려줄지 제목을 입력하세요." : "무엇이 필요한지 제목을 입력하세요."; title.focus(); return; }
        if (!parseDay(needed.value)) { err.textContent = lend ? "빌려줄 수 있는 날짜를 골라 주세요." : "필요한 날짜를 골라 주세요."; needed.focus(); return; }
        if (needed.value < todayStr() && !(editing && needed.value === existing.neededDate)) { err.textContent = lend ? "날짜는 오늘이거나 그 이후여야 해요." : "필요한 날짜는 오늘이거나 그 이후여야 해요."; needed.focus(); return; }
        if (ret.value && ret.value < needed.value) { err.textContent = lend ? "마지막 날짜는 시작 날짜보다 빠를 수 없어요." : "돌려줄 날짜는 필요한 날짜보다 빠를 수 없어요."; ret.focus(); return; }
        save.disabled = true; save.textContent = editing ? "저장하는 중…" : "올리는 중…";
        try {
          if (editing) {
            const batch = writeBatch(ctx.db);
            batch.update(doc(ctx.db, "wants", existing.id), {
              title: t,
              description: description.value.trim(),
              category: category.value,
              neededDate: needed.value,
              returnDate: ret.value || "",
              photoCount: photos.length,
              place: placeSel.place, placeX: placeSel.place ? placeSel.x : -1, placeY: placeSel.place ? placeSel.y : -1
            });
            const pRef = doc(ctx.db, "wantPhotos", existing.id);
            if (photos.length) batch.set(pRef, { ownerUid: ctx.user.uid, photos: photos.slice() });
            else if (existing.photoCount > 0) batch.delete(pRef);
            await batch.commit();
            thumbCache.delete(existing.id);
            close(true);
            toast("글을 수정했어요.");
            return;
          }
          const ref = doc(collection(ctx.db, "wants"));
          const batch = writeBatch(ctx.db);
          batch.set(ref, {
            kind: lend ? "lend" : "want",
            ownerUid: ctx.user.uid,
            ownerName: myName(),
            title: t,
            description: description.value.trim(),
            category: category.value,
            neededDate: needed.value,
            returnDate: ret.value || "",
            photoCount: photos.length,
            place: placeSel.place, placeX: placeSel.place ? placeSel.x : -1, placeY: placeSel.place ? placeSel.y : -1,
            status: "open",
            lenderUid: "",
            lenderName: "",
            createdAt: serverTimestamp()
          });
          if (photos.length) batch.set(doc(ctx.db, "wantPhotos", ref.id), { ownerUid: ctx.user.uid, photos: photos.slice() });
          await batch.commit();
          close(true);
          toast(lend ? "글을 올렸어요. 빌리고 싶다는 제안이 오면 알려 드릴게요." : "요청을 올렸어요. 제안이 오면 알려 드릴게요.");
        } catch (e2) {
          err.textContent = errText(e2);
          save.disabled = false; save.textContent = label0;
        }
      }
    },
      el("h3", { text: (editing ? "글 수정 · " : "") + (lend ? "빌려드려요 글" : "빌려주세요 요청") }),
      el("label", { for: "nw-title", text: lend ? "빌려줄 물건" : "필요한 물건" }), title,
      el("label", { for: "nw-cat", text: "종류" }), category,
      el("label", { for: "nw-desc", text: "설명 (선택)" }), description,
      el("div", { class: "two" },
        el("div", {}, el("label", { for: "nw-date", text: lend ? "언제부터 빌려줄 수 있어요?" : "언제 필요해요?" }), needed),
        el("div", {}, el("label", { for: "nw-ret", text: lend ? "언제까지 빌려줄 수 있어요? (선택)" : "언제까지 쓸까요? (선택)" }), ret)),
      el("label", { text: lend ? "빌려줄 장소 (선택)" : "받을 장소 (선택)" }), placeText, placeBtn,
      el("label", { text: "사진 (선택)" }), thumbs, addBtn, file, photoMsg,
      err,
      el("div", { class: "modal-actions" },
        el("button", { class: "btn", type: "button", text: "취소", onclick: () => close(null) }),
        save)));
    setTimeout(() => title.focus(), 0);
  });
}
$("btn-add-want").addEventListener("click", () => { if (ctx) openNewWant("want"); });
$("btn-add-lend").addEventListener("click", () => { if (ctx) openNewWant("lend"); });
$("hero-want").addEventListener("click", () => { if (ctx) openNewWant("want"); });
$("hero-lend").addEventListener("click", () => { if (ctx) openNewWant("lend"); });
$("home-search").addEventListener("input", (e) => { state.q = e.target.value; if (ctx) renderBrowse(); });
$("home-sort").addEventListener("change", (e) => { state.sort = e.target.value; if (ctx) renderBrowse(); });

/* ===== 1:1 채팅 ===== */
// 대화방은 두 종류예요.
//  · 새 방식: 글마다 글쓴이와 관심 있는 사람 한 명이 거래 전부터 대화해요. (chats/{글id}_{상대uid})
//    글쓴이가 대화 안에서 '거래 확정'을 누르면 같은 방에서 거래를 이어 가요.
//  · 예전 방식: 이 기능 전에 수락된 거래의 대화 (wants/{글id}/messages). 그대로 볼 수 있어요.
const chatWatch = new Map(); // 대화방 key → 마지막 메시지를 지켜보는 구독 해제 함수
const chatsReady = () => state.chatsOwn !== null && state.chatsApp !== null;
function allChats() {
  const m = new Map();
  [...(state.chatsOwn || []), ...(state.chatsApp || [])].forEach((c) => m.set(c.id, c));
  return [...m.values()];
}
const findWant = (id) => [state.mine, state.joined, state.wants].map((l) => (l || []).find((w) => w.id === id)).find(Boolean) || null;
const v2Id = (w) => w.id + "_" + w.lenderUid;
const hasV2 = (w) => !!(w && w.lenderUid && allChats().some((c) => c.id === v2Id(w)));
const isLive = (t) => t.status === "pre" || t.status === "matched";

function threadOfChat(c) {
  const me = ctx.user.uid;
  const w = findWant(c.wantId);
  const owner = c.ownerUid === me;
  let status = "closed";
  if (w && w.status === "open") status = "pre";
  else if (w && w.lenderUid === c.applicantUid && ["matched", "done", "cancelled"].includes(w.status)) status = w.status;
  const partnerName = owner
    ? (w && w.lenderUid === c.applicantUid && w.lenderName === GONE_NAME ? GONE_NAME : c.applicantName)
    : (w && w.ownerName === GONE_NAME ? GONE_NAME : c.ownerName);
  return {
    key: c.id, base: ["chats", c.id], v2: true, chat: c, w, wantId: c.wantId,
    title: (w && w.title) || c.title, lend: c.kind === "lend",
    owner, applicantUid: c.applicantUid, partnerUid: owner ? c.applicantUid : c.ownerUid, partnerName,
    partnerLabel: who(owner ? c.applicantUid : c.ownerUid, partnerName), status,
    born: c.createdAt && c.createdAt.toMillis ? c.createdAt.toMillis() : Date.now()
  };
}
function threadOfWant(w) {
  if (hasV2(w)) return threadOfChat(allChats().find((c) => c.id === v2Id(w)));
  const me = ctx.user.uid, owner = w.ownerUid === me;
  const born = w.matchedAt && w.matchedAt.toMillis ? w.matchedAt.toMillis() : w.matchedAt ? Date.now() : millis(w.createdAt);
  return {
    key: w.id, base: ["wants", w.id], v2: false, chat: null, w, wantId: w.id, title: w.title, lend: isLend(w),
    owner, applicantUid: w.lenderUid, partnerUid: owner ? w.lenderUid : w.ownerUid,
    partnerName: owner ? w.lenderName : w.ownerName,
    partnerLabel: owner ? who(w.lenderUid, w.lenderName) : who(w.ownerUid, w.ownerName), status: w.status, born
  };
}
// 거래 상대가 있던 글의 대화: 진행 중·완료·취소(상대 탈퇴 포함) 모두 볼 수 있습니다. 내가 나간 대화는 제외.
const chatable = (w) => !!(w && ctx && chatsReady() && w.lenderUid && ["matched", "done", "cancelled"].includes(w.status)
  && !state.left[hasV2(w) ? v2Id(w) : w.id]);

// '읽은 시각'은 내 기기 시계가 아니라 마지막으로 본 메시지의 서버 시각으로 저장합니다.
// (기기마다 시계가 조금씩 달라도 새 메시지 알림이 빠지지 않아요)
const getRead = (id) => Number(state.reads[id]) || 0;
function setRead(id, ms) {
  // 예전 버전이 기기 시계로 저장한 '너무 늦은' 읽음 시각도 바로잡도록, 확인한 마지막 메시지 시각과 다르면 새로 저장합니다.
  if (!ctx || !ms || ms === getRead(id)) return;
  state.reads[id] = ms;
  setDoc(doc(ctx.db, "chatReads", ctx.user.uid), { r: { [id]: ms } }, { merge: true })
    .catch(() => { /* 저장 못 해도 이 화면에서는 읽음으로 보입니다 */ });
}
const msgMs = (m) => (m && m.createdAt && m.createdAt.toMillis ? m.createdAt.toMillis() : Date.now());
function chatUnreadCount(id) {
  if (!ctx || !state.readsLoaded) return 0;
  const r = getRead(id);
  const list = state.recent[id] || (state.lastMsg[id] ? [state.lastMsg[id]] : []);
  return list.filter((m) => m.senderUid !== ctx.user.uid && msgMs(m) > r).length;
}
const chatUnread = (id) => chatUnreadCount(id) > 0;
const countText = (n) => (n > 30 ? "30+" : String(n)); // 30개까지만 세고, 넘으면 30+
// 대화할 수 있는 방마다 최근 메시지를 지켜봐서, 안 읽은 메시지를 알려 줍니다.
const chatWatchTries = new Map();
function syncChatWatchers() {
  if (!ctx) return;
  const live = new Map(chatItems().filter(isLive).map((t) => [t.key, t.base]));
  chatWatch.forEach((f, id) => { if (!live.has(id)) { f(); chatWatch.delete(id); delete state.lastMsg[id]; delete state.recent[id]; } });
  live.forEach((base, id) => {
    if (chatWatch.has(id)) return;
    const c = ctx;
    const q = query(collection(c.db, ...base, "messages"), orderBy("createdAt", "desc"), limit(31)); // 31개까지 읽어서 30개를 넘는지 알아봅니다
    const tries = (chatWatchTries.get(id) || 0);
    const unsubWatch = onSnapshot(q, (snap) => {
      if (ctx !== c) return;
      chatWatchTries.delete(id);
      const before = chatUnreadCount(id);
      const all = toList(snap);
      const last = all[0] || null;
      const lastBefore = state.lastMsg[id];
      state.recent[id] = all;
      if (last) state.lastMsg[id] = last; else delete state.lastMsg[id];
      if (before !== chatUnreadCount(id) || (last && last !== lastBefore)) { renderMine(); renderOffers(); renderBadges(); }
    }, () => {
      // 방금 만든 대화방이나 수락된 거래는 서버에 반영되기 전에 구독이 거절될 수 있어요. 잠시 뒤 다시 시도합니다.
      if (chatWatch.get(id) === unsubWatch) chatWatch.delete(id);
      chatWatchTries.set(id, tries + 1);
      if (tries < 6) setTimeout(() => { if (ctx === c) syncChatWatchers(); }, 1500 * (tries + 1));
    });
    chatWatch.set(id, unsubWatch);
  });
}
function chatButton(w) {
  const t = threadOfWant(w);
  const unread = chatUnread(t.key);
  return el("button", { class: "btn small" + (unread ? " primary" : ""), type: "button", onclick: () => openChatIn(t) },
    w.status === "matched" ? "채팅하기" : "대화 보기",
    unread ? el("span", { class: "badge", text: "새 메시지" }) : null);
}
const hhmm = (ms) => { const d = new Date(ms); return String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0"); };
const dayKey = (ms) => { const d = new Date(ms); return d.getFullYear() + "." + (d.getMonth() + 1) + "." + d.getDate(); };

// 관심 있는 글에 대화 걸기 (거래 전 채팅)
async function startChat(w) {
  if (!ctx || !w) return;
  const me = ctx.user.uid;
  if (w.ownerUid === me) return;
  if (!chatsReady()) { toast("채팅 목록을 불러오는 중이에요. 잠시 후 다시 눌러 주세요."); return; }
  const id = w.id + "_" + me;
  if (state.left[id]) { toast("이 대화방에서 나갔어요. 다시 들어갈 수 없어요."); return; }
  let c = allChats().find((x) => x.id === id);
  if (!c) {
    if (w.status !== "open") { toast("이미 거래가 확정되었거나 내려간 글이라 대화를 시작할 수 없어요."); return; }
    const data = {
      wantId: w.id, ownerUid: w.ownerUid, ownerName: w.ownerName, applicantUid: me, applicantName: myName(),
      title: w.title, kind: isLend(w) ? "lend" : "want", createdAt: serverTimestamp()
    };
    try { await setDoc(doc(ctx.db, "chats", id), data); } catch (e) { toast(errText(e)); return; }
    c = allChats().find((x) => x.id === id) || { id, ...data, createdAt: null };
  }
  openChatIn(threadOfChat(c));
}
// 글쓴이가 받은 제안에서 그 사람과 대화하기
async function chatWithApplicant(w, uid, name) {
  if (!ctx || !w) return;
  if (!chatsReady()) { toast("채팅 목록을 불러오는 중이에요. 잠시 후 다시 눌러 주세요."); return; }
  const id = w.id + "_" + uid;
  if (state.left[id]) { toast("이 대화방에서 나갔어요. 다시 들어갈 수 없어요."); return; }
  let c = allChats().find((x) => x.id === id);
  if (!c) {
    const data = {
      wantId: w.id, ownerUid: w.ownerUid, ownerName: w.ownerName, applicantUid: uid, applicantName: String(name || "").slice(0, 50),
      title: w.title, kind: isLend(w) ? "lend" : "want", createdAt: serverTimestamp()
    };
    try { await setDoc(doc(ctx.db, "chats", id), data); } catch (e) { toast(errText(e)); return; }
    c = allChats().find((x) => x.id === id) || { id, ...data, createdAt: null };
  }
  openChatIn(threadOfChat(c));
}
// 대화 안에서 거래 확정: 글쓴이가 이 방의 상대와 거래를 시작합니다.
async function confirmInChat(t) {
  const w = t.w;
  if (!ctx || !w || !t.owner || w.status !== "open") return;
  if (t.partnerName === GONE_NAME) { toast("탈퇴한 계정과는 거래를 확정할 수 없어요."); return; }
  const lend = isLend(w);
  const ok = await confirmBox("거래 확정",
    t.partnerLabel + (lend ? " 님에게 빌려주기로 확정할까요?" : " 님에게 빌리기로 확정할까요?")
    + "\n확정하면 다른 분들과의 대화는 볼 수만 있게 되고, 받은 다른 제안은 자동으로 거절돼요.",
    { confirmLabel: "거래 확정" });
  if (!ok || !ctx) return;
  try {
    const { db } = ctx;
    const b = writeBatch(db);
    b.update(doc(db, "wants", w.id), { status: "matched", lenderUid: t.applicantUid, lenderName: t.chat.applicantName, matchedAt: serverTimestamp() });
    (state.offersIn || []).filter((x) => x.wantId === w.id && x.status === "pending")
      .forEach((x) => b.update(doc(db, "offers", x.id), { status: x.lenderUid === t.applicantUid ? "accepted" : "declined" }));
    await b.commit();
    toast("거래를 확정했어요. " + t.partnerLabel + " 님과 물건 전달 방법을 정해 보세요.");
  } catch (e) {
    toast(errText(e));
  }
}

// 대화 화면 하나(메시지 목록 + 입력칸). 채팅 화면에서 씁니다.
function chatThread(t, headBtn) {
  const me = ctx.user.uid;
  const partner = t.partnerLabel;
  let canSend = isLive(t);
  const list = el("div", { class: "chat-list", role: "log", "aria-live": "polite" }, el("p", { class: "muted small", text: "불러오는 중…" }));
  const input = el("textarea", { rows: 2, maxlength: 500, placeholder: "메시지 입력 (Enter로 보내기, Shift+Enter로 줄바꿈)", disabled: !canSend });
  const send = el("button", { class: "btn primary", type: "submit", text: "보내기", disabled: !canSend });
  const err = el("p", { class: "err", role: "alert" });
  let msgs = [];
  let partnerSeen = 0; // 상대가 마지막으로 본 메시지의 서버 시각
  let partnerLeft = false;
  const leftNote = el("p", { class: "warn-line", text: "상대방이 채팅방을 나갔어요. 메시지를 보내도 상대는 볼 수 없어서 입력을 막아 두었어요.", hidden: true });
  const partnerUid = t.partnerUid;
  // 거래 전 대화에서 보여 줄 '거래 확정' 줄
  const bar = el("div", { class: "deal-bar" });
  const drawBar = () => {
    bar.replaceChildren();
    bar.hidden = t.status !== "pre";
    if (t.status !== "pre" || !t.w) return;
    const w = t.w;
    if (t.owner) {
      const offered = (state.offersIn || []).some((o) => o.wantId === w.id && o.status === "pending" && o.lenderUid === t.applicantUid);
      bar.append(
        el("p", { class: "deal-text", text: offered
          ? partner + " 님이 '" + (t.lend ? "빌릴게요" : "빌려드릴게요") + "' 제안을 보냈어요. 이야기가 끝나면 거래를 확정해 주세요."
          : "이야기를 나눠 보고 이 분과 거래하기로 했다면 거래를 확정해 주세요." }),
        el("button", { class: "btn small primary", type: "button", text: t.lend ? "이 분에게 빌려주기 확정" : "이 분에게 빌리기 확정", disabled: partnerLeft, onclick: () => confirmInChat(t) }));
    } else {
      const offered = (state.offersOut || []).some((o) => o.wantId === w.id && o.status === "pending");
      bar.append(
        el("p", { class: "deal-text", text: offered
          ? "제안을 보냈어요. 글쓴이가 거래를 확정하면 거래가 시작돼요."
          : "이야기가 잘 되면 제안을 보내 주세요. 글쓴이가 거래를 확정하면 거래가 시작돼요." }),
        ...(offered ? [] : [el("button", { class: "btn small primary", type: "button", text: t.lend ? "빌릴게요 제안 보내기" : "빌려드릴게요 제안 보내기", onclick: () => sendOffer(w) })]));
    }
  };
  drawBar();
  const render = () => {
    const stick = list.scrollHeight - list.scrollTop - list.clientHeight < 80 || !list.dataset.shown;
    list.dataset.shown = "1";
    list.replaceChildren();
    if (!msgs.length) list.append(el("p", { class: "muted small chat-empty", text: !canSend ? "주고받은 메시지가 없어요." : t.status === "pre" ? "아직 메시지가 없어요. 궁금한 점을 물어보세요." : "아직 메시지가 없어요. 거래할 장소와 시간을 정해 보세요." }));
    let lastDay = "";
    const lastMine = msgs.filter((m) => m.senderUid === me && m.createdAt && m.createdAt.toMillis).pop(); // '읽음'은 내가 보낸 마지막 메시지에만 붙입니다
    msgs.forEach((m) => {
      const ms = msgMs(m);
      const dk = dayKey(ms);
      if (dk !== lastDay) { list.append(el("p", { class: "chat-day", text: dk })); lastDay = dk; }
      const mineMsg = m.senderUid === me;
      list.append(el("div", { class: "msg " + (mineMsg ? "me" : "other") },
        mineMsg ? null : el("span", { class: "msg-name", text: who(m.senderUid, m.senderName) }),
        el("div", { class: "bubble", text: m.text }),
        el("span", { class: "msg-time", text: m.createdAt ? hhmm(ms) + (m === lastMine && partnerSeen >= ms ? " · 읽음" : "") : "전송 중" })));
    });
    if (stick) list.scrollTop = list.scrollHeight;
  };
  const c = ctx;
  // 지금 이 대화를 실제로 보고 있을 때만 읽음으로 칩니다. (다른 탭을 보고 있으면 새 메시지 알림이 떠야 해요)
  const markRead = () => {
    if (document.visibilityState === "hidden") return;
    const seen = msgs.filter((m) => m.createdAt && m.createdAt.toMillis).pop(); // 서버 시각이 확정된 마지막 메시지
    if (seen) { setRead(t.key, msgMs(seen)); writeSeen(msgMs(seen)); }
    renderBadges();
  };
  // 내가 어디까지 봤는지 상대에게 보여 주기 위해 대화방에 저장합니다. (상대 화면의 '읽음' 표시)
  let wroteSeen = 0;
  const writeSeen = (ms) => {
    if (ms <= wroteSeen) return;
    wroteSeen = ms;
    setDoc(doc(c.db, ...t.base, "seen", me), { ms }, { merge: true }).catch(() => { wroteSeen = 0; });
  };
  const unsubSeen = partnerUid ? onSnapshot(doc(c.db, ...t.base, "seen", partnerUid), (snap) => {
    if (ctx !== c) return;
    const v = snap.exists() ? Number(snap.data().ms) || 0 : 0;
    const gone = snap.exists() && snap.data().left === true;
    if (gone !== partnerLeft) {
      partnerLeft = gone;
      canSend = isLive(t) && !partnerLeft;
      input.disabled = !canSend; send.disabled = !canSend;
      leftNote.hidden = !partnerLeft;
      drawBar();
    }
    if (v !== partnerSeen || gone) { partnerSeen = v; render(); }
  }, () => { /* 읽음 표시를 못 불러와도 대화는 쓸 수 있어요 */ }) : () => {};
  const onVisible = () => markRead();
  document.addEventListener("visibilitychange", onVisible);
  const q = query(collection(c.db, ...t.base, "messages"), orderBy("createdAt", "desc"), limit(100));
  let tries = 0, unsub = () => {};
  const listen = () => {
    unsub = onSnapshot(q, (snap) => {
      if (ctx !== c) return;
      msgs = toList(snap).reverse();
      render();
      markRead();
    }, (e) => {
      // 방금 만든 대화방은 서버에 반영되기 전에 거절될 수 있어서 몇 번 다시 시도합니다.
      if (tries++ < 4 && ctx === c) { setTimeout(() => { if (ctx === c && !closed) listen(); }, 1000 * tries); return; }
      list.replaceChildren(el("p", { class: "err", text: errText(e) }));
    });
  };
  let closed = false;
  listen();

  const form = el("form", {
    class: "chat-form",
    onsubmit: async (e) => {
      e.preventDefault();
      const text = input.value.trim();
      if (!text || !canSend || !ctx) return;
      err.textContent = "";
      input.value = "";
      try {
        await addDoc(collection(ctx.db, ...t.base, "messages"), {
          senderUid: me,
          senderName: myName(),
          text,
          createdAt: serverTimestamp()
        });
      } catch (e2) {
        input.value = text;
        err.textContent = errText(e2);
      }
      input.focus();
    }
  }, input, send);
  input.addEventListener("keydown", (e) => {
    if (e.key === "Enter" && !e.shiftKey && !e.isComposing) { e.preventDefault(); form.requestSubmit(); }
  });
  // 채팅방 나가기: 내 목록에서만 사라지고, 상대방의 채팅방은 그대로 남습니다.
  const leave = async () => {
    const ok = await confirmBox("채팅방 나가기",
      "「" + t.title + "」 대화에서 나갈까요? 내 채팅 목록에서 사라지고 다시 들어올 수 없어요. 상대방에게는 대화가 그대로 남고, 상대방은 내가 나간 것을 알게 돼요.",
      { confirmLabel: "나가기", danger: true });
    if (!ok || !ctx || ctx !== c) return;
    const ms = Math.max(getRead(t.key), 1);
    try {
      const b = writeBatch(c.db);
      b.set(doc(c.db, "chatReads", me), { left: { [t.key]: Date.now() } }, { merge: true });
      b.set(doc(c.db, ...t.base, "seen", me), { ms, left: true }, { merge: true });
      await b.commit();
    } catch (e) { toast(errText(e)); return; }
    state.left[t.key] = Date.now();
    toast("채팅방에서 나갔어요.");
    headBtn.onclick();
    syncChatWatchers(); renderMine(); renderOffers(); renderBadges();
  };
  const w = t.w;
  const noteText = t.status === "pre"
    ? (t.owner ? "아직 거래 전이에요. 궁금한 점을 이야기해 보고 거래를 확정해 주세요." : "아직 거래 전이에요. 궁금한 점을 물어보세요.") + " 전화번호 같은 개인정보는 꼭 필요할 때만 알려 주세요."
    : t.status === "matched" ? "장소와 시간을 정해 보세요. 전화번호 같은 개인정보는 꼭 필요할 때만 알려 주세요."
    : t.status === "cancelled" ? "거래가 취소되어 대화를 볼 수만 있어요."
    : t.status === "done" ? "거래가 끝나서 대화를 볼 수만 있어요."
    : w && w.status !== "open" && w.status !== "cancelled" ? "다른 분과 거래가 확정되어 대화를 볼 수만 있어요."
    : "글이 내려갔거나 다른 분과 거래가 확정되어 대화를 볼 수만 있어요.";
  const nodes = [
    el("div", { class: "cp-head" },
      el("button", { class: "btn small", type: "button", text: headBtn.text, onclick: headBtn.onclick }),
      el("h3", { text: partner + " 님" }),
      el("button", { class: "btn small", type: "button", text: "나가기", style: "margin-left:auto", onclick: leave })),
    el("p", { class: "muted small" },
      el("span", { class: "ktag " + (t.lend ? "lend" : "want"), text: t.lend ? "빌려드려요" : "빌려주세요" }),
      "「" + t.title + "」 · " + noteText),
    leftNote,
    ...(w && hasPlace(w) ? [el("p", { class: "muted small", text: placeLine(w) })] : []),
    bar,
    list, err, form];
  return {
    nodes,
    update: drawBar,
    focus: () => { if (canSend) input.focus(); },
    destroy: () => { closed = true; document.removeEventListener("visibilitychange", onVisible); try { unsub(); unsubSeen(); } catch (e) { /* 무시 */ } }
  };
}

// 대화방 목록: 대화할 수 있는 방(거래 전·진행 중)이 위, 그 안에서는 최근 대화 순.
// 새 메시지가 없으면 대화방이 만들어진 순서대로, 메시지가 오가면 그 방이 맨 위로 옵니다.
function chatItems() {
  if (!ctx || !chatsReady()) return [];
  const items = [];
  const seenW = new Set();
  [...(state.mine || []), ...(state.joined || [])].forEach((w) => {
    if (seenW.has(w.id)) return;
    seenW.add(w.id);
    if (w.lenderUid && ["matched", "done", "cancelled"].includes(w.status) && !hasV2(w) && !state.left[w.id]) items.push(threadOfWant(w));
  });
  allChats().forEach((c) => { if (!state.left[c.id]) items.push(threadOfChat(c)); });
  const active = (t) => Math.max(t.born, state.lastMsg[t.key] ? msgMs(state.lastMsg[t.key]) : 0);
  return items.sort((a, b) => isLive(b) - isLive(a) || active(b) - active(a));
}
const STATUS_TAG = { pre: " · 거래 전", done: " · 완료", cancelled: " · 취소", closed: " · 종료" };

// 채팅칸: 목록을 보여 주고, 하나를 누르면 그 자리에서 대화합니다.
const chatPanels = [];
function mountChatPanel(host) {
  let sel = null, selStatus = "", thread = null;
  const fadeIn = () => { host.classList.remove("fade-in"); void host.offsetWidth; host.classList.add("fade-in"); };
  const close = () => { if (thread) { thread.destroy(); thread = null; } sel = null; };
  const open = (t) => {
    close();
    sel = t.key; selStatus = t.status;
    thread = chatThread(t, { text: "← 목록", onclick: () => { close(); draw(); fadeIn(); } });
    host.replaceChildren(el("div", { class: "cp-thread" }, ...thread.nodes));
    fadeIn();
    thread.focus();
  };
  const draw = () => {
    if (!ctx || sel) return;
    const me = ctx.user.uid;
    const items = chatItems();
    const total = items.reduce((n, t) => n + chatUnreadCount(t.key), 0);
    host.replaceChildren(
      el("div", { class: "cp-head" }, el("h3", { text: "채팅" }), total ? el("span", { class: "badge", text: countText(total) }) : null),
      ...(!chatsReady() ? [emptyText("불러오는 중…")] : items.length ? [el("div", { class: "cp-items" }, ...items.map((t) => {
        const n = chatUnreadCount(t.key);
        const lm = state.lastMsg[t.key];
        return el("button", { class: "cp-item" + (n ? " unread" : ""), type: "button", onclick: () => open(t) },
          el("span", { class: "cp-name" }, t.partnerLabel,
            STATUS_TAG[t.status] ? el("span", { class: "muted small", text: STATUS_TAG[t.status] }) : null,
            n ? el("span", { class: "badge", text: countText(n) }) : null),
          el("span", { class: "cp-title", text: t.title }),
          lm ? el("span", { class: "cp-last", text: (lm.senderUid === me ? "나: " : "") + lm.text }) : null);
      }))] : [emptyText("아직 대화가 없어요. '둘러보기'에서 글을 열고 '채팅하기'를 누르면 글쓴이와 거래 전에 대화할 수 있어요.")]));
  };
  const panel = {
    open,
    refresh() {
      if (!ctx) return;
      if (sel) {
        const t = chatItems().find((x) => x.key === sel);
        if (!t) { if (chatsReady()) { close(); draw(); fadeIn(); } return; }
        if (t.status !== selStatus) open(t); // 거래가 확정되거나 끝나면 화면을 새로 그려요
        else if (thread) thread.update();
        return;
      }
      draw();
    },
    reset() { close(); host.replaceChildren(); },
    leave() { if (sel) { close(); host.replaceChildren(); } } // 채팅 화면을 떠나면 대화 구독도 끊어서, 그 뒤에 온 메시지는 '새 메시지'로 알려요
  };
  chatPanels.push(panel);
  return panel;
}
const panePanel = mountChatPanel($("chat-pane"));
// '채팅하기' 버튼: 채팅 화면으로 넘어가서 그 대화를 엽니다. (글을 넘기면 그 글의 거래 대화를 엽니다)
function openChatIn(x) {
  if (!ctx || !x) return;
  const t = x.base ? x : threadOfWant(x);
  go({ tab: "chat", set: "menu" });
  panePanel.open(t);
}
$("chat-fab").addEventListener("click", () => { if (ctx) go({ tab: "chat", set: "menu" }); });
// 왼쪽 위 BILIM 로고: 둘러보기(메인 화면)로 갑니다
$("brand-home").addEventListener("click", () => { if (ctx) go({ tab: "browse", set: "menu" }); });

/* ===== 알림함: 새 제안 · 수락 · 취소 요청을 한곳에 ===== */
// 따로 알림을 저장하지 않고 지금 상태에서 만듭니다. 처리해야 하는 알림은 처리할 때까지 남고,
// 수락 알림은 한 번 보면 '읽음'이 되어 계속 남아 있다가, 읽은 것 중에서 내가 골라 지울 수 있어요.
function notiItems() {
  if (!ctx) return [];
  const items = [];
  (state.joined || []).filter((w) => w.status === "matched" && w.cancelAsk === "asked")
    .forEach((w) => items.push({ key: "ask_" + w.id, type: "ask", act: true, ms: 0, w }));
  (state.offersIn || []).filter((o) => o.status === "pending")
    .forEach((o) => items.push({ key: "offer_" + o.id, type: "offer", act: true, ms: millis(o.createdAt), o }));
  const joined = new Map((state.joined || []).map((w) => [w.id, w]));
  (state.offersOut || []).filter((o) => o.status === "accepted" && !state.notiDel["acc_" + o.id])
    .forEach((o) => items.push({ key: "acc_" + o.id, type: "acc", act: false, ms: millis(o.createdAt), o, w: joined.get(o.wantId) || null }));
  const rank = { ask: 0, offer: 1, acc: 2 };
  return items.sort((a, b) => rank[a.type] - rank[b.type] || b.ms - a.ms).slice(0, 100);
}
const notiUnread = (it) => it.act || !state.noti[it.key];
function markNotiRead(items) {
  const add = {};
  items.filter((it) => !it.act && !state.noti[it.key]).forEach((it) => { add[it.key] = true; });
  if (!Object.keys(add).length || !ctx) return;
  Object.assign(state.noti, add);
  setDoc(doc(ctx.db, "chatReads", ctx.user.uid), { n: add }, { merge: true }).catch(() => { /* 저장 못 해도 이 화면에서는 읽음으로 보입니다 */ });
  renderBadges();
}
function deleteNotis(keys) {
  if (!keys.length || !ctx) return;
  const add = {};
  keys.forEach((k) => { add[k] = true; });
  Object.assign(state.notiDel, add);
  setDoc(doc(ctx.db, "chatReads", ctx.user.uid), { d: add }, { merge: true }).catch(() => { toast("알림을 지우지 못했어요. 보안 규칙이 배포됐는지 확인해 주세요."); });
  renderBadges();
}
const shortDate = (ms) => { const d = new Date(ms); return (d.getMonth() + 1) + "/" + d.getDate(); };
async function openInbox() {
  if (!ctx) return;
  const newKeys = new Set(notiItems().filter(notiUnread).map((it) => it.key)); // 이번에 처음 보는 알림은 강조만 하고, 지울 수 있는 건 이미 읽은 알림
  const sel = new Set();
  let after = null; // 창이 닫히고 history.back()이 끝난 뒤에 이동합니다
  await openDialog((dlg, close) => {
    dlg.classList.add("wide");
    const box = el("div", { class: "noti-list" });
    const tools = el("div", { class: "noti-tools" });
    const deletable = (it) => !it.act && !newKeys.has(it.key);
    const draw = () => {
      const items = notiItems();
      const keys = new Set(items.map((it) => it.key));
      [...sel].forEach((k) => { if (!keys.has(k)) sel.delete(k); });
      const rows = items.map((it) => {
        const goto = (tab) => { after = () => go({ tab, set: "menu" }); close(null); };
        const when = it.ms ? el("span", { class: "muted small", text: shortDate(it.ms) }) : null;
        if (it.type === "ask") {
          const w = it.w;
          return el("div", { class: "noti-item act" },
            el("p", { class: "noti-text" }, el("strong", { text: who(w.ownerUid, w.ownerName) + " 님" }), "이 「" + w.title + "」 거래의 " + (isLend(w) ? "글 내리기" : "취소") + "를 요청했어요. 동의하면 거래가 끝나요."),
            el("div", { class: "noti-actions" },
              el("button", { class: "btn small", type: "button", text: "거절", onclick: async () => { await answerCancel(w, false); draw(); } }),
              el("button", { class: "btn small primary", type: "button", text: "동의", onclick: async () => { await answerCancel(w, true); draw(); } })));
        }
        if (it.type === "offer") {
          const o = it.o;
          const lend = o.wantKind === "lend";
          return el("div", { class: "noti-item act" },
            el("p", { class: "noti-text" }, el("strong", { text: who(o.lenderUid, o.lenderName) + " 님" }), "이 「" + o.wantTitle + "」에 " + (lend ? "빌릴게요" : "빌려드릴게요") + " 제안을 보냈어요. ", when),
            o.message ? el("p", { class: "muted small clip", text: "“" + o.message + "”" }) : null,
            el("div", { class: "noti-actions" }, el("button", { class: "btn small primary", type: "button", text: "내 글에서 확인", onclick: () => goto("mine") })));
        }
        const o = it.o, w = it.w;
        const ended = w && w.status !== "matched";
        const check = deletable(it)
          ? el("input", { type: "checkbox", class: "noti-check", "aria-label": "「" + o.wantTitle + "」 알림 선택", checked: sel.has(it.key), onchange: (e) => { if (e.target.checked) sel.add(it.key); else sel.delete(it.key); drawTools(); } })
          : null;
        const who2 = w ? [el("strong", { text: who(w.ownerUid, w.ownerName) + " 님" }), "이 「" + o.wantTitle + "」 " + (isLend(w) ? "빌리는 것" : "제안") + "을 수락했어요. "] : ["「" + o.wantTitle + "」 제안이 수락됐어요. "];
        return el("div", { class: "noti-item" + (newKeys.has(it.key) ? " new" : "") },
          el("div", { class: "noti-row" }, check, el("p", { class: "noti-text" }, ...who2, when, ended ? el("span", { class: "muted small", text: w.status === "done" ? " · 거래 완료" : " · 취소됨" }) : null)),
          el("div", { class: "noti-actions" }, w && chatable(w) ? el("button", { class: "btn small primary", type: "button", text: ended ? "대화 보기" : "채팅하기", onclick: () => { after = () => openChatIn(w); close(null); } }) : null));
      });
      box.replaceChildren(...(rows.length ? rows : [emptyText("알림이 없어요. 제안이 오거나 수락되면 여기에 모여요.")]));
      drawTools(items);
    };
    const drawTools = (items = notiItems()) => {
      const del = items.filter(deletable);
      if (!del.length) { tools.replaceChildren(); return; }
      const all = del.every((it) => sel.has(it.key));
      tools.replaceChildren(
        el("button", { class: "btn small", type: "button", text: all ? "선택 해제" : "읽은 알림 모두 선택", onclick: () => { if (all) sel.clear(); else del.forEach((it) => sel.add(it.key)); draw(); } }),
        el("button", { class: "btn small danger", type: "button", text: "선택 삭제" + (sel.size ? " (" + sel.size + ")" : ""), disabled: sel.size === 0, onclick: () => { deleteNotis([...sel]); sel.clear(); draw(); } }));
    };
    draw();
    dlg.append(
      el("h3", { text: "알림함" }),
      el("p", { class: "muted small", text: "새 제안, 수락, 취소 요청을 한곳에서 확인하세요. 처리가 필요한 알림은 처리하면 사라지고, 읽은 알림은 골라서 지울 수 있어요." }),
      tools, box,
      el("div", { class: "modal-actions" }, el("button", { class: "btn", type: "button", text: "닫기", onclick: () => close(null) })));
    markNotiRead(notiItems());
  });
  await backWait;
  if (after && ctx) after();
}
$("btn-noti").addEventListener("click", openInbox);

/* ===== 랭킹: 빌려준 횟수 ===== */
const RANK_LIMIT = 100;
let rankUnsub = null;
let rankAnimate = false;
function addRank(uid, wantId, name, cur) {
  const w = { ...((cur && cur.w) || {}), [wantId]: true };
  return setDoc(doc(ctx.db, "lendRanks", uid), { name, count: Object.keys(w).length, w, updatedAt: serverTimestamp() });
}
// 내가 빌려준 거래 중 랭킹에 아직 안 들어간 것을 하나씩 채웁니다. (관리자가 준 점수는 세지 않아요)
async function syncMyRank() {
  if (!ctx || state.events === null || state.myRank === undefined || state.rankBusy) return;
  const have = (state.myRank && state.myRank.w) || {};
  const e = state.events.find((v) => !("points" in v) && v.requesterUid !== "admin" && !have[v.id] && !state.rankTried.has(v.id));
  if (!e) return;
  state.rankTried.add(e.id);
  state.rankBusy = true;
  try { await addRank(ctx.user.uid, e.id, e.lenderName, state.myRank); } catch (err) { /* 다음에 다시 */ }
  state.rankBusy = false;
  syncMyRank();
}
function openRank() {
  if (!ctx || rankUnsub) return;
  rankAnimate = true;
  renderRank();
  rankUnsub = onSnapshot(query(collection(ctx.db, "lendRanks"), orderBy("count", "desc"), limit(RANK_LIMIT)), (snap) => {
    state.ranks = toList(snap).filter((r) => (r.count || 0) > 0);
    renderRank();
  }, () => { state.ranks = []; renderRank(); toast("랭킹을 불러오지 못했어요."); });
}
function closeRank() {
  if (rankUnsub) { try { rankUnsub(); } catch (e) { /* 무시 */ } rankUnsub = null; }
}
function renderRank() {
  const list = $("rank-list"), me = $("rank-me");
  if (!list || !ctx) return;
  if (state.ranks === null) { list.replaceChildren(emptyText("불러오는 중…")); me.replaceChildren(); return; }
  const ms = (t) => (t && t.toMillis ? t.toMillis() : 0);
  const rows = state.ranks.slice().sort((a, b) => b.count - a.count || ms(a.updatedAt) - ms(b.updatedAt));
  // 같은 횟수는 같은 순위 (1, 1, 3 …)
  let place = 0;
  rows.forEach((r, i) => { if (i === 0 || r.count !== rows[i - 1].count) place = i + 1; r.place = place; });
  const uid = ctx.user.uid;
  const mine = rows.find((r) => r.id === uid);
  const myCount = (state.myRank && state.myRank.count) || 0;
  me.replaceChildren(el("div", { class: "rank-me-box" + (rankAnimate ? " fade-in" : "") },
    el("span", { class: "muted", text: "내 순위" }),
    el("strong", { text: mine ? mine.place + "위" : myCount ? RANK_LIMIT + "위 밖" : "-" }),
    el("span", { text: myCount ? "빌려준 횟수 " + myCount + "회" : "아직 빌려준 기록이 없어요. 거래를 완료하면 랭킹에 올라가요." })));
  if (!rows.length) { list.replaceChildren(emptyText("아직 랭킹에 오른 사람이 없어요. 처음으로 빌려주고 1위가 되어 보세요!")); rankAnimate = false; return; }
  list.replaceChildren(el("ol", { class: "rank-ol" }, ...rows.map((r, i) => el("li", {
    class: "rank-row" + (r.id === uid ? " me" : "") + (r.place <= 3 ? " top top" + r.place : "") + (rankAnimate ? " rank-in" : ""),
    style: rankAnimate ? "animation-delay:" + Math.min(i, 12) * 40 + "ms" : ""
  },
    el("span", { class: "rank-no", text: String(r.place) }),
    el("span", { class: "rank-name", text: who(r.id, r.name || "이름 없음") + (r.id === uid ? " (나)" : "") }),
    el("span", { class: "rank-cnt", text: r.count + "회" })))));
  rankAnimate = false;
}

/* ===== 제안 / 수락 / 완료 ===== */
async function sendOffer(w) {
  const lend = isLend(w);
  const message = await promptBox(lend ? "빌릴게요" : "빌려드릴게요", {
    description: lend ? "글쓴이께 전할 메시지를 적어 주세요. (선택)" : "요청한 분께 전할 메시지를 적어 주세요. (선택)",
    placeholder: lend ? "예: 수요일 오후에 받으러 갈게요" : "예: 학생회관 앞에서 전해 드릴게요",
    maxlength: 200,
    multiline: true,
    confirmLabel: "제안 보내기"
  });
  if (message === null || !ctx) return;
  const { db, user } = ctx;
  try {
    if (w.ownerUid === user.uid) throw new AppError("내 글에는 제안할 수 없어요.");
    if ((state.offersOut || []).some((o) => o.wantId === w.id && (o.status === "pending" || o.status === "accepted"))) {
      throw new AppError("이미 이 요청에 제안했어요. 답을 기다려 주세요.");
    }
    await addDoc(collection(db, "offers"), {
      wantId: w.id,
      wantTitle: w.title,
      wantKind: lend ? "lend" : "want",
      wantOwnerUid: w.ownerUid,
      lenderUid: user.uid,
      lenderName: myName(),
      message: message.trim(),
      status: "pending",
      createdAt: serverTimestamp()
    });
    toast("제안을 보냈어요. 수락되면 '내 제안'에서 알 수 있어요.");
  } catch (e) {
    toast(errText(e));
  }
}

async function acceptOffer(o, w) {
  const ok = await confirmBox("제안 수락", who(o.lenderUid, o.lenderName) + (isLend(w) ? " 님이 빌리는 것을 수락할까요?" : " 님의 제안을 수락할까요?") + "\n다른 제안은 자동으로 거절돼요.", { confirmLabel: "수락" });
  if (!ok || !ctx) return;
  try {
    const { db } = ctx;
    const batch = writeBatch(db);
    batch.update(doc(db, "offers", o.id), { status: "accepted" });
    batch.update(doc(db, "wants", w.id), { status: "matched", lenderUid: o.lenderUid, lenderName: o.lenderName, matchedAt: serverTimestamp() });
    // 이 사람과의 대화방이 아직 없으면 만들어서, 거래 대화를 그 방에서 이어 가요.
    const cid = w.id + "_" + o.lenderUid;
    if (chatsReady() && !allChats().some((c) => c.id === cid)) {
      batch.set(doc(db, "chats", cid), {
        wantId: w.id, ownerUid: w.ownerUid, ownerName: w.ownerName, applicantUid: o.lenderUid, applicantName: o.lenderName,
        title: w.title, kind: isLend(w) ? "lend" : "want", createdAt: serverTimestamp()
      });
    }
    (state.offersIn || []).filter((x) => x.wantId === w.id && x.id !== o.id && x.status === "pending")
      .forEach((x) => batch.update(doc(db, "offers", x.id), { status: "declined" }));
    await batch.commit();
    toast("수락했어요. " + who(o.lenderUid, o.lenderName) + " 님과 물건 전달 방법을 정해 보세요.");
  } catch (e) {
    toast(errText(e));
  }
}

async function declineOffer(o) {
  try { await updateDoc(doc(ctx.db, "offers", o.id), { status: "declined" }); }
  catch (e) { toast(errText(e)); }
}

async function deleteOffer(o) {
  const ok = await confirmBox("제안 삭제", "\"" + o.wantTitle + "\" 제안 기록을 삭제할까요?", { confirmLabel: "삭제", danger: true });
  if (!ok || !ctx) return;
  try { await deleteDoc(doc(ctx.db, "offers", o.id)); toast("삭제했어요."); }
  catch (e) { toast(errText(e)); }
}
// 철회했거나 거절된 제안을 한꺼번에 지웁니다
async function clearFinishedOffers(list) {
  if (!list.length) return;
  const ok = await confirmBox("지난 제안 지우기", "철회하거나 거절된 제안 " + list.length + "건을 모두 삭제할까요?", { confirmLabel: "모두 삭제", danger: true });
  if (!ok || !ctx) return;
  try {
    const { db } = ctx;
    for (let i = 0; i < list.length; i += 400) {
      const batch = writeBatch(db);
      list.slice(i, i + 400).forEach((x) => batch.delete(doc(db, "offers", x.id)));
      await batch.commit();
    }
    toast("지웠어요.");
  } catch (e) {
    toast(errText(e));
  }
}
async function withdrawOffer(o) {
  try { await updateDoc(doc(ctx.db, "offers", o.id), { status: "withdrawn" }); }
  catch (e) { toast(errText(e)); }
}

// 거래 완료: "빌려주세요"는 요청한 사람이, "빌려드려요"는 빌린 사람이 누릅니다. 빌려준 사람에게 마일리지 1점이 쌓입니다.
async function completeWant(w) {
  const lend = isLend(w);
  const lenderUid = lend ? w.ownerUid : w.lenderUid;
  const lenderName = lend ? w.ownerName : w.lenderName;
  const ok = await confirmBox("거래 완료",
    "물건을 잘 빌리고 돌려줬나요?\n완료하면 " + who(lenderUid, lenderName) + " 님에게 마일리지 1점이 쌓이고, 되돌릴 수 없어요.",
    { confirmLabel: "거래 완료" });
  if (!ok || !ctx) return;
  try {
    const { db, user } = ctx;
    const batch = writeBatch(db);
    batch.update(doc(db, "wants", w.id), { status: "done" });
    batch.set(doc(db, "mileageEvents", w.id), {
      lenderUid,
      lenderName,
      requesterUid: user.uid,
      wantTitle: w.title,
      createdAt: serverTimestamp()
    });
    await batch.commit();
    toast("거래가 완료됐어요. " + who(lenderUid, lenderName) + " 님께 마일리지 1점이 쌓였어요!");
    // 랭킹에도 바로 한 번 더해 둡니다. 실패해도 빌려준 사람이 앱을 열면 다시 채워져요.
    try {
      const snap = await getDoc(doc(db, "lendRanks", lenderUid));
      await addRank(lenderUid, w.id, lenderName, snap.exists() ? snap.data() : null);
    } catch (e) { /* 무시 */ }
  } catch (e) {
    toast(errText(e));
  }
}

// 거래 중인 글은 거래 상대가 동의해야 취소할 수 있어요. 글쓴이는 '동의 요청'만 보낼 수 있습니다.
async function askCancel(w, ask) {
  try {
    await updateDoc(doc(ctx.db, "wants", w.id), { cancelAsk: ask ? "asked" : "" });
    toast(ask ? who(w.lenderUid, w.lenderName) + " 님께 동의를 요청했어요." : "취소 요청을 거두었어요.");
  } catch (e) { toast(errText(e)); }
}
async function answerCancel(w, agree) {
  const lend = isLend(w);
  const ok = await confirmBox(agree ? "취소에 동의" : "취소 거절",
    agree ? "\"" + w.title + "\" " + (lend ? "글 내리기" : "요청 취소") + "에 동의할까요? 동의하면 거래가 끝나고 되돌릴 수 없어요."
          : "\"" + w.title + "\" 거래를 계속하기로 하고 거절할까요?",
    { confirmLabel: agree ? "동의" : "거절", danger: agree });
  if (!ok || !ctx) return;
  try {
    await updateDoc(doc(ctx.db, "wants", w.id), agree ? { status: "cancelled", cancelAsk: "agreed" } : { cancelAsk: "refused" });
    toast(agree ? "동의했어요. 거래가 취소됐어요." : "거절했어요. 거래가 계속돼요.");
  } catch (e) { toast(errText(e)); }
}
async function cancelWant(w) {
  const lend = isLend(w);
  if (w.status === "matched") {
    const ok = await confirmBox(lend ? "글 내리기 요청" : "취소 요청",
      "\"" + w.title + "\" 거래는 " + who(w.lenderUid, w.lenderName) + " 님이 동의해야 " + (lend ? "내릴" : "취소할") + " 수 있어요. 동의를 요청할까요?",
      { confirmLabel: "동의 요청" });
    if (ok && ctx) await askCancel(w, true);
    return;
  }
  const ok = await confirmBox(lend ? "글 내리기" : "요청 취소", "\"" + w.title + "\" " + (lend ? "글을 내릴까요?" : "요청을 취소할까요?"), { confirmLabel: lend ? "글 내리기" : "요청 취소", danger: true });
  if (!ok || !ctx) return;
  try {
    const { db } = ctx;
    const batch = writeBatch(db);
    batch.update(doc(db, "wants", w.id), { status: "cancelled" });
    (state.offersIn || []).filter((x) => x.wantId === w.id && x.status === "pending")
      .forEach((x) => batch.update(doc(db, "offers", x.id), { status: "declined" }));
    await batch.commit();
    toast("취소했어요.");
  } catch (e) {
    toast(errText(e));
  }
}

// 글을 지울 때 그 글의 채팅 메시지도 함께 지웁니다 (글쓴이만 지울 수 있어요)
async function deleteChatMessages(db, wantId, base = ["wants", wantId]) {
  const snap = await getDocs(collection(db, ...base, "messages"));
  const docs = snap.docs.slice();
  try { (await getDocs(collection(db, ...base, "seen"))).forEach((d) => docs.push(d)); } catch (e) { /* 무시 */ }
  for (let i = 0; i < docs.length; i += 400) {
    const b = writeBatch(db);
    docs.slice(i, i + 400).forEach((d) => b.delete(d.ref));
    await b.commit();
  }
}
async function deleteWant(w) {
  const ok = await confirmBox(isLend(w) ? "글 삭제" : "요청 삭제", "\"" + w.title + "\" 기록을 삭제할까요?", { confirmLabel: "삭제", danger: true });
  if (!ok || !ctx) return;
  try {
    const { db } = ctx;
    const batch = writeBatch(db);
    if (w.lenderUid) await deleteChatMessages(db, w.id);
    // 이 글로 열렸던 대화방도 함께 지웁니다
    for (const c of (state.chatsOwn || []).filter((x) => x.wantId === w.id)) {
      await deleteChatMessages(db, w.id, ["chats", c.id]);
      batch.delete(doc(db, "chats", c.id));
    }
    batch.delete(doc(db, "wants", w.id));
    if (w.photoCount > 0) batch.delete(doc(db, "wantPhotos", w.id));
    (state.offersIn || []).filter((x) => x.wantId === w.id).forEach((x) => batch.delete(doc(db, "offers", x.id)));
    await batch.commit();
    toast("삭제했어요.");
  } catch (e) {
    toast(errText(e));
  }
}

/* ===== 내 정보 ===== */
const PW_MESSAGES = (m) => !m ? "새 비밀번호를 입력하세요."
  : m.length < 8 ? "새 비밀번호는 8자 이상이어야 합니다."
  : !(/[a-zA-Z]/.test(m) && /\d/.test(m)) ? "영문과 숫자를 모두 포함하세요." : "";

$("btn-change-pw").addEventListener("click", () => {
  if (!ctx) return;
  openDialog((dlg, close) => {
    const cur = el("input", { type: "password", id: "cp-cur", autocomplete: "current-password" });
    const nw = el("input", { type: "password", id: "cp-new", autocomplete: "new-password" });
    const nw2 = el("input", { type: "password", id: "cp-new2", autocomplete: "new-password" });
    const err = el("p", { class: "err", role: "alert" });
    const save = el("button", { class: "btn primary", type: "submit", text: "변경하기" });
    dlg.append(el("form", {
      novalidate: true,
      onsubmit: async (e) => {
        e.preventDefault();
        err.textContent = "";
        const msg = !cur.value ? "현재 비밀번호를 입력하세요."
          : PW_MESSAGES(nw.value)
          || (nw.value === cur.value ? "현재 비밀번호와 다른 비밀번호를 정해 주세요."
          : (nw.value !== nw2.value ? "새 비밀번호가 서로 일치하지 않습니다." : ""));
        if (msg) { err.textContent = msg; return; }
        save.disabled = true; save.textContent = "변경하는 중…";
        try {
          const user = ctx.auth.currentUser;
          await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, cur.value));
          await updatePassword(user, nw.value);
          close(true);
          toast("비밀번호를 바꿨어요. 다음 로그인부터 새 비밀번호를 쓰세요.");
        } catch (e2) {
          const c = e2 && e2.code;
          err.textContent = c === "auth/invalid-credential" || c === "auth/wrong-password" ? "현재 비밀번호가 올바르지 않습니다."
            : c === "auth/weak-password" ? "비밀번호가 너무 약합니다. 8자 이상, 영문과 숫자를 포함해 주세요."
            : c === "auth/too-many-requests" ? "시도가 너무 많습니다. 잠시 후 다시 시도해 주세요."
            : errText(e2);
          save.disabled = false; save.textContent = "변경하기";
        }
      }
    },
      el("h3", { text: "비밀번호 변경" }),
      el("label", { for: "cp-cur", text: "현재 비밀번호" }), cur,
      el("label", { for: "cp-new", text: "새 비밀번호 (8자 이상, 영문+숫자)" }), nw,
      el("label", { for: "cp-new2", text: "새 비밀번호 확인" }), nw2,
      err,
      el("div", { class: "modal-actions" },
        el("button", { class: "btn", type: "button", text: "취소", onclick: () => close(null) }),
        save)));
    setTimeout(() => cur.focus(), 0);
  });
});

$("btn-logout").addEventListener("click", async () => {
  if (!ctx) return;
  if (await confirmBox("로그아웃", "로그아웃할까요?", { confirmLabel: "로그아웃" })) {
    try { await signOut(ctx.auth); } catch (e) { toast(errText(e)); }
  }
});

$("btn-delete-account").addEventListener("click", async () => {
  if (!ctx) return;
  const ok = await confirmBox("회원 탈퇴",
    "내 계정과 올린 요청·사진, 제안, 마일리지가 삭제되고 되돌릴 수 없어요.\n단, 거래 상대가 있었던 거래의 채팅은 상대방이 볼 수 있게 남고 내 이름은 '탈퇴한 계정'으로 바뀌어요.\n법적 분쟁에 대비해 학번·이름·이메일·가입일은 탈퇴일부터 약 2주간 따로 보관한 뒤 삭제돼요. 계속할까요?",
    { confirmLabel: "계속", danger: true });
  if (!ok || !ctx) return;
  const password = await promptBox("비밀번호 확인", {
    description: "본인 확인을 위해 비밀번호를 입력해 주세요.",
    placeholder: "비밀번호", password: true, confirmLabel: "탈퇴하기", danger: true
  });
  if (!password || !ctx) return;

  const { auth, db } = ctx;
  const user = auth.currentUser;
  toast("탈퇴를 처리하는 중이에요…");
  let dataWiped = false;
  try {
    try {
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
    } catch (e) {
      if (e.code === "auth/invalid-credential" || e.code === "auth/wrong-password") throw new AppError("비밀번호가 올바르지 않습니다.");
      if (e.code === "auth/too-many-requests") throw new AppError("시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.");
      throw e;
    }
    stopListening(); // 지우는 동안 화면이 오류를 내지 않도록 구독을 먼저 끊습니다.
    const uid = user.uid;
    const profile = await getDoc(doc(db, "users", uid));
    const pdata = profile.exists() ? profile.data() : {};
    const studentId = pdata.studentId || null;

    // 한 번에 보낼 수 있는 쓰기는 500개까지라서, 개수가 많아질 수 있는 것(채팅 이름 바꾸기·제안·마일리지·사진)은
    // 먼저 나눠서 처리하고, 계정 삭제와 함께 처리해야 하는 글 정리만 마지막 한 번에 합니다.
    const pre = []; // { kind: "delete" | "update", ref, data }
    const renameMine = async (wantId) => {
      try {
        const mine = await getDocs(query(collection(db, "wants", wantId, "messages"), where("senderUid", "==", uid)));
        mine.forEach((m) => pre.push({ kind: "update", ref: m.ref, data: { senderName: GONE_NAME } }));
      } catch (e) { /* 이름을 못 바꿔도 탈퇴는 계속합니다 */ }
    };
    const batch = writeBatch(db); // 마지막 한 번에 처리: 글 정리 + 탈퇴 기록 + 계정 정보 삭제
    const wants = await getDocs(query(collection(db, "wants"), where("ownerUid", "==", uid)));
    for (const d of wants.docs) {
      const x = d.data();
      if ((x.photoCount || 0) > 0) pre.push({ kind: "delete", ref: doc(db, "wantPhotos", d.id) });
      if (x.lenderUid) { // 거래 상대가 있던 글은 지우지 않고 이름만 바꿔 둡니다 (진행 중이면 취소 처리)
        batch.update(d.ref, x.status === "matched" ? { ownerName: GONE_NAME, status: "cancelled" } : { ownerName: GONE_NAME });
        await renameMine(d.id);
      } else batch.delete(d.ref);
    }
    // 내가 거래 상대였던 거래도 이름을 바꾸고, 진행 중이던 거래는 취소 처리해서 글쓴이가 계속 기다리지 않게 합니다.
    const asLender = await getDocs(query(collection(db, "wants"), where("lenderUid", "==", uid)));
    for (const d of asLender.docs) {
      batch.update(d.ref, d.data().status === "matched" ? { lenderName: GONE_NAME, status: "cancelled" } : { lenderName: GONE_NAME });
      await renameMine(d.id);
    }
    // 거래 전 대화방: 내 이름을 '탈퇴한 계정'으로 바꾸고, 내가 보낸 메시지의 이름도 바꿉니다. (상대방은 대화를 계속 볼 수 있어요)
    for (const [field, nameKey] of [["ownerUid", "ownerName"], ["applicantUid", "applicantName"]]) {
      try {
        const rooms = await getDocs(query(collection(db, "chats"), where(field, "==", uid)));
        for (const d of rooms.docs) {
          pre.push({ kind: "update", ref: d.ref, data: { [nameKey]: GONE_NAME } });
          try {
            const mine = await getDocs(query(collection(db, "chats", d.id, "messages"), where("senderUid", "==", uid)));
            mine.forEach((m) => pre.push({ kind: "update", ref: m.ref, data: { senderName: GONE_NAME } }));
          } catch (e) { /* 무시 */ }
        }
      } catch (e) { /* 이름을 못 바꿔도 탈퇴는 계속합니다 */ }
    }
    const others = [
      query(collection(db, "offers"), where("lenderUid", "==", uid)),
      query(collection(db, "offers"), where("wantOwnerUid", "==", uid)),
      query(collection(db, "mileageEvents"), where("lenderUid", "==", uid))
    ];
    for (const q of others) {
      const snap = await getDocs(q);
      snap.forEach((d) => pre.push({ kind: "delete", ref: d.ref }));
    }
    for (let i = 0; i < pre.length; i += 400) {
      const chunk = writeBatch(db);
      pre.slice(i, i + 400).forEach((op) => (op.kind === "delete" ? chunk.delete(op.ref) : chunk.update(op.ref, op.data)));
      await chunk.commit();
    }
    // 탈퇴 기록은 약 2주간만 보관합니다. (관리자 페이지의 '탈퇴 계정' 탭에서 확인)
    const record = {
      studentId: String(studentId || ""),
      name: String(pdata.name || user.displayName || "").slice(0, 50),
      email: user.email,
      withdrawnAt: serverTimestamp(),
      expireAt: Timestamp.fromMillis(Date.now() + 14 * 24 * 60 * 60 * 1000)
    };
    if (pdata.createdAt) record.joinedAt = pdata.createdAt;
    batch.set(doc(db, "withdrawnUsers", uid), record);
    batch.delete(doc(db, "users", uid));
    batch.delete(doc(db, "chatReads", uid));
    batch.delete(doc(db, "lendRanks", uid));
    batch.delete(doc(db, "profiles", uid));
    if (studentId) batch.delete(doc(db, "studentEmails", studentId));
    await batch.commit();
    dataWiped = true;
    // 로그인 계정 삭제. 실패하면 비밀번호로 다시 인증한 뒤 한 번 더 시도합니다.
    try {
      await deleteUser(user);
    } catch (e1) {
      await reauthenticateWithCredential(user, EmailAuthProvider.credential(user.email, password));
      await deleteUser(user);
    }
    toast("탈퇴가 완료되었어요. 이용해 주셔서 고마워요.");
  } catch (e) {
    if (dataWiped) {
      // 데이터는 이미 지워졌고 로그인 계정만 남은 상태입니다.
      toast("데이터는 삭제됐지만 계정 삭제에 실패했어요. (" + (e && e.code ? e.code : "오류") + ") 다시 '회원 탈퇴'를 눌러 주세요.");
    } else {
      toast(errText(e));
      if (ctx && !unsubs.length) startListening();
    }
  }
});
