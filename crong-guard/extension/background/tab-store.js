// 세션 저장소 (설계서 3.1.2). chrome.storage.session: 메모리에만 남고 디스크에는 쓰이지 않는다.
// 서비스 워커만 읽고 쓴다. 같은 탭에 대한 읽기-쓰기는 순서대로 처리해 서로 덮어쓰지 않게 한다.
const key = (tabId) => `tab:${tabId}`;
const locks = new Map();

function withLock(tabId, fn) {
  const prev = locks.get(tabId) || Promise.resolve();
  const next = prev.catch(() => {}).then(fn);
  locks.set(tabId, next);
  next
    .finally(() => {
      if (locks.get(tabId) === next) locks.delete(tabId);
    })
    .catch(() => {});
  return next;
}

async function read(tabId) {
  const o = await chrome.storage.session.get(key(tabId));
  return o[key(tabId)] || null;
}

export const tabStore = {
  get: (tabId) => read(tabId),
  // fn(현재값) -> 바꿀 항목. 읽고 쓰는 사이에 다른 갱신이 끼어들지 못한다
  update: (tabId, fn) =>
    withLock(tabId, async () => {
      const cur = (await read(tabId)) || {};
      const part = await fn(cur);
      const next = { ...cur, ...(part || {}) };
      if (part) await chrome.storage.session.set({ [key(tabId)]: next });
      return next;
    }),
  // 바뀐 항목만 덮어쓴다
  patch: (tabId, partial) => tabStore.update(tabId, () => partial),
  clear: (tabId) => withLock(tabId, () => chrome.storage.session.remove(key(tabId))),
};
