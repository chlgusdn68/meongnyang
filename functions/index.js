// 멍냥마을 폰 알림 서버: 새 채팅 · 알림함 · 키워드 · 우리 동네 실종 글이 생기면 폰으로 알려 줌
const { onDocumentCreated, onDocumentWritten } = require("firebase-functions/v2/firestore");
const { setGlobalOptions } = require("firebase-functions/v2");
const admin = require("firebase-admin");

admin.initializeApp();
setGlobalOptions({ region: "asia-northeast3", maxInstances: 5 });   // 서울 (Firestore와 같은 곳)
const db = admin.firestore();

const BAD = ["messaging/registration-token-not-registered", "messaging/invalid-registration-token", "messaging/invalid-argument"];
const cut = (s, n) => { s = String(s || ""); return s.length > n ? s.slice(0, n - 1) + "…" : s; };

// 한 사람의 모든 기기로 보내기 (없어진 기기는 지우기)
async function pushTo(uid, msg) {
  if (!uid) return;
  if (msg.type) {
    const pref = await db.collection("push").doc(uid).get().catch(() => null);
    if (pref && pref.exists && (pref.get("off") || {})[msg.type]) return;   // 이 종류는 끈 사람
  }
  const col = db.collection("push").doc(uid).collection("tokens");
  const snap = await col.limit(10).get();
  const tokens = snap.docs.map(d => d.id);
  if (!tokens.length) return;
  const data = { title: cut(msg.title, 60), body: cut(msg.body, 140), url: msg.url || "./", tag: msg.tag || "meongnyang" };
  const res = await admin.messaging().sendEachForMulticast({
    tokens,
    data,
    webpush: { headers: { Urgency: "high", TTL: "86400" } }
  });
  await Promise.all(res.responses.map((r, i) =>
    !r.success && r.error && BAD.includes(r.error.code) ? col.doc(tokens[i]).delete() : null));
}

// 1:1 채팅 새 메시지 → 상대에게
exports.onDm = onDocumentCreated("rooms/{roomId}/msgs/{msgId}", async e => {
  const m = e.data && e.data.data();
  if (!m) return;
  const room = (await db.collection("rooms").doc(e.params.roomId).get()).data();
  if (!room || room.demo) return;
  const peer = (room.members || []).find(u => u !== m.uid);
  if (!peer || (room.mute && room.mute[peer])) return;
  const nick = ((room.info || {})[m.uid] || {}).nick || "이웃";
  const body = m.img ? "📷 사진을 보냈어요" : m.plan ? `📅 약속: ${m.plan.when} · ${m.plan.place}` : m.text;
  await pushTo(peer, { title: `💬 ${nick}`, body, type: "chat", url: "./#room/" + e.params.roomId, tag: "room_" + e.params.roomId });
});

// 알림함에 새 알림 → 그 사람에게
const NOTE = {
  cmt: n => `💬 ${n.nick}님이 ${/^talk:/.test(n.ref || "") ? "이야기" : "펫스타"}에 댓글을 남겼어요`,
  reply: n => `↪️ ${n.nick}님이 내 댓글에 답글을 남겼어요`,
  like: n => /^talk:/.test(n.ref || "") ? `🤍 ${n.nick}님이 이야기에 공감했어요` : `🐾 ${n.nick}님이 펫스타에 발바닥을 눌렀어요`,
  review: n => `⭐ ${n.nick}님이 거래 후기를 보냈어요`,
  walk: n => `🦮 ${n.nick}님이 모임에 참여했어요`
};
exports.onNote = onDocumentCreated("notes/{uid}/items/{id}", async e => {
  const n = e.data && e.data.data();
  if (!n || !NOTE[n.type]) return;
  const [k, id] = String(n.ref || "").split(":");
  const url = (k === "star" || k === "talk") && id ? `./#${k}/${id}` : "./#notes";
  await pushTo(e.params.uid, { title: NOTE[n.type](n), body: n.text || "눌러서 확인해 보세요", type: "note", url, tag: n.type === "like" ? "like_" + id : "note" });
});

// 마켓 새 물건 → 키워드 알림을 걸어 둔 사람에게
const norm = s => String(s || "").toLowerCase().replace(/\s+/g, "");
exports.onUsed = onDocumentCreated("used/{id}", async e => {
  const x = e.data && e.data.data();
  if (!x || x.demo) return;
  const text = norm(`${x.name} ${x.town} ${x.body || ""}`);
  const alerts = await db.collection("alerts").limit(2000).get();
  const jobs = [];
  alerts.forEach(a => {
    if (a.id === x.uid) return;
    const hit = (a.get("words") || []).find(w => norm(w).length >= 2 && text.includes(norm(w)));
    if (hit) jobs.push(pushTo(a.id, { title: `🔔 '${hit}' 새 물건이 올라왔어요`, body: `${x.name} · ${x.price} · ${x.town}`, type: "kw", url: "./#p/used/" + e.params.id, tag: "kw_" + e.params.id }));
  });
  await Promise.all(jobs);
});

// 실종 · 목격 글 → 같은 구에 사는 이웃에게
exports.onLost = onDocumentCreated("lost/{id}", async e => {
  const x = e.data && e.data.data();
  if (!x) return;
  const gu = String(x.town || "").split(" ")[0];
  if (gu.length < 2) return;
  const users = await db.collection("users").where("town", ">=", gu).where("town", "<=", gu + "").limit(1000).get();
  const title = x.type === "seen" ? `👀 ${gu}에서 이런 아이를 봤대요` : `🚨 ${gu}에서 아이를 찾고 있어요`;
  await Promise.all(users.docs.filter(u => u.id !== x.uid).map(u =>
    pushTo(u.id, { title, body: `${x.title} · ${x.place} (${x.desc})`, type: "lost", url: "./#lost/" + e.params.id, tag: "lost_" + e.params.id })));
});

// 관리자 통계: 가입자 · 접속자 · 글 수 (관리자만)
const { onCall, HttpsError } = require("firebase-functions/v2/https");
const ADMIN_UID = "ag6xAUzWiUZSmVmcquw3S2mUDoE2";
const KST = 9 * 3600000;
const dayKey = ms => new Date(ms + KST).toISOString().slice(0, 10);   // 한국 날짜

// 새 신고 → 관리자 폰으로 바로
const KIND_KO = { used: "마켓", pets: "유기펫", chat: "채팅", dm: "1:1 채팅", star: "펫스타", walk: "산책 모임", lost: "실종·목격", places: "추천 장소", talk: "이야기" };
exports.onReport = onDocumentCreated("reports/{id}", async e => {
  const r = e.data && e.data.data();
  if (!r) return;
  const open = await db.collection("reports").limit(50).get().catch(() => null);
  const n = open && !open.empty ? open.size : 0;
  // 같은 글에 서로 다른 이웃 3명이 신고하면 자동으로 숨기기 (관리자가 확인 후 풀거나 지움)
  let hid = false;
  if (POST_KINDS.includes(r.kind) && r.kind !== "chat" && /^[\w-]{1,40}$/.test(String(r.postId || ""))) {
    const same = await db.collection("reports").where("postId", "==", r.postId).limit(10).get().catch(() => null);
    const who = new Set(same ? same.docs.filter(d => d.get("kind") === r.kind).map(d => d.get("uid")) : []);
    if (who.size >= 3) {
      const ref = db.collection(r.kind).doc(r.postId);
      const p = await ref.get();
      if (p.exists && p.get("hidden") !== true && p.get("uid") !== ADMIN_UID) { await ref.update({ hidden: true }); hid = true; }
    }
  }
  await pushTo(ADMIN_UID, {
    title: `🚩 ${hid ? "신고 3번 · 글을 숨겼어요" : "새 신고"} · ${KIND_KO[r.kind] || "글"}`,
    body: `사유: ${r.reason || "-"}${n > 1 ? ` (처리 안 한 신고 ${n}건)` : ""}`,
    url: "./#admin",
    tag: "report"
  });
});

exports.adminStats = onCall(async req => {
  if (!req.auth || req.auth.uid !== ADMIN_UID) throw new HttpsError("permission-denied", "관리자만 볼 수 있어요");
  const now = Date.now();
  const today = dayKey(now);
  const days = [...Array(14)].map((_, i) => dayKey(now - (13 - i) * 86400000));
  const join = Object.fromEntries(days.map(d => [d, 0]));
  let members = 0, guests = 0, half = 0, newToday = 0, new7 = 0, activeToday = 0, active7 = 0;
  // 회원 = 프로필(닉네임)까지 만든 사람
  const done = new Set((await db.collection("users").select().get()).docs.map(d => d.id));

  // 계정 목록: 프로필까지 = 회원, 휴대폰 인증만 하고 멈춤 = 가입 중단, 나머지 = 둘러보기 손님
  let page;
  do {
    page = await admin.auth().listUsers(1000, page && page.pageToken);
    page.users.forEach(u => {
      if (!done.has(u.uid)) { if (u.phoneNumber) half++; else guests++; return; }
      members++;
      const made = Date.parse(u.metadata.creationTime);
      const seen = Date.parse(u.metadata.lastRefreshTime || u.metadata.lastSignInTime || u.metadata.creationTime);
      const dk = dayKey(made);
      if (dk in join) join[dk]++;
      if (dk === today) newToday++;
      if (now - made < 7 * 86400000) new7++;
      if (dayKey(seen) === today) activeToday++;
      if (now - seen < 7 * 86400000) active7++;
    });
  } while (page.pageToken);

  // 글 수 (전체 · 오늘)
  const since = admin.firestore.Timestamp.fromMillis(Date.parse(today + "T00:00:00+09:00"));
  const kinds = ["used", "pets", "star", "lost", "places", "reviews"];
  const posts = {};
  await Promise.all(kinds.map(async k => {
    const [all, t] = await Promise.all([
      db.collection(k).count().get(),
      db.collection(k).where("createdAt", ">=", since).count().get()
    ]);
    posts[k] = { all: all.data().count, today: t.data().count };
  }));
  const [rooms, reports, bans, profiles, push] = await Promise.all([
    db.collection("rooms").count().get(),
    db.collection("reports").count().get(),
    db.collection("bans").count().get(),
    db.collection("users").count().get(),
    db.collectionGroup("tokens").count().get()
  ]);
  return {
    members, guests, half, profiles: profiles.data().count, newToday, new7, activeToday, active7,
    join: days.map(d => ({ d, n: join[d] })),
    posts, rooms: rooms.data().count, reports: reports.data().count, bans: bans.data().count, push: push.data().count,
    at: now
  };
});

// 건강 수첩: 매일 아침 9시, 오늘·내일이 날짜인 기록을 알려 줌
const { onSchedule } = require("firebase-functions/v2/scheduler");
const kstKey = ms => new Date(ms + 9 * 3600000).toISOString().slice(0, 10);
exports.healthDaily = onSchedule({ schedule: "0 9 * * *", timeZone: "Asia/Seoul" }, async () => {
  const today = kstKey(Date.now());
  const tomorrow = kstKey(Date.now() + 86400000);
  const snap = await db.collection("health").where("remind", "array-contains", today).limit(500).get();
  await Promise.all(snap.docs.map(async d => {
    const items = d.get("items") || [];
    const now = items.filter(x => x.next && kstKey(x.next) === today);
    const soon = items.filter(x => x.next && kstKey(x.next) === tomorrow);
    const pick = now.length ? now : soon;
    if (!pick.length) return;
    const who = x => (x.pet ? x.pet + " " : "") + x.name;
    const title = now.length ? `💉 오늘은 ${who(pick[0])} 날이에요` : `💉 내일은 ${who(pick[0])} 날이에요`;
    const body = pick.length > 1 ? `외 ${pick.length - 1}개 일정이 있어요. 눌러서 확인해 보세요` : "잊지 말고 챙겨 주세요 🐾 다 하면 ‘했어요’를 눌러 주세요";
    await pushTo(d.id, { title, body, type: "health", url: "./#health", tag: "health" });
  }));
});

// 카카오 로그인: 카카오가 준 코드 → 카카오 회원번호 확인 → 멍냥마을 출입증(커스텀 토큰)
// 키는 functions/.env 의 KAKAO_REST_KEY (깃허브에 올리지 않음)
const OK_BACK = ["https://chlgusdn68.github.io/meongnyang/", "https://meongnyang-maeul.web.app/", "http://localhost:8123/"];
exports.kakaoLogin = onCall(async req => {
  const { code, redirectUri } = req.data || {};
  const key = process.env.KAKAO_REST_KEY;
  if (!key) throw new HttpsError("failed-precondition", "카카오 로그인 준비 중이에요");
  if (typeof code !== "string" || code.length > 512 || !OK_BACK.includes(redirectUri)) throw new HttpsError("invalid-argument", "잘못된 요청이에요");
  const form = new URLSearchParams({ grant_type: "authorization_code", client_id: key, redirect_uri: redirectUri, code });
  if (process.env.KAKAO_SECRET) form.set("client_secret", process.env.KAKAO_SECRET);
  const t = await fetch("https://kauth.kakao.com/oauth/token", { method: "POST", headers: { "Content-Type": "application/x-www-form-urlencoded;charset=utf-8" }, body: form });
  const tj = await t.json();
  if (!t.ok || !tj.access_token) throw new HttpsError("unauthenticated", "카카오 확인에 실패했어요");
  const u = await fetch("https://kapi.kakao.com/v2/user/me", { headers: { Authorization: "Bearer " + tj.access_token } });
  const uj = await u.json();
  if (!u.ok || !uj.id) throw new HttpsError("unauthenticated", "카카오 확인에 실패했어요");
  const token = await admin.auth().createCustomToken("kakao:" + uj.id);
  return { token, nick: cut((uj.properties && uj.properties.nickname) || "", 12) };
});

// 카카오 연결 끊기: 카카오에서 멍냥마을 연결을 끊으면 탈퇴와 똑같이 지움
// 카카오가 보낸 요청인지 어드민 키로 확인 (functions/.env 의 KAKAO_ADMIN_KEY)
const { onRequest } = require("firebase-functions/v2/https");
const POST_KINDS = ["used", "pets", "chat", "star", "walk", "lost", "places", "talk"];
async function wipeUser(uid) {
  for (const k of [...POST_KINDS, "goods"]) {
    const s = await db.collection(k).where("uid", "==", uid).limit(400).get();
    if (!s.empty) { const b = db.batch(); s.docs.forEach(d => b.delete(d.ref)); await b.commit(); }
  }
  const u = await db.doc("users/" + uid).get();
  const nick = u.exists ? String(u.get("nick") || "").toLowerCase() : "";
  const b = db.batch();
  if (nick) {
    const n = await db.doc("nicknames/" + nick).get();
    if (n.exists && n.get("uid") === uid) b.delete(n.ref);
  }
  ["users", "health", "alerts", "wish", "biz", "bizApply"].forEach(c => b.delete(db.doc(`${c}/${uid}`)));
  await b.commit();
  await db.recursiveDelete(db.collection("push").doc(uid));
  await db.recursiveDelete(db.collection("notes").doc(uid));
  await admin.auth().deleteUser(uid).catch(e => { if (e.code !== "auth/user-not-found") throw e; });
}
exports.kakaoUnlink = onRequest(async (req, res) => {
  const key = process.env.KAKAO_ADMIN_KEY;
  if (!key || req.get("Authorization") !== "KakaoAK " + key) { res.status(401).send("no"); return; }
  const q = { ...(req.query || {}), ...(typeof req.body === "object" ? req.body : {}) };
  const id = String(q.user_id || "");
  if (!/^[0-9]{1,20}$/.test(id)) { res.status(400).send("bad"); return; }
  try {
    await wipeUser("kakao:" + id);
    console.log("카카오 연결 끊기 처리:", q.referrer_type || "");
    res.status(200).send("ok");
  } catch (e) {
    console.error("카카오 연결 끊기 실패:", e);
    res.status(500).send("error");
  }
});

// 업체 입점 신청 → 관리자에게, 승인·반려 → 사장님에게
exports.onBizApply = onDocumentWritten("bizApply/{uid}", async e => {
  const b = e.data.before.exists ? e.data.before.data() : null;
  const a = e.data.after.exists ? e.data.after.data() : null;
  if (!a) return;
  const uid = e.params.uid;
  const ms = x => (x && x.createdAt && x.createdAt.toMillis ? x.createdAt.toMillis() : 0);
  if (a.state === "wait" && (!b || b.state !== "wait" || ms(b) !== ms(a))) {
    await pushTo(ADMIN_UID, { title: "🏪 새 업체 입점 신청", body: `${a.name || ""} · ${a.cat || ""} · ${a.town || ""}`, url: "./#admin", tag: "biz" });
  } else if (b && b.state === "wait" && a.state === "ok") {
    await pushTo(uid, { type: "note", title: "🎉 업체 입점이 승인됐어요", body: `${a.name || ""} · 이제 스토어에 상품을 올리고 동네 혜택을 걸 수 있어요`, url: "./", tag: "biz" });
  } else if (b && b.state === "wait" && a.state === "no") {
    await pushTo(uid, { type: "note", title: "업체 입점 신청 결과", body: a.note ? `다시 확인이 필요해요: ${a.note}` : "신청 내용을 다시 확인해 주세요", url: "./", tag: "biz" });
  }
});

// ===== 스토어 결제 (포트원 V2 · KG이니시스) =====
// 주문은 서버만 만들고 고쳐요 (가격·금액을 이웃 폰에서 바꿀 수 없게). 한 주문 = 한 업체.
const { FieldValue } = require("firebase-admin/firestore");
const STORE_CATS = ["스토어", "용품점", "수제간식"];
// PORTONE_SECRET: 포트원 콘솔 > 결제 연동 > 식별코드·API Keys의 V2 API Secret (functions/.env 에만 둬요)
// PAY_LIVE=1: 이니시스 계약 후 실연동으로 바꾸면 넣어요 (없으면 시험 결제로 표시)
const PO_API = "https://api.portone.io";
const poHead = () => ({ Authorization: "PortOne " + (process.env.PORTONE_SECRET || ""), "Content-Type": "application/json" });
const payLive = () => process.env.PAY_LIVE === "1";
const saleOf = g => Math.round(g.price * (1 - (g.off || 0) / 100) / 10) * 10;
const won = n => Number(n || 0).toLocaleString("ko-KR") + "원";
const bad = (m, c = "invalid-argument") => new HttpsError(c, m);
const needUid = req => { const u = req.auth && req.auth.uid; if (!u) throw bad("로그인이 필요해요.", "unauthenticated"); return u; };
const clip = (v, n) => String(v == null ? "" : v).trim().slice(0, n);

exports.orderCreate = onCall(async req => {
  const uid = needUid(req);
  const [u, ban] = await Promise.all([db.doc("users/" + uid).get(), db.doc("bans/" + uid).get()]);
  if (!u.exists) throw bad("회원만 주문할 수 있어요.", "permission-denied");
  if (ban.exists) throw bad("이용이 정지된 계정이에요.", "permission-denied");
  const d = req.data || {};
  const items = Array.isArray(d.items) ? d.items.slice(0, 30) : [];
  const s = d.ship || {};
  const ship = { name: clip(s.name, 20), phone: clip(s.phone, 20), addr: clip(s.addr, 120), memo: clip(s.memo, 60) };
  if (!ship.name) throw bad("받는 분 이름을 적어 주세요.");
  if (!/^[0-9+\- ]{9,20}$/.test(ship.phone)) throw bad("받는 분 연락처를 확인해 주세요.");
  if (ship.addr.length < 5) throw bad("배송 주소를 적어 주세요.");
  const rows = [];
  let seller = null;
  for (const it of items) {
    const qty = Math.floor(Number(it && it.qty));
    if (!(qty >= 1 && qty <= 99)) throw bad("수량을 확인해 주세요.");
    if (!/^[\w-]{1,40}$/.test(String(it.gid || ""))) throw bad("상품을 확인해 주세요.");
    const g = await db.doc("goods/" + it.gid).get();
    if (!g.exists) throw bad("판매가 끝난 상품이 있어요. 장바구니를 확인해 주세요.", "not-found");
    const x = g.data();
    if (seller && x.uid !== seller) throw bad("한 번에 한 업체 상품만 주문할 수 있어요.");
    seller = x.uid;
    const ph = (x.photos || [])[0];
    rows.push({ gid: g.id, name: clip(x.name, 40), price: saleOf(x), qty, pic: ph ? (ph.t || ph.u || "") : "", fee: x.free ? 0 : (Number.isInteger(x.shipFee) ? x.shipFee : 3000) });
  }
  if (!rows.length) throw bad("주문할 상품이 없어요.");
  if (seller === uid) throw bad("우리 업체 상품은 주문할 수 없어요.");
  const b = await db.doc("biz/" + seller).get();
  if (!b.exists || !STORE_CATS.includes(b.get("cat"))) throw bad("지금은 판매하지 않는 업체예요.", "failed-precondition");
  const goodsSum = rows.reduce((n, r) => n + r.price * r.qty, 0);
  const shipFee = Math.max(0, ...rows.map(r => r.fee));
  const amount = goodsSum + shipFee;
  if (amount < 100 || amount > 5000000) throw bad("결제 금액을 확인해 주세요.");
  const orderName = cut(rows.length > 1 ? `${rows[0].name} 외 ${rows.length - 1}건` : rows[0].name, 100);
  const ref = db.collection("orders").doc();
  await ref.set({
    uid, nick: u.get("nick") || "", seller, biz: b.get("name") || "", items: rows.map(({ fee, ...r }) => r),
    goodsSum, shipFee, amount, orderName, status: "wait", ship, test: !payLive(),
    createdAt: FieldValue.serverTimestamp()
  });
  return { orderId: ref.id, amount, orderName };
});

exports.orderConfirm = onCall(async req => {
  const uid = needUid(req);
  const d = req.data || {};
  const orderId = clip(d.orderId, 64);
  if (!/^[\w-]{6,64}$/.test(orderId)) throw bad("결제 정보가 올바르지 않아요.");
  if (!process.env.PORTONE_SECRET) throw bad("결제 서버 설정이 아직 안 됐어요.", "failed-precondition");
  const ref = db.doc("orders/" + orderId);
  const o = await ref.get();
  if (!o.exists || o.get("uid") !== uid) throw bad("주문을 찾지 못했어요.", "not-found");
  if (o.get("status") === "paid") return { ok: true };
  if (o.get("status") !== "wait") throw bad("이미 처리된 주문이에요.", "failed-precondition");
  // 결제 금액은 폰이 아니라 포트원에서 직접 확인해요 (주문 번호 = 결제 번호)
  const r = await fetch(`${PO_API}/payments/${encodeURIComponent(orderId)}`, { headers: poHead() });
  const j = await r.json().catch(() => ({}));
  if (!r.ok) throw bad(j.message || "결제를 확인하지 못했어요.", "aborted");
  const total = j.amount && j.amount.total;
  if (j.status !== "PAID") throw bad("결제가 끝나지 않았어요.", "aborted");
  if (total !== o.get("amount")) {
    await ref.update({ failMsg: `금액 다름 (결제 ${total})` });
    throw bad("결제 금액이 주문과 달라요. 문의해 주세요.", "aborted");
  }
  const test = !(j.channel && j.channel.type === "LIVE");
  await ref.update({
    status: "paid", paymentKey: orderId, pgTx: cut(j.pgTxId || j.transactionId || "", 80), test,
    method: cut((j.method && (j.method.type || "")) === "PaymentMethodCard" ? "카드" : (j.method && j.method.type) || "", 20),
    receipt: j.receiptUrl || "", paidAt: FieldValue.serverTimestamp()
  });
  const x = o.data();
  const amount = x.amount;
  await pushTo(x.seller, { type: "note", title: `🛒 새 주문${test ? " (시험)" : ""}`, body: `${x.orderName} · ${won(amount)} · ${x.ship.name}님`, url: "./#sales", tag: "order" });
  return { ok: true };
});

// 주문 진행: drop(결제 안 한 주문 지우기) · ship(발송) · done(구매 확정) · refund(환불 요청) · cancel(취소·환불)
exports.orderAct = onCall(async req => {
  const uid = needUid(req);
  const d = req.data || {};
  const act = String(d.act || "");
  const orderId = clip(d.orderId, 64);
  if (!/^[\w-]{6,64}$/.test(orderId)) throw bad("주문을 확인해 주세요.");
  const ref = db.doc("orders/" + orderId);
  const o = await ref.get();
  if (!o.exists) throw bad("주문을 찾지 못했어요.", "not-found");
  const x = o.data();
  const buyer = x.uid === uid, seller = x.seller === uid, boss = uid === ADMIN_UID;
  if (!buyer && !seller && !boss) throw bad("내 주문이 아니에요.", "permission-denied");
  const st = x.status;
  const toBuyer = (title, body) => pushTo(x.uid, { type: "note", title, body, url: "./#orders/" + orderId, tag: "order" });
  const toSeller = (title, body) => pushTo(x.seller, { type: "note", title, body, url: "./#sales", tag: "order" });

  if (act === "drop") {
    if (!buyer || st !== "wait") throw bad("지울 수 없는 주문이에요.", "failed-precondition");
    await ref.delete();
    return { ok: true };
  }
  if (act === "ship") {
    if (!(seller || boss) || st !== "paid") throw bad("발송할 수 있는 주문이 아니에요.", "failed-precondition");
    const track = { co: clip(d.co, 20), no: clip(d.no, 40) };
    if (!track.co || !track.no) throw bad("택배사와 송장번호를 적어 주세요.");
    await ref.update({ status: "ship", track, shipAt: FieldValue.serverTimestamp() });
    await toBuyer("📦 상품이 출발했어요", `${x.orderName} · ${track.co} ${track.no}`);
    return { ok: true };
  }
  if (act === "done") {
    if (!buyer || st !== "ship") throw bad("구매 확정할 수 없는 주문이에요.", "failed-precondition");
    await ref.update({ status: "done", doneAt: FieldValue.serverTimestamp() });
    await toSeller("✅ 구매 확정", `${x.orderName} · ${won(x.amount)}`);
    return { ok: true };
  }
  if (act === "refund") {
    if (!buyer || st !== "ship") throw bad("환불을 요청할 수 없는 주문이에요.", "failed-precondition");
    const reason = clip(d.reason, 100);
    if (!reason) throw bad("환불 사유를 적어 주세요.");
    await ref.update({ refundReq: reason, refundAt: FieldValue.serverTimestamp() });
    await toSeller("↩️ 환불 요청", `${x.orderName} · ${reason}`);
    return { ok: true };
  }
  if (act === "cancel") {
    // 이웃: 발송 전까지 바로 취소 · 사장님/관리자: 발송 후에도 환불 처리
    if (!(buyer && st === "paid") && !((seller || boss) && (st === "paid" || st === "ship"))) throw bad("취소할 수 없는 주문이에요. 업체에 환불을 요청해 주세요.", "failed-precondition");
    const reason = clip(d.reason, 100) || (buyer ? "구매자 취소" : "판매자 취소");
    const r = await fetch(`${PO_API}/payments/${encodeURIComponent(x.paymentKey || orderId)}/cancel`, {
      method: "POST", headers: poHead(), body: JSON.stringify({ reason })
    });
    const j = await r.json().catch(() => ({}));
    if (!r.ok && j.type !== "PAYMENT_ALREADY_CANCELLED") throw bad(j.message || "결제를 취소하지 못했어요.", "aborted");
    await ref.update({ status: "cancel", cancelReason: reason, cancelBy: buyer ? "buyer" : boss && !seller ? "admin" : "seller", cancelAt: FieldValue.serverTimestamp() });
    if (buyer) await toSeller("주문이 취소됐어요", `${x.orderName} · ${reason}`);
    else await toBuyer("💸 주문이 취소·환불됐어요", `${x.orderName} · ${won(x.amount)} · ${reason}`);
    return { ok: true };
  }
  throw bad("알 수 없는 요청이에요.");
});
