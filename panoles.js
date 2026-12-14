// ══════════════════════════════════════════════════════════════
// Pañoles de insumos (12-dic-2026)
// Los capataces piden todo junto por el bot, pero lo entregan tres pañoles:
//   · HyS       → matafuegos, bandejas contenedoras, botiquín, carteles, conos.
//   · RRHH      → ropa, calzado y elementos de protección personal.
//   · Logística → todo lo demás (nafta, tanza, bolsas, químicos, repuestos…).
// Lo que es dudoso (etiquetas, banderines, carteles de máquinas…) queda
// "sin clasificar" hasta que alguien dice a dónde va; esa decisión se guarda.
//
// Precedencia: 1) lo que alguien movió a mano en ESE ítem (columna panol)
//              2) lo decidido con "recordar" (tabla insumos_panol_reglas)
//              3) las listas de palabras de acá abajo.
//
// Cada pañol avanza SU parte del pedido por estados, igual que Reparaciones:
//   pendiente → en_compra → listo (para retirar) → entregado
// y carga su fecha estimada de entrega. Eso vive en pedidos_insumos.panoles
// (jsonb): { logistica: {estado, fecha_estimada, estado_desde, entregado_at, por}, … }
// ══════════════════════════════════════════════════════════════
const PANOLES = ['logistica', 'rrhh', 'hys'];
const SIN = 'sin';   // sin clasificar: no es un pañol, es una bandeja de pendientes
const NOMBRE_PANOL = { logistica: 'Logística', rrhh: 'RRHH', hys: 'HyS', sin: 'Sin clasificar' };
const ESTADOS = ['pendiente', 'en_compra', 'listo', 'entregado'];
const NOMBRE_ESTADO = { pendiente: 'Pendiente', en_compra: 'En compra', listo: 'Listo para retirar', entregado: 'Entregado', cancelado: 'Cancelado' };

function normPanol(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/\s+/g, ' ').trim();
}

// Dudosos: se miran ANTES que las otras listas ("carteles para motoguadaña"
// tiene "cartel" pero no es cartelería de seguridad).
const RX_DUDOSO = new RegExp([
  'etiqueta', 'banderin', 'cartel(es)? (para|de) (la |las |el |los )?(moto|maquina|husq|stihl|sthil|tractor|unidad)',
  'cinta de peligro', 'cinta peligro', 'protector(es)? de maquina',
].join('|'));

const RX_HYS = new RegExp([
  'matafuego', 'extintor', 'bandeja', 'contencion', 'antiderrame', 'anti derrame', 'derrame',
  'absorbente', 'botiquin', 'cartel', 'senaletica', 'senalizacion', '\\bconos?\\b',
  // Botiquín y rotulado de productos (13-dic-2026)
  'primeros auxilios', 'agua oxigenada', 'pervinox', 'curita', 'rotulo',
].join('|'));

const RX_RRHH = new RegExp([
  // Ropa y calzado
  'pantal', 'camisa', 'remera', 'buzo', 'buso', 'campera', 'gorra', 'bor[cs]ego', '\\bbotas?\\b',
  'botin', 'zapat', 'mameluco', '\\bropa\\b', 'equipo completo', 'equipo de lluvia', 'piloto', 'chaleco',
  // Protección personal
  'guante', 'lente', 'anteojo', 'gafa', 'antiparra', 'protector auditivo', 'sordina',
  // (la campana de pulverización es parte de la mochila: va a Logística)
  'mascar', 'barbijo', 'traje', 'casco', '\\bfaja', 'guarda ?monte', 'arnes', 'arnet',
  'off para mosquitos',
].join('|'));

function panolAuto(item) {
  const t = normPanol(item);
  if (!t) return 'logistica';
  if (RX_DUDOSO.test(t)) return SIN;
  if (RX_HYS.test(t)) return 'hys';
  if (RX_RRHH.test(t)) return 'rrhh';
  return 'logistica';
}

// reglas: { [clave normalizada]: 'rrhh'|'logistica'|'hys' }
function panolDe(it, reglas) {
  if (it && PANOLES.includes(it.panol)) return it.panol;
  const r = reglas && reglas[normPanol(it && it.item)];
  if (PANOLES.includes(r)) return r;
  return panolAuto(it && it.item);
}

async function cargarReglas(supabase) {
  try {
    const { data } = await supabase.from('insumos_panol_reglas').select('clave, panol');
    const m = {};
    (data || []).forEach(r => { m[r.clave] = r.panol; });
    return m;
  } catch (e) { return {}; }
}

function hoyCba() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' });
}

// Estado de UN pañol dentro de un pedido. Un pedido viejo entregado entero
// (antes de los pañoles, o desde la app del pañol) cuenta entregado en todos.
function estadoPanol(p, k) {
  if (p.estado === 'cancelado') return 'cancelado';
  if (p.estado === 'entregado') return 'entregado';
  const g = (p.panoles && p.panoles[k]) || {};
  if (ESTADOS.includes(g.estado)) return g.estado;
  return 'pendiente';
}

// Agrega panol_ef a cada ítem y el resumen por pañol (pan) al pedido.
function anotarPedido(p, reglas, hoy) {
  const h = hoy || hoyCba();
  const items = (p.pedidos_insumos_items || []).map(i => ({ ...i, panol_ef: panolDe(i, reglas), entregado_ef: p.estado === 'entregado' ? (i.entregado === false ? false : true) : null }));
  const pan = {};
  items.forEach(i => {
    const k = i.panol_ef;
    if (!pan[k]) pan[k] = { n: 0 };
    pan[k].n++;
  });
  Object.keys(pan).forEach(k => {
    if (k === SIN) { pan[k].estado = p.estado === 'entregado' ? 'entregado' : p.estado === 'cancelado' ? 'cancelado' : 'pendiente'; return; }
    const g = (p.panoles && p.panoles[k]) || {};
    let est = estadoPanol(p, k);
    // OJO: pedidos_insumos_items.entregado NO sirve para saber si un ítem está
    // pendiente (en la base viene en true por defecto). Lo que cada pañol ya
    // entregó se anota en panoles[k].ids al momento de la entrega.
    // El pañol ya había entregado, pero después le cayó un ítem nuevo (lo
    // clasificaron o lo movieron): se reabre hasta que entregue ese también.
    const ids = Array.isArray(g.ids) ? g.ids.map(String) : null;
    if (est === 'entregado' && p.estado !== 'entregado' && ids &&
        items.some(i => i.panol_ef === k && !ids.includes(String(i.id)))) { est = 'pendiente'; pan[k].reabierto = true; }
    // entregado_ef de cada ítem: true = entregado · false = faltó · null = todavía no
    items.forEach(i => {
      if (i.panol_ef !== k) return;
      const cubierto = p.estado === 'entregado' || (g.estado === 'entregado' && (!ids || ids.includes(String(i.id))));
      i.entregado_ef = cubierto ? (i.entregado === false ? false : true) : null;
      // Por qué no se entregó (14-dic): se guarda en panoles[k].motivos
      i.motivo_ef = i.entregado_ef === false ? ((g.motivos && g.motivos[String(i.id)]) || null) : null;
    });
    pan[k].estado = est;
    pan[k].fecha_estimada = g.fecha_estimada || null;
    pan[k].estado_desde = g.estado_desde || null;
    pan[k].entregado_at = g.entregado_at || (p.estado === 'entregado' ? p.entregado_at || null : null);
    pan[k].por = g.por || null;
    pan[k].vencido = est !== 'entregado' && est !== 'cancelado' && !!g.fecha_estimada && g.fecha_estimada < h;
    pan[k].vence_hoy = est !== 'entregado' && est !== 'cancelado' && g.fecha_estimada === h;
  });
  return { ...p, pedidos_insumos_items: items, pan };
}

// ¿Quedó todo entregado? Sí cuando cada pañol con ítems entregó y no queda
// nada sin clasificar. `panolesNuevo` es el jsonb ya actualizado.
function pedidoCompleto(p, reglas, panolesNuevo) {
  const a = anotarPedido({ ...p, panoles: panolesNuevo }, reglas);
  const ks = Object.keys(a.pan);
  if (!ks.length) return false;
  return ks.every(k => k !== SIN && a.pan[k].estado === 'entregado');
}

module.exports = {
  PANOLES, SIN, NOMBRE_PANOL, ESTADOS, NOMBRE_ESTADO,
  normPanol, panolAuto, panolDe, cargarReglas, estadoPanol, anotarPedido, pedidoCompleto, hoyCba,
};
