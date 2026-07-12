// Claude Navigate v0.6.0 service worker
// 役割はひとつだけ: content script(⚙ボタン)からの依頼で設定ページを開く。
// content scriptからは chrome.runtime.openOptionsPage() を直接呼べないための中継。
chrome.runtime.onMessage.addListener((msg) => {
  if (msg && msg.type === 'open-options') {
    chrome.runtime.openOptionsPage();
  }
});
