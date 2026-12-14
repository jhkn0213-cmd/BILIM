import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, signInWithEmailAndPassword, signOut, onAuthStateChanged,
  GoogleAuthProvider, signInWithPopup, deleteUser
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore, collection, getDocs, getDoc, writeBatch, doc, updateDoc, serverTimestamp, addDoc }
  from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";

const $ = (id) => document.getElementById(id);
const configured = !String(firebaseConfig.apiKey).startsWith("YOUR_");
let auth = null, db = null;
if (configured) {
  const app = initializeApp(firebaseConfig);
  auth = getAuth(app);
  auth.languageCode = "ko";
  db = getFirestore(app);
} else {
  $("config-warning").hidden = false;
}

let members = []; // { studentId, name, email, createdAt(Date|null) }
let withdrawn = []; // { uid, studentId, name, email, joinedAt, withdrawnAt, expireAt (Date|null) }
let redemptions = []; // { id, uid, studentId, name, email, reward, cost, status, createdAt }
let earnedBy = {};    // 학번이 아니라 uid 별 적립 점수 (마일리지 적립 기록 개수)
let tab = "members"; // "members" | "withdrawn" | "redeem"
const DAY = 24 * 60 * 60 * 1000;
const toDate = (t) => (t && typeof t.toDate === "function" ? t.toDate() : null);
const isExpired = (w) => !!w.expireAt && w.expireAt.getTime() <= Date.now();
function statusText(w) {
  if (!w.expireAt) return "-";
  if (isExpired(w)) return "만료";
  return "D-" + Math.ceil((w.expireAt.getTime() - Date.now()) / DAY);
}

function fmtDate(d) {
  if (!d) return "-";
  const p = (n) => String(n).padStart(2, "0");
  return d.getFullYear() + "-" + p(d.getMonth() + 1) + "-" + p(d.getDate()) + " " + p(d.getHours()) + ":" + p(d.getMinutes());
}

function visibleMembers() {
  const src = tab === "members" ? members : tab === "withdrawn" ? withdrawn : redemptions;
  const q = $("q").value.trim().toLowerCase();
  if (!q) return src;
  return src.filter((m) =>
    (m.studentId + " " + m.name + " " + m.email).toLowerCase().includes(q));
}

const REDEEM_LABEL = { pending: "확인 중", done: "지급 완료", rejected: "반려" };
function spentBy(uid) {
  return redemptions.filter((r) => r.uid === uid && r.status !== "rejected").reduce((n, r) => n + (r.cost || 0), 0);
}

async function setRedemption(r, status) {
  $("data-error").textContent = "";
  try {
    await updateDoc(doc(db, "redemptions", r.id), { status, processedAt: serverTimestamp() });
    await load();
  } catch (e) {
    $("data-error").textContent = "처리하지 못했습니다. (" + ((e && e.code) || "unknown") + ")";
  }
}

function render() {
  const list = visibleMembers();
  const body = $("rows");
  body.replaceChildren();
  list.forEach((m, i) => {
    const tr = document.createElement("tr");
    let cells;
    if (tab === "members") cells = [String(i + 1), m.studentId, m.name, m.email, fmtDate(m.createdAt)];
    else if (tab === "withdrawn") cells = [String(i + 1), m.studentId, m.name, m.email, fmtDate(m.joinedAt), fmtDate(m.withdrawnAt), fmtDate(m.expireAt), statusText(m)];
    else cells = [String(i + 1), fmtDate(m.createdAt), m.studentId, m.name, m.email, m.reward, (earnedBy[m.uid] || 0) + "점 / " + spentBy(m.uid) + "점", REDEEM_LABEL[m.status] || m.status, ""];
    if (tab === "withdrawn" && isExpired(m)) tr.className = "expired";
    cells.forEach((text, c) => {
      const td = document.createElement("td");
      if (c === 0) td.className = "num";
      if (tab === "withdrawn" && c === 7) {
        const tag = document.createElement("span");
        tag.className = "tag" + (isExpired(m) ? " expired" : "");
        tag.textContent = text;
        td.appendChild(tag);
      } else if (tab === "redeem" && c === 7) {
        const tag = document.createElement("span");
        const short = m.status === "pending" && (earnedBy[m.uid] || 0) - spentBy(m.uid) < 0;
        tag.className = "tag " + (m.status === "done" ? "ok" : m.status === "rejected" ? "expired" : "warn");
        tag.textContent = text + (short ? " · 점수 부족" : "");
        td.appendChild(tag);
      } else if (tab === "redeem" && c === 8) {
        if (m.status === "pending") {
          const ok = document.createElement("button");
          ok.type = "button"; ok.className = "btn primary"; ok.textContent = "지급 완료";
          ok.addEventListener("click", () => setRedemption(m, "done"));
          const no = document.createElement("button");
          no.type = "button"; no.className = "btn danger"; no.textContent = "반려"; no.style.marginLeft = "6px";
          no.addEventListener("click", () => setRedemption(m, "rejected"));
          td.append(ok, no);
        } else td.textContent = "-";
      } else {
        td.textContent = text; // 입력값을 HTML로 해석하지 않도록 textContent 사용
      }
      tr.appendChild(td);
    });
    body.appendChild(tr);
  });
  const sel = { members: "members", withdrawn: "withdrawn", redeem: "redeem" };
  for (const k of Object.keys(sel)) {
    $("thead-" + k).hidden = tab !== k;
    $("tab-" + k).setAttribute("aria-selected", tab === k ? "true" : "false");
  }
  $("withdrawn-note").hidden = tab !== "withdrawn";
  $("redeem-note").hidden = tab !== "redeem";
  const pendingCount = redemptions.filter((r) => r.status === "pending").length;
  $("redeem-badge").hidden = pendingCount === 0;
  $("redeem-badge").textContent = String(pendingCount);
  const expiredCount = withdrawn.filter(isExpired).length;
  $("purge").hidden = tab !== "withdrawn" || expiredCount === 0;
  $("purge").textContent = "만료된 기록 삭제 (" + expiredCount + "건)";
  const total = (tab === "members" ? members : tab === "withdrawn" ? withdrawn : redemptions).length;
  $("count").innerHTML = "";
  const b = document.createElement("b");
  b.textContent = String(list.length);
  $("count").append("총 ", b, tab === "redeem" ? "건" : "명" + (list.length !== total ? " (전체 " + total + "명 중)" : ""));
  const empty = $("empty");
  empty.hidden = list.length > 0;
  if (list.length === 0) {
    empty.textContent = total === 0
      ? (tab === "members" ? "아직 가입한 사람이 없습니다." : tab === "withdrawn" ? "보관 중인 탈퇴 기록이 없습니다." : "쿠폰 교환 신청이 없습니다.")
      : "검색 결과가 없습니다.";
  }
}

async function load() {
  $("data-error").textContent = "";
  $("refresh").disabled = true;
  try {
    const snap = await getDocs(collection(db, "users"));
    members = snap.docs.map((d) => {
      const v = d.data();
      return {
        uid: d.id,
        studentId: String(v.studentId || ""),
        name: String(v.name || ""),
        email: String(v.email || ""),
        createdAt: v.createdAt && typeof v.createdAt.toDate === "function" ? v.createdAt.toDate() : null
      };
    });
    members.sort((a, b) => (b.createdAt ? b.createdAt.getTime() : 0) - (a.createdAt ? a.createdAt.getTime() : 0));
    const wsnap = await getDocs(collection(db, "withdrawnUsers"));
    withdrawn = wsnap.docs.map((d) => {
      const v = d.data();
      return {
        uid: d.id,
        studentId: String(v.studentId || ""),
        name: String(v.name || ""),
        email: String(v.email || ""),
        joinedAt: toDate(v.joinedAt),
        withdrawnAt: toDate(v.withdrawnAt),
        expireAt: toDate(v.expireAt)
      };
    });
    withdrawn.sort((a, b) => (b.withdrawnAt ? b.withdrawnAt.getTime() : 0) - (a.withdrawnAt ? a.withdrawnAt.getTime() : 0));
    const rsnap = await getDocs(collection(db, "redemptions"));
    redemptions = rsnap.docs.map((d) => {
      const v = d.data();
      return {
        id: d.id, uid: String(v.uid || ""), studentId: String(v.studentId || ""), name: String(v.name || ""),
        email: String(v.email || ""), reward: String(v.reward || ""), cost: Number(v.cost) || 0,
        status: String(v.status || "pending"), createdAt: toDate(v.createdAt)
      };
    });
    redemptions.sort((a, b) => (b.createdAt ? b.createdAt.getTime() : 0) - (a.createdAt ? a.createdAt.getTime() : 0));
    const esnap = await getDocs(collection(db, "mileageEvents"));
    earnedBy = {};
    esnap.docs.forEach((d) => {
      const v = d.data(), u = v.lenderUid;
      if (u) earnedBy[u] = (earnedBy[u] || 0) + (Number.isInteger(v.points) && v.points > 0 ? v.points : 1);
    });
    // 이름 옆 학번 표시용 공개 프로필(profiles)을 아직 없는 가입자 몫까지 채워 둡니다.
    try {
      const psnap = await getDocs(collection(db, "profiles"));
      const have = new Map(psnap.docs.map((d) => [d.id, d.data()]));
      const todo = members.filter((m) => /^[0-9]{8}$/.test(m.studentId) && m.name
        && (!have.has(m.uid) || have.get(m.uid).studentId !== m.studentId || have.get(m.uid).name !== m.name));
      for (let i = 0; i < todo.length; i += 400) {
        const b = writeBatch(db);
        todo.slice(i, i + 400).forEach((m) => b.set(doc(db, "profiles", m.uid), { name: m.name, studentId: m.studentId }));
        await b.commit();
      }
    } catch (e2) { /* 학번 표시용 목록을 못 채워도 관리자 화면은 계속 씁니다 */ }
    render();
    showAdmin();
  } catch (e) {
    members = []; withdrawn = []; redemptions = []; earnedBy = {};
    render();
    if (e && e.code === "permission-denied") {
      showDenied(); // 관리자가 아닌 계정: 관리자 화면은 아예 보여 주지 않습니다.
    } else {
      showAdmin();
      $("data-error").textContent = "목록을 불러오지 못했습니다. (" + ((e && e.code) || "unknown") + ")";
    }
  } finally {
    $("refresh").disabled = false;
  }
}

/* ===== 접근 확인 ===== */
// 관리자 여부는 서버(보안 규칙)가 판단합니다. 목록을 읽을 수 있을 때만 관리자 화면을 보여 줍니다.
function showAdmin() {
  if (!auth || !auth.currentUser) return;
  $("checking").hidden = true;
  $("denied").hidden = true;
  $("wrap").hidden = false;
  $("login-card").hidden = true;
  $("data-card").hidden = false;
  $("grant-card").hidden = false;
  $("session").hidden = false;
}
// 마일리지 지급 칸: 지난번 결과 메시지와 입력값이 다음 로그인 때 남아 있지 않게 비웁니다.
function resetGrantForm() {
  const msg = $("grant-msg");
  msg.className = "err";
  msg.textContent = "";
  $("gr-id").value = "";
  $("gr-pts").value = "1";
  $("gr-reason").value = "";
}
const BACK_LABEL = "BILIM으로 돌아가기";
function resetBackButton() {
  const btn = $("denied-back");
  btn.textContent = BACK_LABEL;
  btn.removeAttribute("aria-disabled");
}
// 뒤로 가기로 이 페이지가 다시 열릴 때(브라우저가 옛 화면을 그대로 보여 주는 경우)에도 버튼을 원래대로 되돌립니다.
window.addEventListener("pageshow", resetBackButton);
function showDenied() {
  resetBackButton();
  resetGrantForm();
  $("checking").hidden = true;
  $("wrap").hidden = true;
  $("data-card").hidden = true;
  $("grant-card").hidden = true;
  $("session").hidden = true;
  $("denied").hidden = false;
}
function showLogin() {
  resetGrantForm();
  $("checking").hidden = true;
  $("denied").hidden = true;
  $("wrap").hidden = false;
  $("login-card").hidden = false;
  $("data-card").hidden = true;
  $("grant-card").hidden = true;
  $("session").hidden = true;
}

// '돌아가기': 이 페이지에서 로그인한 흔적을 지우고 BILIM 로그인 화면으로 보냅니다.
// BILIM에 가입한 적 없는 계정(users 문서가 없는 계정)은 이 페이지 로그인 때문에 자동으로 만들어진 것이므로 함께 삭제합니다.
$("denied-back").addEventListener("click", async (e) => {
  e.preventDefault();
  const btn = $("denied-back");
  if (btn.getAttribute("aria-disabled") === "true") return; // 두 번 눌러도 한 번만 처리
  btn.setAttribute("aria-disabled", "true");
  btn.textContent = "정리하는 중…";
  try {
    const user = auth && auth.currentUser;
    if (user) {
      let hasProfile = true;
      try { hasProfile = (await getDoc(doc(db, "users", user.uid))).exists(); } catch (err) { /* 확인 못 하면 지우지 않습니다 */ }
      if (!hasProfile) { try { await deleteUser(user); } catch (err) { /* 오래된 로그인 등으로 실패하면 로그아웃만 합니다 */ } }
      try { await signOut(auth); } catch (err) { /* 이미 로그아웃됨 */ }
    }
  } finally {
    location.href = "./";
  }
});

/* ===== 로그인 / 로그아웃 ===== */
if (auth) {
  onAuthStateChanged(auth, (user) => {
    if (user) {
      // 관리자인지 확인이 끝나기 전에는 아무 화면도 보여 주지 않습니다.
      $("wrap").hidden = true;
      $("denied").hidden = true;
      $("checking").hidden = false;
      $("who").textContent = user.email;
      load();
    } else {
      members = []; withdrawn = []; redemptions = []; earnedBy = {};
      render();
      showLogin();
    }
  });
}

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  $("login-error").textContent = "";
  if (!configured) { $("login-error").textContent = "firebase-config.js 에 Firebase 설정값을 먼저 입력해 주세요."; return; }
  const email = $("admin-email").value.trim().toLowerCase();
  const pw = $("admin-pw").value;
  if (!email || !pw) { $("login-error").textContent = "이메일과 비밀번호를 입력하세요."; return; }
  const btn = $("login-btn");
  btn.disabled = true; btn.textContent = "확인하는 중…";
  try {
    await signInWithEmailAndPassword(auth, email, pw);
    $("login-form").reset();
  } catch (err) {
    const c = err && err.code;
    $("login-error").textContent =
      (c === "auth/invalid-credential" || c === "auth/wrong-password" || c === "auth/user-not-found" || c === "auth/invalid-email")
        ? "이메일 또는 비밀번호가 올바르지 않습니다."
        : c === "auth/too-many-requests" ? "시도가 너무 많습니다. 잠시 후 다시 시도해 주세요."
        : "로그인하지 못했습니다. (" + (c || "unknown") + ")";
  } finally {
    btn.disabled = false; btn.textContent = "로그인";
  }
});
$("google-btn").addEventListener("click", async () => {
  $("login-error").textContent = "";
  if (!configured) { $("login-error").textContent = "firebase-config.js 에 Firebase 설정값을 먼저 입력해 주세요."; return; }
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ hd: "handong.ac.kr", prompt: "select_account" });
  const btn = $("google-btn");
  btn.disabled = true;
  try {
    await signInWithPopup(auth, provider);
  } catch (err) {
    const c = err && err.code;
    if (c === "auth/popup-closed-by-user" || c === "auth/cancelled-popup-request") return;
    $("login-error").textContent =
      c === "auth/popup-blocked" ? "팝업이 막혀 있습니다. 브라우저에서 이 사이트의 팝업을 허용해 주세요."
      : c === "auth/operation-not-allowed" ? "Firebase 콘솔의 Authentication > 로그인 방법에서 Google을 켜 주세요."
      : c === "auth/unauthorized-domain" ? "Firebase 콘솔의 승인된 도메인에 이 사이트 주소를 추가해 주세요."
      : "로그인하지 못했습니다. (" + (c || "unknown") + ")";
  } finally {
    btn.disabled = false;
  }
});
$("logout").addEventListener("click", () => { resetGrantForm(); signOut(auth); });
$("refresh").addEventListener("click", load);
$("q").addEventListener("input", render);
$("tab-members").addEventListener("click", () => { tab = "members"; render(); });
$("tab-withdrawn").addEventListener("click", () => { tab = "withdrawn"; render(); });
$("tab-redeem").addEventListener("click", () => { tab = "redeem"; render(); });

/* ===== 만료된 탈퇴 기록 삭제 ===== */
$("purge").addEventListener("click", async () => {
  const expired = withdrawn.filter(isExpired);
  if (!expired.length) return;
  $("purge").disabled = true;
  $("data-error").textContent = "";
  try {
    // 한 번에 500건까지만 묶을 수 있어서 나눠서 지웁니다.
    for (let i = 0; i < expired.length; i += 400) {
      const batch = writeBatch(db);
      expired.slice(i, i + 400).forEach((w) => batch.delete(doc(db, "withdrawnUsers", w.uid)));
      await batch.commit();
    }
    await load();
  } catch (e) {
    $("data-error").textContent = "삭제하지 못했습니다. (" + ((e && e.code) || "unknown") + ")";
  } finally {
    $("purge").disabled = false;
  }
});

/* ===== 마일리지 지급 ===== */
$("grant-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  const msg = $("grant-msg");
  msg.className = "err"; msg.textContent = "";
  const sid = $("gr-id").value.trim();
  const pts = Number($("gr-pts").value);
  const reason = $("gr-reason").value.trim() || "관리자 지급";
  if (!/^\d{8}$/.test(sid)) { msg.textContent = "학번 8자리를 입력하세요."; return; }
  if (!Number.isInteger(pts) || pts < 1 || pts > 100) { msg.textContent = "점수는 1~100 사이의 정수로 입력하세요."; return; }
  const m = members.find((x) => x.studentId === sid);
  if (!m) { msg.textContent = "가입자 목록에 없는 학번입니다. 새로고침해 보세요."; return; }
  const btn = $("grant-btn");
  btn.disabled = true;
  try {
    await addDoc(collection(db, "mileageEvents"), {
      lenderUid: m.uid, lenderName: m.name, requesterUid: "admin",
      wantTitle: reason.slice(0, 60), points: pts, createdAt: serverTimestamp()
    });
    msg.className = "ok-text";
    msg.textContent = m.name + "(" + sid + ") 님에게 " + pts + "점을 지급했습니다.";
    $("gr-pts").value = "1"; $("gr-reason").value = "";
    await load();
  } catch (err) {
    msg.textContent = "지급하지 못했습니다. (" + ((err && err.code) || "unknown") + ") firestore.rules 를 배포했는지 확인하세요.";
  } finally {
    btn.disabled = false;
  }
});

/* ===== CSV 저장 ===== */
function csvCell(v) {
  let s = String(v);
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s; // 엑셀에서 수식으로 실행되지 않도록 막음
  return '"' + s.replace(/"/g, '""') + '"';
}
$("csv").addEventListener("click", () => {
  const list = visibleMembers();
  const head = tab === "members" ? ["학번", "이름", "이메일", "가입 일시"]
    : tab === "withdrawn" ? ["학번", "이름", "이메일", "가입 일시", "탈퇴 일시", "삭제 예정", "상태"]
    : ["신청 일시", "학번", "이름", "이메일", "상품", "적립", "신청 합계", "상태"];
  const lines = [head.map(csvCell).join(",")];
  list.forEach((m) => lines.push((tab === "members"
    ? [m.studentId, m.name, m.email, fmtDate(m.createdAt)]
    : tab === "withdrawn"
    ? [m.studentId, m.name, m.email, fmtDate(m.joinedAt), fmtDate(m.withdrawnAt), fmtDate(m.expireAt), statusText(m)]
    : [fmtDate(m.createdAt), m.studentId, m.name, m.email, m.reward, earnedBy[m.uid] || 0, spentBy(m.uid), REDEEM_LABEL[m.status] || m.status]).map(csvCell).join(",")));
  const blob = new Blob(["﻿" + lines.join("\r\n")], { type: "text/csv;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = (tab === "members" ? "members-" : tab === "withdrawn" ? "withdrawn-" : "redemptions-") + new Date().toISOString().slice(0, 10) + ".csv";
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 1000);
});
