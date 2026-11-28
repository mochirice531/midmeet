// 資料：Cloud Firestore
import {
  getFirestore, doc, getDoc, setDoc, addDoc, updateDoc, deleteDoc, collection, query, orderBy, limit, getDocs,
  serverTimestamp,
} from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-firestore.js';
import { app } from './firebase.js';

const db = app ? getFirestore(app) : null;

/** 登入後建立或更新 users/{uid}；createdAt 只在第一次寫入 */
export async function ensureUserProfile(user) {
  if (!db || !user) return;
  const ref = doc(db, 'users', user.uid);
  const snap = await getDoc(ref);
  const profile = {
    displayName: user.displayName ?? '',
    email: user.email ?? '',
    photoURL: user.photoURL ?? '',
  };
  if (!snap.exists()) {
    await setDoc(ref, { ...profile, createdAt: serverTimestamp() });
  } else {
    const d = snap.data();
    if (d.displayName !== profile.displayName || d.email !== profile.email || d.photoURL !== profile.photoURL) {
      await setDoc(ref, profile, { merge: true });
    }
  }
}

// ---------- 聚會 users/{uid}/meetups/{id} ----------
const meetupsCol = (uid) => collection(db, 'users', uid, 'meetups');

/** Firestore 不接受 undefined；用 JSON 往返去掉 undefined 欄位 */
const clean = (v) => JSON.parse(JSON.stringify(v));

/**
 * 新增或更新聚會
 * @param {string} uid
 * @param {string|null} id  null 表示新增
 * @param {{name,profile,mode,category,participants,result,aiNote}} data
 * @returns {Promise<string>} 聚會 id
 */
export async function saveMeetup(uid, id, data) {
  if (!db) throw new Error('尚未設定 Firebase');
  const body = {
    name: data.name,
    profile: data.profile,
    mode: data.mode,
    category: clean(data.category),
    participants: clean(data.participants),
    result: data.result ? clean(data.result) : null,
    aiNote: data.aiNote ?? null,
    updatedAt: serverTimestamp(),
  };
  if (id) {
    await updateDoc(doc(meetupsCol(uid), id), body); // createdAt 不動
    return id;
  }
  const ref = await addDoc(meetupsCol(uid), { ...body, createdAt: serverTimestamp() });
  return ref.id;
}

/** 列出自己的聚會（最近更新的在前） */
export async function listMeetups(uid, max = 50) {
  if (!db) return [];
  const snap = await getDocs(query(meetupsCol(uid), orderBy('updatedAt', 'desc'), limit(max)));
  return snap.docs.map((d) => ({ id: d.id, ...d.data() }));
}

export async function deleteMeetup(uid, id) {
  if (!db) throw new Error('尚未設定 Firebase');
  await deleteDoc(doc(meetupsCol(uid), id));
}

// ---------- 候選地點快取 poiCache/{key} ----------
const POI_TTL_MS = 7 * 24 * 3600 * 1000;
const POI_MAX = 3000; // 與 firestore.rules 一致

export const firestorePoiCache = {
  async get(key) {
    if (!db) return null;
    const snap = await getDoc(doc(db, 'poiCache', key));
    if (!snap.exists()) return null;
    const { pois, fetchedAt } = snap.data();
    const t = fetchedAt?.toMillis?.() ?? 0;
    return Date.now() - t > POI_TTL_MS ? null : pois;
  },
  async set(key, pois) {
    if (!db || pois.length > POI_MAX) return;
    await setDoc(doc(db, 'poiCache', key), { pois: clean(pois), fetchedAt: serverTimestamp() });
  },
};
