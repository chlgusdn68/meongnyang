// 멍냥마을 폰 알림 서버: 새 채팅 · 알림함 · 키워드 · 우리 동네 실종 글이 생기면 폰으로 알려 줌
const { onDocumentCreated } = require("firebase-functions/v2/firestore");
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
  await pushTo(peer, { title: `💬 ${nick}`, body, url: "./#room/" + e.params.roomId, tag: "room_" + e.params.roomId });
});

// 알림함에 새 알림 → 그 사람에게
const NOTE = {
  cmt: n => `💬 ${n.nick}님이 펫스타에 댓글을 남겼어요`,
  like: n => `🐾 ${n.nick}님이 펫스타에 발바닥을 눌렀어요`,
  review: n => `⭐ ${n.nick}님이 거래 후기를 보냈어요`,
  walk: n => `🦮 ${n.nick}님이 모임에 참여했어요`
};
exports.onNote = onDocumentCreated("notes/{uid}/items/{id}", async e => {
  const n = e.data && e.data.data();
  if (!n || !NOTE[n.type]) return;
  const [k, id] = String(n.ref || "").split(":");
  const url = k === "star" && id ? "./#star/" + id : "./#notes";
  await pushTo(e.params.uid, { title: NOTE[n.type](n), body: n.text || "눌러서 확인해 보세요", url, tag: n.type === "like" ? "like_" + id : "note" });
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
    if (hit) jobs.push(pushTo(a.id, { title: `🔔 '${hit}' 새 물건이 올라왔어요`, body: `${x.name} · ${x.price} · ${x.town}`, url: "./#p/used/" + e.params.id, tag: "kw_" + e.params.id }));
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
    pushTo(u.id, { title, body: `${x.title} · ${x.place} (${x.desc})`, url: "./#lost/" + e.params.id, tag: "lost_" + e.params.id })));
});
