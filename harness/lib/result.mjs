// 센서 결과. status: "pass" | "fail" | "skip"
// summary: 상태 줄 뒤에 붙는 한 줄 설명(건너뜀이면 이유). details: 상태 줄 아래 들여 쓴 줄들.
export const pass = (summary = "", details = []) => ({ status: "pass", summary, details });
export const fail = (summary = "", details = []) => ({ status: "fail", summary, details });
export const skip = (reason, details = []) => ({ status: "skip", summary: reason, details });

/** 센서 결과 한 줄: "이름: 통과" / "이름: 실패" / "이름: 건너뜀: 이유" */
export function statusLine(name, r) {
  if (r.status === "skip") return `${name}: 건너뜀: ${r.summary}`;
  const word = r.status === "pass" ? "통과" : "실패";
  return r.summary ? `${name}: ${word} (${r.summary})` : `${name}: ${word}`;
}
