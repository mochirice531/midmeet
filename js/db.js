// 資料：Cloud Firestore
import {
  getFirestore, doc, getDoc, setDoc, serverTimestamp,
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
