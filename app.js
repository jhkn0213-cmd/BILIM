import { initializeApp } from "https://www.gstatic.com/firebasejs/10.14.1/firebase-app.js";
import {
  getAuth, createUserWithEmailAndPassword, signInWithEmailAndPassword,
  sendEmailVerification, sendPasswordResetEmail, signOut, onAuthStateChanged, updateProfile, deleteUser,
  setPersistence, browserLocalPersistence, browserSessionPersistence
} from "https://www.gstatic.com/firebasejs/10.14.1/firebase-auth.js";
import { getFirestore, doc, getDoc, setDoc, serverTimestamp }
  from "https://www.gstatic.com/firebasejs/10.14.1/firebase-firestore.js";
import { firebaseConfig } from "./firebase-config.js";
import { mountHome, unmountHome } from "./home.js";

/* ===== 설정 ===== */
// 이메일은 아무 @handong.ac.kr 주소나 가능합니다.
// 학번 → 이메일 연결은 Firestore 의 studentEmails/{학번} 문서에 저장해 두고, 로그인할 때 찾아 씁니다.
async function emailForStudentId(sid) {
  const snap = await getDoc(doc(db, "studentEmails", sid));
  return snap.exists() ? snap.data().email : null;
}

const $ = (id) => document.getElementById(id);
const SID_RE = /^\d{8}$/;
const HANDONG_RE = /^[^\s@]+@handong\.ac\.kr$/;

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

/* ===== 탭 / 해시 ===== */
const tabs = { login: $("tab-login"), signup: $("tab-signup") };
const panes = { login: $("pane-login"), signup: $("pane-signup"), reset: $("pane-reset") };
let current = null; // 지금 보이는 탭

// 회원가입 화면을 처음 상태로 되돌립니다. (입력값, 오류 문구, 비밀번호 강도, 비밀번호 보기 상태)
function resetSignup() {
  $("signup-form").reset();
  touched.clear();
  document.querySelectorAll("#signup-form .err").forEach((el) => { el.textContent = ""; });
  document.querySelectorAll("#signup-form [aria-invalid]").forEach((el) => el.setAttribute("aria-invalid", "false"));
  formError("signup-error", "");
  $("meter").setAttribute("data-level", "0");
  $("meter-text").textContent = "비밀번호를 입력하면 강도가 표시됩니다.";
  document.querySelectorAll("#signup-form .toggle-pw").forEach((btn) => {
    $(btn.getAttribute("data-target")).type = "password";
    btn.textContent = "보기";
    btn.setAttribute("aria-label", "비밀번호 표시");
  });
}

function resetForgot() {
  $("reset-form").reset();
  $("reset-done").hidden = true;
  formError("reset-error", "");
  $("rs-id-err").textContent = "";
}
function show(which, focus) {
  if (current === "reset" && which !== "reset") resetForgot();
  // 회원가입 화면을 떠나면 입력하던 내용을 모두 지웁니다.
  if (current === "signup" && which !== "signup") resetSignup();
  current = which;
  for (const k of ["login", "signup", "reset"]) {
    if (tabs[k]) {
      const on = k === which || (which === "reset" && k === "login"); // 비밀번호 찾기는 로그인 탭 아래에 표시
      tabs[k].setAttribute("aria-selected", on ? "true" : "false");
      tabs[k].tabIndex = on ? 0 : -1;
    }
    panes[k].hidden = k !== which;
  }
  if (location.hash !== "#" + which) {
    try { history.replaceState(null, "", "#" + which); } catch (e) { location.hash = which; }
  }
  if (focus && tabs[which]) tabs[which].focus();
}
tabs.login.addEventListener("click", () => show("login"));
tabs.signup.addEventListener("click", () => show("signup"));
for (const k of Object.keys(tabs)) {
  tabs[k].addEventListener("keydown", (e) => {
    if (e.key === "ArrowRight" || e.key === "ArrowLeft") show(k === "login" ? "signup" : "login", true);
  });
}
document.querySelectorAll("[data-go]").forEach((b) =>
  b.addEventListener("click", () => show(b.getAttribute("data-go"))));
const route = () => show(location.hash === "#signup" ? "signup" : (location.hash === "#reset" ? "reset" : "login"));
window.addEventListener("hashchange", route);
route();

/* ===== 공통 도우미 ===== */
document.querySelectorAll(".toggle-pw").forEach((btn) => {
  btn.addEventListener("click", () => {
    const input = $(btn.getAttribute("data-target"));
    const showing = input.type === "text";
    input.type = showing ? "password" : "text";
    btn.textContent = showing ? "보기" : "숨기기";
    btn.setAttribute("aria-label", showing ? "비밀번호 표시" : "비밀번호 숨기기");
  });
});
["login-id", "su-id", "rs-id"].forEach((id) => {
  $(id).addEventListener("input", function () { this.value = this.value.replace(/\D/g, "").slice(0, 8); });
});

function setErr(inputId, errId, msg) {
  const input = $(inputId);
  $(errId).textContent = msg || "";
  if (input) input.setAttribute("aria-invalid", msg ? "true" : "false");
  return !msg;
}
function formError(id, msg) {
  const el = $(id);
  el.textContent = msg || "";
  el.hidden = !msg;
}
function strength(pw) {
  let s = 0;
  if (pw.length >= 8) s++;
  if (/[a-zA-Z]/.test(pw) && /\d/.test(pw)) s++;
  if (pw.length >= 12) s++;
  if (/[^a-zA-Z0-9]/.test(pw) && pw.length >= 8) s++;
  return s;
}
const LABELS = ["", "약함", "보통", "좋음", "매우 좋음"];
$("su-pw").addEventListener("input", function () {
  const v = this.value, lv = v ? Math.max(1, strength(v)) : 0;
  $("meter").setAttribute("data-level", String(lv));
  $("meter-text").textContent = v ? "비밀번호 강도: " + LABELS[lv] : "비밀번호를 입력하면 강도가 표시됩니다.";
});

function authMessage(e) {
  const code = e && e.code;
  switch (code) {
    case "auth/email-already-in-use": return "이미 가입된 이메일입니다. 학번으로 로그인해 주세요.";
    case "auth/weak-password": return "비밀번호가 너무 약합니다. 8자 이상, 영문과 숫자를 포함해 주세요.";
    case "auth/invalid-credential":
    case "auth/wrong-password":
    case "auth/user-not-found":
    case "auth/invalid-email": return "학번 또는 비밀번호가 올바르지 않습니다.";
    case "auth/unauthorized-continue-uri":
    case "auth/invalid-continue-uri": return "Firebase 콘솔의 승인된 도메인에 이 사이트 주소를 추가해 주세요.";
    case "auth/too-many-requests": return "시도가 너무 많습니다. 잠시 후 다시 시도해 주세요.";
    case "auth/network-request-failed": return "네트워크 연결을 확인해 주세요.";
    case "auth/operation-not-allowed": return "Firebase 콘솔에서 이메일/비밀번호 로그인을 켜 주세요.";
    case "auth/unauthorized-domain": return "Firebase 콘솔의 승인된 도메인에 이 사이트 주소를 추가해 주세요.";
    default: return "문제가 생겼습니다. 잠시 후 다시 시도해 주세요. (" + (code || "unknown") + ")";
  }
}
function needConfig(errId) {
  if (configured) return false;
  formError(errId, "firebase-config.js 에 Firebase 설정값을 먼저 입력해 주세요.");
  return true;
}

/* ===== 완료 화면 ===== */
let holdDoneScreen = false; // 가입 직후 안내 화면을 유지하기 위한 표시
function showDone(title, msg, buttonText) {
  $("done-title").textContent = title;
  $("done-msg").textContent = msg;
  $("logout-btn").textContent = buttonText;
  $("auth").hidden = true;
  $("done").hidden = false;
  $("logout-btn").focus();
}
function showAuth() {
  $("done").hidden = true;
  $("auth").hidden = false;
}
$("logout-btn").addEventListener("click", async () => {
  holdDoneScreen = false;
  if (auth && auth.currentUser) { try { await signOut(auth); } catch (e) { /* 무시 */ } }
  showAuth();
  $("login-form").reset();
  show("login");
  $("login-id").focus();
});

/* 로그인한 뒤 보이는 화면 (둘러보기, 내 물건, 대여, 내 정보) */
// 로그인은 돼 있지만 BILIM에 가입한 적이 없는 계정(예: 관리자 페이지에서 구글로 로그인만 한 계정)은
// 가입 정보(users 문서)가 없습니다. 이런 계정은 로그아웃시키고 로그인 화면으로 돌려보냅니다.
async function enterHome(user) {
  try {
    const snap = await getDoc(doc(db, "users", user.uid));
    if (!snap.exists()) {
      revealFrom = null;
      try { await signOut(auth); } catch (e) { /* 무시 */ }
      showAuth();
      show("login");
      formError("login-error", "BILIM에 가입한 계정이 아니에요. 학번으로 로그인하거나 회원가입을 먼저 해 주세요.");
      return;
    }
  } catch (e) { /* 네트워크 오류 등은 홈 화면에서 안내합니다 */ }
  if (auth.currentUser && auth.currentUser.uid === user.uid) showHome(user);
}
// 로그인 버튼을 누른 자리에서 동그랗게 퍼지며 메인 화면이 나타납니다. (로그인을 막 했을 때만, 동작 줄이기를 켠 기기에서는 생략)
let revealFrom = null;
function markReveal(btn) {
  const r = btn.getBoundingClientRect();
  revealFrom = { x: r.left + r.width / 2, y: r.top + r.height / 2, t: Date.now() };
}
function showHome(user) {
  const shell = document.querySelector(".shell");
  const home = $("home");
  const from = revealFrom;
  revealFrom = null;
  const reduced = window.matchMedia && window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  const animate = !!(from && Date.now() - from.t < 15000 && home.hidden && !reduced && home.animate);
  $("config-warning").hidden = true;
  home.hidden = false;
  mountHome({ auth, db, user });
  if (!animate) {
    shell.hidden = true;
    document.body.classList.add("in-home");
    return;
  }
  // 로그인 화면은 그대로 두고 그 위에 메인 화면을 원 모양으로 펼칩니다.
  home.classList.add("revealing");
  const w = window.innerWidth, h = window.innerHeight;
  const radius = Math.ceil(Math.hypot(Math.max(from.x, w - from.x), Math.max(from.y, h - from.y))) + 4;
  const done = () => {
    home.classList.remove("revealing");
    shell.hidden = true;
    document.body.classList.add("in-home");
    window.scrollTo(0, 0);
  };
  const anim = home.animate(
    [{ clipPath: "circle(0px at " + from.x + "px " + from.y + "px)" }, { clipPath: "circle(" + radius + "px at " + from.x + "px " + from.y + "px)" }],
    { duration: 800, easing: "cubic-bezier(.45, 0, .2, 1)" }
  );
  anim.onfinish = done;
  anim.oncancel = done;
}
function leaveHome() {
  unmountHome();
  $("home").hidden = true;
  document.body.classList.remove("in-home");
  document.querySelector(".shell").hidden = false;
}

if (auth) {
  onAuthStateChanged(auth, (user) => {
    if (user && user.emailVerified) {
      enterHome(user);
    } else {
      if (!$("home").hidden) {
        leaveHome();
        $("login-form").reset();
        show("login");
      }
      if (!user && !holdDoneScreen) showAuth();
    }
  });
}

/* ===== 로그인 ===== */
let pendingResend = null;
$("resend").addEventListener("click", async () => {
  if (!pendingResend || !auth) return;
  $("resend").disabled = true;
  try {
    const cred = await signInWithEmailAndPassword(auth, pendingResend.email, pendingResend.pw);
    await sendEmailVerification(cred.user);
    await signOut(auth);
    formError("login-error", pendingResend.email + " 로 인증 메일을 다시 보냈습니다. 메일함(스팸함 포함)을 확인해 주세요.");
  } catch (e) {
    formError("login-error", authMessage(e));
  } finally {
    $("resend").disabled = false;
  }
});

$("login-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  formError("login-error", "");
  $("resend").hidden = true;
  const sid = $("login-id").value.trim();
  const pw = $("login-pw").value;
  let ok = setErr("login-id", "login-id-err", !sid ? "학번을 입력하세요." : (!SID_RE.test(sid) ? "학번은 8자리 숫자입니다." : ""));
  ok = setErr("login-pw", "login-pw-err", pw ? "" : "비밀번호를 입력하세요.") && ok;
  if (!ok || needConfig("login-error")) return;

  const btn = $("login-btn");
  btn.disabled = true; btn.textContent = "확인하는 중…";
  markReveal(btn);
  try {
    const email = await emailForStudentId(sid);
    if (!email) {
      revealFrom = null;
      formError("login-error", "학번 또는 비밀번호가 올바르지 않습니다.");
      return;
    }
    await setPersistence(auth, $("remember").checked ? browserLocalPersistence : browserSessionPersistence);
    const cred = await signInWithEmailAndPassword(auth, email, pw);
    if (!cred.user.emailVerified) {
      revealFrom = null;
      await signOut(auth);
      pendingResend = { email, pw };
      formError("login-error", "이메일 인증이 아직 완료되지 않았습니다. " + email + " 로 받은 인증 메일의 링크를 눌러 주세요.");
      $("resend").hidden = false;
    }
    // 인증된 계정은 onAuthStateChanged 에서 완료 화면으로 넘어갑니다.
  } catch (err) {
    revealFrom = null;
    formError("login-error", authMessage(err));
  } finally {
    btn.disabled = false; btn.textContent = "로그인";
  }
});


/* ===== 비밀번호 찾기 ===== */
// 학번으로 가입 이메일을 찾아 재설정 메일을 보냅니다.
// 학번이 가입돼 있든 아니든 같은 안내를 보여서, 화면만으로는 가입 여부를 알 수 없게 합니다.
let resetCooldown = null;
$("reset-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  formError("reset-error", "");
  $("reset-done").hidden = true;
  const sid = $("rs-id").value.trim();
  if (!setErr("rs-id", "rs-id-err", !sid ? "학번을 입력하세요." : (!SID_RE.test(sid) ? "학번은 8자리 숫자입니다." : ""))) return;
  if (needConfig("reset-error")) return;

  const btn = $("reset-btn");
  btn.disabled = true; btn.textContent = "보내는 중…";
  let sent = false;
  try {
    const email = await emailForStudentId(sid);
    if (email) {
      try {
        await sendPasswordResetEmail(auth, email, { url: location.origin + "/" });
      } catch (err) {
        // 돌아올 주소가 승인되지 않았다면 주소 없이 다시 보냅니다.
        if (err && (err.code === "auth/unauthorized-continue-uri" || err.code === "auth/invalid-continue-uri")) {
          await sendPasswordResetEmail(auth, email);
        } else throw err;
      }
    }
    sent = true;
    $("reset-done").hidden = false;
  } catch (err) {
    formError("reset-error", authMessage(err));
  } finally {
    // 연타를 막기 위해 잠시 쉬었다가 다시 누를 수 있게 합니다.
    let left = sent ? 30 : 0;
    clearInterval(resetCooldown);
    const tick = () => {
      if (left <= 0) { clearInterval(resetCooldown); btn.disabled = false; btn.textContent = sent ? "메일 다시 보내기" : "재설정 메일 보내기"; return; }
      btn.textContent = left + "초 뒤에 다시 보낼 수 있어요"; left--;
    };
    if (left > 0) { tick(); resetCooldown = setInterval(tick, 1000); } else tick();
  }
});

/* ===== 이용약관 (회원가입 화면에서 열기) ===== */
$("open-terms").addEventListener("click", () => {
  const dlg = $("terms-dialog");
  const body = $("terms-dialog-body");
  if (!body.firstChild) body.append($("terms-tpl").content.cloneNode(true));
  dlg.showModal();
  history.pushState({ terms: 1 }, ""); // 휴대폰의 뒤로가기 버튼으로 약관 창을 닫을 수 있게 합니다
});
$("terms-dialog-close").addEventListener("click", () => $("terms-dialog").close());
{
  let closedByBack = false;
  $("terms-dialog").addEventListener("close", () => {
    if (!closedByBack && history.state && history.state.terms) history.back(); // 버튼·Esc로 닫으면 쌓아 둔 기록을 되돌립니다
    closedByBack = false;
  });
  window.addEventListener("popstate", () => {
    const dlg = $("terms-dialog");
    if (dlg.open) { closedByBack = true; dlg.close(); }
  });
}

/* ===== 회원가입 ===== */
// 칸마다 따로 검사합니다. 각 함수는 통과하면 true, 오류 문구를 띄우면 false 를 돌려줍니다.
const signupChecks = {
  "su-id": () => {
    const sid = $("su-id").value.trim();
    return setErr("su-id", "su-id-err", !sid ? "학번을 입력하세요." : (!SID_RE.test(sid) ? "학번은 8자리 숫자입니다." : ""));
  },
  "su-name": () => setErr("su-name", "su-name-err", $("su-name").value.trim() ? "" : "이름을 입력하세요."),
  "su-email": () => {
    const email = $("su-email").value.trim().toLowerCase();
    let msg = "";
    if (!email) msg = "이메일을 입력하세요.";
    else if (!HANDONG_RE.test(email)) msg = "한동대학교 이메일(@handong.ac.kr)만 사용할 수 있습니다.";
    return setErr("su-email", "su-email-err", msg);
  },
  "su-pw": () => {
    const pw = $("su-pw").value;
    let msg = "";
    if (!pw) msg = "비밀번호를 입력하세요.";
    else if (pw.length < 8) msg = "비밀번호는 8자 이상이어야 합니다.";
    else if (!(/[a-zA-Z]/.test(pw) && /\d/.test(pw))) msg = "영문과 숫자를 모두 포함하세요.";
    return setErr("su-pw", "su-pw-err", msg);
  },
  "su-pw2": () => {
    const pw = $("su-pw").value, pw2 = $("su-pw2").value;
    return setErr("su-pw2", "su-pw2-err", !pw2 ? "비밀번호를 한 번 더 입력하세요." : (pw !== pw2 ? "비밀번호가 일치하지 않습니다." : ""));
  }
};
const touched = new Set(); // 한 번이라도 건드린 칸

// 가입 버튼을 눌렀을 때만 모든 칸을 검사합니다.
function validateSignup() {
  let ok = true;
  for (const id of Object.keys(signupChecks)) {
    touched.add(id);
    ok = signupChecks[id]() && ok;
  }
  const termsOk = $("su-terms").checked;
  $("su-terms-err").textContent = termsOk ? "" : "약관에 동의해야 가입할 수 있습니다.";
  return ok && termsOk;
}

for (const id of Object.keys(signupChecks)) {
  // 칸에서 나올 때, 그 칸만 검사합니다.
  $(id).addEventListener("blur", () => { touched.add(id); signupChecks[id](); });
  // 이미 건드린 칸은 입력하는 동안 바로 오류가 풀리거나 다시 뜹니다.
  $(id).addEventListener("input", () => {
    if (touched.has(id)) signupChecks[id]();
    if (id === "su-pw" && touched.has("su-pw2")) signupChecks["su-pw2"]();
  });
}
$("su-terms").addEventListener("change", () => {
  if ($("su-terms").checked) $("su-terms-err").textContent = "";
});

$("signup-form").addEventListener("submit", async (e) => {
  e.preventDefault();
  formError("signup-error", "");
  if (!validateSignup() || needConfig("signup-error")) return;

  const sid = $("su-id").value.trim();
  const name = $("su-name").value.trim();
  const email = $("su-email").value.trim().toLowerCase();
  const pw = $("su-pw").value;

  const btn = $("signup-btn");
  btn.disabled = true; btn.textContent = "가입하는 중…";
  holdDoneScreen = true;
  try {
    if (await emailForStudentId(sid)) {
      holdDoneScreen = false;
      setErr("su-id", "su-id-err", "이미 가입된 학번입니다. 로그인해 주세요.");
      return;
    }
    const cred = await createUserWithEmailAndPassword(auth, email, pw);
    const user = cred.user;
    // 학번 → 이메일 연결 저장. 같은 학번이 먼저 저장되어 있으면 실패하므로, 그때는 방금 만든 계정을 지웁니다.
    try {
      await setDoc(doc(db, "studentEmails", sid), { email: email, uid: user.uid });
    } catch (mapErr) {
      holdDoneScreen = false;
      try { await deleteUser(user); } catch (e) { /* 무시 */ }
      setErr("su-id", "su-id-err", "이미 가입된 학번입니다. 로그인해 주세요.");
      return;
    }
    await updateProfile(user, { displayName: name });
    let saveFailed = false;
    try {
      await setDoc(doc(db, "users", user.uid), {
        studentId: sid, name: name, email: email, createdAt: serverTimestamp()
      });
    } catch (dbErr) {
      saveFailed = true;
      console.error("가입 정보 저장 실패", dbErr);
    }
    await sendEmailVerification(user);
    await signOut(auth);
    $("signup-form").reset();
    $("meter").setAttribute("data-level", "0");
    $("meter-text").textContent = "비밀번호를 입력하면 강도가 표시됩니다.";
    showDone(
      "인증 메일을 보냈습니다",
      email + " 로 보낸 메일의 링크를 누르면 가입이 완료됩니다. 메일이 보이지 않으면 스팸함을 확인해 주세요." +
        (saveFailed ? " (가입 정보 저장은 실패했습니다. 관리자에게 문의해 주세요.)" : ""),
      "로그인 화면으로"
    );
  } catch (err) {
    holdDoneScreen = false;
    if (err && err.code === "auth/email-already-in-use") {
      setErr("su-email", "su-email-err", "이미 가입된 이메일입니다. 학번으로 로그인해 주세요.");
    } else {
      formError("signup-error", authMessage(err));
    }
  } finally {
    btn.disabled = false; btn.textContent = "가입하기";
  }
});
