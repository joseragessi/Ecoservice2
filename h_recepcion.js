// Harness de Abastecimiento → "Llegó" (recepcion.js): lectura, emparejado y
// confirmación, con una base en memoria. No toca Supabase ni la API de Claude.
//   node h_recepcion.js
const path = require('path');
let ok = 0, mal = 0;
function eq(nombre, a, b) {
  if (JSON.stringify(a) === JSON.stringify(b)) ok++;
  else { mal++; console.log(`✗ ${nombre} — esperaba ${JSON.stringify(b)} y dio ${JSON.stringify(a)}`); }
}
const db = { panol_items: [], panol_movimientos: [], panol_alias: [], repuestos_taller: [], abastecimiento_ingresos: [] };
let sinTablaIngresos = false, sinColumnaPanol = false;
const subidas = [];
function q(t) {
  const st = { op: 'select', f: [], patch: null, uno: false };
  const tabla = () => (t === 'panol_disponible' ? db.panol_items.map(x => ({ ...x, disponible: x.cantidad })) : db[t]);
  const pasa = x => st.f.every(fn => fn(x));
  const run = () => {
    if (t === 'abastecimiento_ingresos' && sinTablaIngresos) return { data: null, error: { message: 'relation "abastecimiento_ingresos" does not exist' } };
    if (st.op === 'insert') {
      if (t === 'panol_items' && sinColumnaPanol && 'panol' in st.patch) return { data: null, error: { message: 'column "panol" does not exist' } };
      const fila = { id: t[0] + '-' + (db[t].length + 1), created_at: new Date().toISOString(), ...st.patch };
      db[t].push(fila); return { data: st.uno ? fila : [fila], error: null };
    }
    if (st.op === 'update') { db[t].filter(pasa).forEach(x => Object.assign(x, st.patch)); return { data: null, error: null }; }
    const filas = tabla().filter(pasa).map(x => (t === 'repuestos_taller' ? { ...x, incidencias: { numero_unidad: x._uni, tipo_equipo: 'Tractor' } } : { ...x }));
    return st.uno ? { data: filas[0] || null, error: null } : { data: filas, error: null };
  };
  const o = {
    select() { return o; }, insert(x) { st.op = 'insert'; st.patch = x; return o; }, update(x) { st.op = 'update'; st.patch = x; return o; },
    eq(k, v) { st.f.push(x => String(x[k]) === String(v)); return o; },
    not(k, op, v) { const vs = String(v).replace(/[()]/g, '').split(','); st.f.push(x => !vs.includes(String(x[k]))); return o; },
    order() { return o; }, limit() { return o; },
    single() { st.uno = true; return Promise.resolve(run()); }, maybeSingle() { st.uno = true; return Promise.resolve(run()); },
    then(a, b) { return Promise.resolve(run()).then(a, b); },
  };
  return o;
}
const sb = { from: q, storage: { from: () => ({
  upload: async (ruta, buf, o) => { subidas.push({ ruta, bytes: buf.length, tipo: o.contentType }); return { error: null }; },
  createSignedUrl: async ruta => ({ data: { signedUrl: 'https://firmada/' + ruta }, error: null }) }) } };
require.cache[path.join(__dirname, 'supabase.js')] = { exports: sb, loaded: true, id: 'supabase.js' };
const logOrig = console.log, errOrig = console.error;
console.log = (...a) => { if (!/^\[/.test(String(a[0]))) logOrig(...a); };
console.error = () => {};
const R = require('./recepcion');

// La "IA": lo que devolvería Claude para la foto de prueba.
let respuestaIA = null, fallaIA = false;
global.fetch = async () => (fallaIA ? { ok: false, status: 529, text: async () => 'overloaded' }
  : { ok: true, json: async () => ({ content: [{ type: 'text', text: '```json\n' + JSON.stringify(respuestaIA) + '\n```' }] }) });
const FOTO = Buffer.alloc(4000, 7).toString('base64');

(async () => {
  // ── Lectura: no se usa crudo lo que devuelve la IA ──
  const lim = R.limpiarLectura({ proveedor: '  Agro   Centro ', fecha: '13/12/2026', total: '412600', items: [
    { descripcion: 'Glifosato 20 L', cantidad: 2, presentacion_cantidad: 20, presentacion_unidad: 'Litros', importe: 180000.456 },
    { descripcion: '', cantidad: 3 }, { descripcion: 'IVA', cantidad: -1, importe: 'x' }, null ] });
  eq('limpia proveedor, fecha mal formada y total', [lim.proveedor, lim.fecha, lim.total], ['Agro Centro', null, 412600]);
  eq('descarta renglones sin descripción y números inválidos', [lim.items.length, lim.items[0].presentacion_unidad, lim.items[0].importe, lim.items[1].cantidad, lim.items[1].importe], [2, 'l', 180000.46, null, null]);
  eq('respuesta que no es objeto', R.limpiarLectura('hola').items, []);

  // ── Emparejado ──
  eq('parecido: tanza 3mm rollo / Tanza 3mm', R.parecido('Tanza 3 mm x rollo', 'Tanza 3mm') >= 0.5, true);
  eq('parecido: nada que ver', R.parecido('Cinta teflón', 'Aceite 2T'), 0);
  eq('unidad', [R.unidadBase('Lts'), R.unidadBase('KG'), R.unidadBase('u')], ['l', 'kg', null]);
  eq('2 bidones de 20 L a un ítem en litros suman 40', R.cantidadSugerida({ cantidad: 2, presentacion_cantidad: 20, presentacion_unidad: 'l' }, { unidad: 'L' }), 40);
  eq('a un ítem en unidades le suman 2', R.cantidadSugerida({ cantidad: 2, presentacion_cantidad: 20, presentacion_unidad: 'l' }, { unidad: 'u' }), 2);

  db.panol_items.push(
    { id: 10, nombre: 'Glifosato', cantidad: 0, unidad: 'L', categoria: 'insumo' },
    { id: 11, nombre: 'Tanza 3mm', cantidad: 2, unidad: 'rollos', categoria: 'insumo' },
    { id: 12, nombre: 'Aceite 2T', cantidad: 3, unidad: 'L', categoria: 'insumo' },
    { id: 13, nombre: 'Palas de punta', cantidad: 4, unidad: 'u', categoria: 'herramienta' },
    { id: 14, nombre: 'Palas anchas', cantidad: 2, unidad: 'u', categoria: 'herramienta' },
    { id: 15, nombre: 'Guantes', cantidad: 12, unidad: 'pares', categoria: 'insumo' });
  db.panol_alias.push({ id: 1, texto: 'hilo nylon 3mm', item_id: 11, veces: 2 });
  db.repuestos_taller.push(
    { id: 'p1', estado: 'pedido', _uni: '250', items: [{ descripcion: 'bomba hidráulica', cantidad: 1 }, { descripcion: 'manguera de alta', cantidad: 2 }] },
    { id: 'p2', estado: 'comprado', _uni: '45', items: [{ descripcion: 'batería', cantidad: 1, comprado: true }] });
  const ctx = { panol: db.panol_items.map(x => ({ ...x, disponible: x.cantidad })), alias: { 'hilo nylon 3mm': 11 }, repuestos: db.repuestos_taller.map(x => ({ ...x, incidencias: { numero_unidad: x._uni, tipo_equipo: 'Tractor' } })) };
  eq('candidatos del taller: solo lo que falta comprar', R.candidatosTaller(ctx.repuestos).map(c => c.pedido_id + ':' + c.index + ':' + c.unidad), ['p1:0:Tractor 250', 'p1:1:Tractor 250']);
  const P = R.proponer([
    { descripcion: 'Glifosato 20 L', cantidad: 2, presentacion_cantidad: 20, presentacion_unidad: 'l' },
    { descripcion: 'Hilo nylon 3mm', cantidad: 7 }, { descripcion: 'Bomba hidráulica T250', cantidad: 1 },
    { descripcion: 'Cinta teflón', cantidad: 3 }, { descripcion: 'Palas', cantidad: 2 }, { descripcion: 'guantes', cantidad: 60 }], ctx);
  eq('glifosato → pañol, en litros', [P[0].destino.tipo, P[0].destino.item_id, P[0].cantidad_sugerida], ['panol', 10, 40]);
  eq('lo aprendido gana', [P[1].destino.tipo, P[1].destino.item_id, P[1].destino.via], ['panol', 11, 'aprendido']);
  eq('repuesto pedido por el taller', [P[2].destino.tipo, P[2].destino.pedido_id, P[2].destino.index], ['taller', 'p1', 0]);
  eq('lo que no conoce lo pregunta', [P[3].destino.tipo, P[3].sugerencias.panol.length], ['duda', 0]);
  eq('con dos parecidos pregunta en vez de adivinar', [P[4].destino.tipo, P[4].sugerencias.panol.sort()], ['duda', [13, 14]]);
  eq('nombre exacto', [P[5].destino.tipo, P[5].destino.item_id], ['panol', 15]);
  eq('sin líneas', R.proponer(null, ctx), []);

  // ── Validación ──
  const L = (d, extra) => ({ descripcion: 'x', cantidad: 1, destino: d, ...extra });
  eq('sin proveedor', R.validar({ lineas: [L({ tipo: 'ninguno' })] }).error, 'Falta el proveedor');
  eq('sin líneas', R.validar({ proveedor: 'A', lineas: [] }).error, 'No hay ninguna línea para cargar');
  eq('línea sin destino', R.validar({ proveedor: 'A', lineas: [L({ tipo: 'duda' })] }).error, 'Falta decir a dónde va "x"');
  eq('pañol sin cantidad', R.validar({ proveedor: 'A', lineas: [L({ tipo: 'panol', item_id: 1 }, { cantidad: 0 })] }).error, 'Poné la cantidad de "x"');
  eq('pañol sin ítem', R.validar({ proveedor: 'A', lineas: [L({ tipo: 'panol' })] }).error, 'Elegí el ítem del pañol para "x"');
  eq('nuevo sin nombre', R.validar({ proveedor: 'A', lineas: [L({ tipo: 'nuevo' })] }).error, 'Poné el nombre del ítem nuevo para "x"');
  eq('taller sin pedido', R.validar({ proveedor: 'A', lineas: [L({ tipo: 'taller' })] }).error, 'Elegí el pedido del taller para "x"');
  eq('sin total se usa la suma de los renglones', R.validar({ proveedor: 'A', lineas: [L({ tipo: 'ninguno' }, { importe: '1.000,50' }), L({ tipo: 'ninguno' }, { importe: 99.5 })] }).datos.total, 1100);

  // ── Leer y proponer ──
  respuestaIA = { proveedor: 'Agro Centro', numero: '0004-00012873', fecha: '2026-12-13', total: 412600, items: [
    { descripcion: 'Glifosato 20 L', cantidad: 2, presentacion_cantidad: 20, presentacion_unidad: 'l', importe: 180000 },
    { descripcion: 'Bomba hidr. T250', cantidad: 1, importe: 200000 }] };
  let r = await R.leerYProponer(FOTO, 'image/jpeg', 'Pañol');
  eq('sube la foto y devuelve la propuesta', [subidas.length, /^ingresos\/\d{4}-\d{2}\/.+\.jpg$/.test(r.foto_ruta), r.proveedor, r.total, r.lineas.length, r.aviso, r.panol.length, r.taller.length], [1, true, 'Agro Centro', 412600, 2, null, 6, 2]);
  eq('cada ítem del pañol sale con su área', r.panol.find(x => x.id === 15).area, 'rrhh');
  eq('sin foto', (await R.leerYProponer('', 'image/jpeg')).error, 'No llegó la foto');
  fallaIA = true;
  r = await R.leerYProponer(FOTO, 'application/pdf', 'jose');
  eq('si la IA falla igual deja cargar a mano', [!!r.foto_ruta, r.lineas, /a mano/.test(r.aviso), subidas[1].tipo, /\.pdf$/.test(r.foto_ruta)], [true, [], true, 'application/pdf', true]);
  fallaIA = false; respuestaIA = { items: [] };
  r = await R.leerYProponer(FOTO, 'image/jpeg', 'jose');
  eq('foto que no es un comprobante', /No encontré renglones/.test(r.aviso), true);

  // ── Confirmar ──
  sinTablaIngresos = true;
  let falló = null;
  try { await R.confirmar({ proveedor: 'A', lineas: [{ descripcion: 'Tanza', cantidad: 7, destino: { tipo: 'panol', item_id: 11 } }] }, 'jose', 'panel'); } catch (e) { falló = e.message; }
  eq('sin la tabla falla ANTES de tocar el stock', [/corriste el SQL/.test(falló || ''), db.panol_items[1].cantidad, db.panol_movimientos.length], [true, 2, 0]);
  sinTablaIngresos = false;
  let c = await R.confirmar({ lineas: [] }, 'jose', 'panel');
  eq('validación en confirmar', [c.status, c.error], [400, 'Falta el proveedor']);

  sinColumnaPanol = true;
  c = await R.confirmar({ proveedor: 'Agro Centro', numero: '0004-1', fecha: '2026-12-13', total: '412.600', foto_ruta: 'ingresos/2026-12/a.jpg', lineas: [
    { descripcion: 'Glifosato 20 L', cantidad: 40, importe: 180000, destino: { tipo: 'panol', item_id: 10 } },
    { descripcion: 'Hilo de nylon', cantidad: 7, importe: 30000, destino: { tipo: 'panol', item_id: 11 } },
    { descripcion: 'Bomba hidr. T250', cantidad: 1, importe: 200000, destino: { tipo: 'taller', pedido_id: 'p1', index: 0 } },
    { descripcion: 'Cinta teflón', cantidad: 3, importe: 2600, destino: { tipo: 'nuevo', nombre: 'Cinta teflón', unidad: 'u' } },
    { descripcion: 'Flete', cantidad: 1, destino: { tipo: 'ninguno' } }] }, 'Pañol', 'app');
  const res = c.resultado;
  eq('resultado', [c.status, res.al_panol.map(x => x.nombre + '+' + x.cantidad + '=' + x.queda), res.taller, res.sin_stock, res.errores],
    [200, ['Glifosato+40=40', 'Tanza 3mm+7=9', 'Cinta teflón+3=3'], [{ unidad: 'Tractor 250', repuestos: ['bomba hidráulica'], completo: false }], 1, []]);
  eq('stock actualizado', [db.panol_items[0].cantidad, db.panol_items[1].cantidad, db.panol_items.length], [40, 9, 7]);
  const nuevo = db.panol_items[6];
  eq('ítem nuevo, aunque falte la columna panol', [nuevo.nombre, nuevo.categoria, nuevo.retornable, nuevo.cantidad, 'panol' in nuevo], ['Cinta teflón', 'insumo', false, 3, false]);
  eq('movimientos de ingreso con proveedor y remito', [db.panol_movimientos.length, db.panol_movimientos[0].tipo, db.panol_movimientos[0].estado, db.panol_movimientos[0].nota, db.panol_movimientos[0].entrego], [3, 'ingreso', 'ingresado', 'compra · Agro Centro · remito 0004-1', 'Pañol']);
  const p1 = db.repuestos_taller[0];
  eq('repuesto del taller: comprado ese renglón, el pedido sigue abierto', [p1.estado, p1.items.map(i => !!i.comprado), p1.items[0].precio, p1.items[0].proveedor, p1.nota_precio, p1.nota_proveedor], ['a_comprar', [true, false], 200000, 'Agro Centro', 200000, 'Agro Centro']);
  eq('aprende el nombre nuevo', db.panol_alias.find(a => a.texto === 'hilo de nylon').item_id, 11);
  const reg = db.abastecimiento_ingresos[0];
  eq('registro del ingreso', [db.abastecimiento_ingresos.length, reg.proveedor, reg.total, reg.cargado_por, reg.origen, reg.estado, reg.lineas.length, reg.lineas.map(l => l.destino)], [1, 'Agro Centro', 412600, 'Pañol', 'app', 'confirmado', 5, ['panol', 'panol', 'taller', 'nuevo', 'ninguno']]);
  sinColumnaPanol = false;

  c = await R.confirmar({ proveedor: 'Agro Centro', foto_ruta: 'ingresos/2026-12/a.jpg', lineas: [{ descripcion: 'x', cantidad: 1, destino: { tipo: 'panol', item_id: 10 } }] }, 'Pañol', 'app');
  eq('el mismo remito no se carga dos veces', [c.status, db.panol_items[0].cantidad], [409, 40]);

  c = await R.confirmar({ proveedor: 'Hidro', lineas: [
    { descripcion: 'manguera', cantidad: 2, importe: 50000, destino: { tipo: 'taller', pedido_id: 'p1', index: 1 } },
    { descripcion: 'batería', cantidad: 1, destino: { tipo: 'taller', pedido_id: 'p2', index: 0 } },
    { descripcion: 'fantasma', cantidad: 1, destino: { tipo: 'panol', item_id: 999 } },
    { descripcion: 'Guantes moteados', cantidad: 60, destino: { tipo: 'nuevo', nombre: 'Guantes moteados', categoria: 'insumo' } }] }, 'owen', 'panel');
  eq('el segundo ticket completa el pedido y suma el costo', [p1.estado, p1.nota_precio, p1.nota_proveedor, !!p1.comprado_at, c.resultado.taller[0].completo], ['comprado', 250000, 'Agro Centro · Hidro', true, true]);
  eq('lo que falla se informa y lo demás se carga igual', [c.resultado.errores.length, c.resultado.al_panol.map(x => x.nombre), db.abastecimiento_ingresos[1].estado], [2, ['Guantes moteados'], 'con_errores']);
  eq('un pedido ya comprado no se toca', db.repuestos_taller[1].items[0].proveedor, undefined);
  eq('el ítem nuevo queda marcado con su área', db.panol_items[7].panol, 'rrhh');

  eq('lista de ingresos', (await R.listar()).length, 2);
  eq('foto firmada', await R.urlFoto(reg.id), 'https://firmada/ingresos/2026-12/a.jpg');
  eq('ingreso sin foto', await R.urlFoto(db.abastecimiento_ingresos[1].id), null);

  // ── Cableado ──
  const fs = require('fs');
  const app = fs.readFileSync(__dirname + '/app_api.js', 'utf8'), api = fs.readFileSync(__dirname + '/panel_api.js', 'utf8');
  eq('la app solo deja a pañol y supervisor', (app.match(/\/api\/app\/abastecimiento\/(leer|confirmar)', authApp\(\['panol', 'supervisor'\]\)/g) || []).length, 2);
  eq('el panel lo protege con el módulo', ['/api/abastecimiento/ingresos', '/api/abastecimiento/ingresos/leer', '/api/abastecimiento/ingresos/:id/foto'].every(r2 => api.includes(`'${r2}', auth`)), true);
  eq('cambios.js avisa al panel cuando carga la app', require('./cambios').moduloDeRuta('/api/app/abastecimiento/confirmar'), 'abastecimiento');

  console.log = logOrig;
  console.log(`${ok} ok · ${mal} mal`);
  process.exit(mal ? 1 : 0);
})();
