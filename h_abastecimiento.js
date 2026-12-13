// Harness de Abastecimiento (13-dic-2026): lógica pura de abastecimiento.js
// y permisos del módulo. Correr: node h_abastecimiento.js
const A = require('./abastecimiento');
const PAN = require('./panoles');
const fs = require('fs');
let ok = 0, mal = 0;
function eq(nombre, a, b) {
  const bien = JSON.stringify(a) === JSON.stringify(b);
  if (bien) ok++; else { mal++; console.log(`✗ ${nombre} — esperaba ${JSON.stringify(b)} y dio ${JSON.stringify(a)}`); }
}

// ── Unificación de nombres (textos reales del historial) ──
const mismo = (a, b, p) => eq(`"${a}" = "${b}"`, A.claveInsumo(a, p || 'logistica'), A.claveInsumo(b, p || 'logistica'));
mismo('tanza', 'tansa'); mismo('rollo de tanza', 'tanza'); mismo('rollos de tanza', 'tanza rollo');
mismo('carreteles', 'carretel'); mismo('paquete de bolsas', 'bolsa'); mismo('cables de acelerador', 'cable de acelerador');
mismo('round up', 'glifosato'); mismo('roundup', 'glisofato'); mismo('2.4d', '24d'); mismo('sipermetrina', 'cipermetrina');
mismo('borcegos para barraza alexis', 'borsegos', 'rrhh'); mismo('borcegos talle 39 (lazarte)', 'borcegos n 43', 'rrhh');
mismo('remera xl para coronel pedro', 'remera', 'rrhh'); mismo('pares de guantes', 'guantes', 'rrhh'); mismo('Lentes', 'lente', 'rrhh');
eq('guantes de nitrilo no se mezcla con guantes', A.claveInsumo('guantes de nitrilo', 'rrhh') !== A.claveInsumo('guantes', 'rrhh'), true);
eq('aceite 2t no se mezcla con aceite de cadena', A.claveInsumo('aceite 2t') !== A.claveInsumo('aceite de cadena'), true);
eq('fuera de RRHH no se corta el "para"', A.claveInsumo('bujias para motoguadaña husqvarna') !== A.claveInsumo('bujias'), true);
eq('arnes no pierde la s', A.claveInsumo('arnes', 'rrhh'), 'arnes');

// ── Cantidades y montos ──
eq('5 lt', A.numDe('5 lt'), 5); eq('2,5', A.numDe('2,5'), 2.5); eq('media docena', A.numDe('media docena'), null); eq('sin cantidad', A.numDe(null), null);
eq('unidad', A.unidadDe('5 lt'), 'lt');
eq('monto 48.500,00', A.monto('48.500,00'), 48500); eq('monto $ 310.000', A.monto('$ 310.000'), 310000);
eq('monto 1234.5', A.monto('1234.5'), 1234.5); eq('monto 0', A.monto('0'), null); eq('monto vacío', A.monto(''), null); eq('monto texto', A.monto('nada'), null);

// ── Lista de insumos ──
const ped = (id, estado, cap, items, panoles) => PAN.anotarPedido({ id, estado, panoles: panoles || {}, created_at: '2026-12-10T12:00:00Z',
  capataces: { nombre: cap }, objetivos: { nombre: 'Obj ' + id },
  pedidos_insumos_items: items.map(([item, cantidad], n) => ({ id: id + '-' + n, pedido_id: id, item, cantidad, entregado: true })) }, {}, '2026-12-13');
const L = A.listaInsumos([
  ped('A', 'pendiente', 'Juan', [['tanza', '3'], ['guantes', '10 pares'], ['matafuego', '1']]),
  ped('B', 'pendiente', 'Pedro', [['rollo de tansa', '2'], ['Guantes', null], ['glifosato', '20 lt']]),
  ped('C', 'entregado', 'Luis', [['tanza', '50']]),
  ped('D', 'cancelado', 'Luis', [['tanza', '50']]),
  ped('E', 'pendiente', 'Ana', [['tanza', '4'], ['borcegos para perez', '1']], { logistica: { estado: 'listo' }, rrhh: { estado: 'en_compra' } }),
]);
const it = c => L.items.find(i => i.clave === c);
eq('tanza suma variantes y saltea entregado, cancelado y listo', [it('tanza').total, it('tanza').pedidos], [5, 2]);
eq('guantes: suma lo que tiene número y avisa lo que no', [it('guante').total, it('guante').sin_cantidad, it('guante').unidad, it('guante').panol], [10, 1, 'pares', 'rrhh']);
eq('matafuego va a HyS', it('matafuego').panol, 'hys');
eq('en_compra sigue en la lista', !!it('borcego'), true);
eq('el detalle guarda el texto original y quién', it('tanza').detalle.map(d => d.capataz + ':' + d.item).sort(), ['Juan:tanza', 'Pedro:rollo de tansa']);
eq('cuenta pedidos y capataces', [L.pedidos, L.capataces], [3, 3]);
eq('ordenado por más pedidos', L.items[0].pedidos >= L.items[L.items.length - 1].pedidos, true);
eq('lista vacía no rompe', A.listaInsumos(null), { items: [], pedidos: 0, capataces: 0 });

// ── Repuestos: todo pedido cae en una sola lista ──
['pedido', 'en_cotizacion', 'cotizado', 'a_comprar', 'cualquiera', undefined].forEach(e => eq('grupo ' + e, A.grupoRepuesto({ estado: e }), 'para_comprar'));
eq('grupo comprado', A.grupoRepuesto({ estado: 'comprado' }), 'comprado');
eq('grupo entregado', A.grupoRepuesto({ estado: 'entregado' }), 'entregado');

// ── Compra ──
const P = () => ({ estado: 'pedido', items: [{ descripcion: 'bomba', cantidad: 1 }, { descripcion: 'manguera', cantidad: 2 }] });
eq('sin proveedor', A.aplicarCompra(P(), { total: '100' }).error, 'Falta el proveedor');
eq('sin total', A.aplicarCompra(P(), { proveedor: 'X' }).error, 'Falta el total del ticket');
eq('total cero', A.aplicarCompra(P(), { proveedor: 'X', total: '0' }).error, 'Falta el total del ticket');
let r = A.aplicarCompra(P(), { proveedor: ' Hidráulica Sur ', total: '310.000' }, 'owen', '2026-12-13T10:00:00Z');
eq('compra completa', [r.patch.estado, r.patch.nota_precio, r.patch.nota_proveedor, r.completo, r.patch.comprado_at, r.patch.cotizado_por, r.patch.items.every(i => i.comprado)],
  ['comprado', 310000, 'Hidráulica Sur', true, '2026-12-13T10:00:00Z', 'owen', true]);
r = A.aplicarCompra(P(), { proveedor: 'A', total: '100', indices: [0] }, 'owen');
eq('compra parcial sigue para comprar', [r.patch.estado, r.faltan, r.patch.items.map(i => !!i.comprado), r.patch.comprado_at], ['a_comprar', 1, [true, false], undefined]);
const medio = { estado: 'a_comprar', nota_precio: 100, nota_proveedor: 'A', items: r.patch.items };
r = A.aplicarCompra(medio, { proveedor: 'B', total: '50,50' }, 'owen');
eq('el segundo ticket se suma', [r.patch.estado, r.patch.nota_precio, r.patch.nota_proveedor], ['comprado', 150.5, 'A · B']);
r = A.aplicarCompra({ estado: 'cotizado', nota_precio: 999, nota_proveedor: 'Viejo', items: P().items }, { proveedor: 'Nuevo', total: '200' });
eq('una cotización vieja no se suma al ticket', [r.patch.nota_precio, r.patch.nota_proveedor], [200, 'Nuevo']);
eq('índice que no falta', A.aplicarCompra(medio, { proveedor: 'B', total: '5', indices: [0] }).error, 'Marcá al menos un repuesto de los que faltan');
r = A.aplicarCompra({ estado: 'entregado', nota_precio: null, items: [{ descripcion: 'x', comprado: true }] }, { proveedor: 'C', total: '70' });
eq('cargar costo a uno entregado no le cambia el estado', [r.correccion, r.patch.estado, r.patch.nota_precio], [true, undefined, 70]);
eq('pedido sin ítems', A.aplicarCompra({ estado: 'pedido', items: [] }, { proveedor: 'C', total: '70' }).error, 'El pedido no tiene ítems');

// ── Cableado: módulo, rutas y panel ──
const api = fs.readFileSync(__dirname + '/panel_api.js', 'utf8'), panel = fs.readFileSync(__dirname + '/panel.js', 'utf8');
eq('módulo en MODULOS_PANEL', /const MODULOS_PANEL = \[[^\]]*'abastecimiento'/.test(api), true);
eq('ruta protegida por el módulo', api.includes("if (p.startsWith('/api/abastecimiento')) return 'abastecimiento';"), true);
eq('cambios.js conoce el módulo', require('./cambios').moduloDeRuta('/api/abastecimiento/repuestos/1/comprado'), 'abastecimiento');
eq('el alta de la orden de compra no está en Abastecimiento', /api\/abastecimiento[\s\S]*crearOrden\(/.test(api.slice(api.indexOf('// ABASTECIMIENTO (13-dic-2026)'), api.indexOf('// Agregar una observación desde el panel'))), false);
eq('Compras ya no tiene la pestaña Repuestos', panel.includes("comprasTab='repuestos';go('compras')"), false);
eq('el panel abre la vista', panel.includes("if(v==='abastecimiento')vAbastecimiento(view);"), true);
eq('se puede asignar a un usuario', panel.includes("['abastecimiento','Abastecimiento']"), true);


// ── Endpoints, con una base en memoria (no toca Supabase) ──
const path = require('path');
const db = { repuestos_taller: [], pedidos_insumos: [], pedidos_insumos_items: [], insumos_panol_reglas: [], ordenes_compra: [] };
function q(t) {
  const st = { op: 'select', f: [], patch: null, uno: false };
  const pasa = x => st.f.every(fn => fn(x));
  const armar = x => t === 'pedidos_insumos' ? { ...x, pedidos_insumos_items: db.pedidos_insumos_items.filter(i => i.pedido_id === x.id), capataces: { nombre: x._cap }, objetivos: { nombre: x._obj } }
    : t === 'repuestos_taller' ? { ...x, incidencias: { id: 'inc-' + x.id, numero_unidad: '250', tipo_equipo: 'Tractor' } } : { ...x };
  const run = () => {
    if (st.op === 'update') db[t].filter(pasa).forEach(x => Object.assign(x, st.patch));
    if (st.op === 'delete') { db[t] = db[t].filter(x => !pasa(x)); return { data: null, error: null }; }
    const filas = db[t].filter(pasa).map(armar);
    return st.uno ? { data: filas[0] || null, error: filas[0] || st.uno === 'maybe' ? null : { message: 'no rows' } } : { data: filas, error: null };
  };
  const o = {
    select() { return o; }, update(x) { st.op = 'update'; st.patch = x; return o; }, delete() { st.op = 'delete'; return o; },
    eq(k, v) { st.f.push(x => String(x[k]) === String(v)); return o; },
    not(k, op, v) { const vs = String(v).replace(/[()]/g, '').split(','); st.f.push(x => !vs.includes(String(x[k]))); return o; },
    order() { return o; }, limit() { return o; },
    single() { st.uno = true; return Promise.resolve(run()); }, maybeSingle() { st.uno = 'maybe'; return Promise.resolve(run()); },
    then(a, b2) { return Promise.resolve(run()).then(a, b2); },
  };
  return o;
}
const sb = { from: q, storage: { from: () => ({}) } };
const mock = (f, exp) => { require.cache[path.join(__dirname, f)] = { exports: exp, loaded: true, id: f }; };
mock('supabase.js', sb); mock('supabase_compras.js', sb);
mock('notificar.js', { notificarCapataz: async () => true, notificarCapatazTemplate: async () => true, notificarConFallback: async () => ({ ok: true }), mensajeEstadoIncidencia: () => '', mensajeCierreSinReparar: () => '', MOTIVOS_CIERRE: {} });
process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'AC' + '0'.repeat(32);
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || '0'.repeat(32);
const logOrig = console.log; console.log = (...a) => { if (!/^\[/.test(String(a[0]))) logOrig(...a); };
const router = require('./panel_api.js');
async function call(metodo, ruta, { body, params } = {}) {
  const l = router.stack.find(x => x.route && x.route.path === ruta && x.route.methods[metodo]);
  if (!l) throw new Error('no existe la ruta ' + metodo + ' ' + ruta);
  const h = l.route.stack[l.route.stack.length - 1].handle;
  return new Promise(r => { const res = { status(c) { this.c = c; return this; }, json(j) { r({ c: this.c || 200, j }); } };
    h({ body: body || {}, query: {}, params: params || {}, usuario: 'owen' }, res); });
}
(async () => {
  db.repuestos_taller.push(
    { id: 'p1', estado: 'pedido', created_at: '2026-12-01T10:00:00Z', items: [{ descripcion: 'bomba', cantidad: 1 }, { descripcion: 'manguera', cantidad: 2 }] },
    { id: 'p2', estado: 'a_comprar', created_at: '2026-12-05T10:00:00Z', orden_compra_id: 'oc1', items: [{ descripcion: 'batería', cantidad: 1 }] },
    { id: 'p3', estado: 'entregado', created_at: '2026-11-01T10:00:00Z', nota_proveedor: 'Hidráulica Sur', nota_precio: 900, items: [{ descripcion: 'x', comprado: true }] });
  db.ordenes_compra.push({ id: 'oc1', estado: 'abierta', numero: 'OC-1', total_estimado: 0, data: {} });
  db.pedidos_insumos.push({ id: 'A', estado: 'pendiente', _cap: 'Juan', _obj: 'UCC', panoles: {} }, { id: 'B', estado: 'entregado', _cap: 'Ana', _obj: 'X', panoles: {} });
  db.pedidos_insumos_items.push({ id: 1, pedido_id: 'A', item: 'tanza', cantidad: '3', entregado: true }, { id: 2, pedido_id: 'A', item: 'rollo de tansa', cantidad: '2', entregado: true }, { id: 3, pedido_id: 'B', item: 'tanza', cantidad: '9', entregado: true });
  const R = '/api/abastecimiento/repuestos/:id/';

  let g = await call('get', '/api/abastecimiento');
  eq('GET trae repuestos, insumos y proveedores', [g.c, g.j.repuestos.length, g.j.insumos.items.length, g.j.insumos.items[0].total, g.j.proveedores], [200, 3, 1, 5, ['Hidráulica Sur']]);
  let c = await call('post', R + 'comprado', { params: { id: 'p1' }, body: { proveedor: 'Agro', total: '' } });
  eq('sin total no deja comprar', [c.c, db.repuestos_taller[0].estado], [400, 'pedido']);
  c = await call('post', R + 'entregado', { params: { id: 'p1' } });
  eq('no se entrega lo que no se compró', c.c, 422);
  c = await call('post', R + 'comprado', { params: { id: 'p1' }, body: { proveedor: 'Agro', total: '100', indices: [1] } });
  eq('compra parcial', [c.c, c.j.completo, c.j.faltan, db.repuestos_taller[0].estado], [200, false, 1, 'a_comprar']);
  c = await call('post', R + 'comprado', { params: { id: 'p1' }, body: { proveedor: 'Hidro', total: '50' } });
  eq('se completa y suma los dos tickets', [c.j.completo, db.repuestos_taller[0].estado, db.repuestos_taller[0].nota_precio, db.repuestos_taller[0].nota_proveedor, db.repuestos_taller[0].cotizado_por], [true, 'comprado', 150, 'Agro · Hidro', 'owen']);
  eq('no crea orden de compra', db.ordenes_compra.length, 1);
  eq('la respuesta trae la unidad', c.j.pedido.incidencias.numero_unidad, '250');
  c = await call('delete', '/api/abastecimiento/repuestos/:id', { params: { id: 'p1' } });
  eq('lo comprado no se elimina', [c.c, db.repuestos_taller.length], [422, 3]);
  c = await call('post', R + 'entregado', { params: { id: 'p1' } });
  eq('entregado', [c.c, db.repuestos_taller[0].estado, !!db.repuestos_taller[0].entregado_at], [200, 'entregado', true]);
  c = await call('post', R + 'entregado', { params: { id: 'p1' } });
  eq('no se entrega dos veces', c.c, 422);
  c = await call('post', R + 'comprado', { params: { id: 'p2' }, body: { proveedor: 'Baterías', total: '142.000' } });
  eq('un pedido viejo con orden le completa el monto', [c.j.completo, db.ordenes_compra[0].total_estimado, db.ordenes_compra[0].proveedor], [true, 142000, 'Baterías']);
  c = await call('post', R + 'comprado', { params: { id: 'p3' }, body: { proveedor: 'Otro', total: '1.000' } });
  eq('corregir el costo de uno entregado', [c.j.correccion, db.repuestos_taller[2].estado, db.repuestos_taller[2].nota_precio], [true, 'entregado', 1000]);
  c = await call('post', R + 'comprado', { params: { id: 'nada' }, body: { proveedor: 'x', total: '1' } });
  eq('pedido inexistente', c.c, 404);
  db.repuestos_taller.push({ id: 'p4', estado: 'pedido', items: [{ descripcion: 'dup' }] });
  c = await call('delete', '/api/abastecimiento/repuestos/:id', { params: { id: 'p4' } });
  eq('un pedido sin comprar sí se elimina', [c.c, db.repuestos_taller.length], [200, 3]);

  console.log = logOrig;
  console.log(`${ok} ok · ${mal} mal`);
  process.exit(mal ? 1 : 0);
})();
