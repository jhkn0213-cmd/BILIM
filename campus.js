// 한동대 캠퍼스 지도(campus-map.png)에서 건물을 찾는 도구입니다.
// 좌표는 원본 지도(1920 × 1113) 기준 픽셀이고, 글에는 가로·세로 비율(0~100)로 저장합니다.
export const MAP_W = 1920;
export const MAP_H = 1113;
export const MAP_SRC = "campus-map.png";

// rects: [왼쪽, 위, 오른쪽, 아래] (여러 개면 ㄱ자·ㄴ자 건물), circle: [가운데x, 가운데y, 반지름]
export const BUILDINGS = [
  { name: "언어교육원(GLC)", rects: [[1157, 75, 1238, 128]] },
  { name: "효암별관", rects: [[1270, 78, 1330, 108]] },
  { name: "효암관(HCA)", rects: [[1340, 75, 1423, 128]] },
  { name: "현동홀(HDH)", rects: [[984, 256, 1172, 292], [1140, 292, 1172, 380]] },
  { name: "느헤미야홀(NMH)", rects: [[750, 390, 938, 422], [905, 300, 938, 422]] },
  { name: "뉴턴홀(NTH)", rects: [[750, 507, 915, 538]] },
  { name: "올네이션스홀(ANH)", rects: [[750, 507, 782, 707]] },
  { name: "코너스톤홀(CSH)", rects: [[797, 665, 880, 708]] },
  { name: "오석관(OH)", rects: [[892, 558, 926, 707]] },
  { name: "창업보육센터", rects: [[633, 507, 675, 600]] },
  { name: "GGDC", rects: [[633, 606, 675, 684]] },
  { name: "비전광장", rects: [[948, 307, 1120, 433]] },
  { name: "로맨틱잔디", rects: [[948, 433, 1185, 603]] },
  { name: "히딩크필드", rects: [[996, 639, 1048, 733]] },
  { name: "농구장", rects: [[1059, 645, 1133, 703]] },
  { name: "바베큐장", rects: [[1144, 617, 1178, 703]] },
  { name: "평봉필드", rects: [[1217, 225, 1392, 507]] },
  { name: "테니스장", rects: [[1407, 275, 1490, 315]] },
  { name: "포용관", rects: [[1420, 329, 1486, 395]] },
  { name: "하늘소리기도실", circle: [1475, 462, 58] },
  { name: "동상", circle: [1233, 516, 16] },
  { name: "학생회관(SU)", rects: [[1217, 553, 1397, 662]] },
  { name: "야외공연장", rects: [[1217, 664, 1410, 705]] },
  { name: "복지동", rects: [[1433, 558, 1537, 618]] },
  { name: "행복관", rects: [[1433, 630, 1537, 660]] },
  { name: "산학협력관", rects: [[1546, 265, 1630, 295]] },
  { name: "에벤에셀관(EBEN)", rects: [[1637, 262, 1727, 300]] },
  { name: "비전관", rects: [[1591, 349, 1735, 380]] },
  { name: "창조관", rects: [[1591, 418, 1735, 449]] },
  { name: "벧엘관", rects: [[1591, 480, 1735, 510]] },
  { name: "로뎀관", rects: [[1591, 543, 1735, 574]] },
  { name: "SW Town", rects: [[1572, 603, 1650, 630]] },
  { name: "국제관", rects: [[1661, 603, 1742, 672]] },
  { name: "은혜관", rects: [[1580, 677, 1707, 733]] },
  { name: "파워플랜트", rects: [[1791, 487, 1842, 630]] },
  { name: "버스정류장", rects: [[1417, 218, 1450, 250]] },
  { name: "갈대상자관", rects: [[228, 718, 417, 856]] },
  { name: "제네시스랩", rects: [[607, 888, 715, 1020]] },
  { name: "김영길그레이스스쿨(KGH)", rects: [[47, 805, 222, 1074]] }
];

const PAD = 8; // 건물 가장자리를 살짝 넉넉하게 눌러도 인식되도록

function distance(b, x, y) {
  if (b.circle) {
    const [cx, cy, r] = b.circle;
    return Math.max(0, Math.hypot(x - cx, y - cy) - r);
  }
  let best = Infinity;
  for (const [l, t, r, d] of b.rects) {
    const dx = Math.max(l - x, 0, x - r);
    const dy = Math.max(t - y, 0, y - d);
    best = Math.min(best, Math.hypot(dx, dy));
  }
  return best;
}

// 지도에서 찍은 곳(가로·세로 비율 %)과 가장 가까운 건물 이름. 건물이 멀리 있으면 "캠퍼스 야외".
export function buildingAt(xPct, yPct) {
  const x = (xPct / 100) * MAP_W;
  const y = (yPct / 100) * MAP_H;
  let best = null;
  let bestD = Infinity;
  for (const b of BUILDINGS) {
    const d = distance(b, x, y);
    if (d < bestD) { bestD = d; best = b; }
  }
  if (best && bestD <= PAD) return best.name;
  if (best && bestD <= 90) return best.name + " 근처";
  return "캠퍼스 야외";
}

// 건물 이름 → 지도에서의 가운데 위치(%)
export function centerOf(name) {
  const b = BUILDINGS.find((x) => x.name === name);
  if (!b) return null;
  let cx;
  let cy;
  if (b.circle) { [cx, cy] = b.circle; }
  else {
    const [l, t, r, d] = b.rects[0];
    cx = (l + r) / 2; cy = (t + d) / 2;
  }
  return { x: Math.round((cx / MAP_W) * 1000) / 10, y: Math.round((cy / MAP_H) * 1000) / 10 };
}
