// make-pdf.mjs：每次現做一份「只有圖片、沒有文字層」的 PDF（arcrun-rag#499）。
// 內容是虛構的保養準則；編號和數字每次隨機，模型猜不中，舊卡也混不過去。
// 不需要字型或任何套件：用到的字先畫成點陣放在 glyphs.json。
import { readFileSync } from 'node:fs';
import { deflateSync, inflateSync } from 'node:zlib';
import { randomInt } from 'node:crypto';

const G = JSON.parse(readFileSync(new URL('./glyphs.json', import.meta.url), 'utf8'));
const BITS = inflateSync(Buffer.from(G.z.join(''), 'base64'));
const ROW = G.size / 8;
const INDEX = new Map([...G.chars].map((c, i) => [c, i]));
const W = 1240, H = 1754, SCALE = 2; // A4、150 dpi

const PAGES = [
  ['冷卻水循環機保養準則', '紀錄編號：{0}', '', '一、水溫的上限是 {1} 度，超過就要停機。', '二、濾網每運轉 {2} 小時要更換一次。',
    '三、流量低於每分鐘 {3} 公升時，', '先清管路，再檢查水泵。', '四、水泵軸承溫度超過 {4} 度，', '代表潤滑不足，要補油。'],
  ['停機後的處理原則', '', '水溫超過上限，主因是濾網堵塞，', '占全部停機的百分之 {5}。', '停機後要等 {6} 分鐘才能重新啟動。',
    '每次保養都要記下流量和水溫，', '紀錄保存 {7} 天。', '連續停機三次，要送第 {8} 維修組檢查。'],
];

const LETTERS = 'ABCDEFGHJKLMNPQRTUVWXY';
const letter = () => LETTERS[randomInt(LETTERS.length)];
const dec = (lo, hi) => `${randomInt(lo, hi)}.${randomInt(1, 10)}`;

// 每個都至少三個數字，而且彼此不同，免得剛好撞到卡上的頁碼、日期。
export function randomAnchors() {
  for (;;) {
    const a = [`${letter()}${letter()}-${randomInt(10000, 99999)}`, dec(31, 49), `${randomInt(311, 899)}`, dec(12, 28), dec(71, 96),
      dec(52, 69), `${randomInt(103, 298)}`, `${randomInt(1101, 1899)}`, `${randomInt(901, 999)}`];
    if (new Set(a).size === a.length) return a;
  }
}

function drawPage(lines) {
  const px = Buffer.alloc((W / 8) * H, 0xff);
  let y = 150;
  for (const line of lines) {
    let x = 130;
    for (const c of line) {
      if (c === ' ') { x += 16; continue; }
      const i = INDEX.get(c);
      if (i === undefined) throw new Error(`glyphs.json 沒有「${c}」這個字`);
      for (let r = 0; r < G.rows * SCALE; r++) for (let k = 0; k < G.size * SCALE; k++) {
        const col = Math.floor(k / SCALE);
        if (BITS[(i * G.rows + Math.floor(r / SCALE)) * ROW + (col >> 3)] & (0x80 >> (col & 7))) {
          const X = x + k, Y = y + r;
          px[Y * (W / 8) + (X >> 3)] &= ~(0x80 >> (X & 7));
        }
      }
      x += (G.w[i] + 1) * SCALE;
    }
    y += 96;
  }
  return deflateSync(px);
}

export function makeImagePdf(anchors = randomAnchors()) {
  const lines = PAGES.map((p) => p.map((l) => l.replace(/\{(\d)\}/g, (_, n) => anchors[+n])));
  const objs = [`<< /Type /Catalog /Pages 2 0 R >>`, `<< /Type /Pages /Kids [${lines.map((_, i) => `${3 + i * 3} 0 R`).join(' ')}] /Count ${lines.length} >>`];
  lines.forEach((l, i) => {
    const n = 3 + i * 3, draw = `q 595 0 0 842 0 0 cm /Im0 Do Q`, img = drawPage(l);
    objs.push(`<< /Type /Page /Parent 2 0 R /MediaBox [0 0 595 842] /Contents ${n + 1} 0 R /Resources << /XObject << /Im0 ${n + 2} 0 R >> >> >>`);
    objs.push(`<< /Length ${draw.length} >>\nstream\n${draw}\nendstream`);
    objs.push([`<< /Type /XObject /Subtype /Image /Width ${W} /Height ${H} /ColorSpace /DeviceGray /BitsPerComponent 1 /Filter /FlateDecode /Length ${img.length} >>\nstream\n`, img, `\nendstream`]);
  });
  const out = [Buffer.from('%PDF-1.4\n')], offs = [];
  let len = out[0].length;
  const push = (b) => { b = Buffer.isBuffer(b) ? b : Buffer.from(b, 'latin1'); out.push(b); len += b.length; };
  objs.forEach((o, i) => { offs.push(len); push(`${i + 1} 0 obj\n`); [].concat(o).forEach(push); push('\nendobj\n'); });
  const xref = len;
  push(`xref\n0 ${objs.length + 1}\n0000000000 65535 f \n${offs.map((o) => `${String(o).padStart(10, '0')} 00000 n \n`).join('')}`);
  push(`trailer\n<< /Size ${objs.length + 1} /Root 1 0 R >>\nstartxref\n${xref}\n%%EOF\n`);
  return { pdf: Buffer.concat(out), anchors, pageTexts: lines.map((l) => l.filter(Boolean).join('\n')) };
}