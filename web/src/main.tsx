// 参照実装の入口。Filetto のコアと、React のアダプタの公開の API だけを使う。
// この画面は、写して自分のアプリに合わせて直すための見本でもある。
import { createRoot } from 'react-dom/client';
import { App } from './App';
import './app.css';

const container = document.getElementById('app');
if (container !== null) createRoot(container).render(<App />);
