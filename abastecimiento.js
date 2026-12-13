// ══════════════════════════════════════════════════════════════
// Abastecimiento (13-dic-2026)
// Un solo lugar para el que compra: los repuestos que pide el taller y los
// insumos que piden los capataces. Acá vive la lógica pura (sin base), para
// poder probarla sola en h_abastecimiento.js.
//
// Repuestos: se sacó la aprobación y la orden de compra automática. El pedido
// del mecánico ES el pedido de compra:
//     para comprar  →  comprado (proveedor + total del ticket)  →  entregado
// Los estados viejos (pedido / en_cotizacion / cotizado / a_comprar) siguen
// existiendo en la base y todos significan lo mismo: falta comprar.
//
// Insumos: cada capataz escribe a su manera ("tanza", "tansa", "rollo de
// tanza"). Para que Compras vea UNA línea por cosa se arma una clave que
// junta esas variantes. El detalle conserva el texto original de cada uno.
// ══════════════════════════════════════════════════════════════
const PARA_COMPRAR = ['pedido', 'en_cotizacion', 'cotizado', 'a_comprar'];

function norm(t) {
  return String(t == null ? '' : t).toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[().,;:"']/g, ' ').replace(/\s+/g, ' ').trim();
}

// Errores de tipeo y abreviaturas que aparecen en el historial real.
const SINONIMOS = {
  tansa: 'tanza', borsego: 'borcego', borsegos: 'borcego', sipermetrina: 'cipermetrina',
  glisofato: 'glifosato', glifo: 'glifosato', glf: 'glifosato', roundup: 'glifosato',
  blen: 'blem', mescla: 'mezcla', motocierra: 'motosierra', motocierras: 'motosierra',
  presinto: 'precinto', presintos: 'precinto', vidones: 'bidon', busos: 'buzo', buso: 'buzo',
  arnet: 'arnes', perfumin: 'perfumina',
};
const TALLES = new Set(['xs', 's', 'm', 'l', 'xl', 'xxl', 'xxxl', '2xl', '3xl', '4xl']);
// Palabras de envase que no cambian qué es la cosa.
const RX_ENVASE = /^(rollos?|paquetes?|packs?|pares?|atados?|botellas?) (de )?/;

const NO_PLURAL = new Set(['arnes', 'gas', 'mas', 'tres', 'atras', 'bus', 'menos', 'lunes', 'martes', 'jueves', 'viernes']);
// Raíz para comparar, no para mostrar: "cable" y "cables" dan "cabl",
// "carretel" y "carreteles" dan "carretel".
function singular(w) {
  if (w.length <= 3 || /^\d/.test(w) || NO_PLURAL.has(w)) return w;
  if (/ces$/.test(w)) return w.slice(0, -3) + 'z';
  if (/[lnrdjz]es$/.test(w)) return w.slice(0, -2);
  if (/[lnrdjz]e$/.test(w)) return w.slice(0, -1);
  if (/[aeiou]s$/.test(w) && !/[iu]s$/.test(w)) return w.slice(0, -1);
  return w;
}

// Texto sin el envase y, en RRHH, sin el "para Fulano" ni el talle: para
// comprar importa cuántos borcegos; el detalle dice de quién y qué número.
function baseInsumo(texto, panol) {
  let t = norm(texto).replace(/round up/g, 'glifosato').replace(/\b2 ?4 ?d\b/g, '24d');
  if (panol === 'rrhh') t = t.replace(/ para .*$/, '').replace(/ (talle|n|nro|numero|n°|nº) ?\d.*$/, '');
  t = t.replace(RX_ENVASE, '').replace(/ (rollo|paquetes?|packs?)$/, '');
  return t.split(' ').filter(Boolean).filter(w => !(panol === 'rrhh' && TALLES.has(w)))
    .map(w => SINONIMOS[w] || w).join(' ');
}
// Clave para sumar pedidos de lo mismo.
function claveInsumo(texto, panol) {
  return baseInsumo(texto, panol).split(' ').filter(Boolean)
    .map(w => { const r = singular(w); return SINONIMOS[r] || r; }).join(' ');
}

// "5 lt" → 5 · "2,5" → 2.5 · "media docena" → null (no se inventa)
function numDe(texto) {
  const m = String(texto == null ? '' : texto).match(/(\d+(?:[.,]\d+)?)/);
  if (!m) return null;
  const n = Number(m[1].replace(',', '.'));
  return n > 0 ? n : null;
}
function unidadDe(texto) {
  return norm(String(texto == null ? '' : texto).replace(/\d+(?:[.,]\d+)?/, '')).replace(/^(de|x) /, '');
}
function moda(arr) {
  const c = {}; let mejor = '', n = 0;
  arr.filter(Boolean).forEach(x => { c[x] = (c[x] || 0) + 1; if (c[x] > n) { n = c[x]; mejor = x; } });
  return mejor;
}

// Recibe los pedidos ya anotados por panoles.anotarPedido (panol_ef, pan).
// Entra todo lo que el pañol todavía no tiene: su parte está pendiente o en
// compra. Lo que ya está "listo para retirar" o entregado, ya se compró.
function listaInsumos(pedidos) {
  const grupos = {};
  const nPedidos = new Set(), nCapataces = new Set();
  (pedidos || []).forEach(p => {
    if (p.estado === 'entregado' || p.estado === 'cancelado') return;
    (p.pedidos_insumos_items || []).forEach(i => {
      const k = i.panol_ef || 'logistica';
      const est = (p.pan && p.pan[k] && p.pan[k].estado) || 'pendiente';
      if (est !== 'pendiente' && est !== 'en_compra') return;
      if (i.entregado_ef === true) return;
      const clave = claveInsumo(i.item, k);
      if (!clave) return;
      const id = k + '|' + clave;
      const g = grupos[id] || (grupos[id] = { clave, panol: k, pedidos: new Set(), total: 0, sin_cantidad: 0, _nombres: [], _unidades: [], detalle: [] });
      const n = numDe(i.cantidad);
      if (n == null) g.sin_cantidad++; else { g.total += n; g._unidades.push(unidadDe(i.cantidad)); }
      g.pedidos.add(p.id); g._nombres.push(baseInsumo(i.item, k));
      g.detalle.push({ pedido_id: p.id, item: i.item, cantidad: i.cantidad || null,
        capataz: (p.capataces && p.capataces.nombre) || null,
        objetivo: (p.objetivos && p.objetivos.nombre) || p.objetivo_texto || null,
        fecha: p.created_at || null, estado: est });
      nPedidos.add(p.id);
      if (p.capataces && p.capataces.nombre) nCapataces.add(p.capataces.nombre);
    });
  });
  const items = Object.values(grupos).map(g => {
    const nombre = moda(g._nombres) || g.clave;
    return { clave: g.clave, panol: g.panol, nombre: nombre.charAt(0).toUpperCase() + nombre.slice(1),
      pedidos: g.pedidos.size, lineas: g.detalle.length, total: Math.round(g.total * 100) / 100,
      sin_cantidad: g.sin_cantidad, unidad: moda(g._unidades), detalle: g.detalle };
  }).sort((a, b) => b.pedidos - a.pedidos || b.total - a.total || a.nombre.localeCompare(b.nombre));
  return { items, pedidos: nPedidos.size, capataces: nCapataces.size };
}

function diasDesde(f, ahora) {
  if (!f) return 0;
  return Math.max(0, Math.floor(((ahora || Date.now()) - new Date(f).getTime()) / 86400000));
}

// Dónde cae cada pedido de repuestos. Todo pedido cae en UNA lista.
function grupoRepuesto(p) {
  if (!p) return null;
  if (p.estado === 'entregado') return 'entregado';
  if (p.estado === 'comprado') return 'comprado';
  return 'para_comprar';   // incluye los estados viejos y cualquiera desconocido: no se pierde ninguno
}

// "48.500,00" → 48500 · "$ 310.000" → 310000 · "1234.5" → 1234.5
function monto(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return v > 0 ? v : null;
  let s = String(v).replace(/[^\d.,]/g, '');
  if (!s) return null;
  if (s.includes(',')) s = s.replace(/\./g, '').replace(',', '.');
  else if (/^\d{1,3}(\.\d{3})+$/.test(s)) s = s.replace(/\./g, '');
  const n = Number(s);
  return isNaN(n) || n <= 0 ? null : Math.round(n * 100) / 100;
}

// Aplica una compra a un pedido y devuelve el patch. `indices` = qué ítems se
// compraron (vacío o ausente = todos los que faltaban). Si queda alguno sin
// comprar el pedido sigue en "para comprar" y el próximo ticket se SUMA.
function aplicarCompra(ped, { proveedor, total, indices }, usuario, ahora) {
  const prov = String(proveedor || '').trim();
  const tot = monto(total);
  if (!prov) return { error: 'Falta el proveedor' };
  if (!tot) return { error: 'Falta el total del ticket' };
  const items = (Array.isArray(ped.items) ? ped.items : []).map(i => ({ ...i }));
  if (!items.length) return { error: 'El pedido no tiene ítems' };
  const cuando = ahora || new Date().toISOString();
  // Corrección de un pedido ya comprado o entregado: solo cambia proveedor y total.
  if (ped.estado === 'comprado' || ped.estado === 'entregado') {
    return { patch: { nota_proveedor: prov, nota_precio: tot, cotizado_at: cuando, cotizado_por: usuario || 'panel' }, correccion: true };
  }
  const faltaban = items.map((i, ix) => (i.comprado ? -1 : ix)).filter(ix => ix >= 0);
  if (!faltaban.length) return { error: 'Ese pedido ya tiene todo comprado' };
  let ix = Array.isArray(indices) ? indices.map(Number).filter(n => faltaban.includes(n)) : [];
  if (!ix.length) {
    if (Array.isArray(indices) && indices.length) return { error: 'Marcá al menos un repuesto de los que faltan' };
    ix = faltaban;
  }
  const yaHabia = items.some(i => i.comprado);
  ix.forEach(n => { items[n].comprado = true; items[n].proveedor = prov; });
  const todos = items.every(i => i.comprado);
  const provAnt = yaHabia ? String(ped.nota_proveedor || '').split(' · ').filter(Boolean) : [];
  const patch = {
    items,
    nota_precio: Math.round(((yaHabia ? Number(ped.nota_precio) || 0 : 0) + tot) * 100) / 100,
    nota_proveedor: [...new Set([...provAnt, prov])].join(' · '),
    cotizado_at: cuando, cotizado_por: usuario || 'panel',
    estado: todos ? 'comprado' : 'a_comprar',
  };
  if (todos) { patch.comprado_at = cuando; patch.estado_desde = cuando; }
  else if (ped.estado !== 'a_comprar') patch.estado_desde = cuando;
  return { patch, completo: todos, faltan: items.filter(i => !i.comprado).length };
}

module.exports = { PARA_COMPRAR, norm, baseInsumo, claveInsumo, numDe, unidadDe, listaInsumos, diasDesde, grupoRepuesto, monto, aplicarCompra };
