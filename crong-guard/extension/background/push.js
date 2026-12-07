// 패널이 열려 있으면 TAB_STATE를 보낸다. 닫혀 있으면 받는 쪽이 없어 실패하므로 무시하고,
// 패널은 다시 열릴 때 GET_STATE로 읽는다 (설계서 pushState).
import { tabStore } from './tab-store.js';

export async function pushState(tabId, kind) {
  const state = kind === 'reset' ? null : await tabStore.get(tabId);
  try {
    await chrome.runtime.sendMessage({ type: 'TAB_STATE', tabId, kind, state });
  } catch {
    /* 패널이 닫혀 있음 */
  }
}
