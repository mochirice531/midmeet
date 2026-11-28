// Firebase 初始化（SDK 以原生 ES Module 從 gstatic CDN 載入，不需打包工具）
import { initializeApp } from 'https://www.gstatic.com/firebasejs/12.6.0/firebase-app.js';
import { firebaseConfig } from './firebase-config.js';

/** firebase-config.js 是否已填入設定 */
export const isConfigured = Boolean(firebaseConfig.apiKey && firebaseConfig.projectId && firebaseConfig.appId);

export const app = isConfigured ? initializeApp(firebaseConfig) : null;
