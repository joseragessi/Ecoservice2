require('dotenv').config();

const cambios = require('./cambios');
const compression = require('compression');
const express  = require('express');
const twilio   = require('twilio');

const { procesarMensaje, enConversacion } = require('./conversacion');

const {
  procesarComprobante,
  tieneSesionActiva: tieneSesionCombustible,
  continuarConversacion
} = require('./combustible');

const {
  esPedidoDeOrden,
  procesarOrdenFoto
} = require('./ordenes_bot');

const {
  iniciarInsumos,
  tieneSesionActiva: tieneSesionInsumos,
  continuarInsumos,
  adjuntarFotoInsumos
} = require('./insumos');

const {
  iniciarStock,
  tieneSesionActiva: tieneSesionStock,
  continuarStock,
  tienePedidoPendiente,
  _esListadoCompleto: esListadoCompletoStock
} = require('./stock');

const {
  procesarFactura
} = require('./facturas_bot');

const {
  iniciarViajes,
  continuarViajes,
  tieneSesionViajes
} = require('./viajes');

const {
  iniciarEstaciones,
  continuarEstaciones,
  tieneSesionEstaciones
} = require('./estaciones');

const panelApi = require('./panel_api');

const {
  router: appApi
} = require('./app_api');


// ============================================================
// NUEVO — COST INTELLIGENCE
// ============================================================

const costIntelligenceApi =
  require('./cost_intelligence_api');


const control = require('./control');

const {
  notificarCapataz
} = require('./notificar');

const seg = require('./seguridad');


// ============================================================
// EXPRESS
// ============================================================

const app = express();


// gzip en todo: /api/reparaciones pasa de 249 KB a ~40 KB,
// y el panel.js de 663 KB a 175 KB.
// Es lo que más se nota con conexión de celular.
app.use(compression());


// ── Caché de lecturas del lado del SERVIDOR ──────────────────
// El panel ya cachea del lado del navegador, pero eso sirve para UN usuario.
// Acá son varios a la vez (José, Sole, Leila, Owen) y todos piden lo mismo:
// sin esto, cada uno dispara su propia consulta a Supabase.
//
// Además, el 304 que devolvía Express NO ahorraba trabajo: la consulta a
// Supabase se ejecutaba igual y recién al final se comparaba el ETag. Solo
// se ahorraba el transporte, que no era el problema (0.1 kB tardando 900 ms).
//
// 20 segundos: suficiente para que varios usuarios compartan la respuesta,
// corto para que un cambio de otro se vea casi enseguida. Cualquier escritura
// borra la caché entera, así que un cambio propio nunca se demora.
const _cacheGet = new Map();          // clave -> {t, status, body}
const CACHE_GET_MS = 20 * 1000;
// Lo que NO se puede cachear ni 20 segundos:
//  · cambios / panel-version: son el aviso de que algo cambió.
//  · login.
//  · flexxus/estado: el estado de la conexión al ERP.
//  · flexxus-estado de una factura: es el "¿ya terminó?" que el panel
//    pregunta cada pocos segundos mientras se imputa. Cacheado, la pantalla
//    se quedaría quieta aunque Flexxus ya hubiera respondido.
//  · Lo mismo con la cola de imputación y el estado de las órdenes.
// COMPRAS Y FLEXXUS QUEDAN AFUERA, ENTERO (decisión de José, 12-sep): el
// módulo funciona en producción con la integración contable y no se toca por
// ganar unos segundos. Imputar una factura mal es un problema de otra escala.
// Tampoco: el aviso de cambios, la versión del panel y el login.
const NO_CACHEAR = /^\/api\/(compras|flexxus|facturacion|cambios|panel-version|login)/;

app.use((req, res, next) => {
  if (!req.path.startsWith('/api/')) return next();

  // Cualquier escritura vacía la caché: nadie ve un dato viejo después de
  // un cambio, ni siquiera otro usuario.
  if (req.method !== 'GET') { _cacheGet.clear(); return next(); }
  if (NO_CACHEAR.test(req.path)) return next();

  // La clave incluye el usuario: hay endpoints que responden distinto según
  // los permisos, y mezclarlos sería un agujero de seguridad.
  const auth = req.headers.authorization || '';
  const clave = auth.slice(-24) + '|' + req.originalUrl;

  const hit = _cacheGet.get(clave);
  if (hit && Date.now() - hit.t < CACHE_GET_MS) {
    res.set('X-Cache', 'HIT');
    return res.status(hit.status).json(hit.body);
  }

  // Se intercepta res.json para guardar lo que se responde.
  const orig = res.json.bind(res);
  res.json = (body) => {
    // Solo se cachean las respuestas OK: un error no se repite a los demás.
    if (res.statusCode === 200) {
      _cacheGet.set(clave, { t: Date.now(), status: 200, body });
      // Tope de entradas, para que la memoria no crezca sin control.
      if (_cacheGet.size > 400) {
        const viejas = [..._cacheGet.entries()].sort((a, b) => a[1].t - b[1].t).slice(0, 150);
        viejas.forEach(([k]) => _cacheGet.delete(k));
      }
    }
    res.set('X-Cache', 'MISS');
    return orig(body);
  };
  next();
});


// Registro de cambios por módulo:
// cada escritura marca su módulo para que
// el panel se entere sin recargar cada tanto.
// Va antes de las rutas.
app.use(
  cambios.registrarCambios
);


app.use(
  express.urlencoded({
    extended: false,
    limit: '25mb'
  })
);


app.use(
  express.json({
    limit: '25mb'
  })
);


app.use(
  seg.headersSeguridad
);


// ============================================================
// PANEL DE GESTIÓN
// ============================================================

// PWA del taller y pañol
// /app + /api/app/*
app.use(
  '/',
  appApi
);


// ============================================================
// COST INTELLIGENCE
//
// NUEVO
//
// Endpoints:
//
// /api/cost-intelligence/health
// /api/cost-intelligence/ejecutar
// /api/cost-intelligence/snapshot
// /api/cost-intelligence/baselines
// /api/cost-intelligence/detectar-anomalias
// /api/cost-intelligence/resumen
// /api/cost-intelligence/snapshots
// /api/cost-intelligence/anomalias
//
// ============================================================

app.use(
  '/api/cost-intelligence',
  costIntelligenceApi
);


// Panel administrativo existente
app.use(
  '/',
  panelApi
);


// ============================================================
// TWILIO
// ============================================================

const twilioClient = twilio(
  process.env.TWILIO_ACCOUNT_SID,
  process.env.TWILIO_AUTH_TOKEN
);


// Número dedicado a facturas de proveedor
// formato: whatsapp:+549...
const NUMERO_PROVEEDORES =
  process.env.TWILIO_NUMERO_PROVEEDORES;


// Disparador de pedidos de insumos:
// el capataz arranca con
// "insumos" o "pedido".
const RE_INSUMOS =
  /^(insumos|pedido)\b[\s:,\-]*/i;


// Disparador de stock de maquinaria:
// el capataz arranca con "stock".
const RE_STOCK =
  /^stock\b[\s:,\-]*/i;


const RE_VIAJES =
  /^(viaje|viajes|bateas?|odometro|od[oó]metro)\b[\s:,\-]*/i;


// ============================================================
// DETECCIÓN LISTADOS DE STOCK
// ============================================================

// ¿El texto parece un LISTADO de stock
// (equipos + números) y no un saludo?

const SALUDOS =
  /^(hola|holaa+|buenas|buen d[ií]a|buenos d[ií]as|buenas tardes|buenas noches|hey|ola|q onda|que onda|menu|men[uú]|gracias|ok|dale|listo|si|s[ií]|no|test|prueba)\b/i;

// Lo que es CLARAMENTE pedir el menú. Más chico que SALUDOS a propósito:
// "sí", "ok" y "dale" son respuestas (por ejemplo, al pedido de stock) y no
// pueden mandarse al menú.
//
// 14-sep (lunes): el recordatorio de stock sale a TODOS a las 8, así que
// todos tienen pedido pendiente, y cualquier "hola" caía en el listado de
// stock en vez del menú. José escribió al bot y recibió las 52 máquinas del
// depósito. Ahora un saludo va siempre al menú, y el menú avisa que hay
// stock pendiente.
const PIDE_MENU =
  /^(hola|holaa+|buenas|buen d[ií]a|buenos d[ií]as|buenas tardes|buenas noches|hey|ola|q onda|que onda|menu|men[uú]|inicio|volver)\s*[!.]*$/i;


const RE_EQUIPO =
  /motoguada|guadaña|motosierra|extensible|soplad|tractor|giro cero|plana|toyota|camioneta|cami[oó]n|atego|hidrogr[uú]a|hidro gr[uú]a|carro|remolque|m[aá]quina|maquina|unidad/i;


function pareceListadoStock(
  texto
) {

  const t =
    (texto || '')
      .trim();


  if (
    !t ||
    t.length < 3
  ) {

    return false;
  }


  // Un saludo/comando corto
  // NUNCA es un listado.
  if (
    SALUDOS.test(t) &&
    t.length < 25
  ) {

    return false;
  }


  // Parece listado si menciona un tipo de equipo,
  // o si tiene números de máquina.
  const mencionaEquipo =
    RE_EQUIPO.test(t);


  const tieneNumeros =
    /n[°º]\s*\d+|nro\.?\s*\d+|\b\d+\b.*\b\d+\b/i
      .test(t);


  return (
    mencionaEquipo ||
    tieneNumeros
  );
}


// ============================================================
// WEBHOOK TWILIO WHATSAPP
// ============================================================

// Respuesta al webhook que NO genera ningún mensaje.
function responderVacio(res) {
  res.status(200).type('text/xml').send('<?xml version="1.0" encoding="UTF-8"?><Response></Response>');
}

app.post(
  '/webhook',
  async (req, res) => {

    // Firma de Twilio:
    // rechaza requests que no vengan
    // realmente de Twilio.
    if (
      !seg.validarTwilio(req)
    ) {

      console.warn(
        '[seguridad] webhook rechazado: firma de Twilio inválida'
      );

      return res.sendStatus(
        403
      );
    }


    const telefono =
      req.body.From;


    const paraNumero =
      req.body.To;


    const mensaje =
      req.body.Body || '';


    const numMedia =
      parseInt(
        req.body.NumMedia || '0',
        10
      );


    // Ubicación compartida desde WhatsApp.
    const ubicacion =
      (
        req.body.Latitude &&
        req.body.Longitude
      )
        ? {
            lat:
              req.body.Latitude,

            lng:
              req.body.Longitude,

            etiqueta:
              req.body.Label ||
              req.body.Address ||
              ''
          }
        : null;


    const esProveedores =
      NUMERO_PROVEEDORES &&
      paraNumero ===
        NUMERO_PROVEEDORES;


    // Kill switch
    if (
      !(await control.estaOperativo())
    ) {

      console.warn(
        '[control] bot bloqueado (PIN vencido) — mensaje ignorado de',
        telefono
      );


      // 200 para que Twilio no reintente. TwiML vacío: con sendStatus(200)
      // el cuerpo era "OK" y Twilio lo mandaba como mensaje (19-nov).
      return responderVacio(res);
    }


    console.log(

      `[IN] ${telefono} -> ${paraNumero} ` +

      `${esProveedores
        ? '(proveedores)'
        : '(capataces)'}: ` +

      `${numMedia > 0
        ? `[${numMedia} archivo(s)]`
        : mensaje}`

    );


    // Twilio espera 200 como máximo 15 segundos.
    // Respondemos inmediatamente, con TwiML VACÍO (19-nov): sendStatus(200)
    // devolvía el texto "OK" y Twilio lo mandaba como mensaje de WhatsApp a
    // cada persona, por cada mensaje que escribía. 1.537 "OK" en 18 días de
    // noviembre = 31% de los mensajes y 42% del gasto de Twilio.
    responderVacio(res);


    try {

      let respuesta;


      // ======================================================
      // FACTURAS PROVEEDOR
      // ======================================================

      if (
        esProveedores
      ) {

        if (
          numMedia > 0
        ) {

          respuesta =
            await procesarFactura(

              telefono,

              req.body.MediaUrl0,

              req.body.MediaContentType0

            );

        } else {

          respuesta =
            'Hola 👋 Mandá la *factura* como foto o PDF y la registramos automáticamente.';
        }


      } else {


        // ====================================================
        // CAPATACES
        // ====================================================

        if (
          numMedia > 0
        ) {


          // Foto con "oc ..."
          // de alguien de Compras.
          if (
            esPedidoDeOrden(
              mensaje
            )
          ) {

            respuesta =
              await procesarOrdenFoto(

                telefono,

                req.body.MediaUrl0,

                req.body.MediaContentType0,

                mensaje

              );
          }


          // Foto para un pedido de INSUMOS (12-dic): si el capataz está
          // armando un pedido, o lo confirmó hace menos de 5 minutos, la foto
          // es de lo que necesita y se adjunta al pedido. Si no aplica,
          // devuelve null y sigue lo de siempre (remito de combustible).
          if (
            !respuesta
          ) {

            const medias = [];

            for (let i = 0; i < numMedia; i++) {
              medias.push({
                url: req.body['MediaUrl' + i],
                tipo: req.body['MediaContentType' + i]
              });
            }

            respuesta =
              await adjuntarFotoInsumos(
                telefono,
                medias,
                mensaje
              );
          }


          // Si no fue OC,
          // procesa combustible.
          if (
            !respuesta
          ) {

            respuesta =
              await procesarComprobante(

                telefono,

                req.body.MediaUrl0,

                req.body.MediaContentType0

              );
          }


        } else if (
          await tieneSesionCombustible(
            telefono
          )
        ) {


          respuesta =
            await continuarConversacion(

              telefono,

              mensaje

            );


        } else if (
          await tieneSesionInsumos(
            telefono
          )
        ) {


          respuesta =
            await continuarInsumos(

              telefono,

              mensaje

            );


        } else if (
          await tieneSesionStock(
            telefono
          )
        ) {


          respuesta =
            await continuarStock(

              telefono,

              mensaje

            );


          // El capataz escribió
          // menu/salir estando en stock.
          if (
            respuesta &&
            respuesta.__derivar ===
              'menu'
          ) {

            respuesta =
              await procesarMensaje(

                telefono,

                mensaje

              );
          }


        } else if (
          await tieneSesionEstaciones(
            telefono
          )
        ) {


          respuesta =
            await continuarEstaciones(

              telefono,

              mensaje,

              ubicacion

            );


          if (
            respuesta &&
            respuesta.__derivar ===
              'menu'
          ) {

            respuesta =
              await procesarMensaje(

                telefono,

                mensaje

              );
          }


        } else if (
          await tieneSesionViajes(
            telefono
          )
        ) {


          respuesta =
            await continuarViajes(

              telefono,

              mensaje

            );


        } else if (
          RE_VIAJES.test(
            mensaje.trim()
          )
        ) {


          const resto =
            mensaje
              .trim()
              .replace(
                RE_VIAJES,
                ''
              );


          respuesta =
            await iniciarViajes(

              telefono,

              resto

            );


        } else if (
          RE_INSUMOS.test(
            mensaje.trim()
          )
        ) {


          const resto =
            mensaje
              .trim()
              .replace(
                RE_INSUMOS,
                ''
              );


          respuesta =
            await iniciarInsumos(

              telefono,

              resto

            );


        } else if (
          RE_STOCK.test(
            mensaje.trim()
          )
        ) {


          const resto =
            mensaje
              .trim()
              .replace(
                RE_STOCK,
                ''
              );


          respuesta =
            await iniciarStock(

              telefono,

              resto

            );


        } else if (

          // ⚠️ El pedido de stock NO le roba los mensajes a una conversación
          // ya abierta. Las demás sesiones (combustible, insumos, stock,
          // estaciones, viajes) se chequean más arriba; la de REPARACIONES
          // faltaba, y por eso se la comía este bloque.
          //
          // 11-sep: Claudio eligió "1" (combustible) y cayó en stock.
          // 12-sep: Agustín estaba reportando una reparación, eligió el
          //   equipo "10" de la lista de tipos —que tiene 13— y cayó en
          //   stock otra vez. El parche anterior solo cubría del 1 al 6.
          //
          // Por eso ahora no se mira el texto sino el ESTADO: si el capataz
          // está adentro de algo, ese algo manda. Cualquier número de
          // cualquier submenú queda cubierto, no solo el 1-6.
          !enConversacion(telefono, mensaje)

          &&

          // Un saludo o "menu" va siempre al menú, aunque haya stock pendiente.
          !PIDE_MENU.test(mensaje.trim())

          &&

          await tienePedidoPendiente(
            telefono
          )

        ) {

          // Se le pidió el stock y todavía no contestó. La plantilla de
          // WhatsApp no puede llevar el listado adentro, así que la respuesta
          // —sea la que sea— es lo que abre la ventana: acá se le manda el
          // listado para confirmar.
          //
          // Solo se procesa como listado si es COMPLETO (5+ renglones o texto
          // largo). Con `pareceListadoStock` —criterio más flojo— un reporte
          // como "se rompió la motoguadaña 12" pisaba el censo del objetivo:
          // así se perdió el censo de UCC el 04-sep.

          const t = mensaje.trim();

          respuesta =
            await iniciarStock(

              telefono,

              esListadoCompletoStock(t) ? t : ''

            );


        } else {


          // ==================================================
          // MENÚ PRINCIPAL / INCIDENCIAS
          // ==================================================

          respuesta =
            await procesarMensaje(

              telefono,

              mensaje

            );

          // Si llegó al menú con un pedido de stock pendiente, se le avisa al
          // pie: antes ese pedido se lo llevaba directo al listado y el capataz
          // no podía hacer otra cosa (14-sep).
          if (
            typeof respuesta === 'string' &&
            /Respondé con el número/.test(respuesta) &&
            await tienePedidoPendiente(telefono)
          ) {
            respuesta += '\n\n📋 _Tenés pendiente informar tu stock de máquinas: elegí *4*, o mandame el listado directo._';
          }


          // Si eligió insumos
          if (
            respuesta &&
            respuesta.__derivar ===
              'insumos'
          ) {


            respuesta =
              await iniciarInsumos(

                telefono,

                ''

              );


          // Si eligió stock
          } else if (
            respuesta &&
            respuesta.__derivar ===
              'stock'
          ) {


            respuesta =
              await iniciarStock(

                telefono,

                ''

              );


          // Si eligió viajes
          } else if (
            respuesta &&
            respuesta.__derivar ===
              'viajes'
          ) {


            respuesta =
              await iniciarViajes(

                telefono,

                ''

              );


          // Si eligió estaciones
          } else if (
            respuesta &&
            respuesta.__derivar ===
              'estaciones'
          ) {


            respuesta =
              await iniciarEstaciones(

                telefono,

                null

              );


            if (
              ubicacion
            ) {

              respuesta =
                await continuarEstaciones(

                  telefono,

                  '',

                  ubicacion

                );
            }
          }
        }
      }


      console.log(

        `[OUT] ${telefono}: ` +

        `${(respuesta || '')
          .slice(
            0,
            80
          )}...`

      );


      // WhatsApp corta en 4.096 caracteres.
      for (
        const parte of
        partirMensaje(
          respuesta
        )
      ) {


        await twilioClient
          .messages
          .create({

            from:
              paraNumero ||
              process.env
                .TWILIO_WHATSAPP_NUMBER,

            to:
              telefono,

            body:
              parte

          });
      }


    } catch (err) {

      // El 200 ya se mandó:
      // Twilio no reintenta.
      console.error(
        'Error en webhook:',
        err
      );

    }
  }
);


// ============================================================
// PARTIR MENSAJE WHATSAPP
// ============================================================

function partirMensaje(
  texto,
  max
) {

  const M =
    max || 3500;


  const t =
    String(
      texto || ''
    );


  if (
    t.length <= M
  ) {

    return [
      t
    ];
  }


  const partes = [];

  let resto =
    t;


  while (
    resto.length > M
  ) {

    let corte =
      resto.lastIndexOf(
        '\n',
        M
      );


    if (
      corte < M * 0.5
    ) {

      corte =
        M;
    }


    partes.push(

      resto
        .slice(
          0,
          corte
        )
        .trimEnd()

    );


    resto =
      resto
        .slice(
          corte
        )
        .trimStart();
  }


  if (
    resto
  ) {

    partes.push(
      resto
    );
  }


  return partes.map(

    (p, i) =>

      partes.length > 1

        ? `${p}\n_(${i + 1}/${partes.length})_`

        : p

  );
}


// ============================================================
// HEALTH
// ============================================================

app.get(
  '/health',
  (req, res) => {

    res.json({

      status:
        'ok',

      timestamp:
        new Date()
          .toISOString()

    });
  }
);


// ============================================================
// SERVIDOR
// ============================================================

const PORT =
  process.env.PORT ||
  3000;


app.listen(
  PORT,
  () => {

    console.log(
      `EcoService Bot corriendo en puerto ${PORT}`
    );

    console.log(
      '[cost-intelligence] módulo conectado'
    );
  }
);


// ============================================================
// KILL SWITCH
// ============================================================

// Tu número para el aviso de renovación.
// Formato:
// 549351... sin whatsapp:
const ADMIN_TEL =
  process.env.SYSTEM_ADMIN_TEL;


async function chequearControl() {

  try {

    const st =
      await control.estado(
        true
      );


    if (
      !st.activo
    ) {

      return;
    }


    if (
      st.bloqueado
    ) {

      console.warn(
        '[control] ⛔ SISTEMA BLOQUEADO — PIN vencido. Renová SYSTEM_PIN en Railway.'
      );

    } else {

      console.log(
        `[control] PIN vigente — faltan ${st.dias_restantes} día(s) para el vencimiento.`
      );

    }


    // Aviso por WhatsApp
    // una vez por día.
    if (

      ADMIN_TEL

      &&

      await control.debeAvisar()

    ) {


      const ok =
        await notificarCapataz(

          ADMIN_TEL,

          `⚠️ *EcoService — renovación de PIN*\n\n` +

          `Faltan *${st.dias_restantes} día(s)* para que el sistema se bloquee.\n\n` +

          `Renová el PIN cambiando la variable *SYSTEM_PIN* en Railway por un valor nuevo y redeployá. ` +

          `Si no lo hacés, el bot y el panel dejan de funcionar.`

        );


      if (
        ok
      ) {

        await control
          .marcarAvisoEnviado();
      }
    }


  } catch (e) {

    console.error(
      '[control] error en chequeo:',
      e.message || e
    );

  }
}


// ============================================================
// ALERTA 48HS CIRCUITO REPUESTOS
// ============================================================

// Pedidos que llevan más de
// 48hs HÁBILES sin cambio de estado.

function horasHabilesDesde(
  iso
) {

  let desde =
    new Date(
      iso
    ).getTime();


  const ahora =
    Date.now();


  if (
    !(desde > 0) ||
    desde >= ahora
  ) {

    return 0;
  }


  let horas =
    0;


  const paso =
    60 * 60 * 1000;


  for (
    let t = desde;
    t < ahora;
    t += paso
  ) {


    const dia =
      new Date(t)
        .getUTCDay();


    if (
      dia !== 0 &&
      dia !== 6
    ) {

      horas++;
    }
  }


  return horas;
}


async function chequearRepuestos48() {

  try {

    const supabase =
      require('./supabase');


    const {
      data: pends
    } =
      await supabase
        .from(
          'repuestos_taller'
        )
        .select(
          'id, estado, estado_desde, created_at, alerta_48_enviada, items, incidencias(numero_unidad, tipo_equipo)'
        )
        .in(
          'estado',
          [
            'pedido',
            'en_cotizacion',
            'cotizado'
          ]
        );


    const vencidos =
      (pends || [])
        .filter(
          p => {

            const desde =
              p.estado_desde ||
              p.created_at;


            if (

              !desde

              ||

              horasHabilesDesde(
                desde
              ) < 48

            ) {

              return false;
            }


            return !(

              p.alerta_48_enviada

              &&

              new Date(
                p.alerta_48_enviada
              ) >=
              new Date(
                desde
              )

            );
          }
        );


    if (
      !vencidos.length
    ) {

      return;
    }


    const lineas =
      vencidos
        .slice(
          0,
          8
        )
        .map(
          p => {

            const inc =
              p.incidencias ||
              {};


            const it =
              (p.items || [])[0] ||
              {};


            return (
              `• ${it.descripcion || 'Repuesto'} — ` +
              `${inc.tipo_equipo || ''} ` +
              `${inc.numero_unidad || ''} · ` +
              `${p.estado.replace('_', ' ')}`
            );
          }
        )
        .join(
          '\n'
        );


    const texto =

      `⏰ *Repuestos sin movimiento (48hs hábiles)*\n` +

      `${lineas}` +

      `${vencidos.length > 8
        ? `\n…y ${vencidos.length - 8} más`
        : ''}` +

      `\n\nRevisá la cola en la app / panel.`;


    const tels =
      String(
        process.env
          .ALERTA_REPUESTOS_TELEFONOS ||
        ''
      )
        .split(',')
        .map(
          t =>
            t.trim()
        )
        .filter(
          Boolean
        );


    if (
      tels.length
    ) {

      const {
        notificarCapataz
      } =
        require('./notificar');


      for (
        const t of tels
      ) {

        await notificarCapataz(
          t,
          texto
        );
      }


    } else {


      console.log(
        '[repuestos48] ' +
        vencidos.length +
        ' pedidos vencidos ' +
        '(sin ALERTA_REPUESTOS_TELEFONOS, solo log)'
      );
    }


    const ahora =
      new Date()
        .toISOString();


    for (
      const p of vencidos
    ) {

      await supabase
        .from(
          'repuestos_taller'
        )
        .update({
          alerta_48_enviada:
            ahora
        })
        .eq(
          'id',
          p.id
        );
    }


  } catch (e) {

    console.error(
      '[repuestos48] error:',
      e.message || e
    );
  }
}


// Al arrancar
setTimeout(
  chequearRepuestos48,
  90 * 1000
);


// Cada hora
setInterval(
  chequearRepuestos48,
  60 * 60 * 1000
);


// ============================================================
// RECORDATORIO AUTOMÁTICO STOCK
// ============================================================

// Depósito cada 15 días,
// privado 1 vez al mes,
// a las 8 de la mañana
// y solo en días hábiles.

const {
  chequearRecordatoriosStock
} =
  require(
    './stock_recordatorio'
  );


const {
  pedirStockObjetivos
} =
  require(
    './panel_api'
  );


function correrRecordatoriosStock() {

  if (
    typeof pedirStockObjetivos !==
    'function'
  ) {

    console.error(
      '[stock-auto] pedirStockObjetivos no está disponible'
    );

    return;
  }


  chequearRecordatoriosStock(
    pedirStockObjetivos
  );
}


// 3 minutos tras arrancar
setTimeout(
  correrRecordatoriosStock,
  3 * 60 * 1000
);


// Cada hora
setInterval(
  correrRecordatoriosStock,
  60 * 60 * 1000
);


// ============================================================
// CONTROL
// ============================================================

chequearControl();


// Cada 6 horas
setInterval(
  chequearControl,
  6 * 60 * 60 * 1000
);
