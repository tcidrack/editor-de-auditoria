// ---- itens repetidos da conta: ler as linhas de uma página e achar as iguais ----
// Mora fora do editor porque não depende de React nem do tesseract: recebe palavras com posição
// (da camada de texto do PDF ou do OCR) e devolve linhas de tabela já interpretadas. Assim dá
// para conferir a leitura com `node` direto num PDF, sem subir a tela.
//
// Todas as coordenadas são pontos do documento no espaço da tela (página já girada) — o mesmo
// espaço das anotações.

// número do jeito que a conta imprime: "1,00", "216,6800", "0,10000", "1.244,32" — e há conta sem
// o ponto do milhar ("1242,10")
const RE_NUM = /^(?:\d{1,3}(?:\.\d{3})+|\d+),\d{2,5}$/;
// código do item: só dígitos e separadores ("7820799.1", "4.03.08.39-1")
const RE_COD = /^\d[\d.\-]*$/;
// data/hora da linha ("24/08", "06:11"): marca onde a descrição acaba
const RE_DATA = /^\d{2}[/:]\d{2}/;
// data/hora logo antes da descrição, inclusive a hora cortada pela coluna ("00:0")
const RE_DATA_ANTES = /^\d{2}[/:]\d/;
const numBR = (s) => parseFloat(s.replace(/\./g, "").replace(",", "."));
// o OCR lê as bordas da tabela ("|") como barra, colchete, I ou l grudados no texto
const semBorda = (s) => String(s || "").replace(/^[|[\]!]+|[|[\]!]+$/g, "");

// palavras soltas → linhas: junta o que está na mesma altura (tolerância = meia linha)
export const agruparLinhas = (palavras) => {
  const ps = palavras.filter((p) => p.text).sort((a, b) => (a.y0 + a.y1) - (b.y0 + b.y1));
  const linhas = [];
  for (const p of ps) {
    const cy = (p.y0 + p.y1) / 2, alt = p.y1 - p.y0;
    const l = linhas[linhas.length - 1];
    if (l && Math.abs(cy - l.cy) <= Math.max(alt, l.y1 - l.y0) * 0.5) {
      l.tokens.push(p);
      l.y0 = Math.min(l.y0, p.y0); l.y1 = Math.max(l.y1, p.y1);
      l.cy = (l.y0 + l.y1) / 2;
    } else linhas.push({ y0: p.y0, y1: p.y1, cy, tokens: [p] });
  }
  for (const l of linhas) l.tokens.sort((a, b) => a.x0 - b.x0);
  // cabeçalho da tabela vale para as linhas abaixo dele, até o próximo (uma página pode ter duas
  // tabelas: órteses com "Qtde | Vl Unit. | Vl Total", exames com "Qtde | Vl. Total | %")
  let cab = null;
  const out = linhas.map((l) => {
    cab = lerCabecalho(l) || cab;
    return interpretarLinha(l, cab);
  });
  descricaoDoCampo(ps, out);
  return out;
};

// Guia TISS de despesas: a linha do item não traz descrição, ela vem embaixo no campo
// "20-Descrição DEXTROCETAMINA 100MG/2ML". O que o OCR põe na linha do item é a régua entre os
// itens lida como letras ("E A IIIILLO .»á: O»;…"), e era isso que o painel mostrava.
// Só o texto mostrado muda: a chave fica como está, porque o OCR varia a descrição de uma linha
// para outra ("10 ML" × "10 NL", "1O0ML") e o item deixaria de casar pelo código.
// Só o rótulo numerado: "Descrição" solta é cabeçalho de coluna de outras tabelas.
const RE_ROTULO_DESCR = /^\d{1,2}-?Descri/i;
const descricaoDoCampo = (palavras, linhas) => {
  for (const r of palavras) {
    if (!RE_ROTULO_DESCR.test(semBorda(r.text))) continue;
    const h = r.y1 - r.y0, cy = (r.y0 + r.y1) / 2;
    // dono: a linha de item mais perto acima do rótulo
    let dono = null;
    for (const l of linhas)
      if (ehItem(l) && l.cy < cy && cy - l.cy <= Math.max(40, (l.y1 - l.y0) * 4) && (!dono || l.cy > dono.cy)) dono = l;
    if (!dono) continue;
    // o texto fica entre a linha do item e o rótulo miúdo (um pouco acima dele); a régua, logo
    // abaixo, fica de fora. Lê da esquerda para a direita e para no primeiro vão grande — o que
    // vem depois é sujeira da borda da direita
    const cand = palavras
      .filter((p) => { const c = (p.y0 + p.y1) / 2; return p.x0 > r.x1 && c > dono.y1 && c >= cy - 2 * h && c <= cy + 0.5 * h; })
      .sort((a, b) => a.x0 - b.x0);
    const ps = [];
    for (const p of cand) {
      const ant = ps.length ? ps[ps.length - 1] : r;
      if (p.x0 - ant.x1 > Math.max(p.y1 - p.y0, ant.y1 - ant.y0) * 4) break;
      ps.push(p);
    }
    // data/hora no meio: pegou a linha de um item, não o campo — deixa como estava
    if (ps.some((p) => RE_DATA.test(semBorda(p.text)))) continue;
    const texto = ps.map((p) => semBorda(p.text)).filter(Boolean).join(" ");
    if (chaveDescricao(texto)) dono.descricao = texto;
  }
};

const meioX = (t) => (t.x0 + t.x1) / 2;
// linha de cabeçalho: tem "Qtde" e "Total"; guarda onde ficam as colunas e se há valor unitário
const lerCabecalho = (l) => {
  const qt = l.tokens.find((t) => /^Qt(de|d)?\.?$/i.test(t.text));
  const tot = l.tokens.find((t) => /^Total$/i.test(t.text));
  if (!qt || !tot || meioX(tot) <= meioX(qt)) return null;
  return { xQtd: meioX(qt), xTotal: meioX(tot), temUnit: l.tokens.some((t) => /unit/i.test(t.text)) };
};

// uma linha de tabela: código no começo, Qtde | Vl unitário | Vl total no fim
export const interpretarLinha = (l, cab = null) => {
  // borda grudada no meio ("|MUCAMBO|24/08|06:11|PAR") separa palavras, como um espaço
  const tk = [];
  for (const t of l.tokens) {
    const re = /[^|]+/g, s = t.text;
    let m;
    while ((m = re.exec(s))) {
      const limpo = semBorda(m[0].trim());
      if (!limpo) continue;
      const w = t.x1 - t.x0;
      tk.push({ ...t, limpo,
        x0: t.x0 + w * (m.index / s.length), x1: t.x0 + w * ((m.index + m[0].length) / s.length) });
    }
  }
  // o OCR às vezes parte o número na vírgula ("8, 64" ou "8 ,64"): sem juntar, a linha fica sem
  // valor unitário e some da busca. Só junta pedaços colados (vão de até ~1 letra)
  for (let i = 0; i + 1 < tk.length; i++) {
    const a = tk[i], b = tk[i + 1];
    const partido = (/^\d+,$/.test(a.limpo) && /^\d{2,5}$/.test(b.limpo))
      || (/^\d+$/.test(a.limpo) && /^,\d{2,5}$/.test(b.limpo));
    if (partido && b.x0 - a.x1 <= Math.max(a.y1 - a.y0, b.y1 - b.y0) * 1.2)
      tk.splice(i, 2, { ...a, limpo: a.limpo + b.limpo, x1: b.x1 });
  }
  const ehCod = (t) => RE_COD.test(t.limpo) && t.limpo.replace(/\D/g, "").length >= 5;
  const iCod = tk.findIndex(ehCod);
  // há conta com dois códigos na linha (guia/lote no começo, o do item depois) — guarda todos,
  // o auditor escolhe qual identifica o item
  // Código TUSS no começo ("1.01.04.01-1") já identifica o item sozinho: na tabela de honorários
  // vêm depois o CRM e o CPF/CNPJ do médico, que têm cara de código mas não são do item
  const TUSS = /^\d\.\d{2}\.\d{2}\.\d{2}-\d$/;
  const codigos = (iCod >= 0 && TUSS.test(tk[iCod].limpo) ? [tk[iCod]] : tk.filter(ehCod)).map((t) => ({ digitos: t.limpo.replace(/\D/g, ""), lido: t.limpo }));
  const nums = tk.filter((t) => RE_NUM.test(t.limpo));
  let qtd = null, unit = null, total = null;
  const perto = (x) => nums.reduce((m, t) => (Math.abs(meioX(t) - x) < Math.abs(meioX(m) - x) ? t : m));
  if (cab && !cab.temUnit && nums.length >= 2) {
    // tabela sem valor unitário ("Qtde | Vl. Total | %"): cada número na coluna mais perto
    // A Qtde pode vir inteira ("| 1 |", sem vírgula) e ao lado de outra coluna de valor
    // (Patologia: "Qt | C.H. | Filme Radiologico | Valor C.H. | Valor Total") — só com os
    // números de vírgula, o Valor C.H. virava a Qtde e o unitário saía 1,00
    total = perto(cab.xTotal);
    const qs = tk.filter((t, i) => i > iCod && t !== total && (RE_NUM.test(t.limpo) || /^\d{1,4}$/.test(t.limpo)));
    qtd = qs.length ? qs.reduce((m, t) => (Math.abs(meioX(t) - cab.xQtd) < Math.abs(meioX(m) - cab.xQtd) ? t : m)) : null;
    if (!qtd) total = null;
  } else if (nums.length >= 2) {
    [unit, total] = nums.slice(-2);
    const iUnit = tk.indexOf(unit), vU = numBR(unit.limpo), vT = numBR(total.limpo);
    // a Qtde é o número que fecha a conta qtd × unitário = total, o mais perto do unitário. Pula o
    // que fica no caminho: fator de redução da guia TISS ("1,00"), glosa já gravada no PDF ("G 10,16")
    // A data no meio da linha fecha a busca: antes dela é descrição ("Polyglactin Viol. 1 90cm")
    // Qtde decimal longa ("1,0000") ganha de um inteiro mais perto que também fecha a conta: na
    // DIPIRONA "1,0000 | 001 | 1,54 | 1,54" o 001 é a unidade (036, 014 nas outras linhas)
    const fecha = (s) => { const q = numBR(s); return q > 0 && Math.abs(q * vU - vT) <= q * 0.005 + 0.01; };
    for (let i = iUnit - 1; i > iCod && !qtd && !RE_DATA.test(tk[i].limpo); i--)
      if (/^\d+,\d{3,5}$/.test(tk[i].limpo) && fecha(tk[i].limpo)) qtd = tk[i];
    for (let i = iUnit - 1; i > iCod && !qtd && !RE_DATA.test(tk[i].limpo); i--) {
      const s = tk[i].limpo;
      if ((RE_NUM.test(s) || /^\d{1,4}$/.test(s)) && fecha(s)) qtd = tk[i];
    }
    if (!qtd && nums.length >= 3) qtd = nums[nums.length - 3];
    // tabela de procedimentos: "Qt" inteiro ("| 1 |") antes de Valor | Total, que têm vírgula
    else if (!qtd)
      for (let i = iUnit - 1; i > iCod; i--)
        if (/^\d{1,4}$/.test(tk[i].limpo)) { qtd = tk[i]; break; }
  } else if (nums.length === 1 && iCod >= 0) {
    // tabela de honorários ("…|Perc.|C.H.|Qt.| Valor Total|"): sem valor unitário, a Qtde inteira
    // colada no total ("| 1| 224,90|"). O unitário sai de total ÷ qtde, mais abaixo
    const iTot = tk.indexOf(nums[0]), ant = tk[iTot - 1];
    if (iTot - 1 > iCod && /^\d{1,4}$/.test(ant.limpo) && +ant.limpo > 0) { total = nums[0]; qtd = ant; }
  }
  const vTotal = total ? numBR(total.limpo) : null;
  const vQtd0 = qtd ? numBR(qtd.limpo) : null;
  const vUnit = unit ? numBR(unit.limpo) : !unit && vQtd0 > 0 && vTotal != null ? vTotal / vQtd0 : null;
  const vQtd = vQtd0 != null ? vQtd0 : vUnit > 0 && vTotal != null ? Math.round(vTotal / vUnit) : null;
  // descrição: logo depois do código; sem código, desde o começo da linha. Pula a data/hora que
  // algumas faturas põem antes do item ("10/04/2026 SOL RINGER ...", "012907980 15/02/2026 00:0
  // Creatinina 40301630") e para no segundo código, quando a linha tem dois
  let i = iCod + 1;
  while (i < tk.length && RE_DATA_ANTES.test(tk[i].limpo)) i++;
  const resto = [];
  for (; i < tk.length; i++) {
    const t = tk[i];
    if (RE_DATA.test(t.limpo) || t.limpo.includes("%") || t === qtd || t === unit || t === total || ehCod(t)) break;
    // glosa já gravada no PDF ("G 10,16") não é descrição: o item repetido sem ela tem que bater
    if (t.limpo === "G" && tk[i + 1] && RE_NUM.test(tk[i + 1].limpo)) { i++; continue; }
    resto.push(t.limpo);
  }
  const descricao = resto.join(" ");
  // a qtde às vezes cai no fim da descrição ("OXIGÊNIO, POR HORA 0 24"): a chave não pode levar
  // esse número, senão a mesma descrição vira um item diferente em cada quantidade. O OCR também a
  // lê com zeros e pontuação ("ATENDIMENTO FISIATRICO NO PRE E POS 001."): vale o valor, não o texto
  const restoChave = resto.slice();
  const ehQtdNoFim = (s) => /^\d{1,4}[.,;:]?$/.test(s) && parseInt(s, 10) === vQtd;
  while (restoChave.length && vQtd != null && ehQtdNoFim(restoChave[restoChave.length - 1])) restoChave.pop();
  return {
    y0: l.y0, y1: l.y1, cy: l.cy,
    codigo: iCod >= 0 ? tk[iCod].limpo.replace(/\D/g, "") : "",
    codigoLido: iCod >= 0 ? tk[iCod].limpo : "",
    codigos,
    descricao, chave: chaveDescricao(restoChave.join(" ")),
    qtd: vQtd, unit: vUnit, total: vTotal,
    xQtd: qtd ? qtd.x0 : null,
  };
};

// Descrição comparável: maiúsculas, sem acento, só letras e dígitos. Tirar espaço e pontuação
// absorve o que o OCR mais varia ("S/AG.LUER" × "S/AG. LUER"). Menos de 4 letras não identifica
// item nenhum (é "AMP", "UN", sobra de coluna) — aí não há chave.
const chaveDescricao = (d) => {
  const k = String(d || "").normalize("NFD").replace(/[\u0300-\u036f]/g, "").toUpperCase().replace(/[^A-Z0-9]/g, "");
  return (k.match(/[A-Z]/g) || []).length >= 4 ? k : "";
};

// item de tabela que dá para comparar: valor unitário e algo que o identifique — o código ou,
// nas faturas que não imprimem código, a descrição
export const ehItem = (l) => !!(l && l.unit > 0 && (l.codigo || l.chave));
// "exatamente igual" = mesmo valor unitário e mesmo código (só os dígitos); quando um dos dois
// não tem código, a descrição decide. Linha com dois códigos: basta um em comum — a busca passa
// em `a` a origem só com o código que o auditor escolheu
// O OCR às vezes gruda no código um pedaço do cabeçalho miúdo logo acima da 1ª linha da tabela
// ("9290019393" no lugar de 90019393): vale o mesmo código com até 2 dígitos a mais na frente
const mesmoCodigo = (c, d) => {
  if (c === d) return true;
  const [curto, longo] = c.length <= d.length ? [c, d] : [d, c];
  return curto.length >= 6 && longo.length - curto.length <= 2 && longo.endsWith(curto);
};
export const mesmoItem = (a, b) => {
  if (!ehItem(a) || !ehItem(b) || Math.abs(a.unit - b.unit) >= 0.005) return false;
  if (a.codigo && b.codigo) return a.codigos.some((c) => b.codigos.some((d) => mesmoCodigo(c.digitos, d.digitos)));
  return !!a.chave && a.chave === b.chave;
};
// mesmo item = mesma descrição (com o tamanho/especificação) e mesmo Vl unitário. O código pode
// mudar de uma página para outra — aí a linha entra desmarcada, para o auditor confirmar (ver
// buscarRepeticoes). Sem descrição de um dos lados, o código decide, como em mesmoItem.
// Não usar o código sozinho: luvas NR.6,5, NR.7,0 e NR.7,5 têm o mesmo código e o mesmo preço.
export const mesmoItemPelaDescricao = (a, b) => {
  if (!ehItem(a) || !ehItem(b) || Math.abs(a.unit - b.unit) >= 0.005) return false;
  if (a.chave && b.chave) return a.chave === b.chave;
  return mesmoItem(a, b);
};

// a linha de uma página mais perto de uma altura — onde o auditor glosou
export const linhaEm = (linhas, cy) => {
  // só linha de item: a continuação da descrição quebrada ("RESPIRATORIA EM DOENTE") fica logo
  // abaixo do código e roubava a glosa posta um pouco mais baixo
  let melhor = null, dist = Infinity;
  for (const l of linhas) {
    if (!ehItem(l)) continue;
    const d = Math.abs(l.cy - cy);
    if (d < dist) { dist = d; melhor = l; }
  }
  // longe demais da glosa é outra linha da tabela, não a glosada
  return melhor && dist <= Math.max(12, (melhor.y1 - melhor.y0) * 1.5) ? melhor : null;
};

// Camada de texto do pdf.js → palavras. Cada item do getTextContent é um trecho de linha
// ("|7820799.1 |LUVA CIRURGICA ..."); as palavras dentro dele ganham x proporcional à posição
// do caractere — as contas saem em fonte monoespaçada, então a proporção é exata o bastante.
// `viewport` é o de escala 1 com a mesma rotação da tela: converte do espaço do PDF para o nosso.
export const palavrasDoTexto = (items, viewport) => {
  const out = [];
  for (const it of items) {
    const s = it.str || "";
    if (!s.trim() || !it.width) continue;
    const [a, b, c, d, e, f] = it.transform;
    const tam = Math.hypot(c, d) || it.height || 10;
    const dirN = Math.hypot(a, b) || 1;
    const [x0, y0] = viewport.convertToViewportPoint(e, f);
    const [x1, y1] = viewport.convertToViewportPoint(e + (a / dirN) * it.width, f + (b / dirN) * it.width);
    if (Math.abs(y1 - y0) > tam * 0.5) continue; // texto em pé na tela: não é linha de tabela
    const base = (y0 + y1) / 2;
    const re = /\S+/g;
    let m;
    while ((m = re.exec(s))) {
      const ta = x0 + (x1 - x0) * (m.index / s.length);
      const tb = x0 + (x1 - x0) * ((m.index + m[0].length) / s.length);
      out.push({
        text: m[0],
        x0: Math.min(ta, tb), x1: Math.max(ta, tb),
        y0: base - tam * 0.8, y1: base + tam * 0.2,
      });
    }
  }
  return out;
};
