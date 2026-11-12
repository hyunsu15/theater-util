// 텔레그램 · 콘솔로 받는 명령과 그 별칭. 텔레그램 버튼도 같은 이름(y · r · q · shot)으로 들어온다.
//
// 비교하기 전에 다듬는다: 대소문자 무시, 띄어쓰기 무시, 앞의 / 와 뒤의 @봇이름 무시, 끝의 . ! ~ 무시.
// 그래서 'OK', '/ok', '결제 완료', 'ㅇㅇ!' 도 다 알아듣는다.
// 한글 자판 상태에서 친 영문 명령(y → ㅛ, r → ㄱ, q → ㅂ)도 같이 받는다.

export type Cmd = 'paid' | 'release' | 'quit' | 'screen' | 'status' | 'clean' | 'memory' | 'reset';

// 좌석을 놓는 말에는 '아니' · 'no' 같은 애매한 말을 넣지 않는다 — "아직 아니" 라는 뜻으로 보냈다가 좌석을 놓치면 안 되니까
const ALIASES: Record<Cmd, string[]> = {
  paid: ['ㅇㅇ', 'ㅇ', 'ㅇㅋ', 'y', 'ㅛ', 'yes', 'ok', 'okay', '오케이', '네', '넹', '넵', '예', '응', '웅', '결제', '결제함', '결제완료', '완료', '했어', '했음', '함', 'done', 'paid', '1'],
  release: ['r', 'ㄱ', '놓기', '좌석놓기', '놓아', '놔', '놔줘', '놓아줘', '패스', 'pass', 'skip', 'release', '재감시', '다시감시', '2'],
  quit: ['q', 'ㅂ', '종료', '끝', '그만', 'stop', 'quit', 'exit'],
  screen: ['화면', '사진', '스샷', '캡처', '캡쳐', 'screen', 'shot', 'ss', '3'],
  status: ['상태', '현황', 'status', 'st', '?'],
  clean: ['정리', '탭정리', 'clean'],
  memory: ['기억', '목록', 'memory', 'mem'],
  reset: ['초기화', 'reset'],
};

const TABLE = new Map<string, Cmd>();
for (const [cmd, words] of Object.entries(ALIASES) as [Cmd, string[]][]) for (const w of words) TABLE.set(w, cmd);

export const normalize = (text: string): string =>
  text.trim().toLowerCase().replace(/\s+/g, '').replace(/^\//, '').replace(/@\w+$/, '').replace(/[.!~]+$/, '');

// 명령이 아니면 null. 'ㅇㅇㅇ' 처럼 ㅇ 만 여러 번 쳐도 결제함
export function parseCmd(text: string): Cmd | null {
  const w = normalize(text);
  if (!w) return null;
  return TABLE.get(w) ?? (/^ㅇ+$/.test(w) ? 'paid' : null);
}

// 좌석 확보 알림에 답하는 명령 — 이름 없이 오면 답을 기다리는 환경에만 간다
export const isHoldCmd = (c: Cmd | null): boolean => c === 'paid' || c === 'release' || c === 'quit';

// 안내문에 쓰는 짧은 목록
export const HOLD_HELP = 'ㅇㅇ·네·1(결제함) / r·놓기·2(좌석 놓기) / q·종료(종료) / 화면·3';
