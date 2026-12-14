const express = require('express');
const { agruparPorFamilia, LABEL_FAMILIA, capacidadTeorica, familiaConsumo,
        CONSUMO_JORNADA, CONSUMO_VEHICULO_MES } = require('./familias_consumo');
const cambios = require('./cambios');
const { validarItemPanol } = require('./panol_reglas');
const ORD = require('./ordenes');
const PAN = require('./panoles');
const ABA = require('./abastecimiento');
const REC = require('./recepcion');
const { xlsx } = require('./xlsx_mini');
const { crearOrden, centrosDeCosto, unidadesTextoCompras } = require('./ordenes_db');
const crypto  = require('crypto');
const path    = require('path');
const supabase = require('./supabase');
const supabaseCompras = require('./supabase_compras');
const { notificarCapataz, notificarCapatazTemplate, notificarConFallback, mensajeEstadoIncidencia, mensajeCierreSinReparar } = require('./notificar');
const { hashClave } = require('./app_api');
const control = require('./control');
const seg = require('./seguridad');
const costIntelligence = require('./cost_intelligence');
 
const router = express.Router();
 
// ── Auth: token firmado con HMAC (sin dependencias externas) ──
// SECRET de los tokens: SIEMPRE desde la env var. Si falta, se genera uno
// aleatorio por arranque (los tokens caducan en cada redeploy, molesto pero
// seguro) — jamás un default fijo que cualquiera pueda leer en el repo.
const SECRET = process.env.PANEL_SECRET ||
  (console.warn('[seguridad] PANEL_SECRET no seteada: usando secret aleatorio (las sesiones caen en cada redeploy)'),
   crypto.randomBytes(32).toString('hex'));
 
/** PANEL_USERS = "jose:clave123,owen:clave456" (fallback de emergencia: admin total) */
function usuarios() {
  const raw = process.env.PANEL_USERS || '';
  const map = {};
  raw.split(',').forEach(par => {
    const i = par.indexOf(':');
    if (i > 0) map[par.slice(0, i).trim()] = par.slice(i + 1);
  });
  return map;
}
 
// ── Permisos por módulo ───────────────────────────────────────
// Cada usuario del panel tiene una lista de módulos habilitados. El admin ve
// todo. Los usuarios de PANEL_USERS (env) son admin siempre — así José nunca
// puede quedar afuera aunque la tabla se rompa.
// 30-sep: + 'administracion' (facturación de ventas), asignable a cada usuario.
// 13-dic: + 'abastecimiento' (compras del taller y de insumos en un solo lugar).
const MODULOS_PANEL = ['dashboard','facturas','insumos','combustible','costos','compras','abastecimiento','reparaciones','stock','movimientos','maestros','administracion'];
function moduloDeRuta(p) {
  if (p.startsWith('/api/dashboard'))     return 'dashboard';
  if (p.startsWith('/api/facturas'))      return 'facturas';
  if (p.startsWith('/api/insumos'))       return 'insumos';
  if (p.startsWith('/api/combustible'))   return 'combustible';
  if (p.startsWith('/api/costos'))        return 'costos';
  if (p.startsWith('/api/viajes'))        return 'bateas';
  if (p.startsWith('/api/compras'))       return 'compras';
  if (p.startsWith('/api/abastecimiento')) return 'abastecimiento';
  if (p.startsWith('/api/facturacion'))   return 'administracion';
  if (p.startsWith('/api/reparaciones') || p.startsWith('/api/services')) return 'reparaciones';
  if (p.startsWith('/api/stock'))         return 'stock';
  if (p.startsWith('/api/maestros') || p.startsWith('/api/mecanicos') ||
      p.startsWith('/api/objetivos') || p.startsWith('/api/usuarios')) return 'maestros';
  return null;   // rutas generales: alcanza con estar logueado
}
 
function firmar(payload) {
  const body = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig  = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  return `${body}.${sig}`;
}
 
function verificar(token) {
  if (!token) return null;
  const [body, sig] = token.split('.');
  if (!body || !sig) return null;
  const esperado = crypto.createHmac('sha256', SECRET).update(body).digest('base64url');
  if (sig !== esperado) return null;
  try {
    const payload = JSON.parse(Buffer.from(body, 'base64url').toString());
    if (payload.exp && Date.now() > payload.exp) return null;
    return payload;
  } catch { return null; }
}
 
async function auth(req, res, next) {
  const h = req.headers.authorization || '';
  const token = h.startsWith('Bearer ') ? h.slice(7) : null;
  const payload = verificar(token);
  if (!payload) return res.status(401).json({ error: 'No autorizado' });
  // Kill switch: con el PIN vencido, ningún módulo del panel opera. Se responde
  // 423 (Locked) para que el front muestre la pantalla de bloqueo.
  if (!(await control.estaOperativo())) {
    return res.status(423).json({ error: 'Sistema bloqueado: PIN vencido. Renová SYSTEM_PIN en Railway.', bloqueado: true });
  }
  // Permisos por módulo: admin ve todo; tokens viejos (sin mods) se tratan como
  // admin por compatibilidad (eran los usuarios de PANEL_USERS).
  const mods = Array.isArray(payload.mods) ? payload.mods : null;
  const esAdmin = payload.admin === true || mods === null;
  // 28-oct: las LISTAS de mecánicos y objetivos (solo lectura) las necesita
  // cualquier módulo. Estaban atadas a "maestros", así que en la compu del
  // taller (usuario sin Maestros) el selector "Mecánico asignado" de
  // Reparaciones quedaba vacío y no se podía cambiar el mecánico. Editarlos
  // sigue pidiendo Maestros.
  const listaComun = req.method === 'GET' && /^\/api\/(mecanicos|objetivos)\/?$/.test(req.path);
  const modulo = listaComun ? null : moduloDeRuta(req.path);
  if (modulo && !esAdmin && !mods.includes(modulo)) {
    return res.status(403).json({ error: 'No tenés acceso a este módulo' });
  }
  req.usuario = payload.usuario;
  req.esAdmin = esAdmin;
  next();
}
 
// Estado del kill switch (público, sin auth): el panel lo consulta para mostrar
// la pantalla de bloqueo o el aviso de vencimiento próximo.
router.get('/api/control/estado', async (req, res) => {
  try {
    const st = await control.estado();
    res.json(st);
  } catch (e) {
    res.json({ activo: false, bloqueado: false });   // fail-open
  }
});
 
// ── Login ─────────────────────────────────────────────────────
router.post('/api/login', async (req, res) => {
  // Kill switch: con el PIN vencido no se puede ni entrar (vos ves la pantalla
  // de bloqueo que te dice qué hacer).
  if (!(await control.estaOperativo())) {
    return res.status(423).json({ error: 'Sistema bloqueado: PIN vencido. Renová SYSTEM_PIN en Railway.', bloqueado: true });
  }
  const { usuario, clave } = req.body || {};
  if (!usuario || !clave) return res.status(401).json({ error: 'Usuario o clave incorrectos' });
  // Anti fuerza bruta: 5 intentos fallidos por IP+usuario → 15 min bloqueado
  if (seg.loginBloqueado(req, usuario)) {
    return res.status(429).json({ error: 'Demasiados intentos. Esperá 15 minutos y probá de nuevo.' });
  }
  const exp = Date.now() + 12 * 60 * 60 * 1000;   // 12h
 
  // 1) Usuarios de la tabla (dados de alta desde Maestros → Usuarios)
  try {
    const { data: u } = await supabase.from('usuarios_panel')
      .select('*').eq('usuario', String(usuario).trim()).maybeSingle();
    if (u && u.activo && verificarClavePanel(clave, u.clave_hash)) {
      seg.loginOk(req, usuario);
      const mods = Array.isArray(u.modulos) ? u.modulos.filter(m => MODULOS_PANEL.includes(m)) : [];
      const token = firmar({ usuario: u.usuario, nombre: u.nombre, admin: !!u.admin, mods, exp });
      return res.json({ token, usuario: u.usuario, nombre: u.nombre, admin: !!u.admin, modulos: u.admin ? MODULOS_PANEL : mods });
    }
  } catch (e) { /* tabla puede no existir aún: cae al fallback */ }
 
  // 2) Fallback: PANEL_USERS (env) = admin total. Nunca depende de la DB.
  const users = usuarios();
  if (users[usuario] === clave) {
    seg.loginOk(req, usuario);
    const token = firmar({ usuario, admin: true, mods: MODULOS_PANEL, exp });
    return res.json({ token, usuario, admin: true, modulos: MODULOS_PANEL });
  }
  seg.loginFallido(req, usuario);
  res.status(401).json({ error: 'Usuario o clave incorrectos' });
});
 
// ── Usuarios del panel (solo admin) ───────────────────────────
function hashClavePanel(clave) {
  const salt = crypto.randomBytes(8).toString('hex');
  const h = crypto.createHmac('sha256', salt).update(String(clave)).digest('hex');
  return `${salt}$${h}`;
}
function verificarClavePanel(clave, guardado) {
  if (!guardado || !guardado.includes('$')) return false;
  const [salt, h] = guardado.split('$');
  const calc = crypto.createHmac('sha256', salt).update(String(clave)).digest('hex');
  return calc === h;
}
function soloAdmin(req, res, next) {
  if (!req.esAdmin) return res.status(403).json({ error: 'Solo el administrador puede gestionar usuarios' });
  next();
}
router.get('/api/usuarios', auth, soloAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase.from('usuarios_panel')
      .select('id, usuario, nombre, modulos, admin, activo, created_at, telefono')
      .order('usuario');
    if (error) throw error;
    res.json(data || []);
  } catch (err) { res.status(500).json({ error: 'Error cargando usuarios (¿existe la tabla usuarios_panel?)' }); }
});
router.post('/api/usuarios', auth, soloAdmin, async (req, res) => {
  try {
    const { id, usuario, nombre, clave, modulos, admin, activo, telefono } = req.body || {};
    if (!usuario || !String(usuario).trim()) return res.status(400).json({ error: 'Falta el usuario' });
    const fila = {
      usuario: String(usuario).trim().toLowerCase(),
      nombre: nombre || null,
      modulos: (Array.isArray(modulos) ? modulos : []).filter(m => MODULOS_PANEL.includes(m)),
      admin: !!admin,
      activo: activo !== false,
    };
    // Teléfono de WhatsApp: con él, alguien de Compras puede crear órdenes
    // mandando la foto del remito al bot. Solo dígitos, sin + ni espacios.
    if (telefono !== undefined) fila.telefono = String(telefono || '').replace(/\D/g, '') || null;
    if (clave) fila.clave_hash = hashClavePanel(clave);
    let q;
    if (id) q = supabase.from('usuarios_panel').update(fila).eq('id', id).select().single();
    else {
      if (!clave) return res.status(400).json({ error: 'Falta la clave para el usuario nuevo' });
      q = supabase.from('usuarios_panel').insert(fila).select().single();
    }
    const { data, error } = await q;
    if (error) throw error;
    res.json({ ok: true, id: data.id });
  } catch (err) {
    console.error('usuarios save:', err);
    res.status(500).json({ error: err.message && err.message.includes('duplicate') ? 'Ya existe un usuario con ese nombre' : 'Error guardando usuario' });
  }
});
 
// ── Credenciales de app para CAPATACES ────────────────────────
// Lista de capataces con su estado de acceso a la app
router.get('/api/capataces-login', auth, soloAdmin, async (req, res) => {
  try {
    const { data, error } = await supabase.from('capataces')
      .select('id, nombre, usuario, activo, objetivo_id, unidad_id, clave_hash, objetivos(nombre), unidades(patente)')
      .order('nombre');
    if (error) throw error;
    res.json((data || []).map(c => ({
      id: c.id, nombre: c.nombre, usuario: c.usuario || null,
      activo: c.activo !== false, tiene_clave: !!c.clave_hash,
      objetivo: c.objetivos ? c.objetivos.nombre : null,
      patente: c.unidades ? c.unidades.patente : null,
      listo: !!(c.objetivo_id && c.unidad_id),
    })));
  } catch (err) { res.status(500).json({ error: 'Error cargando capataces' }); }
});
// Asignar/actualizar usuario y clave de un capataz (hashea con el SECRET de la app)
router.post('/api/capataces-login', auth, soloAdmin, async (req, res) => {
  try {
    const { id, usuario, clave, activo } = req.body || {};
    if (!id) return res.status(400).json({ error: 'Falta el capataz' });
    const fila = {};
    if (usuario != null) fila.usuario = String(usuario).trim().toLowerCase() || null;
    if (activo != null) fila.activo = !!activo;
    if (clave) fila.clave_hash = hashClave(clave);   // formato de la app (verificarClave)
    if (!Object.keys(fila).length) return res.status(400).json({ error: 'Nada para actualizar' });
    const { error } = await supabase.from('capataces').update(fila).eq('id', id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('capataces-login save:', err);
    res.status(500).json({ error: err.message && err.message.includes('duplicate') ? 'Ese usuario ya está en uso' : 'Error guardando credenciales' });
  }
});
 
// ── Cost Intelligence ──────────────────────────────────────────
// Dashboard gerencial semanal de consumo y desvíos.
// Se publica bajo /api/costos para que pase por los permisos del panel.
function ciPeriodoValido(v) {
  const s = String(v || '');
  return /^\d{4}-\d{2}$/.test(s) ? s : costIntelligence.periodoActualCba();
}
function ciSemanas(periodo) {
  return typeof costIntelligence.semanasDelMes === 'function'
    ? costIntelligence.semanasDelMes(periodo)
    : [`${periodo}-01`];
}
function ciNum(v) {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
}
 
router.get('/api/costos/resumen', auth, async (req, res) => {
  try {
    const periodo = ciPeriodoValido(req.query.periodo);
    const semanas = ciSemanas(periodo);
 
    const [snapRes, anomRes, qualityReviewRes] = await Promise.all([
      supabase.from('cost_snapshots')
        .select('id,periodo,objetivo_id,objetivo_nombre,familia,litros,importe,parque_total,parque_motor,parque_familia,litros_por_equipo,cantidad_cargas,parque_origen,parque_periodo,parque_confianza,parque_censo_id,parque_observacion')
        .eq('granularidad', 'semanal')
        .in('periodo', semanas),
      supabase.from('cost_anomalies')
        .select('*')
        .in('periodo', semanas)
        .order('impacto_estimado', { ascending: false }),
      supabase.from('cost_quality_reviews')
        .select('*')
        .order('updated_at', { ascending: false })
        .limit(500),
    ]);
    if (snapRes.error) throw snapRes.error;
    if (anomRes.error) throw anomRes.error;
    if (qualityReviewRes.error) throw qualityReviewRes.error;
 
    const snapshots = snapRes.data || [];
    const anomaliasTodas = anomRes.data || [];
    const qualityReviews = qualityReviewRes.data || [];
 
    // V2.4: las alertas superadas por el modelo se conservan para auditoría,
    // pero NO forman parte de los KPIs, ranking ni "Dónde actuar hoy".
    const estadosNoVigentes = new Set(['superada_modelo', 'descartada', 'cerrada']);
    const anomalias = anomaliasTodas.filter(a => !estadosNoVigentes.has(a.estado));
    const superadasModelo = anomaliasTodas.filter(a => a.estado === 'superada_modelo');
 
    const totales = snapshots.filter(x => x.familia === 'total');
    const familiasOperativas = snapshots.filter(x =>
      ['tractor','dos_tiempos','vehiculo','cortadora','fijo'].includes(x.familia)
    );
 
    const costoControlado = totales.reduce((s,x) => s + ciNum(x.importe), 0);
    const litrosControlados = totales.reduce((s,x) => s + ciNum(x.litros), 0);
    const impactoDetectado = anomalias.reduce((s,x) => s + ciNum(x.impacto_estimado), 0);
    const abiertas = anomalias.filter(x => ['abierta','en_revision','pendiente'].includes(x.estado));
    const sinExplicar = abiertas.reduce((s,x) => s + ciNum(x.impacto_estimado), 0);
    const ahorroValidado = anomaliasTodas.reduce((s,x) => s + ciNum(x.ahorro_validado), 0);
 
    // V2.6: calidad del parque no significa solamente "parque = 0".
    // Si el motor pudo recuperar un parque anterior, pero lo marcó con confianza baja
    // por un censo actual probablemente incompleto, tampoco se permite interpretar
    // litros/equipo como desvío económico. El dashboard muestra la fuente, período y
    // confianza del denominador para que el usuario sepa exactamente de dónde salió.
    // V2.7: "Calidad de datos" representa problemas VIGENTES, no la suma
    // de ocurrencias semanales históricas. Para cada objetivo + familia se toma
    // únicamente el snapshot más reciente del período seleccionado.
    // Así una incidencia que existió al inicio del mes pero luego se corrigió no
    // sigue inflando el KPI ni el ranking gerencial.
    const claveFamilia = x => `${x.objetivo_id || x.objetivo_nombre || 'sin_objetivo'}|${x.familia}`;
    const ultimoSnapshotFamilia = new Map();
    for (const x of familiasOperativas) {
      const k = claveFamilia(x);
      const previo = ultimoSnapshotFamilia.get(k);
      if (!previo || String(x.periodo || '').localeCompare(String(previo.periodo || '')) > 0) {
        ultimoSnapshotFamilia.set(k, x);
      }
    }
 
    function señalCalidadDesdeSnapshot(x) {
      if (!x || ciNum(x.litros) <= 0) return null;
 
      const parque = ciNum(x.parque_familia);
      const origen = String(x.parque_origen || '');
      const confianza = String(x.parque_confianza || '').toLowerCase();
      const observacion = String(x.parque_observacion || '').trim();
 
      const sinParque = parque <= 0;
      const censoIncompleto = origen.includes('incompleto');
      const parqueNoConfiable =
        confianza === 'baja' ||
        censoIncompleto ||
        origen === 'sin_dato_familia';
 
      if (!sinParque && !parqueNoConfiable) return null;
 
      return {
        tipo: 'calidad_datos',
        vigente: true,
        periodo: x.periodo,
        objetivo_id: x.objetivo_id,
        objetivo_nombre: x.objetivo_nombre,
        familia: x.familia,
        litros: ciNum(x.litros),
        parque_familia: parque,
        litros_por_equipo: x.litros_por_equipo == null ? null : ciNum(x.litros_por_equipo),
        parque_origen: x.parque_origen || null,
        parque_periodo: x.parque_periodo || null,
        parque_confianza: x.parque_confianza || (sinParque ? 'baja' : null),
        parque_censo_id: x.parque_censo_id || null,
        parque_observacion: x.parque_observacion || null,
        severidad: 'media',
        titulo: censoIncompleto
          ? 'Censo probablemente incompleto'
          : sinParque
            ? 'Parque de la familia no informado'
            : 'Parque de referencia con baja confianza',
        motivo: observacion || (sinParque
          ? 'Hay consumo clasificado en esta familia, pero el censo consultado no informa un parque válido para calcular litros por equipo.'
          : 'El parque disponible es sólo una referencia de baja confianza. Se muestra para trazabilidad, pero no se usa para afirmar un desvío económico.'),
      };
    }
 
    const calidadDetectadaUnica = [...ultimoSnapshotFamilia.values()]
      .map(señalCalidadDesdeSnapshot)
      .filter(Boolean)
      .sort((a,b) => b.periodo.localeCompare(a.periodo) ||
        String(a.objetivo_nombre || '').localeCompare(String(b.objetivo_nombre || '')));
 
    // V2.8: una incidencia de calidad puede ser resuelta desde el panel.
    // La resolución vale hasta la semana que el usuario revisó. Si el mismo
    // objetivo + familia vuelve a presentar un problema en una semana posterior,
    // reaparece automáticamente: nunca ocultamos un problema nuevo con una
    // resolución vieja.
    const reviewPorClave = new Map();
    for (const r of qualityReviews) {
      if (!r.objetivo_id || !r.familia) continue;
      reviewPorClave.set(`${r.objetivo_id}|${r.familia}`, r);
    }
 
    function reviewResuelveSeñal(q) {
      const r = reviewPorClave.get(claveFamilia(q));
      if (!r || r.estado !== 'resuelta') return false;
      const hasta = String(r.periodo_senal || '').slice(0,10);
      const señal = String(q.periodo || '').slice(0,10);
      return !!hasta && !!señal && señal <= hasta;
    }
 
    const calidadResueltaGestion = calidadDetectadaUnica
      .filter(reviewResuelveSeñal);
 
    const calidadUnica = calidadDetectadaUnica
      .filter(q => !reviewResuelveSeñal(q))
      .map(q => {
        const r = reviewPorClave.get(claveFamilia(q));
        return {
          ...q,
          reaparecida: !!(r && r.estado === 'resuelta'),
          ultima_revision: r || null,
        };
      });
 
    // Auditoría: contamos las ocurrencias semanales de calidad por separado,
    // sin mezclarlas con los problemas vigentes del KPI.
    const calidadHistorica = familiasOperativas
      .map(señalCalidadDesdeSnapshot)
      .filter(Boolean);
 
    const clavesDetectadasActuales = new Set(calidadDetectadaUnica.map(claveFamilia));
    const clavesHistoricas = new Set(calidadHistorica.map(claveFamilia));
    // Resuelta automáticamente = existió en una semana del período pero ya no está
    // presente en el snapshot más reciente de esa familia. Las resoluciones humanas
    // se cuentan aparte para no duplicarlas.
    const calidadResueltaAutomaticaEnPeriodo = [...clavesHistoricas]
      .filter(k => !clavesDetectadasActuales.has(k)).length;
    const calidadResueltaEnPeriodo =
      calidadResueltaAutomaticaEnPeriodo + calidadResueltaGestion.length;
 
    // Evolución semanal: sólo familia total, para no duplicar bidones/unidades/familias.
    const porSemana = {};
    for (const x of totales) {
      if (!porSemana[x.periodo]) porSemana[x.periodo] = { semana:x.periodo, litros:0, costo:0, objetivos:new Set() };
      porSemana[x.periodo].litros += ciNum(x.litros);
      porSemana[x.periodo].costo += ciNum(x.importe);
      if (x.objetivo_id) porSemana[x.periodo].objetivos.add(x.objetivo_id);
    }
    const evolucion_semanal = Object.values(porSemana)
      .sort((a,b) => a.semana.localeCompare(b.semana))
      .map(x => ({ semana:x.semana, litros:Math.round(x.litros*100)/100, costo:Math.round(x.costo), objetivos:x.objetivos.size }));
 
    // Ranking por objetivo: sólo anomalías vigentes.
    const porObjetivo = {};
    for (const x of totales) {
      const k = x.objetivo_id || x.objetivo_nombre || 'sin_objetivo';
      if (!porObjetivo[k]) porObjetivo[k] = {
        objetivo_id:x.objetivo_id || null,
        objetivo_nombre:x.objetivo_nombre || 'Sin objetivo',
        litros:0, costo:0, semanas:new Set(), alertas:0, impacto:0, calidad_datos:0,
      };
      porObjetivo[k].litros += ciNum(x.litros);
      porObjetivo[k].costo += ciNum(x.importe);
      porObjetivo[k].semanas.add(x.periodo);
    }
    for (const a of anomalias) {
      const k = a.objetivo_id || a.objetivo_nombre || 'sin_objetivo';
      if (!porObjetivo[k]) porObjetivo[k] = {
        objetivo_id:a.objetivo_id || null,
        objetivo_nombre:a.objetivo_nombre || 'Sin objetivo',
        litros:0, costo:0, semanas:new Set(), alertas:0, impacto:0, calidad_datos:0,
      };
      porObjetivo[k].alertas += 1;
      porObjetivo[k].impacto += ciNum(a.impacto_estimado);
    }
    for (const q of calidadUnica) {
      const k = q.objetivo_id || q.objetivo_nombre || 'sin_objetivo';
      if (!porObjetivo[k]) porObjetivo[k] = {
        objetivo_id:q.objetivo_id || null,
        objetivo_nombre:q.objetivo_nombre || 'Sin objetivo',
        litros:0, costo:0, semanas:new Set(), alertas:0, impacto:0, calidad_datos:0,
      };
      porObjetivo[k].calidad_datos += 1;
    }
 
    const objetivos = Object.values(porObjetivo)
      .map(x => ({
        objetivo_id:x.objetivo_id,
        objetivo_nombre:x.objetivo_nombre,
        litros:Math.round(x.litros*100)/100,
        costo:Math.round(x.costo),
        semanas:x.semanas.size,
        alertas:x.alertas,
        impacto:Math.round(x.impacto),
        calidad_datos:x.calidad_datos,
      }))
      .sort((a,b) => b.alertas - a.alertas || b.calidad_datos - a.calidad_datos || b.impacto - a.impacto || b.costo - a.costo);
 
    const severidades = { critica:0, alta:0, media:0 };
    anomalias.forEach(a => { if (severidades[a.severidad] != null) severidades[a.severidad]++; });
 
    // V3.0 · Matriz estricta CENSO + COMBUSTIBLE.
    // Primero verificamos si existen ambos datos. Sólo cuando ambos están presentes
    // se considera la familia apta para análisis estadístico. Si falta uno o ambos,
    // se informa el faltante sin calcular pérdida económica.
    const { data:censosCab, error:censosCabErr } = await supabase
      .from('censos_stock')
      .select('id,periodo,objetivo_id,created_at')
      .lte('periodo', periodo)
      .order('created_at', { ascending:false })
      .limit(2000);
    if (censosCabErr) throw censosCabErr;
 
    const cabeceras = censosCab || [];
    const idsCenso = cabeceras.map(x => x.id).filter(Boolean);
    let itemsCenso = [];
    if (idsCenso.length) {
      const { data, error } = await supabase
        .from('censos_stock_items')
        .select('censo_id,tipo_equipo,cantidad')
        .in('censo_id', idsCenso);
      if (error) throw error;
      itemsCenso = data || [];
    }
 
    const itemsPorCenso = new Map();
    for (const i of itemsCenso) {
      if (!itemsPorCenso.has(i.censo_id)) itemsPorCenso.set(i.censo_id, []);
      itemsPorCenso.get(i.censo_id).push(i);
    }
 
    // Último censo declarado HASTA el período seleccionado por objetivo.
    const censoPorObjetivo = new Map();
    for (const c of cabeceras) {
      if (!c.objetivo_id || censoPorObjetivo.has(c.objetivo_id)) continue;
      censoPorObjetivo.set(c.objetivo_id, c);
    }
 
    // Combustible de la semana más reciente disponible del período.
    const ultimaSemana = snapshots.reduce((m,x) => String(x.periodo||'') > m ? String(x.periodo||'') : m, '');
    const snapsUltimaSemana = snapshots.filter(x => String(x.periodo||'') === ultimaSemana);
    const combustiblePorObjFam = new Map();
    for (const x of snapsUltimaSemana) {
      if (!x.objetivo_id || !['tractor','dos_tiempos','vehiculo','cortadora','fijo'].includes(x.familia)) continue;
      const key = `${x.objetivo_id}|${x.familia}`;
      const prev = combustiblePorObjFam.get(key) || { litros:0, importe:0, snapshot:x };
      prev.litros += ciNum(x.litros);
      prev.importe += ciNum(x.importe);
      prev.snapshot = x;
      combustiblePorObjFam.set(key, prev);
    }
 
    const familiasCensoPorObjetivo = new Map();
    for (const [objetivoId,c] of censoPorObjetivo.entries()) {
      const agrupado = agruparPorFamilia(itemsPorCenso.get(c.id) || []);
      const fams = {};
      for (const fam of ['tractor','dos_tiempos','vehiculo','cortadora','fijo']) {
        fams[fam] = ciNum(agrupado[fam]);
      }
      familiasCensoPorObjetivo.set(objetivoId, { censo:c, familias:fams, total_motor:ciNum(agrupado.con_motor) });
    }
 
    const nombresObjetivo = new Map();
    for (const x of snapshots) if (x.objetivo_id) nombresObjetivo.set(x.objetivo_id, x.objetivo_nombre || 'Sin objetivo');
    for (const c of cabeceras) if (c.objetivo_id && !nombresObjetivo.has(c.objetivo_id)) nombresObjetivo.set(c.objetivo_id, 'Objetivo');
 
    const objetivoIds = new Set([
      ...nombresObjetivo.keys(),
      ...censoPorObjetivo.keys(),
      ...snapsUltimaSemana.map(x=>x.objetivo_id).filter(Boolean),
    ]);
 
    const estadoDetalle = [];
    const estadoObjetivos = [];
    for (const objetivoId of objetivoIds) {
      const nombre = nombresObjetivo.get(objetivoId) || 'Objetivo';
      const infoCenso = familiasCensoPorObjetivo.get(objetivoId);
      const tieneCenso = !!infoCenso;
      const famsCenso = infoCenso?.familias || {};
      const familias = new Set();
      for (const fam of ['tractor','dos_tiempos','vehiculo','cortadora','fijo']) {
        if (ciNum(famsCenso[fam]) > 0) familias.add(fam);
        if (combustiblePorObjFam.has(`${objetivoId}|${fam}`)) familias.add(fam);
      }
 
      const totalCombObj = [...combustiblePorObjFam.entries()]
        .filter(([k]) => k.startsWith(`${objetivoId}|`))
        .reduce((acc,[,v]) => acc + ciNum(v.litros), 0);
 
      if (!familias.size && !tieneCenso && totalCombObj <= 0) {
        estadoObjetivos.push({
          objetivo_id:objetivoId, objetivo_nombre:nombre, estado:'faltan_ambos',
          etiqueta:'Faltan ambos', censo_periodo:null, familias:[], litros:0,
          detalle:'No hay censo de máquinas ni combustible clasificado para evaluar.'
        });
        continue;
      }
 
      const detallesObj = [];
      for (const fam of familias) {
        const parque = ciNum(famsCenso[fam]);
        const fuel = combustiblePorObjFam.get(`${objetivoId}|${fam}`);
        const litros = ciNum(fuel?.litros);
        const hayParque = tieneCenso && parque > 0;
        const hayCombustible = litros > 0;
        let estado = 'completo';
        if (!hayParque && !hayCombustible) estado = 'faltan_ambos';
        else if (!hayParque) estado = 'falta_parque';
        else if (!hayCombustible) estado = 'falta_combustible';
 
        const detalle = {
          objetivo_id:objetivoId, objetivo_nombre:nombre, familia:fam, estado,
          parque, litros:Math.round(litros*1000)/1000,
          consumo_por_equipo: hayParque && hayCombustible ? Math.round((litros/parque)*1000)/1000 : null,
          censo_id:infoCenso?.censo?.id || null,
          censo_periodo:infoCenso?.censo?.periodo || null,
          semana_combustible:ultimaSemana || null,
          apto_analisis: estado === 'completo',
        };
        estadoDetalle.push(detalle);
        detallesObj.push(detalle);
      }
 
      const prioridad = ['faltan_ambos','falta_parque','falta_combustible','completo'];
      const estadoObj = prioridad.find(e => detallesObj.some(d=>d.estado===e)) || (tieneCenso?'falta_combustible':'falta_parque');
      estadoObjetivos.push({
        objetivo_id:objetivoId, objetivo_nombre:nombre, estado:estadoObj,
        etiqueta:{completo:'Completo',falta_parque:'Falta parque',falta_combustible:'Falta combustible',faltan_ambos:'Faltan ambos'}[estadoObj],
        censo_periodo:infoCenso?.censo?.periodo || null,
        litros:Math.round(totalCombObj*1000)/1000,
        familias:detallesObj,
      });
    }
 
    const resumenEstados = { completo:0, falta_parque:0, falta_combustible:0, faltan_ambos:0 };
    for (const o of estadoObjetivos) if (resumenEstados[o.estado] != null) resumenEstados[o.estado]++;
    const faltantesInformacion = estadoDetalle.filter(x => x.estado !== 'completo');
 
    // V3.0: Dónde actuar hoy prioriza faltantes de información. Las anomalías
    // operativas sólo se muestran si la familia tiene censo + combustible.
    const familiasAptas = new Set(estadoDetalle.filter(x=>x.apto_analisis).map(x=>`${x.objetivo_id}|${x.familia}`));
    const anomaliasAptas = anomalias.filter(a => familiasAptas.has(`${a.objetivo_id}|${a.familia}`));
    const dondeActuarHoy = [
      ...anomaliasAptas.map(a => ({ ...a, tipo:'anomalia' })),
      ...faltantesInformacion.map(x => ({ ...x, tipo:'faltante_informacion' })),
    ].slice(0, 30);
 
    res.json({
      ok:true,
      version:'dashboard-costos-3.0',
      motor_version:'3.0',
      periodo,
      granularidad:'semanal',
      semanas,
      kpis:{
        costo_controlado:Math.round(costoControlado),
        litros_controlados:Math.round(litrosControlados*100)/100,
        desvios_detectados:Math.round(impactoDetectado),
        desvios_sin_explicar:Math.round(sinExplicar),
        ahorro_validado:Math.round(ahorroValidado),
        objetivos_controlados:new Set(totales.map(x=>x.objetivo_id).filter(Boolean)).size,
        alertas:anomalias.length,
        alertas_abiertas:abiertas.length,
        calidad_datos:calidadUnica.length,
        calidad_datos_ocurrencias_periodo:calidadHistorica.length,
        calidad_datos_resueltas_periodo:calidadResueltaEnPeriodo,
        calidad_datos_resueltas_gestion:calidadResueltaGestion.length,
        calidad_datos_resueltas_automaticas:calidadResueltaAutomaticaEnPeriodo,
        alertas_superadas_modelo:superadasModelo.length,
      },
      severidades,
      evolucion_semanal,
      objetivos,
      donde_actuar_hoy:dondeActuarHoy,
      calidad_datos:calidadUnica,
      calidad_datos_historico:{
        ocurrencias:calidadHistorica.length,
        resueltas:calidadResueltaEnPeriodo,
        resueltas_gestion:calidadResueltaGestion.length,
        resueltas_automaticas:calidadResueltaAutomaticaEnPeriodo,
      },
      calidad_gestion:{
        resueltas: qualityReviews.filter(r => r.estado === 'resuelta').length,
        historial: qualityReviews.slice(0, 30),
      },
      estado_informacion:{
        semana_combustible:ultimaSemana || null,
        total_objetivos:estadoObjetivos.length,
        resumen:resumenEstados,
        objetivos:estadoObjetivos,
        detalle:estadoDetalle,
        faltantes:faltantesInformacion,
      },
      historico_modelo:{
        superadas:superadasModelo.length,
        detalle:superadasModelo.slice(0,20),
      },
    });
  } catch (err) {
    console.error('[costos] resumen:', err);
    res.status(500).json({ error: err.message || 'Error cargando Cost Intelligence' });
  }
});
 
router.post('/api/costos/ejecutar', auth, async (req, res) => {
  try {
    const periodo = ciPeriodoValido((req.body || {}).periodo);
    const resultado = await costIntelligence.ejecutarCostIntelligence(periodo);
    cambios.tocar?.('costos');
    res.json({ ok:true, ...resultado });
  } catch (err) {
    console.error('[costos] ejecutar:', err);
    res.status(500).json({ error: err.message || 'Error ejecutando Cost Intelligence' });
  }
});
 
// V2.8 · Gestión de incidencias de calidad de datos.
// La incidencia nace de los snapshots (no se duplica en otra tabla); aquí sólo
// guardamos la decisión humana. Si reaparece en una semana posterior, vuelve
// automáticamente a la lista vigente.
router.post('/api/costos/calidad/resolver', auth, async (req, res) => {
  try {
    const d = req.body || {};
    const objetivoId = String(d.objetivo_id || '').trim();
    const familia = String(d.familia || '').trim();
    const periodoSenal = String(d.periodo || '').slice(0,10);
    const accion = String(d.accion || '').trim();
    const observacion = d.observacion == null ? null : String(d.observacion).trim() || null;
 
    if (!objetivoId || !familia || !/^\d{4}-\d{2}-\d{2}$/.test(periodoSenal)) {
      return res.status(400).json({ error:'Faltan objetivo, familia o semana de la incidencia' });
    }
    if (!accion) {
      return res.status(400).json({ error:'Indicá qué se verificó o corrigió' });
    }
 
    const fila = {
      objetivo_id: objetivoId,
      objetivo_nombre: d.objetivo_nombre || null,
      familia,
      estado: 'resuelta',
      periodo_senal: periodoSenal,
      accion,
      observacion,
      responsable: d.responsable || req.usuario || null,
      resuelto_por: req.usuario || null,
      resuelto_at: new Date().toISOString(),
      updated_at: new Date().toISOString(),
    };
 
    const { data, error } = await supabase.from('cost_quality_reviews')
      .upsert(fila, { onConflict:'objetivo_id,familia' })
      .select()
      .single();
    if (error) throw error;
 
    cambios.tocar?.('costos');
    res.json({ ok:true, revision:data });
  } catch (err) {
    console.error('[costos] calidad resolver:', err);
    res.status(500).json({ error:err.message || 'Error resolviendo incidencia de calidad' });
  }
});
 
router.post('/api/costos/calidad/reabrir', auth, async (req, res) => {
  try {
    const d = req.body || {};
    const objetivoId = String(d.objetivo_id || '').trim();
    const familia = String(d.familia || '').trim();
    if (!objetivoId || !familia) {
      return res.status(400).json({ error:'Faltan objetivo o familia' });
    }
 
    const { data, error } = await supabase.from('cost_quality_reviews')
      .update({
        estado:'reabierta',
        reabierto_at:new Date().toISOString(),
        updated_at:new Date().toISOString(),
      })
      .eq('objetivo_id', objetivoId)
      .eq('familia', familia)
      .select()
      .maybeSingle();
    if (error) throw error;
 
    cambios.tocar?.('costos');
    res.json({ ok:true, revision:data || null });
  } catch (err) {
    console.error('[costos] calidad reabrir:', err);
    res.status(500).json({ error:err.message || 'Error reabriendo incidencia de calidad' });
  }
});
 
router.post('/api/costos/anomalias/:id/revisar', auth, async (req, res) => {
  try {
    const d = req.body || {};
    const estados = ['abierta','en_revision','justificada','validada','descartada','cerrada'];
    const cambiosAnomalia = { revisado_at:new Date().toISOString() };
    if (d.estado && estados.includes(d.estado)) cambiosAnomalia.estado = d.estado;
    if (d.causa !== undefined) cambiosAnomalia.causa = d.causa || null;
    if (d.observacion !== undefined) cambiosAnomalia.observacion = d.observacion || null;
    if (d.responsable !== undefined) cambiosAnomalia.responsable = d.responsable || null;
    if (d.validada !== undefined) cambiosAnomalia.validada = !!d.validada;
    if (d.ahorro_validado !== undefined) cambiosAnomalia.ahorro_validado = Math.max(0, ciNum(d.ahorro_validado));
 
    const { data, error } = await supabase.from('cost_anomalies')
      .update(cambiosAnomalia).eq('id', req.params.id).select().single();
    if (error) throw error;
    cambios.tocar?.('costos');
    res.json({ ok:true, anomalia:data });
  } catch (err) {
    console.error('[costos] revisar:', err);
    res.status(500).json({ error:err.message || 'Error actualizando anomalía' });
  }
});
 
router.get('/api/costos/historico/:objetivoId', auth, async (req, res) => {
  try {
    const objetivoId = String(req.params.objetivoId || '');
    const familia = String(req.query.familia || 'total');
    const { data, error } = await supabase.from('cost_snapshots')
      .select('periodo,objetivo_id,objetivo_nombre,familia,litros,importe,cantidad_cargas,parque_familia,litros_por_equipo')
      .eq('granularidad','semanal')
      .eq('objetivo_id',objetivoId)
      .eq('familia',familia)
      .order('periodo',{ascending:false})
      .limit(12);
    if (error) throw error;
    res.json({ ok:true, objetivo_id:objetivoId, familia, historico:(data||[]).reverse() });
  } catch (err) {
    console.error('[costos] historico:', err);
    res.status(500).json({ error:err.message || 'Error cargando histórico' });
  }
});
 
// ── Dashboard ─────────────────────────────────────────────────
router.get('/api/dashboard', auth, async (req, res) => {
  try {
    const periodo = new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' }).slice(0, 7);
    const mesAnterior = (() => {
      const [a, m] = periodo.split('-').map(Number);
      const d = new Date(a, m - 2, 1);
      return d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0');
    })();
 
    const [fact, ins, carg, reps, censos, objs, invFact, repu, viaj] = await Promise.all([
      supabase.from('facturas_proveedor').select('estado, total'),
      supabase.from('pedidos_insumos').select('estado, created_at, objetivos(nombre), capataces(nombre), pedidos_insumos_items(item)'),
      supabase.from('cargas_combustible').select('estado, litros_total, fecha').neq('estado', 'anulada'),
      supabase.from('incidencias').select('estado, prioridad, created_at, fecha_finalizado, equipo_parado, tipo_equipo, tipo_falla, numero_unidad, mecanicos(nombre), equipos(nombre,tipo), objetivos(nombre)'),
      supabase.from('censos_stock').select('periodo, estado').eq('periodo', periodo),
      supabase.from('objetivos').select('id').eq('activo', true).eq('tipo', 'operativo'),
      supabaseCompras.from('facturas').select('*'),
      supabase.from('repuestos_taller').select('id, estado, nota_precio, estado_desde, created_at'),
      supabase.from('viajes_bateas').select('fecha, total_bateas, chofer_id, unidad_id').neq('estado', 'anulado'),
    ]);
 
    const facturas = fact.data || [], insumos = ins.data || [], cargas = carg.data || [];
    const incid = reps.data || [], cens = censos.data || [];
    // Las facturas de compras guardan los totales dentro del JSON `data`
    const compras = (invFact.data || []).map(aplanar);
    const cuenta = (a, c, v) => a.filter(x => x[c] === v).length;
    const suma = (a, c) => a.reduce((s, x) => s + (Number(x[c]) || 0), 0);
    const mesDe = iso => String(iso || '').slice(0, 7);
 
    // ── Compras: gasto del mes vs el anterior
    const mesFac = f => {
      const s = String(f.fecha_factura || '').trim();
      let m = s.match(/^(\d{4})-(\d{2})/); if (m) return m[1] + '-' + m[2];
      m = s.match(/^(\d{1,2})\/(\d{1,2})\/(\d{4})/); if (m) return m[3] + '-' + String(m[2]).padStart(2, '0');
      return '';
    };
    const otrosPag = f => (f.otros_conceptos || []).reduce((s, o) => s + (o.exento ? 0 : (Number(o.monto) || 0)), 0);
    const totalFac = f => (Number(f.total_sin_iva) || 0) + (Number(f.total_iva) || 0) + otrosPag(f)
      - (f.notas_credito || []).reduce((s, n) => s + (Number(n.total_sin_iva) || 0) + (Number(n.total_iva) || 0), 0);
    const gastoMes = compras.filter(f => mesFac(f) === periodo).reduce((s, f) => s + totalFac(f), 0);
    const gastoAnt = compras.filter(f => mesFac(f) === mesAnterior).reduce((s, f) => s + totalFac(f), 0);
 
    // ── Pendiente de pago (Estado de cuenta): facturas sin marcar pagada
    const sinPagar = compras.filter(f => !f.pagada);
    const pendPago = {
      total: sinPagar.reduce((s, f) => s + totalFac(f), 0),
      facturas: sinPagar.length,
      proveedores: new Set(sinPagar.map(f => f.proveedor || 'Sin nombre')).size,
    };
 
    // ── Evolución del gasto: últimos 6 meses (incluye el actual)
    const meses6 = [];
    { const [a, m] = periodo.split('-').map(Number);
      for (let i = 5; i >= 0; i--) {
        const d = new Date(a, m - 1 - i, 1);
        meses6.push(d.getFullYear() + '-' + String(d.getMonth() + 1).padStart(2, '0'));
      } }
    const evolucion = meses6.map(mes => ({
      mes, total: compras.filter(f => mesFac(f) === mes).reduce((s, f) => s + totalFac(f), 0),
    }));
 
    // ── Gasto por objetivo del mes: reparte el total de cada factura según su
    // imputación (por ítem o total), proporcional al monto de los ítems, así la
    // suma de objetivos = gasto del mes. Sin imputación → "Sin asignar".
    const porObj = {};
    compras.filter(f => mesFac(f) === periodo).forEach(f => {
      const tot = totalFac(f);
      if (!tot) return;
      const items = f.items || [];
      const montoIt = it => (Number(it.monto_sin_iva) || 0) + (Number(it.monto_iva) || 0);
      const objTotal = (f.totalAssign && f.totalAssign.objetivo) || null;
      if (f.assignmentMode === 'per-item' && f.assignments && items.length) {
        const sumIt = items.reduce((s, it) => s + montoIt(it), 0) || 1;
        items.forEach((it, ix) => {
          const asg = f.assignments[ix] || {};
          const k = asg.objetivo || objTotal || 'Sin asignar';
          porObj[k] = (porObj[k] || 0) + tot * (montoIt(it) / sumIt);
        });
      } else {
        const k = objTotal || 'Sin asignar';
        porObj[k] = (porObj[k] || 0) + tot;
      }
    });
    const objetivosGasto = Object.entries(porObj).map(([nombre, total]) => ({ nombre, total }))
      .sort((a, b) => b.total - a.total);
    const sinAsignar = porObj['Sin asignar'] || 0;
 
    // ── Combustible del mes
    const cargasMes = cargas.filter(c => mesDe(c.fecha) === periodo);
 
    // ── Taller
    const activas = incid.filter(i => i.estado !== 'finalizado');
    const criticas = activas.filter(i => i.prioridad === 'critico' || i.prioridad === 'alta');
    const finMes = incid.filter(i => i.estado === 'finalizado' && mesDe(i.fecha_finalizado) === periodo);
    const dias = (a, b) => { if (!a || !b) return null; const d = (new Date(b) - new Date(a)) / 86400000; return d >= 0 ? d : null; };
    const tiempos = incid.filter(i => i.estado === 'finalizado')
      .map(i => dias(i.created_at, i.fecha_finalizado)).filter(t => t != null);
    const resolProm = tiempos.length ? tiempos.reduce((s, t) => s + t, 0) / tiempos.length : null;
    const porMec = {};
    activas.forEach(i => {
      const k = i.mecanicos ? i.mecanicos.nombre : 'Sin asignar';
      porMec[k] = (porMec[k] || 0) + 1;
    });
    const carga = Object.entries(porMec).map(([nombre, valor]) => ({ nombre, valor }))
      .sort((a, b) => b.valor - a.valor);
    // La más vieja sin resolver: la que más urge
    const masVieja = activas.slice().sort((a, b) => new Date(a.created_at) - new Date(b.created_at))[0] || null;
 
    // ── Semáforo por prioridad + máquinas paradas ahora
    const porPrio = { critico: 0, alta: 0, media: 0, baja: 0 };
    activas.forEach(i => { if (porPrio[i.prioridad] != null) porPrio[i.prioridad]++; });
    const esUnidad = i => /toyota|camioneta|cami[oó]n|atego|unidad/i.test(String(i.tipo_equipo || (i.equipos && i.equipos.tipo) || ''));
    const paradas = activas.filter(i => i.equipo_parado)
      .map(i => ({
        equipo: [i.tipo_equipo || (i.equipos && (i.equipos.nombre || i.equipos.tipo)) || 'Equipo',
                 i.numero_unidad ? 'N° ' + i.numero_unidad : ''].filter(Boolean).join(' '),
        falla: i.tipo_falla || '',
        objetivo: i.objetivos ? i.objetivos.nombre : '',
        prioridad: i.prioridad,
        unidad: esUnidad(i),
        dias: Math.floor((Date.now() - new Date(i.created_at)) / 86400000),
      }))
      .sort((a, b) => b.dias - a.dias);
 
    // ── Stock: censo del período
    const censoResp = cuenta(cens, 'estado', 'respondido');
    const censoPend = cens.length - censoResp;
 
    // ── Insumos pendientes (para la lista de acción)
    const insPend = insumos.filter(p => p.estado === 'pendiente' || p.estado === 'en_compra');
 
    // ═══ DESVÍOS ═══════════════════════════════════════════════
    // Un número solo no dice nada: lo que sirve es contra qué se compara.
 
    // El mes en curso está incompleto. Comparar sus 14 días contra un mes
    // entero SIEMPRE da caída y no significa nada. Se compara a IGUAL DÍA
    // y se proyecta el cierre con el ritmo de lo que va del mes.
    const hoyCba = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Cordoba' }));
    const diaHoy = hoyCba.getDate();
    const diasDelMes = new Date(hoyCba.getFullYear(), hoyCba.getMonth() + 1, 0).getDate();
    const diaDeFactura = f => {
      const s2 = String(f.fecha_factura || '').trim();
      let m = s2.match(/^\d{4}-\d{2}-(\d{2})/); if (m) return Number(m[1]);
      m = s2.match(/^(\d{1,2})\/\d{1,2}\/\d{4}/); if (m) return Number(m[1]);
      return 99;
    };
    const gastoAntMismoDia = compras
      .filter(f => mesFac(f) === mesAnterior && diaDeFactura(f) <= diaHoy)
      .reduce((x, f) => x + totalFac(f), 0);
    const proyeccion = diaHoy > 0 ? gastoMes * (diasDelMes / diaHoy) : gastoMes;
    // Promedio de los meses cerrados con movimiento (hasta 3)
    const cerrados = evolucion.slice(0, -1).filter(e => e.total > 0).slice(-3);
    const promedio3 = cerrados.length ? cerrados.reduce((a, e) => a + e.total, 0) / cerrados.length : null;
 
    // Objetivos: lo que importa no es quién gastó más, sino quién se salió de
    // SU propio promedio. Un objetivo grande siempre encabeza la lista; uno
    // que duplicó lo suyo es el que hay que mirar.
    const gastoObjMes = (mes) => {
      const acc = {};
      compras.filter(f => mesFac(f) === mes).forEach(f => {
        const tot = totalFac(f); if (!tot) return;
        const items = f.items || [];
        const montoIt = it => (Number(it.monto_sin_iva) || 0) + (Number(it.monto_iva) || 0);
        const objTotal = (f.totalAssign && f.totalAssign.objetivo) || null;
        if (f.assignmentMode === 'per-item' && f.assignments && items.length) {
          const sumIt = items.reduce((x, it) => x + montoIt(it), 0) || 1;
          items.forEach((it, ix) => {
            const asg = f.assignments[ix] || {};
            const k = asg.objetivo || objTotal || 'Sin asignar';
            acc[k] = (acc[k] || 0) + tot * (montoIt(it) / sumIt);
          });
        } else {
          const k = objTotal || 'Sin asignar';
          acc[k] = (acc[k] || 0) + tot;
        }
      });
      return acc;
    };
    const histObj = {};
    evolucion.slice(0, -1).forEach(e => {
      const g = gastoObjMes(e.mes);
      Object.entries(g).forEach(([k, v]) => { (histObj[k] = histObj[k] || []).push(v); });
    });
    const desviosObjetivo = objetivosGasto.map(o => {
      const hist = histObj[o.nombre] || [];
      const prom = hist.length ? hist.reduce((a, b) => a + b, 0) / hist.length : null;
      const proy = diaHoy > 0 ? o.total * (diasDelMes / diaHoy) : o.total;
      return { nombre: o.nombre, total: o.total, proyectado: proy, promedio: prom,
               veces: prom ? proy / prom : null, meses_historia: hist.length };
    }).sort((a, b) => (b.veces || 0) - (a.veces || 0));
 
    // ── Taller: envejecimiento. No alcanza con "13 activas": importa cuántas
    // llevan demasiado tiempo abiertas.
    const diasDesde = iso => Math.floor((Date.now() - new Date(iso)) / 86400000);
    const edades = activas.map(i => diasDesde(i.created_at));
    const envejecimiento = {
      hasta_3: edades.filter(d => d <= 3).length,
      de_4_a_7: edades.filter(d => d > 3 && d <= 7).length,
      de_8_a_15: edades.filter(d => d > 7 && d <= 15).length,
      mas_15: edades.filter(d => d > 15).length,
    };
    // Estancadas: abiertas hace más de 7 días y que NO están esperando
    // repuestos (esas tienen motivo). Son las que se durmieron.
    const estancadas = activas
      .filter(i => diasDesde(i.created_at) > 7 && i.estado !== 'esperando_repuestos')
      .map(i => ({
        equipo: [i.tipo_equipo || 'Equipo', i.numero_unidad ? 'N° ' + i.numero_unidad : ''].filter(Boolean).join(' '),
        estado: i.estado, prioridad: i.prioridad,
        mecanico: i.mecanicos ? i.mecanicos.nombre : 'sin asignar',
        objetivo: i.objetivos ? i.objetivos.nombre : '',
        dias: diasDesde(i.created_at),
      })).sort((a, b) => b.dias - a.dias);
 
    // ── Plata frenada en el circuito de repuestos
    const repuestos = repu.data || [];
    // 13-dic: ya no hay aprobación. Lo que traba al taller es lo que lleva
    // más de 3 días esperando que alguien lo compre.
    const esperandoAprob = repuestos.filter(r => ABA.PARA_COMPRAR.includes(r.estado)
      && diasDesde(r.created_at) > 3);
    const repuestosFrenados = {
      cotizados: esperandoAprob.length,
      monto: esperandoAprob.reduce((a, r) => a + (Number(r.nota_precio) || 0), 0),
      sin_cotizar: repuestos.filter(r => r.estado === 'pedido' || r.estado === 'en_cotizacion').length,
      demorados: repuestos.filter(r => ['pedido', 'en_cotizacion', 'cotizado'].includes(r.estado)
        && diasDesde(r.estado_desde || r.created_at) > 3).length,
    };
 
    // ── Bateas: ritmo del mes contra el anterior a igual día ────
    const viajes = viaj.data || [];
    const diaDeFecha = f => Number(String(f || '').slice(8, 10)) || 99;
    const bateasDe = (mes, hastaDia) => {
      const v = viajes.filter(x => mesDe(x.fecha) === mes && (!hastaDia || diaDeFecha(x.fecha) <= hastaDia));
      const bat = v.reduce((a, x) => a + (Number(x.total_bateas) || 0), 0);
      return { bateas: bat, jornadas: v.length, prom: v.length ? bat / v.length : 0 };
    };
    const batMes = bateasDe(periodo), batAntIgual = bateasDe(mesAnterior, diaHoy), batAntTotal = bateasDe(mesAnterior);
    const bateas = {
      bateas: batMes.bateas, jornadas: batMes.jornadas, prom_jornada: batMes.prom,
      m3: batMes.bateas * 14,
      anterior_mismo_dia: batAntIgual.bateas,
      anterior_total: batAntTotal.bateas,
      prom_anterior: batAntTotal.prom,
      var_pct: batAntIgual.bateas ? ((batMes.bateas - batAntIgual.bateas) * 100 / batAntIgual.bateas) : null,
      proyectado: diaHoy > 0 ? Math.round(batMes.bateas * (diasDelMes / diaHoy)) : batMes.bateas,
    };
 
    // ── Combustible: litros del mes contra el anterior a igual día ──
    const litrosDe = (mes, hastaDia) => cargas
      .filter(c => mesDe(c.fecha) === mes && (!hastaDia || diaDeFecha(c.fecha) <= hastaDia))
      .reduce((a, c) => a + (Number(c.litros_total) || 0), 0);
    const litMes = litrosDe(periodo), litAntIgual = litrosDe(mesAnterior, diaHoy);
    const combustibleMes = {
      litros: litMes, cargas: cargasMes.length,
      anterior_mismo_dia: litAntIgual, anterior_total: litrosDe(mesAnterior),
      var_pct: litAntIgual ? ((litMes - litAntIgual) * 100 / litAntIgual) : null,
      proyectado: diaHoy > 0 ? litMes * (diasDelMes / diaHoy) : litMes,
      sin_facturar: cuenta(cargas, 'estado', 'sin_facturar'),
    };
 
    // ── Tiempo de máquina frenada: lo que cuesta de verdad una rotura ──
    // Se mide sobre las incidencias con equipo_parado: cuánto estuvo la
    // máquina sin poder trabajar. Las abiertas cuentan hasta hoy.
    const paradasCerradas = incid.filter(i => i.equipo_parado && i.estado === 'finalizado'
      && mesDe(i.fecha_finalizado) === periodo);
    const dParadas = paradasCerradas.map(i => dias(i.created_at, i.fecha_finalizado)).filter(x => x != null);
    const diasAbiertas = activas.filter(i => i.equipo_parado).reduce((a, i) => a + diasDesde(i.created_at), 0);
    const frenado = {
      prom_dias: dParadas.length ? dParadas.reduce((a, b) => a + b, 0) / dParadas.length : null,
      peor: dParadas.length ? Math.max(...dParadas) : null,
      resueltas_mes: dParadas.length,
      dias_acumulados_abiertas: diasAbiertas,
      parada_mas_vieja: paradas.length ? paradas[0].dias : 0,
    };
 
    // ── Alertas: lo que hay que mirar hoy. Solo entra lo que tiene una
    // acción concreta detrás, ordenado por urgencia.
    const alertas = [];
    const paradasViejas = paradas.filter(p => p.dias >= 3);
    if (paradasViejas.length) alertas.push({ nivel: 'alto', modulo: 'reparaciones',
      texto: `${paradasViejas.length} máquina(s) parada(s) hace 3 días o más`,
      detalle: paradasViejas.slice(0, 3).map(p => `${p.equipo} (${p.dias} d)`).join(' · ') });
    if (repuestosFrenados.cotizados) alertas.push({ nivel: 'alto', modulo: 'abastecimiento',
      texto: `${repuestosFrenados.cotizados} pedido(s) de repuestos esperando compra hace más de 3 días`,
      detalle: 'El taller los está esperando' });
    if (estancadas.length) alertas.push({ nivel: 'medio', modulo: 'reparaciones',
      texto: `${estancadas.length} reparación(es) abiertas hace más de 7 días`,
      detalle: estancadas.slice(0, 3).map(e => `${e.equipo} (${e.dias} d)`).join(' · ') });
    if (censoPend) alertas.push({ nivel: 'medio', modulo: 'stock',
      texto: `${censoPend} objetivo(s) no informaron el stock de este mes`, detalle: '' });
    if (cuenta(facturas, 'estado', 'pendiente')) alertas.push({ nivel: 'medio', modulo: 'compras',
      texto: `${cuenta(facturas, 'estado', 'pendiente')} factura(s) sin imputar`, detalle: '' });
    if (sinAsignar > 0) alertas.push({ nivel: 'medio', modulo: 'compras',
      texto: 'Gasto del mes sin objetivo asignado',
      detalle: '$' + Math.round(sinAsignar).toLocaleString('es-AR') + ' que no se puede atribuir' });
    if (insPend.length) alertas.push({ nivel: 'bajo', modulo: 'insumos',
      texto: `${insPend.length} pedido(s) de insumos pendientes`, detalle: '' });
    const ordenNivel = { alto: 0, medio: 1, bajo: 2 };
    alertas.sort((a, b) => ordenNivel[a.nivel] - ordenNivel[b.nivel]);
 
    res.json({
      periodo,
      dia_del_mes: diaHoy,
      dias_del_mes: diasDelMes,
      alertas,
      desvios: {
        gasto_vs_mismo_dia: gastoAntMismoDia,
        gasto_proyectado: proyeccion,
        promedio_3m: promedio3,
        var_mismo_dia: gastoAntMismoDia ? ((gastoMes - gastoAntMismoDia) * 100 / gastoAntMismoDia) : null,
        var_vs_promedio: promedio3 ? ((proyeccion - promedio3) * 100 / promedio3) : null,
        objetivos: desviosObjetivo,
      },
      envejecimiento,
      estancadas,
      bateas,
      combustible_mes: combustibleMes,
      frenado,
      repuestos_frenados: repuestosFrenados,
      // Lo que requiere acción, en orden de urgencia
      acciones: {
        facturas_pendientes: cuenta(facturas, 'estado', 'pendiente'),
        insumos_pendientes:  insPend.length,
        reparaciones_urgentes: criticas.length,
        combustible_sin_facturar: cuenta(cargas, 'estado', 'sin_facturar'),
        stock_sin_responder: censoPend,
      },
      compras: {
        gasto_mes: gastoMes,
        gasto_anterior: gastoAnt,
        var_pct: gastoAnt ? ((gastoMes - gastoAnt) * 100 / gastoAnt) : null,
        facturas_total: compras.length,
        por_imputar: suma(facturas.filter(f => f.estado === 'pendiente'), 'total'),
        pendiente_pago: pendPago,
        evolucion,
        objetivos_gasto: objetivosGasto,
        sin_asignar: sinAsignar,
      },
      combustible: {
        cargas_mes: cargasMes.length,
        litros_mes: suma(cargasMes, 'litros_total'),
        sin_facturar: cuenta(cargas, 'estado', 'sin_facturar'),
      },
      taller: {
        activas: activas.length,
        criticas: criticas.length,
        finalizadas_mes: finMes.length,
        resolucion_prom: resolProm,
        carga_mecanicos: carga,
        por_prioridad: porPrio,
        paradas,
        mas_vieja: masVieja ? {
          equipo: masVieja.equipos ? (masVieja.equipos.nombre || masVieja.equipos.tipo) : 'Equipo',
          objetivo: masVieja.objetivos ? masVieja.objetivos.nombre : '—',
          prioridad: masVieja.prioridad,
          dias: Math.floor((Date.now() - new Date(masVieja.created_at)) / 86400000),
        } : null,
      },
      stock: {
        total: cens.length,
        respondieron: censoResp,
        pendientes: censoPend,
        objetivos_operativos: (objs.data || []).length,
      },
      insumos_lista: insPend.slice(0, 5).map(p => ({
        objetivo: p.objetivos ? p.objetivos.nombre : '—',
        capataz: p.capataces ? p.capataces.nombre : '—',
        items: (p.pedidos_insumos_items || []).map(i => i.item).join(', '),
        dias: Math.floor((Date.now() - new Date(p.created_at)) / 86400000),
      })),
      // Compatibilidad con el contador del sidebar
      facturas: { pendientes: cuenta(facturas, 'estado', 'pendiente') },
      insumos: { pendientes: insPend.length, en_compra: 0 },
    });
  } catch (err) {
    console.error('dashboard:', err);
    res.status(500).json({ error: 'Error cargando el dashboard' });
  }
});
 
// ── Facturas de proveedor ─────────────────────────────────────
router.get('/api/facturas', auth, async (req, res) => {
  try {
    let q = supabase
      .from('facturas_proveedor')
      .select('*, facturas_proveedor_items(*), objetivos(nombre)')
      .order('created_at', { ascending: false });
    if (req.query.estado) q = q.eq('estado', req.query.estado);
    const { data, error } = await q;
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('facturas:', err);
    res.status(500).json({ error: 'Error cargando facturas' });
  }
});
 
router.post('/api/facturas/:id', auth, async (req, res) => {
  try {
    const patch = {};
    for (const k of ['estado', 'objetivo_id', 'categoria']) {
      if (req.body[k] !== undefined) patch[k] = req.body[k] || null;
    }
    const { data, error } = await supabase
      .from('facturas_proveedor').update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('factura update:', err);
    res.status(500).json({ error: 'Error actualizando la factura' });
  }
});
 
// ── Pedidos de insumos ────────────────────────────────────────
router.get('/api/insumos', auth, async (req, res) => {
  try {
    let q = supabase
      .from('pedidos_insumos')
      .select('*, pedidos_insumos_items(*), capataces(nombre), objetivos(nombre)')
      .order('created_at', { ascending: false });
    if (req.query.estado) q = q.eq('estado', req.query.estado);
    const [{ data, error }, reglas] = await Promise.all([q, PAN.cargarReglas(supabase)]);
    if (error) throw error;
    // Cada ítem sale con su pañol (panol_ef) y el pedido con el estado de cada pañol (pan)
    const hoy = PAN.hoyCba();
    res.json((data || []).map(p => PAN.anotarPedido(p, reglas, hoy)));
  } catch (err) {
    console.error('insumos:', err);
    res.status(500).json({ error: 'Error cargando insumos' });
  }
});
 
// ── Acreditar insumos desde el panel (2-dic) ───────────────────
// Logística carga un pedido "como si lo hubiera hecho el capataz": entra
// PENDIENTE al circuito normal (Qué comprar → entrega) y se le avisa al
// capataz por WhatsApp. Queda marcado con cargado_por.
router.get('/api/insumos/acreditar/opciones', auth, async (req, res) => {
  try {
    const [o, c] = await Promise.all([
      supabase.from('objetivos').select('id, nombre').eq('activo', true).order('nombre'),
      supabase.from('capataces').select('id, nombre, objetivo_id').eq('activo', true).order('nombre'),
    ]);
    if (o.error) throw o.error;
    if (c.error) throw c.error;
    res.json({ objetivos: o.data || [], capataces: c.data || [] });
  } catch (err) {
    console.error('acreditar opciones:', err.message);
    res.status(500).json({ error: 'No pude traer objetivos y capataces' });
  }
});

// body: { objetivo_id, capataz_id, texto, items?, vista_previa? }
//  vista_previa:true → solo interpreta el texto y devuelve los ítems (no guarda).
//  Sin vista_previa → guarda con los items que vienen (ya revisados en el panel).
router.post('/api/insumos/acreditar', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const texto = String(b.texto || '').trim();
    if (b.vista_previa) {
      if (!texto) return res.status(400).json({ error: 'Escribí qué insumos van' });
      const { interpretarInsumos } = require('./insumos_ia');
      const r = await interpretarInsumos(texto, null);
      return res.json({ items: (r.items || []).filter(i => i && String(i.item || '').trim()) });
    }
    const items = (Array.isArray(b.items) ? b.items : [])
      .map(i => ({ item: String(i.item || '').trim(), cantidad: String(i.cantidad || '').trim() || null }))
      .filter(i => i.item);
    if (!b.objetivo_id) return res.status(400).json({ error: 'Elegí el objetivo' });
    if (!b.capataz_id) return res.status(400).json({ error: 'Elegí el capataz' });
    if (!items.length) return res.status(400).json({ error: 'El pedido no tiene insumos' });

    const [{ data: obj }, { data: cap }] = await Promise.all([
      supabase.from('objetivos').select('id, nombre').eq('id', b.objetivo_id).single(),
      supabase.from('capataces').select('id, nombre, telefono').eq('id', b.capataz_id).single(),
    ]);
    if (!obj) return res.status(400).json({ error: 'Objetivo inexistente' });
    if (!cap) return res.status(400).json({ error: 'Capataz inexistente' });

    const { data: ped, error } = await supabase.from('pedidos_insumos').insert({
      estado: 'pendiente',
      capataz_id: cap.id,
      objetivo_id: obj.id,
      objetivo_texto: obj.nombre,
      texto_original: texto || items.map(i => i.item + (i.cantidad ? ' ' + i.cantidad : '')).join(', '),
      cargado_por: req.usuario || 'panel',
    }).select('id').single();
    if (error || !ped) throw error || new Error('sin pedido');
    const { error: eIt } = await supabase.from('pedidos_insumos_items')
      .insert(items.map(i => ({ pedido_id: ped.id, item: i.item, cantidad: i.cantidad })));
    if (eIt) {
      await supabase.from('pedidos_insumos').delete().eq('id', ped.id);
      throw eIt;
    }

    let notificado = false;
    if (cap.telefono) {
      notificado = await notificarCapataz(cap.telefono,
        `📦 *Se cargó un pedido de insumos para vos*\n\n` +
        `📍 Objetivo: ${obj.nombre}\n\n` +
        items.map(i => `• ${i.item}${i.cantidad ? ' — ' + i.cantidad : ''}`).join('\n') +
        `\n\nLo cargó Logística desde el panel. Te avisamos cuando esté listo para retirar.\n\n_EcoService · Depósito_`);
    }
    console.log(`[insumos] acreditado ${ped.id} a ${obj.nombre} por ${req.usuario} (aviso: ${notificado})`);
    res.json({ ok: true, id: ped.id, notificado });
  } catch (err) {
    console.error('acreditar insumos:', err.message || err);
    const msg = /cargado_por/.test(String(err && err.message)) ? 'Falta correr el SQL (columna cargado_por)' : 'No pude acreditar los insumos';
    res.status(500).json({ error: msg });
  }
});
 
// ── Insumos por pañol (12-dic) ─────────────────────────────────
// Tres pañoles (Logística, RRHH, HyS) entregan cada uno su parte del pedido,
// con sus estados y su fecha estimada. Ver panoles.js.

// Mover UN ítem de pañol. Con recordar:true queda como regla para ese insumo
// (y lo sigue en todos los pedidos donde nadie lo movió a mano).
// body: { item_id, panol:'logistica'|'rrhh'|'hys', recordar }
router.post('/api/insumos/item-panol', auth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!PAN.PANOLES.includes(b.panol)) return res.status(400).json({ error: 'Pañol inválido' });
    const { data: it, error } = await supabase.from('pedidos_insumos_items')
      .select('id, item').eq('id', b.item_id).single();
    if (error || !it) return res.status(404).json({ error: 'Ítem inexistente' });
    if (b.recordar !== false) {
      const clave = PAN.normPanol(it.item);
      const { error: eR } = await supabase.from('insumos_panol_reglas')
        .upsert({ clave, panol: b.panol, creado_por: req.usuario || 'panel', created_at: new Date().toISOString() }, { onConflict: 'clave' });
      if (eR) throw eR;
      // La regla manda: se limpian los movimientos a mano de ese mismo insumo
      // en los pedidos abiertos, así todos siguen la decisión nueva.
      const { data: iguales } = await supabase.from('pedidos_insumos_items')
        .select('id, item, panol, pedidos_insumos!inner(estado)').not('panol', 'is', null)
        .in('pedidos_insumos.estado', ['pendiente', 'en_compra']);
      const ids = (iguales || []).filter(x => PAN.normPanol(x.item) === clave).map(x => x.id);
      if (ids.length) await supabase.from('pedidos_insumos_items').update({ panol: null }).in('id', ids);
    } else {
      const { error: eU } = await supabase.from('pedidos_insumos_items').update({ panol: b.panol }).eq('id', it.id);
      if (eU) throw eU;
    }
    console.log(`[insumos] "${it.item}" → ${b.panol}${b.recordar !== false ? ' (regla)' : ''} por ${req.usuario}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('item-panol:', err.message || err);
    res.status(500).json({ error: 'No pude mover el ítem (¿corriste el SQL de pañoles?)' });
  }
});

// Lo que ya se decidió: lista de reglas, y cambiar/borrar una.
router.get('/api/insumos/reglas', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('insumos_panol_reglas')
      .select('clave, panol, creado_por, created_at').order('created_at', { ascending: false });
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('insumos reglas:', err.message);
    res.status(500).json({ error: 'No pude traer las reglas (¿corriste el SQL de pañoles?)' });
  }
});
// body: { clave, panol }  ·  panol vacío = borrar la regla (vuelve a lo automático)
router.post('/api/insumos/regla', auth, async (req, res) => {
  try {
    const clave = PAN.normPanol((req.body || {}).clave);
    const panol = (req.body || {}).panol;
    if (!clave) return res.status(400).json({ error: 'Falta el insumo' });
    if (!panol) {
      const { error } = await supabase.from('insumos_panol_reglas').delete().eq('clave', clave);
      if (error) throw error;
    } else {
      if (!PAN.PANOLES.includes(panol)) return res.status(400).json({ error: 'Pañol inválido' });
      const { error } = await supabase.from('insumos_panol_reglas')
        .upsert({ clave, panol, creado_por: req.usuario || 'panel', created_at: new Date().toISOString() }, { onConflict: 'clave' });
      if (error) throw error;
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('insumos regla:', err.message);
    res.status(500).json({ error: 'No pude guardar la regla' });
  }
});

// Fotos que mandó el capataz por WhatsApp (bucket repuestos, carpeta insumos/).
router.get('/api/insumos/:id/fotos', auth, async (req, res) => {
  try {
    const { data: p } = await supabase.from('pedidos_insumos').select('fotos').eq('id', req.params.id).single();
    const rutas = (p && Array.isArray(p.fotos)) ? p.fotos : [];
    const out = [];
    for (const f of rutas) {
      const ruta = typeof f === 'string' ? f : (f && f.ruta);
      if (!ruta) continue;
      const { data, error } = await supabase.storage.from('repuestos').createSignedUrl(ruta, 3600);
      if (!error && data) out.push({ url: data.signedUrl, nota: (f && f.nota) || '', at: (f && f.at) || null });
    }
    res.json(out);
  } catch (err) {
    console.error('insumos fotos:', err.message);
    res.json([]);
  }
});

// Filas de lo entregado (una por insumo) para el informe PDF / Excel.
// query: desde, hasta (YYYY-MM-DD, por fecha de entrega), panoles=logistica,hys,
//        objetivo, capataz (nombres), incluir=entregado|todo|faltantes, formato=json|xlsx
function filasInforme(pedidos, f) {
  const filas = [];
  const dia = iso => iso ? new Date(iso).toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' }) : null;
  pedidos.forEach(p => {
    if (p.estado === 'cancelado') return;
    const objetivo = p.objetivos ? p.objetivos.nombre : (p.objetivo_texto || '—');
    const capataz = p.capataces ? p.capataces.nombre : '—';
    if (f.objetivo && objetivo !== f.objetivo) return;
    if (f.capataz && capataz !== f.capataz) return;
    (p.pedidos_insumos_items || []).forEach(i => {
      const k = i.panol_ef;
      if (f.panoles.length && !f.panoles.includes(k)) return;
      const g = p.pan[k] || {};
      const falto = i.entregado_ef === false;
      const motivo = i.motivo_ef || '';
      const entregado = i.entregado_ef === true;
      const fEnt = (entregado || falto) ? dia(g.entregado_at || p.entregado_at) : null;
      const fPed = dia(p.created_at);
      if (f.incluir === 'entregado' && !entregado) return;
      if (f.incluir === 'faltantes' && !falto) return;
      // El rango mira la fecha de entrega; lo no entregado, la del pedido.
      const ref = fEnt || fPed;
      if (f.desde && (!ref || ref < f.desde)) return;
      if (f.hasta && (!ref || ref > f.hasta)) return;
      filas.push({
        panol: k, panol_nombre: PAN.NOMBRE_PANOL[k] || k,
        estado: falto ? 'No se entrega' : entregado ? 'Entregado' : (PAN.NOMBRE_ESTADO[g.estado] || 'Pendiente'), motivo,
        entregado: fEnt, pedido: fPed,
        demora: (fEnt && fPed) ? Math.max(0, Math.round((new Date(fEnt) - new Date(fPed)) / 86400000)) : null,
        objetivo, capataz, insumo: i.item,
        cantidad: entregado ? (i.cantidad_entregada || i.cantidad || '') : (i.cantidad || ''),
        fecha_estimada: g.fecha_estimada || null, entrego: g.por || '',
      });
    });
  });
  filas.sort((a, b) => String(a.entregado || a.pedido).localeCompare(String(b.entregado || b.pedido)) || a.objetivo.localeCompare(b.objetivo));
  return filas;
}
router.get('/api/insumos/exportar', auth, async (req, res) => {
  try {
    const rxF = /^\d{4}-\d{2}-\d{2}$/;
    const f = {
      desde: rxF.test(req.query.desde || '') ? req.query.desde : null,
      hasta: rxF.test(req.query.hasta || '') ? req.query.hasta : null,
      panoles: String(req.query.panoles || '').split(',').filter(k => PAN.PANOLES.includes(k) || k === PAN.SIN),
      objetivo: String(req.query.objetivo || ''), capataz: String(req.query.capataz || ''),
      incluir: ['entregado', 'todo', 'faltantes'].includes(req.query.incluir) ? req.query.incluir : 'entregado',
    };
    const [{ data, error }, reglas] = await Promise.all([
      supabase.from('pedidos_insumos').select('*, pedidos_insumos_items(*), capataces(nombre), objetivos(nombre)').order('created_at', { ascending: true }),
      PAN.cargarReglas(supabase)]);
    if (error) throw error;
    const filas = filasInforme((data || []).map(p => PAN.anotarPedido(p, reglas)), f);
    if (req.query.formato !== 'xlsx') return res.json({ filtros: f, filas });

    const ar = d => d ? d.split('-').reverse().join('/') : '';
    const detalle = [['Pañol', 'Estado', 'Entregado', 'Objetivo', 'Capataz', 'Insumo', 'Cantidad', 'Pedido', 'Demora (días)', 'Fecha estimada', 'Entregó', 'Motivo (no se entrega)']]
      .concat(filas.map(r => [r.panol_nombre, r.estado, ar(r.entregado), r.objetivo, r.capataz, r.insumo, r.cantidad, ar(r.pedido), r.demora, ar(r.fecha_estimada), r.entrego, r.motivo || '']));
    const tot = {};
    filas.forEach(r => { const k = r.panol_nombre + '|' + PAN.normPanol(r.insumo); const o = tot[k] || (tot[k] = { p: r.panol_nombre, i: r.insumo, n: 0, obj: new Set() }); o.n++; o.obj.add(r.objetivo); });
    const totales = [['Pañol', 'Insumo', 'Veces', 'Objetivos']]
      .concat(Object.values(tot).sort((a, b) => a.p.localeCompare(b.p) || b.n - a.n).map(o => [o.p, o.i, o.n, [...o.obj].join(', ')]));
    const buf = xlsx([
      { nombre: 'Detalle', filas: detalle, anchos: [12, 14, 12, 30, 22, 38, 12, 12, 14, 14, 14, 44] },
      { nombre: 'Totales por insumo', filas: totales, anchos: [12, 38, 8, 60] },
    ]);
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="insumos_${f.desde || 'inicio'}_${f.hasta || PAN.hoyCba()}.xlsx"`);
    res.send(buf);
  } catch (err) {
    console.error('insumos exportar:', err.message || err);
    res.status(500).json({ error: 'No pude armar el informe' });
  }
});

// Avanzar la parte de UN pañol: estado, fecha estimada y entrega.
// body: { panol, estado?, fecha_estimada?, items?:[{id, entregado, cantidad}] }
//  · fecha_estimada: 'YYYY-MM-DD' o '' para borrarla.
//  · estado 'listo'     → le avisa al capataz que pase a retirar.
//  · estado 'entregado' → marca los ítems de ese pañol (items: lo destildado
//    queda como faltante) y avisa. Si ya entregaron todos, cierra el pedido.
router.post('/api/insumos/:id/panol', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const k = b.panol;
    if (!PAN.PANOLES.includes(k)) return res.status(400).json({ error: 'Pañol inválido' });
    const [{ data: p, error }, reglas] = await Promise.all([
      supabase.from('pedidos_insumos').select('*, capataces(nombre,telefono), objetivos(nombre), pedidos_insumos_items(*)').eq('id', req.params.id).single(),
      PAN.cargarReglas(supabase)]);
    if (error || !p) return res.status(404).json({ error: 'Pedido inexistente' });
    if (p.estado === 'cancelado') return res.status(422).json({ error: 'El pedido está cancelado.' });
    const an = PAN.anotarPedido(p, reglas);
    const todosMios = an.pedidos_insumos_items.filter(i => i.panol_ef === k);
    if (!todosMios.length) return res.status(422).json({ error: 'Ese pañol no tiene ítems en este pedido.' });
    // Lo que ya se entregó (o faltó) en una entrega anterior no se vuelve a tocar ni a avisar.
    const sinMarcar = todosMios.filter(i => i.entregado_ef == null);
    const mios = sinMarcar.length ? sinMarcar : todosMios;
    const actual = an.pan[k].estado;
    if (actual === 'entregado' && b.estado && b.estado !== 'entregado') return res.status(422).json({ error: 'Ese pañol ya entregó su parte.' });

    const ahora = new Date().toISOString();
    const g = { ...((p.panoles && p.panoles[k]) || {}) };
    if (b.fecha_estimada !== undefined) {
      const fe = String(b.fecha_estimada || '');
      if (fe && !/^\d{4}-\d{2}-\d{2}$/.test(fe)) return res.status(400).json({ error: 'Fecha inválida' });
      g.fecha_estimada = fe || null;
    }
    const cambiaEstado = b.estado && b.estado !== actual;
    if (b.estado) {
      if (!PAN.ESTADOS.includes(b.estado)) return res.status(400).json({ error: 'Estado inválido' });
      if (cambiaEstado || an.pan[k].reabierto) { g.estado = b.estado; g.estado_desde = ahora; g.por = req.usuario || 'panel'; }
    }

    let faltantes = [], entregados = mios, pendientes = [];
    if (cambiaEstado && b.estado === 'entregado') {
      g.entregado_at = ahora;
      const marcas = {};
      (Array.isArray(b.items) ? b.items : []).forEach(x => { marcas[String(x.id)] = x; });
      entregados = [];
      // 14-dic: cada ítem se ENTREGA, QUEDA PENDIENTE (falta ahora, se entrega
      // después: no se toca y el pañol se reabre con ese ítem) o NO SE ENTREGA
      // (con motivo obligatorio: "ya se le entregó", "no le corresponde"…).
      // Sin `accion` se respeta lo de antes: entregado:false = no se entrega.
      const motivos = { ...(g.motivos || {}) };
      const cambios = [];
      for (const i of mios) {
        const m = marcas[String(i.id)] || {};
        const accion = ['entrega', 'pendiente', 'no'].includes(m.accion) ? m.accion : (m.entregado === false ? 'no' : 'entrega');
        const cant = m.cantidad !== undefined ? (String(m.cantidad || '').trim() || null) : (i.cantidad || null);
        if (accion === 'pendiente') { pendientes.push(i); continue; }
        const motivo = String(m.motivo || '').trim().slice(0, 300);
        if (accion === 'no' && m.accion === 'no' && !motivo) return res.status(400).json({ error: `Poné por qué no se entrega "${i.item}"` });
        if (accion === 'no') { if (motivo) motivos[String(i.id)] = motivo; else delete motivos[String(i.id)]; faltantes.push({ ...i, cantidad: cant, motivo }); }
        else { delete motivos[String(i.id)]; entregados.push({ ...i, cantidad: cant }); }
        cambios.push({ id: i.id, ent: accion === 'entrega', cant });
      }
      if (!cambios.length) return res.status(422).json({ error: 'Todo quedó pendiente: no hay nada para entregar todavía.' });
      // Formato viejo (sin `accion`): como antes, sin nada entregado no se cierra.
      // Con el nuevo, cerrar todo como "no se entrega" vale: lleva motivo.
      if (!entregados.length && !Object.values(marcas).some(x => x && x.accion)) return res.status(422).json({ error: 'No tildaste ningún ítem. Si no se entrega nada, dejalo pendiente.' });
      if (Object.keys(motivos).length) g.motivos = motivos; else delete g.motivos;
      for (const c of cambios) {
        await supabase.from('pedidos_insumos_items')
          .update({ entregado: c.ent, cantidad: c.cant, cantidad_entregada: c.ent ? c.cant : null }).eq('id', c.id);
      }
      // Qué ítems cubrió esta entrega (los anteriores se conservan)
      g.ids = [...new Set([...(Array.isArray(g.ids) ? g.ids : []), ...cambios.map(c => c.id)].map(String))];
      // p refleja lo recién marcado: lo usa el chequeo de "pedido completo"
      p.pedidos_insumos_items = p.pedidos_insumos_items.map(i => {
        const c = cambios.find(z => z.id === i.id);
        return c ? { ...i, entregado: c.ent } : i;
      });
    }

    const panoles = { ...(p.panoles || {}), [k]: g };
    const patch = { panoles };
    let completo = false;
    if (cambiaEstado && b.estado === 'entregado' && PAN.pedidoCompleto(p, reglas, panoles)) {
      completo = true;
      const { data: finales } = await supabase.from('pedidos_insumos_items').select('entregado').eq('pedido_id', p.id);
      patch.estado = 'entregado';
      patch.entregado_at = ahora;
      patch.entrega_completa = !(finales || []).some(i => i.entregado === false);
    }
    const { error: eU } = await supabase.from('pedidos_insumos').update(patch).eq('id', p.id);
    if (eU) throw eU;

    // Avisos al capataz: cuando está listo para retirar y cuando se entrega.
    let notificado = false;
    const tel = p.capataces && p.capataces.telefono;
    if (cambiaEstado && tel && (b.estado === 'listo' || b.estado === 'entregado')) {
      const obj = p.objetivos ? p.objetivos.nombre : (p.objetivo_texto || '—');
      const lista = entregados.length ? entregados.map(i => `• ${i.item}${i.cantidad ? ' — ' + i.cantidad : ''}`).join('\n') : '_No se entrega nada de este pañol._';
      const falta = (faltantes.length ? `\n❌ *No se entrega:*\n${faltantes.map(i => `• ${i.item}${i.motivo ? ' — _' + i.motivo + '_' : ''}`).join('\n')}\n` : '') +
        (pendientes.length ? `\n⏳ *Queda pendiente:*\n${pendientes.map(i => `• ${i.item}`).join('\n')}\nTe avisamos cuando esté.\n` : '');
      const nom = PAN.NOMBRE_PANOL[k];
      notificado = await notificarCapataz(tel, b.estado === 'listo'
        ? `📦 *${nom}: listo para retirar*\n\n📍 Objetivo: ${obj}\n\n${lista}\n\nPasá a retirarlo por el pañol de ${nom}. ✅\n\n_EcoService · ${nom}_`
        : `${entregados.length ? '✅' : '❌'} *${nom}: ${entregados.length ? (faltantes.length || pendientes.length ? 'entrega parcial' : 'entregado') : 'no se entrega'}*\n\n📍 Objetivo: ${obj}\n\n${lista}\n${falta}` +
          (completo ? `\nCon esto tu pedido quedó completo.` : `\nEl resto del pedido sigue en curso.`) + `\n\n_EcoService · ${nom}_`);
    }
    console.log(`[insumos] pedido ${p.id} · ${k} → ${b.estado || 'fecha ' + (g.fecha_estimada || '—')} por ${req.usuario}${completo ? ' (pedido completo)' : ''}`);
    res.json({ ok: true, completo, notificado, avisar: cambiaEstado && (b.estado === 'listo' || b.estado === 'entregado') });
  } catch (err) {
    console.error('insumo panol:', err.message || err);
    const falta = /panoles|column/i.test(String(err && err.message));
    res.status(500).json({ error: falta ? 'Falta correr el SQL de pañoles (columna panoles)' : 'No pude actualizar el pañol' });
  }
});

// Marcar un insumo como COMPRADO en todos los pedidos pendientes que lo piden.
// La agrupación es por nombre normalizado (sin mayúsculas/acentos): "Guantes"
// y "guantes " son el mismo ítem. body: { item, comprado:true|false }
router.post('/api/insumos/comprar', auth, async (req, res) => {
  try {
    const norm = t => String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '').replace(/\s+/g, ' ').trim();
    const clave = norm((req.body || {}).item);
    if (!clave) return res.status(400).json({ error: 'Falta el ítem' });
    const marcar = (req.body || {}).comprado !== false;
    const { data: pends } = await supabase.from('pedidos_insumos')
      .select('id, estado, pedidos_insumos_items(id, item)')
      .in('estado', ['pendiente', 'en_compra']);
    const ids = [];
    (pends || []).forEach(p => (p.pedidos_insumos_items || []).forEach(i => { if (norm(i.item) === clave) ids.push(i.id); }));
    if (!ids.length) return res.json({ ok: true, actualizados: 0 });
    const { error } = await supabase.from('pedidos_insumos_items')
      .update({ comprado: marcar, comprado_at: marcar ? new Date().toISOString() : null }).in('id', ids);
    if (error) throw error;
    res.json({ ok: true, actualizados: ids.length });
  } catch (err) {
    console.error('insumos comprar:', err.message);
    res.status(500).json({ error: 'No pude marcar el ítem: ' + (err.message || '') + (String(err.message||'').includes('comprado') ? ' — ¿corriste el SQL que agrega la columna comprado?' : '') });
  }
});
 
router.post('/api/insumos/:id', auth, async (req, res) => {
  try {
    // Si el panel manda items, registra la ENTREGA: cada item queda marcado
    // como entregado (con su cantidad real) o como faltante. NO se borran los
    // no entregados — así se conserva pedido vs entregado y se ve si hubo
    // faltantes. `items` trae {item, cantidad, entregado} por cada material.
    let huboFaltante = false;
    if (Array.isArray(req.body.items)) {
      // Traigo los items actuales para actualizarlos uno a uno por nombre
      const { data: actuales } = await supabase
        .from('pedidos_insumos_items').select('*').eq('pedido_id', req.params.id);
      const mapa = {};
      (actuales || []).forEach(a => { mapa[String(a.item).trim().toLowerCase()] = a; });
      for (const it of req.body.items) {
        const nombre = String(it.item || '').trim();
        if (!nombre) continue;
        const entregado = it.entregado !== false;
        if (!entregado) huboFaltante = true;
        const fila = mapa[nombre.toLowerCase()];
        const campos = {
          cantidad: it.cantidad ? String(it.cantidad).trim() : null,
          entregado,
          cantidad_entregada: entregado ? (it.cantidad ? String(it.cantidad).trim() : null) : null,
        };
        if (fila) {
          await supabase.from('pedidos_insumos_items').update(campos).eq('id', fila.id);
        } else {
          await supabase.from('pedidos_insumos_items')
            .insert({ pedido_id: req.params.id, item: nombre, ...campos });
        }
      }
    }
 
    const patch = {};
    if (req.body.estado !== undefined) patch.estado = req.body.estado;
    if (req.body.estado === 'entregado') {
      patch.entregado_at = new Date().toISOString();
      if (Array.isArray(req.body.items)) patch.entrega_completa = !huboFaltante;
    }
    const { data, error } = await supabase
      .from('pedidos_insumos').update(patch).eq('id', req.params.id)
      .select('*, capataces(nombre,telefono), objetivos(nombre), pedidos_insumos_items(*)').single();
    if (error) throw error;
 
    // Aviso al capataz cuando el pedido se entrega
    let notificado = false;
    if (req.body.estado === 'entregado' && data.capataces && data.capataces.telefono) {
      const obj = data.objetivos ? data.objetivos.nombre : (data.objetivo_texto || '—');
      const entregados = (data.pedidos_insumos_items || []).filter(i => i.entregado !== false);
      const faltantes = (data.pedidos_insumos_items || []).filter(i => i.entregado === false);
      const itemsTxt = entregados
        .map(i => `• ${i.item}${i.cantidad ? ' — ' + i.cantidad : ''}`).join('\n');
      const faltaTxt = faltantes.length
        ? `\n⚠️ *No disponible por ahora:*\n${faltantes.map(i => `• ${i.item}`).join('\n')}\n` : '';
      notificado = await notificarCapataz(
        data.capataces.telefono,
        `📦 *Pedido listo para retirar*\n\n` +
        `📍 Objetivo: ${obj}\n` +
        (itemsTxt ? `\n${itemsTxt}\n` : '') +
        faltaTxt +
        `\nTu pedido de insumos ya está disponible en depósito. ✅\n\n_EcoService · Depósito_`
      );
    }
    // Al pasar a "en compra" nace la orden de compra como borrador: la
    // imputación ya se sabe (el objetivo del pedido), lo que falta es
    // proveedor y precio, que llegan con la foto del remito o los completa
    // quien compra. Solo la primera vez: si ya tiene orden, no se duplica.
    let orden_compra = null;
    if (req.body.estado === 'en_compra' && !data.orden_compra_id) {
      try {
        const cc = await centrosDeCosto();
        const ped = { ...data, capataz_nombre: data.capataces ? data.capataces.nombre : null,
          objetivo_nombre: data.objetivos ? data.objetivos.nombre : (data.objetivo_texto || null) };
        const datos = ORD.ordenDesdeInsumo(ped, data.pedidos_insumos_items || [], cc);
        const r = await crearOrden(datos, req.usuario);
        orden_compra = r.orden;
        await supabase.from('pedidos_insumos').update({ orden_compra_id: orden_compra.id, orden_compra_numero: orden_compra.numero })
          .eq('id', req.params.id).then(() => {}, () => {});
      } catch (e) {
        console.error('[ordenes] no pude crear la orden del insumo', req.params.id, e.message);
      }
    }
    res.json({ ...data, _notificado: notificado, orden_compra });
  } catch (err) {
    console.error('insumo update:', err);
    res.status(500).json({ error: 'Error actualizando el pedido' });
  }
});
 
// ── Combustible ───────────────────────────────────────────────
router.get('/api/combustible', auth, async (req, res) => {
  try {
    let q = supabase
      .from('cargas_combustible')
      .select('*, cargas_combustible_items(*), proveedores(nombre), unidades(patente), objetivos(nombre), capataces(nombre)')
      .order('fecha', { ascending: false });
    // ?mes=YYYY-MM trae ese mes COMPLETO (sin tope práctico). Sin mes, las
    // últimas 200 — el tope viejo recortaba silenciosamente los análisis.
    const mes = String(req.query.mes || '');
    if (/^\d{4}-\d{2}$/.test(mes)) {
      const [a, m] = mes.split('-').map(Number);
      const desde = `${mes}-01`;
      const hasta = m === 12 ? `${a + 1}-01-01` : `${a}-${String(m + 1).padStart(2, '0')}-01`;
      q = q.gte('fecha', desde).lt('fecha', hasta).limit(2000);
    } else {
      q = q.limit(200);
    }
    // Por defecto las anuladas no se muestran (se ven con el filtro "Anulada")
    if (req.query.estado) q = q.eq('estado', req.query.estado);
    else q = q.neq('estado', 'anulada');
    const { data, error } = await q;
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('combustible:', err);
    res.status(500).json({ error: 'Error cargando combustible' });
  }
});
 
// Anular una carga (ej. remito cargado dos veces). No se borra: queda como
// "anulada" para auditoría y deja de contar en listados y análisis.
router.post('/api/combustible/:id/anular', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('cargas_combustible')
      .update({ estado: 'anulada' }).eq('id', req.params.id).select('id').single();
    if (error) throw error;
    console.log(`[combustible] carga ${req.params.id} anulada por ${req.usuario}`);
    res.json({ ok: true, id: data.id });
  } catch (err) {
    console.error('anular carga:', err);
    res.status(500).json({ error: 'Error anulando la carga' });
  }
});
 
// Restaurar una carga anulada por error: vuelve a su estado natural
// (facturada si tiene número de factura, si no sin_facturar)
router.post('/api/combustible/:id/restaurar', auth, async (req, res) => {
  try {
    const { data: c } = await supabase.from('cargas_combustible')
      .select('numero_factura').eq('id', req.params.id).single();
    const estado = c && c.numero_factura ? 'facturada' : 'sin_facturar';
    const { error } = await supabase.from('cargas_combustible')
      .update({ estado }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true, estado });
  } catch (err) {
    console.error('restaurar carga:', err);
    res.status(500).json({ error: 'Error restaurando la carga' });
  }
});
 
// ── Reporte de combustible por objetivo (PDF, una hoja por objetivo) ──
// Por cada objetivo elegido: litros del período (tanque y bidones), por
// unidad, por tipo de combustible, las cargas ítem por ítem, y las máquinas
// del último censo con el consumo contra el parque. Usa los mismos cálculos
// que el reporte mensual: alias de objetivos, familias de consumo y capacidad
// teórica. Si algo cambia ahí, cambia acá.
router.get('/api/combustible/reporte-objetivos', auth, async (req, res) => {
  try {
    const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? req.query.mes
      : new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' }).slice(0, 7);
    const pedidos = String(req.query.objetivos || '').split('|').map(s => s.trim()).filter(Boolean);
    if (!pedidos.length) return res.status(400).json({ error: 'Elegí al menos un objetivo' });
 
    const [a, m] = mes.split('-').map(Number);
    const desde = `${mes}-01`;
    const hasta = m === 12 ? `${a + 1}-01-01` : `${a}-${String(m + 1).padStart(2, '0')}-01`;
    const hoyCba = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Cordoba' }));
    const esMesEnCurso = hoyCba.getFullYear() === a && (hoyCba.getMonth() + 1) === m;
    const ultimoDia = esMesEnCurso ? hoyCba.getDate() : new Date(Date.UTC(a, m, 0)).getUTCDate();
    let diasHabiles = 0;
    for (let d2 = 1; d2 <= ultimoDia; d2++) { const dow = new Date(Date.UTC(a, m - 1, d2)).getUTCDay(); if (dow !== 0 && dow !== 6) diasHabiles++; }
 
    const [cargas, aliasObj, censos, objsMaestro] = await Promise.all([
      supabase.from('cargas_combustible')
        .select('*, cargas_combustible_items(*), proveedores(nombre), unidades(patente, codigo), objetivos(nombre), capataces(nombre)')
        .gte('fecha', desde).lt('fecha', hasta).neq('estado', 'anulada').order('fecha').limit(3000),
      supabase.from('objetivos_alias').select('alias, objetivos(nombre)').then(r => r, () => ({ data: [] })),
      supabase.from('censos_stock').select('objetivo_id, periodo, censos_stock_items(tipo_equipo, cantidad, numeros)')
        .eq('estado', 'respondido').order('periodo', { ascending: false }),
      supabase.from('objetivos').select('id, nombre, grupo_stock'),
    ]);
    if (cargas.error) throw cargas.error;
 
    const mapaAlias = {};
    ((aliasObj && aliasObj.data) || []).forEach(x => { if (x.objetivos) mapaAlias[x.alias] = x.objetivos.nombre; });
    const resolver = nom => { if (!nom) return null; return mapaAlias[normObjetivo(nom)] || nom; };
    const norm = s => normObjetivo(s || '');
 
    // Censo más reciente por objetivo (vienen ordenados por período desc).
    const censoPorId = {};
    (censos.data || []).forEach(c => { if (!censoPorId[c.objetivo_id]) censoPorId[c.objetivo_id] = c; });
    const idPorNombre = {}, grupoPorNombre = {};
    (objsMaestro.data || []).forEach(o => { idPorNombre[norm(o.nombre)] = o.id; grupoPorNombre[norm(o.nombre)] = o.grupo_stock || null; });
 
    const hojas = pedidos.map(objetivo => {
      const objN = norm(resolver(objetivo));
      const H = { objetivo, mes, dias_habiles: diasHabiles, ultimo_dia: ultimoDia, mes_en_curso: esMesEnCurso,
        litros: 0, litros_unidad: 0, litros_bidon: 0, cargas: 0,
        importe: 0, cargas_con_importe: 0, cargas_sin_importe: 0,
        por_unidad: {}, por_tipo: {}, detalle: [] };
      const cargasTocadas = new Set();
 
      (cargas.data || []).forEach(c => {
        const objC = c.objetivos ? c.objetivos.nombre : null;
        const its = c.cargas_combustible_items || [];
        const patente = (c.unidades && c.unidades.patente) || c.patente_raw || null;
        const litrosCarga = its.length ? its.reduce((s, i) => s + (Number(i.litros) || 0), 0) : (Number(c.litros_total) || 0);
        const totalCarga = Number(c.total) || 0;
        let litrosAca = 0;
        const filas = its.length ? its : [{ producto: '—', litros: c.litros_total, destino: 'unidad', destino_detalle: null, _vieja: true }];
        filas.forEach(i => {
          const l = Number(i.litros) || 0;
          if (!l) return;
          const esBidon = i.destino === 'bidon';
          const dest = norm(resolver(esBidon ? (i.destino_detalle || objC) : objC));
          if (dest !== objN) return;
          litrosAca += l;
          H.litros += l;
          if (esBidon) H.litros_bidon += l; else H.litros_unidad += l;
          const kUni = esBidon ? 'Bidones' : (patente || 'Sin patente');
          H.por_unidad[kUni] = (H.por_unidad[kUni] || 0) + l;
          const kTipo = String(i.producto || '—').trim().toUpperCase();
          H.por_tipo[kTipo] = (H.por_tipo[kTipo] || 0) + l;
          H.detalle.push({ fecha: c.fecha, proveedor: c.proveedores ? c.proveedores.nombre : (c.tarjeta ? 'Tarjeta' : '—'),
            capataz: c.capataces ? c.capataces.nombre : '—', producto: i.producto || '—',
            destino: esBidon ? 'bidones' : (patente || 'tanque'), litros: l, parcial: litrosCarga > l + 0.001 });
        });
        if (litrosAca > 0) {
          cargasTocadas.add(c.id);
          // El importe se reparte proporcional a los litros que fueron acá.
          if (totalCarga > 0 && litrosCarga > 0) { H.importe += totalCarga * litrosAca / litrosCarga; H.cargas_con_importe++; }
          else H.cargas_sin_importe++;
        }
      });
      H.cargas = cargasTocadas.size;
      H.litros = Math.round(H.litros * 100) / 100;
      H.litros_unidad = Math.round(H.litros_unidad * 100) / 100;
      H.litros_bidon = Math.round(H.litros_bidon * 100) / 100;
      H.importe = Math.round(H.importe);
      H.detalle.sort((x, y) => String(x.fecha).localeCompare(String(y.fecha)));
 
      // Máquinas del censo.
      const oid = idPorNombre[objN];
      const censo = oid ? censoPorId[oid] : null;
      if (censo) {
        const fam = agruparPorFamilia(censo.censos_stock_items || []);
        const grupo = grupoPorNombre[objN] || null;
        const familias = { dos_tiempos: fam.dos_tiempos, cortadora: fam.cortadora, tractor: fam.tractor,
          vehiculo: fam.vehiculo, fijo: fam.fijo, sin_motor: fam.sin_motor, otro: fam.otro };
        const tipos = {};
        Object.values(fam.detalle).forEach(d => Object.entries(d).forEach(([t, n]) => { tipos[t] = (tipos[t] || 0) + n; }));
        const capMaq = capacidadTeorica({ ...familias, vehiculo: 0 }, diasHabiles, grupo);
        const capVeh = capacidadTeorica({ dos_tiempos: 0, tractor: 0, cortadora: 0, fijo: 0, vehiculo: familias.vehiculo }, diasHabiles, grupo);
        const nMaq = fam.con_motor;
        H.maquinas = {
          censo_periodo: censo.periodo, total: fam.total, con_motor: nMaq, familias, tipos,
          consumo_ref: { dos_tiempos: CONSUMO_JORNADA.dos_tiempos, cortadora: CONSUMO_JORNADA.cortadora,
            tractor: CONSUMO_JORNADA.tractor, fijo: CONSUMO_JORNADA.fijo,
            vehiculo_mes: (CONSUMO_VEHICULO_MES && CONSUMO_VEHICULO_MES[grupo || 'privado']) || null },
          capacidad_maquinas: capMaq, capacidad_vehiculos: capVeh,
          uso_maquinas_pct: capMaq ? Math.round(H.litros_bidon / capMaq * 100) : null,
          uso_vehiculos_pct: capVeh ? Math.round(H.litros_unidad / capVeh * 100) : null,
          litros_por_maquina: nMaq ? Math.round(H.litros_bidon / nMaq) : null,
          litros_maquina_habil: nMaq && diasHabiles ? Math.round(H.litros_bidon / nMaq / diasHabiles * 10) / 10 : null,
        };
      } else {
        H.maquinas = null;
      }
      return H;
    });
 
    res.json({ mes, dias_habiles: diasHabiles, ultimo_dia: ultimoDia, mes_en_curso: esMesEnCurso, hojas,
      emitido: new Date().toISOString(), por: req.usuario || null });
  } catch (err) {
    console.error('combustible reporte-objetivos:', err);
    res.status(500).json({ error: 'No pude armar el reporte' });
  }
});
 
// Listas para los desplegables del modal de edición. Van juntas en una sola
// llamada: son tres tablas chicas y el modal las necesita a las tres antes de
// poder dibujarse, así que pedirlas por separado solo agrega latencia.
router.get('/api/combustible/listas', auth, async (req, res) => {
  try {
    const [prov, uni, cap] = await Promise.all([
      supabase.from('proveedores').select('id, nombre').order('nombre'),
      supabase.from('unidades').select('id, patente, codigo, marca_modelo').eq('activo', true).order('patente'),
      supabase.from('capataces').select('id, nombre').eq('activo', true).order('nombre'),
    ]);
    if (prov.error) throw prov.error;
    res.json({
      proveedores: prov.data || [],
      unidades:    uni.data  || [],
      capataces:   cap.data  || [],
    });
  } catch (err) {
    console.error('combustible listas:', err);
    res.status(500).json({ error: 'Error cargando las listas' });
  }
});
 
// ── Número de orden como lo escribe el proveedor ──────────────
// El proveedor copia el número a mano en la factura: "OC-2026-0041",
// "O/C 2026-41", "OC 41", "Orden 0041". Todas tienen que encontrar la misma
// orden. Se saca todo lo que no sea dígito y se comparan año + correlativo;
// si solo vino el correlativo, se asume el año en curso.
function normalizarNumeroOC(texto, anio) {
  const t = String(texto || '').toUpperCase();
  if (!t.trim()) return null;
  const a = anio || new Date().getFullYear();
  // Año de 4 cifras seguido de correlativo: "2026-0041", "2026 41", "202641"
  let m = t.match(/(20\d{2})\D{0,3}(\d{1,5})(?!\d)/);
  if (m) return `OC-${m[1]}-${String(Number(m[2])).padStart(4, '0')}`;
  // Solo el correlativo: "OC 41", "N° 0041"
  m = t.match(/(\d{1,5})(?!\d)/);
  if (m) return `OC-${a}-${String(Number(m[1])).padStart(4, '0')}`;
  return null;
}
 
// Devuelve { encontrada, candidatas, motivo } para el panel.
// El número de orden a veces no viene en el casillero de "O/C" sino en el
// detalle: "Orden 175 ECOSERVICE" (2-oct, Montañez). Se busca en los ítems.
const RE_OC_TEXTO = /\b(?:orden(?:\s+de\s+compra)?|o\s*\/\s*c|o\.c\.?|oc)\s*(?:n[°º.]?\s*|nro\.?\s*|#\s*)?((?:20\d{2}\s*[-\/]\s*)?\d{1,5})\b/i;
function ocDeTexto(parsed) {
  const textos = [...(parsed.items || []).map(i => i && i.descripcion), parsed.observaciones, parsed.detalle].filter(Boolean);
  for (const t of textos) { const m = String(t).match(RE_OC_TEXTO); if (m) return m[1]; }
  return null;
}

async function buscarOrdenParaFactura(parsed) {
  if (!parsed.orden_compra_leida) {
    const deItems = ocDeTexto(parsed);
    if (deItems) { parsed.orden_compra_leida = deItems; parsed.orden_compra_de_items = true; }
  }
  const out = { leida: parsed.orden_compra_leida || null, leida_de_items: !!parsed.orden_compra_de_items, encontrada: null, candidatas: [], motivo: '' };
  try {
    const num = normalizarNumeroOC(parsed.orden_compra_leida);
    if (num) {
      const { data } = await supabaseCompras.from('ordenes_compra').select('*').eq('numero', num).maybeSingle();
      if (data) {
        const oc = aplanar(data);
        if (oc.estado === 'facturada') {
          out.motivo = `La factura referencia ${num}, pero esa orden ya se cerró con la factura ${(oc.facturada || {}).numero_factura || ''}. Puede ser un duplicado.`;
          out.encontrada = oc;   // se muestra igual, con el aviso
          out.ya_facturada = true;
        } else if (oc.estado === 'anulada') {
          out.motivo = `La factura referencia ${num}, pero esa orden está anulada.`;
        } else {
          out.encontrada = oc;
          // El proveedor de la orden y el de la factura tienen que coincidir.
          const cuitF = String(parsed.cuit || '').replace(/\D/g, ''), cuitO = String(oc.cuit || '').replace(/\D/g, '');
          if (cuitF && cuitO && cuitF !== cuitO) {
            out.motivo = `La factura referencia ${num}, pero esa orden es de otro proveedor (${oc.proveedor || oc.cuit}). Revisá el número.`;
            out.proveedor_distinto = true;
          }
        }
      } else {
        out.motivo = `La factura referencia "${parsed.orden_compra_leida}" (${num}) y no existe ninguna orden con ese número.`;
      }
    }
    if (!out.encontrada) {
      const cuit = String(parsed.cuit || '').replace(/\D/g, '');
      const prov = ORD.norm(parsed.proveedor || '');
      const { data } = await supabaseCompras.from('ordenes_compra').select('*')
        .in('estado', ['abierta', 'borrador']).order('created_at', { ascending: false }).limit(300);
      const todas = (data || []).map(aplanar);
      const cand = todas.filter(o => (cuit && o.cuit === cuit)
        || (prov && o.proveedor && (ORD.norm(o.proveedor) === prov || ORD.norm(o.proveedor).includes(prov) || prov.includes(ORD.norm(o.proveedor)))));
      out.candidatas = cand;
      if (!num && !cand.length) out.motivo = out.motivo || 'La factura no trae número de orden de compra y no hay órdenes abiertas de este proveedor.';
      else if (!num && cand.length) out.motivo = `La factura no trae número de orden. Hay ${cand.length} orden${cand.length === 1 ? '' : 'es'} abierta${cand.length === 1 ? '' : 's'} de este proveedor.`;
    }
  } catch (e) {
    out.motivo = 'No pude buscar órdenes: ' + (e.message || '');
    out.error = true;
  }
  return out;
}
 
// ═══════════════════════════════════════════════════════════════
// ÓRDENES DE COMPRA
// La orden es la decisión de quien compra escrita ANTES de que llegue la
// factura: qué, a quién, a qué precio y para qué centro de costo. Cuando
// Administración carga la factura, la encuentra y hereda la imputación.
// La lógica pura está en ordenes.js; acá solo lo que toca la base.
// ═══════════════════════════════════════════════════════════════
 
router.get('/api/compras/ordenes', auth, async (req, res) => {
  try {
    let q = supabaseCompras.from('ordenes_compra').select('*').order('created_at', { ascending: false }).limit(500);
    const est = String(req.query.estado || '');
    if (est) q = q.eq('estado', est);
    const { data, error } = await q;
    if (error) throw error;
    res.json((data || []).map(aplanar));
  } catch (err) {
    console.error('ordenes lista:', err.message);
    res.status(500).json({ error: 'No pude cargar las órdenes (¿corriste el SQL de ordenes_compra?)' });
  }
});
 
// Proveedores conocidos: los que ya facturaron alguna vez, más los de órdenes
// anteriores. Para que Owen elija de una lista en vez de tipear, y para que
// el CUIT que leyó el OCR encuentre el nombre con que ya está cargado.
router.get('/api/compras/ordenes/proveedores', auth, async (req, res) => {
  try {
    const [fac, ord] = await Promise.all([
      supabaseCompras.from('facturas').select('data'),
      supabaseCompras.from('ordenes_compra').select('proveedor, cuit').neq('estado', 'anulada'),
    ]);
    const m = new Map();
    const suma = (nombre, cuit) => {
      const c = String(cuit || '').replace(/\D/g, '');
      const n = String(nombre || '').trim();
      if (!n && !c) return;
      const k = c || ORD.norm(n);
      const e = m.get(k) || { nombre: n, cuit: c || null, veces: 0 };
      e.veces++;
      if (!e.nombre && n) e.nombre = n;
      m.set(k, e);
    };
    (fac.data || []).forEach(r => { const d = r.data || {}; suma(d.proveedor, d.cuit); });
    (ord.data || []).forEach(o => suma(o.proveedor, o.cuit));
    res.json([...m.values()].filter(p => p.nombre).sort((a, b) => b.veces - a.veces));
  } catch (err) { res.status(500).json({ error: 'No pude listar proveedores' }); }
});
 
// Candidatas para una factura que se está cargando: órdenes abiertas del
// mismo proveedor (por CUIT primero, nombre después). Va ANTES de /:id para
// que "candidatas" no se lea como un id.
router.get('/api/compras/ordenes/candidatas', auth, async (req, res) => {
  try {
    const cuit = String(req.query.cuit || '').replace(/\D/g, '');
    const prov = ORD.norm(req.query.proveedor || '');
    const { data, error } = await supabaseCompras.from('ordenes_compra').select('*')
      .in('estado', ['abierta', 'borrador']).order('created_at', { ascending: false }).limit(300);
    if (error) throw error;
    const todas = (data || []).map(aplanar);
    const porCuit = cuit ? todas.filter(o => o.cuit && o.cuit === cuit) : [];
    const porNombre = prov ? todas.filter(o => o.proveedor && (ORD.norm(o.proveedor) === prov
      || ORD.norm(o.proveedor).includes(prov) || prov.includes(ORD.norm(o.proveedor)))) : [];
    // Los borradores de insumos no tienen proveedor: se ofrecen igual, aparte,
    // porque la factura que llega puede ser la de ese pedido.
    const sinProveedor = todas.filter(o => !o.proveedor && !o.cuit && o.estado === 'borrador');
    const vistos = new Set();
    const cand = [...porCuit, ...porNombre].filter(o => !vistos.has(o.id) && vistos.add(o.id));
    res.json({ candidatas: cand, sin_proveedor: sinProveedor.slice(0, 20) });
  } catch (err) {
    console.error('ordenes candidatas:', err.message);
    res.status(500).json({ error: 'No pude buscar órdenes' });
  }
});
 
// Financiero: cotizado / facturado / pagado por objetivo, para un mes.
// Cotizado sale de las órdenes (abiertas + facturadas del mes), facturado y
// pagado de las facturas. Va antes de /:id por la misma razón.
router.get('/api/compras/ordenes/financiero', auth, async (req, res) => {
  try {
    const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? req.query.mes
      : new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' }).slice(0, 7);
    const [ord, fac] = await Promise.all([
      supabaseCompras.from('ordenes_compra').select('*').gte('fecha', mes + '-01').lte('fecha', mes + '-31').neq('estado', 'anulada'),
      supabaseCompras.from('facturas').select('*'),
    ]);
    if (ord.error) throw ord.error;
    const porObj = {};
    const fila = k => (porObj[k] = porObj[k] || { objetivo: k, cotizado: 0, facturado: 0, pagado: 0, ordenes: 0, facturas: 0, sin_orden: 0 });
    (ord.data || []).map(aplanar).forEach(o => {
      const its = o.items || [];
      const tot = Number(o.total_estimado) || 0;
      const suma = ORD.totalDeItems(its);
      its.forEach(i => {
        const k = i.objetivo || 'Sin asignar';
        // Si los ítems tienen precio se reparte por precio; si no, en partes iguales.
        const parte = suma ? (Number(i.precio) || 0) * (Number(i.cantidad) || 1) / suma * tot : tot / (its.length || 1);
        fila(k).cotizado += parte;
      });
      if (its.length) fila(its[0].objetivo || 'Sin asignar').ordenes++;
    });
    (fac.data || []).map(aplanar).forEach(f => {
      if (!String(f.fecha_factura || '').startsWith(mes)) return;
      const total = (Number(f.total_sin_iva) || 0) + (Number(f.total_iva) || 0);
      const partes = f.assignmentMode === 'per-item' && f.assignments && Object.keys(f.assignments).length
        ? Object.entries(f.assignments).map(([ix, a]) => ({ k: a.objetivo || 'Sin asignar',
            peso: Math.abs(Number(((f.items || [])[+ix] || {}).monto_sin_iva)) || 1 }))
        : [{ k: (f.totalAssign || {}).objetivo || 'Sin asignar', peso: 1 }];
      const sumaPeso = partes.reduce((s, p) => s + p.peso, 0) || 1;
      partes.forEach(p => {
        const monto = total * p.peso / sumaPeso;
        fila(p.k).facturado += monto;
        if (f.pagada) fila(p.k).pagado += monto;
      });
      const k0 = partes[0].k;
      fila(k0).facturas++;
      if (!f.orden_id) fila(k0).sin_orden++;
    });
    const filas = Object.values(porObj).map(r => ({
      ...r,
      cotizado: Math.round(r.cotizado), facturado: Math.round(r.facturado), pagado: Math.round(r.pagado),
      comprometido: Math.round(Math.max(0, r.cotizado - r.facturado)),
    })).sort((a, b) => (b.cotizado + b.facturado) - (a.cotizado + a.facturado));
    const tot = filas.reduce((s, r) => ({ cotizado: s.cotizado + r.cotizado, facturado: s.facturado + r.facturado,
      pagado: s.pagado + r.pagado, comprometido: s.comprometido + r.comprometido }), { cotizado: 0, facturado: 0, pagado: 0, comprometido: 0 });
    res.json({ mes, filas, total: tot, tramos: ORD.TRAMOS });
  } catch (err) {
    console.error('ordenes financiero:', err.message);
    res.status(500).json({ error: 'No pude armar el financiero' });
  }
});
 
router.get('/api/compras/ordenes/:id', auth, async (req, res) => {
  try {
    const { data, error } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', req.params.id).single();
    if (error || !data) return res.status(404).json({ error: 'Orden inexistente' });
    res.json(aplanar(data));
  } catch (err) { res.status(500).json({ error: 'No pude cargar la orden' }); }
});
 
// Alta manual (formulario del panel). Sirve para lo que no viene de ningún
// pedido ni entró por foto, y para corregir.
router.post('/api/compras/ordenes', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const items = (Array.isArray(b.items) ? b.items : []).map(i => ({
      descripcion: String(i.descripcion || '').trim(), cantidad: Number(i.cantidad) || 1,
      codigo: i.codigo ? String(i.codigo).trim() : null, precio: Number(i.precio) || null,
      objetivo: String(i.objetivo || '').trim(), unidad: String(i.unidad || '').trim(),
      comentario: String(i.comentario || '').trim(),
    })).filter(i => i.descripcion);
    if (!items.length) return res.status(400).json({ error: 'La orden necesita al menos un ítem' });
    if (items.some(i => !i.objetivo)) return res.status(400).json({ error: 'Cada ítem necesita un centro de costo' });
    const total = Number(b.total_estimado) || ORD.totalDeItems(items);
    const tramo = ORD.tramoDeMonto(total);
    const cots = Array.isArray(b.cotizaciones) ? b.cotizaciones : [];
    const r = await crearOrden({
      ...b, items, total_estimado: total, tramo,
      sin_cotizacion: !cots.length,
      cotizaciones: cots,
      remito_numero: b.remito_numero || null,
      // Comparativos sin aprobación quedan en borrador hasta que José apruebe.
      estado: tramo === 'comparativos' && !b.aprobar ? 'borrador' : 'abierta',
      creado_via: b.creado_via === 'panel+ocr' ? 'panel+ocr' : 'panel',
    }, req.usuario);
    res.json({ ok: true, orden: r.orden, fraccionamiento: r.fraccionamiento,
      requiere: ORD.cotizacionesRequeridas(tramo), tramo });
  } catch (err) {
    console.error('ordenes crear:', err.message);
    res.status(500).json({ error: err.message || 'No pude crear la orden' });
  }
});
 
router.put('/api/compras/ordenes/:id', auth, async (req, res) => {
  try {
    const { data: prev } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', req.params.id).single();
    if (!prev) return res.status(404).json({ error: 'Orden inexistente' });
    if (prev.estado === 'facturada') return res.status(422).json({ error: 'Una orden facturada ya no se edita: la imputación quedó en la factura.' });
    const b = req.body || {};
    const items = Array.isArray(b.items) ? b.items : (prev.data || {}).items || [];
    const total = b.total_estimado != null ? Number(b.total_estimado) || 0 : (ORD.totalDeItems(items) || Number(prev.total_estimado) || 0);
    const data = { ...(prev.data || {}), ...(b.data || {}),
      descripcion: b.descripcion !== undefined ? b.descripcion : (prev.data || {}).descripcion,
      items, tramo: ORD.tramoDeMonto(total),
      objetivo_pendiente: items.some(i => !i.objetivo),
      editado_por: req.usuario || null, editado_at: new Date().toISOString() };
    const patch = { data, total_estimado: total };
    if (b.proveedor !== undefined) patch.proveedor = b.proveedor || null;
    if (b.cuit !== undefined) patch.cuit = String(b.cuit || '').replace(/\D/g, '') || null;
    if (b.fecha) patch.fecha = b.fecha;
    // Un borrador (insumo sin proveedor, comparativos sin aprobar) pasa a
    // abierta cuando ya tiene lo que le faltaba.
    if (b.estado && ['abierta', 'borrador'].includes(b.estado)) patch.estado = b.estado;
    const { data: row, error } = await supabaseCompras.from('ordenes_compra').update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ ok: true, orden: aplanar(row) });
  } catch (err) {
    console.error('ordenes editar:', err.message);
    res.status(500).json({ error: err.message || 'No pude editar la orden' });
  }
});
 
// Agregar un presupuesto. Con uno la orden pasa el tramo "presupuesto"; con
// dos o más y aprobación, el de comparativos.
router.post('/api/compras/ordenes/:id/cotizacion', auth, async (req, res) => {
  try {
    const { data: prev } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', req.params.id).single();
    if (!prev) return res.status(404).json({ error: 'Orden inexistente' });
    const b = req.body || {};
    const precio = Number(String(b.precio || '').replace(/[^\d.,-]/g, '').replace(/\./g, '').replace(',', '.'));
    if (!b.proveedor || !precio) return res.status(400).json({ error: 'El presupuesto necesita proveedor y precio' });
    const cots = ((prev.data || {}).cotizaciones || []).map(c => ({ ...c, elegida: b.elegida ? false : c.elegida }));
    cots.push({ proveedor: String(b.proveedor).trim(), precio, plazo: b.plazo || null, elegida: !!b.elegida || cots.length === 0,
      cargada_por: req.usuario || null, cargada_at: new Date().toISOString() });
    const elegida = cots.find(c => c.elegida) || cots[0];
    const data = { ...(prev.data || {}), cotizaciones: cots, sin_cotizacion: false };
    const patch = { data, proveedor: elegida.proveedor, total_estimado: elegida.precio };
    data.tramo = ORD.tramoDeMonto(elegida.precio);
    const { data: row, error } = await supabaseCompras.from('ordenes_compra').update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ ok: true, orden: aplanar(row), requiere: ORD.cotizacionesRequeridas(data.tramo), tiene: cots.length });
  } catch (err) {
    console.error('ordenes cotizacion:', err.message);
    res.status(500).json({ error: 'No pude agregar el presupuesto' });
  }
});
 
// Aprobar una orden de comparativos (José). Queda registrado quién.
router.post('/api/compras/ordenes/:id/aprobar', auth, async (req, res) => {
  try {
    const { data: prev } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', req.params.id).single();
    if (!prev) return res.status(404).json({ error: 'Orden inexistente' });
    const cots = (prev.data || {}).cotizaciones || [];
    const req2 = ORD.cotizacionesRequeridas((prev.data || {}).tramo);
    if (cots.length < req2 && !(req.body || {}).forzar) {
      return res.status(422).json({ error: `Este tramo pide ${req2} presupuesto${req2 === 1 ? '' : 's'} y la orden tiene ${cots.length}. Cargalos, o aprobá forzando y quedá registrado.` });
    }
    const data = { ...(prev.data || {}), aprobado_por: req.usuario || 'panel', aprobado_at: new Date().toISOString(),
      aprobado_forzado: cots.length < req2 };
    const { data: row, error } = await supabaseCompras.from('ordenes_compra')
      .update({ data, estado: 'abierta' }).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ ok: true, orden: aplanar(row) });
  } catch (err) { res.status(500).json({ error: 'No pude aprobar' }); }
});
 
router.post('/api/compras/ordenes/:id/anular', auth, async (req, res) => {
  try {
    const { data: prev } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', req.params.id).single();
    if (!prev) return res.status(404).json({ error: 'Orden inexistente' });
    if (prev.estado === 'facturada') return res.status(422).json({ error: 'Está facturada: anulá la factura, no la orden.' });
    const data = { ...(prev.data || {}), anulada_por: req.usuario || null, anulada_at: new Date().toISOString(),
      motivo_anulacion: String((req.body || {}).motivo || '').trim() || null };
    const { error } = await supabaseCompras.from('ordenes_compra').update({ estado: 'anulada', data }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: 'No pude anular' }); }
});
 
// Emparejar los ítems de una factura (recién extraídos) con una orden.
// Devuelve el match, la imputación que heredaría y la diferencia de precio.
// No guarda nada: es lo que el panel muestra para que quien carga confirme.
router.post('/api/compras/ordenes/:id/emparejar', auth, async (req, res) => {
  try {
    const { data: row } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', req.params.id).single();
    if (!row) return res.status(404).json({ error: 'Orden inexistente' });
    const orden = aplanar(row);
    const b = req.body || {};
    const items = Array.isArray(b.items) ? b.items : [];
    const total = (Number(b.total_sin_iva) || 0) + (Number(b.total_iva) || 0);
    const { matches, orden_sin_factura } = ORD.emparejarItems(items, orden.items || []);
    const imput = ORD.imputacionDesdeOrden(orden, matches, items);
    const dif = ORD.diferenciaVsCotizado(orden, total);
    res.json({ orden, matches, orden_sin_factura, ...imput, diferencia: dif });
  } catch (err) {
    console.error('ordenes emparejar:', err.message);
    res.status(500).json({ error: 'No pude emparejar' });
  }
});
 
// ═══════════════════════════════════════════════════════════════
// DESVÍOS SEMANALES DE STOCK
// Compara la foto de una semana contra la anterior, por objetivo, cruzada
// con el taller. Se calcula cada vez, no se guarda: si el capataz corrige
// el censo, el desvío se corrige solo. Lo único que se persiste es el
// CIERRE manual (stock_desvios_cierres) para que un faltante ya explicado
// no vuelva a aparecer como abierto.
// La lógica pura está en stock_desvios.js.
// ═══════════════════════════════════════════════════════════════
const DSV = require('./stock_desvios');
 
async function fotosTodas() {
  // El nombre del objetivo se junta acá, no en la consulta: stock_fotos no
  // tiene la relación declarada en Supabase y el embed fallaba con "Could
  // not find a relationship". Dos consultas chicas y un mapa.
  const [fRes, oRes] = await Promise.all([
    supabase.from('stock_fotos')
      .select('id, objetivo_id, censo_id, semana, respondido_at, capataz_nombre, origen, items, total')
      .order('semana', { ascending: false }).limit(5000),
    supabase.from('objetivos').select('id, nombre, grupo_stock'),
  ]);
  if (fRes.error) throw fRes.error;
  const obj = {};
  (oRes.data || []).forEach(o => { obj[o.id] = o; });
  return (fRes.data || []).map(f => ({ ...f, objetivo: obj[f.objetivo_id] ? obj[f.objetivo_id].nombre : null, grupo: obj[f.objetivo_id] ? obj[f.objetivo_id].grupo_stock : null }));
}
 
// Semanas que tienen fotos, para el selector.
router.get('/api/stock/desvios/semanas', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('stock_fotos').select('semana').order('semana', { ascending: false }).limit(5000);
    if (error) throw error;
    const semanas = [...new Set((data || []).map(r => r.semana))];
    const actual = DSV.lunesDe(new Date());
    if (!semanas.includes(actual)) semanas.unshift(actual);
    res.json({ semanas, actual });
  } catch (err) { res.status(500).json({ error: 'No pude listar las semanas (¿corriste el SQL de stock_fotos?)' }); }
});
 
// El desvío de una semana. Filtros por query: objetivo, grupo, tipo (de
// desvío), equipo (tipo de máquina), repetidos=1, q (número/texto).
router.get('/api/stock/desvios', auth, async (req, res) => {
  try {
    const semana = /^\d{4}-\d{2}-\d{2}$/.test(String(req.query.semana || '')) ? req.query.semana : DSV.lunesDe(new Date());
    const [fotos, objsRes, incRes, cierresRes] = await Promise.all([
      fotosTodas(),
      supabase.from('objetivos').select('id, nombre, grupo_stock, tipo').eq('activo', true),
      supabase.from('incidencias').select('id, objetivo_id, numero_unidad, tipo_equipo, tipo_falla, estado, fecha_ingreso_taller, created_at')
        .neq('estado', 'finalizado').not('fecha_ingreso_taller', 'is', null),
      supabase.from('stock_desvios_cierres').select('*').then(r => r, () => ({ data: [] })),
    ]);
    const objs = (objsRes.data || []).filter(o => o.tipo === 'operativo' || !o.tipo);
    const incs = incRes.data || [];
    const cierres = {};
    (cierresRes.data || []).forEach(c => { cierres[c.clave] = c; });
 
    const porObj = {};
    fotos.forEach(f => (porObj[f.objetivo_id] = porObj[f.objetivo_id] || []).push(f));
 
    const filas = objs.map(o => {
      const fs = (porObj[o.id] || []).slice().sort((a, b) => String(b.semana).localeCompare(String(a.semana)));
      const actual = fs.find(f => f.semana === semana) || null;
      const anterior = fs.find(f => f.semana < semana) || null;
      const base = { objetivo_id: o.id, objetivo: o.nombre, grupo: o.grupo_stock || null,
        semana, actual: actual ? { id: actual.id, respondido_at: actual.respondido_at, capataz: actual.capataz_nombre, origen: actual.origen, total: actual.total } : null,
        anterior: anterior ? { id: anterior.id, semana: anterior.semana, total: anterior.total } : null };
      if (!actual) return { ...base, estado: fs.length ? 'sin_respuesta' : 'sin_fotos', faltantes: [], taller: [], nuevos: [], cantidad: [], resumen: null };
      const tallerObj = incs.filter(i => i.objetivo_id === o.id);
      // Se compara contra las últimas 8 fotos, no solo la anterior: un
      // faltante sigue siendo faltante hasta que la máquina reaparece.
      const anteriores = fs.filter(f => f.semana < semana);
      const cmp = DSV.compararFotos(anteriores, actual, tallerObj);
      const desde = fs.filter(f => f.semana <= semana);
      const movidas = [];
      cmp.faltantes = cmp.faltantes.filter(f => {
        // Si el número aparece esta misma semana en OTRO objetivo, no falta: se movió.
        const destino = f.numero ? DSV.movidaA(f.numero, semana, fotos, o.id) : null;
        if (destino) { movidas.push({ ...f, destino }); return false; }
        return true;
      }).map(f => {
        const clave = DSV.claveDesvio(o.id, f.tipo, f.numero);
        const cierre = cierres[clave];
        return { ...f, clave, semanas: DSV.semanasFaltando(desde, f.tipo, f.numero),
          cerrado: !!cierre && cierre.semana_cierre <= semana ? { motivo: cierre.motivo, por: cierre.cerrado_por, at: cierre.cerrado_at } : null };
      });
      cmp.movidas = movidas;
      // Nuevos que vienen de otro objetivo: también se marca de dónde.
      cmp.nuevos = cmp.nuevos.map(n => {
        if (!n.numero) return n;
        const prev = fotos.find(x => x.semana < semana && x.objetivo_id !== o.id && (x.items || []).some(i => (i.numeros || []).some(y => DSV.normNum(y) === DSV.normNum(n.numero))));
        return prev ? { ...n, viene_de: prev.objetivo || prev.objetivo_id, viene_de_semana: prev.semana } : n;
      });
      const abiertos = cmp.faltantes.filter(f => !f.cerrado);
      const estado = !anterior ? 'primera_foto' : (abiertos.length ? 'con_faltantes' : (cmp.nuevos.length || cmp.taller.length || movidas.length || (cmp.renumeradas || []).length ? 'con_cambios' : 'sin_cambios'));
      return { ...base, estado, ...cmp, resumen: { ...cmp.resumen, faltantes_abiertos: abiertos.reduce((s, f) => s + (f.cantidad || 1), 0), repiten: abiertos.filter(f => f.semanas >= 2).length, movidas: movidas.length } };
    });
 
    // Filtros.
    const q = String(req.query.q || '').trim();
    const qn = DSV.normNum(q), ql = DSV.norm(q);
    let vis = filas;
    if (req.query.objetivo) vis = vis.filter(f => f.objetivo_id === req.query.objetivo);
    if (req.query.grupo) vis = vis.filter(f => (f.grupo || '') === req.query.grupo);
    if (req.query.tipo) {
      const t = req.query.tipo;
      vis = vis.filter(f => t === 'faltante' ? f.faltantes.some(x => !x.cerrado) : t === 'taller' ? f.taller.length : t === 'nuevo' ? f.nuevos.length : t === 'movida' ? (f.movidas || []).length : t === 'sin_respuesta' ? f.estado === 'sin_respuesta' : t === 'sin_cambios' ? f.estado === 'sin_cambios' : true);
    }
    if (req.query.equipo) { const e = DSV.norm(req.query.equipo); vis = vis.filter(f => [...f.faltantes, ...f.taller, ...f.nuevos].some(x => DSV.norm(x.tipo).includes(e))); }
    if (req.query.repetidos === '1') vis = vis.filter(f => f.faltantes.some(x => !x.cerrado && x.semanas >= 2));
    if (q) vis = vis.filter(f => DSV.norm(f.objetivo).includes(ql) || [...f.faltantes, ...f.taller, ...f.nuevos].some(x => (qn && DSV.normNum(x.numero) === qn) || DSV.norm(x.tipo).includes(ql)));
 
    const tot = filas.reduce((s, f) => {
      if (f.resumen) { s.faltantes += f.resumen.faltantes_abiertos; s.repiten += f.resumen.repiten; s.taller += f.taller.length; s.nuevos += f.resumen.nuevos; s.movidas += f.resumen.movidas || 0; if (f.resumen.faltantes_abiertos) s.objs_con_faltantes++; }
      if (f.estado === 'sin_respuesta') s.sin_respuesta++;
      if (f.estado === 'sin_fotos') s.sin_fotos++;
      if (f.actual) s.respondieron++;
      return s;
    }, { faltantes: 0, repiten: 0, taller: 0, nuevos: 0, movidas: 0, objs_con_faltantes: 0, sin_respuesta: 0, sin_fotos: 0, respondieron: 0, objetivos: filas.length });
    const semAnt = DSV.sumarDias(semana, -7);
    res.json({ semana, semana_anterior: semAnt, filas: vis, totales: tot,
      equipos: [...new Set(filas.flatMap(f => [...f.faltantes, ...f.taller, ...f.nuevos].map(x => x.tipo)))].sort() });
  } catch (err) {
    console.error('stock desvios:', err);
    res.status(500).json({ error: 'No pude calcular los desvíos: ' + (err.message || '') });
  }
});
 
// Trazabilidad de una máquina por número: todas las fotos donde apareció
// (en cualquier objetivo) y sus reparaciones.
router.get('/api/stock/maquina/:numero/historial', auth, async (req, res) => {
  try {
    const numero = String(req.params.numero || '');
    const [fotos, incRes] = await Promise.all([
      fotosTodas(),
      supabase.from('incidencias').select('id, objetivo_id, numero_unidad, tipo_equipo, tipo_falla, estado, created_at, fecha_ingreso_taller, fecha_finalizado, objetivos(nombre), mecanicos(nombre)')
        .order('created_at', { ascending: false }).limit(2000),
    ]);
    const n = DSV.normNum(numero);
    const apariciones = DSV.historialMaquina(fotos, numero);
    const reparaciones = (incRes.data || []).filter(i => DSV.normNum(i.numero_unidad) === n)
      .map(i => ({ id: i.id, objetivo: i.objetivos ? i.objetivos.nombre : null, tipo_equipo: i.tipo_equipo, falla: i.tipo_falla, estado: i.estado,
        reportada: i.created_at, ingreso: i.fecha_ingreso_taller, finalizada: i.fecha_finalizado, mecanico: i.mecanicos ? i.mecanicos.nombre : null }));
    // Objetivos distintos por los que pasó.
    const objetivos = [...new Set(apariciones.map(a => a.objetivo).filter(Boolean))];
    res.json({ numero, apariciones, reparaciones, objetivos, cambio_de_objetivo: objetivos.length > 1 });
  } catch (err) { res.status(500).json({ error: 'No pude armar el historial' }); }
});
 
// Cerrar un faltante con motivo (o reabrirlo).
router.post('/api/stock/desvios/cerrar', auth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.objetivo_id || !b.tipo) return res.status(400).json({ error: 'Falta objetivo o tipo' });
    const clave = DSV.claveDesvio(b.objetivo_id, b.tipo, b.numero);
    if (b.reabrir) {
      const { error } = await supabase.from('stock_desvios_cierres').delete().eq('clave', clave);
      if (error) throw error;
      return res.json({ ok: true, reabierto: true });
    }
    const motivo = String(b.motivo || '').trim();
    if (!motivo) return res.status(400).json({ error: 'El cierre necesita un motivo' });
    const fila = { clave, objetivo_id: b.objetivo_id, tipo_equipo: b.tipo, numero: b.numero || null, motivo,
      semana_cierre: DSV.lunesDe(new Date()), cerrado_por: req.usuario || null, cerrado_at: new Date().toISOString() };
    const { error } = await supabase.from('stock_desvios_cierres').upsert(fila, { onConflict: 'clave' });
    if (error) throw error;
    res.json({ ok: true, clave });
  } catch (err) { res.status(500).json({ error: 'No pude cerrar: ' + (err.message || '') }); }
});
 
// Todas las fotos de un objetivo (para ver la evolución semana a semana).
router.get('/api/stock/fotos/:objetivo_id', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('stock_fotos').select('*').eq('objetivo_id', req.params.objetivo_id).order('semana', { ascending: false }).limit(60);
    if (error) throw error;
    res.json(data || []);
  } catch (err) { res.status(500).json({ error: 'No pude cargar las fotos' }); }
});
 
// Backfill: convierte los censos mensuales existentes en fotos, para tener
// contra qué comparar desde la primera semana. Idempotente.
router.post('/api/stock/fotos/backfill', auth, async (req, res) => {
  try {
    const { data: censos, error } = await supabase.from('censos_stock')
      .select('id, objetivo_id, periodo, respondido_at, capataces(nombre), censos_stock_items(tipo_equipo, cantidad, numeros, observacion)')
      .eq('estado', 'respondido');
    if (error) throw error;
    let n = 0;
    for (const c of (censos || [])) {
      if (!c.respondido_at) continue;
      const semana = DSV.lunesDe(c.respondido_at);
      const items = (c.censos_stock_items || []).map(i => ({ tipo: i.tipo_equipo, cantidad: Number(i.cantidad) || 0, numeros: i.numeros || [], observacion: i.observacion || null }));
      const { error: e2 } = await supabase.from('stock_fotos').upsert({
        objetivo_id: c.objetivo_id, censo_id: c.id, semana, respondido_at: c.respondido_at,
        capataz_nombre: c.capataces ? c.capataces.nombre : null, origen: 'backfill', items,
        total: items.reduce((s, i) => s + i.cantidad, 0),
      }, { onConflict: 'objetivo_id,semana', ignoreDuplicates: true });
      if (!e2) n++;
    }
    res.json({ ok: true, fotos: n, censos: (censos || []).length });
  } catch (err) { res.status(500).json({ error: 'No pude hacer el backfill: ' + (err.message || '') }); }
});
 
// ── AVISO: máquinas que no llegan al taller ───────────────────
// Una reparación reportada hace más de 7 días que todavía no ingresó al
// taller es una máquina parada en el objetivo que nadie mandó. El mecánico
// no la puede tocar —desde el 11-sep ya no le resta puntos— pero la máquina
// sigue sin andar.
//
// NO se manda solo: lo dispara José desde el panel cuando corresponde. Un
// aviso automático diario termina ignorado, y él sabe cuándo ya lo habló.
const DIAS_SIN_INGRESAR = 7;

// Qué se mandaría: se consulta antes de mandar, para poder mostrarlo.
async function maquinasSinIngresar() {
  const corte = new Date(Date.now() - DIAS_SIN_INGRESAR * 86400000).toISOString();
  const { data, error } = await supabase
    .from('incidencias')
    .select('id, tipo_equipo, numero_unidad, tipo_falla, prioridad, created_at, aviso_traslado_at, capataz_id, capataces(nombre, telefono), objetivos(nombre)')
    .is('fecha_ingreso_taller', null)
    .neq('estado', 'finalizado')
    .lt('created_at', corte)
    .order('created_at');
  if (error) throw error;
  return data || [];
}

router.get('/api/reparaciones/sin-ingresar', auth, async (req, res) => {
  try {
    const incs = await maquinasSinIngresar();
    // Agrupadas por capataz: un mensaje con todas sus máquinas, no uno por
    // cada una. Tres máquinas son tres mensajes que nadie lee.
    const porCap = {};
    incs.forEach(i => {
      const k = i.capataz_id || 'sin';
      const g = porCap[k] || (porCap[k] = {
        capataz_id: i.capataz_id || null,
        nombre: i.capataces ? i.capataces.nombre : null,
        telefono: i.capataces ? i.capataces.telefono : null,
        objetivo: i.objetivos ? i.objetivos.nombre : null,
        incidencias: [], avisado_at: null,
      });
      g.incidencias.push({
        id: i.id, tipo_equipo: i.tipo_equipo, numero_unidad: i.numero_unidad,
        tipo_falla: i.tipo_falla, prioridad: i.prioridad, created_at: i.created_at,
        dias: Math.floor((Date.now() - new Date(i.created_at)) / 86400000),
        avisado_at: i.aviso_traslado_at,
      });
      // El aviso más reciente del grupo: sirve para no repetir sin darse cuenta.
      if (i.aviso_traslado_at && (!g.avisado_at || i.aviso_traslado_at > g.avisado_at)) g.avisado_at = i.aviso_traslado_at;
    });
    const grupos = Object.values(porCap)
      .map(g => ({ ...g, sin_avisar: g.incidencias.filter(x => !x.avisado_at).length }))
      .sort((a, b) => b.incidencias.length - a.incidencias.length);
    res.json({ total: incs.length, dias: DIAS_SIN_INGRESAR, grupos });
  } catch (err) {
    console.error('sin-ingresar:', err);
    res.status(500).json({ error: 'No pude armar la lista: ' + (err.message || '') });
  }
});

// Mandarle el aviso a UN capataz. Se dispara desde el panel, a mano.
router.post('/api/reparaciones/sin-ingresar/avisar', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const ids = Array.isArray(b.incidencia_ids) ? b.incidencia_ids : [];
    if (!ids.length) return res.status(400).json({ error: 'No hay máquinas para avisar' });

    const incs = (await maquinasSinIngresar()).filter(i => ids.includes(i.id));
    if (!incs.length) return res.status(404).json({ error: 'Esas máquinas ya no están sin ingresar' });
    const cap = incs[0].capataces;
    if (!cap || !cap.telefono) return res.status(422).json({ error: 'Ese capataz no tiene teléfono cargado en Maestros' });

    const nom = String(cap.nombre || '').split(' ')[0] || 'capataz';
    const n = incs.length;
    const lineas = incs.map(i => {
      const dias = Math.floor((Date.now() - new Date(i.created_at)) / 86400000);
      return `  • ${i.tipo_equipo || 'Equipo'} ${i.numero_unidad || ''} — reportada hace ${dias} días${i.tipo_falla ? ` (${i.tipo_falla})` : ''}`;
    }).join('\n');
    const texto = `🔧 Hola *${nom}*. ${n === 1 ? 'Esta máquina sigue' : `Estas ${n} máquinas siguen`} sin llegar al taller:\n\n${lineas}\n\n` +
      `${n === 1 ? 'La reportaste' : 'Las reportaste'} pero ${n === 1 ? 'no llegó' : 'no llegaron'}, así que ${n === 1 ? 'nadie la pudo revisar' : 'nadie las pudo revisar'}.\n` +
      `¿${n === 1 ? 'La podés mandar' : 'Las podés mandar'} o ${n === 1 ? 'ya se arregló' : 'ya se arreglaron'}? Avisale a Logística.`;

    const ok = await notificarCapataz(cap.telefono, texto);
    if (!ok) return res.status(502).json({ error: 'No pude mandar el WhatsApp. Revisá el teléfono del capataz.' });

    const ahora = new Date().toISOString();
    await supabase.from('incidencias').update({ aviso_traslado_at: ahora }).in('id', incs.map(i => i.id));
    console.log(`[traslado] ${req.usuario || '?'} avisó ${incs.length} a ${cap.nombre}`);
    res.json({ ok: true, avisadas: incs.length, capataz: cap.nombre });
  } catch (err) {
    console.error('sin-ingresar avisar:', err);
    res.status(500).json({ error: 'No pude avisar: ' + (err.message || '') });
  }
});

// ── CLASIFICACIÓN DE EQUIPOS (Cost Intelligence V4) ───────────
// Qué tiene motor y qué es de pañol, por tipo de equipo. Lo que tiene motor
// entra a Combustible; lo que no, no ensucia ningún cálculo de consumo.
// La sugerencia automática se muestra ya marcada; José confirma o corrige.
const EQC = require('./equipos_clasificacion');

router.get('/api/stock/clasificacion', auth, async (req, res) => {
  try {
    const [invRes, censosRes, objsRes] = await Promise.all([
      supabase.from('stock_objetivo').select('*'),
      supabase.from('censos_stock').select('objetivo_id, periodo, estado, censos_stock_items(tipo_equipo, cantidad)')
        .eq('estado', 'respondido').order('periodo', { ascending: false }).limit(400),
      supabase.from('objetivos').select('id, nombre').eq('activo', true),
    ]);
    const objN = {}; (objsRes.data || []).forEach(o => { objN[o.id] = o.nombre; });
    // Un tipo de equipo puede estar en varios objetivos escrito igual: se
    // clasifica UNA vez por tipo, no por objetivo. Si estuviera por objetivo
    // habría que confirmar la misma motoguadaña 50 veces.
    // Se agrupa por TIPO CANÓNICO, con la marca separada: "Motoguadaña",
    // "motoguadañas echo" y "motoguadañ Sthil 291" son el mismo tipo con
    // distinta marca. Antes eran tres filas y el consumo quedaba partido.
    const tipos = {};
    const sumar = (tipoOriginal, objetivoId, cant, fuente) => {
      const sep = EQC.separarMarca(tipoOriginal);
      const k = EQC.norm(sep.tipo);
      if (!k) return;
      const e = tipos[k] || (tipos[k] = { clave: k, tipo_equipo: sep.tipo, cantidad: 0,
        objetivos: new Set(), filas: [], fuentes: new Set(), marcas: {}, variantes: new Set() });
      e.cantidad += Number(cant) || 0;
      if (objetivoId) e.objetivos.add(objN[objetivoId] || objetivoId);
      e.fuentes.add(fuente);
      if (sep.marca) e.marcas[sep.marca] = (e.marcas[sep.marca] || 0) + (Number(cant) || 0);
      if (EQC.norm(tipoOriginal) !== k) e.variantes.add(tipoOriginal);
    };
    (invRes.data || []).forEach(f => { sumar(f.tipo_equipo, f.objetivo_id, f.cantidad, 'inventario');
      const k = EQC.norm(EQC.separarMarca(f.tipo_equipo).tipo); if (tipos[k]) tipos[k].filas.push(f); });
    // Del censo solo el más reciente de cada objetivo.
    const visto = new Set();
    (censosRes.data || []).forEach(c => {
      if (visto.has(c.objetivo_id)) return;
      visto.add(c.objetivo_id);
      (c.censos_stock_items || []).forEach(i => sumar(i.tipo_equipo, c.objetivo_id, i.cantidad, 'censo'));
    });

    const filas = Object.values(tipos).map(e => {
      // Si alguna fila del inventario ya está confirmada, esa manda.
      const conf = e.filas.find(f => f.clasificacion_confirmada);
      const cl = EQC.clasificacionEfectiva(conf || { tipo_equipo: e.tipo_equipo });
      return {
        clave: e.clave, tipo_equipo: e.tipo_equipo, cantidad: e.cantidad,
        objetivos: [...e.objetivos].sort(), n_objetivos: e.objetivos.size,
        fuentes: [...e.fuentes],
        // Marcas con su cantidad, y los nombres tal como los escribió el
        // capataz: sirve para ver qué se agrupó bajo este tipo.
        marcas: Object.entries(e.marcas).sort((a, b) => b[1] - a[1]).map(([m, c]) => ({ marca: m, cantidad: c })),
        variantes: [...e.variantes].sort(),
        ...cl,
        confirmado_por: conf ? conf.clasificado_por : null,
        confirmado_at: conf ? conf.clasificado_at : null,
        ids: e.filas.map(f => f.id),
      };
    }).sort((a, b) => b.cantidad - a.cantidad);

    const resumen = filas.reduce((s, f) => {
      s.tipos++;
      s.equipos += f.cantidad;
      if (f.origen === 'confirmada') s.confirmados++;
      else { s.sugeridos++; if (f.dudosa) s.dudosos++; }
      if (f.es_maquinaria) { s.con_motor += f.cantidad; } else { s.panol += f.cantidad; }
      return s;
    }, { tipos: 0, equipos: 0, confirmados: 0, sugeridos: 0, dudosos: 0, con_motor: 0, panol: 0 });
    res.json({ filas, resumen, familias: EQC.FAMILIAS, labels: EQC.LABEL_FAMILIA_V4, emojis: EQC.EMOJI_FAMILIA });
  } catch (err) {
    console.error('stock clasificacion:', err);
    res.status(500).json({ error: 'No pude armar la clasificación: ' + (err.message || '') });
  }
});

// Confirmar o corregir la clasificación de un tipo de equipo. Se aplica a
// TODAS las filas del inventario con ese mismo tipo; si el tipo solo existe
// en censos y no en el inventario, se crea la fila para poder guardarlo.
router.post('/api/stock/clasificacion', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const tipo = String(b.tipo_equipo || '').trim();
    if (!tipo) return res.status(400).json({ error: 'Falta el tipo de equipo' });
    const esMaq = b.es_maquinaria !== false;
    const patch = {
      es_maquinaria: esMaq,
      // Si no es maquinaria, no consume: se fuerza para que no queden
      // combinaciones imposibles guardadas.
      consume_combustible: esMaq ? b.consume_combustible !== false : false,
      familia_consumo: esMaq ? (b.familia_consumo || null) : 'panol',
      combustible_habitual: esMaq ? (b.combustible_habitual || null) : null,
      modo_asignacion_combustible: esMaq ? (b.modo_asignacion_combustible || null) : null,
      clasificacion_confirmada: true,
      clasificado_por: req.usuario || null,
      clasificado_at: new Date().toISOString(),
    };
    // Se aplica a todas las variantes del mismo tipo: confirmar
    // "Motoguadaña" alcanza para "motoguadañas echo" y "motoguadañ Sthil 291".
    const { data: filas } = await supabase.from('stock_objetivo').select('id, tipo_equipo');
    const kTipo = EQC.norm(EQC.separarMarca(tipo).tipo);
    const ids = (filas || []).filter(f => EQC.norm(EQC.separarMarca(f.tipo_equipo).tipo) === kTipo).map(f => f.id);
    if (ids.length) {
      const { error } = await supabase.from('stock_objetivo').update(patch).in('id', ids);
      if (error) throw error;
    } else {
      // El tipo existe solo en censos: se guarda una fila de clasificación
      // sin objetivo, que es la que después se consulta por tipo.
      const { error } = await supabase.from('stock_objetivo')
        .insert({ tipo_equipo: tipo, cantidad: 0, origen: 'clasificacion', ...patch });
      if (error) throw error;
    }
    console.log(`[clasificacion] ${tipo} → ${esMaq ? patch.familia_consumo : 'PAÑOL'} por ${req.usuario || '?'} (${ids.length || 1} filas)`);
    res.json({ ok: true, filas: ids.length || 1 });
  } catch (err) {
    console.error('clasificacion guardar:', err);
    res.status(500).json({ error: 'No pude guardar: ' + (err.message || '') });
  }
});

// ── Editar una carga completa ─────────────────────────────────
// Hasta ahora una carga solo se podía anular: si el bot leía mal un dato había
// que anularla y cargarla de nuevo a mano. Acá se edita cabecera e ítems.
//
// Los ítems se REEMPLAZAN enteros (borrar + insertar) en vez de parchearse uno
// por uno. Es más simple de sostener y evita el estado intermedio donde la
// carga tiene ítems viejos y nuevos mezclados si algo falla a mitad de camino.
// El costo es que se pierden los id de los ítems, que no los usa nadie.
 
// Números que llegan del formulario: pueden venir en formato argentino
// ("2.465,0000") o ya como número. Cadena vacía es "borrar el dato", no cero.
function numCampo(v) {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return isFinite(v) ? v : null;
  const crudo = String(v).replace(/[^0-9.,-]/g, '');
  if (!/\d/.test(crudo)) return null;
  const n = Number(crudo.replace(/\./g, '').replace(',', '.'));
  return isFinite(n) ? n : null;
}
 
router.put('/api/combustible/:id', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const { data: actual, error: e0 } = await supabase.from('cargas_combustible')
      .select('id, estado').eq('id', req.params.id).single();
    if (e0 || !actual) return res.status(404).json({ error: 'No encontré la carga' });
 
    const ESTADOS = ['sin_facturar', 'facturada', 'anulada'];
    const estado = ESTADOS.includes(b.estado) ? b.estado : actual.estado;
 
    const items = Array.isArray(b.items) ? b.items : null;
    if (!items || !items.length) {
      return res.status(400).json({ error: 'La carga tiene que tener al menos un producto' });
    }
    for (const it of items) {
      if (!String(it.producto || '').trim()) {
        return res.status(400).json({ error: 'Hay un producto sin nombre' });
      }
      const l = numCampo(it.litros);
      // El tope de 500 es el mismo que usa la extracción: una carga real de la
      // flota no llega ahí y un número más grande siempre fue un error de lectura.
      if (l != null && (l < 0 || l > 500)) {
        return res.status(400).json({ error: `Litros fuera de rango en "${it.producto}" (${it.litros})` });
      }
      if (!['unidad', 'bidon', 'equipo'].includes(it.destino)) {
        return res.status(400).json({ error: `Destino inválido en "${it.producto}"` });
      }
    }
 
    const kmAnt = numCampo(b.km_anterior);
    const kmAct = numCampo(b.km_actual);
    if (kmAnt != null && kmAct != null && kmAct < kmAnt) {
      return res.status(400).json({ error: 'El km actual no puede ser menor al anterior' });
    }
 
    const litros = items.reduce((s, i) => s + (numCampo(i.litros) || 0), 0);
    const dests  = items.map(i => i.destino);
    const destino = dests.every(d => d === 'unidad') ? 'unidad'
                  : dests.every(d => d === 'bidon')  ? 'bidon' : 'mixto';
 
    const patch = {
      fecha:          b.fecha || undefined,
      estado,
      destino,
      proveedor_id:   b.proveedor_id || null,
      capataz_id:     b.capataz_id   || null,
      unidad_id:      b.unidad_id    || null,
      objetivo_id:    b.objetivo_id  || null,
      numero_remito:  b.numero_remito  || null,
      numero_factura: b.numero_factura || null,
      lote:           b.lote    ? String(b.lote).trim() : null,
      tarjeta:        b.tarjeta ? String(b.tarjeta).replace(/\D/g, '') || null : null,
      km_anterior:    kmAnt,
      km_actual:      kmAct,
      saldo_tarjeta:  numCampo(b.saldo_tarjeta),
      neto:           numCampo(b.neto),
      iva:            numCampo(b.iva),
      otros_tributos: numCampo(b.otros_tributos),
      total:          numCampo(b.total),
      chofer_raw:     b.chofer_raw || null,
      litros_total:   litros || null,
      editado_por:    req.usuario || null,
      editado_at:     new Date().toISOString(),
    };
    if (patch.fecha === undefined) delete patch.fecha;
 
    const { error: e1 } = await supabase.from('cargas_combustible')
      .update(patch).eq('id', req.params.id);
    if (e1) throw e1;
 
    // Supabase no siempre rechaza la promesa: el error viene en r.error y un
    // borrado fallido dejaría los ítems viejos conviviendo con los nuevos.
    const del = await supabase.from('cargas_combustible_items')
      .delete().eq('carga_id', req.params.id);
    if (del.error) throw del.error;
 
    const filas = items.map(it => ({
      carga_id:        req.params.id,
      producto:        String(it.producto).trim(),
      es_combustible:  it.es_combustible !== false,
      litros:          numCampo(it.litros),
      precio_unit:     numCampo(it.precio_unit),
      subtotal:        numCampo(it.subtotal),
      destino:         it.destino,
      unidad_id:       it.destino === 'unidad' ? (b.unidad_id || null) : (it.unidad_id || null),
      equipo_id:       it.equipo_id   || null,
      objetivo_id:     it.destino === 'bidon' ? (it.objetivo_id || b.objetivo_id || null) : (it.objetivo_id || null),
      destino_detalle: it.destino === 'unidad' ? null : (it.destino_detalle || null),
    }));
    const ins = await supabase.from('cargas_combustible_items').insert(filas);
    if (ins.error) throw ins.error;
 
    console.log(`[combustible] carga ${req.params.id} editada por ${req.usuario} (${filas.length} ítems, ${litros} lt)`);
    res.json({ ok: true, id: req.params.id, litros_total: litros });
  } catch (err) {
    console.error('editar carga:', err);
    res.status(500).json({ error: 'Error guardando la carga: ' + (err.message || 'error') });
  }
});
 
// ── Viajes / bateas (roll off) ────────────────────────────────
// ── Filtros de Bateas (01-dic): chofer y objetivo ─────────────
// Con objetivo, cada jornada queda solo con las paradas de ese objetivo y
// sus bateas/puntos se recalculan sobre esas paradas: "cuántas bateas se
// llevaron a UCC", no las de toda la jornada. Cada parada conserva su índice
// original (_idx) para que "Asignar" siga apuntando a la parada correcta.
function claveObjParada(p) {
  return p && p.objetivo_id ? 'id:' + p.objetivo_id
    : 'txt:' + normObjetivo((p && (p.objetivo_nombre || p.texto_original)) || 'Sin objetivo');
}
function nomChoferViaje(v) { return v.capataces ? v.capataces.nombre : 'Sin chofer'; }
function filtrarViajes(viajes, chofer, objetivo) {
  let out = viajes.map(v => ({ ...v, paradas: (v.paradas || []).map((p, i) => ({ ...p, _idx: i })) }));
  if (chofer) out = out.filter(v => nomChoferViaje(v) === chofer);
  if (objetivo) {
    out = out.map(v => {
      const ps = v.paradas.filter(p => claveObjParada(p) === objetivo);
      if (!ps.length) return null;
      return { ...v, paradas: ps,
        total_bateas: ps.reduce((a, p) => a + (Number(p.bateas) || 0), 0),
        puntos_bajada: ps.length };
    }).filter(Boolean);
  }
  return out;
}
// Opciones de los desplegables: cada uno cuenta con el OTRO filtro aplicado.
function opcionesViajes(viajes, chofer, objetivo) {
  const ch = {}, ob = {};
  filtrarViajes(viajes, '', objetivo).forEach(v => {
    const n = nomChoferViaje(v); ch[n] = (ch[n] || 0) + 1;
  });
  filtrarViajes(viajes, chofer, '').forEach(v => v.paradas.forEach(p => {
    const k = claveObjParada(p);
    const o = ob[k] || (ob[k] = { clave: k, nombre: p.objetivo_nombre || p.texto_original || 'Sin objetivo', bateas: 0 });
    o.bateas += Number(p.bateas) || 0;
  }));
  return {
    choferes: Object.entries(ch).map(([nombre, jornadas]) => ({ nombre, jornadas }))
      .sort((a, b) => a.nombre.localeCompare(b.nombre)),
    objetivos: Object.values(ob).sort((a, b) => a.nombre.localeCompare(b.nombre)),
  };
}

router.get('/api/viajes', auth, async (req, res) => {
  try {
    let q = supabase.from('viajes_bateas')
      .select('*, capataces(nombre), unidades(patente)')
      .order('fecha', { ascending: false }).limit(1000);
    if (req.query.desde) q = q.gte('fecha', req.query.desde);
    if (req.query.hasta) q = q.lte('fecha', req.query.hasta);
    const { data, error } = await q;
    if (error) throw error;
    res.json(filtrarViajes(data || [], req.query.chofer || '', req.query.objetivo || '').slice(0, 300));
  } catch (err) {
    console.error('viajes:', err);
    res.status(500).json({ error: 'Error cargando viajes (¿existe la tabla viajes_bateas?)' });
  }
});
 
router.get('/api/viajes/indicadores', auth, async (req, res) => {
  try {
    const desde = req.query.desde || new Date(Date.now() - 30 * 86400000).toISOString().slice(0, 10);
    const hasta = req.query.hasta || new Date().toISOString().slice(0, 10);
    const { data, error } = await supabase.from('viajes_bateas')
      .select('*, capataces(nombre), unidades(patente)')
      .gte('fecha', desde).lte('fecha', hasta).order('fecha', { ascending: false });
    if (error) throw error;
    const chF = req.query.chofer || '', obF = req.query.objetivo || '';
    const opciones = opcionesViajes(data || [], chF, obF);
    const viajes = filtrarViajes(data || [], chF, obF);
 
    const kmTotal = viajes.reduce((s, v) => s + (Number(v.km) || 0), 0);
    const bateasTotal = viajes.reduce((s, v) => s + (Number(v.total_bateas) || 0), 0);
    const puntosTotal = viajes.reduce((s, v) => s + (Number(v.puntos_bajada) || 0), 0);
    const jornadas = viajes.length;
    const M3_POR_BATEA = 14;
 
    // Días con actividad (fechas distintas) para el promedio de bateas por día
    const diasConViajes = new Set(viajes.map(v => v.fecha)).size;
    const jornadasMant = viajes.filter(v => v.mantenimiento).length;
 
    // Por chofer (jornadas = filas de ese chofer; prom = bateas ÷ jornadas)
    const porChofer = {};
    viajes.forEach(v => {
      const k = v.capataces ? v.capataces.nombre : 'Sin chofer';
      const o = porChofer[k] || (porChofer[k] = { chofer: k, bateas: 0, puntos: 0, jornadas: 0, mant: 0 });
      o.bateas += Number(v.total_bateas) || 0;
      if (v.mantenimiento) o.mant++;
      o.puntos += Number(v.puntos_bajada) || 0; o.jornadas++;
    });
 
    // Por camión / unidad (mismo cálculo, agrupado por patente)
    const porUnidad = {};
    viajes.forEach(v => {
      const k = v.unidades ? v.unidades.patente : (v.patente_raw || 'Sin unidad');
      const o = porUnidad[k] || (porUnidad[k] = { unidad: k, bateas: 0, jornadas: 0, mant: 0 });
      o.bateas += Number(v.total_bateas) || 0; o.jornadas++;
      if (v.mantenimiento) o.mant++;
    });
 
    // Bateas por objetivo. La clave es el objetivo_id cuando la parada
    // matcheó; si no, el nombre NORMALIZADO — así "ucc" y "Ucc" caen en la
    // misma fila aunque todavía no estén corregidas.
    const porObjetivo = {};
    viajes.forEach(v => (v.paradas || []).forEach(p => {
      const nombre = p.objetivo_nombre || 'Sin objetivo';
      const k = claveObjParada(p);
      const o = porObjetivo[k] || (porObjetivo[k] = { clave: k, nombre, bateas: 0, sin_objetivo: !p.objetivo_id });
      o.bateas += Number(p.bateas) || 0;
    }));
 
    // Paradas que no matchearon ningún objetivo: van al panel de pendientes
    // para asignarlas a mano (y de paso aprender el alias).
    const sinObjetivo = [];
    viajes.forEach(v => (v.paradas || []).forEach((p, idx) => {
      if (p.objetivo_id) return;
      sinObjetivo.push({
        viaje_id: v.id,
        idx: p._idx != null ? p._idx : idx,
        fecha: v.fecha,
        chofer: v.capataces ? v.capataces.nombre : null,
        texto: p.texto_original || p.objetivo_nombre || '',
        bateas: Number(p.bateas) || 0,
      });
    }));
    sinObjetivo.sort((a, b) => String(b.fecha).localeCompare(String(a.fecha)));
 
    const prom = (bat, jor) => jor ? Math.round((bat / jor) * 10) / 10 : 0;
 
    res.json({
      periodo: { desde, hasta },
      kpis: {
        puntos_total: puntosTotal,
        m3_total: bateasTotal * M3_POR_BATEA,
        bateas_total: bateasTotal,
        jornadas_total: jornadas,
        // Promedio real: total de bateas ÷ total de jornadas trabajadas
        // El promedio se calcula sobre bateas EQUIVALENTES: una jornada de
        // mantenimiento vale como una batea, así un día de taller no arrastra
        // el rendimiento hacia abajo. El total de bateas y los m³ quedan con
        // el número real de bateas movidas — esos no se inflan.
        bateas_promedio_jornada: prom(bateasTotal + jornadasMant, jornadas),
        bateas_equivalentes: bateasTotal + jornadasMant,
        dias_activos: diasConViajes,
        jornadas_mantenimiento: jornadasMant,
      },
      por_chofer: Object.values(porChofer).map(o => ({
        ...o, m3: o.bateas * M3_POR_BATEA, prom_jornada: prom(o.bateas + o.mant, o.jornadas),
      })).sort((a, b) => b.prom_jornada - a.prom_jornada),
      por_unidad: Object.values(porUnidad).map(o => ({
        ...o, m3: o.bateas * M3_POR_BATEA, prom_jornada: prom(o.bateas + o.mant, o.jornadas),
      })).sort((a, b) => b.prom_jornada - a.prom_jornada),
      por_objetivo: Object.values(porObjetivo)
        .map(o => ({ clave: o.clave, nombre: o.nombre, bateas: o.bateas, m3: o.bateas * M3_POR_BATEA, sin_objetivo: o.sin_objetivo }))
        .sort((a, b) => b.bateas - a.bateas),
      sin_objetivo: sinObjetivo,
      opciones,
    });
  } catch (err) {
    console.error('viajes indicadores:', err);
    res.status(500).json({ error: 'Error calculando indicadores' });
  }
});
 
// Normaliza un nombre de objetivo para comparar y para guardar alias.
// Tiene que dar EXACTAMENTE lo mismo que normObjetivo() en viajes.js.
function normObjetivo(s) {
  return String(s || '')
    .toLowerCase()
    .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}
 
// ── Corregir el objetivo de una parada de bateas ──────────────
// El chofer escribe libre por WhatsApp; acá se reasigna contra la lista real.
// Con recordar=true el texto queda como alias y la próxima matchea solo.
// Cargar un viaje a mano desde el panel. El bot lo carga por WhatsApp,
// pero cuando el chofer no lo hizo (o hay que cargar días viejos) tiene
// que poder hacerse desde acá.
router.post('/api/viajes', auth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.fecha || !/^\d{4}-\d{2}-\d{2}$/.test(b.fecha)) {
      return res.status(422).json({ error: 'Falta la fecha (o el formato no es AAAA-MM-DD)' });
    }
    if (!b.unidad_id) return res.status(422).json({ error: 'Elegí el camión' });
    const paradas = (Array.isArray(b.paradas) ? b.paradas : [])
      .map(p => ({
        objetivo_id: p.objetivo_id || null,
        objetivo_nombre: String(p.objetivo_nombre || '').trim(),
        bateas: Number(p.bateas) || 0,
      }))
      .filter(p => p.objetivo_nombre && p.bateas > 0);
    if (!paradas.length) return res.status(422).json({ error: 'Cargá al menos una parada con bateas' });
 
    const total = paradas.reduce((a, p) => a + p.bateas, 0);
    const { data: uni } = await supabase.from('unidades').select('patente').eq('id', b.unidad_id).maybeSingle();
 
    const fila = {
      chofer_id: b.chofer_id || null,
      unidad_id: b.unidad_id,
      patente_raw: uni ? uni.patente : null,
      fecha: b.fecha,
      paradas,
      total_bateas: total,
      puntos_bajada: paradas.length,
    };
    // OJO: viajes_bateas NO tiene `capataz_id` — solo `chofer_id`. El
    // select del dashboard la nombra pero la columna no existe.
 
    if (b.id) {
      const { error } = await supabase.from('viajes_bateas').update(fila).eq('id', b.id);
      if (error) throw error;
      console.log(`[viajes] editado desde el panel: ${b.fecha} · ${total} bateas`);
      return res.json({ ok: true, id: b.id, total_bateas: total });
    }
    const { data, error } = await supabase.from('viajes_bateas').insert(fila).select().single();
    if (error) throw error;
    console.log(`[viajes] cargado desde el panel: ${b.fecha} · ${uni ? uni.patente : '?'} · ${total} bateas en ${paradas.length} paradas`);
    res.json({ ok: true, id: data.id, total_bateas: total });
  } catch (err) {
    console.error('viaje manual:', err);
    res.status(500).json({ error: 'No pude guardar el viaje: ' + (err.message || '') });
  }
});
 
// Choferes y camiones para el alta manual
router.get('/api/viajes/opciones', auth, async (req, res) => {
  try {
    const [ch, un, ob] = await Promise.all([
      supabase.from('capataces').select('id, nombre, unidad_id').eq('activo', true).order('nombre'),
      supabase.from('unidades').select('id, patente, marca_modelo').eq('activo', true).order('patente'),
      supabase.from('objetivos').select('id, nombre').eq('activo', true).order('nombre'),
    ]);
    res.json({ choferes: ch.data || [], unidades: un.data || [], objetivos: ob.data || [] });
  } catch (err) {
    res.status(500).json({ error: 'No pude traer las opciones' });
  }
});
 
router.post('/api/viajes/:id/parada', auth, async (req, res) => {
  try {
    const { idx, objetivo_id, recordar } = req.body || {};
    const i = Number(idx);
    if (!Number.isInteger(i) || i < 0) return res.status(422).json({ error: 'Índice de parada inválido' });
    if (!objetivo_id) return res.status(422).json({ error: 'Falta el objetivo' });
 
    const { data: obj, error: eObj } = await supabase
      .from('objetivos').select('id, nombre').eq('id', objetivo_id).maybeSingle();
    if (eObj) throw eObj;
    if (!obj) return res.status(422).json({ error: 'Ese objetivo no existe' });
 
    const { data: viaje, error: eV } = await supabase
      .from('viajes_bateas').select('id, paradas').eq('id', req.params.id).maybeSingle();
    if (eV) throw eV;
    if (!viaje) return res.status(404).json({ error: 'No encontré esa jornada' });
 
    const paradas = Array.isArray(viaje.paradas) ? viaje.paradas.slice() : [];
    if (!paradas[i]) return res.status(422).json({ error: 'Esa parada ya no existe' });
 
    const previa = paradas[i];
    // El texto que escribió el chofer: si es la primera corrección lo tomamos
    // del nombre guardado, porque texto_original recién existe desde hoy.
    const textoOriginal = previa.texto_original || previa.objetivo_nombre || '';
 
    paradas[i] = Object.assign({}, previa, {
      objetivo_id: obj.id,
      objetivo_nombre: obj.nombre,
      texto_original: textoOriginal,
      reconocido: true,
      corregido_por: req.usuario || null,
      corregido_at: new Date().toISOString(),
    });
 
    const { error: eU } = await supabase
      .from('viajes_bateas').update({ paradas }).eq('id', viaje.id);
    if (eU) throw eU;
 
    // Aprender el alias. Si falla (tabla sin crear, alias ya tomado por otro
    // objetivo) la corrección de la parada NO se pierde: se avisa y listo.
    let alias = null, alias_error = null;
    const aliasNorm = normObjetivo(textoOriginal);
    if (recordar && aliasNorm && aliasNorm !== normObjetivo(obj.nombre)) {
      const { error: eA } = await supabase.from('objetivos_alias')
        .upsert({
          alias: aliasNorm,
          alias_original: textoOriginal,
          objetivo_id: obj.id,
          creado_por: req.usuario || null,
        }, { onConflict: 'alias' });
      if (eA) alias_error = eA.message; else alias = aliasNorm;
    }
 
    console.log(`[bateas] parada corregida · viaje ${viaje.id} #${i} · "${textoOriginal}" → ${obj.nombre}` +
      (alias ? ` · alias "${alias}"` : ''));
    res.json({ ok: true, objetivo: obj, alias, alias_error });
  } catch (err) {
    console.error('corregir parada:', err);
    res.status(500).json({ error: 'No pude corregir la parada' });
  }
});
 
// ── Alias de objetivos ────────────────────────────────────────
// Van bajo /api/viajes a propósito: moduloDeRuta() mandaría /api/objetivos*
// al permiso 'maestros', y esto lo maneja quien usa Bateas.
// ── Alias de objetivos, genéricos ─────────────────────────────
// Misma tabla que usa Bateas. Combustible tiene el mismo problema: el
// supervisor escribe el destino de los bidones a mano ("prity", "pritty
// jardin", "bodcat") y cada variante aparece como un objetivo distinto.
// Acá se enseña la equivalencia una vez y vale para todo el sistema.
router.post('/api/objetivos/alias', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const texto = String(b.texto || '').trim();
    if (!texto) return res.status(422).json({ error: 'Falta el texto a unificar' });
    if (!b.objetivo_id) return res.status(422).json({ error: 'Elegí a qué objetivo corresponde' });
 
    const { data: obj, error: eO } = await supabase.from('objetivos')
      .select('id, nombre').eq('id', b.objetivo_id).maybeSingle();
    if (eO) throw eO;
    if (!obj) return res.status(422).json({ error: 'Ese objetivo no existe' });
 
    const aliasNorm = normObjetivo(texto);
    if (!aliasNorm) return res.status(422).json({ error: 'El texto no tiene letras ni números' });
    if (aliasNorm === normObjetivo(obj.nombre)) {
      return res.status(422).json({ error: 'Ese texto ya coincide con el nombre del objetivo' });
    }
 
    const { error } = await supabase.from('objetivos_alias').upsert({
      alias: aliasNorm,
      alias_original: texto,
      objetivo_id: obj.id,
      creado_por: req.usuario || null,
    }, { onConflict: 'alias' });
    if (error) {
      return res.status(422).json({ error: 'No pude guardar el alias: ' + error.message });
    }
    console.log(`[alias] "${texto}" → ${obj.nombre} · por ${req.usuario || '?'}`);
    res.json({ ok: true, alias: aliasNorm, objetivo: obj });
  } catch (err) {
    console.error('alias objetivo:', err);
    res.status(500).json({ error: 'No pude guardar el alias' });
  }
});
 
// Los alias más el normalizador, para que el panel pueda unificar nombres del
// lado del cliente sin volver a consultar por cada uno.
router.get('/api/objetivos/alias', auth, async (req, res) => {
  try {
    const [al, objs] = await Promise.all([
      supabase.from('objetivos_alias').select('alias, objetivo_id, objetivos(nombre)')
        .then(r => r, () => ({ data: [] })),
      supabase.from('objetivos').select('id, nombre').eq('activo', true),
    ]);
    if (objs.error) throw objs.error;
    res.json({
      alias: (al.data || []).filter(a => a.objetivo_id && a.objetivos)
        .map(a => ({ alias: a.alias, objetivo_id: a.objetivo_id, nombre: a.objetivos.nombre })),
      objetivos: objs.data || [],
    });
  } catch (err) {
    console.error('alias listado:', err);
    res.status(500).json({ error: 'No pude cargar los alias' });
  }
});
 
router.get('/api/viajes/alias', auth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('objetivos_alias').select('id, alias, alias_original, objetivo_id, creado_por, objetivos(nombre)')
      .order('alias');
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: 'No pude cargar los alias (¿corriste objetivos_alias.sql?)' });
  }
});
 
router.delete('/api/viajes/alias/:id', auth, async (req, res) => {
  try {
    const { error } = await supabase.from('objetivos_alias').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'No pude borrar el alias' });
  }
});
 
router.post('/api/viajes/:id/anular', auth, async (req, res) => {
  try {
    const { error } = await supabase.from('viajes_bateas').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'Error eliminando el viaje' });
  }
});
 
// Marcar/desmarcar que ese día el camión estuvo en mantenimiento. Se carga a
// mano desde el panel: el bot no lo pregunta. Sirve para distinguir una
// jornada floja de una que se fue en el taller.
router.patch('/api/viajes/:id/mantenimiento', auth, async (req, res) => {
  try {
    const valor = (req.body || {}).mantenimiento === true;
    const { error } = await supabase.from('viajes_bateas')
      .update({ mantenimiento: valor }).eq('id', req.params.id);
    if (error) {
      // La columna se agrega con un ALTER TABLE; si todavía no está, el
      // mensaje lo dice en vez de un 500 pelado.
      if (/mantenimiento/.test(error.message || '')) {
        return res.status(422).json({ error: 'Falta la columna `mantenimiento` en viajes_bateas. Corré el ALTER TABLE.' });
      }
      throw error;
    }
    res.json({ ok: true, mantenimiento: valor });
  } catch (err) {
    console.error('viaje mantenimiento:', err);
    res.status(500).json({ error: 'No pude marcar el mantenimiento' });
  }
});
 
// ── Objetivos (para los selectores de imputación) ─────────────
router.get('/api/objetivos', auth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('objetivos').select('id, nombre').eq('activo', true).order('nombre');
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('objetivos:', err);
    res.status(500).json({ error: 'Error cargando objetivos' });
  }
});
 
// ── Reparaciones (incidencias del taller) ─────────────────────
router.get('/api/reparaciones', auth, async (req, res) => {
  try {
    let q = supabase
      .from('incidencias')
      .select('*, equipos(nombre,tipo,codigo), capataces(nombre), objetivos(nombre), mecanicos(nombre,habilidades), comentarios_incidencias(mecanico_nombre,texto,created_at), repuestos_taller(id,items,nota,estado,created_at)')
      .order('created_at', { ascending: false });
    if (req.query.estado) q = q.eq('estado', req.query.estado);
    if (req.query.prioridad) q = q.eq('prioridad', req.query.prioridad);
    const { data, error } = await q;
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('reparaciones:', err);
    res.status(500).json({ error: 'Error cargando reparaciones' });
  }
});
 
// ── Preventivo (rodados) ──────────────────────────────────────
// Mantenimiento programado por tiempo. Solo rodados: la unidad del maestro
// tiene `tipo_rodado` y cada tipo un intervalo en días (preventivo_config).
//
// DESDE EL 21-ago cada UNIDAD puede tener su propia frecuencia y esa MANDA
// sobre la del tipo; la del tipo queda como valor por defecto.
 
/* Suma días SALTEANDO sábados y domingos: "cada 40 días hábiles" son 8
   semanas de trabajo, no 40 corridos (que serían menos de 6 semanas). */
function sumarHabiles(desde, n) {
  const d = new Date(desde);
  let quedan = Math.max(0, Math.round(n));
  while (quedan > 0) {
    d.setDate(d.getDate() + 1);
    const dow = d.getDay();
    if (dow !== 0 && dow !== 6) quedan--;
  }
  return d;
}
/* Si la fecha cae fin de semana se ADELANTA al viernes: el taller no
   trabaja sábado ni domingo, y adelantar es más seguro que atrasar —
   la máquina no arranca el lunes ya vencida. */
function aDiaHabil(f) {
  const d = new Date(f);
  const dow = d.getDay();
  if (dow === 6) d.setDate(d.getDate() - 1);
  else if (dow === 0) d.setDate(d.getDate() - 2);
  return d;
}
function proximoPreventivo(ultimo, intervalo, habiles) {
  if (!ultimo || !intervalo) return null;
  const base = new Date(ultimo);
  if (isNaN(base)) return null;
  const bruto = habiles ? sumarHabiles(base, intervalo)
    : new Date(base.getTime() + intervalo * 86400000);
  return aDiaHabil(bruto);
}
// El "último service" sale de services_unidades (planillas) o de la última
// incidencia preventiva finalizada, lo que sea más nuevo.
const ROD_LABEL = { camioneta: 'Camioneta', tractor: 'Tractor', desmalezadora: 'Desmalezadora', mini_tractor: 'Mini tractor', giro_cero: 'Giro cero' };
const normUni = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
 
// Las planillas guardan la fecha como texto (dd/mm/aaaa la mayoría). Si no se
// puede leer, se usa la fecha de carga del registro.
function fechaDeService(d, createdAt) {
  const t = String((d && d.fecha_service) || '').trim();
  const m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})/);
  if (m) {
    let a = Number(m[3]); if (a < 100) a += 2000;
    const f = new Date(a, Number(m[2]) - 1, Number(m[1]));
    if (!isNaN(f)) return f;
  }
  if (t) { const f2 = new Date(t); if (!isNaN(f2)) return f2; }
  return createdAt ? new Date(createdAt) : null;
}
 
router.get('/api/reparaciones/preventivo', auth, async (req, res) => {
  try {
    const [cfgR, uniR, servR, prevR, abiertasR] = await Promise.all([
      supabase.from('preventivo_config').select('*'),
      supabase.from('unidades').select('id, codigo, patente, marca_modelo, responsable, tipo_rodado, prev_pospuesto_hasta, prev_pospuesto_at, prev_intervalo_dias, prev_habiles, prev_desde, prev_mecanico_id, prev_tarea, prev_activo, mecanicos:prev_mecanico_id(nombre)')
        .eq('activo', true).not('tipo_rodado', 'is', null),
      supabase.from('services_unidades').select('data, created_at'),
      supabase.from('incidencias').select('numero_unidad, fecha_finalizado')
        .eq('tipo_mant', 'preventivo').eq('estado', 'finalizado').not('fecha_finalizado', 'is', null),
      supabase.from('incidencias')
        .select('id, numero_unidad, tipo_equipo, estado, prioridad, created_at, mecanicos(nombre)')
        .eq('tipo_mant', 'preventivo').neq('estado', 'finalizado')
        .order('created_at', { ascending: false }),
    ]);
    const cfg = {};
    (cfgR.data || []).forEach(c => { cfg[c.tipo] = c; });
 
    // Última fecha conocida por clave (código de unidad o patente, normalizados)
    const ult = {};
    const marcar = (clave, f) => {
      const k = normUni(clave);
      if (!k || !f || isNaN(f)) return;
      if (!ult[k] || f > ult[k]) ult[k] = f;
    };
    (servR.data || []).forEach(s => {
      const f = fechaDeService(s.data, s.created_at);
      marcar(s.data && s.data.unidad, f);
      marcar(s.data && s.data.patente, f);
    });
    (prevR.data || []).forEach(i => marcar(i.numero_unidad, new Date(i.fecha_finalizado)));
 
    const hoy = Date.now();
    const rodados = (uniR.data || []).map(u => {
      const c = cfg[u.tipo_rodado] || null;
      // La frecuencia de la UNIDAD manda; la del tipo es el valor por defecto
      const propio = u.prev_activo !== false && u.prev_intervalo_dias > 0 ? Number(u.prev_intervalo_dias) : null;
      const intervalo = propio || (c && c.activo !== false ? c.intervalo_dias : null);
      const habiles = propio ? u.prev_habiles !== false : false;   // el del tipo sigue siendo en corridos
      const f = ult[normUni(u.codigo)] || ult[normUni(u.patente)] || null;
      const dias = f ? Math.floor((hoy - f.getTime()) / 86400000) : null;
 
      // Próximo vencimiento: último service + intervalo. Si se reprogramó
      // (y no hubo un service posterior a la reprogramación), manda esa fecha.
      let proximo = (f && intervalo) ? new Date(f.getTime() + intervalo * 86400000) : null;
      let reprogramado = false;
      if (u.prev_pospuesto_hasta) {
        const pAt = u.prev_pospuesto_at ? new Date(u.prev_pospuesto_at) : null;
        const vigente = !f || !pAt || f <= pAt;   // sin service después de posponer
        const ph = new Date(u.prev_pospuesto_hasta);
        if (vigente && !isNaN(ph) && (!proximo || ph > proximo)) { proximo = ph; reprogramado = true; }
      }
      // Si la unidad tiene plan propio, el próximo se recalcula salteando
      // fines de semana y corriendo la fecha si cae sábado o domingo.
      if (propio) {
        const base = f || (u.prev_desde ? new Date(u.prev_desde) : null);
        const px = proximoPreventivo(base, propio, habiles);
        if (px && (!proximo || !reprogramado)) proximo = px;
      }
      const restan = proximo ? Math.ceil((proximo.getTime() - hoy) / 86400000) : null;
 
      let estado = 'sin_config';
      if (intervalo) {
        if (restan == null) estado = 'sin_service';
        else estado = restan <= 0 ? 'vencido' : restan <= intervalo * 0.25 ? 'por_vencer' : 'al_dia';
      }
      return {
        id: u.id, tipo: u.tipo_rodado, tipo_label: ROD_LABEL[u.tipo_rodado] || u.tipo_rodado,
        codigo: u.codigo, patente: u.patente, marca_modelo: u.marca_modelo,
        intervalo, ultimo: f ? f.toISOString() : null, dias, restan, reprogramado, estado,
        plan_propio: !!propio, habiles, prev_desde: u.prev_desde || null,
        prev_tarea: u.prev_tarea || null, prev_activo: u.prev_activo !== false,
        prev_mecanico_id: u.prev_mecanico_id || null,
        prev_mecanico: u.mecanicos ? u.mecanicos.nombre : null,
        proximo: proximo ? proximo.toISOString() : null,
        incidencia_abierta: (abiertasR.data || []).find(i =>
          normUni(i.numero_unidad) && (normUni(i.numero_unidad) === normUni(u.codigo) || normUni(i.numero_unidad) === normUni(u.patente))
        ) ? (abiertasR.data || []).find(i =>
          normUni(i.numero_unidad) && (normUni(i.numero_unidad) === normUni(u.codigo) || normUni(i.numero_unidad) === normUni(u.patente))
        ).estado : null,
      };
    });
    // Los planes son independientes de `unidades`: cubren cualquier máquina
    // (hidro grúas, motoguadañas), no solo los rodados del semáforo.
    let planes = [];
    try {
      const hoyD = new Date();
      const { data: pl } = await supabase.from('preventivo_planes').select('*, mecanicos(nombre)').eq('activo', true);
      planes = (pl || []).map(p => {
        const px = p.proximo ? new Date(p.proximo)
          : proximoPreventivo(p.ultimo || p.desde, p.intervalo_dias, p.habiles);
        const restan = px ? Math.ceil((px.getTime() - hoyD.getTime()) / 86400000) : null;
        return { ...p, proximo: px ? px.toISOString().slice(0, 10) : null, restan,
          estado: restan == null ? 'sin_service' : restan <= 0 ? 'vencido' : restan <= 3 ? 'por_vencer' : 'al_dia',
          mecanico: p.mecanicos ? p.mecanicos.nombre : null };
      });
    } catch (e) { /* si la tabla todavía no existe, el resto sigue andando */ }
 
    res.json({ config: cfgR.data || [], rodados, en_curso: abiertasR.data || [], planes });
  } catch (err) {
    console.error('preventivo:', err);
    res.status(500).json({ error: 'Error cargando el preventivo' });
  }
});
 
// Guardar los intervalos por tipo
// Alta / edición del plan de CUALQUIER máquina. Se identifica por equipo +
// número, igual que las incidencias, así no depende de la tabla unidades.
function normUnidadPlan(t) {
  return String(t || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/^\s*(numero|num|nro|unidad|interno|n[°ºo]|n)\s*\.?\s*/, '')
    .replace(/[^a-z0-9]/g, '') || 'sn';
}
router.post('/api/reparaciones/preventivo/plan-maquina', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const equipo = String(b.equipo || '').trim();
    if (!equipo) return res.status(422).json({ error: 'Falta el equipo' });
    const dias = Number(b.intervalo_dias);
    if (!(dias > 0)) return res.status(422).json({ error: 'La frecuencia tiene que ser mayor a cero' });
 
    const habiles = b.habiles !== false;
    const desde = b.desde || null;
    const ultimo = b.ultimo || null;
    const px = proximoPreventivo(ultimo || desde, dias, habiles);
 
    const fila = {
      equipo, unidad: String(b.unidad || '').trim() || null,
      // equipo_norm y unidad_norm son COLUMNAS reales: el índice único va
      // sobre ellas. Con un índice sobre lower(equipo) el ON CONFLICT falla.
      equipo_norm: equipo.toLowerCase().trim(),
      unidad_norm: normUnidadPlan(b.unidad),
      intervalo_dias: dias, habiles, desde, ultimo,
      proximo: px ? px.toISOString().slice(0, 10) : null,
      mecanico_id: b.mecanico_id || null,
      tarea: String(b.tarea || '').trim() || null,
      objetivo_id: b.objetivo_id || null,
      activo: b.activo !== false,
      updated_at: new Date().toISOString(),
    };
    const { data, error } = await supabase.from('preventivo_planes')
      .upsert(fila, { onConflict: 'equipo_norm,unidad_norm' }).select().single();
    if (error) throw error;
    console.log(`[preventivo] plan ${equipo} ${fila.unidad || ''}: cada ${dias} días${habiles ? ' hábiles' : ''} · próximo ${fila.proximo || '—'}`);
    res.json({ ok: true, plan: data });
  } catch (err) {
    console.error('preventivo plan-maquina:', err);
    res.status(500).json({ error: 'No pude guardar el plan: ' + (err.message || '') });
  }
});
 
// Marcar el service hecho: corre el próximo vencimiento
router.post('/api/reparaciones/preventivo/plan-maquina/:id/realizado', auth, async (req, res) => {
  try {
    const { data: p, error: e0 } = await supabase.from('preventivo_planes')
      .select('*').eq('id', req.params.id).maybeSingle();
    if (e0 || !p) return res.status(404).json({ error: 'Plan inexistente' });
    const hoy = (req.body || {}).fecha || new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' });
    const px = proximoPreventivo(hoy, p.intervalo_dias, p.habiles);
    const { data, error } = await supabase.from('preventivo_planes').update({
      ultimo: hoy, proximo: px ? px.toISOString().slice(0, 10) : null, updated_at: new Date().toISOString(),
    }).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ ok: true, plan: data });
  } catch (err) {
    console.error('preventivo realizado:', err);
    res.status(500).json({ error: 'No pude actualizar el plan' });
  }
});
 
router.delete('/api/reparaciones/preventivo/plan-maquina/:id', auth, async (req, res) => {
  try {
    const { error } = await supabase.from('preventivo_planes').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'No pude borrar el plan' });
  }
});
 
// Alta / edición del plan de preventivo de UNA unidad. La frecuencia se
// carga en días y puede contarse en hábiles (sin fines de semana).
router.post('/api/reparaciones/preventivo/plan', auth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.unidad_id) return res.status(422).json({ error: 'Falta la unidad' });
    const dias = b.intervalo_dias == null || b.intervalo_dias === '' ? null : Number(b.intervalo_dias);
    if (dias != null && !(dias > 0)) return res.status(422).json({ error: 'La frecuencia tiene que ser mayor a cero' });
 
    const patch = {
      prev_intervalo_dias: dias,
      prev_habiles: b.habiles !== false,
      prev_desde: b.desde || null,
      prev_mecanico_id: b.mecanico_id || null,
      prev_tarea: String(b.tarea || '').trim() || null,
      prev_activo: b.activo !== false,
    };
    const { data, error } = await supabase.from('unidades').update(patch).eq('id', b.unidad_id).select().single();
    if (error) throw error;
    console.log(`[preventivo] plan ${dias ? dias + (patch.prev_habiles ? ' días hábiles' : ' días corridos') : 'sin frecuencia propia'} · unidad ${data.codigo || data.patente || b.unidad_id}`);
    res.json({ ok: true, unidad: data });
  } catch (err) {
    console.error('preventivo plan:', err);
    res.status(500).json({ error: 'No pude guardar el plan: ' + (err.message || '') });
  }
});
 
// Generar la ORDEN de trabajo del preventivo. José elige el mecánico ANTES
// de crearla, así no aparece una incidencia sin dueño en el Resumen.
router.post('/api/reparaciones/preventivo/generar', auth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.unidad_id) return res.status(422).json({ error: 'Falta la unidad' });
    if (!b.mecanico_id) return res.status(422).json({ error: 'Elegí el mecánico que lo va a hacer' });
 
    const { data: u, error: e0 } = await supabase.from('unidades')
      .select('*').eq('id', b.unidad_id).maybeSingle();
    if (e0 || !u) return res.status(404).json({ error: 'Unidad inexistente' });
 
    const vence = b.vence || new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' });
    // No generar dos veces la orden del mismo vencimiento
    const { data: yaHay } = await supabase.from('incidencias')
      .select('id').eq('preventivo_unidad_id', b.unidad_id).eq('preventivo_vence', vence)
      .neq('estado', 'finalizado').maybeSingle();
    if (yaHay) return res.status(409).json({ error: 'Ese preventivo ya tiene una orden abierta' });
 
    const equipo = ROD_LABEL[u.tipo_rodado] || u.tipo_rodado || 'Equipo';
    const { data, error } = await supabase.from('incidencias').insert({
      tipo_equipo: equipo,
      numero_unidad: u.codigo || u.patente || null,
      tipo_falla: 'Preventivo',
      tipo_mant: 'preventivo',
      descripcion: u.prev_tarea || `Service preventivo programado de ${equipo} ${u.codigo || u.patente || ''}`.trim(),
      prioridad: b.prioridad || 'media',
      estado: 'pendiente',
      mecanico_id: b.mecanico_id,
      equipo_parado: false,
      preventivo_unidad_id: u.id,
      preventivo_vence: vence,
    }).select('*, mecanicos(nombre)').single();
    if (error) throw error;
    console.log(`[preventivo] orden generada: ${equipo} ${u.codigo || u.patente || ''} · vence ${vence} · ${data.mecanicos ? data.mecanicos.nombre : ''}`);
    res.json({ ok: true, incidencia: data });
  } catch (err) {
    console.error('preventivo generar:', err);
    res.status(500).json({ error: 'No pude generar la orden: ' + (err.message || '') });
  }
});
 
router.post('/api/reparaciones/preventivo/config', auth, async (req, res) => {
  try {
    const tipos = Array.isArray((req.body || {}).tipos) ? req.body.tipos : [];
    const filas = tipos
      .filter(t => ROD_LABEL[t.tipo] && Number(t.intervalo_dias) > 0)
      .map(t => ({ tipo: t.tipo, intervalo_dias: Math.round(Number(t.intervalo_dias)), activo: true }));
    if (!filas.length) return res.status(400).json({ error: 'Nada válido para guardar' });
    const { error } = await supabase.from('preventivo_config').upsert(filas, { onConflict: 'tipo' });
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('preventivo config:', err);
    res.status(500).json({ error: 'No pude guardar los intervalos' });
  }
});
 
// Dar de alta la incidencia preventiva de un rodado desde el panel
router.post('/api/reparaciones/preventivo/alta', auth, async (req, res) => {
  try {
    const unidadId = (req.body || {}).unidad_id;
    if (!unidadId) return res.status(400).json({ error: 'Falta la unidad' });
    const { data: u, error: e0 } = await supabase.from('unidades')
      .select('id, codigo, patente, tipo_rodado').eq('id', unidadId).single();
    if (e0 || !u) return res.status(404).json({ error: 'Unidad inexistente' });
    const { data: inc, error } = await supabase.from('incidencias').insert({
      capataz_id: null, objetivo_id: null, equipo_id: null, mecanico_id: null,
      prioridad: 'baja', estado: 'pendiente', equipo_parado: false,
      descripcion: 'Service preventivo programado',
      numero_unidad: u.codigo || u.patente,
      tipo_equipo: ROD_LABEL[u.tipo_rodado] || u.tipo_rodado || 'Rodado',
      tipo_falla: 'Preventivo',
      tipo_mant: 'preventivo', origen: 'panel',
    }).select('id').single();
    if (error) throw error;
    res.json({ ok: true, id: inc.id });
  } catch (err) {
    console.error('preventivo alta:', err);
    res.status(500).json({ error: 'No pude crear la incidencia: ' + (err.message || 'error') });
  }
});
 
// Marcar el preventivo como realizado hoy, sin pasar por una incidencia.
// Se registra como una planilla mínima en services_unidades (aparece en el
// historial de Services) y se limpia cualquier reprogramación pendiente.
router.post('/api/reparaciones/preventivo/realizado', auth, async (req, res) => {
  try {
    const unidadId = (req.body || {}).unidad_id;
    if (!unidadId) return res.status(400).json({ error: 'Falta la unidad' });
    const { data: u, error: e0 } = await supabase.from('unidades')
      .select('id, codigo, patente, tipo_rodado').eq('id', unidadId).single();
    if (e0 || !u) return res.status(404).json({ error: 'Unidad inexistente' });
    const hoy = new Date();
    const fecha = String(hoy.getDate()).padStart(2, '0') + '/' +
                  String(hoy.getMonth() + 1).padStart(2, '0') + '/' + hoy.getFullYear();
    const { error: e1 } = await supabase.from('services_unidades').insert({
      data: {
        fecha_service: fecha,
        unidad: u.codigo || null,
        patente: u.patente || null,
        tipo_unidad: ROD_LABEL[u.tipo_rodado] || u.tipo_rodado || null,
        tareas: [],
        observaciones: 'Preventivo marcado como realizado desde el panel',
        mecanico: 'Panel · ' + (req.usuario || ''),
      },
      mecanico_id: null,
      mecanico_nombre: 'Panel · ' + (req.usuario || ''),
    });
    if (e1) throw e1;
    await supabase.from('unidades')
      .update({ prev_pospuesto_hasta: null, prev_pospuesto_at: null }).eq('id', unidadId);
    res.json({ ok: true });
  } catch (err) {
    console.error('preventivo realizado:', err);
    res.status(500).json({ error: 'No pude registrar el service: ' + (err.message || 'error') });
  }
});
 
// Reprogramar: correr el vencimiento N días desde hoy. Queda anotado cuándo
// se pospuso; un service posterior lo pisa automáticamente.
router.post('/api/reparaciones/preventivo/reprogramar', auth, async (req, res) => {
  try {
    const unidadId = (req.body || {}).unidad_id;
    const dias = Math.round(Number((req.body || {}).dias));
    if (!unidadId) return res.status(400).json({ error: 'Falta la unidad' });
    if (!dias || dias < 1 || dias > 365) return res.status(400).json({ error: 'Los días tienen que ser entre 1 y 365' });
    const hasta = new Date(Date.now() + dias * 86400000).toISOString();
    const { error } = await supabase.from('unidades')
      .update({ prev_pospuesto_hasta: hasta, prev_pospuesto_at: new Date().toISOString() })
      .eq('id', unidadId);
    if (error) throw error;
    res.json({ ok: true, hasta });
  } catch (err) {
    console.error('preventivo reprogramar:', err);
    res.status(500).json({ error: 'No pude reprogramar: ' + (err.message || 'error') });
  }
});
 
// Alta manual de incidencia desde el panel (correctivo o preventivo),
// espejo del alta de la app pero con mecánico y prioridad a elección.
router.post('/api/reparaciones/nueva', auth, async (req, res) => {
  try {
    const d = req.body || {};
    const tipoMant = d.tipo_mant === 'preventivo' ? 'preventivo' : 'correctivo';
    const tipoEquipo = String(d.tipo_equipo || '').trim();
    const numeroUnidad = String(d.numero_unidad || '').trim();
    if (!tipoEquipo) return res.status(400).json({ error: 'Falta el tipo de equipo' });
    if (!numeroUnidad) return res.status(400).json({ error: 'Falta el número de unidad o la patente' });
    const descripcion = String(d.descripcion || '').trim() ||
      (tipoMant === 'preventivo' ? 'Service preventivo' : 'Ingreso a taller');
    const PRIOS = ['critico', 'alta', 'media', 'baja'];
    const prioridad = PRIOS.includes(d.prioridad) ? d.prioridad
      : (tipoMant === 'preventivo' ? 'baja' : 'media');
    const { data: inc, error } = await supabase.from('incidencias').insert({
      capataz_id: null, objetivo_id: d.objetivo_id || null, equipo_id: null,
      mecanico_id: d.mecanico_id || null,
      prioridad, estado: 'pendiente', equipo_parado: !!d.equipo_parado,
      descripcion, numero_unidad: numeroUnidad, tipo_equipo: tipoEquipo,
      tipo_falla: tipoMant === 'preventivo' ? 'Preventivo' : 'Ingreso taller',
      tipo_mant: tipoMant, origen: 'panel',
    }).select('id').single();
    if (error) throw error;
    res.json({ ok: true, id: inc.id });
  } catch (err) {
    console.error('reparaciones nueva:', err);
    res.status(500).json({ error: 'No pude crear la incidencia: ' + (err.message || 'error') });
  }
});
 
// ── Repuestos de taller (lo que hay que comprar para reparar) ─
// El pedido nace en la reparación (mecánico desde la app o vos desde el
// panel) y se gestiona en Compras → Repuestos.
router.post('/api/reparaciones/:id/repuestos', auth, async (req, res) => {
  try {
    // Cada repuesto se cotiza POR SEPARADO: el cable puede venir de un
    // proveedor y el reloj de otro. Por eso proveedor y precio son del ítem.
    const numPrecio = v => {
      if (v == null || v === '') return null;
      const n = Number(String(v).replace(/[^\d.,-]/g, '').replace(/\./g, '').replace(',', '.'));
      return isNaN(n) || n <= 0 ? null : n;
    };
    const items = (Array.isArray((req.body || {}).items) ? req.body.items : [])
      .map(i => ({
        descripcion: String(i.descripcion || '').trim(),
        cantidad: Number(i.cantidad) || 1,
        codigo: String(i.codigo || '').trim(),
        proveedor: String(i.proveedor || '').trim() || null,
        precio: numPrecio(i.precio),
      }))
      .filter(i => i.descripcion);
    if (!items.length) return res.status(400).json({ error: 'Cargá al menos un repuesto' });
    const { data: prev } = await supabase.from('repuestos_taller')
      .select('id, items, estado').eq('incidencia_id', req.params.id).neq('estado', 'entregado').maybeSingle();
    // Si se edita un pedido existente, conservar los tildes de "comprado" que
    // ya haya puesto compras (match por descripción)
    if (prev && Array.isArray(prev.items)) {
      const marcados = {};
      prev.items.forEach(i => { if (i.comprado) marcados[String(i.descripcion || '').toLowerCase()] = true; });
      items.forEach(i => { if (marcados[i.descripcion.toLowerCase()]) i.comprado = true; });
    }
    const bb = req.body || {};
    // Quién lo solicita: el mecánico elegido en el modal; si no eligieron,
    // queda el usuario del panel como antes.
    const solicitante = String(bb.solicitante || '').trim();
    const fila = { items, nota: String(bb.nota || '').trim() || null, pedido_por: solicitante || ('Panel · ' + (req.usuario || 'admin')) };
    if (bb.marca_modelo !== undefined) fila.marca_modelo = String(bb.marca_modelo || '').trim() || null;
    // COTIZACIÓN POR ÍTEM: el pedido pasa a 'cotizado' cuando TODOS los
    // repuestos tienen proveedor y precio. Con algunos cotizados y otros no,
    // sigue en pedido — todavía falta averiguar.
    const cotizados = items.filter(i => i.proveedor && i.precio);
    const todosCotizados = items.length > 0 && cotizados.length === items.length;
    // El total y el resumen de proveedores se guardan en los campos que ya
    // lee Compras, para no romper lo que muestra hoy.
    if (cotizados.length) {
      const total = cotizados.reduce((a, i) => a + i.precio * (Number(i.cantidad) || 1), 0);
      const provs = [...new Set(cotizados.map(i => i.proveedor))];
      fila.nota_precio = Math.round(total * 100) / 100;
      fila.nota_proveedor = provs.length === 1 ? provs[0] : provs.join(' · ');
      fila.cotizado_at = new Date().toISOString();
      fila.cotizado_por = req.usuario || 'panel';
      fila.observacion = null;
      if (todosCotizados && (!prev || ['pedido', 'en_cotizacion', 'cotizado'].includes(prev.estado))) {
        fila.estado = 'cotizado'; fila.estado_desde = new Date().toISOString();
      }
      console.log(`[repuestos] ${cotizados.length}/${items.length} cotizados · ${provs.length} proveedor${provs.length === 1 ? '' : 'es'} · total ${total}`);
    }
    let q;
    if (prev) q = supabase.from('repuestos_taller').update(fila).eq('id', prev.id).select().single();
    // También los pedidos cargados desde el panel entran al circuito:
    // nacen en 'pedido' (o directo en 'cotizado' si vino la orden de compra).
    else q = supabase.from('repuestos_taller').insert({ ...fila, incidencia_id: req.params.id, estado: fila.estado || 'pedido', estado_desde: fila.estado_desde || new Date().toISOString() }).select().single();
    const { data, error } = await q;
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('rep repuestos:', err);
    res.status(500).json({ error: 'Error guardando el pedido (¿existe la tabla repuestos_taller?)' });
  }
});
 
// Sugerencia IA de repuestos (misma lógica que en la app del mecánico)
router.post('/api/reparaciones/:id/repuestos/sugerir', auth, async (req, res) => {
  try {
    const { sugerirRepuestos } = require('./repuestos_ia');
    res.json(await sugerirRepuestos(req.params.id));
  } catch (err) {
    console.error('rep repuestos sugerir:', err);
    res.status(500).json({ error: 'No pude armar la sugerencia. Cargalo a mano.' });
  }
});
 
router.get('/api/compras/repuestos', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('repuestos_taller')
      .select('*, incidencias(id, prioridad, estado, equipo_parado, numero_unidad, tipo_equipo, created_at, equipos(nombre,tipo), objetivos(nombre), mecanicos(nombre))')
      .order('created_at', { ascending: false }).limit(300);
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('compras repuestos:', err);
    res.status(500).json({ error: 'Error cargando repuestos (¿existe la tabla repuestos_taller?)' });
  }
});
 
// ── Circuito de repuestos: acciones del REFERENTE desde el PANEL ─────────
// El Referente gestiona desde el panel (decisión 7-ago): tomar, marcar pieza
// en el proveedor y cargar la nota de pedido. Cualquier usuario del panel con
// el módulo puede operar; queda registrado con su nombre.
router.post('/api/compras/repuestos/:id/referente', auth, async (req, res) => {
  try {
    const { data: ped } = await supabase.from('repuestos_taller').select('*').eq('id', req.params.id).single();
    if (!ped) return res.status(404).json({ error: 'Pedido inexistente' });
    const b = req.body || {};
    const ahora = new Date().toISOString();
    const patch = {};
    if (b.accion === 'tomar') {
      if (ped.estado !== 'pedido') return res.status(422).json({ error: 'El pedido no está en estado "pedido".' });
      patch.estado = 'en_cotizacion'; patch.estado_desde = ahora;
      patch.referente_nombre = req.usuario || 'panel';
    } else if (b.accion === 'pieza_proveedor') {
      patch.pieza_en_proveedor = b.quitar ? null : ahora.slice(0, 10);
    } else if (b.accion === 'descripcion') {
      const items = (Array.isArray(b.items) ? b.items : [])
        .map(i => ({ descripcion: String(i.descripcion || '').trim(), cantidad: Number(i.cantidad) || 1, codigo: String(i.codigo || '').trim(), comprado: !!i.comprado }))
        .filter(i => i.descripcion);
      if (!items.length) return res.status(400).json({ error: 'Tiene que quedar al menos un repuesto' });
      patch.items = items;
      if (b.marca_modelo !== undefined) patch.marca_modelo = String(b.marca_modelo || '').trim() || null;
    } else if (b.accion === 'nota') {
      // También se puede corregir una nota ya cargada mientras no esté aprobada
      if (!['pedido', 'en_cotizacion', 'cotizado'].includes(ped.estado)) return res.status(422).json({ error: 'El pedido ya fue aprobado: no se edita la nota.' });
      const proveedor = String(b.proveedor || '').trim();
      const precio = Number(String(b.precio || '').replace(/[^\d.,]/g, '').replace(/\./g, '').replace(',', '.'));
      const plazo = String(b.plazo || '').trim();
      if (!proveedor || !precio || !plazo) return res.status(400).json({ error: 'La nota necesita proveedor, precio y plazo.' });
      patch.nota_proveedor = proveedor; patch.nota_precio = precio; patch.nota_plazo = plazo;
      patch.estado = 'cotizado'; patch.estado_desde = ahora;
      patch.cotizado_at = ahora; patch.cotizado_por = req.usuario || 'panel';
      patch.referente_nombre = ped.referente_nombre || req.usuario || 'panel';
      patch.observacion = null;
    } else {
      return res.status(400).json({ error: 'Acción desconocida' });
    }
    const { data, error } = await supabase.from('repuestos_taller')
      .update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('referente panel:', err.message);
    res.status(500).json({ error: err.message || 'No pude aplicar la acción' });
  }
});
 
// Eliminar un pedido del circuito (se confundieron, duplicado, etc.).
// Los entregados no se borran: son historial del taller.
router.delete('/api/compras/repuestos/:id', auth, async (req, res) => {
  try {
    const { data: ped } = await supabase.from('repuestos_taller').select('estado').eq('id', req.params.id).single();
    if (!ped) return res.status(404).json({ error: 'Pedido inexistente' });
    if (ped.estado === 'entregado') return res.status(422).json({ error: 'Un pedido entregado no se elimina (es historial).' });
    const { error } = await supabase.from('repuestos_taller').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('repuestos eliminar:', err.message);
    res.status(500).json({ error: 'No pude eliminar el pedido' });
  }
});
 
// ── Circuito de repuestos: APROBACIÓN (José) ─────────────────────────────
// Aprobar la nota de pedido: cotizado → a_comprar. Protegido con el mismo PIN
// de súper admin que Performance (env PERFORMANCE_PIN): los mecánicos también
// entran al panel y esta es la decisión de gastar.
// Sin PIN (decisión 7-ago): aprueba cualquier usuario del panel con el módulo,
// y queda registrado con su nombre en aprobado_por.
router.post('/api/compras/repuestos/:id/aprobar', auth, async (req, res) => {
  try {
    const { data: ped } = await supabase.from('repuestos_taller').select('estado').eq('id', req.params.id).single();
    if (!ped) return res.status(404).json({ error: 'Pedido inexistente' });
    // Se aprueba desde cualquier estado previo a la compra (decisión 04-sep:
    // se elimina el paso de cotización del referente). La aprobación dice
    // "sí, hace falta comprar esto"; el precio lo consigue quien compra.
    if (!['pedido', 'en_cotizacion', 'cotizado'].includes(ped.estado)) {
      return res.status(422).json({ error: 'Este pedido ya fue aprobado o comprado.' });
    }
    const ahora = new Date().toISOString();
    const { data, error } = await supabase.from('repuestos_taller')
      .update({ estado: 'a_comprar', estado_desde: ahora, aprobado_at: ahora, aprobado_por: req.usuario || 'panel' })
      .eq('id', req.params.id).select('*, incidencias(id, numero_unidad, tipo_equipo, tipo_falla, objetivos(nombre))').single();
    if (error) throw error;
 
    // La aprobación ES la orden de compra: ya hay proveedor, precio, ítems y
    // la imputación de la reparación. Se genera sola para que nadie la
    // cargue dos veces. Best-effort: si la tabla de órdenes no existe todavía
    // la aprobación no se frena, pero queda avisado en la respuesta.
    let orden = null, orden_error = null;
    try {
      const [cc, unis] = await Promise.all([centrosDeCosto(), unidadesTextoCompras()]);
      const datos = ORD.ordenDesdeRepuesto(data, data.incidencias || {}, cc, unis);
      const r = await crearOrden(datos, req.usuario);
      orden = r.orden;
      await supabase.from('repuestos_taller').update({ orden_compra_id: orden.id, orden_compra_numero: orden.numero }).eq('id', req.params.id)
        .then(() => {}, () => {});   // columnas opcionales: si no existen, sigue
    } catch (e) {
      orden_error = e.message;
      console.error('[ordenes] no pude crear la orden del repuesto', req.params.id, e.message);
    }
    res.json({ ...data, orden_compra: orden, orden_error });
  } catch (err) {
    console.error('repuestos aprobar:', err.message);
    res.status(500).json({ error: err.message || 'No pude aprobar' });
  }
});
 
// Observar: devuelve el pedido al Referente con un comentario (→ en_cotizacion).
router.post('/api/compras/repuestos/:id/observar', auth, async (req, res) => {
  try {
    const comentario = String((req.body || {}).comentario || '').trim();
    if (!comentario) return res.status(400).json({ error: 'Escribí qué hay que revisar' });
    const { data: ped } = await supabase.from('repuestos_taller').select('estado').eq('id', req.params.id).single();
    if (!ped) return res.status(404).json({ error: 'Pedido inexistente' });
    if (ped.estado !== 'cotizado') return res.status(422).json({ error: 'Solo se observan pedidos cotizados.' });
    const { data, error } = await supabase.from('repuestos_taller')
      .update({ estado: 'en_cotizacion', estado_desde: new Date().toISOString(), observacion: comentario + ' — ' + (req.usuario || 'panel') })
      .eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('repuestos observar:', err.message);
    res.status(500).json({ error: 'No pude devolver el pedido' });
  }
});
 
// Foto del pedido o adjunto de la nota, para el panel (URL firmada 1 hora)
router.get('/api/compras/repuestos/:id/archivo', auth, async (req, res) => {
  try {
    const { data: ped } = await supabase.from('repuestos_taller')
      .select('foto_ruta, nota_adjunto').eq('id', req.params.id).single();
    const ruta = req.query.tipo === 'adjunto' ? (ped && ped.nota_adjunto) : (ped && ped.foto_ruta);
    if (!ruta) return res.status(404).json({ error: 'Sin archivo' });
    const { data, error } = await supabase.storage.from('repuestos').createSignedUrl(ruta, 3600);
    if (error) throw error;
    res.json({ url: data.signedUrl });
  } catch (err) {
    res.status(500).json({ error: 'No pude generar el enlace' });
  }
});
 
// Marcar UN ítem como comprado / pendiente (compra parcial). El pedido pasa a
// "comprado" recién cuando todos los ítems están tildados; si falta alguno,
// sigue pendiente en "a_comprar".
router.post('/api/compras/repuestos/:id/item', auth, async (req, res) => {
  try {
    const idx = Number((req.body || {}).index);
    const comprado = !!(req.body || {}).comprado;
    const { data: ped } = await supabase.from('repuestos_taller')
      .select('items, estado').eq('id', req.params.id).single();
    if (!ped) return res.status(404).json({ error: 'Pedido inexistente' });
    const items = Array.isArray(ped.items) ? ped.items : [];
    if (!items[idx]) return res.status(400).json({ error: 'Ítem inválido' });
    items[idx] = { ...items[idx], comprado };
    const todos = items.length && items.every(i => i.comprado);
    const patch = { items, estado: ped.estado === 'entregado' ? 'entregado' : (todos ? 'comprado' : 'a_comprar') };
    if (todos && ped.estado !== 'entregado') patch.comprado_at = new Date().toISOString();
    const { data, error } = await supabase.from('repuestos_taller')
      .update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('repuestos item:', err);
    res.status(500).json({ error: 'Error actualizando el ítem' });
  }
});
 
router.post('/api/compras/repuestos/:id/estado', auth, async (req, res) => {
  try {
    const estado = String((req.body || {}).estado || '');
    if (!['a_comprar', 'comprado', 'entregado'].includes(estado)) return res.status(400).json({ error: 'Estado inválido' });
    const patch = { estado };
    let infoOrden = null;
    if (estado === 'comprado') {
      // Marcar todo comprado de una: tildar todos los ítems
      const { data: ped } = await supabase.from('repuestos_taller')
        .select('items, orden_compra_id, nota_precio').eq('id', req.params.id).single();
      if (ped) patch.items = (Array.isArray(ped.items) ? ped.items : []).map(i => ({ ...i, comprado: true }));
      patch.comprado_at = new Date().toISOString();
      // El precio se conoce recién acá (decisión 04-sep: se aprueba sin
      // precio y lo consigue quien compra). Si viene, se guarda y se
      // completa la orden de compra, que hasta ahora estaba sin cotización.
      const b = req.body || {};
      const precio = Number(String(b.precio || '').replace(/[^\d.,]/g, '').replace(/\./g, '').replace(',', '.'));
      const proveedor = String(b.proveedor || '').trim();
      if (precio) patch.nota_precio = precio;
      if (proveedor) patch.nota_proveedor = proveedor;
      if (precio || proveedor) { patch.cotizado_at = new Date().toISOString(); patch.cotizado_por = req.usuario || 'panel'; }
      if (ped && ped.orden_compra_id && (precio || proveedor)) {
        try {
          const { data: oc } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', ped.orden_compra_id).single();
          if (oc && oc.estado !== 'facturada' && oc.estado !== 'anulada') {
            const items = ((oc.data || {}).items || []).map(i => ({ ...i, precio: i.precio }));
            const total = precio || Number(oc.total_estimado) || 0;
            const tramo = ORD.tramoDeMonto(total);
            const d2 = { ...(oc.data || {}), items, tramo, sin_cotizacion: !total,
              precio_cargado_al_comprar: !!precio, precio_cargado_por: req.usuario || null,
              precio_cargado_at: new Date().toISOString() };
            await supabaseCompras.from('ordenes_compra')
              .update({ total_estimado: total, proveedor: proveedor || oc.proveedor, data: d2, estado: 'abierta' })
              .eq('id', oc.id);
            infoOrden = { numero: oc.numero, total, tramo };
          }
        } catch (e) { console.error('[ordenes] no pude completar la orden al comprar', e.message); }
      }
    }
    if (estado === 'entregado') patch.entregado_at = new Date().toISOString();
    const { data, error } = await supabase.from('repuestos_taller')
      .update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json({ ...data, orden: infoOrden });
  } catch (err) {
    console.error('repuestos estado:', err);
    res.status(500).json({ error: 'Error actualizando el pedido' });
  }
});
 
// ══════════════════════════════════════════════════════════════
// ABASTECIMIENTO (13-dic-2026)
// Un solo lugar para el que compra: repuestos del taller + insumos de los
// capataces. Reemplaza a Compras → Repuestos. Sin aprobación y sin orden de
// compra automática: el pedido del mecánico es el pedido de compra, y al
// marcarlo comprado se cargan proveedor y total del ticket (obligatorios:
// es lo único que permite saber cuánto se gasta por unidad).
// ══════════════════════════════════════════════════════════════
const SEL_REPUESTO_ABA = '*, incidencias(id, prioridad, estado, equipo_parado, numero_unidad, tipo_equipo, tipo_falla, created_at, equipos(nombre,tipo), objetivos(nombre), mecanicos(nombre))';

router.get('/api/abastecimiento', auth, async (req, res) => {
  try {
    const [rep, ins, reglas] = await Promise.all([
      supabase.from('repuestos_taller').select(SEL_REPUESTO_ABA).order('created_at', { ascending: false }).limit(400),
      supabase.from('pedidos_insumos')
        .select('*, pedidos_insumos_items(*), capataces(nombre), objetivos(nombre)')
        .not('estado', 'in', '(entregado,cancelado)').order('created_at', { ascending: false }),
      PAN.cargarReglas(supabase),
    ]);
    if (rep.error) throw rep.error;
    // Si Insumos falla, los repuestos se muestran igual (y al revés no aplica:
    // sin repuestos no hay pantalla).
    const hoy = PAN.hoyCba();
    const pedidos = ins.error ? [] : (ins.data || []).map(p => PAN.anotarPedido(p, reglas, hoy));
    const repuestos = rep.data || [];
    const proveedores = [...new Set(repuestos.flatMap(r => String(r.nota_proveedor || '').split(' · '))
      .map(x => x.trim()).filter(Boolean))].sort((a, b) => a.localeCompare(b));
    res.json({ repuestos, insumos: ABA.listaInsumos(pedidos), insumos_error: ins.error ? 'No pude cargar los insumos' : null, proveedores });
  } catch (err) {
    console.error('abastecimiento:', err.message || err);
    res.status(500).json({ error: 'Error cargando Abastecimiento' });
  }
});

// Marcar comprado (o corregir proveedor/total de uno ya comprado).
router.post('/api/abastecimiento/repuestos/:id/comprado', auth, async (req, res) => {
  try {
    const { data: ped } = await supabase.from('repuestos_taller').select('*').eq('id', req.params.id).maybeSingle();
    if (!ped) return res.status(404).json({ error: 'Pedido inexistente' });
    const r = ABA.aplicarCompra(ped, req.body || {}, req.usuario);
    if (r.error) return res.status(400).json({ error: r.error });
    const { data, error } = await supabase.from('repuestos_taller')
      .update(r.patch).eq('id', req.params.id).select(SEL_REPUESTO_ABA).single();
    if (error) throw error;
    // Pedidos viejos que ya tenían orden de compra: se le completa el monto
    // para que no quede "sin cotización". Los nuevos no tienen orden.
    if (ped.orden_compra_id) {
      try {
        const { data: oc } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', ped.orden_compra_id).single();
        if (oc && oc.estado !== 'facturada' && oc.estado !== 'anulada') {
          const total = Number(r.patch.nota_precio) || Number(oc.total_estimado) || 0;
          const d2 = { ...(oc.data || {}), tramo: ORD.tramoDeMonto(total), sin_cotizacion: !total,
            precio_cargado_al_comprar: true, precio_cargado_por: req.usuario || null, precio_cargado_at: new Date().toISOString() };
          await supabaseCompras.from('ordenes_compra')
            .update({ total_estimado: total, proveedor: r.patch.nota_proveedor || oc.proveedor, data: d2 }).eq('id', oc.id);
        }
      } catch (e) { console.error('[abastecimiento] no pude completar la orden vieja', e.message); }
    }
    console.log(`[abastecimiento] ${r.correccion ? 'corrección' : 'comprado'} · ${req.usuario || 'panel'} · ${r.patch.nota_proveedor} · $${r.patch.nota_precio}${r.faltan ? ' · faltan ' + r.faltan : ''}`);
    res.json({ pedido: data, completo: !!r.completo, faltan: r.faltan || 0, correccion: !!r.correccion });
  } catch (err) {
    console.error('abastecimiento comprado:', err.message || err);
    res.status(500).json({ error: 'No pude guardar la compra' });
  }
});

router.post('/api/abastecimiento/repuestos/:id/entregado', auth, async (req, res) => {
  try {
    const { data: ped } = await supabase.from('repuestos_taller').select('estado').eq('id', req.params.id).maybeSingle();
    if (!ped) return res.status(404).json({ error: 'Pedido inexistente' });
    if (ped.estado === 'entregado') return res.status(422).json({ error: 'Ya estaba entregado.' });
    if (ped.estado !== 'comprado') return res.status(422).json({ error: 'Primero marcalo comprado: todavía falta algún repuesto.' });
    const ahora = new Date().toISOString();
    const { data, error } = await supabase.from('repuestos_taller')
      .update({ estado: 'entregado', estado_desde: ahora, entregado_at: ahora })
      .eq('id', req.params.id).select(SEL_REPUESTO_ABA).single();
    if (error) throw error;
    res.json({ pedido: data });
  } catch (err) {
    console.error('abastecimiento entregado:', err.message || err);
    res.status(500).json({ error: 'No pude marcarlo entregado' });
  }
});

// ── "Llegó": ingresos de mercadería con foto del remito (recepcion.js) ──
router.get('/api/abastecimiento/ingresos', auth, async (req, res) => {
  try { res.json(await REC.listar()); }
  catch (err) {
    console.error('abastecimiento ingresos:', err.message || err);
    res.status(500).json({ error: 'No pude cargar los ingresos (¿corriste el SQL de abastecimiento_ingresos?)' });
  }
});
router.post('/api/abastecimiento/ingresos/leer', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const r = await REC.leerYProponer(b.fileData, b.fileType, req.usuario);
    if (r.error) return res.status(400).json({ error: r.error });
    res.json(r);
  } catch (err) {
    console.error('abastecimiento leer:', err.message || err);
    res.status(500).json({ error: 'No pude procesar el archivo. Probá de nuevo.' });
  }
});
router.post('/api/abastecimiento/ingresos', auth, async (req, res) => {
  try {
    const r = await REC.confirmar(req.body || {}, req.usuario, 'panel');
    if (r.error) return res.status(r.status || 400).json({ error: r.error });
    res.json(r.resultado);
  } catch (err) {
    console.error('abastecimiento confirmar ingreso:', err.message || err);
    res.status(500).json({ error: err.message || 'No pude guardar el ingreso' });
  }
});
router.get('/api/abastecimiento/ingresos/:id/foto', auth, async (req, res) => {
  try {
    const url = await REC.urlFoto(req.params.id);
    if (!url) return res.status(404).json({ error: 'Ese ingreso no tiene foto' });
    res.json({ url });
  } catch (err) { res.status(500).json({ error: 'No pude generar el enlace' }); }
});

// Eliminar un pedido cargado por error o duplicado. Lo entregado es historial.
router.delete('/api/abastecimiento/repuestos/:id', auth, async (req, res) => {
  try {
    const { data: ped } = await supabase.from('repuestos_taller').select('estado').eq('id', req.params.id).maybeSingle();
    if (!ped) return res.status(404).json({ error: 'Pedido inexistente' });
    if (ped.estado === 'entregado' || ped.estado === 'comprado') return res.status(422).json({ error: 'Un pedido ya comprado no se elimina (es historial de gasto).' });
    const { error } = await supabase.from('repuestos_taller').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('abastecimiento eliminar:', err.message || err);
    res.status(500).json({ error: 'No pude eliminar el pedido' });
  }
});

// Agregar una observación desde el panel (queda en el mismo hilo que las del
// mecánico y viaja en el próximo aviso de estado al capataz)
router.post('/api/reparaciones/:id/comentario', auth, async (req, res) => {
  try {
    const texto = String((req.body || {}).texto || '').trim();
    if (!texto) return res.status(400).json({ error: 'Falta el texto' });
    const { data, error } = await supabase.from('comentarios_incidencias')
      .insert({ incidencia_id: req.params.id, mecanico_nombre: 'Panel · ' + (req.usuario || 'admin'), texto })
      .select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('rep comentario panel:', err);
    res.status(500).json({ error: 'Error guardando la observación' });
  }
});
 
// Planillas de service cargadas desde la app del mecánico (foto + IA)
router.get('/api/services', auth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('services_unidades').select('*')
      .order('created_at', { ascending: false }).limit(500);
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('services:', err);
    res.status(500).json({ error: 'Error cargando services' });
  }
});
 
// Cambiar a qué mecánico se le atribuye un service. Las planillas llegan en
// papel y muchas veces las carga uno solo para todo el taller, así que desde
// el panel se corrige a quién le corresponde el punto.
router.patch('/api/services/:id/mecanico', auth, async (req, res) => {
  try {
    const id = String((req.body || {}).mecanico_id || '') || null;
    const { data: sv, error: eS } = await supabase
      .from('services_unidades').select('id, data, mecanico_nombre')
      .eq('id', req.params.id).maybeSingle();
    if (eS) throw eS;
    if (!sv) return res.status(404).json({ error: 'No encontr\u00e9 ese service' });
 
    let fila = { mecanico_id: null, mecanico_nombre: null };
    if (id) {
      const { data: m } = await supabase.from('mecanicos')
        .select('id, nombre').eq('id', id).maybeSingle();
      if (!m) return res.status(422).json({ error: 'Ese mec\u00e1nico no existe' });
      fila = { mecanico_id: m.id, mecanico_nombre: m.nombre };
    }
    const { error } = await supabase.from('services_unidades')
      .update(fila).eq('id', sv.id);
    if (error) throw error;
 
    const d = sv.data || {};
    console.log(`[services] ${sv.id} (${d.unidad || d.patente || 's/unidad'}) reasignado: ` +
      `${sv.mecanico_nombre || '\u2014'} \u2192 ${fila.mecanico_nombre || '(sin asignar)'} \u00b7 por ${req.usuario || '?'}`);
    res.json({ ok: true, mecanico_nombre: fila.mecanico_nombre });
  } catch (err) {
    console.error('reasignar service:', err);
    res.status(500).json({ error: 'No pude cambiar el mec\u00e1nico' });
  }
});
 
// Borrar una planilla de service. Se cargan por foto + IA desde la app, así
// que una mal leída o repetida tenía que quedar para siempre. Queda el log
// con quién la borró y de qué unidad era.
router.delete('/api/services/:id', auth, async (req, res) => {
  try {
    const { data: sv, error: eS } = await supabase
      .from('services_unidades').select('id, data, mecanico_nombre')
      .eq('id', req.params.id).maybeSingle();
    if (eS) throw eS;
    if (!sv) return res.status(404).json({ error: 'No encontré ese service' });
 
    const { error: eD } = await supabase
      .from('services_unidades').delete().eq('id', sv.id);
    if (eD) throw eD;
 
    const d = sv.data || {};
    console.log(`[services] planilla ${sv.id} borrada · ${d.unidad || d.patente || 's/unidad'} · ` +
      `${d.fecha_service || 's/fecha'} · cargada por ${sv.mecanico_nombre || d.mecanico || '?'} · por ${req.usuario || '?'}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('borrar service:', err);
    res.status(500).json({ error: 'No pude borrar el service' });
  }
});
 
// PIN de súper admin para la vista Performance (ranking del bono). Los
// mecánicos SÍ entran al panel, así que ocultar el botón no alcanza: la vista
// exige además este PIN, que vive en la env PERFORMANCE_PIN de Railway (fuera
// del código y de la DB). Sin la env seteada, alcanza con ser admin (fail-open
// avisado). Rate limit reusado del login para que no se pueda adivinar.
// ── Puntaje analizado de una reparación ───────────────────────
// Reemplaza la tabla fija de pesos: mira criticidad, falla, lo que el
// mecánico dijo que hizo y los repuestos, y estima HORAS de mano de obra.
// 1 punto ≈ 1 hora. Sin temperature ni prefill (familia 5 los rechaza).
const PUNTOS_MIN = 1, PUNTOS_MAX = 12;
 
async function analizarPuntaje(id) {
  const { data: inc, error } = await supabase.from('incidencias')
    .select('id, tipo_equipo, numero_unidad, tipo_falla, descripcion, prioridad, equipo_parado, tipo_mant, created_at, fecha_finalizado, comentarios_incidencias(mecanico_nombre,texto), repuestos_taller(items,estado), equipos(nombre)')
    .eq('id', id).maybeSingle();
  if (error) throw error;
  if (!inc) throw new Error('no encontré la incidencia');
 
  const coms = (inc.comentarios_incidencias || [])
    .map(c => `- ${c.mecanico_nombre || '?'}: ${c.texto}`).join('\n') || '(sin comentarios del taller)';
  const reps = (inc.repuestos_taller || [])
    .map(r => (Array.isArray(r.items) ? r.items : []).map(i => i.descripcion || i.nombre || '').filter(Boolean).join(', '))
    .filter(Boolean).join(' · ') || '(sin repuestos registrados)';
 
  const prompt = `Sos el jefe de un taller de maquinaria de espacios verdes en Córdoba,
Argentina. Trabajan con motoguadañas, motosierras, extensibles (pértigas),
sopladoras (todas motor 2 tiempos), cortadoras y planas, giro cero y mini
tractores, y vehículos (camionetas, camiones, hidrogrúas, tractores).
 
Tenés que estimar cuántas HORAS DE MANO DE OBRA de mecánico llevó esta
reparación. No cuentes días de espera de repuestos ni la máquina parada en el
taller: solo el tiempo con las manos en el fierro.
 
REPARACIÓN
- Equipo: ${inc.tipo_equipo || (inc.equipos ? inc.equipos.nombre : '?')} N° ${inc.numero_unidad || '?'}
- Prioridad asignada: ${inc.prioridad || 'sin definir'}${inc.equipo_parado ? ' · LA MÁQUINA ESTABA PARADA (no podía trabajar)' : ''}
- Tipo: ${inc.tipo_mant || 'correctivo'}
- Falla declarada: ${inc.tipo_falla || 'sin especificar'}
- Descripción del capataz: ${inc.descripcion || '(sin descripción)'}
- Qué hizo el taller: ${coms}
- Repuestos pedidos: ${reps}
 
CÓMO ESTIMAR
- Guía de referencia: en 2 tiempos chicas, una bujía, una piola o una tanza es
  15-30 min; una carburación o un embrague, 1-2 h; un pistón o motor completo,
  3-4 h. En giro cero o mini tractor, una correa o cuchillas es 1-2 h y una
  hidráulica o transmisión es una jornada entera (6-8 h). En vehículos, un
  service es 2-4 h y frenos o eléctrico complejo, 3-6 h.
- Los COMENTARIOS DEL TALLER y los REPUESTOS mandan sobre la falla declarada:
  es lo que realmente se hizo. Si dicen poco, guiate por la falla y bajá la
  confianza.
- Una prioridad crítica o una máquina parada suele implicar trabajo a
  contrarreloj: podés sumar hasta un 30% por eso, no más.
- Si no hay casi información, estimá lo típico para ese equipo y esa falla y
  poné confianza "baja".
 
Devolvé SOLO un objeto JSON, sin texto antes ni después y sin markdown:
{"horas": number, "confianza":"alta"|"media"|"baja", "motivo":"una frase corta en criollo explicando de dónde sale la estimación"}`;
 
  // Primero el modelo rápido (3-6s en vez de 10-20s). Solo si no sirve se
  // reintenta con el grande: en un lote de 40 la diferencia son minutos.
  const pedir = async modelo => {
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({ model: modelo, max_tokens: 400, messages: [{ role: 'user', content: prompt }] }),
    });
    if (!resp.ok) throw new Error(`API Claude ${resp.status}: ${(await resp.text()).slice(0, 200)}`);
    const data = await resp.json();
    const crudo = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('')
      .replace(/```json/gi, '').replace(/```/g, '').trim();
    try { return JSON.parse(crudo); } catch (e) {
      const a = crudo.indexOf('{'), b = crudo.lastIndexOf('}');
      if (a >= 0 && b > a) { try { return JSON.parse(crudo.slice(a, b + 1)); } catch (e2) { /* nada */ } }
    }
    return null;
  };
  let parsed = null, ultimo = null;
  for (const modelo of [MODEL_FACTURAS_RAPIDO, MODEL_FACTURAS]) {
    try { parsed = await pedir(modelo); } catch (e) { ultimo = e; parsed = null; }
    if (parsed && parsed.horas != null) break;
  }
  if (!parsed || parsed.horas == null) throw new Error(ultimo ? ultimo.message : 'la IA no devolvió una estimación legible');
 
  const horas = Number(parsed.horas) || 0;
  const puntos = Math.min(PUNTOS_MAX, Math.max(PUNTOS_MIN, Math.round(horas)));
  const patch = {
    puntos_ia: puntos,
    puntos_ia_horas: horas,
    puntos_ia_motivo: String(parsed.motivo || '').slice(0, 400),
    puntos_ia_confianza: parsed.confianza || 'media',
    puntos_ia_at: new Date().toISOString(),
  };
  const { error: eU } = await supabase.from('incidencias').update(patch).eq('id', id);
  if (eU) throw eU;
  console.log(`[puntaje] ${inc.tipo_equipo || '?'} ${inc.numero_unidad || ''} → ${horas}h = ${puntos} pts (${patch.puntos_ia_confianza})`);
  return patch;
}
 
// Analizar una sola (botón del ranking)
router.post('/api/reparaciones/:id/puntaje', auth, async (req, res) => {
  try { res.json(await analizarPuntaje(req.params.id)); }
  catch (err) {
    console.error('puntaje:', err);
    res.status(500).json({ error: 'No pude analizar: ' + (err.message || err) });
  }
});
 
// Corrección a mano: si José carga un valor, ese manda sobre el de la IA.
router.post('/api/reparaciones/:id/puntaje-manual', auth, async (req, res) => {
  try {
    const v = req.body && req.body.puntos;
    // Motivo obligatorio al corregir (protocolo de premio, 03-dic): queda
    // guardado con quién corrigió y se muestra al lado del puntaje.
    const motivo = String((req.body && req.body.motivo) || '').trim().slice(0, 300);
    const borra = (v === null || v === '' || v === undefined);
    if (!borra && !motivo) return res.status(400).json({ error: 'Escribí el motivo de la corrección' });
    const patch = borra
      ? { puntos_manual: null, puntos_manual_por: null, puntos_manual_motivo: null }
      : { puntos_manual: Math.min(PUNTOS_MAX, Math.max(0, Number(v) || 0)), puntos_manual_por: req.usuario || null,
          puntos_manual_motivo: motivo };
    const { error } = await supabase.from('incidencias').update(patch).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true, puntos_manual: patch.puntos_manual });
  } catch (err) {
    res.status(500).json({ error: /puntos_manual_motivo/.test(String(err && err.message))
      ? 'Falta la columna del motivo: corré puntaje_motivo.sql en la base del bot'
      : 'No pude guardar el puntaje' });
  }
});
 
// Recalcular el mes: analiza las finalizadas que todavía no tienen puntaje.
// De a una y con tope, para no dispararle 70 llamadas juntas a la API.
router.post('/api/reparaciones/puntaje-lote', auth, async (req, res) => {
  try {
    const desde = String((req.body && req.body.desde) || '').slice(0, 10);
    const forzar = !!(req.body && req.body.forzar);
    let q = supabase.from('incidencias').select('id')
      .eq('estado', 'finalizado').not('fecha_finalizado', 'is', null)
      .order('fecha_finalizado', { ascending: false }).limit(40);
    if (desde) q = q.gte('fecha_finalizado', desde);
    if (!forzar) q = q.is('puntos_ia', null);
    const { data, error } = await q;
    if (error) throw error;
 
    // De a 5 en paralelo: 40 incidencias pasan de ~5 min a menos de 1.
    // Más concurrencia que esto empieza a comerse el rate limit de la API.
    const CONCURRENCIA = 5;
    let ok = 0, fallaron = 0, ultimoError = null;
    const pendientes = (data || []).slice();
    const t0 = Date.now();
    while (pendientes.length) {
      const tanda = pendientes.splice(0, CONCURRENCIA);
      await Promise.all(tanda.map(async r => {
        try { await analizarPuntaje(r.id); ok++; }
        catch (e) { fallaron++; ultimoError = e.message || String(e); }
      }));
    }
    console.log(`[puntaje] lote de ${ok + fallaron} en ${Math.round((Date.now() - t0) / 1000)}s`);
    res.json({ analizadas: ok, fallaron, pendientes: Math.max(0, (data || []).length - ok - fallaron), error: ultimoError });
  } catch (err) {
    console.error('puntaje-lote:', err);
    res.status(500).json({ error: 'No pude recalcular: ' + (err.message || err) });
  }
});
 
// Análisis IA de un rebote: ¿la vuelta es atribuible al arreglo anterior?
// Devuelve una SUGERENCIA con motivo — la decisión final la toma el usuario
// con el botón "No atribuir". Sin temperature: los modelos de la familia 5
// no lo aceptan y acá tampoco hace falta.
router.post('/api/reparaciones/rebote-analisis', auth, async (req, res) => {
  try {
    const { base_id, vuelta_id } = req.body || {};
    if (!base_id || !vuelta_id) return res.status(422).json({ error: 'Faltan las incidencias' });
 
    const traer = async id => {
      const { data, error } = await supabase.from('incidencias')
        .select('id, tipo_equipo, numero_unidad, tipo_falla, descripcion, created_at, fecha_finalizado, equipo_parado, comentarios_incidencias(mecanico_nombre,texto,created_at), repuestos_taller(items,estado), mecanicos(nombre)')
        .eq('id', id).maybeSingle();
      if (error) throw error;
      return data;
    };
    const [base, vuelta] = await Promise.all([traer(base_id), traer(vuelta_id)]);
    if (!base || !vuelta) return res.status(404).json({ error: 'No encontré alguna de las incidencias' });
 
    const arm = (inc, rol) => {
      const coms = (inc.comentarios_incidencias || [])
        .map(c => `- ${c.mecanico_nombre || '?'}: ${c.texto}`).join('\n') || '(sin comentarios)';
      const reps = (inc.repuestos_taller || [])
        .map(r => (Array.isArray(r.items) ? r.items : []).map(i => i.descripcion || i.nombre || '').filter(Boolean).join(', '))
        .filter(Boolean).join(' · ') || '(sin repuestos registrados)';
      return `${rol}:
- Equipo: ${inc.tipo_equipo || '?'} N° ${inc.numero_unidad || '?'}
- Falla declarada al entrar: ${inc.tipo_falla || 'sin especificar'}
- Descripción: ${inc.descripcion || '(sin descripción)'}
- Comentarios del taller (lo que se hizo): ${coms}
- Repuestos pedidos: ${reps}
- Mecánico: ${inc.mecanicos ? inc.mecanicos.nombre : 'sin asignar'}`;
    };
 
    const dias = Math.round((new Date(vuelta.created_at) - new Date(base.fecha_finalizado)) / 86400000);
    const prompt = `Sos el jefe de un taller de maquinaria de espacios verdes (motoguadañas,
motosierras, extensibles, sopladoras, tractores). Una máquina volvió al taller
${dias} día(s) después de una reparación y hay que decidir si la vuelta es
ATRIBUIBLE al arreglo anterior (misma causa, arreglo que no duró) o si es un
problema NUEVO/independiente (otra pieza, rotura de uso, mal uso en obra).
 
${arm(base, 'REPARACIÓN ANTERIOR (finalizada)')}
 
${arm(vuelta, 'VUELTA AL TALLER (nueva incidencia)')}
 
Criterio técnico: pensá si lo que se hizo y los repuestos de la primera
reparación tienen relación causal con lo que presenta la vuelta. Un carburador
regulado que vuelve porque no arranca puede ser lo mismo; un trinquete
cambiado que vuelve con el pistón fundido es otra cosa.
 
Devolvé SOLO un objeto JSON, sin texto antes ni después:
{"atribuible":"si"|"no"|"dudoso","confianza":"alta"|"media"|"baja","motivo":"una o dos frases en criollo, concretas"}`;
 
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: { 'x-api-key': process.env.ANTHROPIC_API_KEY, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
      body: JSON.stringify({
        model: MODEL_FACTURAS,
        max_tokens: 400,
        // SIN prefill assistant: los modelos de la familia 5 lo rechazan
        // ("does not support assistant message prefill"). El JSON se pesca
        // del texto con el recorte primera/última llave.
        messages: [{ role: 'user', content: prompt }],
      }),
    });
    if (!resp.ok) {
      const det = await resp.text();
      throw new Error(`API Claude ${resp.status}: ${det.slice(0, 200)}`);
    }
    const data = await resp.json();
    const crudo = (data.content || []).filter(b => b.type === 'text').map(b => b.text).join('')
      .replace(/```json/gi, '').replace(/```/g, '').trim();
    let parsed = null;
    try { parsed = JSON.parse(crudo); } catch (e) {
      const a = crudo.indexOf('{'), b = crudo.lastIndexOf('}');
      if (a >= 0 && b > a) { try { parsed = JSON.parse(crudo.slice(a, b + 1)); } catch (e2) { /* nada */ } }
    }
    if (!parsed || !parsed.atribuible) throw new Error('la IA no devolvió un dictamen legible');
 
    console.log(`[perf] análisis rebote ${base_id}→${vuelta_id}: ${parsed.atribuible} (${parsed.confianza || '?'})`);
    res.json({ atribuible: parsed.atribuible, confianza: parsed.confianza || 'media', motivo: parsed.motivo || '' });
  } catch (err) {
    console.error('rebote-analisis:', err);
    res.status(500).json({ error: 'No pude analizar: ' + (err.message || err) });
  }
});
 
// Marcar/desmarcar la incidencia de una vuelta como "no atribuible" al
// arreglo anterior (volvió por otra falla). Afecta solo la calidad del bono.
router.post('/api/reparaciones/:id/rebote', auth, async (req, res) => {
  try {
    const descartar = !!(req.body && req.body.descartar);
    const motivo = String((req.body && req.body.motivo) || '').trim();
    const patch = descartar
      ? { rebote_descartado: true, rebote_motivo: motivo || null,
          rebote_descartado_por: req.usuario || null, rebote_descartado_at: new Date().toISOString() }
      : { rebote_descartado: false, rebote_motivo: null,
          rebote_descartado_por: null, rebote_descartado_at: null };
    const { error } = await supabase.from('incidencias').update(patch).eq('id', req.params.id);
    if (error) throw error;
    console.log(`[perf] rebote ${descartar ? 'descartado' : 'restaurado'} · incidencia ${req.params.id} · por ${req.usuario || '?'}` +
      (motivo ? ` · "${motivo}"` : ''));
    res.json({ ok: true });
  } catch (err) {
    console.error('rebote descartar:', err);
    res.status(500).json({ error: 'No pude guardar (¿corriste rebotes_descarte.sql?)' });
  }
});
 
router.post('/api/reparaciones/performance-pin', auth, async (req, res) => {
  const envPin = String(process.env.PERFORMANCE_PIN || '').trim();
  if (!envPin) return res.json({ ok: true, sin_pin: true });
  const quien = 'perf|' + (req.usuario || 'panel');
  if (seg.loginBloqueado(req, quien)) {
    return res.status(429).json({ error: 'Demasiados intentos. Esperá 15 minutos.' });
  }
  if (String((req.body || {}).pin || '').trim() === envPin) {
    seg.loginOk(req, quien);
    return res.json({ ok: true });
  }
  seg.loginFallido(req, quien);
  res.status(401).json({ error: 'PIN incorrecto' });
});
 
// Avanzar estado / reasignar mecánico
const FECHA_ESTADO = {
  diagnostico:         'fecha_diagnostico',
  esperando_repuestos: 'fecha_espera_repuestos',
  en_reparacion:       'fecha_en_reparacion',
  finalizado:          'fecha_finalizado',
};
router.post('/api/reparaciones/:id', auth, async (req, res) => {
  try {
    // Una finalizada NO se reabre (protocolo de premio, 03-dic): reabrirla y
    // cerrarla de nuevo solo corría la fecha y escondía el rebote. Si la
    // máquina vuelve, se carga una incidencia nueva y cuenta como rebote.
    if (req.body.estado && req.body.estado !== 'finalizado') {
      const { data: act } = await supabase.from('incidencias').select('estado').eq('id', req.params.id).single();
      if (act && act.estado === 'finalizado') {
        return res.status(409).json({ error: 'Esta reparación ya está finalizada y no se puede reabrir. Si la máquina volvió, cargá una reparación nueva (cuenta como rebote).' });
      }
    }
    const patch = {};
    if (req.body.estado) {
      patch.estado = req.body.estado;
      const campoFecha = FECHA_ESTADO[req.body.estado];
      if (campoFecha) patch[campoFecha] = new Date().toISOString();
    }
    if (req.body.mecanico_id !== undefined) patch.mecanico_id = req.body.mecanico_id || null;
    if (['correctivo', 'preventivo'].includes(req.body.tipo_mant)) patch.tipo_mant = req.body.tipo_mant;
    // Prioridad a mano desde el panel (1-oct): la calculada por la falla es un
    // punto de partida, el taller la ajusta (prioridad.js ya lo preveía).
    if (['critico', 'alta', 'media', 'baja'].includes(req.body.prioridad)) {
      patch.prioridad = req.body.prioridad;
      console.log(`[reparaciones] ${req.params.id} prioridad → ${req.body.prioridad} por ${req.usuario || '?'}`);
    }
 
    // Ninguna reparación se cierra sin mecánico (decisión 04-sep). Se mira el
    // mecánico que quedaría DESPUÉS del cambio: si en el mismo pedido viene la
    // asignación y el cierre, vale; si viene el cierre solo y la incidencia
    // no tiene mecánico, se frena con un mensaje que diga qué falta.
    if (patch.estado === 'finalizado') {
      let mec = patch.mecanico_id;
      if (mec === undefined) {
        const { data: prev } = await supabase.from('incidencias').select('mecanico_id').eq('id', req.params.id).single();
        mec = prev ? prev.mecanico_id : null;
      }
      if (!mec) {
        return res.status(422).json({ error: 'No se puede finalizar sin mecánico asignado. Asignalo primero y después cerrala.', sin_mecanico: true });
      }
    }
 
    const { data, error } = await supabase
      .from('incidencias').update(patch).eq('id', req.params.id)
      .select('*, capataces(nombre,telefono), equipos(nombre), mecanicos(nombre)').single();
    if (error) throw error;
 
    // Al FINALIZAR se dispara el análisis de puntaje en segundo plano: recién
    // ahí están los comentarios y repuestos que le dan sustancia. No se espera
    // la respuesta para no demorar el panel; si falla, queda el log y el botón
    // "Recalcular puntajes" del ranking lo levanta después.
    if (req.body.estado === 'finalizado' && data.tipo_mant !== 'preventivo') {
      analizarPuntaje(req.params.id).catch(e =>
        console.error('[puntaje] falló el automático de', req.params.id, e.message || e));
    }
 
    // Aviso al capataz en cada avance de estado (diagnóstico, esperando
    // repuestos, en reparación, finalizado), con la última nota del mecánico
    let notificado = false;
    const AVISAN = ['diagnostico', 'esperando_repuestos', 'en_reparacion', 'finalizado'];
    if (AVISAN.includes(req.body.estado) && data.capataces && data.capataces.telefono) {
      // Al FINALIZAR se mandan TODAS las observaciones del taller (es lo que
      // el capataz necesita para saber qué se le hizo al equipo); en los
      // estados intermedios, solo la última, para no repetir en cada aviso.
      let comentario = null;
      try {
        const todas = req.body.estado === 'finalizado';
        let q = supabase.from('comentarios_incidencias')
          .select('texto').eq('incidencia_id', req.params.id)
          .order('created_at', { ascending: todas });
        if (!todas) q = q.limit(1);
        const { data: com } = await q;
        const textos = (com || []).map(c => c.texto).filter(Boolean);
        comentario = todas ? textos : (textos[0] || null);
      } catch (e) { /* sin comentarios */ }
      const msg = mensajeEstadoIncidencia(req.body.estado, {
        equipo:   data.equipos ? data.equipos.nombre : (data.tipo_equipo || '—'),
        unidad:   data.numero_unidad,
        mecanico: data.mecanicos ? data.mecanicos.nombre : null,
        comentario,
      });
      if (msg) notificado = await notificarCapataz(data.capataces.telefono, msg);
    }
    res.json({ ...data, _notificado: notificado });
  } catch (err) {
    console.error('reparacion update:', err);
    res.status(500).json({ error: 'Error actualizando la reparación' });
  }
});
 
// ── Mecánicos (para reasignar) ────────────────────────────────
router.get('/api/mecanicos', auth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('mecanicos').select('id, nombre, habilidades').eq('activo', true)
      .or('rol_app.is.null,rol_app.neq.panol')   // el pañol vive en esta tabla pero no repara
      .order('nombre');
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    console.error('mecanicos:', err);
    res.status(500).json({ error: 'Error cargando mecánicos' });
  }
});
 
// ── MAESTROS · ABM de mecánicos, objetivos y capataces ────────
// Lista blanca de campos editables por tabla (protege columnas críticas)
// Listas para los desplegables de imputación de Compras.
// Antes estaban hardcodeadas dentro del panel; ahora salen de los maestros.
router.get('/api/compras/listas', auth, async (req, res) => {
  try {
    const [cc, un] = await Promise.all([
      supabase.from('centros_costo').select('nombre').eq('activo', true).order('nombre'),
      supabase.from('unidades').select('codigo, marca_modelo, patente, responsable')
        .eq('activo', true).order('codigo'),
    ]);
    if (cc.error) throw cc.error;
    if (un.error) throw un.error;
    // La unidad se arma igual que antes: "U12 — Fiat Strada — AC770AY — Agustín"
    const unidades = (un.data || []).map(u =>
      [u.codigo, u.marca_modelo, u.patente, u.responsable].filter(Boolean).join(' — ')
    ).filter(Boolean);
    res.json({ objetivos: (cc.data || []).map(c => c.nombre), unidades });
  } catch (err) {
    console.error('compras listas:', err);
    res.status(500).json({ error: 'Error cargando las listas de imputación' });
  }
});
 
// Consolidado de combustible por objetivo (submódulo de Compras).
// Toma los listados/remitos del proveedor y reparte el gasto por objetivo.
//
// El objetivo de cada fila se resuelve en cascada, porque ninguna fuente sola
// alcanza: el listado del proveedor trae patente y chofer, pero no el objetivo.
//   1. Por PATENTE → unidad → objetivo asignado a esa unidad.
//   2. Por CHOFER → unidad cuyo responsable es ese chofer → su objetivo.
//   3. Por CHOFER → capataz con ese nombre → su objetivo.
// Lo que no se resuelve se devuelve aparte, con chofer y patente, para que se
// pueda identificar a mano.
router.get('/api/compras/combustible/consolidado', auth, async (req, res) => {
  try {
    const normP = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const normN = s => String(s || '').toLowerCase().trim().replace(/\s+/g, ' ');
 
    const { data: rems, error: e1 } = await supabaseCompras
      .from('remitos_combustible').select('*').order('created_at', { ascending: false });
    if (e1) throw e1;
 
    // Selección: ?ids=uuid,uuid | ?ids=todos | sin parámetro = el más reciente
    const idsParam = String(req.query.ids || '').trim();
    let sel = rems || [];
    if (idsParam && idsParam !== 'todos') {
      const set = new Set(idsParam.split(',').map(s => s.trim()).filter(Boolean));
      sel = sel.filter(r => set.has(String(r.id)));
    } else if (!idsParam && sel.length > 1) {
      sel = [sel[0]];
    }
 
    // Maestros para resolver el objetivo
    const [uni, cap] = await Promise.all([
      supabase.from('unidades').select('patente, codigo, responsable, objetivos(nombre)'),
      supabase.from('capataces').select('nombre, objetivos(nombre)'),
    ]);
    if (uni.error) throw uni.error;
    if (cap.error) throw cap.error;
 
    const porPatente = {}, porResponsable = {}, porCapataz = {};
    (uni.data || []).forEach(u => {
      const obj = u.objetivos ? u.objetivos.nombre : null;
      if (u.patente) porPatente[normP(u.patente)] = { objetivo: obj, codigo: u.codigo, responsable: u.responsable };
      if (u.responsable && obj) porResponsable[normN(u.responsable)] = obj;
    });
    (cap.data || []).forEach(c => {
      if (c.nombre && c.objetivos) porCapataz[normN(c.nombre)] = c.objetivos.nombre;
    });
 
    // Resolver cada fila
    const resolver = (patente, chofer) => {
      const p = normP(patente);
      if (p && porPatente[p] && porPatente[p].objetivo)
        return { objetivo: porPatente[p].objetivo, via: 'patente' };
      const c = normN(chofer);
      if (c && porResponsable[c]) return { objetivo: porResponsable[c], via: 'chofer (responsable de unidad)' };
      if (c && porCapataz[c])     return { objetivo: porCapataz[c],     via: 'chofer (capataz)' };
      return { objetivo: null, via: null };
    };
 
    const objetivos = {};    // nombre → { litros, monto, cargas, unidades:Set, choferes:Set }
    const sinAsignar = {};   // patente|chofer → { patente, chofer, litros, monto, cargas, fechas }
    let totalMonto = 0, totalLitros = 0, totalFilas = 0;
 
    sel.forEach(r => {
      const filas = (r.data && r.data.filas) || [];
      filas.forEach(f => {
        const litros = Number(f.litros) || 0;
        const monto  = Number(f.total)  || 0;
        totalMonto += monto; totalLitros += litros; totalFilas++;
 
        const { objetivo, via } = resolver(f.patente, f.chofer);
        if (objetivo) {
          if (!objetivos[objetivo]) objetivos[objetivo] =
            { nombre: objetivo, litros: 0, monto: 0, cargas: 0, unidades: new Set(), choferes: new Set(), vias: new Set() };
          const o = objetivos[objetivo];
          o.litros += litros; o.monto += monto; o.cargas++;
          if (f.patente) o.unidades.add(String(f.patente).toUpperCase());
          if (f.chofer)  o.choferes.add(f.chofer);
          if (via) o.vias.add(via);
        } else {
          // Se agrupa por PATENTE normalizada, no por patente+chofer: el listado
          // escribe el mismo chofer de formas distintas ("ARCE" / "ARCE SANTIAGO")
          // y la misma patente con o sin guiones, y eso partía una unidad en varias filas.
          const k = normP(f.patente) || ('SINPAT|' + normN(f.chofer));
          if (!sinAsignar[k]) {
            const u = porPatente[normP(f.patente)];   // ¿la unidad ya existe en el maestro?
            sinAsignar[k] = {
              patente: f.patente || null, chofer: f.chofer || null,
              litros: 0, monto: 0, cargas: 0, fechas: [], productos: new Set(), choferes: new Set(),
              // Si la unidad existe pero no tiene objetivo, lo decimos: no hay que
              // crearla, solo falta completarle el objetivo.
              unidad_conocida: u ? { codigo: u.codigo, responsable: u.responsable } : null,
            };
          }
          const s = sinAsignar[k];
          s.litros += litros; s.monto += monto; s.cargas++;
          if (f.chofer) s.choferes.add(f.chofer);
          if (f.fecha && !s.fechas.includes(f.fecha)) s.fechas.push(f.fecha);
          if (f.producto) s.productos.add(f.producto);
        }
      });
    });
 
    const pct = m => totalMonto ? (m * 100 / totalMonto) : 0;
    const listaObj = Object.values(objetivos).map(o => ({
      nombre: o.nombre, litros: o.litros, monto: o.monto, cargas: o.cargas,
      pct: pct(o.monto),
      unidades: [...o.unidades], choferes: [...o.choferes], vias: [...o.vias],
    })).sort((a, b) => b.monto - a.monto);
 
    const listaSin = Object.values(sinAsignar).map(s => ({
      ...s, productos: [...s.productos], choferes: [...s.choferes],
      pct: pct(s.monto), fechas: s.fechas.sort(),
    })).sort((a, b) => b.monto - a.monto);
 
    const montoSin = listaSin.reduce((s, x) => s + x.monto, 0);
 
    // Objetivos disponibles para asignar desde el desplegable inline
    const { data: objsDisp } = await supabase
      .from('objetivos').select('id, nombre').eq('activo', true).order('nombre');
 
    res.json({
      remitos: sel.map(r => ({ id: r.id, proveedor: r.proveedor,
        periodo_desde: r.periodo_desde, periodo_hasta: r.periodo_hasta,
        total: r.total_general, filas: ((r.data && r.data.filas) || []).length })),
      objetivos_disponibles: objsDisp || [],
      totales: {
        monto: totalMonto, litros: totalLitros, filas: totalFilas,
        asignado: totalMonto - montoSin,
        sin_asignar: montoSin,
        pct_asignado: pct(totalMonto - montoSin),
        pct_sin_asignar: pct(montoSin),
        objetivos: listaObj.length,
      },
      objetivos: listaObj,
      sin_asignar: listaSin,
    });
  } catch (err) {
    console.error('compras combustible consolidado:', err);
    res.status(500).json({ error: 'Error consolidando el combustible' });
  }
});
 
// Asignar un objetivo a una patente. Se persiste en el MAESTRO de unidades
// (no en una tabla aparte), así vale para todos los remitos futuros y además
// el bot de combustible reconoce la unidad. Una sola fuente de verdad.
router.post('/api/compras/combustible/asignar', auth, async (req, res) => {
  try {
    const { patente, chofer, objetivo_id } = req.body || {};
    if (!patente) return res.status(400).json({ error: 'Falta la patente' });
    const normP = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
    const p = normP(patente);
 
    // ¿Ya existe la unidad? (comparando patentes normalizadas)
    const { data: todas, error: e0 } = await supabase
      .from('unidades').select('id, patente, responsable');
    if (e0) throw e0;
    const existente = (todas || []).find(u => normP(u.patente) === p);
 
    if (existente) {
      const patch = { objetivo_id: objetivo_id || null };
      // Si la unidad no tenía responsable y el remito trae chofer, lo completamos
      if (!existente.responsable && chofer) patch.responsable = chofer;
      const { error } = await supabase.from('unidades').update(patch).eq('id', existente.id);
      if (error) throw error;
      console.log(`[combustible] unidad ${existente.patente} asignada a objetivo ${objetivo_id || 'ninguno'}`);
      return res.json({ ok: true, creada: false });
    }
 
    // No existe: se crea, porque si aparece en el remito es una unidad que carga
    const { error } = await supabase.from('unidades').insert({
      patente: String(patente).trim(),
      responsable: chofer || null,
      objetivo_id: objetivo_id || null,
      activo: true,
    });
    if (error) throw error;
    console.log(`[combustible] unidad ${patente} creada y asignada`);
    res.json({ ok: true, creada: true });
  } catch (err) {
    console.error('combustible asignar:', err);
    res.status(500).json({ error: 'Error asignando el objetivo' });
  }
});
 
const CAMPOS_MAESTRO = {
  mecanicos: ['nombre', 'habilidades', 'activo', 'usuario', 'rol_app', 'objetivos_cargo'],
  objetivos: ['nombre', 'ubicacion', 'tipo', 'activo', 'codigo_flexxus', 'grupo_stock'],
  capataces: ['nombre', 'telefono', 'objetivo_id', 'rol', 'activo', 'es_chofer', 'unidad_id', 'usuario'],
  centros_costo: ['nombre', 'activo', 'codigo_flexxus'],
  unidades: ['codigo', 'marca_modelo', 'patente', 'responsable', 'objetivo_id', 'activo', 'tipo_rodado', 'tipo_activo', 'tarjeta_combustible'],
};
 
// 19-oct: cambiar el teléfono de un capataz daba "500" sin explicación. Si
// Postgres rechaza por valor repetido (teléfono, usuario, patente…), se dice
// cuál campo y qué valor, en castellano.
function errorDuplicado(err) {
  if (!err || err.code !== '23505') return null;
  const m = String(err.details || err.message || '').match(/\((\w+)\)=\(([^)]*)\)/);
  const NOM = { telefono: 'teléfono', usuario: 'usuario', patente: 'patente', codigo: 'código', nombre: 'nombre', tarjeta_combustible: 'tarjeta' };
  return m ? `Ese ${NOM[m[1]] || m[1]} (${m[2]}) ya lo tiene otro registro. Buscalo en Maestros y cambiáselo o dalo de baja primero.`
           : 'Ese dato ya lo tiene otro registro (está repetido).';
}

function filtrarCampos(tipo, body) {
  const permitidos = CAMPOS_MAESTRO[tipo] || [];
  const out = {};
  for (const k of permitidos) if (body[k] !== undefined) out[k] = body[k] === '' ? null : body[k];
  // La clave de la app nunca se guarda en texto plano. Vacía = no se cambia.
  // Vale para mecánicos/pañol/supervisores Y para capataces (11-ago): los
  // capataces ahora entran a la PWA con usuario propio a cargar combustible.
  if ((tipo === 'mecanicos' || tipo === 'capataces') && body.clave) out.clave_hash = hashClave(String(body.clave));
  if (tipo === 'capataces' && out.usuario) out.usuario = String(out.usuario).trim().toLowerCase();
  return out;
}
 
// Listar (incluye inactivos, para poder reactivar)
router.get('/api/maestros/:tipo', auth, async (req, res) => {
  const tipo = req.params.tipo;
  if (!CAMPOS_MAESTRO[tipo]) return res.status(400).json({ error: 'Tipo inválido' });
  try {
    const sel = tipo === 'capataces' ? '*, objetivos(nombre)'
              : tipo === 'unidades'  ? '*, objetivos(nombre)'
              : '*';
    // `unidades` no tiene columna nombre: se ordena por código.
    const orden = tipo === 'unidades' ? 'codigo' : 'nombre';
    const { data, error } = await supabase.from(tipo).select(sel).order(orden);
    if (error) throw error;
    // El hash de la clave no sale del server: el panel solo necesita saber SI
    // tiene clave puesta, no cuál es.
    res.json((data || []).map(f => {
      if (!f || f.clave_hash === undefined) return f;
      const { clave_hash, ...resto } = f;
      return { ...resto, tiene_clave: !!clave_hash };
    }));
  } catch (err) {
    console.error('maestros list:', err);
    res.status(500).json({ error: 'Error cargando ' + tipo });
  }
});
 
// Crear
router.post('/api/maestros/:tipo', auth, async (req, res) => {
  const tipo = req.params.tipo;
  if (!CAMPOS_MAESTRO[tipo]) return res.status(400).json({ error: 'Tipo inválido' });
  try {
    const fila = filtrarCampos(tipo, req.body);
    // Las unidades no tienen "nombre": se identifican por código o patente.
    if (tipo === 'unidades') {
      if (!fila.codigo && !fila.patente) return res.status(400).json({ error: 'Cargá el código o la patente' });
    } else if (!fila.nombre) {
      return res.status(400).json({ error: 'El nombre es obligatorio' });
    }
    if (fila.activo === undefined) fila.activo = true;
    const { data, error } = await supabase.from(tipo).insert(fila).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('maestros create:', err);
    const dup = errorDuplicado(err);
    if (dup) return res.status(409).json({ error: dup });
    res.status(500).json({ error: 'No pude crear: ' + (err.message || 'error') });
  }
});
 
// Editar / activar-desactivar
router.post('/api/maestros/:tipo/:id', auth, async (req, res) => {
  const tipo = req.params.tipo;
  if (!CAMPOS_MAESTRO[tipo]) return res.status(400).json({ error: 'Tipo inválido' });
  try {
    const patch = filtrarCampos(tipo, req.body);
    if (Object.keys(patch).length === 0) return res.status(400).json({ error: 'Nada para actualizar' });
    const { data, error } = await supabase.from(tipo).update(patch).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('maestros update:', err);
    const dup = errorDuplicado(err);
    if (dup) return res.status(409).json({ error: dup });
    res.status(500).json({ error: 'No pude actualizar: ' + (err.message || 'error') });
  }
});
 
// ── COMPRAS (segunda base de datos) ───────────────────────────
// Las tablas guardan pocos campos duros + un jsonb `data` con el resto.
// Aplanamos el data para que el front lo consuma directo.
// Las facturas guardan casi todo dentro del jsonb `data`, y algunas columnas
// duras de la tabla repiten esos campos. El spread de las columnas va después,
// así que una columna VACÍA pisaba el valor bueno que estaba en `data`: la
// factura quedaba sin fecha_factura y no caía en ningún mes (gasto del mes en
// $0 con facturas cargadas, 14-ago). Ahora las columnas nulas no pisan nada.
function aplanar(row) {
  const { data, ...duros } = row;
  const out = { ...(data || {}) };
  for (const [k, v] of Object.entries(duros)) {
    if (v !== null && v !== undefined && v !== '') out[k] = v;
  }
  return out;
}
 
// ── Flexxus ERP ───────────────────────────────────────────────
// "Probar conexión": login + lista de códigos (depósitos, multiplazos,
// percepciones) para configurar las variables en Railway.
router.get('/api/flexxus/estado', auth, async (req, res) => {
  try {
    const { probarConexion } = require('./flexxus');
    res.json(await probarConexion());
  } catch (err) {
    res.status(500).json({ ok: false, error: err.message });
  }
});
 
// Imputar una factura de Compras en Flexxus (manual, desde el detalle)
// ── Clase contable por proveedor (deriva la cuenta en Flexxus) ──────
// Lista las clases disponibles en Flexxus (para el selector)
router.get('/api/compras/clases-proveedor', auth, async (req, res) => {
  try {
    const { listarClasesProveedor } = require('./flexxus');
    const clases = await listarClasesProveedor();
    res.json(clases);
  } catch (err) {
    console.error('clases proveedor:', err);
    res.status(500).json({ error: 'No pude traer las clases de Flexxus: ' + (err.message || '') });
  }
});
// Las clases ya asignadas a proveedores (por CUIT)
router.get('/api/compras/proveedores-clase', auth, async (req, res) => {
  try {
    const { data, error } = await supabaseCompras.from('proveedores_clase')
      .select('*').order('razon_social');
    if (error) throw error;
    res.json(data || []);
  } catch (err) { res.status(500).json({ error: 'Error cargando clases de proveedores' }); }
});
// Asignar/actualizar la clase fija de un proveedor
router.post('/api/compras/proveedores-clase', auth, async (req, res) => {
  try {
    const { cuit, razon_social, codigo_clase, clase_descripcion } = req.body || {};
    const cuitL = String(cuit || '').replace(/\D/g, '');
    if (!cuitL) return res.status(400).json({ error: 'Falta el CUIT del proveedor' });
    if (!codigo_clase) return res.status(400).json({ error: 'Falta la clase' });
    const { error } = await supabaseCompras.from('proveedores_clase').upsert({
      cuit: cuitL, razon_social: razon_social || null,
      codigo_clase: String(codigo_clase), clase_descripcion: clase_descripcion || null,
      actualizado_at: new Date().toISOString(),
    }, { onConflict: 'cuit' });
    if (error) throw error;
    // UNIFICACIÓN: intentar actualizar también la ficha del proveedor en
    // Flexxus, para que ambos sistemas queden con la misma clase. Best-effort:
    // si el API no lo permite, la clase igual se aplica en cada imputación.
    let flexxus_sync = null;
    try {
      const { actualizarClaseProveedorFlexxus } = require('./flexxus');
      flexxus_sync = await actualizarClaseProveedorFlexxus(cuitL, String(codigo_clase));
    } catch (e) { flexxus_sync = { ok: false, motivo: String(e.message || '').slice(0, 200) }; }
    res.json({ ok: true, flexxus_sync });
  } catch (err) {
    console.error('proveedor clase save:', err);
    const det = err.message || err.details || err.hint || '';
    const falta = /does not exist|relation.*proveedores_clase/i.test(det);
    res.status(500).json({ error: falta
      ? 'Falta crear la tabla: corré proveedores_clase.sql en la base de COMPRAS (Supabase) y reintentá.'
      : 'Error guardando la clase: ' + det });
  }
});
 
// NÚCLEO de la imputación (extraído del POST para poder correrlo también en
// segundo plano desde /flexxus-encolar). Devuelve { status, body } con el mismo
// shape que siempre respondió el endpoint — el panel no nota la diferencia.
async function procesarImputacion(id, letraIn, permitirAlta, force, usuario) {
  try {
    const letra = ['A', 'B', 'C'].includes(letraIn) ? letraIn : 'A';
    const { data: fila, error: e0 } = await supabaseCompras.from('facturas')
      .select('*').eq('id', id).single();
    if (e0 || !fila) return { status: 404, body: { error: 'Factura inexistente' } };
    const f = fila.data || {};
    if (f.flexxus && f.flexxus.ok && !force) {
      let hostActual = null;
      try { hostActual = new URL(process.env.FLEXXUS_URL).host; } catch (e) {}
      // Si se imputó en OTRA instancia de Flexxus (o antes de que se guardara
      // cuál), el comprobante no existe en la de ahora: bloquearla sin decir
      // por qué mandaba a buscar un comprobante inexistente en el ERP.
      if (hostActual && f.flexxus.entorno !== hostActual) {
        return { status: 409, body: { error:
          'Esta factura figura imputada' + (f.flexxus.fecha ? ' el ' + f.flexxus.fecha : '') +
          ', pero en ' + (f.flexxus.entorno || 'la instancia anterior de Flexxus') +
          ', no en ' + hostActual + '. En Flexxus de producción no existe. ' +
          'Si corresponde cargarla, reimputala forzando.' } };
      }
      return { status: 409, body: { error: 'Esta factura ya fue imputada en Flexxus el ' + (f.flexxus.fecha || '') } };
    }
    const { imputarFactura } = require('./flexxus');
    // Clase contable fija del proveedor (si se le asignó una): deriva la cuenta
    // contable en Flexxus. Se busca por CUIT.
    let claseProveedor = null;
    const cuitF = String(f.cuit || '').replace(/\D/g, '');
    if (cuitF) {
      const { data: pc } = await supabaseCompras.from('proveedores_clase')
        .select('codigo_clase').eq('cuit', cuitF).maybeSingle();
      if (pc) claseProveedor = pc.codigo_clase;
    }
    let r;
    try {
      r = await imputarFactura(f, letra, { permitirAlta: !!permitirAlta, claseProveedor });
    } catch (e) {
      if (e.code === 'PROV_NO_EXISTE') return { status: 422, body: { error: e.message, code: 'PROV_NO_EXISTE' } };
      if (e.code === 'NUMERO_INVALIDO') return { status: 422, body: { error: e.message, code: 'NUMERO_INVALIDO' } };
      // Si Flexxus dice que el comprobante YA existe, es que ya está imputado:
      // lo marcamos como tal en vez de mostrar el error técnico.
      if (/ya existe/i.test(e.message || '')) {
        const flexxus = {
          ok: true, fecha: new Date().toISOString(), ya_existia: true,
          tipocomprobante: 'F' + letra,
          numerocomprobante: Number(String(f.numero_factura || '').replace(/\D/g, '')) || null,
          por: usuario || 'panel',
        };
        await supabaseCompras.from('facturas')
          .update({ data: { ...f, flexxus } }).eq('id', id);
        return { status: 200, body: { ok: true, flexxus, ya_existia: true } };
      }
      throw e;
    }
    // Centro de costo: apropiación sobre el asiento, con el reparto que la
    // factura ya tiene cargado por ítem/total. Best-effort: nunca frena.
    let centroCosto = null;
    try {
      const { apropiarCentroCosto } = require('./flexxus');
      const { data: objs } = await supabase.from('centros_costo').select('nombre, codigo_flexxus');
      centroCosto = await apropiarCentroCosto(f, r, objs || []);
    } catch (e) {
      centroCosto = { ok: false, motivo: e.message };
    }
    const flexxus = {
      ok: true, fecha: new Date().toISOString(),
      tipocomprobante: r.tipocomprobante, numerocomprobante: r.numerocomprobante,
      numerocomprobante_fmt: 'F' + String(r.tipocomprobante||'').slice(-1) + ' ' + require('./flexxus').formatearNumeroFlexxus(r.numerocomprobante),
      proveedor_creado: r.proveedor_creado, proveedor_codigo: r.proveedor_codigo,
      proveedor_nombre: r.proveedor_nombre, por: usuario || 'panel',
      centro_costo: centroCosto,
    };
    // VERIFICACIÓN DE CUENTA: no podemos elegir la cuenta por API, pero sí
    // leer a cuál fue el asiento. Si el proveedor es de bienes de uso (clase
    // 016 EQUIPOS/017 MAQUINAS) y el asiento fue a MERCADERIAS, avisamos al
    // instante para corregirlo en Flexxus (en vez de descubrirlo después).
    try {
      const esBienUso = ['016', '017'].includes(String(claseProveedor || ''));
      const na = centroCosto && centroCosto.numeroasiento, ce = centroCosto && centroCosto.codigoejercicio;
      if (esBienUso && na && ce) {
        const { leerCuentasAsiento } = require('./flexxus');
        const cuentas = await leerCuentasAsiento(na, ce);
        const fueMercaderia = cuentas.some(c => /MERCADERIA/i.test(c));
        const fueBienUso = cuentas.some(c => /BIEN.*DE.*USO|BIENES DE USO/i.test(c));
        if (fueMercaderia && !fueBienUso) {
          flexxus.advertencia_cuenta = 'OJO: el proveedor es de bienes de uso (clase ' + claseProveedor +
            ') pero el asiento ' + na + ' fue a MERCADERIAS. Hay que corregir la cuenta en Flexxus (asiento o parametrización).';
        }
      }
    } catch (e) { /* la advertencia es best-effort, no frena la imputación */ }
    await supabaseCompras.from('facturas')
      .update({ data: { ...f, flexxus } }).eq('id', id);
    return { status: 200, body: { ok: true, flexxus } };
  } catch (err) {
    console.error('flexxus imputar:', err.message);
    return { status: 500, body: { error: err.message || 'Error imputando en Flexxus' } };
  }
}
 
// Endpoint clásico (sincrónico): sigue existiendo tal cual para no romper nada.
router.post('/api/compras/facturas/:id/flexxus', auth, async (req, res) => {
  const b = req.body || {};
  const r = await procesarImputacion(req.params.id, b.letra, b.permitir_alta, b.force, req.usuario);
  res.status(r.status).json(r.body);
});
 
// ── MOTOR DE IMPUTACIÓN EN SEGUNDO PLANO (10-ago) ────────────────────────────
// El POST + la apropiación + la verificación son de Flexxus y tardan lo que
// tardan. Lo que SÍ se puede hacer es no hacer esperar al usuario: este endpoint
// deja la imputación corriendo en el server y responde AL INSTANTE. El estado
// vive en data.flexxus_job de la factura, así que sobrevive a que el usuario
// cierre la pestaña (Railway procesa igual) y el panel lo consulta por polling.
async function marcarJob(id, job) {
  // Read-modify-write del jsonb: siempre sobre la versión fresca de data,
  // para no pisar el flexxus que el núcleo pudo haber escrito mientras tanto.
  const { data: fila } = await supabaseCompras.from('facturas')
    .select('data').eq('id', id).single();
  if (!fila) return;
  await supabaseCompras.from('facturas')
    .update({ data: { ...(fila.data || {}), flexxus_job: job } }).eq('id', id);
}
router.post('/api/compras/facturas/:id/flexxus-encolar', auth, async (req, res) => {
  try {
    const id = req.params.id;
    const b = req.body || {};
    const { data: fila } = await supabaseCompras.from('facturas')
      .select('*').eq('id', id).single();
    if (!fila) return res.status(404).json({ error: 'Factura inexistente' });
    const f = fila.data || {};
    if (f.flexxus && f.flexxus.ok && !b.force) {
      let hostActual = null;
      try { hostActual = new URL(process.env.FLEXXUS_URL).host; } catch (e) {}
      if (hostActual && f.flexxus.entorno !== hostActual) {
        return res.status(409).json({ error:
          'Esta factura figura imputada en ' + (f.flexxus.entorno || 'la instancia anterior de Flexxus') +
          ', no en ' + hostActual + '. En Flexxus de producción no existe. Si corresponde cargarla, reimputala forzando.' });
      }
      return res.status(409).json({ error: 'Esta factura ya fue imputada en Flexxus el ' + (f.flexxus.fecha || '') });
    }
    const j = f.flexxus_job;
    // Candado anti doble imputación: si ya hay un job corriendo (y no quedó
    // colgado de hace más de 5 min), no se encola otro.
    if (j && j.estado === 'en_proceso' && Date.now() - new Date(j.iniciado).getTime() < 5 * 60 * 1000)
      return res.status(409).json({ error: 'Esta factura ya se está imputando (la arrancó ' + (j.por || 'alguien') + ' hace un momento). Esperá que termine.' });
    const job = { estado: 'en_proceso', iniciado: new Date().toISOString(), por: req.usuario || 'panel', letra: b.letra || 'A' };
    await supabaseCompras.from('facturas').update({ data: { ...f, flexxus_job: job } }).eq('id', id);
    // Respuesta INSTANTÁNEA: el trabajo pesado sigue en segundo plano.
    res.json({ ok: true, encolada: true, job });
    // Segundo plano (después de responder). setImmediate para soltar el request.
    setImmediate(async () => {
      const t0 = Date.now();
      let r;
      try { r = await procesarImputacion(id, b.letra, b.permitir_alta, b.force, req.usuario); }
      catch (e) { r = { status: 500, body: { error: e.message || 'Error imputando' } }; }
      const fin = {
        estado: r.status === 200 ? 'ok' : 'error',
        iniciado: job.iniciado, fin: new Date().toISOString(), ms: Date.now() - t0,
        por: job.por, letra: job.letra,
        resultado: r.status === 200 ? r.body : null,
        error: r.status === 200 ? null : (r.body && r.body.error) || 'Error imputando',
        code: (r.body && r.body.code) || null,
      };
      try { await marcarJob(id, fin); }
      catch (e) { console.error('flexxus-encolar/marcarJob:', e.message); }
      console.log('[flexxus-job]', id, fin.estado, fin.ms + 'ms', fin.error || '');
    });
  } catch (err) {
    console.error('flexxus-encolar:', err.message);
    res.status(500).json({ error: err.message || 'No pude encolar la imputación' });
  }
});
// Polling liviano del panel: cómo viene el job de esta factura.
router.get('/api/compras/facturas/:id/flexxus-estado', auth, async (req, res) => {
  try {
    const { data: fila } = await supabaseCompras.from('facturas')
      .select('data').eq('id', req.params.id).single();
    if (!fila) return res.status(404).json({ error: 'Factura inexistente' });
    const f = fila.data || {};
    res.json({ job: f.flexxus_job || null, flexxus: f.flexxus || null });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error consultando el estado' });
  }
});
 
// Ficha técnica cruda del proveedor en Flexxus (para descubrir el campo de la
// clase de comprobante comparando un proveedor bien configurado vs uno libre)
router.get('/api/compras/proveedor-ficha', auth, async (req, res) => {
  try {
    const cuit = String(req.query.cuit || '').replace(/\D/g, '');
    if (!cuit) return res.status(400).json({ error: 'Falta el CUIT' });
    const { fichaProveedorPorCuit } = require('./flexxus');
    res.json(await fichaProveedorPorCuit(cuit));
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error trayendo la ficha' });
  }
});
 
// DESTINO CONTABLE de una factura: a qué cuenta va (o fue) en Flexxus.
// Antes de imputar sale de la ficha del proveedor (clase de comprobante +
// rubro); después de imputar se RELEEN las cuentas reales del asiento, que es
// la única verdad (Flexxus puede haber mandado el gasto a otro lado).
router.get('/api/compras/facturas/:id/destino-contable', auth, async (req, res) => {
  const out = { imputada: false, clase: null, rubro: null, rubro_desc: null, cuentas: [], asiento: null };
  try {
    const { data: fila } = await supabaseCompras.from('facturas')
      .select('*').eq('id', req.params.id).single();
    if (!fila) return res.status(404).json({ error: 'Factura inexistente' });
    const f = fila.data || {};
    const cuit = String(f.cuit || '').replace(/\D/g, '');
    const { fichaProveedorPorCuit, listarRubrosBienesUso, leerCuentasAsiento } = require('./flexxus');
    // 1) Lo que dice la ficha del proveedor (lo que VA a pasar al imputar)
    if (cuit) {
      try {
        const fi = await fichaProveedorPorCuit(cuit);
        const pf = (fi && fi.existe && fi.lista) || {};
        if ('clasecomprobante' in pf || pf.tipocomprobante) {
          out.clase = pf.tipocomprobante || (Number(pf.clasecomprobante) === 0 ? 'BIENES DE CAMBIO' : null);
          const cta = String(pf.cuenta || '');
          if (cta && cta !== '0') {
            out.rubro = cta;
            try {
              const rubros = await listarRubrosBienesUso();
              const r = (rubros || []).find(x => x.codigo === cta);
              if (r) out.rubro_desc = r.descripcion;
            } catch (e) { /* el código solo ya sirve */ }
          }
        }
      } catch (e) { out.motivo_ficha = e.message; }
    }
    // 2) Lo que REALMENTE quedó en el asiento (si ya se imputó)
    const fx = f.flexxus || {};
    if (fx.ok) {
      out.imputada = true;
      out.comprobante = fx.numerocomprobante_fmt || fx.numerocomprobante || null;
      out.advertencia = fx.advertencia_cuenta || null;
      const cc = fx.centro_costo || {};
      if (cc.numeroasiento && cc.codigoejercicio) {
        out.asiento = cc.numeroasiento;
        try { out.cuentas = await leerCuentasAsiento(cc.numeroasiento, cc.codigoejercicio); }
        catch (e) { out.motivo_asiento = e.message; }
      }
    }
    res.json(out);
  } catch (err) {
    res.json({ ...out, error: err.message || 'No pude leer el destino contable' });
  }
});
 
// Rubros de bienes de uso (subcuentas 121… del plan, tal como salen en Flexxus)
router.get('/api/compras/rubros-bienes-uso', auth, async (req, res) => {
  try {
    const { listarRubrosBienesUso } = require('./flexxus');
    res.json(await listarRubrosBienesUso());
  } catch (err) { res.json([]); }
});
 
// Colocar la clase de comprobante en la ficha del proveedor (solo si está
// libre/en blanco = Bienes de cambio 0). Es la palanca de la cuenta contable.
router.post('/api/compras/proveedor-clase-comprobante', auth, async (req, res) => {
  try {
    const cuit = String((req.body || {}).cuit || '').replace(/\D/g, '');
    const clase = Number((req.body || {}).clase);
    const cuenta = String((req.body || {}).cuenta || '') || null;
    if (!cuit || !clase) return res.status(400).json({ error: 'Falta el CUIT o la clase' });
    const { colocarClaseComprobante } = require('./flexxus');
    res.json(await colocarClaseComprobante(cuit, clase, cuenta));
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error colocando la clase de comprobante' });
  }
});
 
router.get('/api/compras/facturas', auth, async (req, res) => {
  try {
    const { data, error } = await supabaseCompras
      .from('facturas').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    res.json((data || []).map(aplanar));
  } catch (err) {
    console.error('compras facturas:', err);
    res.status(500).json({ error: 'Error cargando facturas de compras' });
  }
});
 
// ── Reporte financiero contable (para Soledad) ────────────────
// Agrega las facturas del mes: totales (neto/IVA/total), IVA crédito fiscal,
// pagado vs pendiente, estado en Flexxus, y desgloses por clase contable
// (= a qué cuenta va), por objetivo (centro de costo) y por proveedor.
router.get('/api/compras/reporte-financiero', auth, async (req, res) => {
  try {
    const mes = String(req.query.mes || '').slice(0, 7);  // YYYY-MM ('' = todo)
    const [{ data: filas, error: e1 }, { data: clasesProv }] = await Promise.all([
      supabaseCompras.from('facturas').select('*'),
      supabaseCompras.from('proveedores_clase').select('*'),
    ]);
    if (e1) throw e1;
    const mapaClase = {};
    (clasesProv || []).forEach(p => { mapaClase[p.cuit] = p; });
 
    const fs = (filas || []).map(aplanar).filter(f => {
      if (!mes) return true;
      const ff = String(f.fecha_factura || f.createdAt || '').slice(0, 7);
      return ff === mes;
    });
 
    const otrosDe = f => (f.otros_conceptos || []).filter(o => !o.exento).reduce((s, o) => s + (Number(o.monto) || 0), 0);
    const totalDe = f => (Number(f.total_sin_iva) || 0) + (Number(f.total_iva) || 0) + otrosDe(f);
 
    const kpis = { cantidad: fs.length, neto: 0, iva: 0, otros: 0, total: 0,
      pagado: 0, pendiente: 0, iva_credito_a: 0,
      imputadas_flexxus: 0, sin_imputar: 0, cc_ok: 0, cc_pendiente: 0 };
    const porClase = {}, porObjetivo = {}, porProveedor = {};
 
    for (const f of fs) {
      const neto = Number(f.total_sin_iva) || 0, iva = Number(f.total_iva) || 0;
      const otros = otrosDe(f), total = totalDe(f);
      kpis.neto += neto; kpis.iva += iva; kpis.otros += otros; kpis.total += total;
      if (f.pagada) kpis.pagado += total; else kpis.pendiente += total;
      if ((f.letra || '').toUpperCase() === 'A') kpis.iva_credito_a += iva;
      const flx = f.flexxus || {};
      if (flx.ok) {
        kpis.imputadas_flexxus++;
        const cc = flx.centro_costo || {};
        if (cc.ok) kpis.cc_ok++; else kpis.cc_pendiente++;
      } else kpis.sin_imputar++;
 
      // Por clase contable (cuenta destino en Flexxus)
      const cuitN = String(f.cuit || '').replace(/\D/g, '');
      const cl = mapaClase[cuitN];
      const kCl = cl ? (cl.codigo_clase + ' · ' + (cl.clase_descripcion || '')) : 'Sin clase asignada';
      porClase[kCl] = porClase[kCl] || { neto: 0, iva: 0, total: 0, cant: 0 };
      porClase[kCl].neto += neto; porClase[kCl].iva += iva; porClase[kCl].total += total; porClase[kCl].cant++;
 
      // Por objetivo (centro de costo): total o por ítem según cómo se asignó
      if (f.assignmentMode === 'per-item' && f.assignments && Object.keys(f.assignments).length) {
        const items = f.items || [];
        for (const [ix, a] of Object.entries(f.assignments)) {
          if (!a || !a.objetivo) continue;
          const it = items[Number(ix)] || {};
          const m = (Number(it.monto_sin_iva) || 0) + (Number(it.iva) || 0);
          porObjetivo[a.objetivo] = porObjetivo[a.objetivo] || { total: 0, cant: 0 };
          porObjetivo[a.objetivo].total += m; porObjetivo[a.objetivo].cant++;
        }
      } else {
        const obj = (f.totalAssign && f.totalAssign.objetivo) || 'Sin objetivo';
        porObjetivo[obj] = porObjetivo[obj] || { total: 0, cant: 0 };
        porObjetivo[obj].total += total; porObjetivo[obj].cant++;
      }
 
      // Por proveedor
      const kP = f.proveedor || cuitN || '—';
      porProveedor[kP] = porProveedor[kP] || { total: 0, cant: 0, cuit: cuitN, clase: cl ? cl.codigo_clase : null };
      porProveedor[kP].total += total; porProveedor[kP].cant++;
    }
 
    const aLista = (o, extra) => Object.entries(o)
      .map(([k, v]) => ({ nombre: k, ...v }))
      .sort((a, b) => b.total - a.total);
    res.json({ mes: mes || 'todo', kpis,
      por_clase: aLista(porClase), por_objetivo: aLista(porObjetivo),
      por_proveedor: aLista(porProveedor).slice(0, 20) });
  } catch (err) {
    console.error('reporte financiero:', err);
    res.status(500).json({ error: 'Error armando el reporte financiero' });
  }
});
 
router.get('/api/compras/remitos', auth, async (req, res) => {
  try {
    const { data, error } = await supabaseCompras
      .from('remitos_combustible').select('*').order('created_at', { ascending: false });
    if (error) throw error;
    res.json((data || []).map(aplanar));
  } catch (err) {
    console.error('compras remitos:', err);
    res.status(500).json({ error: 'Error cargando remitos de combustible' });
  }
});
 
// Modelo para EXTRACCIÓN de documentos (OCR estructurado, no razonamiento):
// Haiku es notablemente más rápido que Sonnet y con la misma precisión en esta
// tarea. Se puede forzar otro con ANTHROPIC_MODEL_EXTRACT.
const MODEL_EXTRACT = process.env.ANTHROPIC_MODEL_EXTRACT || 'claude-haiku-4-5-20251001';
// Las facturas de compras son pocas por día y valen plata: usan un modelo más
// capaz salvo que se fuerce otro con ANTHROPIC_MODEL_FACTURAS.
const MODEL_FACTURAS = process.env.ANTHROPIC_MODEL_FACTURAS || 'claude-sonnet-4-6';
// Modelo rápido para el primer intento: resuelve la mayoría de las facturas en
// 3-6s en vez de 12-22s. Si la lectura sale vacía o incompleta, el endpoint
// reintenta solo con MODEL_FACTURAS (sonnet), así no se pierde precisión.
const MODEL_FACTURAS_RAPIDO = process.env.ANTHROPIC_MODEL_FACTURAS_RAPIDO || 'claude-haiku-4-5-20251001';
 
// Extraer datos de una factura con IA (proxy a Claude, key server-side)
// Pasa el JSON compacto del extractor (claves cortas, ítems como arrays) al
// formato de siempre. Si el modelo responde en el formato largo, lo deja pasar
// tal cual: así un cambio de modelo no rompe la carga.
// Controles aritméticos de una lectura (7-oct). Devuelve frases cortas con lo
// que no cierra; vacío = coherente. Tolerancias amplias: redondeos y bases
// distintas por alícuota no tienen que disparar nada.
function problemasFactura(p) {
  const out = [];
  if (!p) return out;
  const fmt = n => '$' + Number(n || 0).toLocaleString('es-AR', { minimumFractionDigits: 2, maximumFractionDigits: 2 });
  const tn = Number(p.total_sin_iva) || 0, ti = Number(p.total_iva) || 0;
  const al = (p.ivas || []).filter(x => Number(x.monto));
  if (tn > 0 && al.length === 1 && al[0].porcentaje) {
    const esperado = tn * al[0].porcentaje / 100;
    if (Math.abs(esperado - al[0].monto) > Math.max(2, esperado * 0.01))
      out.push(`IVA ${al[0].porcentaje}% leído ${fmt(al[0].monto)} y debería ser ≈ ${fmt(esperado)}`);
  }
  if (al.length > 1) {
    const s = al.reduce((a, x) => a + Number(x.monto), 0);
    if (Math.abs(s - ti) > 1) out.push(`las alícuotas suman ${fmt(s)} y el IVA leído es ${fmt(ti)}`);
  }
  (p.otros_conceptos || []).forEach(o => {
    if (!o.porcentaje || !tn) return;
    const esperado = tn * o.porcentaje / 100;
    if (Math.abs(esperado - Number(o.monto)) > Math.max(2, esperado * 0.02))
      out.push(`${o.concepto || 'percepción'} ${o.porcentaje}% leída ${fmt(o.monto)} y debería ser ≈ ${fmt(esperado)}`);
  });
  if (p.total_impreso) {
    const suma = tn + (al.length > 1 ? al.reduce((a, x) => a + Number(x.monto), 0) : ti) + (p.otros_conceptos || []).reduce((a, o) => a + (Number(o.monto) || 0), 0);
    if (Math.abs(suma - p.total_impreso) > 2) out.push(`neto + IVA + percepciones da ${fmt(suma)} y el total impreso es ${fmt(p.total_impreso)}`);
  }
  if (p.fecha_factura) {
    const f = new Date(p.fecha_factura + 'T12:00'), hoy = Date.now();
    if (isNaN(f) || f.getTime() > hoy + 3 * 86400000 || f.getTime() < hoy - 150 * 86400000)
      out.push(`la fecha leída (${p.fecha_factura}) es rara`);
  }
  return out;
}

// Pie de factura de combustible corrido una columna (21-oct, SERVI SUD
// 0025-00004037). El pie dice "Perc. IIBB Cordoba 0,00 | ITC 144.326,49 |
// CO2 10.804,74 | Tasa Vial 0,00" y la lectura dio IIBB 144.326,49, ITC
// 10.804,74, CO2 0: cada importe en la columna de al lado. El total cierra
// igual, por eso ningún control lo veía. En combustible el ITC es siempre
// muchas veces el CO2 (≈13×) y la percepción de IIBB es chica: una "IIBB"
// varias veces mayor que el ITC con el CO2 en 0 es el corrimiento.
function corregirPieCombustible(p) {
  const os = p && Array.isArray(p.otros_conceptos) ? p.otros_conceptos : null;
  if (!os) return false;
  const busca = re => os.find(o => re.test(String(o.concepto || '')));
  const iibb = busca(/iibb|ingresos\s*brutos/i), itc = busca(/\bitc\b|23966|impuesto.*combust/i), co2 = busca(/co2|di[oó]xido/i);
  if (!iibb || !itc) return false;
  const vI = Number(iibb.monto) || 0, vT = Number(itc.monto) || 0, vC = co2 ? Number(co2.monto) || 0 : 0;
  if (!(vT > 0 && vI > vT * 3 && vC === 0)) return false;
  itc.monto = vI;
  if (co2) co2.monto = vT; else os.push({ concepto: 'CO2', monto: vT, tipo: itc.tipo || 'impuesto' });
  p.otros_conceptos = os.filter(o => o !== iibb);   // la percepción era 0,00
  return true;
}

// Bonificación / descuento general (7-oct, Córdoba Riegos: subtotal 84.629,43,
// bonificación -10% -8.462,94, neto gravado 76.166,49). El neto que va a
// Flexxus es el de DESPUÉS del descuento (es sobre el que se calcula el IVA);
// la bonificación no puede ir además como concepto negativo porque se
// descontaría dos veces. Se reparte en los ítems (a prorrata) y se saca de los
// conceptos. Sirve tanto si la lectura trajo el neto antes como después.
function normalizarBonificacion(p) {
  if (!p || !Array.isArray(p.otros_conceptos)) return p;
  const esBon = o => (Number(o.monto) || 0) < 0 && (o.tipo === 'otro' || /bonif|descuento|\bdto\b|dcto/i.test(String(o.concepto || '')));
  const bon = p.otros_conceptos.filter(esBon);
  if (!bon.length) return p;
  const desc = bon.reduce((a, o) => a + Math.abs(Number(o.monto) || 0), 0);
  let tn = Number(p.total_sin_iva) || 0;
  const ti = Number(p.total_iva) || 0;
  const al = (p.ivas || []).filter(x => Number(x.monto));
  // IVA esperado según qué neto: si hay una sola alícuota se compara con
  // ella; con varias no se puede saber la base, se decide por los ítems.
  const pct = al.length === 1 ? Number(al[0].porcentaje) || 0 : 0;
  const cierra = base => pct && Math.abs(base * pct / 100 - ti) <= Math.max(2, ti * 0.005);
  const sumItems = (p.items || []).reduce((a, i) => a + (Number(i.monto_sin_iva) || 0), 0);
  if (pct && !cierra(tn) && cierra(tn - desc)) tn = tn - desc;            // vino el neto ANTES del descuento
  else if (!pct && sumItems && Math.abs(sumItems - tn) <= 2) tn = tn - desc;  // tn = suma de ítems = antes
  else if (!(cierra(tn) || Math.abs(sumItems - desc - tn) <= 2)) return p;     // no se entiende: no tocar
  tn = Math.round(tn * 100) / 100;
  p.total_sin_iva = tn;
  p.otros_conceptos = p.otros_conceptos.filter(o => !esBon(o));
  // Ítems a prorrata para que sumen el neto
  if (sumItems > 0 && Math.abs(sumItems - tn) > 0.01) {
    const f = tn / sumItems;
    let acum = 0;
    p.items.forEach((it, i) => {
      if (i === p.items.length - 1) it.monto_sin_iva = Math.round((tn - acum) * 100) / 100;
      else { it.monto_sin_iva = Math.round((Number(it.monto_sin_iva) || 0) * f * 100) / 100; acum += it.monto_sin_iva; }
    });
  }
  p.bonificacion = { monto: Math.round(desc * 100) / 100, concepto: bon.map(o => o.concepto).filter(Boolean).join(', ') || 'Bonificación' };
  return p;
}

function expandirFactura(d) {
  if (!d || typeof d !== 'object') return d;
  if ('fecha_factura' in d || 'total_sin_iva' in d) return d;   // formato largo
  const TIPO = { p: 'percepcion', i: 'impuesto', x: 'otro' };
  const num = v => (v == null || v === '' ? null : Number(v));
  const item = x => Array.isArray(x)
    ? { descripcion: x[0] ?? null, monto_sin_iva: num(x[1]) || 0, cantidad: num(x[2]) || 1, codigo: x[3] ? String(x[3]).trim() || null : null }
    : { descripcion: (x && (x.descripcion ?? x.d)) ?? null, monto_sin_iva: num(x && (x.monto_sin_iva ?? x.m)) || 0, cantidad: num(x && (x.cantidad ?? x.q)) || 1, codigo: (x && x.codigo) ? String(x.codigo).trim() || null : null };
  const otro = x => Array.isArray(x)
    ? { concepto: x[0] ?? null, monto: num(x[1]) || 0, tipo: TIPO[x[2]] || x[2] || 'otro', ...(num(x[3]) ? { porcentaje: num(x[3]) } : {}) }
    : { concepto: (x && (x.concepto ?? x.c)) ?? null, monto: num(x && (x.monto ?? x.m)) || 0, tipo: TIPO[x && x.tipo] || (x && x.tipo) || 'otro' };
  return {
    fecha_factura: d.f ?? null,
    numero_factura: d.n ?? null,
    letra: d.l ?? null,
    proveedor: d.p ?? null,
    cuit: d.c ?? null,
    orden_compra_leida: d.oc ? String(d.oc).trim() || null : null,
    total_sin_iva: num(d.tn) || 0,
    total_iva: num(d.ti) || 0,
    total_impreso: num(d.t),
    // Alícuotas discriminadas: [[21, 103281.87], [10.5, 700777.52]].
    // Muchas facturas de ferretería/agro mezclan 21% y 10,5%; Flexxus
    // acepta varias y hasta ahora se mandaba todo como 21%.
    ivas: Array.isArray(d.iv)
      ? d.iv.map(x => Array.isArray(x)
            ? { porcentaje: num(x[0]) || 0, monto: num(x[1]) || 0 }
            : { porcentaje: num(x && x.porcentaje) || 0, monto: num(x && x.monto) || 0 })
          .filter(x => x.monto)
      : [],
    items: Array.isArray(d.i) ? d.i.map(item) : [],
    otros_conceptos: Array.isArray(d.o) ? d.o.map(otro) : [],
  };
}
 
// Plan de cuentas completo para sub-seleccionar la cuenta en CUALQUIER clase
// de comprobante (Bienes de uso ya usa /rubros-bienes-uso con el prefijo 121;
// Servicios/Otros/Locaciones/Nacionalizaciones necesitan el resto del plan).
router.get('/api/compras/plan-cuentas', auth, async (req, res) => {
  try {
    const { listarPlanCuentas } = require('./flexxus');
    // ?refrescar=1 saltea la caché de 6 h (útil después de tocar la paginación:
    // si no, la respuesta cortada seguía viva 6 horas).
    const forzar = ['1', 'true', 'si'].includes(String(req.query.refrescar || '').toLowerCase());
    const { cuentas, ruta, base, sondeo } = await listarPlanCuentas(forzar);
    const pref = String(req.query.prefijo || '').trim();
    const filtradas = pref ? cuentas.filter(c => c.codigo.startsWith(pref)) : cuentas;
    // Las cuentas de movimiento son las hojas: si el API no marca "imputable",
    // se toman las que no son prefijo de ninguna otra (no tienen hijas).
    const conMarca = filtradas.some(c => c.imputable !== null);
    const hojas = conMarca ? filtradas.filter(c => c.imputable)
      : filtradas.filter(c => !filtradas.some(o => o.codigo !== c.codigo && o.codigo.startsWith(c.codigo)));
    // Diagnóstico: cuántas cuentas por grupo y qué aportó cada variante del
    // sondeo. Sirve para ver de una si el plan vino completo o cortado.
    const por_grupo = {};
    for (const c of cuentas) { const g = c.codigo.slice(0, 3); por_grupo[g] = (por_grupo[g] || 0) + 1; }
    res.json({
      ruta, total: cuentas.length, primera_pagina: base, por_grupo,
      sondeo: (sondeo || []).filter(s => s.nuevas > 0 || s.error),
      cuentas: hojas.length ? hojas : filtradas,
    });
  } catch (err) {
    console.error('plan-cuentas:', err.message);
    res.status(500).json({ error: 'No pude leer el plan de cuentas' });
  }
});
 
// TODOS los centros de costo de Flexxus (el GET plano suele traer solo los
// activos: por eso LA DESEADA, PROVINCIA y otros aparecen "sin número").
// Cruza contra la tabla centros_costo del panel y dice qué falta de cada lado.
router.get('/api/compras/centroscosto-flexxus', auth, async (req, res) => {
  try {
    const norm = (t) => String(t || '').toUpperCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
    const { listarCentrosCostoTodos } = require('./flexxus');
    // forzar: este endpoint es el botón "🔍 Ver códigos en Flexxus" de Maestros,
    // ahí sí se quiere relectura fresca (el resto usa la caché de 6 h).
    const { centros, intentos } = await listarCentrosCostoTodos(true);
    const { data: locales } = await supabase.from('centros_costo').select('nombre, codigo_flexxus, activo');
    const porNombre = new Map((locales || []).map(l => [norm(l.nombre), l]));
    const enFlexxus = centros.map(c => {
      const loc = porNombre.get(norm(c.descripcion));
      return {
        codigo: c.codigo,
        descripcion: c.descripcion,
        activo: c.activo,
        en_panel: !!loc,
        codigo_en_panel: loc ? (loc.codigo_flexxus ?? null) : null,
        coincide: !!(loc && Number(loc.codigo_flexxus) === Number(c.codigo)),
      };
    });
    const nombresFlexxus = new Set(centros.map(c => norm(c.descripcion)));
    const soloEnPanel = (locales || [])
      .filter(l => !nombresFlexxus.has(norm(l.nombre)))
      .map(l => ({ nombre: l.nombre, codigo_flexxus: l.codigo_flexxus ?? null, activo: l.activo }));
    res.json({
      total_flexxus: centros.length,
      intentos,
      centros: enFlexxus,
      sin_codigo_en_panel: enFlexxus.filter(c => c.en_panel && c.codigo_en_panel == null),
      desajustados: enFlexxus.filter(c => c.en_panel && c.codigo_en_panel != null && !c.coincide),
      solo_en_panel: soloEnPanel,
    });
  } catch (err) {
    console.error('centroscosto-flexxus:', err.message);
    res.status(500).json({ error: err.message || 'No pude leer los centros de costo' });
  }
});
 
// Escribe en la tabla del panel los códigos que faltan (match exacto por
// nombre normalizado). No pisa códigos ya cargados salvo forzar=true.
router.post('/api/compras/centroscosto-sincronizar', auth, async (req, res) => {
  try {
    const forzar = !!(req.body || {}).forzar;
    const norm = (t) => String(t || '').toUpperCase()
      .normalize('NFD').replace(/[\u0300-\u036f]/g, '')
      .replace(/[^A-Z0-9]/g, ' ').replace(/\s+/g, ' ').trim();
    const { listarCentrosCostoTodos } = require('./flexxus');
    const { centros } = await listarCentrosCostoTodos(true);
    const porNombre = new Map(centros.map(c => [norm(c.descripcion), c.codigo]));
    const { data: locales } = await supabase.from('centros_costo').select('id, nombre, codigo_flexxus');
    const cambios = [];
    for (const l of (locales || [])) {
      const cod = porNombre.get(norm(l.nombre));
      if (cod == null) continue;
      if (l.codigo_flexxus != null && !forzar && Number(l.codigo_flexxus) === Number(cod)) continue;
      if (l.codigo_flexxus != null && !forzar) continue;
      const { error } = await supabase.from('centros_costo').update({ codigo_flexxus: cod }).eq('id', l.id);
      if (!error) cambios.push({ nombre: l.nombre, codigo: cod });
    }
    res.json({ actualizados: cambios.length, cambios });
  } catch (err) {
    console.error('centroscosto-sincronizar:', err.message);
    res.status(500).json({ error: err.message || 'No pude sincronizar' });
  }
});
 
// Diagnóstico de la API de IA: prueba la key REAL que usa el server (la de
// Railway) con una llamada mínima y muestra sus últimos caracteres, para poder
// compararla con la del console de Anthropic cuando el saldo "está pero no anda"
// (suele ser otra organización o un workspace con límite de gasto en 0).
router.get('/api/compras/diag-ia', auth, async (req, res) => {
  const key = String(process.env.ANTHROPIC_API_KEY || '');
  const out = {
    key_presente: !!key,
    key_termina_en: key ? '…' + key.slice(-6) : null,
    key_largo: key.length,
    modelo_rapido: MODEL_FACTURAS_RAPIDO,
    modelo_respaldo: MODEL_FACTURAS,
    pruebas: [],
  };
  for (const modelo of [MODEL_FACTURAS_RAPIDO, MODEL_FACTURAS]) {
    try {
      const r = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'content-type': 'application/json' },
        body: JSON.stringify({ model: modelo, max_tokens: 5, messages: [{ role: 'user', content: 'ok' }] }),
      });
      const d = await r.json();
      out.pruebas.push({
        modelo,
        http: r.status,
        ok: !d.error,
        error: d.error ? (d.error.type + ': ' + String(d.error.message || '').slice(0, 160)) : null,
      });
    } catch (e) {
      out.pruebas.push({ modelo, ok: false, error: 'fallo de red: ' + e.message });
    }
  }
  console.log('[diag-ia]', JSON.stringify(out));
  res.json(out);
});
 
router.post('/api/compras/extract', auth, async (req, res) => {
  const t0 = Date.now();
  try {
    const { fileData, fileType } = req.body || {};
    // Facturas de VARIAS PÁGINAS: llegan como `paginas`, un array de
    // {data, type}. Se mandan todas juntas en el mismo mensaje — el modelo
    // lee la factura completa y devuelve UN solo JSON. Compatible con el
    // envío de una sola página de siempre.
    const paginas = Array.isArray(req.body && req.body.paginas) && req.body.paginas.length
      ? req.body.paginas
      : (fileData ? [{ data: fileData, type: fileType }] : []);
    if (!paginas.length) return res.status(400).json({ error: 'Falta el archivo' });
    if (paginas.length > 6) return res.status(422).json({ error: 'Máximo 6 páginas por factura' });
 
    const aParte = (pg) => {
      const esImg = pg.type && String(pg.type).startsWith('image/');
      return esImg
        ? { type: 'image',    source: { type: 'base64', media_type: pg.type, data: pg.data } }
        : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pg.data } };
    };
    const partes = paginas.map(aParte);
    // 7-oct: con una sola foto, el panel manda además una AMPLIACIÓN de la
    // mitad de abajo (pie con IVA, percepciones y total), para leer esos
    // números con el doble de resolución.
    const pie = req.body && req.body.pie && req.body.pie.data && paginas.length === 1 ? req.body.pie : null;
    if (pie) {
      partes.push({ type: 'text', text: 'La imagen siguiente es una AMPLIACIÓN de la mitad de abajo de la MISMA factura ' +
        '(no es otra página). Usala para leer con precisión el pie: neto, alícuotas de IVA, percepciones con su %, y total.' });
      partes.push(aParte(pie));
    }
    const part = partes[0];   // compatibilidad con el resto del handler
    // FORMATO COMPACTO: claves de 1-2 letras y los ítems como arrays. El
    // grueso del tiempo de extracción son los tokens que el modelo ESCRIBE;
    // con este formato una factura de 10 ítems escribe la mitad. Se remapea
    // acá abajo al formato de siempre, así el resto del sistema no cambia.
    const prompt = (paginas.length > 1
        ? `Te paso ${paginas.length} imágenes: son las PÁGINAS DE UNA MISMA FACTURA, en orden. ` +
          'Leelas todas juntas como un solo documento: los ítems se acumulan de todas las páginas y ' +
          'los totales están en la última. Cabecera (proveedor, CUIT, número, fecha) una sola vez, ' +
          'sin repetir. Devolvé UN SOLO JSON para la factura completa.\n\n'
        : '') +
      'Leé esta factura argentina y devolvé ÚNICAMENTE este JSON, sin backticks ni texto:\n' +
      '{"f":"YYYY-MM-DD","n":"numero","l":"A|B|C","p":"razon social emisor","c":"cuit emisor",' +
      '"oc":"numero de orden de compra o null",' +
      '"tn":neto_sin_iva,"ti":iva_total,"iv":[[porcentaje,monto]],"t":total_impreso,' +
      '"i":[["descripcion",monto_sin_iva,cantidad,"codigo"]],' +
      '"o":[["concepto",monto,"p|i|x",porcentaje_o_null]]}\n' +
      '- "f": las fechas argentinas son DÍA/MES/AÑO: "01/10/2026" es el 1 de OCTUBRE → "2026-10-01".\n' +
      '- "t": el TOTAL final impreso en la factura (Total / Importe Total). Sirve para controlar.\n' +
      '- En "o", el 4º campo es el porcentaje impreso al lado del concepto si figura ' +
      '("Percep. IIBB. Cba 4,00 %" → 4); si no figura, null.\n' +
      '- Leé cada número DÍGITO POR DÍGITO: en fotos es fácil confundir 1/7, 3/8, 5/6, 6/0. ' +
      'Si una alícuota dice 21% el IVA tiene que ser ≈ neto × 0,21; si una percepción dice 4% su monto ' +
      'tiene que ser ≈ neto × 0,04. Si no cierra, releé el número.\n' +
      'Reglas:\n' +
      '- Números sin separador de miles. Campo ilegible: null. Sin ítems: "i":[]. Sin otros: "o":[].\n- cantidad = la CANTIDAD facturada del ítem (columna Cant./Un.). Si no figura o es ilegible: 1. El monto_sin_iva sigue siendo el TOTAL del renglón, NO el precio unitario.\n' +
      '- "p": razón social del EMISOR transcripta EXACTA carácter por carácter (si dice COCCONI es ' +
      'COCCONI, no corrijas apellidos). Nunca el nombre de fantasía/logo si figura la razón social. ' +
      'ECOSERVICE (CUIT 30-70793029-9) es el CLIENTE: jamás va como emisor ni su CUIT en "c".\n' +
      '- "c": CUIT del emisor, dígito por dígito.\n' +
      '- "oc": el NÚMERO DE ORDEN DE COMPRA que el proveedor copió en la factura, si figura. Buscalo ' +
      'en el encabezado, en observaciones o en la referencia: "OC-2026-0041", "Orden de compra N° 41", ' +
      '"O/C 2026-0041", "OC: 0041", "Su pedido: OC-2026-0041", "Ref. OC 41". Transcribilo tal cual ' +
      'está impreso. Si no figura ninguna referencia a orden de compra: null. NO confundas con el N° ' +
      'de remito, de pedido interno del proveedor ni de presupuesto.\n' +
      '- Cada ítem lleva 4 campos: descripción, monto, cantidad y el CÓDIGO de artículo si la ' +
      'factura lo imprime (columna Código/Art./Cód.); si no hay, "". El código sirve para cruzar con ' +
      'la orden de compra.\n' +
      '- "l": la letra sola impresa en el recuadro grande del centro (C = monotributista). Si no se ve, null.\n' +
      '- PROHIBIDO tomar como ítem o concepto las líneas de TOTALES del pie ("Subtotal", "Total", ' +
      '"Importe Total", "Total a pagar", "Neto Gravado", "IVA 21%", "Importe Otros Tributos"): son ' +
      'sumas de lo anterior, meterlas duplica la factura.\n' +
      '- Los datos fiscales del encabezado (CUIT, Ingresos Brutos, Inicio de Actividades, condición ' +
      'IVA, CAE) son identificación, NUNCA montos.\n' +
      '- Cada ítem lleva SOLO su importe sin IVA. El IVA no va por ítem.\n' +
      '- "iv" = las ALÍCUOTAS DE IVA discriminadas en el pie, una por cada tasa distinta: ' +
      '[[21,103281.87],[10.5,700777.52]]. Muchas facturas tienen DOS (21% y 10,5%) y hay que ' +
      'traer las dos por separado, con su porcentaje exacto. "ti" sigue siendo la SUMA de todas. ' +
      'Si hay una sola alícuota igual poné "iv":[[21,monto]]. Factura C o sin IVA: "iv":[].\n' +
      '- Factura C: no discrimina IVA → "ti":0 y el importe completo de cada ítem en su monto.\n' +
      '- La suma de los montos de "i" tiene que dar "tn".\n' +
      '- "o" = SOLO cargos extra reales que no son neto ni IVA: percepciones (IIBB de cualquier ' +
      'provincia, percepción IVA, ganancias) → "p"; impuestos/tasas (sellados, tasa SSN, servicios ' +
      'sociales, gastos notariales, impuestos internos, tasa municipal) → "i"; el resto ' +
      '(bonificaciones y descuentos con monto negativo) → "x". El concepto, tal como figura.\n' +
      '- BONIFICACIÓN o DESCUENTO general sobre el subtotal ("Subtotal 84.629,43 · Bonificación -10% ' +
      '-8.462,94 · Subtotal 76.166,49 · IVA 21%"): "tn" es el neto DESPUÉS del descuento (el que lleva ' +
      'el IVA, 76166.49); los ítems van con su importe impreso tal cual; la bonificación va en "o" como ' +
      '["Bonificación 10%",-8462.94,"x",-10].\n' +
      '- Si el total dice solo "Percepciones" pero en otra parte de la factura (abajo, en letra chica) ' +
      'aparece el detalle, p. ej. "Percepciones: IIBB CBA (LUA) [12 - 4,00]", el concepto es ESE detalle ' +
      '("Percepción IIBB CBA"), no la palabra suelta "Percepciones". Si hay varias, una entrada por cada una.\n' +
      '- Facturas de COMBUSTIBLE (GNG, Servi Sud, Puma, Shell, YPF): el pie trae columnas como ' +
      '"Perc. IIBB Cordoba | ITC Ley 23966x | CO2 | Tasa Vial". Leé cada importe DEBAJO DE SU TÍTULO, ' +
      'columna por columna. Si una columna dice 0,00, ese concepto es 0 (no lo pongas). No corras los ' +
      'valores: el ITC siempre es mucho más grande que el CO2.\n' +
      '- La suma de los montos de "iv" tiene que dar "ti".\n' +
      '- VERIFICACIÓN FINAL: tn + ti + suma de "o" tiene que dar EXACTAMENTE el "Importe Total" ' +
      'impreso. Si no cierra, casi siempre metiste un subtotal como concepto: corregilo antes de responder.';
    // Parseo a prueba de balas: el modelo puede devolver el JSON tal cual, o
    // repetir la llave del prefill ("{{…}"), o envolverlo en backticks, o
    // dejar texto colgado. Se prueban todas las variantes antes de rendirse.
    function parseJsonFactura(bruto) {
      const base = String(bruto || '').replace(/```json|```/g, '').trim();
      const candidatos = [];
      const empuja = (t) => {
        t = String(t || '').trim();
        if (!t) return;
        candidatos.push(t);
        const i = t.indexOf('{'), f = t.lastIndexOf('}');
        if (i >= 0 && f > i) candidatos.push(t.slice(i, f + 1));
      };
      empuja(base);                                    // ya viene completo
      empuja('{' + base);                              // faltaba la llave del prefill
      empuja(base.replace(/^\{+/, '{'));               // llegó duplicada: {{…}
      empuja('{' + base.replace(/^\{+/, ''));
      for (const c of candidatos) {
        try { const o = JSON.parse(c); if (o && typeof o === 'object') return o; } catch (e) {}
      }
      return null;
    }
 
    // Un intento contra un modelo. PREFILL '{': el modelo arranca obligado
    // dentro del JSON, así no puede contestar en prosa ("No puedo leer…"),
    // que era la causa real de "No se pudo extraer" (respuestas de ~125 tokens).
    async function intentoExtraccion(modelo) {
      const t1 = Date.now();
      const resp = await fetch('https://api.anthropic.com/v1/messages', {
        method: 'POST',
        headers: {
          'x-api-key':         process.env.ANTHROPIC_API_KEY,
          'anthropic-version': '2023-06-01',
          'content-type':      'application/json',
        },
        // 7-oct: Sonnet 4.6 rechaza el prefill ("does not support assistant
        // message prefill") y la relectura fallaba en 0,1 s sin que nadie lo
        // notara. El prefill y temperature solo van para Haiku; el JSON de los
        // otros se pesca igual con parseJsonFactura.
        body: JSON.stringify({
          model:      modelo,
          max_tokens: 2500,   // con el formato compacto sobra para 30+ ítems
          ...(/haiku/i.test(modelo) ? { temperature: 0 } : {}),
          messages: [
            // Texto ANTES que la imagen y con cache_control: las reglas son
            // estáticas, así que de la 2ª factura de la tanda en adelante el
            // modelo las toma de caché en vez de reprocesarlas (ventana ~5 min).
            { role: 'user',      content: [{ type: 'text', text: prompt + (/haiku/i.test(modelo) ? '' : '\nRespondé SOLO con el JSON, empezando por "{".'), cache_control: { type: 'ephemeral' } }, ...partes] },
            ...(/haiku/i.test(modelo) ? [{ role: 'assistant', content: '{' }] : []),
          ],
        }),
      });
      const data = await resp.json();
      const crudo = (data.content || []).map(c => c.text || '').join('');
      console.log(`[factura] ${modelo} en ${((Date.now() - t1) / 1000).toFixed(1)}s ` +
        `(${paginas.length > 1 ? paginas.length + ' págs, ' : ''}` +
        `${Math.round(paginas.reduce((a, p) => a + String(p.data || '').length, 0) * 0.75 / 1024)} KB${pie ? ' + pie ' + Math.round(String(pie.data).length * 0.75 / 1024) + ' KB' : ' sin pie'}, ` +
        `${(data.usage && data.usage.input_tokens) || '?'} in / ${(data.usage && data.usage.output_tokens) || '?'} out` +
        ((data.usage && data.usage.cache_read_input_tokens) ? `, ${data.usage.cache_read_input_tokens} de caché` : '') + ')');
      if (data.error) {
        const det = (data.error.message || JSON.stringify(data.error)).slice(0, 160);
        console.error('[factura] error de API con ' + modelo + ': ' + det);
        ultimoMotivo = modelo + ': ' + det;
        return null;
      }
      if (data.stop_reason && data.stop_reason !== 'end_turn') {
        console.error('[factura] stop_reason con ' + modelo + ': ' + data.stop_reason);
        if (data.stop_reason === 'max_tokens') ultimoMotivo = 'la respuesta se cortó por largo';
      }
      const obj = parseJsonFactura(crudo);
      if (!obj) {
        console.error('[factura] respuesta no parseable con ' + modelo + ': ' + JSON.stringify(String(crudo).slice(0, 400)));
        ultimoMotivo = 'respuesta no interpretable: ' + String(crudo).replace(/\s+/g, ' ').slice(0, 120);
        return null;
      }
      try {
        return normalizarBonificacion(expandirFactura(obj));
      } catch (e) {
        console.error('[factura] expandirFactura falló:', e.message);
        ultimoMotivo = 'estructura inesperada en la respuesta';
        return null;
      }
    }
    let ultimoMotivo = '';
    // ¿La lectura sirve? Sin proveedor y sin números no hay nada que guardar.
    const sirve = (p) => !!(p && (p.proveedor || p.cuit) &&
      (p.numero_factura || Number(p.total_sin_iva) > 0 || (p.items || []).length));
 
    let parsed = await intentoExtraccion(MODEL_FACTURAS_RAPIDO);
    if (!sirve(parsed)) {
      console.log('[factura] primer intento insuficiente → reintento con ' + MODEL_FACTURAS);
      const segundo = await intentoExtraccion(MODEL_FACTURAS);
      if (sirve(segundo) || !parsed) parsed = segundo;
    } else {
      // 7-oct (Acerco): Haiku leyó IVA 57.811,49 por 51.811,46 y percepciones
      // 14.803 / 2.080 por 9.868 / 1.480 de una foto. Los números de una
      // factura se controlan solos (IVA = neto × %, percepción = neto × %,
      // neto + IVA + otros = total). Si no cierran, se relee con el modelo
      // grande y se queda la lectura que cierre mejor.
      const prob = problemasFactura(parsed);
      if (prob.length) {
        console.log('[factura] lectura incoherente (' + prob.join(' | ') + ') → releo con ' + MODEL_FACTURAS);
        const segundo = await intentoExtraccion(MODEL_FACTURAS);
        if (sirve(segundo) && problemasFactura(segundo).length <= prob.length) parsed = segundo;
      }
    }
    console.log(`[factura] total ${((Date.now() - t0) / 1000).toFixed(1)}s`);
    if (!sirve(parsed)) {
      return res.json({ __error: (parsed
        ? 'No pude leer los datos de esta factura (¿foto borrosa o cortada?). Cargala a mano o probá con una imagen más nítida.'
        : 'La lectura automática falló. Completá los campos a mano.')
        + (ultimoMotivo ? ' [' + ultimoMotivo + ']' : '') });
    }
    {
      // ── Defensas duras post-extracción (independientes del prompt) ──
      const avisos = [];
      const RX_TOTAL = /^(sub\s*-?\s*totales?|totales?\b|importe\s+total|total\s+a\s+pagar|neto(\s+gravado)?$|iva(\s*21.*)?$|importe\s+otros\s+tributos|saldo|son\s+pesos)/i;
      if (Array.isArray(parsed.otros_conceptos)) {
        const antes = parsed.otros_conceptos.length;
        parsed.otros_conceptos = parsed.otros_conceptos.filter(c => !RX_TOTAL.test(String(c.concepto || '').trim()));
        if (parsed.otros_conceptos.length !== antes) avisos.push('Descarté líneas de totales que la lectura tomó como conceptos.');
      }
      if (Array.isArray(parsed.items)) {
        const antes = parsed.items.length;
        parsed.items = parsed.items.filter(i => !RX_TOTAL.test(String(i.descripcion || '').trim()));
        if (parsed.items.length !== antes) avisos.push('Descarté líneas de totales que la lectura tomó como ítems.');
      }
      // El CUIT de EcoService jamás es el del proveedor
      if (String(parsed.cuit || '').replace(/\D/g, '') === '30707930299') {
        parsed.cuit = null;
        avisos.push('La lectura trajo el CUIT de EcoService (cliente) como proveedor: revisá el CUIT del emisor.');
      }
      // Coherencia aritmética entre ítems y totales
      const sumaItems = (parsed.items || []).reduce((s, i) => s + (Number(i.monto_sin_iva) || 0), 0);
      if (parsed.total_sin_iva != null && sumaItems > 0 &&
          Math.abs(sumaItems - Number(parsed.total_sin_iva)) > Math.max(1, Number(parsed.total_sin_iva) * 0.005)) {
        avisos.push('Los ítems suman ' + sumaItems.toFixed(2) + ' y el neto leído es ' + Number(parsed.total_sin_iva).toFixed(2) + ': verificá los montos contra el papel.');
      }
      if (corregirPieCombustible(parsed)) avisos.push('Los impuestos del pie venían corridos una columna (Perc. IIBB / ITC / CO2): los acomodé. Verificalo contra el papel.');
      problemasFactura(parsed).forEach(p => avisos.push(p + ' — verificalo contra el papel.'));
      if (parsed.bonificacion) avisos.push(`La factura tiene ${parsed.bonificacion.concepto} de $${parsed.bonificacion.monto.toLocaleString('es-AR', { minimumFractionDigits: 2 })}: ya está descontada del neto y repartida en los ítems (no va aparte a Flexxus).`);
      if (avisos.length) parsed.__avisos = avisos;
      // ── Orden de compra: se busca ACÁ, en el mismo paso del OCR, para que
      // cuando aparezca la pantalla de revisión la vinculación ya esté hecha.
      // 1) por el número que el proveedor copió en la factura; 2) si no lo
      // trae, las abiertas del mismo proveedor; 3) nada → quien carga decide.
      parsed.__orden = await buscarOrdenParaFactura(parsed);
      res.json(parsed);
    }
  } catch (err) {
    console.error('compras extract:', err);
    res.status(500).json({ error: 'Error extrayendo la factura' });
  }
});
 
// Guardar una factura (con su asignación) en la base de compras
// Clave de duplicado: mismo proveedor (por CUIT si hay, si no por nombre) y
// mismo número de factura. Es la regla real: un proveedor no emite dos veces
// el mismo número.
function claveFactura(inv) {
  const num = String(inv.numero_factura || '').replace(/[\s-]/g, '').toUpperCase();
  const prov = String(inv.cuit || inv.proveedor || '').replace(/[\s-]/g, '').toUpperCase();
  return num && prov ? `${prov}|${num}` : null;
}
 
// Chequeo previo: ¿ya existe esta factura? Se llama antes de guardar.
router.post('/api/compras/duplicado', auth, async (req, res) => {
  try {
    const clave = claveFactura(req.body || {});
    if (!clave) return res.json({ duplicado: false });
    const { data, error } = await supabaseCompras.from('facturas').select('*');
    if (error) throw error;
    const existente = (data || []).map(aplanar)
      .filter(f => !f.anulada)
      .find(f => claveFactura(f) === clave);
    res.json(existente
      ? { duplicado: true, factura: { id: existente.id, fecha_factura: existente.fecha_factura,
          proveedor: existente.proveedor, numero_factura: existente.numero_factura,
          total: (Number(existente.total_sin_iva) || 0) + (Number(existente.total_iva) || 0) } }
      : { duplicado: false });
  } catch (err) {
    console.error('compras duplicado:', err);
    res.status(500).json({ error: 'Error verificando duplicados' });
  }
});
 
// ── Comprobantes (PDF/imagen de la factura) ───────────────────
// Se guardan en Supabase Storage, no en la fila: el listado de Compras trae
// las 210 facturas de una, y meter los PDF adentro lo volvería inusable.
// En la fila queda solo la ruta; el archivo se pide aparte al abrir la ficha.
const BUCKET = 'comprobantes';
 
// Sube el comprobante y devuelve la ruta. Se llama al guardar la factura.
async function subirComprobante(fileData, fileType, nombre) {
  if (!fileData) return null;
  try {
    const ext = (fileType || '').startsWith('image/')
      ? (fileType.split('/')[1] || 'jpg').replace('jpeg', 'jpg')
      : 'pdf';
    const ruta = `${new Date().toISOString().slice(0, 7)}/${crypto.randomBytes(8).toString('hex')}.${ext}`;
    const buf = Buffer.from(fileData, 'base64');
    const { error } = await supabaseCompras.storage.from(BUCKET)
      .upload(ruta, buf, { contentType: fileType || 'application/pdf', upsert: false });
    if (error) { console.error('[comprobante] error subiendo:', error.message); return null; }
    console.log(`[comprobante] subido ${ruta} (${Math.round(buf.length / 1024)}kb)`);
    return { ruta, tipo: fileType || 'application/pdf', nombre: nombre || null,
             subido_at: new Date().toISOString() };
  } catch (err) {
    console.error('[comprobante] error subiendo:', err.message || err);
    return null;   // que falle el archivo no debe impedir guardar la factura
  }
}
 
// URL firmada temporal para ver el comprobante (el bucket es privado)
router.get('/api/compras/factura/:id/comprobante', auth, async (req, res) => {
  try {
    const { data: row, error: e0 } = await supabaseCompras
      .from('facturas').select('*').eq('id', req.params.id).single();
    if (e0 || !row) return res.status(404).json({ error: 'Factura inexistente' });
    const inv = aplanar(row);
    if (!inv.comprobante || !inv.comprobante.ruta) {
      return res.status(404).json({ error: 'Esta factura no tiene comprobante adjunto' });
    }
    const { data, error } = await supabaseCompras.storage.from(BUCKET)
      .createSignedUrl(inv.comprobante.ruta, 3600);   // 1 hora
    if (error) throw error;
    res.json({ url: data.signedUrl, tipo: inv.comprobante.tipo, nombre: inv.comprobante.nombre });
  } catch (err) {
    console.error('compras comprobante:', err);
    res.status(500).json({ error: 'Error abriendo el comprobante' });
  }
});
 
// Adjuntar (o reemplazar) el comprobante de una factura ya cargada
router.post('/api/compras/factura/:id/comprobante', auth, async (req, res) => {
  try {
    const { fileData, fileType, fileName } = req.body || {};
    if (!fileData) return res.status(400).json({ error: 'Falta el archivo' });
    const { data: row, error: e0 } = await supabaseCompras
      .from('facturas').select('*').eq('id', req.params.id).single();
    if (e0 || !row) return res.status(404).json({ error: 'Factura inexistente' });
    const inv = aplanar(row);
 
    const comp = await subirComprobante(fileData, fileType, fileName);
    if (!comp) return res.status(500).json({ error: 'No se pudo subir el archivo' });
 
    // Si ya tenía uno, borrar el viejo para no dejar basura
    if (inv.comprobante && inv.comprobante.ruta) {
      await supabaseCompras.storage.from(BUCKET).remove([inv.comprobante.ruta]).catch(() => {});
    }
    const nuevo = { ...inv, comprobante: comp };
    delete nuevo.id; delete nuevo.created_at;
    const { data, error } = await supabaseCompras
      .from('facturas').update({ data: nuevo }).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(aplanar(data));
  } catch (err) {
    console.error('compras adjuntar comprobante:', err);
    res.status(500).json({ error: 'Error adjuntando el comprobante' });
  }
});
 
router.post('/api/compras/factura', auth, async (req, res) => {
  try {
    const inv = req.body || {};
    // El PDF/imagen viaja aparte de los datos; se sube a Storage y en la fila
    // queda solo la ruta.
    const { fileData, fileType, fileName, paginasExtra, ...datos } = inv;
    const comp = await subirComprobante(fileData, fileType, fileName);
    if (comp) datos.comprobante = comp;
    // Facturas de varias hojas: la 1ª es el comprobante principal y el resto
    // quedan como páginas adicionales, así el respaldo está completo.
    if (Array.isArray(paginasExtra) && paginasExtra.length) {
      const extra = [];
      for (let i = 0; i < paginasExtra.length && i < 5; i++) {
        const pg = paginasExtra[i];
        const c = await subirComprobante(pg.data, pg.type, pg.name || `pagina-${i + 2}`);
        if (c) extra.push(c);
      }
      if (extra.length) datos.comprobante_paginas = extra;
    }
 
    const { data, error } = await supabaseCompras
      .from('facturas').insert({ numero_factura: datos.numero_factura || null, data: datos })
      .select().single();
    if (error) throw error;
    const factura = aplanar(data);
 
    // Si la factura vino con orden, la orden se cierra: una OC = una factura
    // (decisión 02-sep). Queda registrado qué factura la cerró y cuánto se
    // apartó de lo cotizado. Best-effort: la factura ya está guardada.
    if (datos.orden_id) {
      try {
        const { data: oc } = await supabaseCompras.from('ordenes_compra').select('*').eq('id', datos.orden_id).single();
        if (oc && oc.estado !== 'facturada') {
          const total = (Number(datos.total_sin_iva) || 0) + (Number(datos.total_iva) || 0);
          const dif = ORD.diferenciaVsCotizado(aplanar(oc), total);
          const d2 = { ...(oc.data || {}), facturada: {
            factura_id: factura.id, numero_factura: datos.numero_factura || null,
            total_facturado: total, ...dif, at: new Date().toISOString(), por: req.usuario || null,
            matches: datos.orden_matches || null,
          } };
          await supabaseCompras.from('ordenes_compra').update({ estado: 'facturada', factura_id: factura.id, data: d2 }).eq('id', oc.id);
          factura.orden_cerrada = oc.numero;
          factura.orden_diferencia = dif;
        }
      } catch (e) {
        console.error('[ordenes] no pude cerrar la orden', datos.orden_id, e.message);
        factura.orden_error = e.message;
      }
    }
    res.json(factura);
  } catch (err) {
    console.error('compras crear factura:', err);
    res.status(500).json({ error: 'Error guardando la factura' });
  }
});
 
// Editar una factura ya cargada (corregir montos, proveedor, imputación...)
router.put('/api/compras/factura/:id', auth, async (req, res) => {
  try {
    const inv = req.body || {};
    const { data: prev, error: e0 } = await supabaseCompras
      .from('facturas').select('*').eq('id', req.params.id).single();
    if (e0 || !prev) return res.status(404).json({ error: 'Factura inexistente' });
    // Se preservan los campos que el panel no manda (notas de crédito, etc.)
    const anterior = aplanar(prev);
    const nuevo = { ...anterior, ...inv, id: undefined, created_at: undefined,
      editadoAt: new Date().toISOString() };
    delete nuevo.id; delete nuevo.created_at;
    const { data, error } = await supabaseCompras
      .from('facturas')
      .update({ numero_factura: nuevo.numero_factura || null, data: nuevo })
      .eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(aplanar(data));
  } catch (err) {
    console.error('compras editar factura:', err);
    res.status(500).json({ error: 'Error editando la factura' });
  }
});
 
// ANULAR en Flexxus el comprobante de una factura ya imputada. No borra nada
// del panel: devuelve si Flexxus la anuló (verificado releyendo el asiento) o
// el detalle de por qué no pudo, y el panel decide qué hacer.
router.post('/api/compras/facturas/:id/flexxus-anular', auth, async (req, res) => {
  try {
    const { data: fila } = await supabaseCompras.from('facturas')
      .select('*').eq('id', req.params.id).single();
    if (!fila) return res.status(404).json({ error: 'Factura inexistente' });
    const f = fila.data || {};
    if (!f.flexxus || !f.flexxus.ok) return res.status(422).json({ error: 'La factura no está imputada en Flexxus.' });
    const { anularComprobanteCompra } = require('./flexxus');
    const r = await anularComprobanteCompra(f);
    if (r.ok) {
      // Queda registrado por si no se borra la factura del panel
      const flexxus = { ...f.flexxus, anulada: true, anulada_at: new Date().toISOString(), anulada_por: req.usuario || 'panel', anulada_via: r.via };
      await supabaseCompras.from('facturas').update({ data: { ...f, flexxus } }).eq('id', req.params.id);
    }
    res.json(r);
  } catch (err) {
    console.error('flexxus anular:', err.message);
    res.status(500).json({ error: err.message || 'No pude anular el comprobante en Flexxus' });
  }
});
 
router.delete('/api/compras/factura/:id', auth, async (req, res) => {
  try {
    // Borrar también el comprobante del bucket, para no dejar archivos huérfanos
    const { data: row } = await supabaseCompras
      .from('facturas').select('*').eq('id', req.params.id).single();
    const inv = row ? aplanar(row) : null;
    if (inv && inv.comprobante && inv.comprobante.ruta) {
      const { error: eDel } = await supabaseCompras.storage.from(BUCKET)
        .remove([inv.comprobante.ruta]);
      if (eDel) console.error('[comprobante] no pude borrar el archivo:', eDel.message);
    }
    const { error } = await supabaseCompras.from('facturas').delete().eq('id', req.params.id);
    if (error) throw error;
    // Si esta factura había cerrado una orden, la orden vuelve a abierta: si
    // no, quedaría "facturada" apuntando a una factura que ya no existe y la
    // factura real, cuando se recargue, no la encontraría.
    if (inv && inv.orden_id) {
      try {
        const { data: oc } = await supabaseCompras.from('ordenes_compra').select('data').eq('id', inv.orden_id).single();
        const d2 = { ...((oc && oc.data) || {}), facturada: null, reabierta_at: new Date().toISOString(), reabierta_motivo: 'se borró la factura ' + (inv.numero_factura || '') };
        await supabaseCompras.from('ordenes_compra').update({ estado: 'abierta', factura_id: null, data: d2 }).eq('id', inv.orden_id);
      } catch (e) { console.error('[ordenes] no pude reabrir la orden', inv.orden_id, e.message); }
    }
    res.json({ ok: true });
  } catch (err) {
    console.error('compras borrar factura:', err);
    res.status(500).json({ error: 'Error borrando la factura' });
  }
});
 
// Nota de crédito: descuenta sobre una factura ya cargada. Se guarda DENTRO de
// la factura (array `notas_credito`), así el neto siempre se calcula contra su
// factura y no queda un documento suelto que haya que cruzar después.
router.post('/api/compras/factura/:id/nota-credito', auth, async (req, res) => {
  try {
    const nc = req.body || {};
    const neto = Number(nc.total_sin_iva) || 0;
    const iva  = Number(nc.total_iva) || 0;
    if (neto <= 0 && iva <= 0) return res.status(400).json({ error: 'La nota de crédito tiene que tener un monto' });
 
    const { data: prev, error: e0 } = await supabaseCompras
      .from('facturas').select('*').eq('id', req.params.id).single();
    if (e0 || !prev) return res.status(404).json({ error: 'Factura inexistente' });
    const inv = aplanar(prev);
 
    const notas = Array.isArray(inv.notas_credito) ? inv.notas_credito.slice() : [];
    // No se puede acreditar más que el total de la factura
    const totalFactura = (Number(inv.total_sin_iva) || 0) + (Number(inv.total_iva) || 0);
    const yaAcreditado = notas.reduce((s, n) =>
      s + (Number(n.total_sin_iva) || 0) + (Number(n.total_iva) || 0), 0);
    if (yaAcreditado + neto + iva > totalFactura + 0.01) {
      return res.status(400).json({
        error: `La nota supera el saldo de la factura. Total ${totalFactura.toFixed(2)}, ya acreditado ${yaAcreditado.toFixed(2)}.` });
    }
 
    notas.push({
      id: crypto.randomBytes(6).toString('hex'),
      fecha: nc.fecha || new Date().toISOString().slice(0, 10),
      numero: nc.numero || null,
      motivo: nc.motivo || null,
      total_sin_iva: neto,
      total_iva: iva,
      created_at: new Date().toISOString(),
    });
    const nuevo = { ...inv, notas_credito: notas };
    delete nuevo.id; delete nuevo.created_at;
 
    const { data, error } = await supabaseCompras
      .from('facturas').update({ data: nuevo }).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(aplanar(data));
  } catch (err) {
    console.error('compras nota credito:', err);
    res.status(500).json({ error: 'Error guardando la nota de crédito' });
  }
});
 
router.delete('/api/compras/factura/:id/nota-credito/:ncid', auth, async (req, res) => {
  try {
    const { data: prev, error: e0 } = await supabaseCompras
      .from('facturas').select('*').eq('id', req.params.id).single();
    if (e0 || !prev) return res.status(404).json({ error: 'Factura inexistente' });
    const inv = aplanar(prev);
    const notas = (inv.notas_credito || []).filter(n => String(n.id) !== String(req.params.ncid));
    const nuevo = { ...inv, notas_credito: notas };
    delete nuevo.id; delete nuevo.created_at;
    const { data, error } = await supabaseCompras
      .from('facturas').update({ data: nuevo }).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(aplanar(data));
  } catch (err) {
    console.error('compras borrar nota credito:', err);
    res.status(500).json({ error: 'Error borrando la nota de crédito' });
  }
});
 
// ── COMBUSTIBLE · Conciliación con listados del proveedor ──────
// El proveedor (Ferreyra, SERVISUD...) emite un listado consolidado del período.
// Reintentar SOLO la apropiación de centro de costo de una factura ya
// imputada (sin reimputar el comprobante). Usa el asiento guardado.
router.post('/api/compras/facturas/:id/flexxus-centrocosto', auth, async (req, res) => {
  try {
    const { data: fila, error: e0 } = await supabaseCompras.from('facturas')
      .select('*').eq('id', req.params.id).single();
    if (e0 || !fila) return res.status(404).json({ error: 'Factura inexistente' });
    const f = fila.data || {};
    if (!f.flexxus || !f.flexxus.ok) return res.status(422).json({ error: 'La factura no está imputada en Flexxus todavía.' });
    const cc0 = f.flexxus.centro_costo || {};
    const numeroasiento = cc0.numeroasiento ?? f.flexxus.numeroasiento ?? null;
    if (numeroasiento == null) {
      return res.status(422).json({ error: 'No tengo guardado el número de asiento de esta imputación (es anterior a esta función). Anulá el comprobante en Flexxus y reimputá.' });
    }
    const { apropiarCentroCosto } = require('./flexxus');
    const { data: objs } = await supabase.from('centros_costo').select('nombre, codigo_flexxus');
    const cc = await apropiarCentroCosto(f, { respuesta: { numeroasiento } }, objs || []);
    const flexxus = { ...f.flexxus, centro_costo: cc };
    await supabaseCompras.from('facturas')
      .update({ data: { ...f, flexxus } }).eq('id', req.params.id);
    res.json({ ok: true, centro_costo: cc });
  } catch (err) {
    console.error('flexxus centrocosto retry:', err.message);
    res.status(500).json({ error: err.message || 'No pude apropiar el centro de costo' });
  }
});
 
// PASO DE REVISIÓN del centro de costo ANTES de imputar. Una vez imputada la
// factura ya no se puede editar, así que acá se muestra exactamente el reparto
// que se va a mandar, con el código de cada objetivo CONTRASTADO contra la
// lista real de centros de costo de Flexxus.
router.get('/api/compras/facturas/:id/centrocosto-preview', auth, async (req, res) => {
  try {
    const { data: fila } = await supabaseCompras.from('facturas')
      .select('*').eq('id', req.params.id).single();
    if (!fila) return res.status(404).json({ error: 'Factura inexistente' });
    const f = fila.data || {};
    const { repartoCentroCosto, listarCentrosCostoTodos } = require('./flexxus');
    const { data: objs } = await supabase.from('centros_costo').select('nombre, codigo_flexxus');
    const r = repartoCentroCosto(f, objs || []);
    // Contraste contra Flexxus: que el código exista y con qué nombre figura allá
    let centrosFlx = null, motivoFlx = null;
    // Lista COMPLETA: el GET plano pagina en 42 y marcaba como inexistentes
    // códigos válidos (LA DESEADA 57, PROVINCIA 62) — falso positivo.
    try { centrosFlx = (await listarCentrosCostoTodos()).centros; }
    catch (e) { motivoFlx = e.message; }
    // Si algún código del reparto NO está en la lista, puede ser que la lista
    // esté vieja: se guarda 6 h. Un centro creado hoy en Flexxus (el 74 de
    // O-TEK, 18-sep) aparecía como inexistente. Antes de decir "no existe"
    // se relee Flexxus una vez, fresco.
    if (centrosFlx) {
      const r0 = repartoCentroCosto(f, objs || []);
      const falta = (r0.reparto || []).some(x => x.codigocentrocosto != null &&
        !centrosFlx.some(c => c.codigo === Number(x.codigocentrocosto)));
      if (falta) {
        try { centrosFlx = (await listarCentrosCostoTodos(true)).centros; } catch (e) { /* queda la lista que había */ }
      }
    }
    const total = (Number(f.total_sin_iva) || 0);
    const pesoTot = (r.reparto || []).reduce((s, x) => s + (Number(x.peso) || 0), 0) || 1;
    const filas = (r.reparto || []).map(x => {
      const enFlx = centrosFlx ? centrosFlx.find(c => c.codigo === Number(x.codigocentrocosto)) : null;
      return {
        objetivo: x.objetivo,
        codigo: x.codigocentrocosto,
        porcentaje: x.porcentaje,
        monto: Math.round(total * (Number(x.peso) || 0) / pesoTot * 100) / 100,
        nombre_flexxus: enFlx ? enFlx.descripcion : null,
        existe: centrosFlx ? !!enFlx : null,
      };
    });
    res.json({
      ok: r.ok, motivo: r.motivo || null, sin_codigo: r.sin_codigo || [],
      modo: f.assignmentMode === 'per-item' ? 'per-item' : 'total',
      reparto: filas,
      suma: Math.round(filas.reduce((s, x) => s + (Number(x.porcentaje) || 0), 0) * 100) / 100,
      flexxus_leido: !!centrosFlx, motivo_flexxus: motivoFlx,
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'No pude armar la vista previa del centro de costo' });
  }
});
 
// TODO EL PREVIO DE UNA (10-ago): el panel hacía 4 viajes EN SERIE antes de
// imputar — flexxus-preview → proveedor-ficha → rubros-bienes-uso →
// centrocosto-preview — y cada uno vuelve a hablar con Flexxus. Acá se resuelven
// EN PARALELO en el server (que está al lado de Flexxus) y viajan juntos al
// navegador. El panel lo dispara APENAS abre el detalle de la factura, así que
// cuando se aprieta "Imputar" la data ya está y el modal abre al instante.
router.get('/api/compras/facturas/:id/flexxus-previo', auth, async (req, res) => {
  const t0 = Date.now();
  try {
    const { data: fila } = await supabaseCompras.from('facturas')
      .select('*').eq('id', req.params.id).single();
    if (!fila) return res.status(404).json({ error: 'Factura inexistente' });
    const f = fila.data || {};
    const letra = String(req.query.letra || f.letra || 'A').toUpperCase();
    const flx = require('./flexxus');
    const cuitP = String(f.cuit || '').replace(/\D/g, '');
 
    // Todo junto: nada de esto depende de lo otro. Cada parte se cronometra
    // (partes_ms en la respuesta) para ver de una dónde se va el tiempo.
    const partes_ms = {};
    const medir = (nombre, p) => { const t = Date.now(); return p.finally(() => { partes_ms[nombre] = Date.now() - t; }); };
    const [prev, claseAsig, ficha, rubros, plan, objs, ccFlx] = await Promise.all([
      medir('preview', flx.verificarImputacion(f, letra).catch(e => ({ __error: e.message, __code: e.code || null }))),
      cuitP ? supabaseCompras.from('proveedores_clase').select('codigo_clase, clase_descripcion')
        .eq('cuit', cuitP).maybeSingle().then(r => r.data || null).catch(() => null) : null,
      cuitP ? medir('ficha', flx.fichaProveedorPorCuit(cuitP).catch(() => null)) : null,
      medir('rubros', flx.listarRubrosBienesUso().catch(() => [])),
      medir('plan', flx.listarPlanCuentas().catch(() => ({ cuentas: [] }))),
      supabase.from('centros_costo').select('nombre, codigo_flexxus').then(r => r.data || []).catch(() => []),
      medir('centros', flx.listarCentrosCostoTodos().then(r => r.centros).catch(() => null)),
    ]);
 
    // Preview (mismo shape que /flexxus-preview, para que el panel no cambie)
    const preview = (prev && prev.__error) ? null : { ...prev, clase_asignada: claseAsig, cuit_norm: cuitP || null };
 
    // Centro de costo: mismo cálculo que /centrocosto-preview
    const r = flx.repartoCentroCosto(f, objs);
    const total = Number(f.total_sin_iva) || 0;
    const pesoTot = (r.reparto || []).reduce((s, x) => s + (Number(x.peso) || 0), 0) || 1;
    const filas = (r.reparto || []).map(x => {
      const enFlx = ccFlx ? ccFlx.find(c => c.codigo === Number(x.codigocentrocosto)) : null;
      return {
        objetivo: x.objetivo, codigo: x.codigocentrocosto, porcentaje: x.porcentaje,
        monto: Math.round(total * (Number(x.peso) || 0) / pesoTot * 100) / 100,
        nombre_flexxus: enFlx ? enFlx.descripcion : null,
        existe: ccFlx ? !!enFlx : null,
      };
    });
 
    // Plan de cuentas: solo las cuentas de movimiento (mismas reglas que /plan-cuentas)
    const cuentas = (plan && plan.cuentas) || [];
    const conMarca = cuentas.some(c => c.imputable !== null);
    const hojas = conMarca ? cuentas.filter(c => c.imputable)
      : cuentas.filter(c => !cuentas.some(o => o.codigo !== c.codigo && o.codigo.startsWith(c.codigo)));
 
    res.json({
      letra,
      preview,
      preview_error: prev && prev.__error ? prev.__error : null,
      preview_code: prev && prev.__code ? prev.__code : null,
      ficha: ficha && ficha.existe && ficha.lista ? ficha.lista : null,
      rubros: Array.isArray(rubros) ? rubros : [],
      plan: { total: cuentas.length, cuentas: hojas.length ? hojas : cuentas },
      centrocosto: {
        ok: r.ok, motivo: r.motivo || null, sin_codigo: r.sin_codigo || [],
        modo: f.assignmentMode === 'per-item' ? 'per-item' : 'total',
        reparto: filas,
        suma: Math.round(filas.reduce((s, x) => s + (Number(x.porcentaje) || 0), 0) * 100) / 100,
        flexxus_leido: !!ccFlx,
      },
      ms: Date.now() - t0,
      partes_ms,
    });
    console.log('[flexxus-previo]', req.params.id, (Date.now() - t0) + 'ms', JSON.stringify(partes_ms));
  } catch (err) {
    console.error('flexxus-previo:', err.message);
    res.status(500).json({ error: err.message || 'No pude preparar la imputación' });
  }
});
 
// Verificación previa: a qué proveedor de Flexxus iría la factura y con qué
// número, SIN imputar nada. El panel la muestra antes de confirmar.
router.get('/api/compras/facturas/:id/flexxus-preview', auth, async (req, res) => {
  try {
    const { data: fila, error: e0 } = await supabaseCompras.from('facturas')
      .select('*').eq('id', req.params.id).single();
    if (e0 || !fila) return res.status(404).json({ error: 'Factura inexistente' });
    const { verificarImputacion } = require('./flexxus');
    const v = await verificarImputacion(fila.data || {}, String(req.query.letra || 'A').toUpperCase());
    // Sumamos la clase contable fija del proveedor (si tiene una asignada)
    const cuitP = String((fila.data || {}).cuit || '').replace(/\D/g, '');
    if (cuitP) {
      const { data: pc } = await supabaseCompras.from('proveedores_clase')
        .select('codigo_clase, clase_descripcion').eq('cuit', cuitP).maybeSingle();
      v.clase_asignada = pc || null;
      v.cuit_norm = cuitP;
    }
    res.json(v);
  } catch (err) {
    console.error('flexxus preview:', err.message);
    res.status(500).json({ error: err.message || 'No pude verificar contra Flexxus' });
  }
});
 
// Se extrae con IA, se guarda en remitos_combustible (base compras) y el
// análisis lo cruza contra cargas_combustible (base bot): match por
// numero_remito, fallback patente+fecha — como prevé el ciclo de vida del módulo.
 
router.post('/api/combustible/remito/extract', auth, async (req, res) => {
  const t0 = Date.now();
  try {
    const { fileData, fileType } = req.body || {};
    if (!fileData) return res.status(400).json({ error: 'Falta el archivo' });
    console.log(`[listado] recibido ${Math.round(fileData.length / 1024)}kb tipo=${fileType || 'pdf'}`);
    const isImg = fileType && fileType.startsWith('image/');
    const part = isImg
      ? { type: 'image',    source: { type: 'base64', media_type: fileType, data: fileData } }
      : { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: fileData } };
    // JSON COMPACTO: con claves de una letra el modelo escribe ~40% menos tokens
    // de salida, y en un listado de 100 filas eso es la mayor parte del tiempo.
    // Se expanden a los nombres reales acá abajo.
    const prompt = 'Esto es un comprobante de combustible de un proveedor argentino: puede ser ' +
      'un LISTADO mensual (varias filas) o un TICKET de surtidor individual (una carga). ' +
      'Devolvé ÚNICAMENTE JSON compacto sin backticks, sin espacios ni saltos de línea innecesarios:\n' +
      '{"p":"proveedor","d":"YYYY-MM-DD","h":"YYYY-MM-DD","t":0.0,' +
      '"f":[["YYYY-MM-DD","nro_remito","patente","chofer","producto",litros,precio,total,"nro_factura"]]}\n' +
      'Donde: p=proveedor, d=período desde, h=período hasta, t=total general, f=filas.\n' +
      'Cada fila es un ARRAY en ese orden exacto: [fecha, nro_remito, patente, chofer, producto, litros, precio_unit, total, nro_factura].\n' +
      'REGLAS IMPORTANTES SOBRE LOS LITROS:\n' +
      '- Los litros son el número que apariciona ANTES del nombre del producto, con coma decimal. ' +
      'Ejemplo: en "46,0070.....(11001)PUMA SUPER" los litros son 46,00 (=46.0), NO 11001.\n' +
      '- El número entre paréntesis como "(11001)" o "(11008)" es el CÓDIGO INTERNO del producto de la estación. ' +
      'NUNCA lo uses como litros ni como precio. Ignoralo por completo o descartalo.\n' +
      '- La coma es separador decimal: "46,0070" son 46 litros con centésimos, no 460070. Convertí a punto: 46.007.\n' +
      '- Si en el ticket no figura precio unitario ni total, dejalos en null. NO inventes montos.\n' +
      'Otras reglas: el año de las fechas sacalo del encabezado o de la fecha del ticket. ' +
      'Una fila por cada línea de producto (si hay 2 productos, son 2 filas con el mismo nro_remito). ' +
      'Patente tal como figura. El chofer suele figurar como "Chofer: APELLIDO". ' +
      'Montos como números sin separador de miles. Campos ilegibles o ausentes: null.';
    const resp = await fetch('https://api.anthropic.com/v1/messages', {
      method: 'POST',
      headers: {
        'x-api-key':         process.env.ANTHROPIC_API_KEY,
        'anthropic-version': '2023-06-01',
        'content-type':      'application/json',
      },
      body: JSON.stringify({
        model:      MODEL_EXTRACT,
        max_tokens: 16000,   // alcanza para ~300 filas en formato compacto
        messages:   [{ role: 'user', content: [part, { type: 'text', text: prompt }] }],
      }),
    });
    const data = await resp.json();
    const segs = ((Date.now() - t0) / 1000).toFixed(1);
    console.log(`[listado] anthropic status=${resp.status} stop=${data.stop_reason || '?'} en ${segs}s ` +
      `(${MODEL_EXTRACT}, ${(data.usage && data.usage.output_tokens) || '?'} tokens)`);
    if (!resp.ok) {
      const emsg = (data.error && data.error.message) || ('HTTP ' + resp.status);
      console.error('[listado] error anthropic:', emsg);
      return res.json({ __error: 'La IA rechazó el pedido: ' + emsg });
    }
    const txt = (data.content || []).map(c => c.text || '').join('');
    // Parseo robusto: quedarnos con lo que hay entre la primera { y la última }
    let raw = txt.replace(/```json|```/g, '').trim();
    const i0 = raw.indexOf('{'), i1 = raw.lastIndexOf('}');
    if (i0 >= 0 && i1 > i0) raw = raw.slice(i0, i1 + 1);
    try {
      const c = JSON.parse(raw);
      // Expandir el formato compacto al que espera el resto del sistema
      const parsed = {
        proveedor:     c.p || c.proveedor || null,
        periodo_desde: c.d || c.periodo_desde || null,
        periodo_hasta: c.h || c.periodo_hasta || null,
        total_general: Number(c.t != null ? c.t : c.total_general) || 0,
        filas: (c.f || c.filas || []).map(f => Array.isArray(f)
          ? { fecha: f[0] || null, numero_remito: f[1] || null, patente: f[2] || null,
              chofer: f[3] || null, producto: f[4] || null,
              litros: Number(f[5]) || 0, precio_unit: Number(f[6]) || 0,
              total: Number(f[7]) || 0, numero_factura: f[8] || null }
          : f),   // por si el modelo devolvió objetos igual
      };
      // Red de seguridad: un tanque de camioneta rara vez pasa de ~150 litros y
      // un bidón de 300. Si un litraje es absurdamente alto (típico cuando la IA
      // confundió el código de producto con los litros, ej. 11001), lo marcamos
      // para que el usuario lo revise en vez de meter basura al análisis.
      let sospechosas = 0;
      parsed.filas.forEach(f => {
        if (f.litros > 2000) { f._litros_dudoso = true; sospechosas++; }
        // Si litros y total son casi iguales y ambos son "redondos", suele ser
        // el código pegado en las dos columnas.
        if (f.litros > 2000 && f.total > 2000 && Math.abs(f.litros - f.total) < 1) {
          f._litros_dudoso = true;
        }
      });
      if (sospechosas) parsed._advertencia =
        `${sospechosas} carga(s) tienen un litraje muy alto y pueden estar mal leídas. Revisalas antes de guardar.`;
      console.log(`[listado] extraídas ${parsed.filas.length} filas de ${parsed.proveedor || '?'} en ${segs}s` +
        (sospechosas ? ` · ${sospechosas} con litros dudosos` : ''));
      res.json(parsed);
    } catch (e) {
      console.error('[listado] respuesta no parseable (stop=' + (data.stop_reason || '?') + '):', txt.slice(0, 300));
      if (data.stop_reason === 'max_tokens') {
        return res.json({ __error: 'El listado es muy largo y la respuesta se cortó. Probá subirlo en partes (por página).' });
      }
      res.json({ __error: 'No se pudo interpretar el listado.' });
    }
  } catch (err) {
    console.error('[listado] extract error:', err.message || err);
    res.status(500).json({ error: 'Error extrayendo el listado' });
  }
});
 
router.post('/api/combustible/remito', auth, async (req, res) => {
  try {
    const r = req.body || {};
    const { data, error } = await supabaseCompras
      .from('remitos_combustible')
      .insert({
        proveedor:      r.proveedor || null,
        periodo_desde:  r.periodo_desde || null,
        periodo_hasta:  r.periodo_hasta || null,
        total_general:  Number(r.total_general) || 0,
        // Edenred (30-sep): el Excel se lee en el navegador y se marca, porque se
        // concilia distinto (sin número de remito: litros + fecha + chofer/tarjeta).
        data:           { filas: r.filas || [], origen: r.origen === 'edenred_xlsx' ? 'edenred_xlsx' : 'panel_conciliacion' },
      }).select().single();
    if (error) throw error;
    res.json(aplanar(data));
  } catch (err) {
    console.error('combustible remito guardar:', err);
    res.status(500).json({ error: 'Error guardando el listado' });
  }
});
 
router.get('/api/combustible/remito/:id', auth, async (req, res) => {
  try {
    const { data, error } = await supabaseCompras
      .from('remitos_combustible').select('*').eq('id', req.params.id).single();
    if (error) throw error;
    res.json(aplanar(data));
  } catch (err) {
    console.error('combustible remito ver:', err);
    res.status(500).json({ error: 'Error trayendo el listado' });
  }
});
 
router.delete('/api/combustible/remito/:id', auth, async (req, res) => {
  try {
    const { error } = await supabaseCompras
      .from('remitos_combustible').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('combustible remito eliminar:', err);
    res.status(500).json({ error: 'Error eliminando el listado' });
  }
});
 
router.get('/api/combustible/analisis', auth, async (req, res) => {
  try {
    const normN = s => String(s || '').replace(/\D/g, '').replace(/^0+/, '');
    const normP = s => String(s || '').toUpperCase().replace(/[^A-Z0-9]/g, '');
 
    // 1) Listados del proveedor (base compras)
    const { data: rems, error: e1 } = await supabaseCompras
      .from('remitos_combustible').select('*').order('created_at', { ascending: false });
    if (e1) throw e1;
 
    // Selección de listados: ?ids=uuid,uuid → esos | ?ids=todos → todos |
    // sin parámetro → solo el más reciente (default para no mezclar períodos).
    const idsParam = String(req.query.ids || '').trim();
    let remsSel = rems || [];
    if (idsParam && idsParam !== 'todos') {
      const setIds = new Set(idsParam.split(',').map(s => s.trim()).filter(Boolean));
      remsSel = remsSel.filter(r => setIds.has(String(r.id)));
    } else if (!idsParam && remsSel.length > 1) {
      remsSel = [remsSel[0]]; // vienen ordenados por created_at desc
    }
 
    const filas = [];
    const esEden = r => !!(r.data && r.data.origen === 'edenred_xlsx');
    remsSel.forEach(r => {
      const fs = (r.data && r.data.filas) || [];
      // El Raw de Edenred trae la hora en 12 h SIN AM/PM (16:42 sale 04:42).
      // Si ninguna hora del listado pasa de 12, la hora es ambigua: se muestra
      // "02:10 / 14:10" y no se usa para la alerta de carga nocturna (30-sep).
      const h12 = esEden(r) && fs.length > 0 && fs.every(f => !f.hora || Number(String(f.hora).slice(0, 2)) <= 12);
      fs.forEach(f => filas.push({ ...f, __prov: r.proveedor, __remId: r.id, __eden: esEden(r), __h12: h12 }));
    });
    const hayEden = remsSel.some(esEden);
    const soloEden = remsSel.length > 0 && remsSel.every(esEden);
 
    // 2) Cargas de los capataces (base bot), acotadas al rango de los listados
    let q = supabase.from('cargas_combustible')
      .select('*, cargas_combustible_items(*), unidades(patente,codigo,marca), capataces(nombre), proveedores(nombre), objetivos(nombre)')
      .neq('estado', 'anulada');
    const fechas = filas.map(f => f.fecha).filter(Boolean).sort();
    // Edenred: ±1 día, las cargas de madrugada el capataz las sube al día siguiente
    const corre = (f, d) => new Date(new Date(f + 'T12:00').getTime() + d * 86400000).toISOString().slice(0, 10);
    if (fechas.length) q = q.gte('fecha', hayEden ? corre(fechas[0], -1) : fechas[0])
      .lte('fecha', hayEden ? corre(fechas[fechas.length - 1], 1) : fechas[fechas.length - 1]);
    const { data: cargas, error: e2 } = await q;
    if (e2) throw e2;
 
    const horaTxt = f => {
      if (!f.hora) return null;
      if (!f.__h12) return f.hora;
      const h = Number(String(f.hora).slice(0, 2)), m = String(f.hora).slice(2, 5);
      const otra = h === 12 ? 0 : h + 12;
      return String(h).padStart(2, '0') + m + ' / ' + String(otra).padStart(2, '0') + m;
    };
    // 3) Agrupar filas del listado por remito (un remito puede tener 2 productos)
    const grupos = {};
    filas.forEach(f => {
      // Edenred: cada transacción es su propia línea (clave propia, nunca se
      // junta con un remito de otro proveedor que tenga el mismo número).
      const k = f.__eden ? ('ED|' + (normN(f.numero_remito) || [f.fecha, f.hora, normP(f.patente), f.litros].join('|')))
        : (normN(f.numero_remito) || ('SR|' + normP(f.patente) + '|' + (f.fecha || '')));
      if (!grupos[k]) grupos[k] = { key: k, numero_remito: f.numero_remito, fecha: f.fecha, patente: f.patente,
        chofer: f.chofer, proveedor: f.__prov, litros: 0, total: 0, productos: [],
        ...(f.__eden ? { eden: true, hora: horaTxt(f), hora12: !!f.__h12, tarjeta: f.tarjeta || null, estacion: f.estacion || null, tanque: f.tanque || null } : {}) };
      grupos[k].litros += Number(f.litros) || 0;
      grupos[k].total  += Number(f.total)  || 0;
      if (f.producto) grupos[k].productos.push(f.producto);
    });
 
    // 4) Indexar cargas por remito y por patente+fecha
    const byNum = {}, byPatFecha = {};
    (cargas || []).forEach(c => {
      const n = normN(c.numero_remito); if (n) byNum[n] = c;
      const p = normP((c.unidades && c.unidades.patente) || c.patente_raw);
      if (p && c.fecha) byPatFecha[p + '|' + c.fecha] = c;
    });
 
    // 5) Matchear
    const sinTicket = [], desvios = [], matcheadas = [];
    const cargasUsadas = new Set();
    const cargaAFila = (g, c, dif, via) => ({ ...g, carga_id: c.id, litros_ticket: Number(c.litros_total) || 0, dif, via: via || null,
      capataz: c.capataces ? c.capataces.nombre : null,
      objetivo: c.objetivos ? c.objetivos.nombre : null,
      remito_ticket: c.numero_remito || c.lote || null, fecha_ticket: c.fecha });
    // Edenred primero (30-sep): sin número en común, se empareja por litros +
    // fecha ±1 + chofer/tarjeta/patente. Ver conciliacion_edenred.js.
    const gEden = Object.values(grupos).filter(g => g.eden);
    if (gEden.length) {
      const CE = require('./conciliacion_edenred');
      const { data: unis } = await supabase.from('unidades').select('patente, tarjeta_combustible');
      const tarjetaDePatente = {};
      (unis || []).forEach(u => { if (u.patente && u.tarjeta_combustible) tarjetaDePatente[normP(u.patente)] = String(u.tarjeta_combustible); });
      // Todas menos las de proveedores de cuenta corriente (SERVI SUD, Ferreyra).
      const candidatas = (cargas || []).filter(CE.puedeSerEdenred);
      const { pares, sueltas } = CE.emparejar(gEden, candidatas, tarjetaDePatente, cargasUsadas);
      // Alertas propias de la línea: nocturna, 3+ cargas el mismo día, supera el tanque
      const porDia = {};
      gEden.forEach(g => { const k = normP(g.patente) + '|' + g.fecha; porDia[k] = (porDia[k] || 0) + 1; });
      gEden.forEach(g => { g.alertas = CE.alertas(g, porDia[normP(g.patente) + '|' + g.fecha]); });
      pares.forEach(p => { const f = cargaAFila(p.g, p.c, p.dif, p.via); if (Math.abs(p.dif) > 1) desvios.push(f); else matcheadas.push(f); });
      sueltas.forEach(g => sinTicket.push(g));
    }
    Object.values(grupos).filter(g => !g.eden).forEach(g => {
      let c = byNum[g.key] || byPatFecha[normP(g.patente) + '|' + (g.fecha || '')] || null;
      if (!c) { sinTicket.push(g); return; }
      cargasUsadas.add(c.id);
      const lt = Number(c.litros_total) || 0;
      const dif = Math.round((g.litros - lt) * 100) / 100;
      const fila = { ...g, carga_id: c.id, litros_ticket: lt, dif,
        capataz: c.capataces ? c.capataces.nombre : null,
        objetivo: c.objetivos ? c.objetivos.nombre : null };
      if (Math.abs(dif) > 1) desvios.push(fila); else matcheadas.push(fila);
    });
    // Si solo se miran listados de Edenred, las cargas de otros proveedores no
    // son "sin respaldo": no tenían por qué estar en Edenred.
    const sinRespaldo = (cargas || []).filter(c => !cargasUsadas.has(c.id) && c.origen !== 'pdf_consolidado'
      && (!soloEden || require('./conciliacion_edenred').puedeSerEdenred(c))
      && (!soloEden || (c.fecha >= fechas[0] && c.fecha <= fechas[fechas.length - 1])));
 
    // 6) Resumen por unidad (patente)
    const porUnidad = {};
    const uniDe = p => { const k = normP(p) || 'SINPAT';
      if (!porUnidad[k]) porUnidad[k] = { patente: p || '—', litros_prov: 0, litros_ticket: 0, entregas: 0, cargas: 0, sin_ticket: 0 };
      return porUnidad[k]; };
    Object.values(grupos).forEach(g => { const u = uniDe(g.patente); u.litros_prov += g.litros; u.entregas++;
      if (g.alertas && g.alertas.length) u.alertas = (u.alertas || 0) + g.alertas.length; });
    sinTicket.forEach(g => { uniDe(g.patente).sin_ticket++; });
    // La patente de la carga: si se emparejó con una línea, la de esa línea (en
    // las cargas con tarjeta el OCR casi nunca lee la patente y quedaban en SINPAT).
    const patDeCarga = {};
    [...matcheadas, ...desvios].forEach(f => { if (f.carga_id) patDeCarga[f.carga_id] = f.patente; });
    const respIds = new Set(sinRespaldo.map(c => c.id));
    (cargas || []).forEach(c => {
      if (soloEden && !patDeCarga[c.id] && !respIds.has(c.id)) return;   // fuera del alcance de Edenred
      const u = uniDe(patDeCarga[c.id] || (c.unidades && c.unidades.patente) || c.patente_raw);
      u.litros_ticket += Number(c.litros_total) || 0; u.cargas++;
    });
    const unidades = Object.values(porUnidad)
      .map(u => ({ ...u, litros_prov: Math.round(u.litros_prov * 100) / 100,
        litros_ticket: Math.round(u.litros_ticket * 100) / 100,
        dif: Math.round((u.litros_prov - u.litros_ticket) * 100) / 100 }))
      .sort((a, b) => b.litros_prov - a.litros_prov);
 
    const litrosProv   = unidades.reduce((s, u) => s + u.litros_prov, 0);
    const litrosTicket = unidades.reduce((s, u) => s + u.litros_ticket, 0);
    res.json({
      remitos: (rems || []).map(r => {
        const fs = (r.data && r.data.filas) || [];
        return { id: r.id, proveedor: r.proveedor,
          periodo_desde: r.periodo_desde, periodo_hasta: r.periodo_hasta,
          total_general: r.total_general, filas: fs.length,
          litros: Math.round(fs.reduce((s, f) => s + (Number(f.litros) || 0), 0) * 100) / 100 };
      }),
      ids_aplicados: remsSel.map(r => String(r.id)),
      kpis: {
        litros_prov:   Math.round(litrosProv * 100) / 100,
        litros_ticket: Math.round(litrosTicket * 100) / 100,
        entregas:      Object.keys(grupos).length,
        con_ticket:    matcheadas.length + desvios.length,
        sin_ticket:    sinTicket.length,
        desvios:       desvios.length,
        cobertura_pct: Object.keys(grupos).length
          ? Math.round((matcheadas.length + desvios.length) * 100 / Object.keys(grupos).length) : null,
      },
      unidades, sin_ticket: sinTicket, desvios, matcheadas,
      sin_respaldo: sinRespaldo.map(c => ({ id: c.id, fecha: c.fecha, numero_remito: c.numero_remito,
        patente: (c.unidades && c.unidades.patente) || c.patente_raw, litros: c.litros_total,
        capataz: c.capataces ? c.capataces.nombre : null, proveedor: c.proveedores ? c.proveedores.nombre : null,
        objetivo: c.objetivos ? c.objetivos.nombre : null })),
    });
  } catch (err) {
    console.error('combustible analisis:', err);
    res.status(500).json({ error: 'Error armando el análisis' });
  }
});

// ── COMBUSTIBLE · Informe para gerencia (30-sep) ──────────────
// Lo declarado por los capataces (ítem por ítem) + control Edenred, de un mes.
// La lógica está en informe_combustible.js (probada con h_informe_combustible.js).
router.get('/api/combustible/informe-gerencia', auth, async (req, res) => {
  try {
    const mes = String(req.query.mes || '');
    if (!/^\d{4}-\d{2}$/.test(mes)) return res.status(400).json({ error: 'Falta el mes (YYYY-MM)' });
    const [a, m] = mes.split('-').map(Number);
    const dia = (y, mm, d) => new Date(Date.UTC(y, mm - 1, d)).toISOString().slice(0, 10);
    const desde = dia(a, m, 0);          // último día del mes anterior (cargas de madrugada)
    const hasta = dia(a, m + 1, 1);      // primer día del mes siguiente
    const [rC, rR, rA, rO, rU] = await Promise.all([
      supabase.from('cargas_combustible')
        .select('*, cargas_combustible_items(*), unidades(patente), objetivos(nombre), capataces(nombre), proveedores(nombre)')
        .neq('estado', 'anulada').gte('fecha', desde).lte('fecha', hasta).limit(3000),
      supabaseCompras.from('remitos_combustible').select('id, data, created_at').order('created_at', { ascending: false }),
      supabase.from('objetivos_alias').select('alias, objetivo_id, objetivos(nombre)').then(r => r, () => ({ data: [] })),
      supabase.from('objetivos').select('id, nombre').eq('activo', true),
      supabase.from('unidades').select('id, patente, tarjeta_combustible'),
    ]);
    if (rC.error) throw rC.error;
    if (rR.error) throw rR.error;
    // Filas de Edenred del mes (±1 día) de TODOS los listados subidos; si dos
    // listados se pisan, cada transacción cuenta una vez (el más nuevo manda).
    const vistas = new Set(), edenred = [];
    (rR.data || []).filter(r => r.data && r.data.origen === 'edenred_xlsx').forEach(r => {
      (r.data.filas || []).forEach(f => {
        if (!f.fecha || f.fecha < desde || f.fecha > hasta) return;
        const k = f.numero_remito || [f.fecha, f.hora, f.patente, f.litros].join('|');
        if (vistas.has(k)) return; vistas.add(k); edenred.push(f);
      });
    });
    const alias = {
      alias: (rA.data || []).filter(x => x.objetivo_id && x.objetivos).map(x => ({ alias: x.alias, objetivo_id: x.objetivo_id, nombre: x.objetivos.nombre })),
      objetivos: rO.data || [],
    };
    // Máquinas de cada objetivo, igual que Stock → General: el último censo
    // respondido de cada uno, menos lo que está HOY en el taller (1-oct).
    let maquinas = null;
    try {
      const [rCs, rIn] = await Promise.all([
        supabase.from('censos_stock').select('id, periodo, objetivo_id, censos_stock_items(tipo_equipo, cantidad, numeros)')
          .eq('estado', 'respondido').order('periodo', { ascending: false }),
        supabase.from('incidencias').select('id, objetivo_id, numero_unidad, tipo_equipo, tipo_falla, estado, equipo_parado, created_at, fecha_ingreso_taller')
          .neq('estado', 'finalizado').not('fecha_ingreso_taller', 'is', null),
      ]);
      if (rCs.error) throw rCs.error;
      const ultimo = {};
      (rCs.data || []).forEach(c => { if (!ultimo[c.objetivo_id]) ultimo[c.objetivo_id] = c; });
      const filasSt = [];
      (rO.data || []).forEach(o => {
        const c = ultimo[o.id];
        (c ? c.censos_stock_items || [] : []).forEach(i => filasSt.push({ objetivo_id: o.id, objetivo: o.nombre,
          tipo: i.tipo_equipo, cantidad: i.cantidad, numeros: i.numeros || [], familia: familiaConsumo(i.tipo_equipo) }));
      });
      cruzarTaller(filasSt, rIn.data || []);
      maquinas = {};
      (rO.data || []).forEach(o => { maquinas[o.id] = { nombre: o.nombre, sin_censo: !ultimo[o.id], en_taller: 0 }; });
      // Por combustible (2-oct): n2t / nmini / notras van con nafta, gtrac con gasoil.
      const { claseMaquina } = require('./informe_combustible');
      filasSt.forEach(f => {
        const m = maquinas[f.objetivo_id];
        const cl = claseMaquina(f.familia, f.tipo);
        if (cl) m[cl] = (m[cl] || 0) + (f.disponibles == null ? (Number(f.cantidad) || 0) : Number(f.disponibles));
        m.en_taller += Number(f.en_taller) || 0;
      });
    } catch (e) { console.error('informe gerencia · máquinas:', e.message); }
    // Días hábiles del mes (lunes a viernes); si es el mes en curso, hasta hoy.
    const hoy = new Date().toISOString().slice(0, 10);
    let diasHabiles = 0;
    for (let d2 = 1; d2 <= 31; d2++) {
      const f = new Date(Date.UTC(a, m - 1, d2));
      if (f.getUTCMonth() !== m - 1) break;
      if (f.toISOString().slice(0, 10) > hoy) break;
      const dow = f.getUTCDay(); if (dow !== 0 && dow !== 6) diasHabiles++;
    }
    const { armarInforme } = require('./informe_combustible');
    res.json(armarInforme({ cargas: rC.data || [], edenred, alias, unidades: rU.data || [], mes, maquinas, diasHabiles }));
  } catch (err) {
    console.error('informe gerencia combustible:', err);
    res.status(500).json({ error: 'No pude armar el informe' });
  }
});
 
// ── STOCK de maquinaria · censos por objetivo ──────────────────
// El panel pide el stock por WhatsApp (notificarCapataz) y los capataces
// responden por el bot (stock.js). Acá se listan los censos y se piden/reenvían.
 
function periodoStockActual() {
  return new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' }).slice(0, 7);
}
const MESES_ES = ['enero','febrero','marzo','abril','mayo','junio','julio','agosto','septiembre','octubre','noviembre','diciembre'];
function mesLindo(periodo) {
  const [a, m] = String(periodo).split('-').map(Number);
  return (MESES_ES[(m || 1) - 1] || '') + ' ' + (a || '');
}
// Template de WhatsApp aprobado por Meta para el pedido de stock: es el primer
// contacto de la conversación (el capataz no le escribió nada al bot en las
// últimas 24hs), así que Meta exige un Content Template en vez de texto libre.
// Configurable por env var para no tener que tocar código si se recrea el template.
const TEMPLATE_STOCK = process.env.TWILIO_TEMPLATE_STOCK || 'HXc8e60dbab0ff3c5080d1e120d5eeca03';
 
function mensajeStock(periodo, nombre) {
  const nom = (nombre || '').trim().split(' ')[0] || null;
  const saludo = nom ? `👋 Hola *${nom}*!\n\n` : '👋 Hola!\n\n';
  return saludo +
         `📋 *Stock de maquinaria — ${mesLindo(periodo)}*\n\n` +
         `¿Nos pasás el listado de maquinaria de tu objetivo? Respondé este mismo mensaje ` +
         `con las cantidades y los números de máquina.\n\n` +
         `Ejemplo:\n_3 motoguadañas N° 12, 15 y 21, 1 tractor N° 4, 2 hidrolavadoras_\n\n` +
         `¡Gracias! 🙌\n_EcoService · Logística_`;
}
 
router.get('/api/stock', auth, async (req, res) => {
  try {
    const periodo = String(req.query.periodo || '').trim() || periodoStockActual();
    // Las cuatro consultas son independientes entre sí: en serie sumaban cuatro
    // idas y vueltas a Supabase (el endpoint tardaba ~617 ms para 55 KB).
    const [rCensos, rPers, rObjs, rCaps] = await Promise.all([
      supabase.from('censos_stock')
        .select('*, objetivos(nombre), capataces(nombre), censos_stock_items(*)')
        .eq('periodo', periodo)
        .order('created_at', { ascending: true }),
      supabase.from('censos_stock').select('periodo'),
      // Candidatos para pedir stock: objetivos operativos activos, con su
      // capataz y el estado del censo de este período (si ya existe).
      // 30-sep: TODOS los objetivos activos (antes solo los de tipo "operativo").
      supabase.from('objetivos').select('id, nombre, tipo').eq('activo', true),
      supabase.from('capataces').select('nombre, telefono, objetivo_id, activo'),
    ]);
    for (const r of [rCensos, rPers, rObjs, rCaps]) if (r.error) throw r.error;
    const censos = rCensos.data, objs = rObjs.data, caps = rCaps.data;
    const periodos = [...new Set([periodoStockActual(), ...((rPers.data) || []).map(p => p.periodo)])]
      .sort().reverse();
    const estadoPorObj = {};
    (censos || []).forEach(c => { estadoPorObj[c.objetivo_id] = c.estado; });
    const candidatos = (objs || []).map(o => {
      const cs = (caps || []).filter(c => c.objetivo_id === o.id && c.telefono && c.activo !== false);
      const inactivos = (caps || []).filter(c => c.objetivo_id === o.id && c.telefono && c.activo === false);
      return { id: o.id, nombre: o.nombre, tipo: o.tipo || null,
        capataces: cs.map(c => c.nombre),
        capataces_inactivos: inactivos.map(c => c.nombre),
        sin_capataz: cs.length === 0,
        estado: estadoPorObj[o.id] || null };
    }).sort((a, b) => a.nombre.localeCompare(b.nombre));
 
    res.json({ periodo, periodos, censos: censos || [], candidatos });
  } catch (err) {
    console.error('stock listar:', err);
    res.status(500).json({ error: 'Error cargando el stock' });
  }
});
 
// Pide el stock por WhatsApp. Sin objetivo_id: a todos los objetivos operativos
// activos que aún no respondieron el período (crea el censo pendiente si no existe,
// o reenvía si ya estaba pendiente). Con objetivo_id: solo a ese.
// El cuerpo del pedido de stock vive acá (y no dentro del handler) para que
// el recordatorio automático de stock_recordatorio.js use exactamente la
// misma lógica que el botón "Pedir stock" del panel.
async function pedirStockObjetivos(body) {
  {
    const periodo = String(body.periodo || '').trim() || periodoStockActual();
 
    let qObjs = supabase.from('objetivos').select('id, nombre, grupo_stock').eq('activo', true);
    if (Array.isArray(body.objetivo_ids) && body.objetivo_ids.length) {
      qObjs = qObjs.in('id', body.objetivo_ids);   // selección explícita del panel
    } else if (body.objetivo_id) {
      qObjs = qObjs.eq('id', body.objetivo_id);
    } else if (body.grupo) {
      // Pedido por grupo: depósito cada 15 días, privado 1 vez al mes
      qObjs = qObjs.eq('grupo_stock', body.grupo);
    } else {
      qObjs = qObjs.eq('tipo', 'operativo');
    }
    const { data: objs, error: e1 } = await qObjs;
    if (e1) throw e1;
 
    const { data: caps, error: e2 } = await supabase
      .from('capataces').select('id, nombre, telefono, objetivo_id').eq('activo', true);
    if (e2) throw e2;
 
    const { data: existentes, error: e3 } = await supabase
      .from('censos_stock').select('id, objetivo_id, estado').eq('periodo', periodo);
    if (e3) throw e3;
    const porObj = {};
    (existentes || []).forEach(c => { porObj[c.objetivo_id] = c; });
 
    let enviados = 0, sinCapataz = 0, yaRespondidos = 0, fallidos = 0, repedidos = 0, conListado = 0;
 
    // `forzar` vuelve a pedir aunque el objetivo ya haya respondido este
    // período. Sirve cuando el censo llegó mal (el capataz mandó un pedido de
    // reparación en vez del listado) o cuando se quiere un control extra.
    // El censo NO se borra: se marca pendiente y el capataz lo rehace sobre
    // lo que ya había, así no pierde lo cargado si no contesta.
    const forzarIds = new Set(Array.isArray(body.forzar_ids) ? body.forzar_ids : []);
    for (const o of (objs || [])) {
      const forzar = !!body.forzar || forzarIds.has(o.id);   // 30-sep: repedir solo a los tildados que ya respondieron
      const censo = porObj[o.id];
      if (censo && censo.estado === 'respondido' && !forzar) { yaRespondidos++; continue; }
      const capsObj = (caps || []).filter(c => c.objetivo_id === o.id && c.telefono);
      if (!capsObj.length) { sinCapataz++; continue; }
      // Repedir NO cambia el estado a pendiente. Pasarlo a pendiente hacía
      // DESAPARECER la respuesta de todas las vistas —stock general, el
      // histórico, los disponibles— porque todas miran el último censo
      // RESPONDIDO: el panel volvía a mostrar el mes anterior como si fuera
      // el actual. El censo sigue respondido y visible; se marca reenviado_at
      // y, cuando el capataz contesta, se pisa con lo nuevo.
      if (censo && censo.estado === 'respondido' && forzar) {
        const { error: eR } = await supabase.from('censos_stock')
          .update({ reenviado_at: new Date().toISOString() }).eq('id', censo.id);
        if (eR) { console.error('stock repedir:', eR.message); fallidos++; continue; }
        repedidos++;
      }
 
      if (!censo) {
        const { error } = await supabase.from('censos_stock')
          .insert({ periodo, objetivo_id: o.id, estado: 'pendiente', origen: 'manual' });
        if (error) { console.error('stock pedir insert:', error); continue; }
      } else {
        await supabase.from('censos_stock')
          .update({ reenviado_at: new Date().toISOString() }).eq('id', censo.id);
      }
      // Se intenta mandar el LISTADO que ya tiene el sistema (con lo que está
      // en el taller marcado): si la ventana de 24 hs está abierta, el capataz
      // recibe algo que solo tiene que confirmar. Si está cerrada, WhatsApp
      // solo deja plantillas, así que cae a la plantilla y el listado le llega
      // en cuanto conteste cualquier cosa.
      let cuerpo = null;
      try {
        const { mensajePedidoStock } = require('./stock');
        cuerpo = await mensajePedidoStock(o.id, o.nombre, capsObj[0] && capsObj[0].nombre);
      } catch (e) { console.error('[stock] no pude armar el listado:', e.message); }
      let algunoOk = false;
      for (const c of capsObj) {
        let ok;
        if (cuerpo) {
          const r = await notificarConFallback(c.telefono, cuerpo, TEMPLATE_STOCK);
          ok = r.ok;
          if (r.via === 'texto') conListado++;
        } else {
          ok = await notificarCapatazTemplate(c.telefono, TEMPLATE_STOCK);
        }
        if (ok) algunoOk = true; else fallidos++;
      }
      if (algunoOk) {
        enviados++;
        // Queda registrado cuándo se le pidió por última vez a este objetivo:
        // es lo que usa el recordatorio automático para no repetir.
        await supabase.from('objetivos')
          .update({ stock_ultimo_pedido: new Date().toISOString() }).eq('id', o.id);
      }
    }
    console.log(`[stock] pedido ${periodo}${body.grupo ? ' (' + body.grupo + ')' : ''}${body.forzar || forzarIds.size ? ' [forzado]' : ''}: enviados=${enviados} sin_capataz=${sinCapataz} ya_respondidos=${yaRespondidos} repedidos=${repedidos} con_listado=${conListado} fallidos=${fallidos}`);
    return { enviados, sin_capataz: sinCapataz, ya_respondidos: yaRespondidos, fallidos, repedidos, con_listado: conListado };
  }
}
 
router.post('/api/stock/pedir', auth, async (req, res) => {
  try {
    res.json(await pedirStockObjetivos(req.body || {}));
  } catch (err) {
    console.error('stock pedir:', err);
    res.status(500).json({ error: 'Error pidiendo el stock' });
  }
});
 
router.post('/api/stock/reenviar/:id', auth, async (req, res) => {
  try {
    const { data: censo, error: e1 } = await supabase
      .from('censos_stock').select('id, periodo, objetivo_id, estado').eq('id', req.params.id).single();
    if (e1 || !censo) throw (e1 || new Error('Censo inexistente'));
    if (censo.estado === 'respondido') return res.json({ enviados: 0, ya_respondido: true });
 
    const { data: caps, error: e2 } = await supabase
      .from('capataces').select('nombre, telefono')
      .eq('activo', true).eq('objetivo_id', censo.objetivo_id);
    if (e2) throw e2;
    const conTel = (caps || []).filter(c => c.telefono);
    if (!conTel.length) return res.json({ enviados: 0, sin_capataz: true });
 
    let enviados = 0;
    for (const c of conTel) { if (await notificarCapatazTemplate(c.telefono, TEMPLATE_STOCK)) enviados++; }
    await supabase.from('censos_stock')
      .update({ reenviado_at: new Date().toISOString() }).eq('id', censo.id);
    res.json({ enviados });
  } catch (err) {
    console.error('stock reenviar:', err);
    res.status(500).json({ error: 'Error reenviando el pedido' });
  }
});
 
// ── STOCK · Inventario oficial y consolidado ──────────────────
// El inventario (stock_objetivo) es lo que la empresa DICE que tiene.
// Se siembra con el primer censo (stock.js) y después se edita a mano acá.
// El desvío = censo del período − inventario oficial.
 
// Trae el último censo respondido por objetivo (para comparar), del período pedido.
async function censoPorObjetivo(periodo) {
  const { data, error } = await supabase
    .from('censos_stock')
    .select('objetivo_id, censos_stock_items(tipo_equipo, cantidad)')
    .eq('periodo', periodo).eq('estado', 'respondido');
  if (error) throw error;
  const mapa = {};   // objetivo_id -> { tipo -> cantidad }
  (data || []).forEach(c => {
    mapa[c.objetivo_id] = mapa[c.objetivo_id] || {};
    (c.censos_stock_items || []).forEach(i => {
      mapa[c.objetivo_id][i.tipo_equipo] = (mapa[c.objetivo_id][i.tipo_equipo] || 0) + (i.cantidad || 0);
    });
  });
  return mapa;
}
 
router.get('/api/stock/inventario', auth, async (req, res) => {
  try {
    const periodo = String(req.query.periodo || '').trim() || periodoStockActual();
    const { data: inv, error: e1 } = await supabase
      .from('stock_objetivo').select('*, objetivos(nombre)').order('id');
    if (e1) throw e1;
    const censo = await censoPorObjetivo(periodo);
 
    const filas = (inv || []).map(r => {
      // Si el objetivo respondió el censo y NO mencionó este tipo, informó 0
      // (no "sin dato"). Solo es null si el objetivo no censó en el período.
      const tiposDelObjetivo = censo[r.objetivo_id];
      const cen = tiposDelObjetivo ? (tiposDelObjetivo[r.tipo_equipo] || 0) : null;
      return {
        id: r.id, objetivo_id: r.objetivo_id,
        objetivo: r.objetivos ? r.objetivos.nombre : '—',
        tipo_equipo: r.tipo_equipo, cantidad: r.cantidad,
        numeros: r.numeros || [], observacion: r.observacion, origen: r.origen,
        censo: cen,
        dif: cen != null ? cen - r.cantidad : null,
      };
    });
 
    // Huérfanos: tipos que el capataz informó pero que NO tienen línea en el
    // inventario oficial (equipo nuevo, o el objetivo ya tenía otras líneas y la
    // semilla no corre). Se muestran con oficial 0 y botón para incorporarlos.
    const nombres = {};
    (inv || []).forEach(r => { if (r.objetivos) nombres[r.objetivo_id] = r.objetivos.nombre; });
    const faltanNombres = Object.keys(censo).filter(id => !nombres[id]);
    if (faltanNombres.length) {
      const { data: objsN } = await supabase
        .from('objetivos').select('id, nombre').in('id', faltanNombres);
      (objsN || []).forEach(o => { nombres[o.id] = o.nombre; });
    }
    const yaHay = new Set((inv || []).map(r => r.objetivo_id + '|' + r.tipo_equipo));
    Object.entries(censo).forEach(([objId, tipos]) => {
      Object.entries(tipos).forEach(([tipo, cant]) => {
        if (yaHay.has(objId + '|' + tipo)) return;
        filas.push({
          id: null, objetivo_id: objId, objetivo: nombres[objId] || '—',
          tipo_equipo: tipo, cantidad: 0, numeros: [], observacion: null,
          origen: 'huerfano', censo: cant, dif: cant, huerfano: true,
        });
      });
    });
    filas.sort((a, b) => a.objetivo.localeCompare(b.objetivo) || a.tipo_equipo.localeCompare(b.tipo_equipo));
 
    // Objetivos operativos que todavía no tienen inventario (nunca censaron)
    const { data: objs, error: e2 } = await supabase
      .from('objetivos').select('id').eq('activo', true).eq('tipo', 'operativo');
    if (e2) throw e2;
    const conInv = new Set((inv || []).map(r => r.objetivo_id));
    const sinInventario = (objs || []).filter(o => !conInv.has(o.id)).length;
 
    const objetivosConDesvio = new Set(filas.filter(f => f.dif != null && f.dif !== 0).map(f => f.objetivo_id));
    const objetivosComparados = new Set(filas.filter(f => f.dif != null).map(f => f.objetivo_id));
    res.json({
      periodo, filas,
      kpis: {
        coinciden:      objetivosComparados.size - objetivosConDesvio.size,
        faltantes:      filas.reduce((s, f) => s + (f.dif != null && f.dif < 0 ? -f.dif : 0), 0),
        sin_inventario: sinInventario,
        huerfanos:      filas.filter(f => f.huerfano).length,
      },
    });
  } catch (err) {
    console.error('stock inventario:', err);
    res.status(500).json({ error: 'Error cargando el inventario' });
  }
});
 
// Siembra el inventario desde los censos respondidos del período: crea las
// líneas que falten. NO pisa las existentes (idempotente). Cubre los objetivos
// que censaron antes de que existiera el inventario y los tipos nuevos.
router.post('/api/stock/inventario/sembrar', auth, async (req, res) => {
  try {
    const periodo = String((req.body || {}).periodo || '').trim() || periodoStockActual();
    const { data: censos, error: e1 } = await supabase
      .from('censos_stock')
      .select('objetivo_id, censos_stock_items(tipo_equipo, cantidad, numeros, observacion)')
      .eq('periodo', periodo).eq('estado', 'respondido');
    if (e1) throw e1;
    const { data: inv, error: e2 } = await supabase
      .from('stock_objetivo').select('objetivo_id, tipo_equipo');
    if (e2) throw e2;
    const yaHay = new Set((inv || []).map(r => r.objetivo_id + '|' + r.tipo_equipo));
 
    const nuevas = [];
    (censos || []).forEach(c => {
      (c.censos_stock_items || []).forEach(i => {
        const k = c.objetivo_id + '|' + i.tipo_equipo;
        if (yaHay.has(k)) return;
        yaHay.add(k);   // por si el censo repite el tipo
        nuevas.push({
          objetivo_id: c.objetivo_id, tipo_equipo: i.tipo_equipo,
          cantidad: i.cantidad || 0, numeros: i.numeros || [],
          observacion: i.observacion || null, origen: 'censo',
        });
      });
    });
    if (nuevas.length) {
      const { error } = await supabase.from('stock_objetivo').insert(nuevas);
      if (error) throw error;
    }
    console.log(`[stock] sembrado desde censo ${periodo}: ${nuevas.length} líneas nuevas`);
    res.json({ creadas: nuevas.length });
  } catch (err) {
    console.error('stock sembrar:', err);
    res.status(500).json({ error: 'Error sembrando el inventario' });
  }
});
 
// Editar / crear / borrar una línea del inventario oficial (a mano, desde el panel).
router.post('/api/stock/inventario/:id?', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const fila = {
      cantidad:       Math.max(0, parseInt(b.cantidad) || 0),
      numeros:        Array.isArray(b.numeros) ? b.numeros.map(String)
                      : String(b.numeros || '').split(',').map(s => s.trim()).filter(Boolean),
      observacion:    b.observacion || null,
      origen:         'manual',
      actualizado_at: new Date().toISOString(),
    };
    if (req.params.id) {
      const { data, error } = await supabase.from('stock_objetivo')
        .update(fila).eq('id', req.params.id).select().single();
      if (error) throw error;
      return res.json(data);
    }
    if (!b.objetivo_id || !b.tipo_equipo) return res.status(400).json({ error: 'Falta objetivo o tipo de equipo' });
    const { data, error } = await supabase.from('stock_objetivo')
      .insert({ ...fila, objetivo_id: b.objetivo_id, tipo_equipo: b.tipo_equipo })
      .select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('stock inventario guardar:', err);
    res.status(500).json({ error: 'Error guardando la línea del inventario' });
  }
});
 
router.delete('/api/stock/inventario/:id', auth, async (req, res) => {
  try {
    const { error } = await supabase.from('stock_objetivo').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    console.error('stock inventario borrar:', err);
    res.status(500).json({ error: 'Error borrando la línea' });
  }
});
 
// Consolidado: toda la maquinaria de EcoService sumada por tipo.
router.get('/api/stock/consolidado', auth, async (req, res) => {
  try {
    const periodo = String(req.query.periodo || '').trim() || periodoStockActual();
    const { data: inv, error: e1 } = await supabase
      .from('stock_objetivo').select('objetivo_id, tipo_equipo, cantidad');
    if (e1) throw e1;
    const censo = await censoPorObjetivo(periodo);
 
    const porTipo = {};
    const de = t => { if (!porTipo[t]) porTipo[t] = { tipo_equipo: t, oficial: 0, informado: 0, objetivos: new Set() };
      return porTipo[t]; };
    (inv || []).forEach(r => { const t = de(r.tipo_equipo);
      t.oficial += r.cantidad || 0; t.objetivos.add(r.objetivo_id); });
    Object.values(censo).forEach(tipos => {
      Object.entries(tipos).forEach(([tipo, cant]) => { de(tipo).informado += cant; });
    });
    const filas = Object.values(porTipo)
      .map(t => ({ tipo_equipo: t.tipo_equipo, oficial: t.oficial, informado: t.informado,
        dif: t.informado - t.oficial, objetivos: t.objetivos.size }))
      .sort((a, b) => b.oficial - a.oficial);
    res.json({ periodo, filas,
      total_oficial: filas.reduce((s, f) => s + f.oficial, 0),
      total_informado: filas.reduce((s, f) => s + f.informado, 0) });
  } catch (err) {
    console.error('stock consolidado:', err);
    res.status(500).json({ error: 'Error armando el consolidado' });
  }
});
 
// Histórico de un objetivo: qué informó en cada período.
router.get('/api/stock/historico/:objetivo_id', auth, async (req, res) => {
  try {
    const { data, error } = await supabase
      .from('censos_stock')
      .select('periodo, estado, respondido_at, censos_stock_items(tipo_equipo, cantidad, numeros, observacion)')
      .eq('objetivo_id', req.params.objetivo_id)
      .eq('estado', 'respondido')
      .order('periodo', { ascending: false });
    if (error) throw error;
    res.json((data || []).map(c => ({
      periodo: c.periodo, respondido_at: c.respondido_at,
      items: c.censos_stock_items || [],
      total: (c.censos_stock_items || []).reduce((s, i) => s + (i.cantidad || 0), 0),
    })));
  } catch (err) {
    console.error('stock historico:', err);
    res.status(500).json({ error: 'Error cargando el histórico' });
  }
});
 
// Resumen por objetivo: una fila por objetivo operativo con sus totales y desvío.
router.get('/api/stock/objetivos', auth, async (req, res) => {
  try {
    const periodo = String(req.query.periodo || '').trim() || periodoStockActual();
    const { data: objs, error: e1 } = await supabase
      .from('objetivos').select('id, nombre').eq('activo', true).eq('tipo', 'operativo');
    if (e1) throw e1;
    const { data: inv, error: e2 } = await supabase
      .from('stock_objetivo').select('objetivo_id, tipo_equipo, cantidad');
    if (e2) throw e2;
    const { data: censos, error: e3 } = await supabase
      .from('censos_stock')
      .select('objetivo_id, estado, respondido_at, capataces(nombre), censos_stock_items(tipo_equipo, cantidad)')
      .eq('periodo', periodo);
    if (e3) throw e3;
 
    const invPorObj = {};
    (inv || []).forEach(r => {
      invPorObj[r.objetivo_id] = invPorObj[r.objetivo_id] || { total: 0, tipos: {} };
      invPorObj[r.objetivo_id].total += r.cantidad || 0;
      invPorObj[r.objetivo_id].tipos[r.tipo_equipo] = r.cantidad || 0;
    });
    const cenPorObj = {};
    (censos || []).forEach(c => { cenPorObj[c.objetivo_id] = c; });
 
    const filas = (objs || []).map(o => {
      const i = invPorObj[o.id] || { total: 0, tipos: {} };
      const c = cenPorObj[o.id];
      const respondio = c && c.estado === 'respondido';
      const tiposCenso = {};
      if (respondio) (c.censos_stock_items || []).forEach(it => {
        tiposCenso[it.tipo_equipo] = (tiposCenso[it.tipo_equipo] || 0) + (it.cantidad || 0);
      });
      const totalCenso = Object.values(tiposCenso).reduce((s, v) => s + v, 0);
      // Desvío por tipo (une los tipos del inventario y los del censo)
      const todos = new Set([...Object.keys(i.tipos), ...Object.keys(tiposCenso)]);
      let conDesvio = 0;
      todos.forEach(t => { if ((tiposCenso[t] || 0) !== (i.tipos[t] || 0)) conDesvio++; });
      return {
        id: o.id, nombre: o.nombre,
        capataz:      c && c.capataces ? c.capataces.nombre : null,
        estado:       c ? c.estado : null,
        respondido_at: c ? c.respondido_at : null,
        oficial:      i.total,
        censo:        respondio ? totalCenso : null,
        dif:          respondio ? totalCenso - i.total : null,
        tipos_desvio: respondio ? conDesvio : null,
        sin_inventario: i.total === 0 && !Object.keys(i.tipos).length,
      };
    }).sort((a, b) => a.nombre.localeCompare(b.nombre));
    res.json({ periodo, filas });
  } catch (err) {
    console.error('stock objetivos:', err);
    res.status(500).json({ error: 'Error cargando los objetivos' });
  }
});
 
// Ficha completa de un objetivo: inventario + censo del período + histórico.
router.get('/api/stock/objetivo/:id', auth, async (req, res) => {
  try {
    const periodo = String(req.query.periodo || '').trim() || periodoStockActual();
    const objetivoId = req.params.id;
 
    const { data: obj, error: e0 } = await supabase
      .from('objetivos').select('id, nombre').eq('id', objetivoId).single();
    if (e0) throw e0;
    const { data: inv, error: e1 } = await supabase
      .from('stock_objetivo').select('*').eq('objetivo_id', objetivoId).order('tipo_equipo');
    if (e1) throw e1;
    const { data: censo, error: e2 } = await supabase
      .from('censos_stock')
      .select('*, capataces(nombre), censos_stock_items(*)')
      .eq('objetivo_id', objetivoId).eq('periodo', periodo).maybeSingle();
    if (e2) throw e2;
    const { data: hist, error: e3 } = await supabase
      .from('censos_stock')
      .select('periodo, respondido_at, censos_stock_items(tipo_equipo, cantidad)')
      .eq('objetivo_id', objetivoId).eq('estado', 'respondido')
      .order('periodo', { ascending: false });
    if (e3) throw e3;
 
    const respondio = censo && censo.estado === 'respondido';
    const tiposCenso = {};
    const numsCenso  = {};
    const obsCenso   = {};
    const detCenso   = {};
    if (respondio) (censo.censos_stock_items || []).forEach(i => {
      const t = i.tipo_equipo;
      tiposCenso[t] = (tiposCenso[t] || 0) + (i.cantidad || 0);
      // ACUMULAR, no pisar: un mismo tipo puede venir en varios ítems (el
      // capataz los separa por marca o modelo). Antes cada ítem borraba los
      // números del anterior y la ficha mostraba solo los del último.
      numsCenso[t] = (numsCenso[t] || []).concat(i.numeros || []);
      if (i.observacion) obsCenso[t] = (obsCenso[t] || []).concat(i.observacion);
      // Detalle línea por línea, tal cual lo informó el capataz.
      detCenso[t] = (detCenso[t] || []).concat([{
        cantidad: i.cantidad || 0, numeros: i.numeros || [], observacion: i.observacion || null,
      }]);
    });
 
    // Filas comparadas: todo lo que está en inventario + lo que informó y no está
    const filas = (inv || []).map(r => ({
      id: r.id, tipo_equipo: r.tipo_equipo, cantidad: r.cantidad,
      numeros: r.numeros || [], observacion: r.observacion, origen: r.origen,
      censo: respondio ? (tiposCenso[r.tipo_equipo] || 0) : null,
      censo_numeros: numsCenso[r.tipo_equipo] || [],
      censo_obs: obsCenso[r.tipo_equipo] || [],
      censo_detalle: detCenso[r.tipo_equipo] || [],
      dif: respondio ? (tiposCenso[r.tipo_equipo] || 0) - r.cantidad : null,
    }));
    const enInv = new Set((inv || []).map(r => r.tipo_equipo));
    Object.entries(tiposCenso).forEach(([t, c]) => {
      if (enInv.has(t)) return;
      filas.push({ id: null, tipo_equipo: t, cantidad: 0, numeros: [],
        censo: c, censo_numeros: numsCenso[t] || [], censo_obs: obsCenso[t] || [],
        censo_detalle: detCenso[t] || [], dif: c, huerfano: true });
    });
    filas.sort((a, b) => a.tipo_equipo.localeCompare(b.tipo_equipo));
 
    res.json({
      objetivo: obj, periodo, filas,
      censo: censo ? { estado: censo.estado, respondido_at: censo.respondido_at,
        reenviado_at: censo.reenviado_at, id: censo.id,
        capataz: censo.capataces ? censo.capataces.nombre : null } : null,
      historico: (hist || []).map(h => ({
        periodo: h.periodo, respondido_at: h.respondido_at,
        items: h.censos_stock_items || [],
        total: (h.censos_stock_items || []).reduce((s, i) => s + (i.cantidad || 0), 0),
      })),
    });
  } catch (err) {
    console.error('stock ficha objetivo:', err);
    res.status(500).json({ error: 'Error cargando la ficha del objetivo' });
  }
});
 
// ══ MOVIMIENTOS DE MAQUINARIA (trazabilidad) ═════════════════
// Los supervisores marcan egreso/ingreso desde la PWA; acá se lee todo junto:
// dónde está cada máquina, qué salió y no llegó, el historial de cada una y el
// cruce por objetivo. Una sola llamada: el volumen es chico (una fila por
// viaje) y así el panel no encadena requests.
router.get('/api/movimientos', auth, async (req, res) => {
  try {
    const dias = Math.min(365, Math.max(7, Number(req.query.dias) || 30));
    const desde = new Date(Date.now() - dias * 864e5).toISOString();
    const [unidadesR, movsR, objetivosR] = await Promise.all([
      supabase.from('unidades').select('id, codigo, patente, marca_modelo, tipo_activo').order('codigo'),
      supabase.from('movimientos_unidades').select('*').neq('estado', 'anulado')
        .order('salida_at', { ascending: false }).limit(2000),
      supabase.from('objetivos').select('id, nombre'),
    ]);
    if (movsR.error) throw movsR.error;
    const unidades = unidadesR.data || [];
    const movs = movsR.data || [];
    // IDs como STRING: unidades.id y objetivos.id son uuid en esta base.
    const nombreObj = new Map((objetivosR.data || []).map(o => [String(o.id), o.nombre]));
    const lugar = (tipo, oid) => tipo === 'taller' ? 'Taller' : (nombreObj.get(String(oid)) || '—');
    const rotulo = u => [u.codigo, u.patente].filter(Boolean).join(' · ') || ('Unidad ' + u.id);
    const porUnidad = new Map(unidades.map(u => [u.id, u]));
    const dias_de = iso => iso ? Math.ceil((Date.now() - new Date(iso).getTime()) / 864e5) : null;
 
    // Historial por unidad (el más nuevo primero)
    const hist = new Map();
    for (const m of movs) {
      if (!hist.has(m.unidad_id)) hist.set(m.unidad_id, []);
      hist.get(m.unidad_id).push(m);
    }
 
    const flota = unidades.map(u => {
      const h = hist.get(u.id) || [];
      const m = h[0] || null;
      const enViaje = !!(m && m.estado === 'en_transito');
      return {
        unidad_id: u.id, rotulo: rotulo(u), detalle: u.marca_modelo || u.tipo_activo || '',
        situacion: !m ? 'sin_registrar' : (enViaje ? 'en_transito' : 'ubicada'),
        donde: m ? (enViaje ? lugar(m.origen_tipo, m.origen_objetivo_id) : lugar(m.destino_tipo, m.destino_objetivo_id)) : null,
        donde_tipo: m ? (enViaje ? m.origen_tipo : m.destino_tipo) : null,
        hacia: enViaje ? lugar(m.destino_tipo, m.destino_objetivo_id) : null,
        desde_at: m ? (m.llegada_at || m.salida_at) : null,
        dias: m ? dias_de(m.llegada_at || m.salida_at) : null,
        estado_maquina: m ? (m.llegada_estado || m.salida_estado) : null,
        quien: m ? (enViaje ? m.salida_por : (m.llegada_por || m.salida_por)) : null,
        retira: m ? m.retira : null,
        obs: m ? (m.llegada_obs || m.salida_obs) : null,
        movimientos: h.length,
      };
    });
 
    // Lo accionable: salió y nadie marcó la llegada
    const sin_recibir = flota.filter(f => f.situacion === 'en_transito')
      .sort((a, b) => (b.dias || 0) - (a.dias || 0));
 
    // Cruce por objetivo (ventana de ?dias): qué entró, qué salió y cuántas
    // de las que llegaron venían con falla — el dato que nadie carga aparte.
    const recientes = movs.filter(m => (m.llegada_at || m.salida_at) >= desde);
    const porObj = {};
    const fila = nombre => porObj[nombre] || (porObj[nombre] = { objetivo: nombre, hoy: 0, entraron: 0, salieron: 0, llegaron_falla: 0 });
    for (const m of recientes) {
      if (m.estado === 'recibida') {
        const f = fila(lugar(m.destino_tipo, m.destino_objetivo_id));
        f.entraron++;
        if (m.llegada_estado === 'con_falla') f.llegaron_falla++;
      }
      if (m.origen_tipo === 'taller' || m.origen_objetivo_id) fila(lugar(m.origen_tipo, m.origen_objetivo_id)).salieron++;
    }
    for (const f of flota) if (f.situacion === 'ubicada' && f.donde) fila(f.donde).hoy++;
 
    res.json({
      dias,
      resumen: {
        ubicadas: flota.filter(f => f.situacion === 'ubicada').length,
        en_viaje: sin_recibir.length,
        demoradas: sin_recibir.filter(f => (f.dias || 0) > 2).length,
        sin_registrar: flota.filter(f => f.situacion === 'sin_registrar').length,
        con_falla: flota.filter(f => f.estado_maquina === 'con_falla' && f.situacion !== 'sin_registrar').length,
      },
      flota, sin_recibir,
      por_objetivo: Object.values(porObj).sort((a, b) => b.hoy - a.hoy || b.entraron - a.entraron),
      movimientos: recientes.map(m => {
        const u = porUnidad.get(m.unidad_id);
        return {
          id: m.id, unidad_id: m.unidad_id, unidad: u ? rotulo(u) : ('Unidad ' + m.unidad_id),
          desde: lugar(m.origen_tipo, m.origen_objetivo_id), hasta: lugar(m.destino_tipo, m.destino_objetivo_id),
          salida_at: m.salida_at, salida_por: m.salida_por, salida_estado: m.salida_estado, salida_obs: m.salida_obs,
          llegada_at: m.llegada_at, llegada_por: m.llegada_por, llegada_estado: m.llegada_estado, llegada_obs: m.llegada_obs,
          retira: m.retira, estado: m.estado,
        };
      }),
    });
  } catch (err) {
    console.error('movimientos:', err.message);
    res.status(500).json({ error: /movimientos_unidades/.test(err.message || '')
      ? 'Falta correr movimientos_maquinaria.sql en Supabase (base del bot).'
      : (err.message || 'Error cargando movimientos') });
  }
});
 
// Historial completo de UNA máquina (la ficha con la línea de tiempo)
router.get('/api/movimientos/unidad/:id', auth, async (req, res) => {
  try {
    const [uR, mR, oR] = await Promise.all([
      supabase.from('unidades').select('id, codigo, patente, marca_modelo, tipo_activo').eq('id', req.params.id).single(),
      supabase.from('movimientos_unidades').select('*').eq('unidad_id', req.params.id)
        .neq('estado', 'anulado').order('salida_at', { ascending: false }).limit(100),
      supabase.from('objetivos').select('id, nombre'),
    ]);
    if (!uR.data) return res.status(404).json({ error: 'Unidad inexistente' });
    const nombreObj = new Map((oR.data || []).map(o => [String(o.id), o.nombre]));
    const lugar = (t, oid) => t === 'taller' ? 'Taller' : (nombreObj.get(String(oid)) || '—');
    const movs = mR.data || [];
    // Días en taller dentro de los viajes cerrados que TERMINARON en el taller
    let diasTaller = 0, objetivos = new Set();
    movs.forEach((m, i) => {
      if (m.destino_tipo === 'objetivo' && m.destino_objetivo_id) objetivos.add(String(m.destino_objetivo_id));
      if (m.destino_tipo === 'taller' && m.llegada_at) {
        const sig = movs[i - 1];   // el viaje siguiente (la lista viene al revés) es la salida del taller
        const fin = sig ? new Date(sig.salida_at).getTime() : Date.now();
        diasTaller += Math.max(0, Math.ceil((fin - new Date(m.llegada_at).getTime()) / 864e5));
      }
    });
    res.json({
      unidad: { id: uR.data.id, rotulo: [uR.data.codigo, uR.data.patente].filter(Boolean).join(' · '), detalle: uR.data.marca_modelo || uR.data.tipo_activo || '' },
      totales: { movimientos: movs.length, objetivos: objetivos.size, dias_taller: diasTaller },
      historial: movs.map(m => ({
        id: m.id, desde: lugar(m.origen_tipo, m.origen_objetivo_id), hasta: lugar(m.destino_tipo, m.destino_objetivo_id),
        salida_at: m.salida_at, salida_por: m.salida_por, salida_estado: m.salida_estado, salida_obs: m.salida_obs,
        llegada_at: m.llegada_at, llegada_por: m.llegada_por, llegada_estado: m.llegada_estado, llegada_obs: m.llegada_obs,
        retira: m.retira, estado: m.estado,
      })),
    });
  } catch (err) {
    res.status(500).json({ error: err.message || 'Error cargando el historial' });
  }
});
 
// Marcar la llegada desde el PANEL (para cuando el supervisor no la marcó)
router.post('/api/movimientos/:id/recibir', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const { data: m } = await supabase.from('movimientos_unidades')
      .select('id, estado').eq('id', req.params.id).maybeSingle();
    if (!m) return res.status(404).json({ error: 'Movimiento inexistente' });
    if (m.estado !== 'en_transito') return res.status(409).json({ error: 'Ese viaje ya está cerrado.' });
    const { error } = await supabase.from('movimientos_unidades').update({
      llegada_at: new Date().toISOString(),
      llegada_por: (req.usuario || 'panel') + ' (panel)', llegada_rol: 'panel',
      llegada_estado: b.estado === 'con_falla' ? 'con_falla' : 'anda',
      llegada_obs: String(b.observaciones || '').trim() || null,
      estado: 'recibida',
    }).eq('id', m.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'No pude marcar la llegada' });
  }
});
 
// ══ MOVIMIENTOS DE MÁQUINAS · versión simple (09-oct) ═════════
// Lo que cargan los supervisores en la app: número, de dónde, a dónde, si
// vuelve y cuándo. El panel lo lista y puede marcar "volvió" o anular.
router.get('/api/movimientos-maquinas', auth, async (req, res) => {
  try {
    const MOVM = require('./movimientos_maquinas');
    const dias = Math.min(730, Math.max(7, Number(req.query.dias) || 90));
    const desde = new Date(Date.now() - dias * 864e5).toISOString();
    const [movsR, objsR] = await Promise.all([
      supabase.from('movimientos_maquinas').select('*').neq('estado', 'anulado')
        .order('created_at', { ascending: false }).limit(3000),
      supabase.from('objetivos').select('id, nombre'),
    ]);
    if (movsR.error) throw movsR.error;
    const nombreObj = {}; (objsR.data || []).forEach(o => { nombreObj[o.id] = o.nombre; });
    // Las prestadas se muestran siempre, aunque sean viejas: son lo accionable.
    const filas = (movsR.data || []).filter(m => m.estado === 'afuera' || m.created_at >= desde)
      .map(m => MOVM.armarFila(m, nombreObj));
    const afuera = filas.filter(f => f.estado === 'afuera');
    res.json({
      dias, movimientos: filas,
      resumen: { afuera: afuera.length, vencidas: afuera.filter(f => f.vencida).length,
        volvieron: filas.filter(f => f.estado === 'volvio').length, se_quedaron: filas.filter(f => f.estado === 'se_quedo').length },
    });
  } catch (err) {
    res.status(500).json({ error: /movimientos_maquinas/.test(err.message || '')
      ? 'Falta correr movimientos_maquinas.sql en Supabase (base del bot).' : (err.message || 'Error cargando movimientos') });
  }
});
router.post('/api/movimientos-maquinas/:id/:accion', auth, async (req, res) => {
  try {
    if (!['volvio', 'anular'].includes(req.params.accion)) return res.status(404).json({ error: 'Acción desconocida' });
    const { data: m } = await supabase.from('movimientos_maquinas').select('id, estado').eq('id', req.params.id).maybeSingle();
    if (!m) return res.status(404).json({ error: 'Movimiento inexistente' });
    const quien = (req.usuario || 'panel') + ' (panel)';
    let cambio;
    if (req.params.accion === 'volvio') {
      if (m.estado !== 'afuera') return res.status(409).json({ error: 'Ese movimiento ya está cerrado.' });
      cambio = { estado: 'volvio', volvio_at: new Date().toISOString(), volvio_por: quien };
    } else {
      cambio = { estado: 'anulado', obs: 'Anulado por ' + quien };
    }
    const { error } = await supabase.from('movimientos_maquinas').update(cambio).eq('id', m.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: err.message || 'No pude actualizar el movimiento' });
  }
});

// Cargar/editar a mano el stock de un objetivo desde el panel, sin esperar la
// respuesta del capataz por WhatsApp. Reemplaza los ítems del censo del
// período y lo marca respondido.
// Columnas reales de censos_stock_items: censo_id, tipo_equipo, cantidad,
// numeros (array), observacion. NO se toca `origen` (parece acotado a los
// valores que escribe el bot) ni se siembra el inventario: para eso está el
// botón "Sembrar desde el censo" de la solapa Inventario.
router.post('/api/stock/censo/:id/items', auth, async (req, res) => {
  try {
    const entrada = Array.isArray(req.body && req.body.items) ? req.body.items : null;
    if (!entrada) return res.status(422).json({ error: 'Faltan los equipos' });
 
    const items = [];
    for (const i of entrada) {
      const tipo = String((i && i.tipo) || '').trim();
      if (!tipo) continue;                       // fila vacía: se ignora
      const numeros = Array.isArray(i.numeros)
        ? i.numeros.map(n => String(n).trim()).filter(Boolean)
        : String(i.numeros || '').split(/[,;\s]+/).map(n => n.trim()).filter(Boolean);
      let cantidad = parseInt(i.cantidad) || 0;
      // Si enumeró máquinas, mandan los números: es lo verificable.
      if (numeros.length && cantidad < numeros.length) cantidad = numeros.length;
      if (!cantidad) cantidad = numeros.length || 1;
      items.push({ tipo_equipo: tipo, cantidad, numeros, observacion: (i.observacion || '').trim() || null });
    }
    if (!items.length) return res.status(422).json({ error: 'Cargá al menos un equipo' });
 
    const { data: censo, error: eC } = await supabase
      .from('censos_stock').select('id, periodo, objetivo_id, objetivos(nombre)')
      .eq('id', req.params.id).maybeSingle();
    if (eC) throw eC;
    if (!censo) return res.status(404).json({ error: 'No encontré ese censo' });
 
    const { error: eD } = await supabase
      .from('censos_stock_items').delete().eq('censo_id', censo.id);
    if (eD) throw eD;
 
    const { error: eI } = await supabase.from('censos_stock_items')
      .insert(items.map(i => Object.assign({ censo_id: censo.id }, i)));
    if (eI) throw eI;
 
    const { error: eU } = await supabase.from('censos_stock')
      .update({ estado: 'respondido', respondido_at: new Date().toISOString() })
      .eq('id', censo.id);
    if (eU) throw eU;
 
    const total = items.reduce((s2, i) => s2 + i.cantidad, 0);
    // Foto semanal, igual que cuando responde el capataz por el bot.
    await require('./stock').guardarFotoSemanal(censo.objetivo_id, censo.id, items, { nombre: req.usuario || 'panel' }, 'panel');
    console.log(`[stock] carga manual desde panel · ${censo.objetivos ? censo.objetivos.nombre : censo.objetivo_id} · ` +
      `${censo.periodo} · ${items.length} tipos, ${total} equipos · por ${req.usuario || '?'}`);
    res.json({ ok: true, tipos: items.length, equipos: total });
  } catch (err) {
    console.error('cargar stock manual:', err);
    res.status(500).json({ error: 'No pude guardar el stock' });
  }
});
 
// ── Padrón de máquinas ────────────────────────────────────────
// Una fila por máquina física. La llave es codigo_interno, normalizado en
// codigo_norm para poder cruzarlo con incidencias.numero_unidad, que es
// texto libre cargado por capataces ("h13", "H 13", "13").
function normCodigo(v) {
  return String(v || '').toLowerCase().normalize('NFD').replace(/[\u0300-\u036f]/g, '')
    .replace(/[^a-z0-9]/g, '');
}
 
// Fechas de la planilla: 1/03/2024, 30/9/2025, 2024-03-01, oct-21.
// Devuelve YYYY-MM-DD o null. Nunca inventa: si no la entiende, null.
function fechaPlanilla(v) {
  const t = String(v || '').trim();
  if (!t) return null;
  let m = t.match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (m) return t;
  m = t.match(/^(\d{1,2})[\/\-.](\d{1,2})[\/\-.](\d{2,4})$/);
  if (m) {
    const d = m[1].padStart(2, '0'), mes = m[2].padStart(2, '0');
    let a = m[3]; if (a.length === 2) a = (Number(a) > 70 ? '19' : '20') + a;
    return `${a}-${mes}-${d}`;
  }
  // "oct-21" / "abr-20": mes abreviado + año de dos dígitos
  const MESES = { ene: '01', feb: '02', mar: '03', abr: '04', may: '05', jun: '06',
                  jul: '07', ago: '08', sep: '09', set: '09', oct: '10', nov: '11', dic: '12' };
  m = t.toLowerCase().match(/^([a-záéíóú]{3})[\-\/ ](\d{1,4})$/);
  if (m && MESES[m[1]]) {
    const a = m[2];
    // Solo año de 2 o 4 dígitos. "oct-3" es ambiguo (¿2003? ¿3 de octubre?
    // ¿2023 cortado por Excel?) y no se adivina: vuelve null y se reporta
    // como error para que se corrija en la planilla.
    if (a.length === 4) return `${a}-${MESES[m[1]]}-01`;
    if (a.length === 2) return `${(Number(a) > 70 ? '19' : '20') + a}-${MESES[m[1]]}-01`;
    return null;
  }
  return null;
}
 
const CAMPOS_MAQUINA = ['codigo_interno', 'tipo_equipo', 'maquina', 'marca', 'modelo',
  'alimentacion', 'numero_serie', 'fecha_compra', 'precio_compra', 'proveedor',
  'objetivo_id', 'objetivo_texto', 'estado', 'rectificaciones', 'fecha_rectificacion',
  'motivo_baja', 'fecha_baja', 'notas'];
 
function limpiarMaquina(body) {
  const out = {};
  for (const k of CAMPOS_MAQUINA) {
    if (body[k] === undefined) continue;
    let v = body[k];
    if (['fecha_compra', 'fecha_baja', 'fecha_rectificacion'].includes(k)) v = fechaPlanilla(v);
    else if (k === 'precio_compra') v = v === '' || v == null ? null : Number(String(v).replace(/[^\d.,-]/g, '').replace(/\./g, '').replace(',', '.')) || null;
    else if (k === 'objetivo_id') v = v || null;
    else if (typeof v === 'string') v = v.trim() || null;
    out[k] = v;
  }
  if (out.codigo_interno) out.codigo_norm = normCodigo(out.codigo_interno);
  // Coherencia: si hay fecha de baja o motivo, la máquina está de baja.
  if (out.fecha_baja || (out.motivo_baja && out.estado !== 'activa')) out.estado = out.estado === 'activa' ? 'baja' : (out.estado || 'baja');
  return out;
}
 
// Listado del padrón, con la vida útil ya calculada por la vista.
router.get('/api/maquinas', auth, async (req, res) => {
  try {
    let q = supabase.from('maquinas_vida').select('*').order('tipo_equipo').order('codigo_interno');
    if (req.query.tipo) q = q.eq('tipo_equipo', req.query.tipo);
    if (req.query.estado) q = q.eq('estado', req.query.estado);
    const { data, error } = await q;
    if (error) throw error;
 
    // Objetivos para el selector y para mostrar el nombre.
    const { data: objs } = await supabase.from('objetivos').select('id, nombre').eq('activo', true).order('nombre');
    res.json({ maquinas: data || [], objetivos: objs || [] });
  } catch (err) {
    console.error('maquinas:', err);
    res.status(500).json({ error: 'No pude cargar el padrón (¿corriste maquinas.sql?)' });
  }
});
 
// Ficha: la máquina + TODAS sus reparaciones, cruzadas por número interno.
// Esto es lo que hoy no existe: stock y taller no se hablaban.
router.get('/api/maquinas/:id', auth, async (req, res) => {
  try {
    const { data: maq, error } = await supabase.from('maquinas_vida').select('*').eq('id', req.params.id).maybeSingle();
    if (error) throw error;
    if (!maq) return res.status(404).json({ error: 'No encontré esa máquina' });
 
    // numero_unidad es texto libre: se compara normalizado, no por igualdad.
    const { data: incs } = await supabase.from('incidencias')
      .select('id, numero_unidad, tipo_equipo, tipo_falla, descripcion, prioridad, estado, created_at, fecha_finalizado, puntos_ia, puntos_ia_horas, mecanicos(nombre), repuestos_taller(items,nota_precio,estado)')
      .order('created_at', { ascending: false }).limit(500);
    const suyas = (incs || []).filter(i => normCodigo(i.numero_unidad) === maq.codigo_norm
      && (!maq.tipo_equipo || !i.tipo_equipo || normCodigo(i.tipo_equipo) === normCodigo(maq.tipo_equipo)));
 
    // Plata: solo lo que tiene precio cargado en la nota de pedido.
    let gastoRepuestos = 0, conPrecio = 0;
    suyas.forEach(i => (i.repuestos_taller || []).forEach(r => {
      if (r.nota_precio != null) { gastoRepuestos += Number(r.nota_precio) || 0; conPrecio++; }
    }));
    const horas = suyas.reduce((a, i) => a + (Number(i.puntos_ia_horas) || 0), 0);
 
    res.json({ maquina: maq, reparaciones: suyas,
      resumen: { total: suyas.length, gasto_repuestos: gastoRepuestos, repuestos_con_precio: conPrecio,
                 horas_taller: Math.round(horas * 10) / 10 } });
  } catch (err) {
    console.error('maquina ficha:', err);
    res.status(500).json({ error: 'No pude cargar la ficha' });
  }
});
 
router.post('/api/maquinas', auth, async (req, res) => {
  try {
    const fila = limpiarMaquina(req.body || {});
    if (!fila.codigo_interno) return res.status(422).json({ error: 'Falta el número interno' });
    const { data, error } = await supabase.from('maquinas').insert(fila).select().single();
    if (error) {
      if (String(error.message || '').includes('duplicate')) return res.status(422).json({ error: `Ya existe una máquina con el número ${fila.codigo_interno}` });
      throw error;
    }
    console.log(`[maquinas] alta ${fila.codigo_interno} (${fila.tipo_equipo || '?'}) por ${req.usuario || '?'}`);
    res.json(data);
  } catch (err) {
    console.error('alta maquina:', err);
    res.status(500).json({ error: 'No pude dar de alta la máquina' });
  }
});
 
router.patch('/api/maquinas/:id', auth, async (req, res) => {
  try {
    const fila = limpiarMaquina(req.body || {});
    fila.updated_at = new Date().toISOString();
    const { data, error } = await supabase.from('maquinas').update(fila).eq('id', req.params.id).select().single();
    if (error) throw error;
    res.json(data);
  } catch (err) {
    console.error('editar maquina:', err);
    res.status(500).json({ error: 'No pude guardar los cambios' });
  }
});
 
router.delete('/api/maquinas/:id', auth, async (req, res) => {
  try {
    const { error } = await supabase.from('maquinas').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'No pude borrar la máquina' });
  }
});
 
// Importar la planilla pegada desde Excel (TSV o CSV con ;).
// Modo previsualizar: no escribe nada, devuelve lo que haría.
router.post('/api/maquinas/importar', auth, async (req, res) => {
  try {
    const texto = String((req.body && req.body.texto) || '');
    const previsualizar = !!(req.body && req.body.previsualizar);
    const tipoDefault = String((req.body && req.body.tipo_equipo) || '').trim() || null;
    const lineas = texto.split(/\r?\n/).map(l => l.trim()).filter(Boolean);
    if (!lineas.length) return res.status(422).json({ error: 'No pegaste nada' });
 
    const partir = l => l.includes('\t') ? l.split('\t') : l.split(';');
    // Cabecera: se busca por nombre, no por posición — el orden de columnas
    // de la planilla puede cambiar.
    const cab = partir(lineas[0]).map(h => normCodigo(h));
    const col = (...nombres) => {
      for (const n of nombres) { const i = cab.indexOf(normCodigo(n)); if (i >= 0) return i; }
      return -1;
    };
    const iMaq = col('maquina'), iNum = col('nint', 'n int', 'numero interno', 'interno'),
          iObj = col('objetivo'), iCom = col('compra', 'fecha compra'),
          iRec = col('rectificaciones'), iFRep = col('fecha rep', 'fecha rep.'),
          iMot = col('motivo de baja', 'motivo baja'), iFBaja = col('fecha baja'),
          iEst = col('estado'), iTipo = col('tipo', 'tipo equipo');
    if (iNum < 0) return res.status(422).json({ error: 'No encontré la columna del número interno (N° INT). Pegá también la fila de títulos.' });
 
    const { data: objs } = await supabase.from('objetivos').select('id, nombre').eq('activo', true);
    const buscarObj = txt => {
      const n = normCodigo(txt); if (!n) return null;
      const ex = (objs || []).find(o => normCodigo(o.nombre) === n);
      if (ex) return ex.id;
      const parcial = (objs || []).filter(o => normCodigo(o.nombre).includes(n) || n.includes(normCodigo(o.nombre)));
      return parcial.length === 1 ? parcial[0].id : null;   // ambiguo → texto libre
    };
 
    const filas = [], errores = [];
    for (let i = 1; i < lineas.length; i++) {
      const c = partir(lineas[i]);
      const val = ix => ix >= 0 && c[ix] != null ? String(c[ix]).trim() : '';
      const codigo = val(iNum);
      if (!codigo) continue;                       // fila de totales o vacía
      if (/^total/i.test(codigo)) continue;
      const estadoTxt = val(iEst).toLowerCase();
      const fechaBaja = fechaPlanilla(val(iFBaja));
      const motivo = val(iMot);
      const estado = estadoTxt.startsWith('baja') || fechaBaja || (motivo && !estadoTxt.startsWith('activ')) ? 'baja' : 'activa';
      const objTxt = val(iObj);
      const fila = {
        codigo_interno: codigo, codigo_norm: normCodigo(codigo),
        tipo_equipo: val(iTipo) || tipoDefault,
        maquina: val(iMaq) || null,
        fecha_compra: fechaPlanilla(val(iCom)),
        objetivo_id: buscarObj(objTxt), objetivo_texto: objTxt || null,
        estado,
        rectificaciones: val(iRec) || null,
        fecha_rectificacion: fechaPlanilla(val(iFRep)),
        motivo_baja: motivo || null, fecha_baja: fechaBaja,
      };
      if (!fila.fecha_compra && val(iCom)) errores.push(`${codigo}: no entendí la fecha de compra "${val(iCom)}"`);
      if (!fila.fecha_baja && val(iFBaja)) errores.push(`${codigo}: no entendí la fecha de baja "${val(iFBaja)}" (queda de baja, sin fecha)`);
      // Una baja anterior a la compra no puede ser: rompe la vida útil.
      if (fila.fecha_compra && fila.fecha_baja && fila.fecha_baja < fila.fecha_compra)
        errores.push(`${codigo}: la baja (${fila.fecha_baja}) es ANTERIOR a la compra (${fila.fecha_compra}) — revisá la planilla`);
      filas.push(fila);
    }
    if (!filas.length) return res.status(422).json({ error: 'No encontré filas con número interno' });
 
    // Repetidos dentro de lo pegado
    const vistos = new Set(), dupes = [];
    filas.forEach(f => { if (vistos.has(f.codigo_norm)) dupes.push(f.codigo_interno); vistos.add(f.codigo_norm); });
 
    const { data: existentes } = await supabase.from('maquinas').select('codigo_norm');
    const yaEstan = new Set((existentes || []).map(m => m.codigo_norm));
    const nuevas = filas.filter(f => !yaEstan.has(f.codigo_norm));
    const repetidas = filas.filter(f => yaEstan.has(f.codigo_norm));
 
    if (previsualizar) {
      return res.json({ previsualizacion: true, leidas: filas.length, nuevas: nuevas.length,
        ya_estaban: repetidas.length, duplicadas_en_lo_pegado: dupes, errores,
        muestra: nuevas.slice(0, 5) });
    }
 
    let insertadas = 0;
    for (let i = 0; i < nuevas.length; i += 100) {
      const tanda = nuevas.slice(i, i + 100).filter((f, ix, arr) => arr.findIndex(x => x.codigo_norm === f.codigo_norm) === ix);
      const { error } = await supabase.from('maquinas').insert(tanda);
      if (error) throw error;
      insertadas += tanda.length;
    }
    console.log(`[maquinas] importadas ${insertadas} de ${filas.length} por ${req.usuario || '?'}`);
    res.json({ insertadas, leidas: filas.length, ya_estaban: repetidas.length, errores });
  } catch (err) {
    console.error('importar maquinas:', err);
    res.status(500).json({ error: 'No pude importar: ' + (err.message || err) });
  }
});
 
// ── Pañol ─────────────────────────────────────────────────────
// Lo que se guarda en el pañol y lo que sale a cada objetivo. El alta y la
// corrección se hacen desde el panel; las salidas y devoluciones las
// registra el pañolero desde la app.
router.get('/api/panol', auth, async (req, res) => {
  try {
    const [items, movs, hist] = await Promise.all([
      supabase.from('panol_disponible').select('*').order('nombre'),
      supabase.from('panol_movimientos').select('*, objetivos(nombre)')
        .eq('estado', 'afuera').order('retorno_previsto'),
      // Últimos movimientos de todo tipo: sin esto los ingresos que carga
      // el pañolero no se pueden auditar desde el panel.
      supabase.from('panol_movimientos').select('*, objetivos(nombre)')
        .order('created_at', { ascending: false }).limit(120),
    ]);
    if (items.error) throw items.error;
    res.json({ items: items.data || [], afuera: movs.data || [], movimientos: hist.data || [] });
  } catch (err) {
    console.error('panol:', err);
    res.status(500).json({ error: 'No pude cargar el pañol (¿corriste panol.sql?)' });
  }
});
 
// Alta y edición de un ítem del pañol
router.post('/api/panol/items', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const fila = {
      nombre: String(b.nombre || '').trim(),
      categoria: ['herramienta', 'insumo', 'repuesto', 'otro'].includes(b.categoria) ? b.categoria : 'herramienta',
      // Los insumos se consumen: no vuelven. Las herramientas sí.
      retornable: b.retornable != null ? !!b.retornable : b.categoria !== 'insumo',
      codigo: String(b.codigo || '').trim() || null,
      marca: String(b.marca || '').trim() || null,
      cantidad: Number(b.cantidad) || 0,
      unidad: String(b.unidad || 'u').trim() || 'u',
      ubicacion: String(b.ubicacion || '').trim() || null,
      minimo: Number(b.minimo) || 0,
      notas: String(b.notas || '').trim() || null,
      activo: b.activo !== false,
      // Niveles de reposición: null = no se controla (no es lo mismo que 0)
      punto_pedido: b.punto_pedido == null || b.punto_pedido === '' ? null : Number(b.punto_pedido),
      cantidad_compra: b.cantidad_compra == null || b.cantidad_compra === '' ? null : Number(b.cantidad_compra),
      proveedor: String(b.proveedor || '').trim() || null,
    };
    if (!fila.nombre) return res.status(422).json({ error: 'Falta el nombre' });
    if (fila.cantidad < 0) return res.status(422).json({ error: 'La cantidad no puede ser negativa' });
    // Coherencia herramienta/consumible: ver panol_reglas.js. Un consumible se
    // descuenta del stock en cada salida, así que una máquina cargada como tal
    // desaparece del pañol sin rastro.
    const malItem = validarItemPanol(fila, (req.body || {}).confirmar_consumible === true);
    if (malItem) return res.status(422).json(malItem);
 
    if (b.id) {
      const { error } = await supabase.from('panol_items').update(fila).eq('id', b.id);
      if (error) throw error;
      return res.json({ ok: true, id: b.id });
    }
    const { data, error } = await supabase.from('panol_items').insert(fila).select().single();
    if (error) throw error;
    res.json({ ok: true, id: data.id });
  } catch (err) {
    console.error('panol item:', err);
    res.status(500).json({ error: 'No pude guardar el ítem' });
  }
});
 
// Borrar un ítem del pañol. Si tiene movimientos NO se borra: se archiva
// (activo=false), así no se pierde el historial de a dónde fue cada cosa.
router.delete('/api/panol/items/:id', auth, async (req, res) => {
  try {
    const { data: movs, error: e1 } = await supabase.from('panol_movimientos')
      .select('id, estado').eq('item_id', req.params.id);
    if (e1) throw e1;
    const afuera = (movs || []).filter(m => m.estado === 'afuera').length;
    if (afuera) {
      return res.status(422).json({ error: `No puedo borrarlo: hay ${afuera} afuera sin devolver` });
    }
    if ((movs || []).length) {
      const { error } = await supabase.from('panol_items').update({ activo: false }).eq('id', req.params.id);
      if (error) throw error;
      return res.json({ ok: true, archivado: true, movimientos: movs.length });
    }
    const { error } = await supabase.from('panol_items').delete().eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true, archivado: false });
  } catch (err) {
    console.error('panol borrar:', err);
    res.status(500).json({ error: 'No pude borrar el ítem' });
  }
});
 
// Historial de movimientos de un ítem
router.get('/api/panol/items/:id/movimientos', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('panol_movimientos')
      .select('*, objetivos(nombre)').eq('item_id', req.params.id)
      .order('fecha_salida', { ascending: false }).limit(60);
    if (error) throw error;
    res.json(data || []);
  } catch (err) {
    res.status(500).json({ error: 'No pude traer el historial' });
  }
});
 
// Devolución desde el panel (por si el pañolero no la registró)
router.post('/api/panol/movimientos/:id/devolver', auth, async (req, res) => {
  try {
    const { error } = await supabase.from('panol_movimientos').update({
      estado: 'devuelto', fecha_devolucion: new Date().toISOString(),
      recibio: String((req.body && req.body.recibio) || 'panel').trim(),
      nota_devolucion: String((req.body && req.body.nota) || '').trim() || null,
    }).eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'No pude registrar la devolución' });
  }
});
 
// ── Pañol · reposición (el 80/20) ─────────────────────────────
// Unas pocas cosas se llevan casi todo el movimiento (bolsas, tanza,
// carreteles, tapas). El ABC las separa solo, con los movimientos reales:
// A = las que acumulan el primer 80% del consumo, B hasta el 95%, C el
// resto. Sobre las A tiene sentido poner punto de pedido; sobre las C no.
router.get('/api/panol/reposicion', auth, async (req, res) => {
  try {
    const [cons, disp] = await Promise.all([
      supabase.from('panol_consumo').select('*'),
      supabase.from('panol_disponible').select('id, disponible, afuera, minimo, retornable, ubicacion, marca'),
    ]);
    if (cons.error) throw cons.error;
    const dispPorId = {};
    (disp.data || []).forEach(d => { dispPorId[d.id] = d; });
 
    const filas = (cons.data || []).map(c => ({ ...c, ...(dispPorId[c.id] || {}) }));
    // ABC por consumo acumulado
    const conConsumo = filas.filter(f => Number(f.consumo_90d) > 0)
      .sort((a, b) => Number(b.consumo_90d) - Number(a.consumo_90d));
    const total = conConsumo.reduce((a, f) => a + Number(f.consumo_90d), 0);
    let acum = 0;
    conConsumo.forEach(f => {
      acum += Number(f.consumo_90d);
      const pct = total ? acum / total : 0;
      f.clase = pct <= 0.8 ? 'A' : pct <= 0.95 ? 'B' : 'C';
      f.pct_acum = Math.round(pct * 1000) / 10;
    });
    filas.filter(f => !f.clase).forEach(f => { f.clase = 'sin movimiento'; });
 
    // Sugerencia de punto de pedido: consumo de un mes + medio mes de
    // colchón, redondeado para arriba. Es una propuesta, se edita a mano.
    filas.forEach(f => {
      const cm = Number(f.consumo_mes) || 0;
      f.sugerido = cm > 0 ? Math.ceil(cm * 1.5) : null;
      const d = Number(f.disponible);
      const pp = f.punto_pedido != null ? Number(f.punto_pedido) : null;
      f.hay_que_comprar = pp != null ? d <= pp : (Number(f.minimo) > 0 && d <= Number(f.minimo));
      f.cobertura_dias = cm > 0 ? Math.round((d / cm) * 30) : null;
    });
    res.json({
      filas,
      total_consumo: total,
      resumen: {
        A: filas.filter(f => f.clase === 'A').length,
        B: filas.filter(f => f.clase === 'B').length,
        C: filas.filter(f => f.clase === 'C').length,
        sin_movimiento: filas.filter(f => f.clase === 'sin movimiento').length,
        comprar: filas.filter(f => f.hay_que_comprar).length,
      },
    });
  } catch (err) {
    console.error('panol reposicion:', err);
    res.status(500).json({ error: 'No pude calcular la reposición (¿corriste panol_reposicion.sql?)' });
  }
});
 
// ── Reporte mensual para gerencia ─────────────────────────────
// Todo lo que necesita el informe en UNA llamada: reparaciones del mes,
// criticidad, tiempos de resolución, reingresos y estado del pañol.
/* Agrupa los tipos de equipo en FAMILIAS de taller: lo que importa no es
   el nombre exacto que escribió el capataz sino qué clase de trabajo es.
   El orden importa — "Mini tractor" contiene "tractor", así que las reglas
   específicas van antes que las generales. */
const FAMILIAS_EQUIPO = [
  [/hidro\s*gr|hidrogr/i,                          'Hidro grúas'],
  [/camion(?!eta)|volcador|batea|chasis/i,         'Camiones'],
  [/camioneta|toyota|hilux|amarok|ranger|utilitar/i, 'Camionetas y utilitarios'],
  [/mini\s*tractor|giro\s*cero|tractor|desmalez|retro|pala\s*cargad/i, 'Tractores y viales'],
  [/carro|remolque|acoplad|trailer|batea/i,        'Carros y remolques'],
  [/motoguada|motosierra|sopladora|bordead|extensible|pertiga|hidrolavad|cortadora|motobomb/i, 'Máquinas 2 tiempos'],
  [/sisterna|cisterna|tanque|generador|compresor/i, 'Equipos fijos'],
];
function familiaEquipo(tipo) {
  const raw = String(tipo || '').trim();
  if (!raw) return 'Sin clasificar';
  // SIN ACENTOS antes de comparar: "Camión" no matcheaba /camion/ y caía en
  // Otros; lo mismo pasaría con "grúa" y "pértiga".
  const t = raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '');
  for (const [re, nombre] of FAMILIAS_EQUIPO) if (re.test(t)) return nombre;
  return 'Otros';
}
 
router.get('/api/reportes/mensual', auth, async (req, res) => {
  try {
    const mes = /^\d{4}-\d{2}$/.test(String(req.query.mes || '')) ? req.query.mes
      : new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' }).slice(0, 7);
    const desde = `${mes}-01T00:00:00`;
    const [a, m] = mes.split('-').map(Number);
    const hasta = new Date(Date.UTC(a, m, 1)).toISOString();
    // Días del período. Si el mes está en curso, solo los transcurridos: con
    // 8 días de septiembre no se puede dividir por 30 y decir que el consumo
    // bajó. Se cuentan también los hábiles, que es contra lo que trabajan las
    // máquinas (el promedio por jornada usa esos, no los calendario).
    const hoyCba = new Date(new Date().toLocaleString('en-US', { timeZone: 'America/Argentina/Cordoba' }));
    const finMesReal = new Date(Date.UTC(a, m, 0));
    const esMesEnCurso = hoyCba.getFullYear() === a && (hoyCba.getMonth() + 1) === m;
    const ultimoDia = esMesEnCurso ? hoyCba.getDate() : finMesReal.getUTCDate();
    let diasHabiles = 0;
    for (let d2 = 1; d2 <= ultimoDia; d2++) {
      const dow = new Date(Date.UTC(a, m - 1, d2)).getUTCDay();
      if (dow !== 0 && dow !== 6) diasHabiles++;
    }
 
    // Para reingresos se miran también los 60 días previos: una máquina
    // que volvió este mes pudo haberse reparado el mes pasado.
    const desdePrevio = new Date(Date.UTC(a, m - 3, 1)).toISOString();
 
    // Para el promedio mensual por camión se necesita el histórico entero,
    // no solo el mes: el promedio de un mes contra sí mismo no dice nada.
    // 12 meses atrás desde el primer día del mes que se está mirando
    const desdeAnio = new Date(Date.UTC(a, m - 12, 1)).toISOString();
    const [inc, prev, panolItems, panolMovs, bateasHist, unidades, paradasHoy, incAnio,
           cargasComb, maqObj, aliasObj, objsMaestro] = await Promise.all([
      supabase.from('incidencias')
        .select('*, objetivos(nombre), mecanicos(nombre), capataces(nombre)')
        .gte('created_at', desde).lt('created_at', hasta),
      supabase.from('incidencias')
        .select('id, tipo_equipo, numero_unidad, tipo_falla, fecha_finalizado, mecanico_id, mecanicos(nombre)')
        .gte('created_at', desdePrevio).lt('created_at', hasta),
      supabase.from('panol_disponible').select('*').then(r => r, () => ({ data: [] })),
      supabase.from('panol_movimientos').select('*').gte('fecha_salida', desde).lt('fecha_salida', hasta)
        .then(r => r, () => ({ data: [] })),
      // MISMO select que /api/viajes, que es el que anda. Cualquier cosa de
      // más acá hacía fallar la consulta entera y, como el error se
      // silenciaba, el informe mostraba 0 bateas sin decir por qué.
      // `paradas` no se pide: es una COLUMNA del viaje y viene en el *.
      // El filtro de anulados se hace en JS, no con .neq(): si la columna
      // `estado` no existiera, el .neq() voltearía toda la consulta.
      supabase.from('viajes_bateas')
        .select('*, capataces(nombre), unidades(patente)')
        .lt('fecha', hasta.slice(0, 10))
        .then(r => r, (e) => { console.error('[reporte] viajes_bateas:', e && e.message); return { data: [] }; }),
      supabase.from('unidades').select('id, patente, marca_modelo, tipo_rodado')
        .then(r => r, () => ({ data: [] })),
      // Paradas AHORA: todas las abiertas con equipo_parado, sin filtro de
      // mes — una máquina parada desde julio sigue parada hoy.
      supabase.from('incidencias')
        .select('id, tipo_equipo, numero_unidad, prioridad, created_at, objetivos(nombre)')
        .eq('equipo_parado', true).neq('estado', 'finalizado'),
      // Solo la fecha y el motivo de cierre, para la evolución anual del pie
      // del informe. Es liviano: una columna por incidencia.
      supabase.from('incidencias').select('created_at, motivo_cierre')
        .gte('created_at', desdeAnio).lt('created_at', hasta)
        .then(r => r, () => ({ data: [] })),
      // Combustible del mes: los ítems traen el destino de cada bidón, que
      // puede ser un objetivo distinto al de la carga.
      supabase.from('cargas_combustible')
        .select('estado, litros_total, fecha, objetivos(nombre), cargas_combustible_items(litros, destino, destino_detalle)')
        .gte('fecha', desde.slice(0, 10)).lt('fecha', hasta.slice(0, 10))
        .then(r => r, () => ({ data: [] })),
      // Las máquinas salen del ÚLTIMO CENSO RESPONDIDO de cada objetivo, que
      // es la misma fuente que muestra Stock → General. Antes se usaba
      // `stock_objetivo`, que está poblada solo para algunos objetivos: por
      // eso Viarava aparecía "sin censo" en el reporte y con 11 equipos en
      // Stock. Sin período fijo: se toma el censo más reciente que haya.
      supabase.from('censos_stock')
        .select('objetivo_id, periodo, censos_stock_items(tipo_equipo, cantidad)')
        .eq('estado', 'respondido').order('periodo', { ascending: false })
        .then(r => r, () => ({ data: [] })),
      // Alias para unificar los nombres escritos a mano, igual que en el panel
      supabase.from('objetivos_alias').select('alias, objetivos(nombre)')
        .then(r => r, () => ({ data: [] })),
      supabase.from('objetivos').select('id, nombre, grupo_stock')
        .then(r => r, () => ({ data: [] })),
    ]);
    if (inc.error) throw inc.error;
    const filas = inc.data || [];
 
    const dias = (ini, fin) => {
      if (!ini || !fin) return null;
      const d = (new Date(fin) - new Date(ini)) / 86400000;
      return d >= 0 ? d : null;
    };
    // Las cerradas SIN REPARAR (el equipo nunca llegó, se resolvió en el
    // objetivo, etc.) no son reparaciones: si contaran, inflarían las
    // "finalizadas" y arrastrarían el promedio de días hacia abajo.
    const sinReparar = filas.filter(r => r.motivo_cierre);
    const reparaciones = filas.filter(r => !r.motivo_cierre);
    const finalizadas = reparaciones.filter(r => r.estado === 'finalizado' && r.fecha_finalizado);
    const tiempos = finalizadas.map(r => dias(r.created_at, r.fecha_finalizado)).filter(x => x != null);
    const prom = tiempos.length ? tiempos.reduce((s, x) => s + x, 0) / tiempos.length : 0;
    const orden = tiempos.slice().sort((x, y) => x - y);
    const mediana = orden.length ? (orden.length % 2 ? orden[(orden.length - 1) / 2]
      : (orden[orden.length / 2 - 1] + orden[orden.length / 2]) / 2) : 0;
 
    // Por criticidad, de más a menos
    const ORDEN_PRIO = ['critico', 'alta', 'media', 'baja'];
    const porPrioridad = ORDEN_PRIO.map(p => {
      const del = reparaciones.filter(r => String(r.prioridad || '').toLowerCase() === p);
      const t = del.filter(r => r.estado === 'finalizado' && r.fecha_finalizado)
        .map(r => dias(r.created_at, r.fecha_finalizado)).filter(x => x != null);
      return {
        prioridad: p, cantidad: del.length,
        finalizadas: del.filter(r => r.estado === 'finalizado').length,
        parados: del.filter(r => r.equipo_parado).length,
        dias_prom: t.length ? Math.round((t.reduce((s, x) => s + x, 0) / t.length) * 10) / 10 : null,
      };
    }).filter(x => x.cantidad);
 
    // Tipos de falla, de más frecuente a menos, con su tiempo
    const porFalla = {};
    reparaciones.forEach(r => {
      const k = r.tipo_falla || 'Sin especificar';
      if (!porFalla[k]) porFalla[k] = { falla: k, cantidad: 0, criticas: 0, tiempos: [] };
      porFalla[k].cantidad++;
      if (['critico', 'alta'].includes(String(r.prioridad || '').toLowerCase())) porFalla[k].criticas++;
      const t = dias(r.created_at, r.fecha_finalizado);
      if (t != null) porFalla[k].tiempos.push(t);
    });
    const fallas = Object.values(porFalla).map(f => ({
      falla: f.falla, cantidad: f.cantidad, criticas: f.criticas,
      dias_prom: f.tiempos.length ? Math.round((f.tiempos.reduce((s, x) => s + x, 0) / f.tiempos.length) * 10) / 10 : null,
    })).sort((x, y) => y.criticas - x.criticas || y.cantidad - x.cantidad);
 
    // REINGRESOS: misma unidad que vuelve dentro de los 30 días de una
    // finalización anterior. Es el indicador de calidad de la reparación.
    const norm = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const previas = (prev.data || []).filter(r => r.fecha_finalizado);
    const reingresos = [];
    reparaciones.forEach(r => {
      const u = norm(r.numero_unidad);
      if (!u || u === 'sn') return;
      const base = previas.filter(p => p.id !== r.id && norm(p.numero_unidad) === u
        && new Date(p.fecha_finalizado) < new Date(r.created_at)
        && (new Date(r.created_at) - new Date(p.fecha_finalizado)) / 86400000 <= 30);
      if (base.length) {
        const b = base.sort((x, y) => new Date(y.fecha_finalizado) - new Date(x.fecha_finalizado))[0];
        reingresos.push({
          unidad: r.numero_unidad, equipo: r.tipo_equipo,
          falla_previa: b.tipo_falla, falla_ahora: r.tipo_falla,
          dias: Math.round((new Date(r.created_at) - new Date(b.fecha_finalizado)) / 86400000),
          mecanico: b.mecanicos ? b.mecanicos.nombre : null,
          misma_falla: norm(b.tipo_falla) === norm(r.tipo_falla),
        });
      }
    });
 
    const cuenta = (arr, f) => {
      const m2 = {};
      arr.forEach(r => { const k = f(r) || '—'; m2[k] = (m2[k] || 0) + 1; });
      return Object.entries(m2).map(([k, v]) => ({ nombre: k, cantidad: v }))
        .sort((x, y) => y.cantidad - x.cantidad);
    };
 
    // ── BATEAS ────────────────────────────────────────────────
    // OJO: viajes_bateas NO tiene m3_total ni objetivo_id. Los m³ se
    // calculan con la constante de siempre y los objetivos viven en el
    // jsonb `paradas` (cada parada es {objetivo_nombre, bateas}).
    const M3_BATEA_REP = 14;
    const bateasPorObjetivo = (viajes) => {
      const m2 = {};
      viajes.forEach(v => {
        (Array.isArray(v.paradas) ? v.paradas : []).forEach(pr => {
          const k = pr.objetivo_nombre || '—';
          m2[k] = (m2[k] || 0) + (Number(pr.bateas) || 0);
        });
      });
      return Object.entries(m2).map(([k, v]) => ({ nombre: k, cantidad: v }))
        .sort((x, y) => y.cantidad - x.cantidad);
    };
 
    // Por camión: las del mes, el promedio mensual histórico y el
    // mantenimiento de ese mismo camión (las reparaciones se cruzan por
    // patente normalizada contra numero_unidad, que es texto libre).
    // Supabase no siempre rechaza la promesa: muchos errores vienen en r.error.
    // Sin esto, un select mal escrito devolvía [] y el informe mostraba ceros
    // como si no hubiera habido viajes.
    if (bateasHist.error) console.error('[reporte] viajes_bateas:', bateasHist.error.message);
    const bat = (bateasHist.data || []).filter(v => v.estado !== 'anulado');
    const delMes = bat.filter(v => String(v.fecha || '').slice(0, 7) === mes);
    const normPat = t => String(t || '').toLowerCase().replace(/[^a-z0-9]/g, '');
    const uni = {};
    (unidades.data || []).forEach(u => { uni[u.id] = u; });
 
    const porCamion = {};
    bat.forEach(v => {
      const k = v.unidad_id || 'sin-unidad';
      const u = uni[v.unidad_id] || v.unidades || {};   // el maestro trae marca_modelo
      if (!porCamion[k]) porCamion[k] = {
        unidad_id: v.unidad_id, patente: u.patente || 'sin patente',
        modelo: u.marca_modelo || null,
        bateas_mes: 0, viajes_mes: 0, m3_mes: 0,
        bateas_hist: 0, meses: {}, choferes: {},
      };
      const c = porCamion[k];
      const nb = Number(v.total_bateas) || 0;
      const mesV = String(v.fecha || '').slice(0, 7);
      c.bateas_hist += nb;
      c.meses[mesV] = (c.meses[mesV] || 0) + nb;
      if (mesV === mes) {
        c.bateas_mes += nb;
        c.viajes_mes++;
        c.m3_mes += (Number(v.total_bateas) || 0) * M3_BATEA_REP;
        const ch = v.capataces ? v.capataces.nombre : null;
        if (ch) c.choferes[ch] = (c.choferes[ch] || 0) + nb;
      }
    });
 
    // Mantenimiento de cada camión: incidencias del mes cuya numero_unidad
    // coincide con la patente (o con el código de la unidad)
    const camiones = Object.values(porCamion).map(c => {
      const mesesCon = Object.keys(c.meses).length;
      const repa = filas.filter(r => {
        const n = normPat(r.numero_unidad);
        return n && (n === normPat(c.patente) || (c.modelo && n === normPat(c.modelo)));
      });
      const tRepa = repa.filter(r => r.fecha_finalizado)
        .map(r => dias(r.created_at, r.fecha_finalizado)).filter(x => x != null);
      const chofer = Object.entries(c.choferes).sort((x, y) => y[1] - x[1])[0];
      return {
        patente: c.patente, modelo: c.modelo,
        bateas_mes: c.bateas_mes, viajes_mes: c.viajes_mes,
        m3_mes: Math.round(c.m3_mes * 10) / 10,
        prom_viaje: c.viajes_mes ? Math.round((c.bateas_mes / c.viajes_mes) * 10) / 10 : 0,
        // Promedio mensual histórico: solo cuentan los meses CON actividad,
        // si no un camión que arrancó hace poco queda castigado
        prom_mensual: mesesCon ? Math.round((c.bateas_hist / mesesCon) * 10) / 10 : 0,
        meses_activo: mesesCon,
        bateas_hist: c.bateas_hist,
        chofer: chofer ? chofer[0] : null,
        mant_cantidad: repa.length,
        mant_parado: repa.filter(r => r.equipo_parado).length,
        mant_dias: tRepa.length ? Math.round((tRepa.reduce((s, x) => s + x, 0) / tRepa.length) * 10) / 10 : null,
        mant_abiertas: repa.filter(r => r.estado !== 'finalizado').length,
      };
    }).sort((x, y) => y.bateas_mes - x.bateas_mes);
 
    const totalBateasMes = delMes.reduce((a, v) => a + (Number(v.total_bateas) || 0), 0);
    // Evolución de los últimos 6 meses, para el gráfico
    const evoMeses = {};
    bat.forEach(v => {
      const k = String(v.fecha || '').slice(0, 7);
      if (k) evoMeses[k] = (evoMeses[k] || 0) + (Number(v.total_bateas) || 0);
    });
    const evolucion = Object.entries(evoMeses).sort((a2, b2) => a2[0].localeCompare(b2[0]))
      .slice(-6).map(([k, v]) => ({ nombre: k, cantidad: v }));
 
    const items = panolItems.data || [];
    const movs = panolMovs.data || [];
    res.json({
      mes,
      bateas: {
        total_mes: totalBateasMes,
        viajes_mes: delMes.length,
        m3_mes: totalBateasMes * M3_BATEA_REP,
        camiones,
        evolucion,
        por_objetivo: bateasPorObjetivo(delMes),
      },
      reparaciones: {
        total: reparaciones.length,
        finalizadas: finalizadas.length,
        abiertas: reparaciones.filter(r => r.estado !== 'finalizado').length,
        // Cerradas sin pasar por el taller, contadas aparte
        sin_reparar: sinReparar.length,
        sin_reparar_por_motivo: Object.entries(sinReparar.reduce((a, r) => {
          const k = r.motivo_cierre || 'otro'; a[k] = (a[k] || 0) + 1; return a;
        }, {})).map(([k, v]) => ({ nombre: k.replace(/_/g, ' '), cantidad: v }))
          .sort((x, y) => y.cantidad - x.cantidad),
        no_ingreso: sinReparar.filter(r => r.motivo_cierre === 'no_ingreso').length,
        parados: reparaciones.filter(r => r.equipo_parado).length,   // del mes
        parados_ahora: (paradasHoy.data || []).length,        // a la fecha
        parados_detalle: (paradasHoy.data || []).map(r => ({
          equipo: r.tipo_equipo, unidad: r.numero_unidad, prioridad: r.prioridad,
          objetivo: r.objetivos ? r.objetivos.nombre : null,
          dias: Math.ceil((Date.now() - new Date(r.created_at)) / 86400000),
        })).sort((a2, b2) => b2.dias - a2.dias),
        preventivas: reparaciones.filter(r => r.tipo_mant === 'preventivo').length,
        dias_prom: Math.round(prom * 10) / 10,
        dias_mediana: Math.round(mediana * 10) / 10,
        dias_peor: tiempos.length ? Math.round(Math.max(...tiempos) * 10) / 10 : 0,
        // ── Las que SIGUEN abiertas ──────────────────────────────────
        // dias_prom mide solo lo que se cerró, y eso tiene sesgo de
        // supervivencia: lo que se resuelve rápido se cierra y entra al
        // promedio; lo que se empantana queda abierto y no entra nunca. Por
        // eso convivían "2 d de promedio" y un tractor parado hace 15.
        // Acá se mide la otra pregunta: hace cuánto están abiertas las que
        // no se cerraron, contra hoy.
        // (se llama `pendientes` y no `abiertas` porque `abiertas` ya es el
        // conteo simple que usa el KPI "Reparaciones")
        pendientes: (() => {
          const hoy = Date.now();
          const ab = reparaciones.filter(r => r.estado !== 'finalizado' || !r.fecha_finalizado);
          const edades = ab.map(r => (hoy - new Date(r.created_at)) / 86400000)
            .filter(x => x >= 0).sort((x, y) => x - y);
          const r1 = x => Math.round(x * 10) / 10;
          return {
            cantidad: ab.length,
            dias_prom: edades.length ? r1(edades.reduce((s, x) => s + x, 0) / edades.length) : null,
            dias_mediana: edades.length ? r1(edades[Math.floor(edades.length / 2)]) : null,
            dias_peor: edades.length ? r1(edades[edades.length - 1]) : null,
            esperando_repuestos: ab.filter(r => r.estado === 'esperando_repuestos').length,
            paradas: ab.filter(r => r.equipo_parado).length,
          };
        })(),
        por_prioridad: porPrioridad,
        por_falla: fallas,
        por_objetivo: cuenta(reparaciones, r => r.objetivos && r.objetivos.nombre),
        por_equipo: cuenta(reparaciones, r => r.tipo_equipo),
        // Cuántas de cada FAMILIA se repararon y cuánto tardaron. La pregunta
        // real no es "cuántas motoguadañas se rompieron" sino "cuánto me
        // ocupa el taller cada familia": una hidro grúa no se compara con
        // una 2T. Van correctivo y preventivo por separado porque un
        // preventivo de 2 h y una reparación de 3 días no son lo mismo.
        por_familia: (() => {
          const fam = {};
          reparaciones.forEach(r => {
            const f = familiaEquipo(r.tipo_equipo);
            fam[f] = fam[f] || { familia: f, total: 0, finalizadas: 0, abiertas: 0,
              correctivo: 0, preventivo: 0, parados: 0, tiempos: [], equipos: {}, items: [] };
            const x = fam[f];
            x.total++;
            if (r.tipo_mant === 'preventivo') x.preventivo++; else x.correctivo++;
            if (r.equipo_parado) x.parados++;
            if (r.tipo_equipo) x.equipos[r.tipo_equipo] = (x.equipos[r.tipo_equipo] || 0) + 1;
            // Trazabilidad: una línea por incidencia, para poder abrir la
            // familia y ver de dónde sale cada número. Los días de una abierta
            // se cuentan contra hoy; los de una cerrada, contra el cierre.
            const dFin = r.estado === 'finalizado' && r.fecha_finalizado
              ? dias(r.created_at, r.fecha_finalizado) : null;
            x.items.push({
              id: r.id,
              fecha: r.created_at,
              equipo: r.tipo_equipo || null,
              unidad: r.numero_unidad || null,
              objetivo: r.objetivos ? r.objetivos.nombre : null,
              capataz: r.capataces ? r.capataces.nombre : null,
              mecanico: r.mecanicos ? r.mecanicos.nombre : null,
              falla: r.tipo_falla || null,
              descripcion: r.descripcion || null,
              estado: r.estado,
              prioridad: r.prioridad,
              tipo_mant: r.tipo_mant || 'correctivo',
              parado: !!r.equipo_parado,
              ingreso_taller: r.fecha_ingreso_taller || null,
              fecha_finalizado: r.fecha_finalizado || null,
              dias: dFin != null ? Math.round(dFin * 10) / 10 : null,
              dias_abierta: dFin == null
                ? Math.round(((Date.now() - new Date(r.created_at)) / 86400000) * 10) / 10 : null,
            });
            if (r.estado === 'finalizado' && r.fecha_finalizado) {
              x.finalizadas++;
              x.tiempos.push(Math.max(0, (new Date(r.fecha_finalizado) - new Date(r.created_at)) / 86400000));
            } else x.abiertas++;
          });
          return Object.values(fam).map(x => {
            const t = x.tiempos.sort((a2, b2) => a2 - b2);
            const prom2 = t.length ? t.reduce((a2, n) => a2 + n, 0) / t.length : 0;
            return {
              familia: x.familia, total: x.total, finalizadas: x.finalizadas, abiertas: x.abiertas,
              correctivo: x.correctivo, preventivo: x.preventivo, parados: x.parados,
              dias_prom: Math.round(prom2 * 10) / 10,
              dias_peor: t.length ? Math.round(t[t.length - 1] * 10) / 10 : 0,
              equipos: Object.entries(x.equipos).sort((a2, b2) => b2[1] - a2[1]).map(([k, v]) => `${k} (${v})`).join(' · '),
              // Abiertas primero (es lo que se mira), después por fecha.
              detalle: x.items.sort((p, q) => {
                const ap = p.dias == null ? 0 : 1, aq = q.dias == null ? 0 : 1;
                if (ap !== aq) return ap - aq;
                return new Date(q.fecha) - new Date(p.fecha);
              }),
            };
          }).sort((a2, b2) => b2.total - a2.total);
        })(),
        por_mecanico: cuenta(finalizadas, r => r.mecanicos && r.mecanicos.nombre),
        reingresos: {
          cantidad: reingresos.length,
          porcentaje: reparaciones.length ? Math.round((reingresos.length / reparaciones.length) * 1000) / 10 : 0,
          misma_falla: reingresos.filter(r => r.misma_falla).length,
          detalle: reingresos.sort((x, y) => x.dias - y.dias).slice(0, 15),
        },
        detalle_tiempos: finalizadas.map(r => ({
          equipo: r.tipo_equipo, unidad: r.numero_unidad, falla: r.tipo_falla,
          prioridad: r.prioridad, objetivo: r.objetivos ? r.objetivos.nombre : null,
          mecanico: r.mecanicos ? r.mecanicos.nombre : null,
          dias: Math.round(dias(r.created_at, r.fecha_finalizado) * 10) / 10,
        })).sort((x, y) => y.dias - x.dias),
      },
      // ── Combustible por objetivo + máquinas de ese objetivo ───────
      // Va primero en el informe: es el consumo que más pesa y el que más se
      // discute. Los litros de bidones se imputan al objetivo de DESTINO, no
      // al de la carga, y los nombres escritos a mano se unifican con los
      // mismos alias que usa el panel.
      combustible: (() => {
        const mapaAlias = {};
        ((aliasObj && aliasObj.data) || []).forEach(a2 => {
          if (a2.objetivos) mapaAlias[a2.alias] = a2.objetivos.nombre;
        });
        const resolver = (nom) => {
          if (!nom) return null;
          const n = normObjetivo(nom);
          return mapaAlias[n] || nom;
        };
        // El destino separa el consumo en dos mundos que no se mezclan:
        //   bidón  → máquinas (2 tiempos, tractores, cortadoras)
        //   unidad → el tanque de un vehículo
        // Comparar el total contra todo el parque junto daba números sin
        // sentido; separados, cada uno se mide contra lo que le corresponde.
        const porObj = {};
        const sumar = (nom, litros, esBidon) => {
          const k = resolver(nom) || 'Sin objetivo';
          porObj[k] = porObj[k] || { objetivo: k, litros: 0, cargas: 0, litros_bidon: 0, litros_unidad: 0 };
          porObj[k].litros += litros;
          if (esBidon) porObj[k].litros_bidon += litros; else porObj[k].litros_unidad += litros;
        };
        let total = 0;
        ((cargasComb && cargasComb.data) || []).filter(c => c.estado !== 'anulada').forEach(c => {
          const objC = c.objetivos ? c.objetivos.nombre : null;
          const its = c.cargas_combustible_items || [];
          if (its.length) {
            its.forEach(i => {
              const l = Number(i.litros) || 0;
              if (!l) return;
              total += l;
              const esBidon = i.destino === 'bidon';
              sumar(esBidon ? (i.destino_detalle || objC) : objC, l, esBidon);
            });
          } else {
            // Carga vieja sin ítems: no se sabe el destino, va como unidad.
            const l = Number(c.litros_total) || 0;
            total += l;
            sumar(objC, l, false);
          }
          const k = resolver(objC) || 'Sin objetivo';
          if (porObj[k]) porObj[k].cargas++;
        });
 
        // Máquinas censadas por objetivo, para poder ver litros por máquina
        // Un objetivo puede tener varios censos; vienen ordenados por período
        // descendente, así que el primero que aparece es el más reciente.
        const maqPorObjId = {};
        const censoUsado = {};
        ((maqObj && maqObj.data) || []).forEach(c => {
          if (censoUsado[c.objetivo_id]) return;
          censoUsado[c.objetivo_id] = c.periodo;
          // Se separan por familia de CONSUMO: las 2 tiempos, los tractores y
          // los vehículos gastan cosas muy distintas, y las herramientas de
          // mano no gastan nada. Mezclarlas hundía el promedio (FINCAS DEL SUR
          // daba 5% de uso con 34 "máquinas", de las que 30 eran palas).
          const fam = agruparPorFamilia(c.censos_stock_items || []);
          const o = maqPorObjId[c.objetivo_id] = {
            total: fam.total, con_motor: fam.con_motor, periodo: c.periodo,
            familias: {
              dos_tiempos: fam.dos_tiempos, cortadora: fam.cortadora,
              tractor: fam.tractor, vehiculo: fam.vehiculo,
              fijo: fam.fijo, sin_motor: fam.sin_motor, otro: fam.otro,
            },
            tipos: {},
          };
          Object.values(fam.detalle).forEach(d => {
            Object.entries(d).forEach(([t, n]) => { o.tipos[t] = (o.tipos[t] || 0) + n; });
          });
        });
        // El maestro de objetivos hace falta para cruzar id → nombre
        const porNombre = {};
        const grupoDe = {};
        (((objsMaestro && objsMaestro.data) || [])).forEach(o => {
          porNombre[o.nombre] = maqPorObjId[o.id] || null;
          grupoDe[o.nombre] = o.grupo_stock || null;
        });
 
        const lista = Object.values(porObj).map(o => {
          const maq = porNombre[o.objetivo] || null;
          // El denominador son las máquinas CON MOTOR, no todo lo censado.
          const nMaq = maq ? maq.con_motor : null;
          const r1 = x => Math.round(x * 10) / 10;
          return {
            ...o,
            litros: Math.round(o.litros),
            maquinas: nMaq,
            maquinas_censadas: maq ? maq.total : null,
            familias: maq ? maq.familias : null,
            tipos: maq ? maq.tipos : null,
            censo_periodo: maq ? maq.periodo : null,
            // El uso contra los 6 lt/jornada solo tiene sentido si el parque
            // es de 2 tiempos. Con tractores o vehículos en el medio el número
            // se dispara porque esos consumen mucho más.
            solo_2t: maq ? (maq.familias.tractor + maq.familias.vehiculo + maq.familias.cortadora) === 0 : null,
            // Techo de consumo del parque: todas las máquinas a jornada
            // completa todos los días hábiles. No es lo esperado, es el
            // máximo posible — sirve para comparar objetivos con parques
            // distintos sin tener que suponer cuántas se usan a diario.
            capacidad: maq ? capacidadTeorica(maq.familias, diasHabiles, grupoDe[o.objetivo]) : null,
            grupo: grupoDe[o.objetivo] || null,
            litros_bidon: Math.round(o.litros_bidon),
            litros_unidad: Math.round(o.litros_unidad),
            // Capacidad separada: lo que va en bidón alimenta las máquinas;
            // lo que va a tanque, los vehículos.
            capacidad_maquinas: maq ? capacidadTeorica(
              { ...maq.familias, vehiculo: 0 }, diasHabiles, grupoDe[o.objetivo]) : null,
            capacidad_vehiculos: maq ? capacidadTeorica(
              { dos_tiempos: 0, tractor: 0, cortadora: 0, fijo: 0, vehiculo: maq.familias.vehiculo },
              diasHabiles, grupoDe[o.objetivo]) : null,
            litros_por_maquina: nMaq ? Math.round(o.litros / nMaq) : null,
            // Promedio diario del período que se está viendo. Si el mes está
            // en curso se divide por los días transcurridos, no por el mes
            // entero: si no, un mes recién empezado parece de bajo consumo.
            litros_dia: ultimoDia ? r1(o.litros / ultimoDia) : null,
            litros_maquina_dia: nMaq && ultimoDia ? r1(o.litros / nMaq / ultimoDia) : null,
            // Lo mismo pero sobre días hábiles, que es cuando las máquinas
            // trabajan de verdad — es el número comparable con los 6 lt/jornada.
            litros_maquina_habil: nMaq && diasHabiles ? r1(o.litros / nMaq / diasHabiles) : null,
            // Qué parte de una jornada de uso diario explica ese consumo.
            // 100% = cada máquina del objetivo trabajó todos los días hábiles.
            uso_pct: nMaq && diasHabiles ? Math.round((o.litros / nMaq / diasHabiles) * 100 / 6) : null,
            // Jornadas de máquina chica que explica el consumo total.
            jornadas_equiv: Math.round(o.litros / 6),
          };
        }).sort((a2, b2) => b2.litros - a2.litros);
 
        // Utilización: qué parte de su capacidad usó cada objetivo.
        lista.forEach(o => {
          o.utilizacion = o.capacidad ? Math.round(o.litros * 100 / o.capacidad) : null;
          // La utilización que se compara entre objetivos es la de MÁQUINAS:
          // es la que tiene un consumo de referencia sólido (6 lt por jornada
          // de 2 tiempos, 40 los tractores). La de vehículos depende de los
          // kilómetros, que no se registran.
          o.uso_maquinas = o.capacidad_maquinas
            ? Math.round(o.litros_bidon * 100 / o.capacidad_maquinas) : null;
          o.uso_vehiculos = o.capacidad_vehiculos
            ? Math.round(o.litros_unidad * 100 / o.capacidad_vehiculos) : null;
        });
        // El umbral es la CAPACIDAD DEL PROPIO OBJETIVO, no la comparación con
        // los demás. Antes se medía contra la mediana y daba falsos positivos:
        // La Calandria usó 22% de su capacidad — consume MENOS de lo que sus 3
        // máquinas podrían — y salía "+120% · revisar" solo porque la mediana
        // estaba en 10%. Un objetivo que trabaja normal no es un desvío.
        //
        // Pasar el 100% sí es un hecho duro: significa que se cargó más
        // combustible del que su parque puede quemar trabajando todos los días
        // hábiles. Eso siempre tiene una explicación que hay que buscar
        // (máquinas sin censar, consumo mal imputado, carga de terceros).
        const utils = lista.map(o => o.uso_maquinas).filter(u => u != null).sort((x, y) => x - y);
        const mediana = utils.length ? utils[Math.floor(utils.length / 2)] : null;
        lista.forEach(o => {
          o.desvio_pct = (o.uso_maquinas != null && mediana)
            ? Math.round((o.uso_maquinas - mediana) * 100 / mediana) : null;
          o.estado = o.uso_maquinas == null ? null
            : o.uso_maquinas > 100 ? 'revisar'      // imposible sin explicación
            : o.uso_maquinas >= 75 ? 'al tope'      // trabajando casi a full
            : o.uso_maquinas >= 15 ? 'normal'
            : 'poco uso';                            // máquinas censadas que casi no se usan
        });
 
        return {
          total: Math.round(total),
          objetivos: lista,
          utilizacion_mediana: mediana,
          consumo_referencia: CONSUMO_JORNADA,
          consumo_vehiculo_mes: CONSUMO_VEHICULO_MES,
          sin_maquinas: lista.filter(o => o.maquinas == null).length,
          litros_jornada_2t: 6,
          dias: ultimoDia,
          dias_habiles: diasHabiles,
          mes_en_curso: esMesEnCurso,
        };
      })(),
 
      // ── Carga por mecánico ────────────────────────────────────────
      // Horas de mano de obra que estimó la IA, sumadas por mecánico. NO son
      // horas trabajadas: no hay fichaje, y en agosto de 2026 estas horas
      // cubrían ~1/4 de la jornada teórica del taller. Sirven para comparar
      // entre mecánicos y entre meses, nada más.
      // Mismo universo que el resto del informe: incidencias creadas en el
      // mes y ya cerradas, sin las cerradas sin reparar.
      por_mecanico: (() => {
        const acc = {};
        finalizadas.forEach(r => {
          const n = r.mecanicos ? r.mecanicos.nombre : null;
          if (!n) return;
          const o = acc[n] || (acc[n] = { mecanico: n, reparaciones: 0, horas: 0, sin_estimar: 0, dias: new Set(), puntos: 0 });
          o.reparaciones++;
          const h = Number(r.puntos_ia_horas);
          if (isNaN(h) || r.puntos_ia_horas == null) o.sin_estimar++; else o.horas += h;
          o.puntos += Number(r.puntos_ia) || 0;
          o.dias.add(String(r.fecha_finalizado).slice(0, 10));
        });
        return Object.values(acc).map(o => ({
          mecanico: o.mecanico,
          reparaciones: o.reparaciones,
          horas: Math.round(o.horas * 10) / 10,
          sin_estimar: o.sin_estimar,
          dias: o.dias.size,
          puntos: o.puntos,
          horas_por_dia: o.dias.size ? Math.round((o.horas / o.dias.size) * 10) / 10 : 0,
        })).sort((x, y) => y.horas - x.horas);
      })(),
 
      // ── Bateas del mes ────────────────────────────────────────────
      // Promedio por jornada (es la medida de rendimiento: un camión hace
      // varias bateas por salida) y a qué objetivos fueron.
      bateas: (() => {
        const totalMes = delMes.reduce((s2, v) => s2 + (Number(v.total_bateas) || 0), 0);
        // Una jornada de mantenimiento cuenta como una batea para el
        // rendimiento; el total y los m³ siguen siendo los reales.
        const mantMes = delMes.filter(v => v.mantenimiento).length;
        const porObj = {};
        delMes.forEach(v => (v.paradas || []).forEach(pp => {
          const nombre = pp.objetivo_nombre || 'Sin objetivo';
          const k = pp.objetivo_id ? 'id:' + pp.objetivo_id : 'txt:' + nombre.toLowerCase().trim();
          const o = porObj[k] || (porObj[k] = { nombre, bateas: 0, sin_objetivo: !pp.objetivo_id });
          o.bateas += Number(pp.bateas) || 0;
        }));
        return {
          total: totalMes,
          jornadas: delMes.length,
          mantenimiento: mantMes,
          prom_jornada: delMes.length ? Math.round(((totalMes + mantMes) / delMes.length) * 10) / 10 : 0,
          m3: totalMes * M3_BATEA_REP,
          por_objetivo: Object.values(porObj)
            .map(o => ({ ...o, m3: o.bateas * M3_BATEA_REP }))
            .sort((x, y) => y.bateas - x.bateas),
        };
      })(),
 
      // ── Evolución de los últimos 12 meses ─────────────────────────
      // Reparaciones y bateas mes a mes, para ver la tendencia al pie del
      // informe. Las reparaciones salen de `prev` (que trae 60 días) solo
      // para el mes en curso; el resto se calcula sobre los viajes, que sí
      // vienen con historia completa. Por eso reparaciones va solo donde hay
      // dato: no se dibuja una línea en cero que parezca un mes sin trabajo.
      evolucion: (() => {
        const meses = [];
        for (let k = 11; k >= 0; k--) {
          const d2 = new Date(Date.UTC(a, m - 1 - k, 1));
          meses.push(d2.toISOString().slice(0, 7));
        }
        const batPorMes = {};
        bat.forEach(v => {
          const mm = String(v.fecha || '').slice(0, 7);
          batPorMes[mm] = (batPorMes[mm] || 0) + (Number(v.total_bateas) || 0);
        });
        // Mismo criterio que el resto del informe: las cerradas sin reparar
        // no son reparaciones y no se cuentan.
        const repPorMes = {};
        ((incAnio && incAnio.data) || []).forEach(r => {
          if (r.motivo_cierre) return;
          const mm = String(r.created_at || '').slice(0, 7);
          repPorMes[mm] = (repPorMes[mm] || 0) + 1;
        });
        // Jornadas por mes, para poder mostrar el PROMEDIO por jornada: es la
        // medida de rendimiento. El total de un mes depende de cuántos días
        // se salió; el promedio dice cuánto rinde cada salida.
        const jorPorMes = {}, mantPorMes = {};
        bat.forEach(v => {
          const mm = String(v.fecha || '').slice(0, 7);
          jorPorMes[mm] = (jorPorMes[mm] || 0) + 1;
          if (v.mantenimiento) mantPorMes[mm] = (mantPorMes[mm] || 0) + 1;
        });
        return meses.map(mm => ({
          mes: mm,
          bateas: batPorMes[mm] || 0,
          jornadas: jorPorMes[mm] || 0,
          mantenimiento: mantPorMes[mm] || 0,
          // Mismo criterio que el resto: el mantenimiento vale como una batea
          bateas_prom: jorPorMes[mm]
            ? Math.round((((batPorMes[mm] || 0) + (mantPorMes[mm] || 0)) / jorPorMes[mm]) * 10) / 10 : 0,
          reparaciones: repPorMes[mm] || 0,
        }));
      })(),
 
      panol: {
        items: items.length,
        unidades: items.reduce((a, i) => a + (Number(i.cantidad) || 0), 0),
        afuera: items.reduce((a, i) => a + (Number(i.afuera) || 0), 0),
        bajo_minimo: items.filter(i => Number(i.minimo) > 0 && Number(i.disponible) <= Number(i.minimo)).length,
        agotados: items.filter(i => Number(i.disponible) <= 0).length,
        por_categoria: cuenta(items, i => i.categoria),
        salidas_mes: movs.length,
        salidas_por_objetivo: cuenta(movs, m2 => m2.objetivo_nombre),
        top_consumo: Object.values(movs.reduce((acc, m2) => {
          const it = items.find(i => i.id === m2.item_id);
          const k = it ? it.nombre : 'otro';
          if (!acc[k]) acc[k] = { nombre: k, cantidad: 0, salidas: 0 };
          acc[k].cantidad += Number(m2.cantidad) || 0;
          acc[k].salidas++;
          return acc;
        }, {})).sort((x, y) => y.cantidad - x.cantidad).slice(0, 12),
      },
    });
  } catch (err) {
    console.error('reporte mensual:', err);
    res.status(500).json({ error: 'No pude armar el reporte: ' + (err.message || '') });
  }
});
 
// ── Stock · General ───────────────────────────────────────────
// La pregunta "¿cuántas motoguadañas tenemos y dónde?" contestada en una
// sola llamada: el último censo respondido de CADA objetivo (sea del mes
// que sea), con su grupo, los números informados y los faltantes abiertos.
/* ── Qué máquinas del censo están en el taller ──────────────────
   Una máquina está "en el taller" mientras tenga una reparación abierta CON
   INGRESO DADO (fecha_ingreso_taller). Una incidencia sin ingreso es una
   máquina que sigue en su objetivo. No se guarda en ningún lado: se deriva
   de la incidencia, así que cuando el mecánico la finaliza vuelve a contarse
   como disponible sola, sin ningún paso manual que se pueda olvidar.
 
   El match es por OBJETIVO + NÚMERO, nunca por número solo: el 237 existe en
   Cosquin y también en Circunvalación, y cruzando solo por número una
   reparación de un objetivo descontaría stock del otro.
 
   Cuando el número no alcanza para identificar la unidad —máquinas censadas
   sin número, "sn", números repetidos dentro del mismo objetivo— la
   reparación igual se descuenta del total del tipo, pero sin señalar cuál es.
   Se descuenta antes que señalar: que el conteo esté bien importa más que
   saber cuál. */
function normNum(v) {
  return String(v == null ? '' : v).trim().toUpperCase().replace(/[\s.\-_/]/g, '');
}
// Un número que no identifica nada: vacío, "SN", "S/N", "-", "0".
function numVago(v) {
  const n = normNum(v);
  return !n || n === 'SN' || n === 'SIN' || n === 'SINNUMERO' || n === '0' || /^[-–—]+$/.test(n);
}
 
/* INVENTARIO REAL DE HOY (02-dic, José): "si es de agosto no me lo
   coloques en el último mes". Un censo VIGENTE es del mes en curso o del
   anterior. El de un objetivo que no censa hace más tiempo (Depósito tenía
   el de agosto) sigue mostrándose, pero cada máquina numerada que figura en
   un censo vigente de OTRO objetivo (o en uno viejo pero más nuevo) se saca
   de ahí: se fue y la lista vieja nunca se actualizó. Se compara por tipo canónico + número, así la
   motoguadaña 23 no se confunde con la motosierra 23. Lo sin número no se
   puede verificar y queda. */
function periodoAnterior(p) {
  const [a, m] = String(p).split('-').map(Number);
  return m === 1 ? `${a - 1}-12` : `${a}-${String(m - 1).padStart(2, '0')}`;
}
function depurarCensosVencidos(filas) {
  const minimo = periodoAnterior(periodoStockActual());
  const tipoK = t => EQC.norm(EQC.separarMarca(t).tipo) || String(t || '').trim().toLowerCase();
  // Por cada número, todos los objetivos que lo declaran (con la fecha del censo).
  // 03-dic: entre dos censos VIEJOS también gana el más nuevo (la 218 estaba en
  // Caminos Francios, septiembre, y en Depósito, agosto: quedaba en los dos).
  const donde = {};
  filas.forEach(f => {
    if (f.sin_censo || !f.periodo) return;
    (f.numeros || []).forEach(n => {
      if (numVago(n)) return;
      const k = tipoK(f.tipo) + '|' + normNum(n);
      (donde[k] = donde[k] || []).push({ objetivo: f.objetivo, objetivo_id: f.objetivo_id,
        fecha: f.respondido_at, vigente: f.periodo >= minimo });
    });
  });
  filas.forEach(f => {
    if (f.sin_censo || !f.periodo || f.periodo >= minimo) return;
    f.censo_vencido = true;
    const quedan = [], fuera = [];
    (f.numeros || []).forEach(n => {
      const k = numVago(n) ? null : tipoK(f.tipo) + '|' + normNum(n);
      // Otro objetivo con censo vigente, o con un censo viejo pero MÁS NUEVO que este
      const otros = k ? (donde[k] || []).filter(d => d.objetivo_id !== f.objetivo_id
        && (d.vigente || String(d.fecha || '') > String(f.respondido_at || ''))) : [];
      const v = otros.sort((x, y) => String(y.fecha || '').localeCompare(String(x.fecha || '')))[0];
      if (v) fuera.push({ numero: n, objetivo: v.objetivo, fecha: v.fecha });
      else quedan.push(n);
    });
    if (fuera.length) {
      f.numeros = quedan;
      f.cantidad = Math.max(0, (Number(f.cantidad) || 0) - fuera.length);
      f.numeros_en_otro = fuera;
    }
  });
}

function cruzarTaller(filas, incidencias) {
  // Reparaciones abiertas agrupadas por objetivo.
  const porObj = new Map();
  (incidencias || []).forEach(i => {
    if (!i.objetivo_id) return;
    if (!porObj.has(i.objetivo_id)) porObj.set(i.objetivo_id, []);
    porObj.get(i.objetivo_id).push(i);
  });
 
  const usadas = new Set();   // incidencias ya asignadas a una fila
 
  filas.forEach(f => {
    f.en_taller = 0;
    f.numeros_taller = [];
    f.taller_detalle = [];
    f.numeros_ambiguos = [];
    const abiertas = porObj.get(f.objetivo_id) || [];
 
    // Un número que aparece dos veces en el mismo ítem no permite decir cuál
    // de las dos máquinas entró al taller.
    const cuenta = {};
    (f.numeros || []).forEach(n => { if (!numVago(n)) cuenta[normNum(n)] = (cuenta[normNum(n)] || 0) + 1; });
    f.numeros_ambiguos = (f.numeros || []).filter(n => numVago(n) || cuenta[normNum(n)] > 1);
 
    // disponibles se calcula SIEMPRE, también sin reparaciones abiertas: con
    // el return antes de esta línea, todo objetivo sin nada en el taller
    // —la mayoría— mostraba "undefined disponibles".
    f.disponibles = Number(f.cantidad) || 0;
    if (!abiertas.length || !f.tipo) return;
 
    const famFila = familiaConsumo(f.tipo);
 
    const yaMarcados = new Set();   // números ya contados en esta fila
    abiertas.forEach(inc => {
      if (usadas.has(inc.id)) return;
      const nInc = normNum(inc.numero_unidad);
 
      // (a) Match por número, dentro del mismo objetivo y sin ambigüedad.
      if (nInc && cuenta[nInc] === 1) {
        usadas.add(inc.id);
        // Dos reparaciones abiertas sobre la MISMA máquina son una máquina
        // parada, no dos. El minitractor T22 tenía dos incidencias y el
        // stock decía "2 en taller" con cantidad 1.
        if (yaMarcados.has(nInc)) return;
        yaMarcados.add(nInc);
        f.en_taller++;
        const original = (f.numeros || []).find(n => normNum(n) === nInc);
        f.numeros_taller.push(original);
        f.taller_detalle.push({ id: inc.id, numero: original, estado: inc.estado,
          falla: inc.tipo_falla || null, desde: inc.created_at, parado: !!inc.equipo_parado });
        return;
      }
 
      // (b) El número no identifica una unidad: o no vino, o está repetido en
      // el censo (el 218 de Cosquin figura dos veces). Se descuenta del total
      // del tipo igual —es lo que pidió José— pero sin señalar cuál es, y
      // solo dentro de la misma familia, para que una motosierra rota no
      // descuente un tractor.
      const famInc = familiaConsumo(inc.tipo_equipo || inc.numero_unidad || '');
      const mismaFamilia = famInc !== 'otro' && famInc === famFila;
      const cabe = f.en_taller < (Number(f.cantidad) || 0);
      if (mismaFamilia && cabe) {
        usadas.add(inc.id);
        f.en_taller++;
        f.taller_detalle.push({ id: inc.id, numero: inc.numero_unidad || null, estado: inc.estado,
          falla: inc.tipo_falla || null, desde: inc.created_at, parado: !!inc.equipo_parado,
          sin_identificar: true });
      }
    });
 
    f.disponibles = Math.max(0, (Number(f.cantidad) || 0) - f.en_taller);
  });
 
  // Reparaciones abiertas que no se pudieron colgar de ningún ítem del censo:
  // el equipo no está censado, o el objetivo no tiene censo. Se devuelven
  // aparte en vez de descartarse, porque son justamente las que avisan que al
  // censo le falta algo.
  const sinUbicar = (incidencias || []).filter(i => !usadas.has(i.id));
  return { filas, sin_ubicar: sinUbicar };
}
 
router.get('/api/stock/general', auth, async (req, res) => {
  try {
    const [objs, censos, faltantes, incid, movsMaq] = await Promise.all([
      supabase.from('objetivos').select('id, nombre, grupo_stock').eq('activo', true),
      supabase.from('censos_stock')
        .select('id, periodo, objetivo_id, estado, respondido_at, reenviado_at, capataces(nombre), censos_stock_items(tipo_equipo, cantidad, numeros, observacion)')
        .eq('estado', 'respondido').order('periodo', { ascending: false }),
      supabase.from('stock_faltantes').select('*').eq('estado', 'abierto')
        .then(r => r, () => ({ data: [] })),   // si la tabla no existe aún, sin faltantes
      // Reparaciones abiertas. El criterio es el mismo que usa el resto del
      // panel para contar activas (estado distinto de finalizado), para que el
      // badge de Reparaciones y este conteo no se contradigan.
      // "En el taller" = INGRESÓ físicamente (fecha_ingreso_taller marcada
      // por el taller), no "tiene una reparación abierta". El T22 de UCC
      // tenía incidencia pendiente y seguía en UCC: contarlo como parado era
      // falso. Una reparación sin ingreso es una máquina que todavía está en
      // su objetivo, trabajando o esperando que la vayan a buscar.
      supabase.from('incidencias')
        .select('id, objetivo_id, numero_unidad, tipo_equipo, tipo_falla, estado, equipo_parado, created_at, fecha_ingreso_taller')
        .neq('estado', 'finalizado').not('fecha_ingreso_taller', 'is', null),
      // Movimientos de máquinas (09-oct): prestadas y las que se quedaron en
      // otro objetivo. Si la tabla todavía no existe, sin movimientos.
      supabase.from('movimientos_maquinas').select('*').in('estado', ['afuera', 'se_quedo'])
        .order('created_at', { ascending: true }).limit(3000)
        .then(r => r, () => ({ data: [] })),
    ]);
    if (objs.error) throw objs.error;
 
    /* Índice del padrón por número normalizado. Se guarda por tipo+número y
       también por número solo: el tipo del censo ("Motoguadaña") y el del
       padrón no siempre se escriben igual, así que el número solo sirve de
       respaldo cuando no hay ambigüedad. */
    if (censos.error) throw censos.error;
 
    /* Qué censo se muestra (14-sep, pedido de José):
         sin ?periodo  → el último respondido de cada objetivo (como siempre)
         con ?periodo  → el de ESE mes, para ver qué declaró en agosto
         con ?comparar → además, el de ese otro mes, para ver la diferencia

       El TALLER es siempre el de HOY, no se reconstruye el pasado: por eso
       cada máquina en el taller viene con su fecha de ingreso, que aclara
       sola que es información actual. Decisión expresa de José: "no debería
       ser una complicación, simplemente aclarar qué máquina está en el
       taller y desde qué fecha". */
    const periodoPedido = /^\d{4}-\d{2}$/.test(String(req.query.periodo || '')) ? req.query.periodo : null;
    const periodoComp = /^\d{4}-\d{2}$/.test(String(req.query.comparar || '')) ? req.query.comparar : null;

    const censoDe = (objetivoId, periodo) => (censos.data || [])
      .find(c => c.objetivo_id === objetivoId && (periodo ? c.periodo === periodo : true)) || null;

    // Último censo respondido por objetivo (vienen ordenados desc)
    const ultimo = {};
    (censos.data || []).forEach(c => { if (!ultimo[c.objetivo_id]) ultimo[c.objetivo_id] = c; });

    // Los meses que tienen algún censo, para el selector del panel.
    // El mes en curso va siempre, aunque nadie haya respondido todavía (2-oct:
    // el 1° de octubre no aparecía para elegir). Elegido sin respuestas, cada
    // objetivo figura "sin censo", que es lo real.
    const periodos = [...new Set([periodoStockActual(), ...(censos.data || []).map(c => c.periodo)])].sort().reverse();
 
    const filas = [];
    (objs.data || []).forEach(o => {
      // Mes en curso: si el objetivo todavía no respondió, se muestra su último
      // censo (marcado "no es de este mes") en vez de dejarlo vacío (2-oct:
      // elegir Octubre dejaba todos los objetivos "sin stock"). Un mes pasado
      // se muestra tal cual: ahí sí importa qué se declaró en ESE mes.
      const c = periodoPedido
        ? (censoDe(o.id, periodoPedido) || (periodoPedido === periodoStockActual() ? ultimo[o.id] : null))
        : ultimo[o.id];
      // Un objetivo NUEVO (o uno que nunca respondió el censo) no tiene
      // ítems, pero igual tiene que aparecer: si no, no hay dónde cargarle
      // el stock desde el panel.
      if (!c) {
        filas.push({
          objetivo_id: o.id, objetivo: o.nombre, grupo: o.grupo_stock || null,
          censo_id: null, capataz: null, periodo: null, respondido_at: null,
          tipo: null, cantidad: 0, numeros: [], observacion: null,
          sin_censo: true,
        });
        return;
      }
      (c.censos_stock_items || []).forEach(i => {
        filas.push({
          objetivo_id: o.id, objetivo: o.nombre, grupo: o.grupo_stock || null,
          censo_id: c.id,
          capataz: c.capataces ? c.capataces.nombre : null,
          periodo: c.periodo, respondido_at: c.respondido_at,
          // Si el último censo respondido NO es del mes en curso, el panel
          // está mostrando datos viejos. Se marca para que se vea, en vez de
          // pasar por actual lo que es del mes pasado.
          periodo_vencido: c.periodo !== periodoStockActual(),
          repedido: !!(c.reenviado_at && c.respondido_at && new Date(c.reenviado_at) > new Date(c.respondido_at)),
          tipo: i.tipo_equipo, cantidad: i.cantidad,
          // La familia la resuelve el backend para que el clasificador viva en
          // un solo lugar: si el front tuviera su propia copia, el día que se
          // agregue un tipo de equipo habría que acordarse de tocar los dos.
          familia: familiaConsumo(i.tipo_equipo),
          familia_label: LABEL_FAMILIA[familiaConsumo(i.tipo_equipo)] || 'Sin clasificar',
          numeros: i.numeros || [], observacion: i.observacion || null,
        });
      });
    });
    // Movimientos (09-oct): como el taller, es información de HOY, así que
    // solo se aplica a la vista actual (sin mes o el mes en curso).
    const aplicarMovs = !periodoPedido || periodoPedido === periodoStockActual();
    if (aplicarMovs) depurarCensosVencidos(filas);
    const movsVig = aplicarMovs && !movsMaq.error ? (movsMaq.data || []) : [];
    const nombreObjMov = {}; (objs.data || []).forEach(o => { nombreObjMov[o.id] = o.nombre; });
    const MOVM = require('./movimientos_maquinas');
    MOVM.aplicarSeQuedo(filas, movsVig, nombreObjMov);
    const { sin_ubicar } = cruzarTaller(filas, incid.data || []);
    MOVM.aplicarPrestadas(filas, movsVig, nombreObjMov);
    // Filas nuevas que crearon los movimientos (un tipo que el destino no
    // tenía): les falta familia y grupo.
    const grupoDe = {}; (objs.data || []).forEach(o => { grupoDe[o.id] = o.grupo_stock || null; });
    filas.forEach(f => {
      if (!f.solo_movimientos) return;
      f.familia = familiaConsumo(f.tipo);
      f.familia_label = LABEL_FAMILIA[f.familia] || 'Sin clasificar';
      f.grupo = f.grupo || grupoDe[f.objetivo_id] || null;
      f.periodo_vencido = f.periodo ? f.periodo !== periodoStockActual() : false;
    });
    /* COMPARACIÓN entre dos meses. Se calcula acá y no en el panel porque
       hace falta el censo del otro mes, que ya está en memoria.

       El protocolo manda (José, 14-sep): el capataz declara TODO lo que
       tiene en ese momento. Entonces una máquina que no aparece en el mes
       nuevo pero está en el taller NO es faltante: se marca como en taller,
       con su fecha. Faltante es solo lo que no está declarado ni en el
       taller. */
    let comparacion = null;
    if (periodoComp) {
      const nA = normNum;   // el mismo normalizador que usa el cruce con el taller
      comparacion = { desde: periodoPedido, hasta: periodoComp, objetivos: [] };
      (objs.data || []).forEach(o => {
        const ca = periodoPedido ? censoDe(o.id, periodoPedido) : ultimo[o.id];
        const cb = censoDe(o.id, periodoComp);
        if (!ca && !cb) return;
        // Qué hay en el taller de este objetivo, hoy, por número.
        const tallerNum = {};
        (incid.data || []).filter(i => i.objetivo_id === o.id).forEach(i => {
          const n = nA(i.numero_unidad);
          if (n && !tallerNum[n]) tallerNum[n] = i;
        });
        /* Se agrupa por TIPO CANÓNICO, no por el texto que escribió el
           capataz. Sin esto, "Motoguadaña 291" de agosto y "Motoguadaña" de
           septiembre son dos tipos distintos: en Cosquin daba 17 faltantes y
           1 nueva cuando es la misma máquina escrita distinto. El primer
           reporte real dio 157 faltantes y casi todos eran esto. */
        const porTipo = {};
        const cargar = (censo, lado) => (censo ? censo.censos_stock_items || [] : []).forEach(i => {
          const sep = EQC.separarMarca(i.tipo_equipo);
          const k = EQC.norm(sep.tipo) || String(i.tipo_equipo || '').trim();
          const e = porTipo[k] || (porTipo[k] = { tipo: sep.tipo || i.tipo_equipo, a: 0, b: 0, numsA: [], numsB: [], obs: null, marcas: new Set() });
          if (sep.marca) e.marcas.add(sep.marca);
          if (sep.modelo) e.marcas.add(sep.modelo);
          e[lado] += Number(i.cantidad) || 0;
          (i.numeros || []).forEach(x => e[lado === 'a' ? 'numsA' : 'numsB'].push(String(x)));
          if (i.observacion && !e.obs) e.obs = i.observacion;
        });
        cargar(ca, 'a'); cargar(cb, 'b');

        /* Los números también se comparan tolerando un prefijo de UNA letra:
           "E10" y "10" son la misma máquina (Fincas del Sur). Igual que en la
           clasificación, solo dentro del mismo tipo, así "T22" (el
           minitractor) nunca se confunde con la motoguadaña "22". */
        const sinPref = n => { const m = String(n || '').match(/^[A-Z](\d+)$/); return m ? m[1] : null; };
        const claves = n => { const x = nA(n); const y = sinPref(x); return y ? [x, y] : [x]; };
        const enSet = (set, n) => claves(n).some(k => set.has(k));
        const setDe = arr => { const s2 = new Set(); arr.forEach(n => claves(n).forEach(k => s2.add(k))); return s2; };

        const tipos = Object.values(porTipo).map(e => {
          const setB = setDe(e.numsB);
          const setA = setDe(e.numsA);
          const numeros = [];
          // Los del mes viejo: siguen, están en el taller, o faltan.
          const vago = n => { const x = nA(n); return !x || x === 'SN' || x === 'SIN' || x === '0'; };
          e.numsA.forEach(x => {
            if (vago(x)) return;                       // "sn" no identifica nada
            const n = nA(x);
            const inc = tallerNum[n] || tallerNum[sinPref(n)] || null;
            if (enSet(setB, x)) { numeros.push({ n: x, estado: inc ? 'taller' : 'ok', ingreso: inc ? inc.fecha_ingreso_taller : null }); return; }
            if (inc) { numeros.push({ n: x, estado: 'taller', ingreso: inc.fecha_ingreso_taller }); return; }
            numeros.push({ n: x, estado: 'falta' });
          });
          // Los que aparecieron en el mes nuevo.
          e.numsB.forEach(x => { if (!vago(x) && !enSet(setA, x)) numeros.push({ n: x, estado: 'nuevo' }); });
          return { tipo: e.tipo, a: e.a, b: e.b, dif: e.b - e.a, obs: e.obs, numeros,
            marcas: [...e.marcas],
            faltan: numeros.filter(x => x.estado === 'falta').length,
            en_taller: numeros.filter(x => x.estado === 'taller').length,
            nuevos: numeros.filter(x => x.estado === 'nuevo').length };
        }).sort((x, y) => (y.faltan - x.faltan) || String(x.tipo).localeCompare(String(y.tipo)));

        comparacion.objetivos.push({
          objetivo_id: o.id, objetivo: o.nombre, grupo: o.grupo_stock || null,
          declaro_a: !!ca, declaro_b: !!cb,
          total_a: tipos.reduce((s2, t) => s2 + t.a, 0), total_b: tipos.reduce((s2, t) => s2 + t.b, 0),
          faltan: tipos.reduce((s2, t) => s2 + t.faltan, 0),
          en_taller: tipos.reduce((s2, t) => s2 + t.en_taller, 0),
          nuevos: tipos.reduce((s2, t) => s2 + t.nuevos, 0),
          tipos,
        });
      });
      comparacion.objetivos.sort((a2, b2) => (b2.faltan - a2.faltan) || String(a2.objetivo).localeCompare(String(b2.objetivo)));
      comparacion.totales = comparacion.objetivos.reduce((s2, x) => {
        s2.faltan += x.faltan; s2.en_taller += x.en_taller; s2.nuevos += x.nuevos;
        if (!x.declaro_b) s2.sin_declarar++;
        return s2;
      }, { faltan: 0, en_taller: 0, nuevos: 0, sin_declarar: 0, objetivos: comparacion.objetivos.length });
    }

    res.json({ filas, faltantes: faltantes.data || [], taller_sin_ubicar: sin_ubicar,
      periodo: periodoPedido, periodos, comparacion });
  } catch (err) {
    console.error('stock general:', err);
    res.status(500).json({ error: 'No pude armar el general (¿corriste grupos_stock.sql?)' });
  }
});
 
// Cargar el stock de un objetivo que todavía NO tiene censo. Crea el
// censo del período y le mete los ítems de una: es el camino para dar de
// alta el stock de un objetivo nuevo desde el panel, sin esperar a que el
// capataz responda por WhatsApp.
router.post('/api/stock/censos', auth, async (req, res) => {
  try {
    const b = req.body || {};
    if (!b.objetivo_id) return res.status(422).json({ error: 'Falta el objetivo' });
    const periodo = /^\d{4}-\d{2}$/.test(String(b.periodo || '')) ? b.periodo
      : new Date().toLocaleDateString('sv-SE', { timeZone: 'America/Argentina/Cordoba' }).slice(0, 7);
 
    const items = (Array.isArray(b.items) ? b.items : [])
      .map(i => ({
        tipo_equipo: String(i.tipo || '').trim(),
        cantidad: Number(i.cantidad) || 0,
        numeros: (Array.isArray(i.numeros) ? i.numeros : []).map(n => String(n).trim()).filter(Boolean),
        observacion: String(i.observacion || '').trim() || null,
      }))
      .filter(i => i.tipo_equipo && i.cantidad > 0);
    if (!items.length) return res.status(422).json({ error: 'Cargá al menos un equipo' });
 
    // Si ya existe un censo de ese objetivo y período se reusa, para no
    // duplicar cuando el capataz respondió mientras tanto.
    const { data: existe } = await supabase.from('censos_stock')
      .select('id').eq('objetivo_id', b.objetivo_id).eq('periodo', periodo).maybeSingle();
 
    let censoId = existe ? existe.id : null;
    if (!censoId) {
      const { data: nuevo, error: e1 } = await supabase.from('censos_stock').insert({
        objetivo_id: b.objetivo_id, periodo,
        estado: 'respondido', respondido_at: new Date().toISOString(),
      }).select().single();
      if (e1) throw e1;
      censoId = nuevo.id;
    } else {
      await supabase.from('censos_stock').update({
        estado: 'respondido', respondido_at: new Date().toISOString(),
      }).eq('id', censoId);
      await supabase.from('censos_stock_items').delete().eq('censo_id', censoId);
    }
 
    const { error: e2 } = await supabase.from('censos_stock_items')
      .insert(items.map(i => ({ ...i, censo_id: censoId })));
    if (e2) throw e2;
    await require('./stock').guardarFotoSemanal(b.objetivo_id, censoId, items, { nombre: req.usuario || 'panel' }, 'panel');
    console.log(`[stock] censo cargado desde el panel: objetivo ${b.objetivo_id} · ${periodo} · ${items.length} tipos`);
    res.json({ ok: true, censo_id: censoId, items: items.length });
  } catch (err) {
    console.error('stock crear censo:', err);
    res.status(500).json({ error: 'No pude cargar el stock: ' + (err.message || '') });
  }
});
 
// Cerrar una incidencia SIN que el equipo haya pasado por el taller.
// Mismo cierre que hace el mecánico desde la app, pero desde el panel: el
// caso típico es que el capataz reportó y la máquina nunca bajó.
const MOTIVOS_SIN_REPARAR_PANEL = ['no_ingreso', 'resuelto_en_campo', 'sin_falla', 'duplicado', 'otro'];
// Dar el INGRESO al taller: el momento en que la máquina llega de verdad.
// Separa la espera del traslado (que no es del taller) de lo que tarda el
// taller una vez que la tiene.
router.post('/api/reparaciones/:id/ingreso-taller', auth, async (req, res) => {
  try {
    const { data: inc, error: e0 } = await supabase.from('incidencias')
      .select('id, estado, tipo_equipo, numero_unidad, created_at, fecha_ingreso_taller')
      .eq('id', req.params.id).maybeSingle();
    if (e0 || !inc) return res.status(404).json({ error: 'Incidencia inexistente' });
    if (inc.fecha_ingreso_taller) return res.status(409).json({ error: 'Ya tenía el ingreso registrado' });
    if (inc.estado === 'finalizado') return res.status(409).json({ error: 'Esta reparación ya está cerrada' });
 
    const ahora = new Date().toISOString();
    const quien = (req.body || {}).por || req.usuario || 'panel';
    const patch = { fecha_ingreso_taller: ahora, ingreso_por: quien };
    // Si seguía en 'pendiente', el ingreso la mueve a diagnóstico: ya está
    // en manos del taller. Si el mecánico la avanzó antes, se respeta.
    if (inc.estado === 'pendiente') { patch.estado = 'diagnostico'; patch.fecha_diagnostico = ahora; }
 
    const { data, error } = await supabase.from('incidencias').update(patch)
      .eq('id', req.params.id).select('*, mecanicos(nombre), objetivos(nombre), capataces(nombre)').single();
    if (error) throw error;
 
    const espera = Math.max(0, Math.round((new Date(ahora) - new Date(inc.created_at)) / 86400000));
    await supabase.from('comentarios_incidencias').insert({
      incidencia_id: inc.id,
      mecanico_nombre: quien,
      texto: `[Ingresó al taller] Recibida por ${quien}${espera ? ` · esperó ${espera} día${espera === 1 ? '' : 's'} desde el reporte` : ' · el mismo día del reporte'}`,
    }).then(() => {}, () => {});   // el comentario es informativo, no bloquea
 
    console.log(`[taller] ingreso ${inc.tipo_equipo || ''} ${inc.numero_unidad || ''} · esperó ${espera} d`);
    res.json({ ok: true, incidencia: data, espera_dias: espera });
  } catch (err) {
    console.error('ingreso taller:', err);
    res.status(500).json({ error: 'No pude registrar el ingreso: ' + (err.message || '') });
  }
});
 
router.post('/api/reparaciones/:id/cerrar-sin-reparar', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const motivo = MOTIVOS_SIN_REPARAR_PANEL.includes(b.motivo) ? b.motivo : 'no_ingreso';
    const nota = String(b.nota || '').trim();
    if (nota.length < 5) return res.status(422).json({ error: 'Escribí la nota para el capataz' });
 
    const { data: inc, error: e0 } = await supabase.from('incidencias')
      .select('*, equipos(nombre,tipo), capataces(nombre,telefono), mecanicos(nombre)')
      .eq('id', req.params.id).single();
    if (e0 || !inc) return res.status(404).json({ error: 'Incidencia inexistente' });
    if (inc.estado === 'finalizado') return res.status(422).json({ error: 'Esa incidencia ya está cerrada' });
 
    const quien = req.usuario || 'panel';
    const { data, error } = await supabase.from('incidencias').update({
      estado: 'finalizado',
      fecha_finalizado: new Date().toISOString(),
      cerrado_sin_ingreso: motivo === 'no_ingreso',
      motivo_cierre: motivo,
      nota_cierre: nota,
      cerrado_por: quien,
      equipo_parado: false,
    }).eq('id', req.params.id).select().single();
    if (error) throw error;
 
    try {
      await supabase.from('comentarios_incidencias').insert({
        incidencia_id: req.params.id,
        mecanico_nombre: quien,
        texto: `[Cerrada sin reparar · ${motivo.replace(/_/g, ' ')}] ${nota}`,
      });
    } catch (e) { /* el comentario es un extra */ }
 
    let notificado = false;
    if (inc.capataces && inc.capataces.telefono) {
      const msg = mensajeCierreSinReparar(motivo, {
        equipo: inc.equipos ? (inc.equipos.nombre || inc.equipos.tipo) : (inc.tipo_equipo || 'el equipo'),
        unidad: inc.numero_unidad,
        falla: inc.tipo_falla,
        mecanico: inc.mecanicos ? inc.mecanicos.nombre : quien,
        nota,
      });
      notificado = await notificarCapataz(inc.capataces.telefono, msg);
    }
    console.log(`[taller] cerrada sin reparar desde el panel (${motivo}): ${inc.tipo_equipo || ''} ${inc.numero_unidad || ''}${notificado ? ' · capataz avisado' : ''}`);
    res.json({ ...data, _notificado: notificado });
  } catch (err) {
    console.error('cerrar sin reparar (panel):', err);
    res.status(500).json({ error: 'No pude cerrar la incidencia' });
  }
});
 
// Editar los ítems de un censo desde el panel. Reemplaza TODO el listado
// del censo (mismo mecanismo que usa el bot al guardar): administración es
// la única que puede corregir o dar de baja — el capataz solo informa.
router.put('/api/stock/censos/:id/items', auth, async (req, res) => {
  try {
    const items = Array.isArray(req.body && req.body.items) ? req.body.items : null;
    if (!items) return res.status(400).json({ error: 'Faltan los ítems' });
    const limpios = items
      .map(i => ({
        tipo_equipo: String(i.tipo || '').trim(),
        cantidad: Number(i.cantidad) || 0,
        numeros: (Array.isArray(i.numeros) ? i.numeros : [])
          .map(n => String(n).trim()).filter(Boolean),
        observacion: String(i.observacion || '').trim() || null,
      }))
      .filter(i => i.tipo_equipo && i.cantidad > 0);
    if (!limpios.length) return res.status(422).json({ error: 'El censo no puede quedar vacío: dejá al menos un equipo' });
 
    const { data: censo, error: e1 } = await supabase.from('censos_stock')
      .select('id, objetivo_id').eq('id', req.params.id).maybeSingle();
    if (e1) throw e1;
    if (!censo) return res.status(404).json({ error: 'No encontré ese censo' });
 
    const { error: e2 } = await supabase.from('censos_stock_items').delete().eq('censo_id', censo.id);
    if (e2) throw e2;
    const { error: e3 } = await supabase.from('censos_stock_items')
      .insert(limpios.map(i => ({ ...i, censo_id: censo.id })));
    if (e3) throw e3;
    console.log(`[stock] censo ${censo.id} editado desde el panel: ${limpios.length} tipos`);
    res.json({ ok: true, items: limpios.length });
  } catch (err) {
    console.error('stock editar censo:', err);
    res.status(500).json({ error: 'No pude guardar los cambios' });
  }
});
 
// Marcar un faltante como resuelto (apareció, se trasladó, se dio de baja…)
router.post('/api/stock/faltantes/:id/resolver', auth, async (req, res) => {
  try {
    const { error } = await supabase.from('stock_faltantes')
      .update({ estado: 'resuelto', resuelto_nota: String((req.body && req.body.nota) || '').trim() || null,
                resuelto_at: new Date().toISOString() })
      .eq('id', req.params.id);
    if (error) throw error;
    res.json({ ok: true });
  } catch (err) {
    res.status(500).json({ error: 'No pude marcarlo como resuelto' });
  }
});
 
// Borrar la respuesta de un censo (los equipos informados) y dejarlo
// pendiente otra vez. Pensado para limpiar pruebas sin tocar la base.
// No elimina la fila del censo: si se borrara, el objetivo desaparecería
// del listado del período y no se le podría reenviar el pedido.
router.delete('/api/stock/censo/:id', auth, async (req, res) => {
  try {
    const { data: censo, error: eC } = await supabase
      .from('censos_stock')
      .select('id, periodo, estado, objetivo_id, objetivos(nombre)')
      .eq('id', req.params.id).maybeSingle();
    if (eC) throw eC;
    if (!censo) return res.status(404).json({ error: 'No encontré ese censo' });
 
    const { error: eI } = await supabase
      .from('censos_stock_items').delete().eq('censo_id', censo.id);
    if (eI) throw eI;
 
    const { error: eU } = await supabase.from('censos_stock')
      .update({ estado: 'pendiente', respondido_at: null })
      .eq('id', censo.id);
    if (eU) throw eU;
 
    console.log(`[stock] respuesta borrada · censo ${censo.id} · ` +
      `${censo.objetivos ? censo.objetivos.nombre : censo.objetivo_id} · ${censo.periodo} · por ${req.usuario || '?'}`);
    res.json({ ok: true });
  } catch (err) {
    console.error('borrar censo:', err);
    res.status(500).json({ error: 'No pude borrar la respuesta' });
  }
});
 
// ── Servir el panel (HTML + JS extraído en Fase 3) ────────────
// AUTO-ACTUALIZACIÓN (10-ago): el navegador cacheaba panel.js y había que
// hacer Ctrl+Shift+R en cada máquina después de cada subida. Dos piezas:
//  1) no-cache en /panel y /panel.js → un F5 común ya trae la versión nueva;
//  2) /api/panel-version devuelve la "huella" del build (mtime de panel.html
//     y panel.js congelado al arrancar) → el panel la consulta cada 60 s y,
//     si cambió (hubo redeploy), se recarga SOLO en cuanto no molesta.
//     Restart sin cambio de archivos = misma huella = nadie se recarga.
const PANEL_VERSION = (() => {
  try {
    const fs = require('fs');
    const a = fs.statSync(path.join(__dirname, 'panel.html')).mtimeMs;
    const b = fs.statSync(path.join(__dirname, 'panel.js')).mtimeMs;
    return String(Math.round(a)) + '-' + String(Math.round(b));
  } catch (e) { return 'v-' + Date.now(); }
})();
const sinCache = (res) => res.set({
  'Cache-Control': 'no-cache, must-revalidate',
  'Pragma': 'no-cache',
});
router.get('/panel', (req, res) => {
  sinCache(res);
  res.sendFile(path.join(__dirname, 'panel.html'));
});
router.get('/panel.js', (req, res) => {
  sinCache(res);
  res.sendFile(path.join(__dirname, 'panel.js'));
});
// Diagnóstico del token de Flexxus. Sirve para responder la pregunta de ellos:
// si `logins_desde_arranque` es 1 y `reusos_desde_arranque` es alto, el token
// se está reutilizando bien. Si en cada consulta el `pid` o el `uptime_s`
// cambian, el proceso se reinicia entre requests y se pierde toda la memoria
// (token, plan de cuentas, centros de costo) — ahí el problema es de
// infraestructura, no del código de la integración.
router.get('/api/compras/flexxus-token-estado', auth, (req, res) => {
  const { estadoToken } = require('./flexxus');
  res.json(estadoToken());
});
 
// Latido de cambios: qué módulos se tocaron desde que arrancó el server.
// No consulta la base — son contadores en memoria (ver cambios.js). El panel
// lo pide cada 25 s y solo recarga la vista si el número de SU módulo cambió.
router.get('/api/cambios', auth, (req, res) => {
  res.json(cambios.estado());
});
 
router.get('/api/panel-version', (req, res) => {
  res.json({ version: PANEL_VERSION });
});
 
// Al arrancar, calentar las cachés pesadas de Flexxus (plan de cuentas y
// centros de costo) en segundo plano: así el primer "Imputar" después de un
// redeploy no paga los sondeos. Best-effort: si Flexxus no responde, no pasa nada.
setTimeout(() => {
  try { require('./flexxus').precalentarFlexxus().catch(() => {}); } catch (e) { /* ignorar */ }
}, 1000).unref?.();
 
// ══════════════════════════════════════════════════════════════
// ADMINISTRACIÓN · Facturación de ventas por Flexxus (28-sep)
// Planilla → revisar → generar (POST /ordenmanual) → CAE → mail (Flexxus).
// Emite comprobantes REALES ante ARCA: flexxus.js tiene un candado que solo
// deja facturar contra el entorno de prueba salvo FACTURACION_VENTAS=produccion.
// ══════════════════════════════════════════════════════════════
const FV = require('./facturacion_ventas');
// Lo que depende de la instalación. Cada uno tiene su versión _VENTAS_ porque
// el entorno de prueba puede tener códigos distintos que producción.
const cfgVentas = () => ({
  puntoVenta: Number(process.env.FLEXXUS_VENTAS_PUNTOVENTA || 3),
  usuario: process.env.FLEXXUS_VENTAS_CODIGO_USUARIO || process.env.FLEXXUS_VENTAS_USER
    || process.env.FLEXXUS_CODIGO_USUARIO || process.env.FLEXXUS_USER || '',
  vendedor: process.env.FLEXXUS_VENTAS_VENDEDOR || undefined,
  deposito: process.env.FLEXXUS_VENTAS_DEPOSITO || process.env.FLEXXUS_DEPOSITO || '001',
});
const LOTE_PASO = 5;

/* El artículo de Flexxus de la factura (29-sep). Es el del CLIENTE: en Flexxus
   cada uno tiene el suyo (FADEA 000001, AYRES M 000015…). Primero la foto que
   quedó en la factura; si no (facturas armadas antes del cambio), el del
   concepto de ese cliente. Nunca el de fact_conceptos: por ese la primera
   factura de AYRES salió como FADEA. */
async function articuloDelItem(it) {
  if (it.codigo_articulo) return { codigo: it.codigo_articulo, particular: it.articulo_particular || null };
  const { data } = await supabase.from('fact_cliente_conceptos').select('id, concepto_id, codigo_articulo, articulo_particular, activo')
    .eq('cliente_id', it.cliente_id);
  const L = (data || []).filter(x => x.codigo_articulo);
  const cc = (it.cliente_concepto_id && L.find(x => x.id === it.cliente_concepto_id))
    || L.find(x => x.concepto_id === it.concepto_id && x.activo !== false);
  return cc ? { codigo: cc.codigo_articulo, particular: cc.articulo_particular || null } : null;
}

/* El punto de venta de un número de Flexxus (punto × 100.000.000 + número). */
const puntoDeNumero = n => (Number(n) >= 1e8 ? Math.floor(Number(n) / 1e8) : null);

/* Si ARCA no da el CAE, Flexxus ANULA la factura sola (29-sep, FB 0003-1081:
   "Error wsfeService" y quedó "Comprobante Anulado"). Si pasó eso, la factura
   vuelve a "pendiente" con el mismo número para reintentar. Devuelve true si
   la encontró anulada. */
async function volverSiAnulada(it, tipo, nro, motivo) {
  try {
    const d = await require('./flexxus').leerFacturaVenta(tipo, nro);
    const f = (d && d.data) || d;
    if (!f || f.anulada !== true) return false;
    await supabase.from('fact_items').update({ estado: 'borrador', tipo_comprobante: tipo, numero_comprobante: nro,
      error: `ARCA no dio el CAE${motivo ? ' (' + String(motivo).slice(0, 150) + ')' : ''} y Flexxus la anuló. Quedó pendiente: al emitir se reintenta con el mismo número.`,
      updated_at: new Date().toISOString() }).eq('id', it.id);
    return true;
  } catch (e) { return false; }
}

/* Arma TODO lo que se le manda a /ordenmanual, sin mandarlo. Lo usan la
   emisión y la vista previa "Ver lo que se envía" (29-sep: la FB 1081 salió
   en el punto 0006 y con artículo FADEA; hay que poder ver el cuerpo exacto). */
async function armarEnvio(it) {
  const flx = require('./flexxus');
  const cfg = cfgVentas();
  const tipo = it.tipo_comprobante;
  // Reintento de una que Flexxus anuló: el artículo se toma de la ficha ACTUAL del
  // cliente (si se cambió después del rechazo, va el nuevo), no de la foto vieja.
  const esReintento = it.estado === 'borrador' && it.numero_comprobante && puntoDeNumero(it.numero_comprobante) === Number(cfg.puntoVenta);
  const art = await articuloDelItem(esReintento ? { ...it, codigo_articulo: null } : it);
  // Antes de llamar a Flexxus: si al cliente le falta algo, se avisa claro acá.
  const falta = FV.problemasCliente(it.fact_clientes, it.fact_conceptos, art && art.codigo);
  if (falta.length) { const e = new Error(`${it.fact_clientes.nombre}: ${falta.join(' · ')}. Completalo en Clientes → Editar.`); e.status = 422; throw e; }
  // Piso: la última que emitimos nosotros de ese tipo EN ESTE PUNTO (por si el
  // listado de Flexxus demora). Las de otro punto (la 0006-1081) no cuentan.
  const { data: u } = await supabase.from('fact_items').select('numero_comprobante')
    .eq('tipo_comprobante', tipo).not('numero_comprobante', 'is', null)
    .gte('numero_comprobante', cfg.puntoVenta * 1e8).lt('numero_comprobante', (cfg.puntoVenta + 1) * 1e8)
    .order('numero_comprobante', { ascending: false }).limit(1);
  const piso = u && u[0] ? Number(u[0].numero_comprobante) : null;
  // Los datos completos del cliente: se traen de Flexxus la PRIMERA vez y se
  // guardan; las facturas siguientes a ese cliente no vuelven a consultar.
  let datos = it.fact_clientes.datos_flexxus;
  if (!datos || !datos.razonsocial) {
    datos = await flx.leerClienteVenta(it.fact_clientes.codigo_cliente);
    await supabase.from('fact_clientes').update({ datos_flexxus: datos }).eq('id', it.cliente_id);
  }
  /* Reintento (29-sep): si ARCA no dio el CAE, Flexxus la anula sola y el
     número queda libre para ARCA. Se vuelve a mandar EL MISMO número: Flexxus
     reemplaza la anulada. Con uno nuevo ARCA la rechazaría por salto de número. */
  const nro = esReintento ? Number(it.numero_comprobante) : await flx.proximoNumeroVenta(tipo, cfg.puntoVenta, piso);
  const body = FV.armarComprobante({ ...it, codigo_articulo: art.codigo }, it.fact_clientes, it.fact_conceptos, it.fact_lotes.fecha_comprobante, cfg);
  /* 29-sep, la causa del punto 0006: a Flexxus va el número SOLO (1081), no
     codificado (300001081). Flexxus le suma él mismo el punto: 3×100.000.000 +
     300001081 = 600001081 → "punto 6". Lo dice la doc de /notadedebitomanual:
     "numero de comprobante… mayor o igual a 1; si coincide con el contador del
     punto de venta el contador avanza". Adentro del panel seguimos guardando
     el número completo (punto × 100.000.000 + número). */
  body.carrito.numerocomprobante = nro % 1e8;
  body.carrito.cliente = FV.clienteParaFlexxus(datos, it.fact_clientes);
  return { cfg, tipo, nro, art, body };
}

/* Crea la factura en Flexxus con el número REAL (el próximo del punto de
   venta). Lo usan los tres caminos de emisión. Devuelve { tipo, nro, d }.
   `d` guarda la respuesta de Flexxus Y lo que se le mandó (_enviado). */
async function crearConNumero(it) {
  const flx = require('./flexxus');
  const { cfg, tipo, nro, art, body } = await armarEnvio(it);
  await supabase.from('fact_items').update({ codigo_articulo: art.codigo, articulo_particular: art.particular }).eq('id', it.id);
  let d;
  try { d = await flx.crearFacturaVenta(body); }
  catch (e) { flx.numeroVentaOlvidar(tipo, cfg.puntoVenta); e.data = { ...(e.data || {}), _enviado: body }; throw e; }
  let real = Number(d.numerocomprobante) || nro;
  if (real < 1e8) real = Number(cfg.puntoVenta) * 1e8 + real;   // si Flexxus contesta el número solo
  const guardar = { ...d, _enviado: body };
  // Control (29-sep): si Flexxus la creó en OTRO punto de venta, no se le pide
  // el CAE, queda marcada para anular y se frena la tanda.
  const pv = puntoDeNumero(real);
  if (pv != null && pv !== Number(cfg.puntoVenta)) {
    flx.numeroVentaOlvidar(tipo, cfg.puntoVenta);
    const alerta = `Flexxus la creó en el punto ${String(pv).padStart(4, '0')} y no en el ${String(cfg.puntoVenta).padStart(4, '0')}. Anulala en Flexxus y avisá antes de seguir.`;
    await supabase.from('fact_items').update({ estado: 'anular', tipo_comprobante: d.tipocomprobante || tipo, numero_comprobante: real,
      respuesta: guardar, error: alerta, updated_at: new Date().toISOString() }).eq('id', it.id);
    const e = new Error(alerta); e.status = 409; e.data = guardar; e.frenar = true; throw e;
  }
  flx.numeroVentaUsado(tipo, cfg.puntoVenta, real);
  return { tipo: d.tipocomprobante || tipo, nro: real, d: guardar };
}   // facturas por llamada: Flexxus tarda y Railway corta a los 30 s

async function cargarConfigFact() {
  const [c, k, cc, fcc] = await Promise.all([
    supabase.from('fact_clientes').select('*').order('nombre'),
    supabase.from('fact_conceptos').select('*').order('nombre'),
    supabase.from('centros_costo').select('id, nombre, codigo_flexxus, activo').order('nombre'),
    supabase.from('fact_cliente_conceptos').select('*').order('orden'),
  ]);
  if (c.error) throw c.error; if (k.error) throw k.error;
  return { clientes: c.data || [], conceptos: k.data || [],
    centros: (cc.data || []).filter(x => x.activo !== false),
    clienteConceptos: (fcc.data || []).filter(x => x.activo !== false) };
}

// Lo que Flexxus sabe de un cliente, en el formato de fact_clientes.
function datosDeFlexxus(c) {
  return { codigo_cliente: c.codigocliente, cuit: c.cuit || null,
    email: c.email || c.emaillaboral || null, condicion_iva: c.condicioniva || null,
    tipo_comprobante: FV.tipoPorCondicionIva(c.condicioniva) || undefined,
    codigo_multiplazo: c.codigomultiplazo ?? null, codigo_vendedor: c.codigovendedor || null };
}

// Diagnóstico de numeración: solo lectura, no emite nada.
router.get('/api/facturacion/numeracion', auth, async (req, res) => {
  try { const { diagnosticoNumeracion } = require('./flexxus'); res.json(await diagnosticoNumeracion(cfgVentas().puntoVenta)); }
  catch (err) { res.status(500).json({ error: err.message }); }
});

router.post('/api/facturacion/probar', auth, async (req, res) => {
  try { const { probarConexionVentas } = require('./flexxus'); res.json(await probarConexionVentas()); }
  catch (err) { res.json({ ok: false, error: err.message }); }
});

router.get('/api/facturacion/config', auth, async (req, res) => {
  try {
    const { entornoVentas } = require('./flexxus');
    res.json({ ...(await cargarConfigFact()), entorno: entornoVentas(), cfg: cfgVentas() });
  } catch (err) { console.error('fact config:', err); res.status(500).json({ error: err.message }); }
});

// ── Conceptos y clientes (ABM) ──
function abmFact(tabla, campos) {
  router.post(`/api/facturacion/${tabla}`, auth, async (req, res) => {
    try {
      const b = req.body || {}; const fila = {};
      campos.forEach(k => { if (b[k] !== undefined) fila[k] = b[k] === '' ? null : b[k]; });
      // Si cambia el cliente de Flexxus, los datos guardados de la ficha ya no
      // sirven: se vuelven a traer en la próxima factura.
      if (tabla === 'clientes' && b.id && b.codigo_cliente !== undefined) {
        const { data: ant } = await supabase.from('fact_clientes').select('codigo_cliente').eq('id', b.id).single();
        if (ant && String(ant.codigo_cliente || '') !== String(b.codigo_cliente || '') && b.datos_flexxus === undefined) fila.datos_flexxus = null;
      }
      const q = b.id ? supabase.from('fact_' + tabla).update(fila).eq('id', b.id).select().single()
                     : supabase.from('fact_' + tabla).insert(fila).select().single();
      const { data, error } = await q; if (error) throw error;
      res.json(data);
    } catch (err) { console.error('fact abm', tabla, err); res.status(500).json({ error: err.message }); }
  });
  router.delete(`/api/facturacion/${tabla}/:id`, auth, async (req, res) => {
    try {
      // Baja lógica: los lotes viejos siguen apuntando a este registro.
      const { error } = await supabase.from('fact_' + tabla).update({ activo: false }).eq('id', req.params.id);
      if (error) throw error; res.json({ ok: true });
    } catch (err) { res.status(500).json({ error: err.message }); }
  });
}
abmFact('conceptos', ['nombre', 'plantilla', 'codigo_articulo', 'usa_cantidad', 'activo']);
abmFact('cliente_conceptos', ['cliente_id', 'concepto_id', 'modo', 'precio_unitario', 'importe_fijo', 'orden', 'activo',
  'codigo_articulo', 'articulo_particular', 'articulo_descripcion', 'pct_mano_obra']);

// ── Facturar clonando el mes anterior (29-sep). Solo lee: no toca Flexxus. ──
router.get('/api/facturacion/clonar', auth, async (req, res) => {
  try {
    const periodo = String(req.query.periodo || '');
    if (!/^\d{4}-\d{2}$/.test(periodo)) return res.status(400).json({ error: 'Falta el mes' });
    const origen = FV.mesAnterior(periodo);
    const cfg = await cargarConfigFact();
    // fact_items no tiene created_at: se ordena por updated_at (la última que quedó es la que vale).
    const cols = 'id, cliente_id, concepto_id, cliente_concepto_id, neto, cantidad, precio_unitario, estado, updated_at, fact_lotes!inner(periodo)';
    const [p, d] = await Promise.all([
      supabase.from('fact_items').select(cols).eq('fact_lotes.periodo', origen).order('updated_at'),
      supabase.from('fact_items').select(cols).eq('fact_lotes.periodo', periodo),
    ]);
    if (p.error) throw p.error; if (d.error) throw d.error;
    const filas = FV.armarClon({ ...cfg, itemsPrev: p.data || [], itemsDest: d.data || [], periodo });
    res.json({ periodo, origen, filas });
  } catch (err) { console.error('fact clonar:', err); res.status(500).json({ error: err.message }); }
});
abmFact('clientes', ['nombre', 'alias_planilla', 'codigo_cliente', 'cuit', 'tipo_comprobante', 'porcentaje_iva',
  'codigo_multiplazo', 'concepto_id', 'centro_costo', 'email', 'email_cc', 'activo',
  'centro_costo_id', 'clase_comprobante', 'condicion_iva', 'codigo_vendedor', 'datos_flexxus']);

/* Traer los centros de costo como clientes (29-sep, José: "el cliente son los
   mismos centros de costo que ya tenemos dados de alta"). Crea los que faltan
   con nombre y centro; los datos fiscales se completan después desde Flexxus.
   No llama a Flexxus: es solo la base. */
router.post('/api/facturacion/clientes/importar-centros', auth, async (req, res) => {
  try {
    const { clientes, centros } = await cargarConfigFact();
    const ya = new Set(clientes.map(c => c.centro_costo_id).filter(Boolean));
    const nuevos = centros.filter(c => !ya.has(c.id)).map(c => ({
      nombre: c.nombre, alias_planilla: c.nombre, centro_costo_id: c.id,
      centro_costo: c.codigo_flexxus != null ? String(c.codigo_flexxus) : null,
      tipo_comprobante: 'FA', porcentaje_iva: 21, clase_comprobante: 2 }));
    if (nuevos.length) { const { error } = await supabase.from('fact_clientes').insert(nuevos); if (error) throw error; }
    res.json({ ok: true, creados: nuevos.length });
  } catch (err) { console.error('fact importar:', err); res.status(500).json({ error: err.message }); }
});

/* Completar desde Flexxus los que no tienen código. De a pocos por llamada
   (Railway corta a los 30 s) y UNA búsqueda por cliente, con caché. Si la
   búsqueda da uno solo, se completa; si da varios o ninguno, queda para que
   lo elija una persona — no adivina. */
router.post('/api/facturacion/clientes/completar', auth, async (req, res) => {
  try {
    const { buscarClientesFlexxus, leerClienteVenta } = require('./flexxus');
    const { data, error } = await supabase.from('fact_clientes').select('*').eq('activo', true).order('nombre');
    if (error) throw error;
    // Faltan: los que no tienen código, y los que tienen código pero no la ficha completa.
    const faltan = (data || []).filter(c => !c.codigo_cliente || !(c.datos_flexxus && c.datos_flexxus.razonsocial));
    const saltar = new Set((req.body && req.body.saltar) || []);
    const pend = faltan.filter(c => !saltar.has(c.id));
    const lote = pend.slice(0, 2);    // hasta 2 llamadas por cliente: de a 2 para no pasar los 30 s
    const dudosos = [];
    let completos = 0;
    for (const c of lote) {
      try {
        let upd = {}, codigo = c.codigo_cliente;
        if (!codigo) {
          const r = await buscarClientesFlexxus(c.nombre);
          if (r.length !== 1 || r.parcial) { dudosos.push({ id: c.id, nombre: c.nombre, motivo: r.parcial ? 'coincidencia parcial: elegilo a mano' : r.length ? `${r.length} coincidencias` : 'no está en Flexxus' }); continue; }
          upd = datosDeFlexxus(r[0]);
          Object.keys(upd).forEach(k => upd[k] === undefined && delete upd[k]);
          codigo = upd.codigo_cliente;
        }
        const ficha = await leerClienteVenta(codigo);
        upd.datos_flexxus = ficha;
        if (!c.condicion_iva && ficha.condicioniva) upd.condicion_iva = ficha.condicioniva;
        if (!c.cuit && ficha.cuit) upd.cuit = ficha.cuit;
        await supabase.from('fact_clientes').update(upd).eq('id', c.id);
        completos++;
      } catch (e) {
        if (e.status === 504 || /login|conectar|respondió/i.test(e.message)) return res.status(502).json({ error: e.message });
        dudosos.push({ id: c.id, nombre: c.nombre, motivo: e.message });
      }
    }
    res.json({ completos, dudosos, quedan: Math.max(0, pend.length - lote.length) });
  } catch (err) { console.error('fact completar:', err); res.status(err.status || 500).json({ error: err.message }); }
});

// Condiciones de venta de Flexxus (para elegirla en la ficha del cliente).
router.get('/api/facturacion/flexxus/multiplazos', auth, async (req, res) => {
  try { const { listarMultiplazosVenta } = require('./flexxus'); res.json(await listarMultiplazosVenta()); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// Buscar artículos en Flexxus (para el código de artículo de cada concepto).
router.get('/api/facturacion/flexxus/articulos', auth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 3) return res.json([]);
    const { buscarArticulosFlexxus } = require('./flexxus');
    res.json(await buscarArticulosFlexxus(q));
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// La ficha completa de un cliente de Flexxus (al elegirlo en el formulario).
router.get('/api/facturacion/flexxus/cliente/:codigo', auth, async (req, res) => {
  try { const { leerClienteVenta } = require('./flexxus'); res.json(await leerClienteVenta(req.params.codigo)); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// Buscar un cliente en Flexxus, para no tipear el código a mano.
router.get('/api/facturacion/flexxus/clientes', auth, async (req, res) => {
  try {
    const q = String(req.query.q || '').trim();
    if (q.length < 3) return res.json([]);
    const { buscarClientesFlexxus } = require('./flexxus');
    const d = await buscarClientesFlexxus(q);
    res.json(d.slice(0, 20).map(c => ({ razonsocial: c.razonsocial, fantasia: c.nombrefantasia || null, ...datosDeFlexxus(c) })));
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// ── PASO 1 · Armar: planilla + conceptos precargados de cada cliente ──
// No graba nada ni llama a Flexxus.
router.post('/api/facturacion/preview', auth, async (req, res) => {
  try {
    const { periodo, fecha, filas } = req.body || {};
    if (!/^\d{4}-\d{2}$/.test(periodo || '')) return res.status(400).json({ error: 'Falta el mes a facturar' });
    const cfg = await cargarConfigFact();
    const leidos = FV.leerPlanilla(filas || [], periodo);
    const r = FV.armarFilas({ ...cfg, leidos, periodo });
    res.json({ periodo, fecha, error_fecha: FV.validarFecha(fecha), filas: r.filas,
      sin_cliente: r.sinCliente.map(l => ({ nombre: l.nombre, importe: l.importe })),
      leidos: leidos.length });
  } catch (err) { console.error('fact preview:', err); res.status(500).json({ error: err.message }); }
});

// ── PASO 1 → 2 · Crear el lote con las filas tildadas (sin tocar Flexxus) ──
router.post('/api/facturacion/lotes', auth, async (req, res) => {
  try {
    const { periodo, fecha, filas } = req.body || {};
    const errFecha = FV.validarFecha(fecha);
    if (errFecha) return res.status(400).json({ error: errFecha });
    const { clientes, conceptos, clienteConceptos } = await cargarConfigFact();
    const ok = [], fijos = [];
    for (const f of (filas || [])) {
      const cli = clientes.find(c => c.id === f.cliente_id);
      const conc = cli && conceptos.find(k => k.id === f.concepto_id);
      // El artículo sale de la base (el del cliente), no de lo que manda el navegador.
      const cc = cli && ((f.cliente_concepto_id && clienteConceptos.find(x => x.id === f.cliente_concepto_id))
        || clienteConceptos.find(x => x.cliente_id === cli.id && x.concepto_id === f.concepto_id));
      if (!cli || FV.problemasCliente(cli, conc, cc && cc.codigo_articulo).length) continue;
      const neto = FV.netoDeFila(f);
      if (!(neto > 0)) continue;
      const cant = f.modo === 'cantidad' ? Number(f.cantidad) || 0 : 1;
      const m = FV.calcularIva(neto, cli.porcentaje_iva);
      // Bateas: si el texto quedó con la cantidad por defecto (0), se rehace
      // con la cantidad real. Si alguien lo escribió a mano, se respeta.
      let desc = f.descripcion;
      if (f.modo === 'cantidad' && (!desc || desc === FV.textoConcepto(conc.plantilla, periodo, 0))) desc = FV.textoConcepto(conc.plantilla, periodo, cant);
      ok.push({ cliente_id: cli.id, concepto_id: conc.id, cliente_concepto_id: (cc && cc.id) || null,
        codigo_articulo: cc.codigo_articulo, articulo_particular: cc.articulo_particular || null,
        descripcion: String(desc || FV.textoConcepto(conc.plantilla, periodo, cant)).toUpperCase(),
        cantidad: cant || 1, precio_unitario: f.modo === 'cantidad' ? Number(f.precio_unitario) || null : null,
        neto: m.neto, iva: m.iva, total: m.total, tipo_comprobante: cli.tipo_comprobante });
      // El importe fijo queda como "el del mes anterior" para la próxima.
      if (f.modo === 'fijo' && f.cliente_concepto_id) fijos.push({ id: f.cliente_concepto_id, importe_fijo: m.neto });
    }
    if (!ok.length) return res.status(400).json({ error: 'No hay ninguna factura tildada con importe' });
    const { entornoVentas } = require('./flexxus');
    const { data: lote, error } = await supabase.from('fact_lotes')
      .insert({ periodo, fecha_comprobante: fecha, entorno: entornoVentas().esPrueba ? 'prueba' : 'produccion', creado_por: req.usuario || null })
      .select().single();
    if (error) throw error;
    const { error: e2 } = await supabase.from('fact_items').insert(ok.map(x => ({ ...x, lote_id: lote.id })));
    if (e2) throw e2;
    for (const x of fijos) await supabase.from('fact_cliente_conceptos').update({ importe_fijo: x.importe_fijo }).eq('id', x.id);
    res.json({ ok: true, lote_id: lote.id, facturas: ok.length });
  } catch (err) { console.error('fact lote:', err); res.status(500).json({ error: err.message }); }
});

/* FACTURA NUEVA (29-sep): una sola, fuera de la tanda del mes, para un
   cliente configurado o para "otro" que se busca en Flexxus. Crea un lote de
   una factura y sigue por los mismos pasos 2 y 3.
   El "otro" necesita una fila en fact_clientes (la factura apunta ahí): si no
   se pide guardarlo, se crea INACTIVO — no aparece en Clientes ni en la tanda. */
router.post('/api/facturacion/suelta', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const errFecha = FV.validarFecha(b.fecha);
    if (errFecha) return res.status(400).json({ error: errFecha });
    const { clientes, conceptos } = await cargarConfigFact();
    const conc = conceptos.find(k => k.id === b.concepto_id && k.activo !== false);
    if (!conc) return res.status(400).json({ error: 'Elegí un concepto' });
    let cli;
    if (b.cliente_id) {
      cli = clientes.find(c => c.id === b.cliente_id);
      if (!cli) return res.status(400).json({ error: 'Cliente no encontrado' });
    } else {
      const f = b.cliente_flexxus || {};
      if (!f.codigo_cliente) return res.status(400).json({ error: 'Buscá el cliente en Flexxus' });
      const tipo = ['FA', 'FB'].includes(b.tipo_comprobante) ? b.tipo_comprobante : (FV.tipoPorCondicionIva(f.condicion_iva) || 'FA');
      const datos = { nombre: f.razonsocial || f.codigo_cliente, codigo_cliente: f.codigo_cliente, cuit: f.cuit || null,
        condicion_iva: f.condicion_iva || null,
        codigo_multiplazo: Number(b.codigo_multiplazo) > 0 ? Number(b.codigo_multiplazo) : (f.codigo_multiplazo ?? null),
        codigo_vendedor: f.codigo_vendedor || null,
        email: b.email || f.email || null, tipo_comprobante: tipo, porcentaje_iva: Number(b.porcentaje_iva ?? 21), clase_comprobante: 2,
        activo: !!b.guardar };
      // Si ya existe (activo o no) por su código de Flexxus, se reutiliza.
      cli = clientes.find(c => c.codigo_cliente === f.codigo_cliente);
      if (cli) {
        const upd = { email: datos.email || cli.email, porcentaje_iva: datos.porcentaje_iva, tipo_comprobante: datos.tipo_comprobante };
        if (Number(b.codigo_multiplazo) > 0) upd.codigo_multiplazo = Number(b.codigo_multiplazo);
        if (b.guardar) upd.activo = true;
        await supabase.from('fact_clientes').update(upd).eq('id', cli.id);
        cli = { ...cli, ...upd };
      } else {
        const { data, error } = await supabase.from('fact_clientes').insert(datos).select().single();
        if (error) throw error;
        cli = data;
      }
    }
    // Artículo: el elegido en el formulario o, si no, el que el cliente tiene para ese concepto.
    const { clienteConceptos } = await cargarConfigFact();
    const ccArt = clienteConceptos.find(x => x.cliente_id === cli.id && x.concepto_id === conc.id && x.codigo_articulo);
    const art = b.codigo_articulo ? { codigo: String(b.codigo_articulo), particular: b.articulo_particular || null }
      : ccArt ? { codigo: ccArt.codigo_articulo, particular: ccArt.articulo_particular || null } : null;
    const probs = FV.problemasCliente(cli, conc, art && art.codigo);
    if (probs.length) return res.status(400).json({ error: probs.join(' · ') });
    const cant = Number(b.cantidad) || 1;
    const precio = Number(b.precio_unitario) || 0;
    const m = FV.calcularIva(cant * precio, cli.porcentaje_iva);
    if (!(m.neto > 0)) return res.status(400).json({ error: 'El importe tiene que ser mayor a cero' });
    const periodo = String(b.fecha).slice(0, 7);
    const { entornoVentas } = require('./flexxus');
    const { data: lote, error } = await supabase.from('fact_lotes')
      .insert({ periodo, fecha_comprobante: b.fecha, entorno: entornoVentas().esPrueba ? 'prueba' : 'produccion', creado_por: req.usuario || null })
      .select().single();
    if (error) throw error;
    const { error: e2 } = await supabase.from('fact_items').insert({ lote_id: lote.id, cliente_id: cli.id, concepto_id: conc.id,
      codigo_articulo: art.codigo, articulo_particular: art.particular,
      descripcion: String(b.descripcion || FV.textoConcepto(conc.plantilla, periodo, cant)).toUpperCase().slice(0, 2000),
      cantidad: cant, precio_unitario: precio, neto: m.neto, iva: m.iva, total: m.total, tipo_comprobante: cli.tipo_comprobante });
    if (e2) throw e2;
    res.json({ ok: true, lote_id: lote.id });
  } catch (err) { console.error('fact suelta:', err); res.status(500).json({ error: err.message }); }
});

// Un lote con sus facturas y el número ESTIMADO (paso 2). Sin llamar a Flexxus:
// se parte del último número que emitimos nosotros, por tipo.
router.get('/api/facturacion/lotes/:id', auth, async (req, res) => {
  try {
    const [l, u] = await Promise.all([
      supabase.from('fact_lotes').select('*, fact_items(*, fact_clientes(nombre, cuit, email, email_cc, codigo_multiplazo), fact_conceptos(nombre))')
        .eq('id', req.params.id).single(),
      supabase.from('fact_items').select('tipo_comprobante, numero_comprobante').not('numero_comprobante', 'is', null)
        .order('numero_comprobante', { ascending: false }).limit(200),
    ]);
    if (l.error) throw l.error;
    const ultimos = {};
    (u.data || []).forEach(x => { const n = Number(x.numero_comprobante); if (puntoDeNumero(n) !== cfgVentas().puntoVenta) return;   // la 0006-1081 no cuenta
      if (!(ultimos[x.tipo_comprobante] >= n)) ultimos[x.tipo_comprobante] = n; });
    const items = (l.data.fact_items || []).sort((a, b) => String((a.fact_clientes || {}).nombre).localeCompare(String((b.fact_clientes || {}).nombre)));
    const pend = items.filter(x => x.estado === 'borrador');
    const est = FV.numerosEstimados(pend, ultimos);
    pend.forEach((x, i) => { x.numero_estimado = est[i]; });
    res.json({ ...l.data, fact_items: items });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Editar una factura antes de emitir (paso 2).
router.put('/api/facturacion/items/:id', auth, async (req, res) => {
  try {
    const { data: it } = await supabase.from('fact_items').select('*, fact_clientes(porcentaje_iva), fact_conceptos(plantilla), fact_lotes(periodo)').eq('id', req.params.id).single();
    if (!it || it.estado !== 'borrador') return res.status(409).json({ error: 'Una factura ya emitida no se puede editar' });
    const b = req.body || {};
    const cant = b.cantidad != null ? Number(b.cantidad) || 1 : Number(it.cantidad) || 1;
    const precio = b.precio_unitario != null && b.precio_unitario !== '' ? Number(b.precio_unitario) : it.precio_unitario;
    const neto = precio != null && b.neto == null ? cant * Number(precio) : (b.neto != null ? Number(b.neto) : Number(it.neto));
    if (!(neto > 0)) return res.status(400).json({ error: 'El importe tiene que ser mayor a cero' });
    const m = FV.calcularIva(neto, (it.fact_clientes || {}).porcentaje_iva);
    const upd = { cantidad: cant, precio_unitario: precio, neto: m.neto, iva: m.iva, total: m.total, updated_at: new Date().toISOString() };
    // Si cambió la cantidad y el texto era el automático, se actualiza el número de viajes.
    const pl = (it.fact_conceptos || {}).plantilla, per = (it.fact_lotes || {}).periodo;
    const textoViejo = pl ? FV.textoConcepto(pl, per, it.cantidad) : null;
    let desc = b.descripcion ? String(b.descripcion).toUpperCase() : null;
    if (pl && /\{cantidad\}/i.test(pl) && (!desc || desc === textoViejo) && cant !== Number(it.cantidad)) desc = FV.textoConcepto(pl, per, cant);
    if (desc) upd.descripcion = desc.slice(0, 2000);
    await supabase.from('fact_items').update(upd).eq('id', it.id);
    res.json({ ok: true, ...upd });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Volver a armar: borra el lote si todavía no se emitió nada.
router.delete('/api/facturacion/lotes/:id', auth, async (req, res) => {
  try {
    const { data } = await supabase.from('fact_items').select('estado').eq('lote_id', req.params.id);
    if ((data || []).some(x => x.estado !== 'borrador')) return res.status(409).json({ error: 'Ya hay facturas emitidas en este lote' });
    await supabase.from('fact_lotes').delete().eq('id', req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Todo lo que muestra la pantalla de Facturar (29-sep): cada factura con los
// datos completos del cliente y del concepto, y el número ESTIMADO de las que
// faltan emitir. Solo base de datos: cero llamadas a Flexxus.
router.get('/api/facturacion/lotes', auth, async (req, res) => {
  try {
    const { data, error } = await supabase.from('fact_lotes')
      .select('*, fact_items(*, fact_clientes(nombre, email, email_cc, codigo_cliente, cuit, condicion_iva, codigo_multiplazo, centro_costo, clase_comprobante, porcentaje_iva), fact_conceptos(nombre, codigo_articulo))')
      .order('created_at', { ascending: false }).limit(40);
    if (error) throw error;
    const lotes = data || [];
    const todos = lotes.flatMap(l => (l.fact_items || []).map(it => ({ it, l })));
    const ultimos = {};
    todos.forEach(({ it }) => { const n = Number(it.numero_comprobante);
      if (it.numero_comprobante && puntoDeNumero(n) === cfgVentas().puntoVenta && !(ultimos[it.tipo_comprobante] >= n)) ultimos[it.tipo_comprobante] = n; });
    const pend = todos.filter(x => x.it.estado === 'borrador').sort((a, b) => String(a.l.created_at).localeCompare(String(b.l.created_at)));
    const est = FV.numerosEstimados(pend.map(x => x.it), ultimos);
    pend.forEach((x, i) => { x.it.numero_estimado = est[i]; });
    res.json(lotes);
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Traer CAE de Flexxus: para las que ya están en Flexxus y el CAE se pidió desde
// allá. Solo lee (una llamada por factura).
/* ¿La factura que está en Flexxus con ese número es ESTA? (30-sep)
   Caso real: en Flexxus borraron la 0003-2668 de 4 HOJAS, Sole reutilizó el
   número para otro cliente y el panel le trajo el CAE ajeno. Se controla
   cliente y total; si no coinciden, ese número ya no es nuestro. */
const _codCli = c => { const t = String(c == null ? '' : c).trim(); return /^\d+$/.test(t) ? String(Number(t)) : t.toUpperCase(); };
function verificarEnFlexxus(it, f) {
  if (!f || !f.numerocomprobante) return 'no está en Flexxus';
  if (f.anulada === true) return 'anulada en Flexxus';
  const cli = (it.fact_clientes || {}).codigo_cliente, fc = f.cliente && f.cliente.codigocliente;
  if (cli && fc != null && _codCli(cli) !== _codCli(fc))
    return `en Flexxus ese número es de otro cliente (${String((f.cliente && f.cliente.razonsocial) || fc).trim()})`;
  const tb = Number(f.totalbruto != null ? f.totalbruto : f.total);
  if (it.total != null && isFinite(tb) && Math.abs(tb - Number(it.total)) > 0.05)
    return `en Flexxus el total es $ ${tb.toLocaleString('es-AR', { minimumFractionDigits: 2 })} y en el panel $ ${Number(it.total).toLocaleString('es-AR', { minimumFractionDigits: 2 })}`;
  return null;
}
const caeDe = f => { const c = f && f.cae; const v = c && (typeof c === 'object' ? c.cae : c); return v && String(v).trim() && !/^0+$/.test(String(v)) ? { cae: String(v).trim(), vto: c && c.vencimientocae || null } : null; };
async function leerF(it) { const r = await require('./flexxus').leerFacturaVenta(it.tipo_comprobante, it.numero_comprobante); return (r && r.data) || r || null; }
/* El número ya no es nuestro: la factura vuelve a pendiente SIN número para
   mandarla de nuevo (tomará el próximo libre). */
async function soltarNumero(it, motivo) {
  await supabase.from('fact_items').update({ estado: 'borrador', numero_comprobante: null, cae: null, respuesta: null,
    error: `La ${it.tipo_comprobante} ${String(Math.floor(it.numero_comprobante / 1e8)).padStart(4, '0')}-${String(it.numero_comprobante % 1e8).padStart(8, '0')} ya no es de este cliente: ${motivo}. Quedó pendiente para mandarla de nuevo con otro número.`,
    updated_at: new Date().toISOString() }).eq('id', it.id);
}
router.post('/api/facturacion/traer-cae', auth, async (req, res) => {
  try {
    // 30-sep: también revisa las ya emitidas sin enviar (estado cae): si en
    // Flexxus el número pasó a ser de otro cliente, se detecta acá.
    const { data } = await supabase.from('fact_items').select('id, estado, tipo_comprobante, numero_comprobante, total, fact_clientes(nombre, codigo_cliente)')
      .in('estado', ['generada', 'cae']).not('numero_comprobante', 'is', null).order('updated_at').limit(25);
    let con = 0, sin = 0, anuladas = 0, ajenas = 0, ok = 0; const detalle = [];
    for (const it of (data || [])) {
      try {
        const f = await leerF(it);
        const mal = verificarEnFlexxus(it, f);
        if (it.estado === 'cae') {
          if (mal) { await soltarNumero(it, mal); ajenas++;
            detalle.push({ cliente: (it.fact_clientes || {}).nombre, numero: it.numero_comprobante, tipo: it.tipo_comprobante, motivo: mal }); }
          else ok++;
          continue;
        }
        if (mal === 'anulada en Flexxus') { sin++; if (await volverSiAnulada(it, it.tipo_comprobante, it.numero_comprobante)) anuladas++; continue; }
        if (mal) { await soltarNumero(it, mal); ajenas++;
          detalle.push({ cliente: (it.fact_clientes || {}).nombre, numero: it.numero_comprobante, tipo: it.tipo_comprobante, motivo: mal }); continue; }
        const r = caeDe(f);
        if (r) { await supabase.from('fact_items').update({ estado: 'cae', cae: r.cae, cae_vto: r.vto, error: null,
          updated_at: new Date().toISOString() }).eq('id', it.id); con++; }
        else sin++;
      } catch (e) { sin++; }
    }
    res.json({ con, sin, anuladas, ajenas, ok, detalle, revisadas: (data || []).length });
  } catch (err) { res.status(500).json({ error: err.message }); }
});
/* Verificar contra Flexxus una factura ya emitida (botón en el detalle). */
router.post('/api/facturacion/items/:id/verificar', auth, async (req, res) => {
  try {
    const { data: it } = await supabase.from('fact_items').select('id, estado, tipo_comprobante, numero_comprobante, total, cae, fact_clientes(codigo_cliente)').eq('id', req.params.id).single();
    if (!it || !it.numero_comprobante) return res.status(404).json({ error: 'Esa factura no tiene número' });
    const f = await leerF(it);
    const mal = verificarEnFlexxus(it, f);
    const r = caeDe(f);
    if (!mal && r && it.cae && r.cae !== it.cae) return res.json({ ok: false, problema: 'el CAE de Flexxus no es el del panel' });
    if (mal && it.estado !== 'enviada') { await soltarNumero(it, mal); return res.json({ ok: false, problema: mal, soltada: true }); }
    res.json({ ok: !mal, problema: mal });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// Emitir UNA factura: generarla y pedir el CAE (o solo el CAE si ya estaba en
// Flexxus). Dos llamadas como máximo. Nunca la crea dos veces.
router.post('/api/facturacion/items/:id/emitir', auth, async (req, res) => {
  try {
    const { crearFacturaVenta, pedirCAE } = require('./flexxus');
    const { data: it, error } = await supabase.from('fact_items')
      .select('*, fact_clientes(*), fact_conceptos(*), fact_lotes(fecha_comprobante)').eq('id', req.params.id).single();
    if (error || !it) return res.status(404).json({ error: 'No encontré la factura' });
    if (!['borrador', 'generada'].includes(it.estado)) return res.json({ ok: true, ya: true, estado: it.estado });
    const pvIt = puntoDeNumero(it.numero_comprobante);
    if (pvIt != null && pvIt !== Number(cfgVentas().puntoVenta))
      return res.status(409).json({ error: `Está en el punto ${String(pvIt).padStart(4, '0')}: no se le pide CAE. Anulala en Flexxus y sacala del panel.` });
    let tipo = it.tipo_comprobante, nro = it.numero_comprobante;
    try {
      if (it.estado === 'borrador') {
        const r0 = await crearConNumero(it);
        tipo = r0.tipo; nro = r0.nro;
        await supabase.from('fact_items').update({ estado: 'generada', tipo_comprobante: tipo, numero_comprobante: nro,
          respuesta: r0.d, updated_at: new Date().toISOString() }).eq('id', it.id);
      }
      const { cae, respuesta } = await pedirCAE(tipo, nro);
      await supabase.from('fact_items').update({ estado: 'cae', cae, error: null, respuesta, updated_at: new Date().toISOString() }).eq('id', it.id);
      res.json({ ok: true, estado: 'cae', cae, numero: nro });
    } catch (e) {
      // CAE por API apagado (29-sep): no es un error, queda "en Flexxus" esperando que Sole lo pida.
      if (e.sinRuta && nro) {
        await supabase.from('fact_items').update({ error: null, updated_at: new Date().toISOString() }).eq('id', it.id);
        return res.json({ ok: true, estado: 'generada', numero: nro });
      }
      // La respuesta de la creación NO se pisa si después falla el CAE (29-sep:
      // se perdió la de la 0006-1081, que era justo la que había que mirar).
      const upd = { error: String(e.message || e).slice(0, 500), updated_at: new Date().toISOString() };
      if (e.data) upd.respuesta = e.data;
      await supabase.from('fact_items').update(upd).eq('id', it.id);
      if (nro && !e.frenar && await volverSiAnulada(it, tipo, nro, e.message))
        return res.status(502).json({ error: `ARCA no dio el CAE (${e.message}) y Flexxus la anuló. Quedó pendiente con el mismo número.` });
      res.status(e.status === 423 ? 423 : 502).json({ error: e.message });
    }
  } catch (err) { console.error('fact emitir uno:', err); res.status(500).json({ error: err.message }); }
});

/* Diagnóstico (29-sep), SOLO LECTURA. "Ver lo que se envía": el cuerpo exacto
   de /ordenmanual para una pendiente, sin mandarlo. Lee el próximo número y,
   si falta, la ficha del cliente; no crea nada. */
router.get('/api/facturacion/items/:id/envio', auth, async (req, res) => {
  try {
    const { data: it } = await supabase.from('fact_items')
      .select('*, fact_clientes(*), fact_conceptos(*), fact_lotes(fecha_comprobante)').eq('id', req.params.id).single();
    if (!it) return res.status(404).json({ error: 'No encontré la factura' });
    const { nro, art, body } = await armarEnvio(it);
    res.json({ numero: nro, numero_texto: require('./flexxus').formatearNumeroFlexxus(nro), articulo: art, body,
      enviado_antes: (it.respuesta && it.respuesta._enviado) || null });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});
/* "Leer de Flexxus": la factura tal como quedó guardada allá (solo lectura). */
router.get('/api/facturacion/items/:id/flexxus', auth, async (req, res) => {
  try {
    const { data: it } = await supabase.from('fact_items').select('tipo_comprobante, numero_comprobante, respuesta').eq('id', req.params.id).single();
    if (!it || !it.numero_comprobante) return res.status(404).json({ error: 'Esa factura todavía no está en Flexxus' });
    const { leerFacturaVenta } = require('./flexxus');
    res.json({ en_flexxus: await leerFacturaVenta(it.tipo_comprobante, it.numero_comprobante), guardado_en_panel: it.respuesta || null });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

/* Comparar dos comprobantes de venta de Flexxus (29-sep, SOLO LECTURA): una
   buena de Sole (FB 0003-1080) contra la que salió mal (FB 0006-1081), campo
   por campo, para ver de dónde saca Flexxus el punto de venta.
   Uso desde la consola: api('/api/facturacion/flexxus/comparar?tipo=FB&a=300001080&b=600001081') */
router.get('/api/facturacion/flexxus/comparar', auth, async (req, res) => {
  try {
    const { leerFacturaVenta } = require('./flexxus');
    const tipo = String(req.query.tipo || 'FB'), a = String(req.query.a || ''), b = String(req.query.b || '');
    if (!/^\d+$/.test(a) || !/^\d+$/.test(b)) return res.status(400).json({ error: 'Pasá a y b con el número completo (ej. 300001080)' });
    const uno = x => (x && x.data) || x;
    const [A, B] = [uno(await leerFacturaVenta(tipo, a)), uno(await leerFacturaVenta(tipo, b))];
    const plano = (o, p = '', out = {}) => {
      if (o && typeof o === 'object') Object.keys(o).forEach(k => plano(o[k], p ? p + '.' + k : k, out)); else out[p] = o;
      return out; };
    const pa = plano(A), pb = plano(B);
    const distintos = {};
    // Se ignoran los que obviamente cambian entre facturas (montos, fechas, textos del renglón).
    const ignorar = /fecha|total|iva|monto|precio|descripcion|deuda|numerocomprobante|recargo|base|razonsocial|cuit|direccion|email|telefono|localidad|codigocliente|codigoparticular$/i;
    new Set([...Object.keys(pa), ...Object.keys(pb)]).forEach(k => {
      if (String(pa[k]) !== String(pb[k]) && !ignorar.test(k)) distintos[k] = { buena: pa[k], mala: pb[k] };
    });
    res.json({ distintos, buena: A, mala: B });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

router.delete('/api/facturacion/items/:id', auth, async (req, res) => {
  try {
    const { data: it } = await supabase.from('fact_items').select('estado, numero_comprobante, pdf_ruta').eq('id', req.params.id).single();
    // 30-sep: también las que están en Flexxus o emitidas (ej. la borraron en
    // Flexxus): se sacan SOLO del panel. Las ya enviadas al cliente, no.
    if (!it) return res.status(404).json({ error: 'No encontré la factura' });
    if (it.estado === 'enviada') return res.status(409).json({ error: 'Ya se le envió al cliente: no se puede eliminar del panel' });
    if (it.pdf_ruta) await supabase.storage.from(BUCKET_VENTAS).remove([it.pdf_ruta]).catch(() => {});
    await supabase.from('fact_items').delete().eq('id', req.params.id);
    res.json({ ok: true });
  } catch (err) { res.status(500).json({ error: err.message }); }
});

// Procesa hasta LOTE_PASO items de un estado y devuelve cuántos quedan.
async function pasoLote(loteId, estados, fn, limite) {
  const { data, error } = await supabase.from('fact_items')
    .select('*, fact_clientes(*), fact_conceptos(*), fact_lotes(fecha_comprobante)')
    .eq('lote_id', loteId).in('estado', estados).order('updated_at').limit(limite || LOTE_PASO);
  if (error) throw error;
  let hechas = 0, fallaron = 0, frenado = null;
  for (const it of (data || [])) {
    try { await fn(it); hechas++; }
    catch (e) {
      fallaron++;
      const upd = { error: String(e.message || e).slice(0, 500), updated_at: new Date().toISOString() };
      if (e.data) upd.respuesta = e.data;               // no pisar la respuesta de la creación
      await supabase.from('fact_items').update(upd).eq('id', it.id);
      if (e.frenar) { frenado = String(e.message); break; }   // otro punto de venta: se frena la tanda
    }
  }
  const { count } = await supabase.from('fact_items').select('id', { count: 'exact', head: true })
    .eq('lote_id', loteId).in('estado', estados);
  return { hechas, fallaron, quedan: frenado ? 0 : (count || 0), frenado };
}

// ── 4 · Generar en Flexxus ──
router.post('/api/facturacion/lotes/:id/generar', auth, async (req, res) => {
  try {
    const { crearFacturaVenta } = require('./flexxus');
    const r = await pasoLote(req.params.id, ['borrador'], async (it) => {
      const { tipo: tp, nro: nr, d } = await crearConNumero(it);
      await supabase.from('fact_items').update({ estado: 'generada', tipo_comprobante: tp,
        numero_comprobante: nr, error: d.advertencia || null, respuesta: d,
        updated_at: new Date().toISOString() }).eq('id', it.id);
    });
    // Los que fallaron quedan en borrador con el error: se corrigen y se reintentan.
    res.json(r);
  } catch (err) { console.error('fact generar:', err); res.status(err.status || 500).json({ error: err.message }); }
});

// ── 5 · Pedir el CAE ──
router.post('/api/facturacion/lotes/:id/cae', auth, async (req, res) => {
  try {
    const { pedirCAE } = require('./flexxus');
    const r = await pasoLote(req.params.id, ['generada'], async (it) => {
      // UNA llamada por factura. Antes se releía la factura para traer el
      // vencimiento del CAE: una segunda llamada por cada una solo para un
      // dato que no se usa (29-sep, optimización de llamadas a Flexxus).
      const { cae, respuesta } = await pedirCAE(it.tipo_comprobante, it.numero_comprobante);
      await supabase.from('fact_items').update({ estado: 'cae', cae, error: null, respuesta,
        updated_at: new Date().toISOString() }).eq('id', it.id);
    });
    res.json(r);
  } catch (err) { console.error('fact cae:', err); res.status(err.status || 500).json({ error: err.message }); }
});

// ── PASO 2 · Emitir: generar en Flexxus + pedir el CAE, en un solo paso ──
// Si el CAE falla, la factura queda "generada" y el próximo Emitir solo le
// pide el CAE: nunca se crea dos veces.
router.post('/api/facturacion/lotes/:id/emitir', auth, async (req, res) => {
  try {
    const { crearFacturaVenta, pedirCAE } = require('./flexxus');
    const r = await pasoLote(req.params.id, ['borrador', 'generada'], async (it) => {
      let tipo = it.tipo_comprobante, nro = it.numero_comprobante;
      if (it.estado === 'borrador') {
        const r0 = await crearConNumero(it);
        tipo = r0.tipo; nro = r0.nro;
        await supabase.from('fact_items').update({ estado: 'generada', tipo_comprobante: tipo, numero_comprobante: nro,
          respuesta: r0.d, updated_at: new Date().toISOString() }).eq('id', it.id);
      }
      let rc;
      try { rc = await pedirCAE(tipo, nro); }
      catch (e) { if (e.sinRuta) return; await volverSiAnulada(it, tipo, nro, e.message); throw e; }
      await supabase.from('fact_items').update({ estado: 'cae', cae: rc.cae, error: null, respuesta: rc.respuesta,
        updated_at: new Date().toISOString() }).eq('id', it.id);
    }, 3);   // 2 llamadas por factura: de a 3 para no pasar los 30 s de Railway
    res.json(r);
  } catch (err) { console.error('fact emitir:', err); res.status(err.status || 500).json({ error: err.message }); }
});

// ── PASO 3 · Enviar las tildadas, con el mail que se ve en pantalla ──
router.post('/api/facturacion/lotes/:id/enviar-sel', auth, async (req, res) => {
  try { res.json(await enviarLista(((req.body || {}).items || []).slice(0, 3), req.params.id)); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// Enviar facturas de cualquier lote (la pantalla de envío junta todas las del mes).
router.post('/api/facturacion/enviar', auth, async (req, res) => {
  try { res.json(await enviarLista(((req.body || {}).items || []).slice(0, 3))); }
  catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// ── 6 · Enviar por mail todo un lote (con el mail guardado en cada cliente) ──
router.post('/api/facturacion/lotes/:id/enviar', auth, async (req, res) => {
  try {
    const r = await pasoLote(req.params.id, ['cae'], async (it) => {
      const cli = it.fact_clientes || {};
      await enviarItem(it, cli.email, cli.email_cc);
    });
    res.json(r);
  } catch (err) { console.error('fact enviar:', err); res.status(err.status || 500).json({ error: err.message }); }
});

/* ── PDFs de las facturas (29-sep) ──
   Se suben en tanda desde Facturar → "Subir PDFs": el navegador lee cada PDF,
   lo concilia por número (nombre del archivo o texto de adentro) y controla
   CUIT, total y CAE. Acá solo se guarda, en el bucket privado facturas-venta
   de la base del bot, con nombre fijo por factura (si se vuelve a subir, se
   reemplaza). */
const BUCKET_VENTAS = 'facturas-venta';
async function bajarPdfVenta(ruta) {
  const { data, error } = await supabase.storage.from(BUCKET_VENTAS).download(ruta);
  if (error || !data) { const e = new Error('No encontré el PDF guardado: ' + ((error && error.message) || '')); e.status = 404; throw e; }
  return Buffer.from(await data.arrayBuffer());
}
router.post('/api/facturacion/items/:id/pdf-adjunto', auth, async (req, res) => {
  try {
    const b = req.body || {};
    const { data: it } = await supabase.from('fact_items').select('id, estado, tipo_comprobante, numero_comprobante').eq('id', req.params.id).single();
    if (!it || !it.numero_comprobante) return res.status(404).json({ error: 'Esa factura todavía no tiene número' });
    if (!['generada', 'cae', 'enviada'].includes(it.estado)) return res.status(409).json({ error: 'Solo se adjunta a facturas que ya están en Flexxus' });
    const buf = Buffer.from(String(b.data || ''), 'base64');
    if (buf.length < 500 || buf.slice(0, 4).toString() !== '%PDF') return res.status(400).json({ error: 'El archivo no es un PDF' });
    if (buf.length > 8 * 1024 * 1024) return res.status(400).json({ error: 'El PDF pesa más de 8 MB' });
    const ruta = `${it.tipo_comprobante}-${it.numero_comprobante}.pdf`;
    const { error } = await supabase.storage.from(BUCKET_VENTAS).upload(ruta, buf, { contentType: 'application/pdf', upsert: true });
    if (error) throw new Error('No pude guardar el PDF: ' + error.message + (/bucket/i.test(error.message) ? ' (¿corriste el SQL 14?)' : ''));
    const upd = { pdf_ruta: ruta, pdf_nombre: String(b.nombre || ruta).slice(0, 200), pdf_subido_at: new Date().toISOString(), updated_at: new Date().toISOString() };
    await supabase.from('fact_items').update(upd).eq('id', it.id);
    res.json({ ok: true, ...upd });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});
router.delete('/api/facturacion/items/:id/pdf-adjunto', auth, async (req, res) => {
  try {
    const { data: it } = await supabase.from('fact_items').select('id, estado, pdf_ruta').eq('id', req.params.id).single();
    if (!it) return res.status(404).json({ error: 'No encontré la factura' });
    if (it.estado === 'enviada') return res.status(409).json({ error: 'Ya se envió con ese PDF' });
    if (it.pdf_ruta) await supabase.storage.from(BUCKET_VENTAS).remove([it.pdf_ruta]).catch(() => {});
    await supabase.from('fact_items').update({ pdf_ruta: null, pdf_nombre: null, pdf_subido_at: null }).eq('id', it.id);
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

/* ── Enviar por mail (29-sep): lo manda el PANEL con el PDF adjunto ──
   Sin PDF subido no se envía (decisión: bloquear). */
async function enviarItem(it, email, cc) {
  const FM = require('./facturacion_mail');
  if (!it || !['cae', 'enviada'].includes(it.estado)) throw new Error('La factura no tiene CAE todavía');
  if (!it.pdf_ruta) throw new Error('Falta el PDF: subilo con "Subir PDFs" antes de enviar');
  const para = String(email || '').split(/[,;\s]+/).filter(Boolean);
  if (!para.length || !para.every(m => /^\S+@\S+\.\S+$/.test(m))) throw new Error('Falta un email válido');
  const copia = String(cc || '').split(/[,;\s]+/).filter(Boolean);
  const pdf = await bajarPdfVenta(it.pdf_ruta);
  const extra = await datosMail(it);
  // Control (30-sep): no mandar una factura cuyo número en Flexxus ya es de otro cliente.
  if (extra._flx) {
    let cod = (it.fact_clientes || {}).codigo_cliente;
    if (!cod) { const { data } = await supabase.from('fact_clientes').select('codigo_cliente').eq('id', it.cliente_id).single(); cod = data && data.codigo_cliente; }
    const mal = verificarEnFlexxus({ ...it, fact_clientes: { codigo_cliente: cod } }, extra._flx);
    if (mal) throw new Error('No se envió: ' + mal + '. Revisala en el panel.');
  }
  await FM.enviarFactura({ it: { ...it, ...extra }, cliente: extra.cliente, para: para.join(','), cc: copia.join(',') || null, pdf, nombrePdf: it.pdf_nombre });
  const destino = [...para, ...copia].join(',');
  await supabase.from('fact_items').update({ estado: 'enviada', email_enviado: destino, enviado_at: new Date().toISOString(),
    error: null, updated_at: new Date().toISOString() }).eq('id', it.id);
}
/* Lo que el mail muestra además de la factura (mockup_email_factura_v2):
   mes, concepto, y de Flexxus el vencimiento y la condición de venta (una
   lectura; si falla, el mail sale igual sin esos dos datos). */
async function datosMail(it) {
  const { data } = await supabase.from('fact_items').select('fact_clientes(nombre), fact_conceptos(nombre), fact_lotes(periodo, fecha_comprobante)').eq('id', it.id).single();
  const d = data || {};
  const o = { cliente: d.fact_clientes || it.fact_clientes || {}, _concepto: (d.fact_conceptos || {}).nombre,
    _periodo: (d.fact_lotes || {}).periodo, _fecha: (d.fact_lotes || {}).fecha_comprobante };
  try {
    const r = await require('./flexxus').leerFacturaVenta(it.tipo_comprobante, it.numero_comprobante);
    const f = (r && r.data) || r || {};
    if (f.numerocomprobante) o._flx = f;
    if (f.fechavencimiento) o._vence = String(f.fechavencimiento).slice(0, 10);
    if (f.multiplazo && f.multiplazo.descripcion) o._condicion = 'Cuenta corriente · ' + String(f.multiplazo.descripcion).replace(/^cta\.?\s*cte\.?\s*/i, '').trim();
  } catch (e) { /* sin vencimiento: el mail sale igual */ }
  return o;
}
async function enviarLista(lista, loteId) {
  let hechas = 0, fallaron = 0; const errores = [];
  for (const x of lista) {
    let q = supabase.from('fact_items').select('*, fact_clientes(nombre), fact_lotes(fecha_comprobante)').eq('id', x.id);
    if (loteId) q = q.eq('lote_id', loteId);
    const { data: it } = await q.single();
    try {
      await enviarItem(it, x.email, x.cc);
      if (x.guardar) await supabase.from('fact_clientes').update({ email: String(x.email || '').trim(), email_cc: String(x.cc || '').trim() || null }).eq('id', it.cliente_id);
      hechas++;
    } catch (e) {
      fallaron++; errores.push(String(e.message));
      if (it) await supabase.from('fact_items').update({ error: String(e.message).slice(0, 500) }).eq('id', it.id);
      if (e.status === 503) break;                       // correo sin configurar: no seguir probando
    }
  }
  return { hechas, fallaron, errores };
}
router.get('/api/facturacion/mail/estado', auth, (req, res) => {
  res.json({ configurado: require('./facturacion_mail').configurado(), casilla: process.env.SMTP_USER || null });
});
router.post('/api/facturacion/mail/prueba', auth, async (req, res) => {
  try {
    const para = String((req.body || {}).email || '').trim();
    if (!/^\S+@\S+\.\S+$/.test(para)) return res.status(400).json({ error: 'Poné un email válido' });
    const { data: it } = await supabase.from('fact_items').select('*, fact_clientes(nombre), fact_lotes(fecha_comprobante)')
      .not('pdf_ruta', 'is', null).order('pdf_subido_at', { ascending: false }).limit(1).single();
    if (!it) return res.status(404).json({ error: 'Subí al menos un PDF para probar el mail' });
    const pdf = await bajarPdfVenta(it.pdf_ruta);
    const extra = await datosMail(it);
    await require('./facturacion_mail').enviarFactura({ it: { ...it, ...extra }, cliente: extra.cliente, para, pdf, nombrePdf: it.pdf_nombre });
    res.json({ ok: true });
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

// El PDF para verlo o descargarlo.
router.get('/api/facturacion/items/:id/pdf', auth, async (req, res) => {
  try {
    const { data: it } = await supabase.from('fact_items').select('tipo_comprobante, numero_comprobante, pdf_ruta, pdf_nombre').eq('id', req.params.id).single();
    if (!it || !it.numero_comprobante) return res.status(404).json({ error: 'Esa factura todavía no está en Flexxus' });
    // El PDF subido y conciliado (29-sep) manda; si no hay, el de Flexxus.
    if (it.pdf_ruta) {
      const buf = await bajarPdfVenta(it.pdf_ruta);
      res.set('Content-Type', 'application/pdf');
      res.set('Content-Disposition', `inline; filename="${String(it.pdf_nombre || 'factura.pdf').replace(/"/g, '')}"`);
      return res.send(buf);
    }
    const { pdfFacturaVenta } = require('./flexxus');
    const r = await pdfFacturaVenta(it.tipo_comprobante, it.numero_comprobante);
    if (r.pdf) { res.set('Content-Type', r.contentType); res.set('Content-Disposition', `inline; filename="${it.tipo_comprobante}-${it.numero_comprobante}.pdf"`); return res.send(r.pdf); }
    res.json(r.json);
  } catch (err) { res.status(err.status || 500).json({ error: err.message }); }
});

module.exports = router;
module.exports.pedirStockObjetivos = pedirStockObjetivos;
