// Harness de Insumos por pañol (panoles.js + endpoints de panel_api.js + fotos del bot).
// Base de datos en memoria: no toca Supabase ni manda WhatsApp.
//   node h_insumos_panoles.js
const path = require('path');
const D = __dirname;
let ok = 0, mal = 0;
const eq = (n, a, b) => { if (JSON.stringify(a) === JSON.stringify(b)) { ok++; console.log('✓ ' + n); } else { mal++; console.log('✗ ' + n + ' — dio ' + JSON.stringify(a) + ' · esperaba ' + JSON.stringify(b)); } };

// ── Supabase de mentira ───────────────────────────────────────
const db = { pedidos_insumos: [], pedidos_insumos_items: [], insumos_panol_reglas: [], capataces: [], objetivos: [] };
const subidas = [];
function armar(t, fila, cols) {
  const r = { ...fila };
  if (t === 'pedidos_insumos') {
    if (/pedidos_insumos_items/.test(cols)) r.pedidos_insumos_items = db.pedidos_insumos_items.filter(i => i.pedido_id === fila.id).map(i => ({ ...i }));
    if (/capataces/.test(cols)) r.capataces = db.capataces.find(c => c.id === fila.capataz_id) || null;
    if (/objetivos/.test(cols)) r.objetivos = db.objetivos.find(o => o.id === fila.objetivo_id) || null;
  }
  if (t === 'pedidos_insumos_items' && /pedidos_insumos!inner/.test(cols)) r.pedidos_insumos = db.pedidos_insumos.find(p => p.id === fila.pedido_id);
  return r;
}
function q(t) {
  const st = { op: 'select', cols: '*', f: [], patch: null, uno: false, lim: null };
  const pasa = fila => st.f.every(fn => fn(fila));
  const run = () => {
    const tabla = db[t] || (db[t] = []);
    if (st.op === 'insert') { const filas = (Array.isArray(st.patch) ? st.patch : [st.patch]).map(x => ({ id: x.id || t[0] + (tabla.length + 1) + Math.random().toString(36).slice(2, 5), created_at: new Date().toISOString(), ...x })); tabla.push(...filas); return { data: st.uno ? filas[0] : filas, error: null }; }
    if (st.op === 'upsert') { const i = tabla.findIndex(x => x.clave === st.patch.clave); if (i >= 0) tabla[i] = { ...tabla[i], ...st.patch }; else tabla.push({ ...st.patch }); return { data: null, error: null }; }
    if (st.op === 'update') { tabla.filter(pasa).forEach(x => Object.assign(x, st.patch)); return { data: null, error: null }; }
    if (st.op === 'delete') { db[t] = tabla.filter(x => !pasa(x)); return { data: null, error: null }; }
    let filas = tabla.map(x => armar(t, x, st.cols)).filter(pasa);
    if (st.ord) filas.sort((a, b) => String(a[st.ord.c]).localeCompare(String(b[st.ord.c])) * (st.ord.asc ? 1 : -1));
    if (st.lim) filas = filas.slice(0, st.lim);
    return st.uno ? { data: filas[0] || null, error: filas[0] || st.uno === 'maybe' ? null : { message: 'no rows' } } : { data: filas, error: null };
  };
  const val = (fila, k) => k.includes('.') ? (fila[k.split('.')[0]] || {})[k.split('.')[1]] : fila[k];
  const o = {
    select(c) { if (st.op === 'select') st.cols = c || '*'; return o; },
    insert(x) { st.op = 'insert'; st.patch = x; return o; }, update(x) { st.op = 'update'; st.patch = x; return o; },
    upsert(x) { st.op = 'upsert'; st.patch = x; return o; }, delete() { st.op = 'delete'; return o; },
    eq(k, v) { st.f.push(x => String(val(x, k)) === String(v)); return o; },
    in(k, vs) { st.f.push(x => vs.map(String).includes(String(val(x, k)))); return o; },
    not(k, op, v) { st.f.push(x => val(x, k) != null); return o; },
    gte(k, v) { st.f.push(x => String(val(x, k)) >= String(v)); return o; },
    order(c, op) { st.ord = { c, asc: !op || op.ascending !== false }; return o; }, limit(n) { st.lim = n; return o; },
    single() { st.uno = true; return Promise.resolve(run()); }, maybeSingle() { st.uno = 'maybe'; return Promise.resolve(run()); },
    then(a, b) { return Promise.resolve(run()).then(a, b); },
  };
  return o;
}
const sb = { from: q, storage: { from: () => ({
  upload: async (ruta, buf) => { subidas.push({ ruta, bytes: buf.length }); return { error: null }; },
  createSignedUrl: async ruta => ({ data: { signedUrl: 'https://firmada/' + ruta }, error: null }) }) } };
const mock = (f, exp) => { require.cache[path.join(D, f)] = { exports: exp, loaded: true, id: f }; };
mock('supabase.js', sb); mock('supabase_compras.js', sb);
const avisos = [];
mock('notificar.js', { notificarCapataz: async (t, m) => { avisos.push({ t, m }); return true; }, notificarCapatazTemplate: async () => true, notificarConFallback: async () => ({ ok: true }), mensajeEstadoIncidencia: () => '', mensajeCierreSinReparar: () => '', MOTIVOS_CIERRE: {} });
mock('insumos_ia.js', { interpretarInsumos: async t => ({ objetivo: null, items: [{ item: 'filtro husqvarna', cantidad: '2' }, { item: 'matafuego', cantidad: null }] }) });
mock('sesion.js', { conPersistencia: (m, s, f) => f, restaurar: async () => null, persistir() {}, eliminar() {}, limpiarTel: t => t, TTL_MS: 1 });
process.env.TWILIO_ACCOUNT_SID = process.env.TWILIO_ACCOUNT_SID || 'AC' + '0'.repeat(32);
process.env.TWILIO_AUTH_TOKEN = process.env.TWILIO_AUTH_TOKEN || '0'.repeat(32);
global.fetch = async () => ({ ok: true, arrayBuffer: async () => new Uint8Array(2048).buffer });   // "descarga" de Twilio

const PAN = require('./panoles');
const logOrig = console.log; console.log = (...a) => { if (!/^\[/.test(String(a[0]))) logOrig(...a); };
const router = require('./panel_api.js');
async function call(metodo, ruta, { body, query, params } = {}) {
  const l = router.stack.find(x => x.route && x.route.path === ruta && x.route.methods[metodo]);
  if (!l) throw new Error('no existe la ruta ' + metodo + ' ' + ruta);
  const h = l.route.stack[l.route.stack.length - 1].handle;
  return new Promise(r => { const res = { _h: {}, status(c) { this.c = c; return this; }, setHeader(k, v) { this._h[k] = v; }, json(j) { r({ c: this.c || 200, j }); }, send(b) { r({ c: this.c || 200, b, h: this._h }); } };
    h({ body: body || {}, query: query || {}, params: params || {}, usuario: 'jose' }, res); });
}

(async () => {
  // ── 1 · Clasificación ──
  eq('matafuego → HyS', PAN.panolAuto('Matafuego'), 'hys');
  eq('bandeja contenedora para agroquímicos → HyS', PAN.panolAuto('bandeja contenedora para agroquímicos'), 'hys');
  eq('botiquín → HyS', PAN.panolAuto('botiquín primeros auxilios'), 'hys');
  eq('conos → HyS', PAN.panolAuto('conos'), 'hys');
  eq('guantes → RRHH (el EPP queda en RRHH)', PAN.panolAuto('guantes de nitrilo'), 'rrhh');
  eq('pantalón para Fulano → RRHH', PAN.panolAuto('pantalón cargo para barraza alexis'), 'rrhh');
  eq('nafta → Logística', PAN.panolAuto('nafta'), 'logistica');
  eq('mochila para fumigar → Logística', PAN.panolAuto('mochila para fumigar'), 'logistica');
  eq('etiquetas de nafta → sin clasificar', PAN.panolAuto('etiquetas de nafta pura'), 'sin');
  eq('banderines → sin clasificar', PAN.panolAuto('banderines'), 'sin');
  eq('carteles para motoguadaña → sin clasificar', PAN.panolAuto('carteles para motoguadaña husqvarna'), 'sin');
  eq('carteles (solos) → HyS', PAN.panolAuto('carteles completos'), 'hys');
  eq('una regla guardada le gana a la lista', PAN.panolDe({ item: 'Banderines' }, { banderines: 'hys' }), 'hys');
  eq('lo movido a mano le gana a la regla', PAN.panolDe({ item: 'Banderines', panol: 'logistica' }, { banderines: 'hys' }), 'logistica');

  // ── 2 · Datos ──
  db.objetivos.push({ id: 1, nombre: 'Country Jockey Club' });
  db.capataces.push({ id: 9, nombre: 'Alexis Barraza', telefono: '549351', objetivo_id: 1, activo: true });
  const viejo = new Date(Date.now() - 6 * 864e5).toISOString();
  db.pedidos_insumos.push({ id: 'P1', estado: 'pendiente', capataz_id: 9, objetivo_id: 1, created_at: viejo, panoles: {}, fotos: [{ ruta: 'insumos/a.jpg', nota: 'filtro' }] });
  [['i1', 'bolsas', '50'], ['i2', 'nafta', '20 lts'], ['i3', 'guantes', '6'], ['i4', 'matafuego', '1'], ['i5', 'banderines', '3']]
    .forEach(([id, item, cantidad]) => db.pedidos_insumos_items.push({ id, pedido_id: 'P1', item, cantidad, entregado: true }));
  db.pedidos_insumos.push({ id: 'P0', estado: 'entregado', capataz_id: 9, objetivo_id: 1, created_at: viejo, entregado_at: viejo, panoles: {}, fotos: [] });
  db.pedidos_insumos_items.push({ id: 'i0', pedido_id: 'P0', item: 'tanza', cantidad: '2', entregado: true });

  let r = await call('get', '/api/insumos');
  let p1 = r.j.find(p => p.id === 'P1');
  eq('el pedido sale repartido en 4 bloques', Object.keys(p1.pan).sort(), ['hys', 'logistica', 'rrhh', 'sin']);
  eq('Logística tiene 2 ítems', p1.pan.logistica.n, 2);
  eq('todo arranca pendiente', [p1.pan.logistica.estado, p1.pan.rrhh.estado, p1.pan.hys.estado], ['pendiente', 'pendiente', 'pendiente']);
  eq('un pedido viejo entregado entero cuenta entregado', r.j.find(p => p.id === 'P0').pan.logistica.estado, 'entregado');

  // En la base real, entregado viene en TRUE por defecto aunque el pedido esté pendiente
  const pendP = PAN.anotarPedido({ id: 'PV', estado: 'pendiente', panoles: {}, pedidos_insumos_items: [
    { id: 'v1', item: 'bandeja contenedora', entregado: true }, { id: 'v2', item: 'nafta', entregado: true }] }, {});
  eq('pedido pendiente con entregado=true por defecto sigue PENDIENTE', [pendP.pan.hys.estado, pendP.pan.logistica.estado], ['pendiente', 'pendiente']);
  eq('y sus ítems figuran sin entregar', pendP.pedidos_insumos_items.map(i => i.entregado_ef), [null, null]);

  // ── 3 · Fecha estimada y estados ──
  const ayer = new Date(Date.now() - 864e5).toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' });
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'logistica', fecha_estimada: ayer } });
  eq('guardar fecha estimada', r.j.ok, true);
  eq('guardar la fecha NO manda aviso', avisos.length, 0);
  p1 = (await call('get', '/api/insumos')).j.find(p => p.id === 'P1');
  eq('fecha de ayer → vencido', p1.pan.logistica.vencido, true);
  eq('RRHH sin fecha no está vencido', p1.pan.rrhh.vencido, false);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'logistica', estado: 'en_compra' } });
  eq('pasar a En compra no avisa', [r.j.ok, avisos.length], [true, 0]);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'hys', estado: 'listo' } });
  eq('Listo para retirar avisa al capataz', [r.j.notificado, avisos.length], [true, 1]);
  eq('el aviso nombra el pañol y sus ítems', /HyS: listo para retirar/.test(avisos[0].m) && /matafuego/.test(avisos[0].m) && !/bolsas/.test(avisos[0].m), true);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'hys', fecha_estimada: '12/12/2026' } });
  eq('fecha mal escrita → rechaza', r.c, 400);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'xx', estado: 'listo' } });
  eq('pañol inexistente → rechaza', r.c, 400);

  // ── 4 · Entregas por pañol ──
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'hys', estado: 'entregado' } });
  eq('HyS entrega: el pedido todavía NO está completo', [r.j.ok, r.j.completo], [true, false]);
  eq('el pedido sigue pendiente', db.pedidos_insumos.find(p => p.id === 'P1').estado, 'pendiente');
  eq('el ítem de HyS quedó entregado', db.pedidos_insumos_items.find(i => i.id === 'i4').entregado, true);
  eq('los de otros pañoles siguen sin entregar', (await call('get', '/api/insumos')).j.find(p => p.id === 'P1').pedidos_insumos_items.filter(i => i.panol_ef !== 'hys').map(i => i.entregado_ef), [null, null, null, null]);
  eq('y los de HyS figuran entregados', (await call('get', '/api/insumos')).j.find(p => p.id === 'P1').pedidos_insumos_items.find(i => i.id === 'i4').entregado_ef, true);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'hys', estado: 'listo' } });
  eq('un pañol que ya entregó no vuelve atrás', r.c, 422);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'logistica', estado: 'entregado', items: [{ id: 'i1', entregado: false }, { id: 'i2', entregado: false }] } });
  eq('entregar sin tildar nada → rechaza y no cambia nada', [r.c, (await call('get', '/api/insumos')).j.find(p => p.id === 'P1').pan.logistica.estado], [422, 'en_compra']);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'logistica', estado: 'entregado', items: [{ id: 'i1', entregado: true, cantidad: '40' }, { id: 'i2', entregado: false }] } });
  eq('Logística entrega con un faltante', r.j.ok, true);
  eq('cantidad entregada real', db.pedidos_insumos_items.find(i => i.id === 'i1').cantidad_entregada, '40');
  eq('el faltante queda marcado', db.pedidos_insumos_items.find(i => i.id === 'i2').entregado, false);
  eq('el aviso dice lo que no se entrega', /No se entrega/.test(avisos[avisos.length - 1].m) && /nafta/.test(avisos[avisos.length - 1].m), true);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'rrhh', estado: 'entregado' } });
  eq('con un ítem sin clasificar el pedido NO se cierra', [r.j.completo, db.pedidos_insumos.find(p => p.id === 'P1').estado], [false, 'pendiente']);

  // ── 5 · Sin clasificar: decidir y que quede registrado ──
  r = await call('post', '/api/insumos/item-panol', { body: { item_id: 'i5', panol: 'hys', recordar: true } });
  eq('clasificar "banderines" como HyS', r.j.ok, true);
  eq('queda la regla con quién la decidió', db.insumos_panol_reglas.map(x => [x.clave, x.panol, x.creado_por]), [['banderines', 'hys', 'jose']]);
  db.pedidos_insumos.push({ id: 'P2', estado: 'pendiente', capataz_id: 9, objetivo_id: 1, created_at: new Date().toISOString(), panoles: {}, fotos: [] });
  db.pedidos_insumos_items.push({ id: 'i6', pedido_id: 'P2', item: 'Banderines', cantidad: '2', entregado: true }, { id: 'i7', pedido_id: 'P2', item: 'guantes', cantidad: '4', entregado: true });
  let p2 = (await call('get', '/api/insumos')).j.find(p => p.id === 'P2');
  eq('la próxima vez va solo a HyS', p2.pedidos_insumos_items.find(i => i.id === 'i6').panol_ef, 'hys');
  r = await call('post', '/api/insumos/item-panol', { body: { item_id: 'i7', panol: 'logistica', recordar: false } });
  p2 = (await call('get', '/api/insumos')).j.find(p => p.id === 'P2');
  eq('mover "solo este pedido" no crea regla', [p2.pedidos_insumos_items.find(i => i.id === 'i7').panol_ef, db.insumos_panol_reglas.length], ['logistica', 1]);
  r = await call('get', '/api/insumos/reglas');
  eq('lista de lo decidido', r.j.length, 1);
  r = await call('post', '/api/insumos/regla', { body: { clave: 'banderines', panol: '' } });
  eq('quitar la regla', db.insumos_panol_reglas.length, 0);
  await call('post', '/api/insumos/regla', { body: { clave: 'Banderines', panol: 'hys' } });
  // P1: HyS ya había entregado su parte; el banderín recién clasificado reabre HyS → hay que entregarlo
  p1 = (await call('get', '/api/insumos')).j.find(p => p.id === 'P1');
  eq('P1 ya no tiene nada sin clasificar', !!p1.pan.sin, false);
  eq('HyS se reabre: le cayó un ítem después de entregar', [p1.pan.hys.estado, p1.pan.hys.reabierto], ['pendiente', true]);
  const nAv = avisos.length;
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P1' }, body: { panol: 'hys', estado: 'entregado' } });
  eq('HyS entrega el ítem nuevo y ahora sí se cierra el pedido', [r.j.ok, r.j.completo], [true, true]);
  eq('el aviso trae solo lo nuevo, no repite el matafuego', [avisos.length - nAv, /banderines/.test(avisos[avisos.length - 1].m), /matafuego/.test(avisos[avisos.length - 1].m)], [1, true, false]);
  eq('P1 cerró con faltantes (faltó la nafta)', [db.pedidos_insumos.find(p => p.id === 'P1').estado, db.pedidos_insumos.find(p => p.id === 'P1').entrega_completa], ['entregado', false]);

  // ── 6 · Cierre del pedido ──
  await call('post', '/api/insumos/:id/panol', { params: { id: 'P2' }, body: { panol: 'hys', estado: 'entregado' } });
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P2' }, body: { panol: 'logistica', estado: 'entregado' } });
  eq('cuando entregan todos, el pedido se cierra', [r.j.completo, db.pedidos_insumos.find(p => p.id === 'P2').estado], [true, 'entregado']);
  eq('sin faltantes → entrega completa', db.pedidos_insumos.find(p => p.id === 'P2').entrega_completa, true);
  eq('el último aviso dice que quedó completo', /quedó completo/.test(avisos[avisos.length - 1].m), true);

  // ── 7 · Fotos e informe ──
  r = await call('get', '/api/insumos/:id/fotos', { params: { id: 'P1' } });
  eq('fotos del pedido con link firmado', [r.j.length, r.j[0].nota, /^https:\/\/firmada\/insumos\/a\.jpg/.test(r.j[0].url)], [1, 'filtro', true]);
  const hoy = PAN.hoyCba();
  r = await call('get', '/api/insumos/exportar', { query: { desde: hoy, hasta: hoy, panoles: 'hys,logistica', incluir: 'entregado' } });
  eq('informe: solo lo entregado hoy de HyS y Logística', r.j.filas.map(f => f.insumo).sort(), ['Banderines', 'banderines', 'bolsas', 'guantes', 'matafuego']);
  eq('informe: no trae RRHH si no se pidió', r.j.filas.some(f => f.panol === 'rrhh'), false);
  eq('informe: la demora se calcula en días', r.j.filas.find(f => f.insumo === 'bolsas').demora, 6);
  r = await call('get', '/api/insumos/exportar', { query: { desde: hoy, hasta: hoy, panoles: 'logistica', incluir: 'faltantes' } });
  eq('informe: solo faltantes', r.j.filas.map(f => [f.insumo, f.estado]), [['nafta', 'No se entrega']]);
  r = await call('get', '/api/insumos/exportar', { query: { panoles: 'logistica,rrhh,hys', incluir: 'todo', formato: 'xlsx' } });
  eq('Excel: sale un .xlsx válido (zip)', [r.b.slice(0, 2).toString(), /spreadsheetml/.test(r.h['Content-Type'])], ['PK', true]);

  // ── 8 · Fotos por WhatsApp ──
  const INS = require('./insumos');
  const tel = 'whatsapp:+549351';
  eq('foto sin pedido en curso ni reciente → no es de insumos', await INS.adjuntarFotoInsumos('whatsapp:+549000', [{ url: 'u', tipo: 'image/jpeg' }], ''), null);
  db.pedidos_insumos.push({ id: 'P3', estado: 'pendiente', capataz_id: 9, objetivo_id: 1, objetivo_texto: 'Country Jockey Club', created_at: new Date().toISOString(), panoles: {}, fotos: [] });
  let t = await INS.adjuntarFotoInsumos(tel, [{ url: 'u', tipo: 'image/jpeg' }], '');
  eq('foto justo después de confirmar → se suma al pedido', [/Foto agregada a tu pedido/.test(t), db.pedidos_insumos.find(p => p.id === 'P3').fotos.length], [true, 1]);
  eq('la foto se sube en tamaño original', subidas[subidas.length - 1].bytes, 2048);
  t = await INS.adjuntarFotoInsumos(tel, [{ url: 'u', tipo: 'image/jpeg' }], 'remito de nafta');
  eq('si la foto dice "remito" NO va a insumos', t, null);
  t = await INS.adjuntarFotoInsumos(tel, [{ url: 'u', tipo: 'application/pdf' }], '');
  eq('un PDF no es foto de insumos', t, null);
  const origDate = Date.prototype.getDay; Date.prototype.getDay = () => 1;   // lunes: ventana de pedidos abierta
  t = await INS.iniciarInsumos(tel, '');
  eq('al escribir "insumos" el bot avisa que puede mandar foto', /Podés adjuntar una foto/.test(t), true);
  t = await INS.adjuntarFotoInsumos(tel, [{ url: 'u', tipo: 'image/jpeg' }], '');
  eq('foto antes de escribir el pedido → la guarda y pide el texto', /Foto recibida/.test(t), true);
  t = await INS.continuarInsumos(tel, 'filtros husqvarna como la foto y un matafuego');
  eq('la confirmación cuenta la foto', /1 foto adjunta al pedido/.test(t), true);
  t = await INS.adjuntarFotoInsumos(tel, [{ url: 'u', tipo: 'image/png' }], 'el pico');
  eq('segunda foto mientras confirma', /2 fotos adjuntas/.test(t), true);
  const antes = db.pedidos_insumos.length;
  t = await INS.continuarInsumos(tel, 'sí');
  const nuevo = db.pedidos_insumos[db.pedidos_insumos.length - 1];
  eq('al confirmar, el pedido se guarda con sus 2 fotos', [db.pedidos_insumos.length - antes, (nuevo.fotos || []).length, nuevo.fotos[1].nota], [1, 2, 'el pico']);
  Date.prototype.getDay = origDate;

  // ── 9 · Entrega parcial con motivo (14-dic) ──
  db.pedidos_insumos.push({ id: 'P9', estado: 'pendiente', capataz_id: 9, objetivo_id: 1, panoles: {}, created_at: new Date().toISOString() });
  [['j1', 'lentes para Fernández Luciano', '1'], ['j2', 'borcegos para Fernández Luciano', '1'], ['j3', 'guantes', '2 pares']]
    .forEach(([id, item, cantidad]) => db.pedidos_insumos_items.push({ id, pedido_id: 'P9', item, cantidad, entregado: true }));
  const P9 = async () => (await call('get', '/api/insumos')).j.find(p => p.id === 'P9');
  eq('los tres van a RRHH', (await P9()).pedidos_insumos_items.map(i => i.panol_ef), ['rrhh', 'rrhh', 'rrhh']);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P9' }, body: { panol: 'rrhh', estado: 'entregado', items: [
    { id: 'j1', accion: 'entrega' }, { id: 'j2', accion: 'no', motivo: '' }, { id: 'j3', accion: 'pendiente' }] } });
  eq('"no se entrega" sin motivo → rechaza', [r.c, /borcegos/.test(r.j.error), db.pedidos_insumos_items.find(i => i.id === 'j1').cantidad_entregada], [400, true, undefined]);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P9' }, body: { panol: 'rrhh', estado: 'entregado', items: [
    { id: 'j1', accion: 'pendiente' }, { id: 'j2', accion: 'pendiente' }, { id: 'j3', accion: 'pendiente' }] } });
  eq('todo pendiente → rechaza', r.c, 422);
  const nAv9 = avisos.length;
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P9' }, body: { panol: 'rrhh', estado: 'entregado', items: [
    { id: 'j1', accion: 'entrega', cantidad: '1' }, { id: 'j2', accion: 'no', motivo: 'Ya se le entregó: el 02/10' }, { id: 'j3', accion: 'pendiente' }] } });
  eq('entrega parcial ok, no completa', [r.c, r.j.completo, avisos.length - nAv9], [200, false, 1]);
  const m9 = avisos[avisos.length - 1].m;
  eq('el aviso dice entrega parcial, el motivo y lo pendiente', [/RRHH: entrega parcial/.test(m9), /lentes/.test(m9), /No se entrega:[\s\S]*borcegos[\s\S]*Ya se le entregó: el 02\/10/.test(m9), /Queda pendiente:[\s\S]*guantes/.test(m9)], [true, true, true, true]);
  let p9 = await P9();
  eq('estado de cada ítem y motivo guardado', p9.pedidos_insumos_items.map(i => [i.entregado_ef, i.motivo_ef]), [[true, null], [false, 'Ya se le entregó: el 02/10'], [null, null]]);
  eq('RRHH sigue abierto por lo pendiente', [p9.pan.rrhh.estado, !!p9.pan.rrhh.reabierto, p9.estado], ['pendiente', true, 'pendiente']);
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P9' }, body: { panol: 'rrhh', estado: 'entregado', items: [{ id: 'j3', accion: 'entrega' }] } });
  p9 = await P9();
  eq('al entregar lo pendiente se cierra el pedido y el motivo queda', [r.j.completo, p9.estado, p9.pedidos_insumos_items.map(i => i.entregado_ef), p9.pedidos_insumos_items[1].motivo_ef, /entregado\*/.test(avisos[avisos.length - 1].m)],
    [true, 'entregado', [true, false, true], 'Ya se le entregó: el 02/10', true]);
  r = await call('get', '/api/insumos/exportar', { query: { desde: '2000-01-01', hasta: '2100-01-01', panoles: 'rrhh', incluir: 'faltantes' } });
  eq('el informe trae el motivo', r.j.filas.filter(f => f.insumo.startsWith('borcegos')).map(f => [f.estado, f.motivo]), [['No se entrega', 'Ya se le entregó: el 02/10']]);
  db.pedidos_insumos.push({ id: 'P10', estado: 'pendiente', capataz_id: 9, objetivo_id: 1, panoles: {}, created_at: new Date().toISOString() });
  db.pedidos_insumos_items.push({ id: 'k1', pedido_id: 'P10', item: 'botines', cantidad: '1', entregado: true });
  r = await call('post', '/api/insumos/:id/panol', { params: { id: 'P10' }, body: { panol: 'rrhh', estado: 'entregado', items: [{ id: 'k1', accion: 'no', motivo: 'No le corresponde según planilla' }] } });
  eq('todo "no se entrega" con motivo cierra el pedido', [r.c, r.j.completo, /RRHH: no se entrega/.test(avisos[avisos.length - 1].m), /No le corresponde/.test(avisos[avisos.length - 1].m)], [200, true, true, true]);

  console.log = logOrig;
  console.log(`\n${ok} ok · ${mal} mal`); process.exit(mal ? 1 : 0);
})().catch(e => { console.log = logOrig; console.error('ERROR DEL HARNESS:', e); process.exit(1); });
