/**
 * Conserta texto UTF-8 que foi lido como Latin-1/Windows-1252 ("HÃ©lia" → "Hélia", "JoÃ£o" → "João").
 * Se não parecer quebrado, ou se a conversão der lixo, devolve o texto como veio.
 */
const CP1252: Record<string, number> = {
  "€": 0x80, "‚": 0x82, "ƒ": 0x83, "„": 0x84, "…": 0x85, "†": 0x86, "‡": 0x87, "ˆ": 0x88, "‰": 0x89, "Š": 0x8a,
  "‹": 0x8b, "Œ": 0x8c, "Ž": 0x8e, "‘": 0x91, "’": 0x92, "“": 0x93, "”": 0x94, "•": 0x95, "–": 0x96, "—": 0x97,
  "˜": 0x98, "™": 0x99, "š": 0x9a, "›": 0x9b, "œ": 0x9c, "ž": 0x9e, "Ÿ": 0x9f,
};

export function consertaAcento(s: string): string {
  if (!s || !/[ÃÂ]/.test(s)) return s;
  const bytes: number[] = [];
  for (const ch of s) {
    const c = ch.codePointAt(0)!;
    if (c <= 0xff) bytes.push(c);
    else if (CP1252[ch] !== undefined) bytes.push(CP1252[ch]);
    else return s; // caractere que não vem de Latin-1: não mexe
  }
  const t = Buffer.from(bytes).toString("utf8");
  return t.includes("�") ? s : t;
}
