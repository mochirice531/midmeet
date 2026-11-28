// 登入：Firebase Authentication（Google 登入）
import {
  getAuth, GoogleAuthProvider, onAuthStateChanged, signInWithPopup, signInWithRedirect, signOut,
} from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-auth.js';
import { app } from './firebase.js';

const auth = app ? getAuth(app) : null;
if (auth) auth.languageCode = 'zh-TW';

/** 監聽登入狀態；cb(user|null) */
export function watchAuth(cb) {
  if (!auth) { cb(null); return () => {}; }
  return onAuthStateChanged(auth, cb);
}

export function currentUser() {
  return auth?.currentUser ?? null;
}

/** 以 Google 帳號登入：先用彈出視窗，被瀏覽器擋住時改用整頁轉址 */
export async function signInWithGoogle() {
  if (!auth) throw new Error('尚未設定 Firebase');
  const provider = new GoogleAuthProvider();
  provider.setCustomParameters({ prompt: 'select_account' });
  try {
    return await signInWithPopup(auth, provider);
  } catch (err) {
    if (err.code === 'auth/popup-blocked' || err.code === 'auth/operation-not-supported-in-this-environment') {
      return signInWithRedirect(auth, provider);
    }
    throw new Error(authErrorMessage(err));
  }
}

export function signOutUser() {
  return auth ? signOut(auth) : Promise.resolve();
}

function authErrorMessage(err) {
  switch (err.code) {
    case 'auth/popup-closed-by-user':
    case 'auth/cancelled-popup-request':
      return '已取消登入';
    case 'auth/unauthorized-domain':
      return '這個網址尚未加入 Firebase「授權網域」';
    case 'auth/operation-not-allowed':
    case 'auth/configuration-not-found':
      return 'Firebase 尚未啟用 Google 登入（主控台 → Authentication → 登入方式）';
    case 'auth/network-request-failed':
      return '網路連線失敗，請稍後再試';
    default:
      return `登入失敗（${err.code || err.message}）`;
  }
}
