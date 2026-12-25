// Contas da sincronia, sem DOM.

// Deslocamento valido em cada momento da musica (clipes editados tem mais de um).
export function offsetAt(segments, position) {
  let offset = 0;
  for (const s of segments) {
    if (position < s.from && s !== segments[0]) break;
    offset = s.offset;
  }
  return offset;
}

const normalize = (str) => String(str || '').normalize('NFKC').toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '');

// Reserva para quando o audio nao resolve: compara a letra com a legenda do video.
// So aceita se pelo menos tres linhas concordarem entre si.
export function alignBySubtitles(lines, cues) {
  const diffs = [];
  for (const line of lines.slice(0, 40)) {
    const a = normalize(line.text);
    const b = normalize(line.trans);
    for (const cue of cues) {
      const c = normalize(cue.text);
      if (c.length < 4) continue;
      const hit = [a, b].some((t) => t.length >= 4 && (c.includes(t) || t.includes(c)));
      const d = cue.sec - line.sec;
      if (hit && d >= -20 && d <= 120) diffs.push(d);
    }
  }
  let best = [];
  for (const d of diffs) {
    const group = diffs.filter((x) => Math.abs(x - d) <= 0.5);
    if (group.length > best.length) best = group;
  }
  if (best.length < 3) return null;
  best.sort((x, y) => x - y);
  return Math.round(best[Math.floor(best.length / 2)] * 10) / 10;
}

// O que fazer com o video agora: pular, acelerar/frear de leve ou nada.
// Logo depois de um pulo (canSeek = false) o resto do erro sai so na velocidade.
export function correction(diff, correcting, canSeek) {
  const size = Math.abs(diff);
  if (size > 1.2 && canSeek) return { seek: true, rate: 1 };
  // Folga de 0,1 s e mudancas pequenas de velocidade: corrigir sem parar e o que se ve como tranco.
  if (size > (correcting ? 0.03 : 0.1)) return { seek: false, rate: 1 + Math.sign(diff) * Math.max(0.04, Math.min(0.25, size * 0.5)) };
  return { seek: false, rate: 1 };
}
