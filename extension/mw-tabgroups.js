// movie-watcher 봇(src/browser.ts)이 이 서비스 워커 안에서 mwGroup 을 직접 불러 탭을 그룹에 넣는다.
// 탭 그룹은 확장 API(chrome.tabGroups)로만 만들 수 있어서 이 작은 확장을 브라우저와 같이 띄운다.

// targetId = 봇이 CDP 로 아는 탭 번호. chrome.debugger.getTargets 로 확장 쪽 탭 번호(tabId)로 바꾼다 (탭에 붙지는 않음)
self.mwGroup = async ({ targetId, groupId, title, color }) => {
  const target = (await chrome.debugger.getTargets()).find((t) => t.id === targetId);
  if (!target?.tabId) return { err: '탭을 찾지 못함' };
  // 결제(PG) 팝업 창처럼 일반 창이 아니면 그룹을 만들 수 없다
  const tab = await chrome.tabs.get(target.tabId);
  if ((await chrome.windows.get(tab.windowId)).type !== 'normal') return { err: '팝업 창' };
  let gid = null;
  if (groupId != null) {
    try { await chrome.tabGroups.get(groupId); gid = groupId; } catch { /* 그룹이 없어짐 (탭을 다 닫음) */ }
  }
  // 지난번 실행이 남긴 같은 이름의 그룹이 있으면 거기에 넣는다
  if (gid == null) gid = (await chrome.tabGroups.query({ title }))[0]?.id ?? null;
  gid = await chrome.tabs.group(gid != null ? { groupId: gid, tabIds: [target.tabId] } : { tabIds: [target.tabId] });
  await chrome.tabGroups.update(gid, { title, color });
  return { groupId: gid };
};

// 서비스 워커는 30초 동안 할 일이 없으면 꺼지는데, 확장 API 를 주기적으로 부르면 계속 깨어 있다
setInterval(() => chrome.runtime.getPlatformInfo(), 20_000);
