// ══════════════════════════════════════════════════════════════
// Abastecimiento · "Llegó" (13-dic-2026)
// Cuando llega mercadería se le saca una foto al remito o ticket. El sistema
// lo lee, propone a dónde va cada línea y, cuando una persona confirma:
//   · lo que es del pañol       → suma al stock (ingreso por compra)
//   · un repuesto del taller    → queda comprado, con proveedor y precio
//   · lo que no va a stock      → queda solo en el registro de la compra
// El sistema PROPONE, nunca carga solo: la foto puede leerse mal y un stock
// inventado es peor que un stock vacío.
//
// Lo usan la app (pañolero, supervisores) y el panel (Abastecimiento → Llegó).
// Tabla: abastecimiento_ingresos. Fotos: bucket `repuestos`, carpeta ingresos/.
// ══════════════════════════════════════════════════════════════
const supabase = require('./supabase');
const ABA = require('./abastecimiento');
const PAN = require('./panoles');

const MODEL = process.env.ANTHROPIC_MODEL_EXTRACT || 'claude-haiku-4-5-20251001';
const TIPOS_OK = ['image/jpeg', 'image/png', 'image/webp', 'application/pdf'];

const PROMPT = `Te paso la foto o el PDF de un remito, ticket o factura de una compra hecha en Argentina
por una empresa de mantenimiento de espacios verdes (repuestos de máquinas, insumos, ropa de trabajo).
Devolvé SOLO un objeto JSON válido, sin texto antes ni después y sin comillas de markdown:
{
  "proveedor": string | null,     // nombre o razón social de quien VENDE (no el cliente)
  "numero": string | null,        // número de remito / ticket / factura
  "fecha": string | null,         // ISO YYYY-MM-DD
  "total": number | null,         // total final del comprobante, si figura
  "items": [
    {
      "descripcion": string,      // tal como figura, sin el código
      "codigo": string | null,
      "cantidad": number | null,  // unidades compradas (bultos, envases, piezas)
      "presentacion_cantidad": number | null,  // contenido de CADA envase si figura: "Glifosato 20 L" -> 20
      "presentacion_unidad": string | null,    // "l", "kg", "m" o null
      "importe": number | null    // importe total de la línea, si figura
    }
  ]
}
IMPORTANTE:
- Los importes vienen en formato argentino (miles con punto, decimales con coma). Convertilos a número.
- No incluyas como ítems los renglones de IVA, percepciones, descuentos, subtotales ni fletes.
- Si un dato no está o no se lee con seguridad, poné null. No inventes nada.
- Si la imagen no es un comprobante de compra, devolvé {"items": []}.`;

// ── Lectura con IA ────────────────────────────────────────────
async function leerRemito(buffer, mediaType) {
  const data = buffer.toString('base64');
  const bloque = mediaType === 'application/pdf'
    ? { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data } }
    : { type: 'image', source: { type: 'base64', media_type: mediaType, data } };
  const t0 = Date.now();
  const resp = await fetch('https://api.anthropic.com/v1/messages', {
    method: 'POST',
    headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
    body: JSON.stringify({ model: MODEL, max_tokens: 3000, messages: [{ role: 'user', content: [bloque, { type: 'text', text: PROMPT }] }] }),
  });
  if (!resp.ok) throw new Error(`API Claude ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
  const j = await resp.json();
  const texto = (j.content || []).filter(b => b.type === 'text').map(b => b.text).join('');
  console.log(`[llego] remito leído en ${((Date.now() - t0) / 1000).toFixed(1)}s (${MODEL})`);
  return limpiarLectura(JSON.parse(texto.replace(/```json/gi, '').replace(/```/g, '').trim()));
}

const num = v => { const n = Number(v); return v == null || v === '' || isNaN(n) ? null : n; };
const txt = (v, max) => { const s = String(v == null ? '' : v).replace(/\s+/g, ' ').trim(); return s ? s.slice(0, max || 200) : null; };
const fechaIso = v => (/^\d{4}-\d{2}-\d{2}$/.test(String(v || '')) ? String(v) : null);

// Lo que devuelve la IA no se usa crudo: se queda solo con lo que tiene forma.
function limpiarLectura(r) {
  const o = r && typeof r === 'object' ? r : {};
  const items = (Array.isArray(o.items) ? o.items : []).map(i => ({
    descripcion: txt(i && i.descripcion, 160), codigo: txt(i && i.codigo, 40),
    cantidad: (n => (n > 0 ? n : null))(num(i && i.cantidad)),
    presentacion_cantidad: (n => (n > 0 ? n : null))(num(i && i.presentacion_cantidad)),
    presentacion_unidad: unidadBase(i && i.presentacion_unidad),
    importe: (n => (n > 0 ? Math.round(n * 100) / 100 : null))(num(i && i.importe)),
  })).filter(i => i.descripcion).slice(0, 60);
  return { proveedor: txt(o.proveedor, 120), numero: txt(o.numero, 40), fecha: fechaIso(o.fecha),
    total: (n => (n > 0 ? Math.round(n * 100) / 100 : null))(num(o.total)), items };
}

// ── Emparejado ────────────────────────────────────────────────
const VACIAS = new Set(['de', 'del', 'la', 'el', 'los', 'las', 'para', 'con', 'por', 'x', 'y', 'en', 'a', 'un', 'una']);
// Misma clave que usa la entrega de insumos (panol_alias): lo que se aprende
// en un lado sirve en el otro.
function claveAlias(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[̀-ͯ]/g, '')
    .replace(/[^a-z0-9\s]/g, ' ').replace(/\s+/g, ' ').trim();
}
function tokens(t) {
  return claveAlias(t).split(' ').filter(w => w && !VACIAS.has(w))
    .map(w => ABA.claveInsumo(w, 'logistica')).filter(Boolean);
}
function parecido(a, b) {
  const ta = tokens(a), tb = tokens(b);
  if (!ta.length || !tb.length) return 0;
  const comunes = ta.filter(p => tb.some(q => q === p || (p.length > 3 && q.startsWith(p)) || (q.length > 3 && p.startsWith(q))));
  return comunes.length / Math.min(ta.length, tb.length);
}
function unidadBase(u) {
  const s = claveAlias(u);
  if (/^(l|lt|lts|litro|litros)$/.test(s)) return 'l';
  if (/^(kg|kgs|kilo|kilos|kilogramo|kilogramos)$/.test(s)) return 'kg';
  if (/^(m|mt|mts|metro|metros)$/.test(s)) return 'm';
  return null;
}
// "2 bidones de 20 L" suman 40 a un ítem que se cuenta en litros; a uno que
// se cuenta en unidades le suman 2.
function cantidadSugerida(linea, item) {
  const c = linea.cantidad || null;
  if (!c) return null;
  const u = unidadBase(item && item.unidad);
  if (u && linea.presentacion_cantidad && linea.presentacion_unidad === u) return Math.round(c * linea.presentacion_cantidad * 100) / 100;
  return c;
}

// Repuestos que el taller todavía espera, uno por renglón.
function candidatosTaller(repuestos) {
  const out = [];
  (repuestos || []).forEach(p => {
    if (ABA.grupoRepuesto(p) !== 'para_comprar') return;
    const i = p.incidencias || {};
    const unidad = [i.tipo_equipo || (i.equipos && i.equipos.nombre) || 'Equipo', i.numero_unidad || ''].join(' ').trim();
    (Array.isArray(p.items) ? p.items : []).forEach((x, index) => {
      if (x && x.descripcion && !x.comprado) out.push({ pedido_id: p.id, index, descripcion: x.descripcion, cantidad: x.cantidad || 1, unidad });
    });
  });
  return out;
}
const areaDe = it => (PAN.PANOLES.includes(it && it.panol) ? it.panol : (a => (a === PAN.SIN ? 'logistica' : a))(PAN.panolAuto(it && it.nombre)));
const itemSlim = it => ({ id: it.id, nombre: it.nombre, unidad: it.unidad || 'u', disponible: Number(it.disponible != null ? it.disponible : it.cantidad) || 0, area: areaDe(it) });

// Propone el destino de cada línea. Solo se decide solo cuando hay UNA opción
// clara; si hay dos parecidas pregunta, igual que la entrega de insumos.
function proponer(lineas, ctx) {
  const panol = (ctx && ctx.panol) || [], alias = (ctx && ctx.alias) || {};
  const taller = candidatosTaller(ctx && ctx.repuestos);
  return (lineas || []).map(l => {
    const k = claveAlias(l.descripcion);
    const sugP = panol.map(it => ({ it, s: parecido(l.descripcion, it.nombre) })).filter(x => x.s >= 0.5)
      .sort((a, b) => b.s - a.s).slice(0, 4);
    const sugT = taller.map(c => ({ c, s: parecido(l.descripcion, c.descripcion) })).filter(x => x.s >= 0.5)
      .sort((a, b) => b.s - a.s).slice(0, 3);
    let destino = { tipo: 'duda' };
    const porAlias = alias[k] != null ? panol.find(it => String(it.id) === String(alias[k])) : null;
    const exacto = panol.find(it => claveAlias(it.nombre) === k);
    const fuertesT = sugT.filter(x => x.s >= 0.8), fuertesP = sugP.filter(x => x.s >= 0.8);
    if (porAlias) destino = { tipo: 'panol', item_id: porAlias.id, via: 'aprendido' };
    else if (fuertesT.length === 1) destino = { tipo: 'taller', pedido_id: fuertesT[0].c.pedido_id, index: fuertesT[0].c.index, via: 'parecido' };
    else if (exacto) destino = { tipo: 'panol', item_id: exacto.id, via: 'nombre' };
    else if (fuertesP.length === 1 && !fuertesT.length) destino = { tipo: 'panol', item_id: fuertesP[0].it.id, via: 'parecido' };
    const it = destino.tipo === 'panol' ? panol.find(x => String(x.id) === String(destino.item_id)) : null;
    return { ...l, destino,
      cantidad_sugerida: destino.tipo === 'panol' ? cantidadSugerida(l, it) : (l.cantidad || null),
      sugerencias: { panol: sugP.map(x => x.it.id), taller: sugT.map(x => ({ pedido_id: x.c.pedido_id, index: x.c.index })) } };
  });
}

// ── Base ──────────────────────────────────────────────────────
async function contexto() {
  const [p, a, r] = await Promise.all([
    supabase.from('panol_disponible').select('*').order('nombre'),
    supabase.from('panol_alias').select('*').then(x => x, () => ({ data: [] })),
    supabase.from('repuestos_taller')
      .select('id, estado, items, nota_precio, nota_proveedor, incidencias(numero_unidad, tipo_equipo, equipos(nombre))')
      .not('estado', 'in', '(comprado,entregado)'),
  ]);
  if (p.error) throw p.error;
  const alias = {};
  ((a && a.data) || []).forEach(x => { alias[x.texto] = x.item_id; });
  return { panol: p.data || [], alias, repuestos: (r && r.data) || [] };
}

// Sube la foto, la lee y devuelve la propuesta para revisar.
async function leerYProponer(fileData, fileType, quien) {
  const tipo = TIPOS_OK.includes(fileType) ? fileType : 'image/jpeg';
  if (!fileData || String(fileData).length < 200) return { error: 'No llegó la foto' };
  const buffer = Buffer.from(String(fileData), 'base64');
  if (buffer.length > 15 * 1024 * 1024) return { error: 'El archivo es muy pesado (máximo 15 MB)' };
  const ext = tipo === 'application/pdf' ? 'pdf' : tipo === 'image/png' ? 'png' : 'jpg';
  const ahora = new Date();
  const ruta = `ingresos/${ahora.toISOString().slice(0, 7)}/${ahora.getTime()}-${Math.random().toString(36).slice(2, 8)}.${ext}`;
  const { error: eUp } = await supabase.storage.from('repuestos').upload(ruta, buffer, { contentType: tipo });
  if (eUp) throw new Error('No pude guardar la foto: ' + (eUp.message || ''));
  let lectura = { proveedor: null, numero: null, fecha: null, total: null, items: [] }, aviso = null;
  try { lectura = await leerRemito(buffer, tipo); }
  catch (e) { console.error('[llego] no pude leer el remito:', e.message); aviso = 'No pude leer la foto. Podés cargar las líneas a mano.'; }
  if (!aviso && !lectura.items.length) aviso = 'No encontré renglones en la foto. Podés cargarlos a mano o sacar otra.';
  const ctx = await contexto();
  console.log(`[llego] ${quien || '?'} subió ${ruta} · ${lectura.items.length} renglones`);
  return { foto_ruta: ruta, proveedor: lectura.proveedor, numero: lectura.numero, fecha: lectura.fecha, total: lectura.total, aviso,
    lineas: proponer(lectura.items, ctx), panol: ctx.panol.map(itemSlim), taller: candidatosTaller(ctx.repuestos) };
}

// Valida lo que mandó la pantalla de revisión. Devuelve { error } o { datos }.
function validar(b) {
  const proveedor = txt(b && b.proveedor, 120);
  if (!proveedor) return { error: 'Falta el proveedor' };
  const lineas = (Array.isArray(b && b.lineas) ? b.lineas : []).map(l => {
    const d = (l && l.destino) || {};
    const tipo = ['panol', 'nuevo', 'taller', 'ninguno'].includes(d.tipo) ? d.tipo : null;
    return { descripcion: txt(l && l.descripcion, 160), cantidad: num(l && l.cantidad), importe: ABA.monto(l && l.importe),
      destino: { tipo, item_id: d.item_id || null, pedido_id: d.pedido_id || null, index: d.index == null ? null : Number(d.index),
        nombre: txt(d.nombre, 120), unidad: txt(d.unidad, 20), categoria: d.categoria, area: d.area } };
  }).filter(l => l.descripcion);
  if (!lineas.length) return { error: 'No hay ninguna línea para cargar' };
  for (const l of lineas) {
    if (!l.destino.tipo) return { error: `Falta decir a dónde va "${l.descripcion}"` };
    if ((l.destino.tipo === 'panol' || l.destino.tipo === 'nuevo') && !(l.cantidad > 0)) return { error: `Poné la cantidad de "${l.descripcion}"` };
    if (l.destino.tipo === 'panol' && !l.destino.item_id) return { error: `Elegí el ítem del pañol para "${l.descripcion}"` };
    if (l.destino.tipo === 'nuevo' && !l.destino.nombre) return { error: `Poné el nombre del ítem nuevo para "${l.descripcion}"` };
    if (l.destino.tipo === 'taller' && (!l.destino.pedido_id || l.destino.index == null)) return { error: `Elegí el pedido del taller para "${l.descripcion}"` };
  }
  const suma = lineas.reduce((a, l) => a + (l.importe || 0), 0);
  return { datos: { proveedor, numero: txt(b.numero, 40), fecha: fechaIso(b.fecha), foto_ruta: txt(b.foto_ruta, 200),
    total: ABA.monto(b.total) || (suma > 0 ? Math.round(suma * 100) / 100 : null), lineas } };
}

async function sumarAlPanol(item, cant, nota, quien, proveedor) {
  const { error: eMov } = await supabase.from('panol_movimientos').insert({
    item_id: item.id, tipo: 'ingreso', cantidad: cant, retira: proveedor, entrego: quien, estado: 'ingresado', nota });
  if (eMov) throw eMov;
  const queda = Math.round((Number(item.cantidad) + cant) * 100) / 100;
  const { error: eUp } = await supabase.from('panol_items').update({ cantidad: queda }).eq('id', item.id);
  if (eUp) throw eUp;
  return queda;
}

// Guarda el ingreso. Primero el registro (si la tabla no existe falla antes de
// tocar el stock), después cada línea, y al final el resultado.
async function confirmar(body, quien, origen) {
  const v = validar(body);
  if (v.error) return { status: 400, error: v.error };
  const d = v.datos;
  if (d.foto_ruta) {
    const { data: ya } = await supabase.from('abastecimiento_ingresos').select('id').eq('foto_ruta', d.foto_ruta).maybeSingle();
    if (ya) return { status: 409, error: 'Ese remito ya se cargó.' };
  }
  const { data: reg, error: eReg } = await supabase.from('abastecimiento_ingresos').insert({
    proveedor: d.proveedor, numero: d.numero, fecha: d.fecha, total: d.total, foto_ruta: d.foto_ruta,
    cargado_por: quien || null, origen: origen || 'panel', estado: 'procesando', lineas: [] }).select().single();
  if (eReg) throw new Error('No pude guardar el ingreso (¿corriste el SQL de abastecimiento_ingresos?): ' + (eReg.message || ''));

  const nota = ['compra', d.proveedor, d.numero ? 'remito ' + d.numero : null].filter(Boolean).join(' · ');
  const res = { id: reg.id, al_panol: [], taller: [], sin_stock: 0, errores: [] };
  const lineasOut = [];
  const delTaller = {};
  for (const l of d.lineas) {
    const out = { descripcion: l.descripcion, cantidad: l.cantidad, importe: l.importe, destino: l.destino.tipo };
    try {
      if (l.destino.tipo === 'panol' || l.destino.tipo === 'nuevo') {
        let item;
        if (l.destino.tipo === 'panol') {
          const r = await supabase.from('panol_items').select('*').eq('id', l.destino.item_id).maybeSingle();
          if (!r.data) throw new Error('ese ítem del pañol ya no existe');
          item = r.data;
        } else {
          const categoria = ['herramienta', 'insumo', 'repuesto', 'otro'].includes(l.destino.categoria) ? l.destino.categoria : 'insumo';
          const area = PAN.PANOLES.includes(l.destino.area) ? l.destino.area : areaDe({ nombre: l.destino.nombre });
          const fila = { nombre: l.destino.nombre, categoria, retornable: categoria === 'herramienta', cantidad: 0,
            unidad: l.destino.unidad || 'u', notas: `Dado de alta al recibir mercadería (${d.proveedor}) por ${quien || '—'}` };
          let r = await supabase.from('panol_items').insert({ ...fila, panol: area }).select().single();
          // La columna `panol` es nueva: si todavía no está, el ítem se crea igual.
          if (r.error) r = await supabase.from('panol_items').insert(fila).select().single();
          if (r.error) throw r.error;
          item = r.data; out.nuevo = true;
        }
        const queda = await sumarAlPanol(item, l.cantidad, nota, quien, d.proveedor);
        out.item_id = item.id; out.item = item.nombre; out.queda = queda;
        res.al_panol.push({ nombre: item.nombre, cantidad: l.cantidad, queda, unidad: item.unidad || 'u', nuevo: !!out.nuevo });
        // Lo que se eligió queda aprendido para la próxima foto.
        const k = claveAlias(l.descripcion);
        if (k && k !== claveAlias(item.nombre)) {
          try {
            const { data: ex } = await supabase.from('panol_alias').select('id, veces').eq('texto', k).maybeSingle();
            if (ex) await supabase.from('panol_alias').update({ veces: (ex.veces || 1) + 1, item_id: item.id }).eq('id', ex.id);
            else await supabase.from('panol_alias').insert({ texto: k, item_id: item.id, creado_por: quien || null });
          } catch (e) { /* aprender es opcional */ }
        }
      } else if (l.destino.tipo === 'taller') {
        (delTaller[l.destino.pedido_id] = delTaller[l.destino.pedido_id] || []).push({ l, out });
      } else res.sin_stock++;
    } catch (e) {
      out.error = e.message || 'error'; res.errores.push(`${l.descripcion}: ${out.error}`);
      console.error('[llego] línea con error:', l.descripcion, e.message);
    }
    lineasOut.push(out);
  }
  // Repuestos del taller: se marcan comprados los renglones que llegaron.
  for (const pid of Object.keys(delTaller)) {
    try {
      const { data: ped } = await supabase.from('repuestos_taller')
        .select('*, incidencias(numero_unidad, tipo_equipo, equipos(nombre))').eq('id', pid).maybeSingle();
      if (!ped) throw new Error('ese pedido del taller ya no existe');
      if (ped.estado === 'comprado' || ped.estado === 'entregado') throw new Error('ese pedido ya figuraba comprado');
      const items = (Array.isArray(ped.items) ? ped.items : []).map(x => ({ ...x }));
      const yaHabia = items.some(x => x.comprado);
      let suma = 0, tocados = 0;
      delTaller[pid].forEach(({ l, out }) => {
        const it = items[l.destino.index];
        if (!it || it.comprado) { out.error = 'ese repuesto ya estaba comprado'; return; }
        it.comprado = true; it.proveedor = d.proveedor; tocados++;
        if (l.importe) { it.precio = Math.round(l.importe / (Number(it.cantidad) || 1) * 100) / 100; suma += l.importe; }
        out.pedido_id = pid; out.repuesto = it.descripcion;
      });
      if (!tocados) continue;
      const todos = items.every(x => x.comprado);
      const ahora = new Date().toISOString();
      const base = yaHabia ? Number(ped.nota_precio) || 0 : 0;
      const provs = yaHabia ? String(ped.nota_proveedor || '').split(' · ').filter(Boolean) : [];
      const patch = { items, estado: todos ? 'comprado' : 'a_comprar', cotizado_at: ahora, cotizado_por: quien || 'panel',
        nota_proveedor: [...new Set([...provs, d.proveedor])].join(' · ') };
      if (base + suma > 0) patch.nota_precio = Math.round((base + suma) * 100) / 100;
      if (todos) { patch.comprado_at = ahora; patch.estado_desde = ahora; }
      const { error } = await supabase.from('repuestos_taller').update(patch).eq('id', pid);
      if (error) throw error;
      const i = ped.incidencias || {};
      res.taller.push({ unidad: [i.tipo_equipo || (i.equipos && i.equipos.nombre) || 'Equipo', i.numero_unidad || ''].join(' ').trim(),
        repuestos: delTaller[pid].filter(x => !x.out.error).map(x => x.out.repuesto), completo: todos });
    } catch (e) {
      delTaller[pid].forEach(({ l, out }) => { out.error = e.message || 'error'; res.errores.push(`${l.descripcion}: ${out.error}`); });
      console.error('[llego] taller con error:', pid, e.message);
    }
  }
  await supabase.from('abastecimiento_ingresos').update({ lineas: lineasOut, estado: res.errores.length ? 'con_errores' : 'confirmado' }).eq('id', reg.id);
  console.log(`[llego] ingreso ${reg.id} · ${quien || '?'} · ${d.proveedor} · ${res.al_panol.length} al pañol · ${res.taller.length} del taller${res.errores.length ? ' · ' + res.errores.length + ' con error' : ''}`);
  return { status: 200, resultado: res };
}

async function listar() {
  const { data, error } = await supabase.from('abastecimiento_ingresos').select('*').order('created_at', { ascending: false }).limit(150);
  if (error) throw error;
  return data || [];
}
async function urlFoto(id) {
  const { data } = await supabase.from('abastecimiento_ingresos').select('foto_ruta').eq('id', id).maybeSingle();
  if (!data || !data.foto_ruta) return null;
  const r = await supabase.storage.from('repuestos').createSignedUrl(data.foto_ruta, 3600);
  return r.error ? null : r.data.signedUrl;
}

module.exports = { leerRemito, limpiarLectura, claveAlias, parecido, unidadBase, cantidadSugerida, candidatosTaller, proponer, validar, leerYProponer, confirmar, listar, urlFoto, areaDe };
