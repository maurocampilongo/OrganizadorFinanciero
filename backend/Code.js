/**
 * =============================================================================
 * Organizador Financiero — backend (Google Apps Script, runtime V8)
 * =============================================================================
 *
 * API (POST con JSON en el body y Content-Type: text/plain para evitar el
 * preflight OPTIONS que Apps Script no responde):
 *
 *   { "action": "ping" }
 *     -> { ok: true, version }
 *
 *   { "action": "extract", "idToken", "image", "mimeType" }
 *     -> { ok: true, data: { fecha, concepto, monto, categoria, persona, documento }, warnings: [] }
 *     (documento = CUIT/CUIL/DNI del emisor, solo dígitos; '' si no se lee)
 *
 *   { "action": "meta", "idToken" }
 *     -> { ok: true, categories, people, comercios: [{ documento, nombre, categoria }] }
 *
 *   { "action": "saveComercio", "idToken", "documento", "nombre", "categoria" }
 *     -> { ok: true, documento, nombre, categoria, nuevo, comercios }
 *
 *   { "action": "deleteComercio", "idToken", "documento" }
 *     -> { ok: true, deleted, comercios }
 *
 *   { "action": "save", "idToken", "fecha", "concepto", "monto", "categoria", "persona", "compartido", "documento" }
 *     -> { ok: true, row, fecha, monto, comercio: { documento, nombre, categoria, nuevo } | null }
 *     -> { ok: false, error: "DUPLICATE", row }   si repite un gasto reciente (con "force": true se guarda igual)
 *
 *   { "action": "delete", "idToken", "row", "fecha", "concepto", "monto" }
 *     -> { ok: true, deleted: true }              borra solo si la fila coincide (Deshacer)
 *
 * Seguridad
 *  - La Web App se publica como ANYONE_ANONYMOUS (es la única forma de que un
 *    sitio estático pueda llamarla sin cookies) y TODA la autorización ocurre
 *    acá: se valida el idToken de Google contra oauth2.googleapis.com/tokeninfo.
 *  - Los secretos NO viven en este archivo: se leen de Script Properties, que
 *    tienen prioridad sobre el objeto CONFIG. Así el repo queda sin credenciales.
 *  - Los errores que ve el cliente son genéricos; el detalle solo va al log.
 *  - Todo texto que va a una celda se sanea para que no se convierta en fórmula.
 *
 * Utilidades para ejecutar desde el editor de Apps Script
 *  - setup()       crea/repasa la hoja y los formatos.
 *  - selfTest()    verifica configuración y planilla; selfTest(true) prueba Gemini.
 *  - auditSheet()  audita la planilla SIN mostrar importes ni conceptos.
 */

'use strict';

var VERSION = '1.18.0';

/**
 * Valores de referencia.
 * Los secretos reales van en: Configuración del proyecto > Propiedades del
 * script. Si existen ahí, SIEMPRE ganan sobre este objeto (ver setting_).
 */
var CONFIG = {
  AUTHORIZED_EMAIL: 'PEGAR_EMAIL_AUTORIZADO@gmail.com',
  GEMINI_API_KEY: 'PEGAR_API_KEY_DE_GEMINI',
  GOOGLE_CLIENT_ID: 'PEGAR_CLIENT_ID.apps.googleusercontent.com',
  SHEET_ID: '',

  GEMINI_MODEL: 'gemini-3.8-flash',
  GEMINI_MODEL_FALLBACK: 'gemini-3.7-flash',
  // Cadena de modelos: si uno está saturado (503) o retirado (404), sigue con el próximo.
  GEMINI_MODELS: ['gemini-flash-lite-latest', 'gemini-3.8-flash', 'gemini-3.7-flash'],
  GEMINI_MAX_OUTPUT_TOKENS: 8192,
  GEMINI_MAX_ATTEMPTS: 2,
  GEMINI_RETRY_MS: 800,
  SHEET_NAME: 'Gastos',
  // 'Compartido' va al final para no mover los datos existentes de la planilla.
  HEADERS: ['Fecha', 'Concepto', 'Monto', 'Categoría', 'Quién', 'Registrado', 'Compartido'],
  // Mapeo CUIT/CUIL/DNI -> nombre corto y categoría (se aprende al guardar).
  COMERCIOS_SHEET: 'Comercios',
  COMERCIOS_HEADERS: ['Documento', 'Nombre', 'Categoría', 'Registrado'],
  MAX_COMERCIOS: 500,
  // Categorías editables: la hoja manda; CONFIG.CATEGORIES es la semilla/fallback.
  CATEGORIAS_SHEET: 'Categorías',
  CATEGORIAS_HEADER: 'Categoría',
  MAX_CATEGORIAS: 40,
  MAX_CATEGORIA_CHARS: 30,

  // Avisos por mail (Gmail). MAIL_QUERY se puede pisar con una Propiedad del script.
  MAIL_LOOKBACK_DAYS: 7,
  MAIL_MAX_PER_RUN: 25,
  MAIL_SAMPLE_CHARS: 700,
  // Patrones de Gmail que sí son avisos de gasto. Se pueden pisar enteros con
  // la Propiedad del script MAIL_QUERY.
  MAIL_FILTROS: [
    'subject:"Movimiento Galicia"',
    'from:avisos@bbva.com.ar subject:transferencia',
    'from:avisos@bbva.com.ar subject:(consumo OR compra OR débito OR debito)',
    'from:pedidosya.com',
    'from:uber.com',
    'from:mercadopago.com',
    'from:rappi.com',
    'from:naranja.com',
    'from:brubank.com',
    'from:uala.com.ar',
    'from:cuenta-dni.com.ar'
  ],
  // Hoja donde se editan las fuentes (patrones de Gmail) sin tocar el código.
  FUENTES_SHEET: 'Fuentes',
  FUENTES_HEADERS: ['Patrón', 'Activo', 'Mails', 'Último', 'Notas'],
  PENDIENTES_SHEET: 'Pendientes',
  PENDIENTES_HEADERS: ['Fecha', 'Concepto', 'Monto', 'Categoría', 'Quién', 'Documento', 'Origen', 'MailId', 'Estado', 'Recibido'],
  MAIL_MAX_TEXTO: 4000,
  // Sólo para orientar el diagnóstico (no filtra: la IA decide qué es un gasto).
  MAIL_REMITENTES: [
    'uber', 'pedidosya', 'rappi', 'cabify', 'didi', 'mercadopago', 'mercado pago', 'mODO',
    'naranja', 'galicia', 'santander', 'bbva', 'macro', 'brubank', 'uala', 'nubank',
    'ciudad', 'supervielle', 'icbc', 'credicoop', 'patagonia', 'hsbc', 'frances',
    'hipotecario', 'banco', 'visa', 'mastercard', 'amex', 'tarjeta', 'personal pay', 'cuenta dni'
  ],
  MAIL_ASUNTOS: ['consumo', 'compra', 'débito', 'debito', 'pago', 'transferencia', 'operación', 'operacion', 'aviso de', 'resumen'],
  MIN_DOC_DIGITS: 7,
  MAX_DOC_DIGITS: 11,

  CATEGORIES: ['Supermercado', 'Servicios', 'Transporte', 'Salidas', 'Salud', 'Hogar', 'Otros'],
  PEOPLE: ['Mauro', 'Anto'],

  MAX_BODY_CHARS: 8 * 1024 * 1024,
  MAX_IMAGE_BASE64_CHARS: 6 * 1024 * 1024,
  MIN_IMAGE_BASE64_CHARS: 200,
  MAX_CONCEPTO_CHARS: 120,
  MAX_MONTO: 100000000,
  LOCK_TIMEOUT_MS: 20000,

  TOKENINFO_URL: 'https://oauth2.googleapis.com/tokeninfo',
  GEMINI_ENDPOINT: 'https://generativelanguage.googleapis.com/v1beta/models',
  ALLOWED_IMAGE_TYPES: ['image/jpeg', 'image/png', 'image/webp', 'image/heic', 'image/heif']
};

/* ============================================================================
 * 1. Configuración, secretos y respuestas
 * ========================================================================== */

/**
 * Resuelve un valor: Script Properties primero, CONFIG como fallback.
 * (Un valor commiteado nunca debe poder pisar el secreto real.)
 */
function setting_(key) {
  var fromProps = '';
  try {
    fromProps = String(PropertiesService.getScriptProperties().getProperty(key) || '').trim();
  } catch (err) {
    fromProps = '';
  }
  if (fromProps) return fromProps;

  var fallback = CONFIG[key];
  return fallback === undefined || fallback === null ? '' : String(fallback).trim();
}

function settingSource_(key) {
  var fromProps = '';
  try {
    fromProps = String(PropertiesService.getScriptProperties().getProperty(key) || '').trim();
  } catch (err) {
    fromProps = '';
  }
  if (fromProps) return 'properties';

  var fallback = CONFIG[key];
  if (fallback === undefined || fallback === null || String(fallback).trim() === '') return 'FALTA';
  if (isPlaceholder_(fallback)) return 'FALTA (placeholder en CONFIG)';
  return 'CONFIG (en el repo)';
}

/** Un placeholder del repo nunca debe usarse como credencial. */
function isPlaceholder_(value) {
  var v = String(value === null || value === undefined ? '' : value).trim();
  if (!v) return true;
  return /^(PEGAR_|TU_|<)/i.test(v);
}

function json_(payload) {
  return ContentService.createTextOutput(JSON.stringify(payload))
    .setMimeType(ContentService.MimeType.JSON);
}

function ok_(data) {
  var payload = { ok: true };
  Object.keys(data || {}).forEach(function (key) { payload[key] = data[key]; });
  return json_(payload);
}

/**
 * Error hacia el cliente: mensaje genérico + detalle solo en el log privado.
 * Nunca devolvemos mensajes de excepción, IDs de planilla ni URLs con la key.
 */
function fail_(code, publicMessage, privateDetail) {
  if (privateDetail) console.error('[' + code + '] ' + redact_(privateDetail));
  return json_({ ok: false, error: code, message: publicMessage });
}

/** Borra cualquier rastro de la API key en textos que van al log. */
function redact_(text) {
  var out = String(text === null || text === undefined ? '' : text);
  var key = setting_('GEMINI_API_KEY');
  if (key && key.length > 6) out = out.split(key).join('***');
  out = out.replace(/([?&]key=)[^&\s"']+/gi, '$1***');
  out = out.replace(/AIza[0-9A-Za-z_\-]{10,}/g, 'AIza***');
  return out.length > 2000 ? out.slice(0, 2000) + '…' : out;
}

function maskEmail_(email) {
  var parts = String(email || '').trim().split('@');
  if (parts.length !== 2 || !parts[0]) return '(sin email)';
  var user = parts[0];
  var shown = user.length <= 2
    ? user.charAt(0) + '***'
    : user.charAt(0) + '***' + user.charAt(user.length - 1);
  return shown + '@' + parts[1];
}

function maskSecret_(value) {
  var v = String(value || '');
  if (!v) return '(vacío)';
  if (v.length <= 8) return '***';
  return v.slice(0, 4) + '…' + v.slice(-4) + ' (' + v.length + ' caracteres)';
}

function maskId_(id) {
  var value = String(id || '');
  if (!value) return '(sin id)';
  if (value.length <= 12) return '***';
  return value.slice(0, 4) + '…' + value.slice(-4);
}

/* ============================================================================
 * 2. Fechas, montos y texto
 * ========================================================================== */

function scriptTimeZone_() {
  try {
    return Session.getScriptTimeZone() || 'America/Argentina/Buenos_Aires';
  } catch (err) {
    return 'America/Argentina/Buenos_Aires';
  }
}

function todayIso_() {
  return Utilities.formatDate(new Date(), scriptTimeZone_(), 'yyyy-MM-dd');
}

function timestamp_() {
  return Utilities.formatDate(new Date(), scriptTimeZone_(), 'yyyy-MM-dd HH:mm:ss');
}

/** Valida YYYY-MM-DD con fecha real (rechaza 2026-02-30) y un rango razonable. */
function isValidIsoDate_(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  var parts = value.split('-');
  var y = Number(parts[0]);
  var m = Number(parts[1]);
  var d = Number(parts[2]);
  if (!(y >= 1990 && y <= 2100) || !(m >= 1 && m <= 12) || !(d >= 1 && d <= 31)) return false;
  var probe = new Date(Date.UTC(y, m - 1, d));
  return probe.getUTCFullYear() === y && probe.getUTCMonth() === m - 1 && probe.getUTCDate() === d;
}

function round2_(n) {
  return Math.round((Number(n) + Number.EPSILON) * 100) / 100;
}

/**
 * Convierte "1.234,56", "$ 1234,5", "1,234.56" o 1500.5 a número.
 * Devuelve NaN cuando no hay un número razonable.
 */
function parseAmount_(value) {
  if (typeof value === 'number') return isFinite(value) ? round2_(value) : NaN;
  if (typeof value !== 'string') return NaN;

  var raw = value.replace(/[^\d.,\-]/g, '').trim();
  if (!raw) return NaN;
  var negative = raw.charAt(0) === '-';
  raw = raw.replace(/-/g, '');

  var lastComma = raw.lastIndexOf(',');
  var lastDot = raw.lastIndexOf('.');
  var normalized;

  if (lastComma > -1 && lastDot > -1) {
    // El separador decimal es el que aparece último.
    normalized = lastComma > lastDot
      ? raw.replace(/\./g, '').replace(/,/g, '.')
      : raw.replace(/,/g, '');
  } else if (lastComma > -1) {
    var cParts = raw.split(',');
    var cThousands = cParts.length > 1 && cParts[cParts.length - 1].length === 3 && cParts[0] !== '0';
    normalized = cThousands ? raw.replace(/,/g, '') : raw.replace(/,/g, '.');
  } else if (lastDot > -1) {
    var dParts = raw.split('.');
    var dThousands = dParts.length > 1 && dParts[dParts.length - 1].length === 3 && dParts[0] !== '0';
    normalized = dThousands ? raw.replace(/\./g, '') : raw;
  } else {
    normalized = raw;
  }

  var n = Number(normalized);
  if (!isFinite(n)) return NaN;
  return round2_(negative ? -n : n);
}

function collapseSpaces_(value) {
  return String(value === null || value === undefined ? '' : value)
    .replace(/\s+/g, ' ')
    .trim();
}

function stripAccents_(value) {
  var s = String(value === null || value === undefined ? '' : value);
  return s.normalize ? s.normalize('NFD').replace(/[\u0300-\u036f]/g, '') : s;
}

/** Clave de comparación: sin acentos, minúsculas y sin espacios extra. */
function normalizeKey_(value) {
  return stripAccents_(value).toLowerCase().trim();
}

/** Devuelve el valor canónico de la lista o '' si no coincide con ninguno. */
function matchFromList_(value, list) {
  var key = normalizeKey_(value);
  if (!key) return '';
  for (var i = 0; i < list.length; i++) {
    if (normalizeKey_(list[i]) === key) return list[i];
  }
  return '';
}

/**
 * Neutraliza inyección de fórmulas (=, +, -, @) y caracteres de control.
 * Se aplica a TODO texto que va a una celda.
 */
function sanitizeCell_(value) {
  var s = String(value === null || value === undefined ? '' : value);
  s = s.replace(/[\u0000-\u0008\u000B\u000C\u000E-\u001F\u007F]/g, '');
  if (/^[=+\-@\t\r]/.test(s)) s = "'" + s;
  return s;
}

function cleanConcepto_(value) {
  var s = collapseSpaces_(value);
  if (s.length > CONFIG.MAX_CONCEPTO_CHARS) s = s.slice(0, CONFIG.MAX_CONCEPTO_CHARS).trim();
  return sanitizeCell_(s);
}

/**
 * Deja solo dígitos del CUIT/CUIL/DNI. Devuelve '' si no tiene un largo usable
 * (7 u 8 para DNI, 11 para CUIT/CUIL), así nunca guardamos basura como clave.
 */
function normalizeDoc_(value) {
  var digits = String(value === null || value === undefined ? '' : value).replace(/\D+/g, '');
  if (digits.length < CONFIG.MIN_DOC_DIGITS || digits.length > CONFIG.MAX_DOC_DIGITS) return '';
  return digits;
}

/** 30712345678 -> 30-71234567-8 · 20123456 -> 20.123.456 (solo para mostrar). */
function formatDoc_(value) {
  var digits = String(value === null || value === undefined ? '' : value).replace(/\D+/g, '');
  if (digits.length === 11) return digits.slice(0, 2) + '-' + digits.slice(2, 10) + '-' + digits.slice(10);
  if (digits.length === 8) return digits.slice(0, 2) + '.' + digits.slice(2, 5) + '.' + digits.slice(5);
  if (digits.length === 7) return digits.slice(0, 1) + '.' + digits.slice(1, 4) + '.' + digits.slice(4);
  return digits;
}

/** Dígito verificador de CUIT/CUIL (módulo 11). Solo aplica a 11 dígitos. */
function isValidCuit_(digits) {
  var value = String(digits || '');
  if (!/^\d{11}$/.test(value)) return false;
  var weights = [5, 4, 3, 2, 7, 6, 5, 4, 3, 2];
  var sum = 0;
  for (var i = 0; i < 10; i++) sum += Number(value.charAt(i)) * weights[i];
  var rest = sum % 11;
  var check = rest === 0 ? 0 : (rest === 1 ? 9 : 11 - rest);
  return check === Number(value.charAt(10));
}

/** Formatos por columna de una fila de datos (la 3.ª es el monto). */
function rowFormats_() {
  return CONFIG.HEADERS.map(function (header) {
    if (header === 'Monto') return '#,##0.00';
    if (header === 'Compartido') return 'General';
    return '@';
  });
}

/** true/false tolerante: acepta booleanos, 1/0, 'Sí'/'No', 'x'. */
function parseBoolean_(value) {
  if (value === true || value === 1) return true;
  if (value === false || value === 0 || value === undefined || value === null) return false;
  var text = String(value).trim().toLowerCase();
  return ['true', 'si', 'sí', 's', '1', 'x', 'compartido'].indexOf(text) > -1;
}

/** Índice de columna a letra A1 (0 -> A, 25 -> Z, 26 -> AA). */
function columnLetter_(index) {
  var n = Number(index) + 1;
  var letters = '';
  while (n > 0) {
    var rem = (n - 1) % 26;
    letters = String.fromCharCode(65 + rem) + letters;
    n = Math.floor((n - 1) / 26);
  }
  return letters;
}

/* ============================================================================
 * 3. Entrada HTTP
 * ========================================================================== */

function doGet() {
  // La Web App es pública: no damos pistas de la planilla ni del modelo.
  return json_({ ok: true, service: 'organizador-financiero' });
}

function doPost(e) {
  try {
    if (!e || !e.postData || typeof e.postData.contents !== 'string' || !e.postData.contents) {
      return fail_('BAD_REQUEST', 'Solicitud inválida.');
    }

    var raw = e.postData.contents;
    if (raw.length > CONFIG.MAX_BODY_CHARS) {
      return fail_('LIMIT', 'La imagen es demasiado grande. Probá con otra foto.');
    }

    var body;
    try {
      body = JSON.parse(raw);
    } catch (parseErr) {
      return fail_('BAD_REQUEST', 'Solicitud inválida.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      return fail_('BAD_REQUEST', 'Solicitud inválida.');
    }

    var action = typeof body.action === 'string' ? body.action.trim() : '';
    if (action === 'ping') return ok_({ version: VERSION });
    var actions = ['extract', 'save', 'delete', 'summary', 'meta', 'update', 'comercios', 'saveComercio', 'deleteComercio', 'saveCategoria', 'deleteCategoria', 'diag',
      'pendientes', 'confirmarPendiente', 'descartarPendiente', 'actualizarPendiente', 'resolverPendiente'];
    if (actions.indexOf(action) === -1) {
      return fail_('BAD_REQUEST', 'Acción desconocida.');
    }

    var gate = checkServerConfig_();
    if (!gate.ok) {
      return fail_('CONFIG', 'El servidor no está configurado todavía.', 'faltan: ' + gate.missing.join(', '));
    }

    var auth = authorize_(body.idToken);
    if (!auth.ok) {
      return fail_('AUTH', 'Sesión inválida o vencida. Volvé a iniciar sesión.', auth.detail);
    }

    if (rateLimited_('global:' + auth.email, 60, 60)) {
      return fail_('LIMIT', 'Demasiadas solicitudes. Esperá un minuto.');
    }

    // Categorías, personas y comercios memorizados: la app los toma al iniciar sesión.
    if (action === 'meta') {
      var categories = CONFIG.CATEGORIES.slice();
      try { categories = readCategorias_(); } catch (err) { /* fallback */ }
      var comercios = [];
      try { comercios = readComercios_(); } catch (err) { /* la app sigue andando */ }
      return ok_({ version: VERSION, categories: categories, people: CONFIG.PEOPLE, comercios: comercios });
    }

    // Mapeo CUIT/CUIL/DNI -> nombre y categoría (se administra desde la planilla o la app).
    if (action === 'comercios') return ok_({ comercios: readComercios_() });
    if (action === 'saveComercio') return handleSaveComercio_(body);
    if (action === 'deleteComercio') return handleDeleteComercio_(body);
    if (action === 'saveCategoria') return handleSaveCategoria_(body);
    if (action === 'deleteCategoria') return handleDeleteCategoria_(body);
    if (action === 'diag') return handleDiag_();

    // Avisos por mail: revisar y confirmar desde la app.
    if (action === 'pendientes') return ok_({ pendientes: readPendientes_() });
    if (action === 'confirmarPendiente') return handleConfirmarPendiente_(body);
    if (action === 'descartarPendiente') return handleDescartarPendiente_(body);
    if (action === 'actualizarPendiente') return handleActualizarPendiente_(body);
    if (action === 'resolverPendiente') return handleResolverPendiente_(body);

    if (action === 'extract') {
      if (rateLimited_('extract:' + auth.email, 15, 60)) {
        return fail_('LIMIT', 'Demasiadas fotos seguidas. Esperá un minuto.');
      }
      return handleExtract_(body);
    }

    if (rateLimited_('save:' + auth.email, 30, 60)) {
      return fail_('LIMIT', 'Demasiados guardados seguidos. Esperá un minuto.');
    }
    if (action === 'delete') return handleDelete_(body);
    if (action === 'update') return handleUpdate_(body);
    if (action === 'summary') return handleSummary_();
    return handleSave_(body);

  } catch (err) {
    return fail_('INTERNAL', 'Ocurrió un error. Intentá de nuevo.', err && err.stack ? err.stack : err);
  }
}

/** Requisitos mínimos para atender cualquier acción autenticada. */
function checkServerConfig_() {
  var missing = [];
  var email = setting_('AUTHORIZED_EMAIL');
  if (isPlaceholder_(email) || email.indexOf('@') < 1) missing.push('AUTHORIZED_EMAIL');
  if (!missing.length) {
    try {
      getSpreadsheet_();
    } catch (err) {
      missing.push('SHEET_ID');
    }
  }
  return { ok: missing.length === 0, missing: missing };
}

/**
 * Rate limit básico por bucket usando CacheService.
 * Si el cache falla, no bloqueamos al usuario (fail-open a propósito).
 */
function rateLimited_(bucket, limit, seconds) {
  try {
    var cache = CacheService.getScriptCache();
    var key = 'rl_' + hashKey_(bucket).slice(0, 40);
    var current = Number(cache.get(key) || 0) + 1;
    cache.put(key, String(current), seconds || 60);
    return current > limit;
  } catch (err) {
    return false;
  }
}

function hashKey_(value) {
  var digest = Utilities.computeDigest(Utilities.DigestAlgorithm.SHA_256, String(value));
  return digest.map(function (b) {
    return ('0' + ((b & 0xff).toString(16))).slice(-2);
  }).join('');
}

/* ============================================================================
 * 4. Autorización: idToken de Google
 * ========================================================================== */

/**
 * Defensa en dos capas:
 *  1) pre-filtro local de los claims (formato, exp, email) sin gastar red;
 *  2) verificación real de la firma vía oauth2.googleapis.com/tokeninfo,
 *     más email_verified, emisor, expiración y audiencia.
 */
function authorize_(idToken) {
  var token = typeof idToken === 'string' ? idToken.trim() : '';
  var authorizedEmail = setting_('AUTHORIZED_EMAIL').toLowerCase();
  var clientId = setting_('GOOGLE_CLIENT_ID');
  var clientIdSet = !!clientId && !isPlaceholder_(clientId);

  if (!token) return { ok: false, detail: 'token ausente' };
  if (token.length > 8192) return { ok: false, detail: 'token demasiado largo' };

  var local = decodeJwtPayload_(token);
  if (!local) return { ok: false, detail: 'token con formato inválido' };
  if (!local.exp || Number(local.exp) * 1000 <= Date.now()) {
    return { ok: false, detail: 'token vencido (claim exp)' };
  }
  if (!local.email || String(local.email).toLowerCase() !== authorizedEmail) {
    return { ok: false, detail: 'email no autorizado (claim sin verificar)' };
  }
  if (clientIdSet && local.aud && local.aud !== clientId) {
    return { ok: false, detail: 'aud distinto al CLIENT_ID configurado' };
  }

  var response;
  try {
    response = UrlFetchApp.fetch(
      CONFIG.TOKENINFO_URL + '?id_token=' + encodeURIComponent(token),
      { method: 'get', muteHttpExceptions: true }
    );
  } catch (err) {
    return { ok: false, detail: 'tokeninfo fetch: ' + (err && err.message) };
  }
  if (response.getResponseCode() !== 200) {
    return { ok: false, detail: 'tokeninfo status ' + response.getResponseCode() };
  }

  var info;
  try {
    info = JSON.parse(response.getContentText());
  } catch (parseErr) {
    return { ok: false, detail: 'tokeninfo json inválido' };
  }
  if (!info || typeof info !== 'object') return { ok: false, detail: 'tokeninfo vacío' };

  var verified = info.email_verified === true || String(info.email_verified) === 'true';
  if (!verified) return { ok: false, detail: 'email no verificado' };
  if (String(info.email || '').toLowerCase() !== authorizedEmail) {
    return { ok: false, detail: 'email del token no coincide con AUTHORIZED_EMAIL' };
  }
  if (!(Number(info.exp) * 1000 > Date.now())) {
    return { ok: false, detail: 'token vencido (tokeninfo)' };
  }
  if (!isValidIssuer_(info.iss)) {
    return { ok: false, detail: 'emisor no permitido: ' + String(info.iss).slice(0, 60) };
  }
  if (clientIdSet && info.aud !== clientId) {
    return { ok: false, detail: 'audiencia inválida' };
  }

  return { ok: true, email: String(info.email).toLowerCase() };
}

function isValidIssuer_(issuer) {
  var value = String(issuer || '');
  return value === 'accounts.google.com' || value === 'https://accounts.google.com';
}

function decodeJwtPayload_(token) {
  var parts = String(token).split('.');
  if (parts.length !== 3) return null;
  try {
    var padded = parts[1].replace(/-/g, '+').replace(/_/g, '/');
    while (padded.length % 4 !== 0) padded += '=';
    var bytes = Utilities.base64Decode(padded);
    if (!bytes || !bytes.length) return null;
    var payload = JSON.parse(Utilities.newBlob(bytes).getDataAsString('UTF-8'));
    return payload && typeof payload === 'object' ? payload : null;
  } catch (err) {
    return null;
  }
}

/* ============================================================================
 * 5. Extracción con Gemini
 * ========================================================================== */

function handleExtract_(body) {
  var image = typeof body.image === 'string' ? body.image.trim() : '';
  if (!image) return fail_('BAD_REQUEST', 'No recibimos la imagen.');

  // Aceptamos tanto base64 pelado como data URL.
  var base64 = image.replace(/^data:[^,]*,/, '').replace(/\s/g, '');
  if (base64.length < CONFIG.MIN_IMAGE_BASE64_CHARS) {
    return fail_('BAD_REQUEST', 'La imagen llegó vacía o incompleta.');
  }
  if (base64.length > CONFIG.MAX_IMAGE_BASE64_CHARS) {
    return fail_('LIMIT', 'La imagen es demasiado grande. Probá con otra foto.');
  }
  if (!/^[A-Za-z0-9+/=]+$/.test(base64)) {
    return fail_('BAD_REQUEST', 'La imagen no está en un formato válido.');
  }

  var mimeType = String(body.mimeType || 'image/jpeg').toLowerCase().trim();
  if (CONFIG.ALLOWED_IMAGE_TYPES.indexOf(mimeType) === -1) mimeType = 'image/jpeg';

  var result = geminiExtract_(base64, mimeType);
  if (!result.ok) {
    return fail_(result.code || 'UPSTREAM', result.message || 'No pudimos leer la imagen.', result.detail);
  }

  var normalized = normalizeExtraction_(result.data);
  return ok_({ data: normalized.data, warnings: normalized.warnings });
}

/**
 * Llama a la API REST de Gemini pidiendo JSON estructurado.
 * La API key viaja en el header x-goog-api-key (no en la URL).
 */
function geminiExtract_(base64, mimeType) {
  return geminiParse_(geminiRequest_(base64, mimeType));
}

function geminiExtractText_(texto) {
  return geminiParse_(geminiRequestText_(texto));
}

function geminiParse_(result) {
  if (!result.ok) return geminiFailure_(result);

  var text = result.text;
  var data;
  try {
    data = JSON.parse(text);
  } catch (parseErr) {
    return { ok: false, code: 'UPSTREAM', message: 'La IA devolvió una respuesta ilegible.', detail: text.slice(0, 300) };
  }

  if (data && data.promptFeedback && data.promptFeedback.blockReason) {
    return { ok: false, code: 'UPSTREAM', message: 'La IA no pudo procesar esta imagen.', detail: 'blockReason ' + data.promptFeedback.blockReason };
  }

  var candidate = data && data.candidates && data.candidates[0];
  var parts = (candidate && candidate.content && candidate.content.parts) || [];
  var output = parts.map(function (part) {
    return part && typeof part.text === 'string' ? part.text : '';
  }).join('').trim();

  if (!output) {
    return {
      ok: false,
      code: 'UPSTREAM',
      message: 'La IA no devolvió datos. Sacá otra foto o cargá a mano.',
      detail: 'sin texto; finishReason=' + (candidate && candidate.finishReason)
    };
  }

  output = output.replace(/^```(?:json)?/i, '').replace(/```$/, '').trim();
  var parsed;
  try {
    parsed = JSON.parse(output);
  } catch (jsonErr) {
    return { ok: false, code: 'UPSTREAM', message: 'La IA devolvió un formato inesperado. Reintentá o cargá a mano.', detail: 'json: ' + output.slice(0, 300) };
  }

  return { ok: true, data: parsed, model: result.model };
}

/** Extrae el motivo de Google (ej. ACCESS_TOKEN_TYPE_UNSUPPORTED) sin exponer secretos. */
function geminiReason_(text) {
  try {
    var parsed = JSON.parse(String(text || ''));
    var error = parsed && parsed.error;
    if (!error) return '';
    var reason = '';
    var details = error.details || [];
    for (var i = 0; i < details.length; i++) {
      if (details[i] && details[i].reason) { reason = String(details[i].reason); break; }
    }
    var message = error.message ? String(error.message) : '';
    if (reason && message.indexOf(reason) === -1) message = (message ? message + ' — ' : '') + reason;
    return message.slice(0, 160);
  } catch (err) {
    return '';
  }
}

/** Traduce un fallo de Gemini a un mensaje accionable para la PWA. */
function geminiFailure_(result) {
  var status = result.status || 0;
  var detail = (result.detail || '') + (result.text ? ' ' + result.text.slice(0, 400) : '');

  if (result.code === 'CONFIG') {
    return { ok: false, code: 'CONFIG', message: 'Falta configurar la API key de Gemini en el servidor.', detail: detail };
  }
  if (status === 429) {
    return { ok: false, code: 'QUOTA', message: 'Se alcanzó el límite de la IA. Esperá un minuto y reintentá.', detail: detail };
  }
  if (status === 400 || status === 401 || status === 403) {
    var why = redact_(geminiReason_(result.text));
    return {
      ok: false,
      code: 'CONFIG',
      message: 'La IA rechazó la solicitud (HTTP ' + status + (why ? ': ' + why : '') + '). Revisá la API key en AI Studio.',
      detail: detail
    };
  }
  if (status === 404) {
    return { ok: false, code: 'CONFIG', message: 'El modelo de IA configurado no está disponible. Avisale al administrador.', detail: detail };
  }
  if (!status) {
    return { ok: false, code: 'UPSTREAM', message: 'No pudimos contactar a la IA. Revisá tu conexión.', detail: detail };
  }
  return { ok: false, code: 'UPSTREAM', message: 'La IA no está disponible ahora (HTTP ' + status + '). Reintentá en un rato.', detail: detail };
}

/** Payload para un modelo concreto. thinkingConfig solo existe en la familia 2.5. */
function geminiGenerationConfig_(model) {
  var config = {
    temperature: 0.1,
    topP: 0.8,
    maxOutputTokens: CONFIG.GEMINI_MAX_OUTPUT_TOKENS,
    responseMimeType: 'application/json',
    responseSchema: geminiSchema_()
  };
  if (/^gemini-2\.5/.test(model)) config.thinkingConfig = { thinkingBudget: 0 };
  return config;
}

function geminiSafetySettings_() {
  return [
    { category: 'HARM_CATEGORY_HARASSMENT', threshold: 'BLOCK_ONLY_HIGH' },
    { category: 'HARM_CATEGORY_HATE_SPEECH', threshold: 'BLOCK_ONLY_HIGH' },
    { category: 'HARM_CATEGORY_SEXUALLY_EXPLICIT', threshold: 'BLOCK_ONLY_HIGH' },
    { category: 'HARM_CATEGORY_DANGEROUS_CONTENT', threshold: 'BLOCK_ONLY_HIGH' }
  ];
}

function geminiPayload_(model, base64, mimeType) {
  return {
    contents: [{
      role: 'user',
      parts: [
        { text: buildPrompt_() },
        { inline_data: { mime_type: mimeType, data: base64 } }
      ]
    }],
    generationConfig: geminiGenerationConfig_(model),
    safetySettings: geminiSafetySettings_()
  };
}

/** Igual que geminiPayload_ pero para avisos en texto (mails/notificaciones). */
function geminiPayloadText_(model, texto) {
  return {
    contents: [{
      role: 'user',
      parts: [{ text: buildMailPrompt_() + '\n\n--- TEXTO DEL AVISO ---\n' + texto }]
    }],
    generationConfig: geminiGenerationConfig_(model),
    safetySettings: geminiSafetySettings_()
  };
}

/**
 * Llama a Gemini con reintento ante 5xx y caída a un modelo alternativo.
 * Devuelve { ok, status, text, model, detail }.
 */
/** Cadena de modelos a probar, sin duplicados ni vacíos. */
var GEMINI_STATS_KEY = 'GEMINI_MODEL_STATS';

/** Estadísticas persistentes por modelo (éxitos, fallos y latencia). */
function geminiStats_() {
  try {
    var raw = PropertiesService.getScriptProperties().getProperty(GEMINI_STATS_KEY);
    var parsed = raw ? JSON.parse(raw) : null;
    return parsed && typeof parsed === 'object' ? parsed : {};
  } catch (err) {
    return {};
  }
}

/** Guarda el resultado de una llamada para ordenar la próxima vez. */
function geminiRecord_(model, ok, elapsedMs) {
  if (!model) return;
  try {
    var stats = geminiStats_();
    var entry = stats[model] || {};
    entry.attempts = (entry.attempts || 0) + 1;
    if (ok) {
      entry.ok = (entry.ok || 0) + 1;
      entry.lastOk = Date.now();
      entry.lastMs = Math.max(1, Math.round(Number(elapsedMs) || 0));
      entry.failStreak = 0;
    } else {
      entry.fail = (entry.fail || 0) + 1;
      entry.failStreak = (entry.failStreak || 0) + 1;
      entry.lastFail = Date.now();
    }
    stats[model] = entry;
    PropertiesService.getScriptProperties().setProperty(GEMINI_STATS_KEY, JSON.stringify(stats));
  } catch (err) {
    // Nunca romper la extracción por no poder guardar estadísticas.
  }
}

/**
 * Orden de la cadena:
 *  1) modelos con un éxito reciente, del más rápido al más lento;
 *  2) los nunca probados, en el orden configurado;
 *  3) los que fallaron hace poco, al final.
 */
function geminiModelChain_() {
  var configured = [];
  (CONFIG.GEMINI_MODELS || []).forEach(function (model) {
    if (model && configured.indexOf(model) === -1) configured.push(model);
  });
  [CONFIG.GEMINI_MODEL, CONFIG.GEMINI_MODEL_FALLBACK].forEach(function (model) {
    if (model && configured.indexOf(model) === -1) configured.push(model);
  });

  var stats = geminiStats_();
  var now = Date.now();
  var FRESH_OK = 6 * 3600 * 1000;
  var RECENT_FAIL = 10 * 60 * 1000;

  function score(model) {
    var entry = stats[model] || {};
    var freshOk = entry.lastOk && (now - entry.lastOk) < FRESH_OK;
    var recentFail = entry.lastFail && (now - entry.lastFail) < RECENT_FAIL;
    return {
      rank: freshOk ? 0 : (recentFail ? 2 : 1),
      ms: freshOk ? (entry.lastMs || 1e9) : 1e9,
      index: configured.indexOf(model)
    };
  }

  return configured.slice().sort(function (a, b) {
    var sa = score(a);
    var sb = score(b);
    if (sa.rank !== sb.rank) return sa.rank - sb.rank;
    if (sa.ms !== sb.ms) return sa.ms - sb.ms;
    return sa.index - sb.index;
  });
}

/**
 * Llama a Gemini con reintento ante 5xx y caída a un modelo alternativo.
 * Devuelve { ok, status, text, model, detail }.
 */
function geminiRequest_(base64, mimeType) {
  return geminiCall_(function (model) { return geminiPayload_(model, base64, mimeType); });
}

/** Versión para avisos en texto (mails / notificaciones pegadas). */
function geminiRequestText_(texto) {
  return geminiCall_(function (model) { return geminiPayloadText_(model, texto); });
}

function geminiCall_(buildPayload) {
  var apiKey = setting_('GEMINI_API_KEY');
  if (isPlaceholder_(apiKey)) {
    return { ok: false, code: 'CONFIG', status: 0, model: CONFIG.GEMINI_MODEL, detail: 'GEMINI_API_KEY ausente', text: '' };
  }

  var models = geminiModelChain_();

  var last = { ok: false, status: 0, model: models[0], detail: 'sin intentos', text: '' };

  for (var i = 0; i < models.length; i++) {
    var model = models[i];
    var url = CONFIG.GEMINI_ENDPOINT + '/' + encodeURIComponent(model) + ':generateContent';
    var payload = buildPayload(model);

    for (var attempt = 1; attempt <= CONFIG.GEMINI_MAX_ATTEMPTS; attempt++) {
      var startedAt = Date.now();
      var response;
      try {
        response = UrlFetchApp.fetch(url, {
          method: 'post',
          contentType: 'application/json',
          headers: { 'x-goog-api-key': apiKey },
          payload: JSON.stringify(payload),
          muteHttpExceptions: true
        });
      } catch (err) {
        geminiRecord_(model, false, Date.now() - startedAt);
        last = { ok: false, status: 0, model: model, detail: 'fetch: ' + (err && err.message), text: '' };
        break;
      }

      var status = response.getResponseCode();
      var text = response.getContentText() || '';
      var elapsed = Date.now() - startedAt;

      if (status === 200) {
        geminiRecord_(model, true, elapsed);
        return { ok: true, status: status, text: text, model: model, elapsed: elapsed };
      }

      geminiRecord_(model, false, elapsed);
      last = { ok: false, status: status, model: model, text: text, detail: 'gemini ' + status };
      // 401/403 (key) y 429 (cuota) no mejoran cambiando de modelo.
      if (status === 401 || status === 403 || status === 429) return last;
      // 400 (payload incompatible), 404 (retirado) o 502/503 (saturación): siguiente modelo.
      if (status === 400 || status === 404 || status === 502 || status === 503) break;
      // 500/504: un reintento del mismo modelo antes de pasar al siguiente.
      if (attempt < CONFIG.GEMINI_MAX_ATTEMPTS) Utilities.sleep(CONFIG.GEMINI_RETRY_MS * attempt);
    }
  }

  return last;
}

function geminiSchema_() {
  return {
    type: 'OBJECT',
    properties: {
      fecha: { type: 'STRING', description: 'Fecha del comprobante en formato YYYY-MM-DD' },
      concepto: { type: 'STRING', description: 'Comercio o motivo del gasto' },
      monto: { type: 'NUMBER', description: 'Total pagado, sin símbolo de moneda ni separador de miles' },
      categoria: { type: 'STRING', enum: readCategorias_().slice(), description: 'Categoría del gasto' },
      persona: { type: 'STRING', enum: CONFIG.PEOPLE.slice(), description: 'Quién hizo el gasto' },
      documento: { type: 'STRING', description: 'CUIT, CUIL o DNI del emisor del comprobante, solo dígitos y sin guiones' }
    },
    required: ['fecha', 'concepto', 'monto', 'categoria', 'persona'],
    propertyOrdering: ['fecha', 'concepto', 'monto', 'categoria', 'persona', 'documento']
  };
}

function buildPrompt_() {
  return [
    'Sos un asistente experto en leer tickets, facturas y comprobantes de pago de Argentina.',
    'Extraé los datos del gasto de la imagen y devolvé SOLO el JSON solicitado.',
    '',
    'Reglas:',
    '- fecha: fecha del comprobante en formato YYYY-MM-DD. Si no se lee, usá ' + todayIso_() + '.',
    '- concepto: nombre del comercio o motivo del gasto (máx. 60 caracteres). Sin direcciones, CUIT ni números de ticket.',
    '- monto: total pagado como número, sin símbolo de moneda, sin separador de miles y con punto decimal.',
    '- categoria: exactamente una de: ' + readCategorias_().join(', ') + '.',
    '- persona: exactamente una de: ' + CONFIG.PEOPLE.join(', ') + '. Si no se puede determinar, usá "' + CONFIG.PEOPLE[0] + '".',
    '- documento: CUIT, CUIL o DNI del EMISOR del comprobante (el comercio o la empresa que cobra), solo dígitos y sin guiones.',
    '- Si el comprobante muestra el DNI del cliente y también el CUIT del emisor, usá el del emisor.',
    '- Si no se lee el documento, dejá el campo vacío: no lo inventes.',
    '- Si la imagen no es un comprobante o es ilegible, usá concepto "No se pudo leer" y monto 0.'
  ].join('\n');
}

/** Normaliza lo que devuelve el modelo: nunca confiamos en su formato. */
function normalizeExtraction_(raw) {
  var warnings = [];
  var source = raw && typeof raw === 'object' ? raw : {};

  var fecha = typeof source.fecha === 'string' ? source.fecha.trim() : '';
  if (!isValidIsoDate_(fecha)) {
    fecha = todayIso_();
    warnings.push('No pudimos leer la fecha: usamos hoy.');
  }

  var concepto = collapseSpaces_(source.concepto)
    .replace(/^["'`]+/, '')
    .replace(/["'`]+$/, '')
    .slice(0, CONFIG.MAX_CONCEPTO_CHARS)
    .trim();
  if (!concepto || normalizeKey_(concepto) === 'no se pudo leer') {
    concepto = '';
    warnings.push('No pudimos leer el concepto: escribilo a mano.');
  }

  var monto = parseAmount_(source.monto);
  if (!isFinite(monto) || monto <= 0) {
    monto = 0;
    warnings.push('No pudimos leer el monto: ingresalo a mano.');
  } else if (monto > CONFIG.MAX_MONTO) {
    monto = 0;
    warnings.push('El monto leído es demasiado alto: revisalo.');
  }

  var categorias = readCategorias_();
  var categoria = matchFromList_(source.categoria, categorias);
  if (!categoria) {
    categoria = defaultCategoria_(categorias);
    if (collapseSpaces_(source.categoria)) warnings.push('Categoría desconocida: quedó en "' + categoria + '".');
  }

  var persona = matchFromList_(source.persona, CONFIG.PEOPLE);
  if (!persona) {
    persona = CONFIG.PEOPLE[0];
    if (collapseSpaces_(source.persona)) warnings.push('No reconocimos quién hizo el gasto: revisalo.');
  }

  // Si ya corregiste la categoría de este comercio alguna vez, manda tu elección.
  var recordada = concepto ? categoriaPorNombre_(concepto) : '';
  if (recordada && normalizeKey_(recordada) !== normalizeKey_(categoria)) {
    categoria = recordada;
    warnings.push('Categoría según tu historial: ' + recordada + '.');
  }

  var documento = normalizeDoc_(source.documento);
  if (!documento && collapseSpaces_(source.documento)) {
    warnings.push('El documento leído no parece un CUIT/CUIL/DNI.');
  } else if (documento.length === 11 && !isValidCuit_(documento)) {
    warnings.push('El CUIT leído no parece válido: revisalo.');
  }

  return {
    data: {
      fecha: fecha,
      concepto: concepto,
      monto: monto,
      categoria: categoria,
      persona: persona,
      documento: documento
    },
    warnings: warnings
  };
}

/* ============================================================================
 * 6. Guardado en Google Sheets
 * ========================================================================== */

function parseExpense_(body) {
  var fecha = typeof body.fecha === 'string' ? body.fecha.trim() : '';
  if (!isValidIsoDate_(fecha)) return { ok: false, error: 'La fecha no es válida.' };

  var concepto = cleanConcepto_(body.concepto);
  if (!concepto) return { ok: false, error: 'El concepto no puede estar vacío.' };

  var monto = parseAmount_(body.monto);
  if (!isFinite(monto) || monto <= 0) return { ok: false, error: 'El monto debe ser mayor a cero.' };
  if (monto > CONFIG.MAX_MONTO) return { ok: false, error: 'El monto es demasiado alto.' };

  var categoria = matchFromList_(body.categoria, readCategorias_());
  if (!categoria) return { ok: false, error: 'Elegí una categoría válida.' };

  var persona = matchFromList_(body.persona, CONFIG.PEOPLE);
  if (!persona) return { ok: false, error: 'Elegí quién hizo el gasto.' };

  return {
    ok: true,
    fecha: fecha,
    concepto: concepto,
    monto: monto,
    categoria: categoria,
    persona: persona,
    compartido: parseBoolean_(body.compartido),
    documento: normalizeDoc_(body.documento)
  };
}

/** Arma la fila respetando el orden de HEADERS. */
function buildRowValues_(expense) {
  return CONFIG.HEADERS.map(function (header) {
    switch (header) {
      case 'Fecha': return sanitizeCell_(expense.fecha);
      case 'Concepto': return expense.concepto;
      case 'Monto': return expense.monto;
      case 'Categoría': return sanitizeCell_(expense.categoria);
      case 'Quién': return sanitizeCell_(expense.persona);
      case 'Registrado': return sanitizeCell_(expense.registro);
      case 'Compartido': return expense.compartido;
      default: return '';
    }
  });
}

/** Edita una fila solo si los datos originales siguen coincidiendo. */
function handleUpdate_(body) {
  var row = Number(body.row);
  if (!(row >= 2 && row <= 1000000)) return fail_('BAD_REQUEST', 'La fila no es válida.');

  var original = body.original || {};
  var oFecha = typeof original.fecha === 'string' ? original.fecha.trim() : '';
  var oConcepto = collapseSpaces_(original.concepto);
  var oMonto = parseAmount_(original.monto);
  if (!isValidIsoDate_(oFecha) || !oConcepto || !isFinite(oMonto)) {
    return fail_('BAD_REQUEST', 'Faltan los datos para verificar la fila.');
  }

  var parsed = parseExpense_(body);
  if (!parsed.ok) return fail_('BAD_REQUEST', parsed.error);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return fail_('BUSY', 'El servidor está ocupado. Reintentá en unos segundos.');
  }

  try {
    var sheet = getSheet_();
    if (row > sheet.getLastRow()) return fail_('BAD_REQUEST', 'Esa fila ya no existe.');

    var values = sheet.getRange(row, 1, 1, CONFIG.HEADERS.length).getValues()[0];
    var sameFecha = String(values[0]) === oFecha;
    var sameConcepto = collapseSpaces_(values[1]).toLowerCase() === oConcepto.toLowerCase();
    var sameMonto = Math.abs(Number(values[2]) - oMonto) < 0.005;

    if (!sameFecha || !sameConcepto || !sameMonto) {
      return fail_('CONFLICT', 'La fila cambió; no la editamos.', 'row ' + row + ' no coincide');
    }

    var registro = values[5] instanceof Date
      ? Utilities.formatDate(values[5], scriptTimeZone_(), 'yyyy-MM-dd HH:mm:ss')
      : String(values[5] || '');

    var range = sheet.getRange(row, 1, 1, CONFIG.HEADERS.length);
    range.setNumberFormats([rowFormats_()]);
    range.setValues([buildRowValues_({
      fecha: parsed.fecha,
      concepto: parsed.concepto,
      monto: parsed.monto,
      categoria: parsed.categoria,
      persona: parsed.persona,
      registro: registro,
      compartido: parsed.compartido
    })]);
    learnCategoriaPorNombre_(parsed.concepto, parsed.categoria);
    SpreadsheetApp.flush();

    return ok_({ row: row, updated: true, fecha: parsed.fecha, monto: parsed.monto });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos editar el gasto.', 'update: ' + (err && err.stack ? err.stack : err));
  } finally {
    lock.releaseLock();
  }
}

function handleSave_(body) {
  var parsed = parseExpense_(body);
  if (!parsed.ok) return fail_('BAD_REQUEST', parsed.error);

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return fail_('BUSY', 'El servidor está ocupado. Reintentá en unos segundos.');
  }

  try {
    var sheet = getSheet_();

    if (!parseBoolean_(body.force)) {
      var duplicateRow = findDuplicateRow_(sheet, {
        fecha: parsed.fecha,
        concepto: parsed.concepto,
        monto: parsed.monto,
        categoria: parsed.categoria,
        persona: parsed.persona,
        compartido: parsed.compartido
      });
      if (duplicateRow) {
        return json_({
          ok: false,
          error: 'DUPLICATE',
          message: 'Parece que ya cargaste este gasto (fila ' + duplicateRow + '). Si querés, guardalo igual.',
          row: duplicateRow
        });
      }
    }

    var row = sheet.getLastRow() + 1;
    var range = sheet.getRange(row, 1, 1, CONFIG.HEADERS.length);
    range.setNumberFormats([rowFormats_()]);
    range.setValues([buildRowValues_({
      fecha: parsed.fecha,
      concepto: parsed.concepto,
      monto: parsed.monto,
      categoria: parsed.categoria,
      persona: parsed.persona,
      registro: timestamp_(),
      compartido: parsed.compartido
    })]);
    // Si el ticket traía CUIT/CUIL/DNI, memorizamos nombre + categoría para la
    // próxima vez (no pisa un mapeo existente: el usuario manda).
    var comercio = null;
    if (parsed.documento) {
      comercio = learnComercio_(parsed.documento, parsed.concepto, parsed.categoria);
    }
    learnCategoriaPorNombre_(parsed.concepto, parsed.categoria);
    SpreadsheetApp.flush();

    return ok_({ row: row, fecha: parsed.fecha, monto: parsed.monto, comercio: comercio });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos guardar el gasto. Reintentá.', 'save: ' + (err && err.stack ? err.stack : err));
  } finally {
    lock.releaseLock();
  }
}

function findDuplicateRow_(sheet, candidate) {
  var lastRow = sheet.getLastRow();
  if (lastRow < 2) return 0;

  var from = Math.max(2, lastRow - 4);
  var width = CONFIG.HEADERS.length;
  var values = sheet.getRange(from, 1, lastRow - from + 1, width).getValues();
  var concepto = String(candidate.concepto || '').toLowerCase();

  for (var i = values.length - 1; i >= 0; i--) {
    var row = values[i] || [];
    var sameFecha = String(row[0]) === candidate.fecha;
    var sameConcepto = String(row[1] || '').trim().toLowerCase() === concepto;
    var sameMonto = Math.abs(Number(row[2]) - Number(candidate.monto)) < 0.005;
    var sameCategoria = String(row[3]) === candidate.categoria;
    var samePersona = String(row[4]) === candidate.persona;
    var sameCompartido = parseBoolean_(row[6]) === candidate.compartido;

    if (sameFecha && sameConcepto && sameMonto && sameCategoria && samePersona && sameCompartido) {
      return from + i;
    }
  }
  return 0;
}

/** Borra una fila solo si los datos coinciden (para el "Deshacer"). */
function handleDelete_(body) {
  var row = Number(body.row);
  if (!(row >= 2 && row <= 1000000)) return fail_('BAD_REQUEST', 'La fila no es válida.');

  var fecha = typeof body.fecha === 'string' ? body.fecha.trim() : '';
  var concepto = collapseSpaces_(body.concepto);
  var monto = parseAmount_(body.monto);
  if (!isValidIsoDate_(fecha) || !concepto || !isFinite(monto)) {
    return fail_('BAD_REQUEST', 'Faltan los datos para verificar la fila.');
  }

  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return fail_('BUSY', 'El servidor está ocupado. Reintentá en unos segundos.');
  }

  try {
    var sheet = getSheet_();
    if (row > sheet.getLastRow()) return fail_('BAD_REQUEST', 'Esa fila ya no existe.');

    var values = sheet.getRange(row, 1, 1, CONFIG.HEADERS.length).getValues()[0];
    var sameFecha = String(values[0]) === fecha;
    var sameConcepto = collapseSpaces_(values[1]).toLowerCase() === concepto.toLowerCase();
    var sameMonto = Math.abs(Number(values[2]) - monto) < 0.005;

    if (!sameFecha || !sameConcepto || !sameMonto) {
      return fail_('CONFLICT', 'La fila cambió; no la borramos.', 'row ' + row + ' no coincide');
    }

    sheet.deleteRow(row);
    SpreadsheetApp.flush();
    return ok_({ deleted: true, row: row });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos borrar el gasto.', 'delete: ' + (err && err.stack ? err.stack : err));
  } finally {
    lock.releaseLock();
  }
}

/**
 * Resumen de solo lectura: hoy, mes en curso, por persona, compartidos,
 * categorías y los últimos gastos. Se calcula acá para no bajar la hoja entera.
 */
function handleSummary_() {
  var sheet = getSheet_();
  var lastRow = sheet.getLastRow();

  var result = {
    hoy: { count: 0, total: 0 },
    mes: { count: 0, total: 0 },
    personas: CONFIG.PEOPLE.map(function (nombre) { return { nombre: nombre, total: 0 }; }),
    compartido: { si: 0, no: 0 },
    categorias: [],
    ultimos: []
  };

  if (lastRow < 2) return ok_(result);

  var MAX_ROWS = 5000;
  var from = Math.max(2, lastRow - MAX_ROWS + 1);
  var width = CONFIG.HEADERS.length;
  var values = sheet.getRange(from, 1, lastRow - from + 1, width).getValues();

  var hoy = todayIso_();
  var mes = hoy.slice(0, 7);
  var personaTotals = {};
  var catTotals = {};
  CONFIG.PEOPLE.forEach(function (p) { personaTotals[p] = 0; });
  var recientes = [];

  for (var i = 0; i < values.length; i++) {
    var row = values[i] || [];
    var fecha = row[0] instanceof Date
      ? Utilities.formatDate(row[0], scriptTimeZone_(), 'yyyy-MM-dd')
      : String(row[0] === null || row[0] === undefined ? '' : row[0]).trim();
    var monto = Number(row[2]);
    if (!isValidIsoDate_(fecha) || !isFinite(monto) || monto <= 0) continue;

    if (fecha === hoy) {
      result.hoy.count++;
      result.hoy.total += monto;
    }

    var esDelMes = fecha.slice(0, 7) === mes;
    if (esDelMes) {
      result.mes.count++;
      result.mes.total += monto;

      var persona = matchFromList_(row[4], CONFIG.PEOPLE) || String(row[4] || '').trim();
      if (persona) personaTotals[persona] = (personaTotals[persona] || 0) + monto;

      var categoria = String(row[3] || '').trim() || 'Otros';
      catTotals[categoria] = (catTotals[categoria] || 0) + monto;

      if (parseBoolean_(row[6])) result.compartido.si += monto;
      else result.compartido.no += monto;
    }

    recientes.push({
      row: from + i,
      fecha: fecha,
      concepto: collapseSpaces_(row[1]),
      monto: round2_(monto),
      categoria: String(row[3] || '').trim(),
      persona: String(row[4] || '').trim(),
      compartido: parseBoolean_(row[6])
    });
  }

  result.hoy.total = round2_(result.hoy.total);
  result.mes.total = round2_(result.mes.total);
  result.compartido.si = round2_(result.compartido.si);
  result.compartido.no = round2_(result.compartido.no);
  result.personas = CONFIG.PEOPLE.map(function (nombre) {
    return { nombre: nombre, total: round2_(personaTotals[nombre] || 0) };
  });
  result.categorias = Object.keys(catTotals).map(function (nombre) {
    return { nombre: nombre, total: round2_(catTotals[nombre]) };
  }).sort(function (a, b) {
    return b.total - a.total;
  }).slice(0, 5);
  result.ultimos = recientes.slice(-8).reverse();

  return ok_(result);
}

function getSpreadsheet_() {
  var id = setting_('SHEET_ID');
  if (id && !isPlaceholder_(id)) return SpreadsheetApp.openById(id);

  var active = SpreadsheetApp.getActiveSpreadsheet();
  if (active) return active;

  throw new Error('Sin planilla: configurá SHEET_ID en las Propiedades del script.');
}

function getSheet_() {
  var spreadsheet = getSpreadsheet_();
  var sheet = spreadsheet.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) sheet = spreadsheet.insertSheet(CONFIG.SHEET_NAME);
  ensureHeaders_(sheet);
  return sheet;
}

/** Escribe los encabezados si faltan o no coinciden. Devuelve true si ya estaban. */
function ensureHeaders_(sheet) {
  var headers = CONFIG.HEADERS;
  var maxColumns = sheet.getMaxColumns();
  if (maxColumns < headers.length) {
    sheet.insertColumnsAfter(maxColumns, headers.length - maxColumns);
  }

  var current = sheet.getRange(1, 1, 1, headers.length).getValues()[0].map(function (cell) {
    return String(cell === null || cell === undefined ? '' : cell).trim();
  });
  var matches = headers.every(function (header, index) {
    return current[index] === header;
  });

  if (!matches) {
    var headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setValues([headers]);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#0f1720');
    headerRange.setFontColor('#f5b301');
    headerRange.setNumberFormat('@');
  }

  if (sheet.getFrozenRows() < 1) sheet.setFrozenRows(1);
  return matches;
}

/* ============================================================================
 * 6a. Categorías editables
 *
 * La hoja "Categorías" (una por fila) es la fuente de la verdad. Se crea sola
 * sembrada con CONFIG.CATEGORIES y se puede editar desde la planilla o la app.
 * Si la hoja quedara vacía se vuelve a CONFIG.CATEGORIES como red de seguridad.
 * ========================================================================== */

var categoriasMemo_ = null;

/** Nombre de categoría normalizado ('' si no sirve). */
function cleanCategoria_(value) {
  var s = collapseSpaces_(value);
  if (!s) return '';
  if (s.length > CONFIG.MAX_CATEGORIA_CHARS) s = s.slice(0, CONFIG.MAX_CATEGORIA_CHARS).trim();
  return sanitizeCell_(s);
}

function getCategoriasSheet_() {
  var spreadsheet = getSpreadsheet_();
  var sheet = spreadsheet.getSheetByName(CONFIG.CATEGORIAS_SHEET);
  var created = false;
  if (!sheet) {
    sheet = spreadsheet.insertSheet(CONFIG.CATEGORIAS_SHEET);
    created = true;
  }
  ensureCategoriasHeaders_(sheet);
  if (created) seedCategorias_(sheet);
  return sheet;
}

function ensureCategoriasHeaders_(sheet) {
  var header = CONFIG.CATEGORIAS_HEADER;
  var current = String(sheet.getRange(1, 1).getValue() || '').trim();
  if (current !== header) {
    var range = sheet.getRange(1, 1);
    range.setValue(header);
    range.setFontWeight('bold');
    range.setBackground('#0f1720');
    range.setFontColor('#f5b301');
    range.setNumberFormat('@');
    sheet.getRange('A2:A').setNumberFormat('@');
    sheet.setColumnWidth(1, 240);
  }
  if (sheet.getFrozenRows() < 1) sheet.setFrozenRows(1);
}

/** Siembra la hoja nueva con las categorías de CONFIG. */
function seedCategorias_(sheet) {
  if (sheet.getLastRow() >= 2) return;
  var rows = CONFIG.CATEGORIES.map(function (nombre) { return [sanitizeCell_(nombre)]; });
  if (!rows.length) return;
  sheet.getRange(2, 1, rows.length, 1).setValues(rows);
}

/** Categorías vigentes (memoizado por ejecución; los ABM lo invalidan). */
function readCategorias_() {
  if (categoriasMemo_) return categoriasMemo_.slice();

  var list = [];
  try {
    var sheet = getCategoriasSheet_();
    var last = sheet.getLastRow();
    if (last >= 2) {
      var values = sheet.getRange(2, 1, Math.min(last - 1, CONFIG.MAX_CATEGORIAS), 1).getValues();
      values.forEach(function (row) {
        var nombre = cleanCategoria_(row[0]);
        if (!nombre) return;
        if (matchFromList_(nombre, list)) return;
        list.push(nombre);
      });
    }
  } catch (err) {
    list = [];
  }

  if (!list.length) list = CONFIG.CATEGORIES.slice();
  categoriasMemo_ = list.slice();
  return list;
}

/** Categoría de respaldo cuando la IA devuelve algo que no está en la lista. */
function defaultCategoria_(list) {
  var categorias = list && list.length ? list : readCategorias_();
  return matchFromList_('Otros', categorias) || categorias[0] || 'Otros';
}

function findCategoriaRow_(sheet, nombre) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var values = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    if (matchFromList_(values[i][0], [nombre])) return i + 2;
  }
  return 0;
}

/** Reemplaza los valores de una columna que coincidan con `anterior`. */
function renameCategoryColumn_(sheet, column, anterior, nuevo) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var range = sheet.getRange(2, column, last - 1, 1);
  var values = range.getValues();
  var changed = 0;
  for (var i = 0; i < values.length; i++) {
    if (matchFromList_(values[i][0], [anterior])) {
      values[i][0] = nuevo;
      changed++;
    }
  }
  if (changed) range.setValues(values);
  return changed;
}

function handleSaveCategoria_(body) {
  if (collapseSpaces_(body.nombre).length > CONFIG.MAX_CATEGORIA_CHARS) {
    return fail_('BAD_REQUEST', 'El nombre es demasiado largo (máximo ' + CONFIG.MAX_CATEGORIA_CHARS + ').');
  }
  var nombre = cleanCategoria_(body.nombre);
  if (nombre.length < 2) return fail_('BAD_REQUEST', 'Escribí un nombre de categoría (mínimo 2 letras).');

  var anterior = cleanCategoria_(body.anterior);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return fail_('BUSY', 'El servidor está ocupado. Reintentá en unos segundos.');
  }

  try {
    var sheet = getCategoriasSheet_();
    var list = readCategorias_();

    // Renombrar (con migración de los gastos y de los comercios memorizados)
    if (anterior && !matchFromList_(anterior, [nombre])) {
      var current = matchFromList_(anterior, list);
      if (!current) return fail_('BAD_REQUEST', 'Esa categoría ya no existe.');
      if (matchFromList_(nombre, list)) return fail_('BAD_REQUEST', 'Ya tenés una categoría con ese nombre.');

      var row = findCategoriaRow_(sheet, current);
      if (!row) return fail_('BAD_REQUEST', 'Esa categoría ya no existe.');
      sheet.getRange(row, 1).setValue(nombre);

      var columna = CONFIG.HEADERS.indexOf('Categoría') + 1;
      var migrados = columna > 0 ? renameCategoryColumn_(getSheet_(), columna, current, nombre) : 0;
      try {
        renameCategoryColumn_(getComerciosSheet_(), 3, current, nombre);
      } catch (err) { /* los comercios son opcionales */ }

      categoriasMemo_ = null;
      SpreadsheetApp.flush();
      return ok_({ renombrada: true, anterior: current, categoria: nombre, migrados: migrados, categorias: readCategorias_() });
    }

    // Agregar
    var existente = matchFromList_(nombre, list);
    if (existente) {
      return ok_({ nueva: false, categoria: existente, categorias: readCategorias_() });
    }
    if (list.length >= CONFIG.MAX_CATEGORIAS) {
      return fail_('LIMIT', 'Ya tenés ' + CONFIG.MAX_CATEGORIAS + ' categorías. Borrá alguna antes de agregar otra.');
    }

    sheet.appendRow([nombre]);
    categoriasMemo_ = null;
    SpreadsheetApp.flush();
    return ok_({ nueva: true, categoria: nombre, categorias: readCategorias_() });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos guardar la categoría. Reintentá.', 'categoria: ' + (err && err.stack ? err.stack : err));
  } finally {
    lock.releaseLock();
  }
}

function handleDeleteCategoria_(body) {
  var nombre = cleanCategoria_(body.nombre);
  if (!nombre) return fail_('BAD_REQUEST', 'Elegí una categoría.');

  try {
    var list = readCategorias_();
    var current = matchFromList_(nombre, list);
    if (!current) return ok_({ deleted: false, categorias: list });
    if (list.length <= 1) return fail_('BAD_REQUEST', 'Tiene que quedar al menos una categoría.');

    var row = findCategoriaRow_(getCategoriasSheet_(), current);
    if (row) getCategoriasSheet_().deleteRow(row);
    categoriasMemo_ = null;
    SpreadsheetApp.flush();
    return ok_({ deleted: true, categoria: current, categorias: readCategorias_() });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos borrar la categoría. Reintentá.', 'categoria: ' + (err && err.stack ? err.stack : err));
  }
}

/** Mensaje corto y sin secretos para diagnósticos. */
function shortError_(err) {
  var text = err && err.message ? err.message : String(err || '');
  return redact_(text).replace(/\s+/g, ' ').slice(0, 180);
}

/**
 * Diagnóstico desde la app: qué ve el script en la planilla. No expone importes
 * ni conceptos; sirve para entender un fallo (hojas, categorías, comercios).
 */
function handleDiag_() {
  var report = { version: VERSION, hojas: [], categorias: [], comercios: 0, problemas: [] };

  try {
    var ss = getSpreadsheet_();
    report.sheetId = maskId_(ss.getId());
    report.hojas = ss.getSheets().map(function (sheet) { return sheet.getName(); });
  } catch (err) {
    report.problemas.push('planilla: ' + shortError_(err));
  }

  try {
    report.categorias = readCategorias_();
    report.categoriasHoja = getCategoriasSheet_().getName();
  } catch (err) {
    report.problemas.push('categorias: ' + shortError_(err));
  }

  try {
    report.comercios = readComercios_().length;
  } catch (err) {
    report.problemas.push('comercios: ' + shortError_(err));
  }

  try {
    report.gastos = Math.max(0, getSheet_().getLastRow() - 1);
  } catch (err) {
    report.problemas.push('gastos: ' + shortError_(err));
  }

  return ok_(report);
}

/* ============================================================================
 * 6b. Comercios: mapeo CUIT/CUIL/DNI -> nombre corto y categoría
 *
 * La hoja "Comercios" es la fuente de la verdad (se puede editar a mano):
 *   Documento | Nombre | Categoría | Registrado
 * Se completa sola al guardar un gasto que tenga documento: el nombre y la
 * categoría que eligió el usuario pasan a ser el alias de ese CUIT.
 * ========================================================================== */

function getComerciosSheet_() {
  var spreadsheet = getSpreadsheet_();
  var sheet = spreadsheet.getSheetByName(CONFIG.COMERCIOS_SHEET);
  if (!sheet) sheet = spreadsheet.insertSheet(CONFIG.COMERCIOS_SHEET);
  ensureComerciosHeaders_(sheet);
  return sheet;
}

/** Encabezados + formato texto (los documentos no deben perder ceros). */
function ensureComerciosHeaders_(sheet) {
  var headers = CONFIG.COMERCIOS_HEADERS;
  var maxColumns = sheet.getMaxColumns();
  if (maxColumns < headers.length) {
    sheet.insertColumnsAfter(maxColumns, headers.length - maxColumns);
  }

  var current = sheet.getRange(1, 1, 1, headers.length).getValues()[0].map(function (cell) {
    return String(cell === null || cell === undefined ? '' : cell).trim();
  });
  var matches = headers.every(function (header, index) {
    return current[index] === header;
  });

  if (!matches) {
    var headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setValues([headers]);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#0f1720');
    headerRange.setFontColor('#f5b301');
    headerRange.setNumberFormat('@');
    sheet.getRange('A2:' + columnLetter_(headers.length)).setNumberFormat('@');
    [180, 240, 140, 160].forEach(function (width, index) {
      if (width) sheet.setColumnWidth(index + 1, width);
    });
  }

  if (sheet.getFrozenRows() < 1) sheet.setFrozenRows(1);
  return matches;
}

var nombresMemo_ = null;

/**
 * Categorías recordadas por NOMBRE de comercio (filas de "Comercios" sin CUIT).
 * Así un aviso de "PedidosYa" que corregís una vez ya viene bien la próxima.
 */
function readCategoriasPorNombre_() {
  if (nombresMemo_) return nombresMemo_;
  var map = {};
  try {
    var sheet = getComerciosSheet_();
    var last = sheet.getLastRow();
    if (last >= 2) {
      var values = sheet.getRange(2, 1, Math.min(last - 1, CONFIG.MAX_COMERCIOS), 3).getValues();
      values.forEach(function (row) {
        if (normalizeDoc_(row[0])) return; // esa fila está indexada por CUIT
        var clave = normalizeKey_(row[1]);
        var categoria = matchFromList_(row[2], readCategorias_());
        if (clave && categoria) map[clave] = categoria;
      });
    }
  } catch (err) {
    map = {};
  }
  nombresMemo_ = map;
  return map;
}

/** Categoría recordada para ese nombre ('' si no hay). */
function categoriaPorNombre_(nombre) {
  var clave = normalizeKey_(nombre);
  if (!clave) return '';
  var map = readCategoriasPorNombre_();
  return map[clave] || '';
}

/** Guarda "nombre -> categoría" para los próximos avisos/tickets. */
function learnCategoriaPorNombre_(nombre, categoria) {
  var name = cleanConcepto_(nombre);
  var cat = matchFromList_(categoria, readCategorias_());
  if (!name || !cat) return;
  var clave = normalizeKey_(name);
  if (readCategoriasPorNombre_()[clave] === cat) return;

  var sheet = getComerciosSheet_();
  var last = sheet.getLastRow();
  var row = 0;
  if (last >= 2) {
    var values = sheet.getRange(2, 1, last - 1, 3).getValues();
    for (var i = 0; i < values.length; i++) {
      if (normalizeDoc_(values[i][0])) continue;
      if (normalizeKey_(values[i][1]) === clave) { row = i + 2; break; }
    }
  }
  if (row) sheet.getRange(row, 3).setValue(sanitizeCell_(cat));
  else if (last < CONFIG.MAX_COMERCIOS) sheet.appendRow(['', name, sanitizeCell_(cat), sanitizeCell_(timestamp_())]);
  nombresMemo_ = null;
}

/** Lista de { documento, nombre, categoria }. Ignora filas incompletas. */
function readComercios_() {
  var sheet = getComerciosSheet_();
  var last = sheet.getLastRow();
  if (last < 2) return [];

  var values = sheet.getRange(2, 1, Math.min(last - 1, CONFIG.MAX_COMERCIOS), 3).getValues();
  var list = [];
  values.forEach(function (row) {
    var documento = normalizeDoc_(row[0]);
    var nombre = cleanConcepto_(row[1]);
    if (!documento || !nombre) return;
    list.push({
      documento: documento,
      nombre: nombre,
      categoria: matchFromList_(row[2], readCategorias_()) || defaultCategoria_()
    });
  });
  return list;
}

function findComercio_(documento) {
  var list = readComercios_();
  for (var i = 0; i < list.length; i++) {
    if (list[i].documento === documento) return list[i];
  }
  return null;
}

/** Fila (1-based) del documento, o 0 si no está. */
function findComercioRow_(sheet, documento) {
  var last = sheet.getLastRow();
  if (last < 2) return 0;
  var values = sheet.getRange(2, 1, last - 1, 1).getValues();
  for (var i = 0; i < values.length; i++) {
    if (normalizeDoc_(values[i][0]) === documento) return i + 2;
  }
  return 0;
}

/** Crea o actualiza el mapeo. Devuelve { nuevo }. */
function saveComercio_(documento, nombre, categoria) {
  var sheet = getComerciosSheet_();
  var row = findComercioRow_(sheet, documento);
  var values = [sanitizeCell_(documento), nombre, sanitizeCell_(categoria), sanitizeCell_(timestamp_())];

  if (row) {
    sheet.getRange(row, 1, 1, values.length).setValues([values]);
    return { nuevo: false };
  }
  sheet.appendRow(values);
  return { nuevo: true };
}

function deleteComercio_(documento) {
  var sheet = getComerciosSheet_();
  var row = findComercioRow_(sheet, documento);
  if (!row) return false;
  sheet.deleteRow(row);
  return true;
}

/**
 * Aprende del gasto guardado. Si el documento ya estaba mapeado se respeta el
 * mapeo existente (para no cambiar el alias sin querer).
 */
function learnComercio_(documento, nombre, categoria) {
  var doc = normalizeDoc_(documento);
  if (!doc) return null;

  var existing = findComercio_(doc);
  if (existing) {
    return { documento: doc, nombre: existing.nombre, categoria: existing.categoria, nuevo: false };
  }

  var name = cleanConcepto_(nombre);
  if (!name) return null;
  var cat = matchFromList_(categoria, readCategorias_()) || defaultCategoria_();
  saveComercio_(doc, name, cat);
  return { documento: doc, nombre: name, categoria: cat, nuevo: true };
}

function handleSaveComercio_(body) {
  var documento = normalizeDoc_(body.documento);
  if (!documento) return fail_('BAD_REQUEST', 'El CUIT/CUIL/DNI no es válido (7 a 11 dígitos).');

  var nombre = cleanConcepto_(body.nombre);
  if (!nombre) return fail_('BAD_REQUEST', 'El nombre no puede estar vacío.');

  var categoria = matchFromList_(body.categoria, readCategorias_());
  if (!categoria) return fail_('BAD_REQUEST', 'Elegí una categoría válida.');

  try {
    var saved = saveComercio_(documento, nombre, categoria);
    return ok_({
      documento: documento,
      nombre: nombre,
      categoria: categoria,
      nuevo: saved.nuevo,
      comercios: readComercios_()
    });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos guardar el comercio. Reintentá.', 'comercio: ' + (err && err.stack ? err.stack : err));
  }
}

function handleDeleteComercio_(body) {
  var documento = normalizeDoc_(body.documento);
  if (!documento) return fail_('BAD_REQUEST', 'El CUIT/CUIL/DNI no es válido (7 a 11 dígitos).');

  try {
    var deleted = deleteComercio_(documento);
    return ok_({ deleted: deleted, documento: documento, comercios: readComercios_() });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos borrar el comercio. Reintentá.', 'comercio: ' + (err && err.stack ? err.stack : err));
  }
}

/* ============================================================================
 * 7. Utilidades para ejecutar desde el editor
 * ========================================================================== */

function setup() {
  var lines = ['== setup =='];
  var spreadsheet;
  try {
    spreadsheet = getSpreadsheet_();
  } catch (err) {
    lines.push('FALLA: no se pudo abrir la planilla — ' + redact_(err.message || err));
    console.error(lines.join('\n'));
    return lines.join('\n');
  }

  var sheet = spreadsheet.getSheetByName(CONFIG.SHEET_NAME);
  var created = false;
  if (!sheet) {
    sheet = spreadsheet.insertSheet(CONFIG.SHEET_NAME);
    created = true;
  }
  var headersOk = ensureHeaders_(sheet);

  CONFIG.HEADERS.forEach(function (header, index) {
    var letter = columnLetter_(index);
    var range = sheet.getRange(letter + '2:' + letter);
    if (header === 'Compartido') {
      range.insertCheckboxes();
    } else {
      range.setNumberFormat(header === 'Monto' ? '#,##0.00' : '@');
    }
  });

  var widths = [110, 240, 120, 130, 130, 160, 110];
  CONFIG.HEADERS.forEach(function (header, index) {
    if (widths[index]) sheet.setColumnWidth(index + 1, widths[index]);
  });

  // Hoja de comercios (mapeo CUIT/CUIL/DNI -> nombre y categoría).
  var comerciosSheet = spreadsheet.getSheetByName(CONFIG.COMERCIOS_SHEET);
  var comerciosCreated = false;
  if (!comerciosSheet) {
    comerciosSheet = spreadsheet.insertSheet(CONFIG.COMERCIOS_SHEET);
    comerciosCreated = true;
  }
  var comerciosHeadersOk = ensureComerciosHeaders_(comerciosSheet);

  // Hoja de categorías editables (se siembra con CONFIG.CATEGORIES si es nueva).
  var categoriasSheet = spreadsheet.getSheetByName(CONFIG.CATEGORIAS_SHEET);
  var categoriasCreated = false;
  if (!categoriasSheet) {
    categoriasSheet = spreadsheet.insertSheet(CONFIG.CATEGORIAS_SHEET);
    categoriasCreated = true;
  }
  ensureCategoriasHeaders_(categoriasSheet);
  if (categoriasCreated) seedCategorias_(categoriasSheet);

  lines.push('Planilla: ' + (spreadsheet.getName() || '(sin nombre)') + ' (' + maskId_(spreadsheet.getId()) + ')');
  lines.push('Hoja "' + CONFIG.SHEET_NAME + '": ' + (created ? 'creada' : 'ya existía'));
  lines.push('Encabezados: ' + (headersOk ? 'OK' : 'escritos ahora'));
  lines.push('Formatos: A = texto, C = #,##0.00, fila 1 congelada');
  lines.push('Hoja "' + CONFIG.COMERCIOS_SHEET + '": ' + (comerciosCreated ? 'creada' : 'ya existía') +
    ' · encabezados ' + (comerciosHeadersOk ? 'OK' : 'escritos ahora'));
  lines.push('Hoja "' + CONFIG.CATEGORIAS_SHEET + '": ' + (categoriasCreated ? 'creada' : 'ya existía') +
    ' · ' + readCategorias_().length + ' categorías');
  console.log(lines.join('\n'));
  return lines.join('\n');
}

/**
 * Diagnóstico de configuración.
 *   selfTest()      -> no llama a Gemini (no consume cuota)
 *   selfTest(true)  -> hace 1 request real a Gemini
 */
function selfTest(runGemini) {
  var lines = [];
  var problems = [];
  var warnings = [];
  function line(text) { lines.push(text); }

  line('== Organizador Financiero — selfTest ' + VERSION + ' ==');
  line('Zona horaria del script: ' + scriptTimeZone_() + ' | Hoy: ' + todayIso_());
  line('');

  ['AUTHORIZED_EMAIL', 'GEMINI_API_KEY', 'GOOGLE_CLIENT_ID', 'SHEET_ID'].forEach(function (key) {
    var value = setting_(key);
    var source = settingSource_(key);
    var shown = '(vacío)';
    if (value) shown = key === 'AUTHORIZED_EMAIL' ? maskEmail_(value) : maskSecret_(value);
    line(key + ': ' + source + ' -> ' + shown);
    if (source.indexOf('FALTA') === 0) {
      if (key === 'GOOGLE_CLIENT_ID' || key === 'SHEET_ID') warnings.push(key + ' no está configurado.');
      else problems.push(key + ' no está configurado.');
    }
  });

  var email = setting_('AUTHORIZED_EMAIL');
  if (email && !isPlaceholder_(email) && email.indexOf('@') < 1) {
    problems.push('AUTHORIZED_EMAIL no parece un email válido.');
  }
  var apiKey = setting_('GEMINI_API_KEY');
  if (apiKey && !isPlaceholder_(apiKey) &&
      !/^(AIza[0-9A-Za-z_\-]{20,}|AQ\.[0-9A-Za-z_.\-]{20,})$/.test(apiKey)) {
    warnings.push('GEMINI_API_KEY no tiene un formato conocido (AIza… o AQ.…).');
  }
  var clientId = setting_('GOOGLE_CLIENT_ID');
  if (clientId && !isPlaceholder_(clientId) && !/\.apps\.googleusercontent\.com$/.test(clientId)) {
    warnings.push('GOOGLE_CLIENT_ID no termina en .apps.googleusercontent.com.');
  }

  try {
    var ss = getSpreadsheet_();
    line('');
    line('Planilla: ' + (ss.getName() || '(sin nombre)') + ' (' + maskId_(ss.getId()) + ')');
    line('Zona horaria de la planilla: ' + ss.getSpreadsheetTimeZone());
    if (ss.getSpreadsheetTimeZone() !== scriptTimeZone_()) {
      warnings.push('La planilla y el script tienen zonas horarias distintas.');
    }

    var sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
    if (!sheet) {
      line('Hoja "' + CONFIG.SHEET_NAME + '": NO EXISTE (se crea al guardar o al correr setup)');
      warnings.push('La hoja "' + CONFIG.SHEET_NAME + '" todavía no existe.');
    } else {
      var headers = sheet.getRange(1, 1, 1, CONFIG.HEADERS.length).getValues()[0].map(function (cell) {
        return String(cell === null || cell === undefined ? '' : cell).trim();
      });
      var headersOk = CONFIG.HEADERS.every(function (header, index) { return headers[index] === header; });
      line('Hoja "' + CONFIG.SHEET_NAME + '": ' + sheet.getLastRow() + ' filas | encabezados ' + (headersOk ? 'OK' : 'DESALINEADOS'));
      if (!headersOk) {
        line('  esperado: ' + CONFIG.HEADERS.join(' | '));
        line('  actual:   ' + headers.join(' | '));
        warnings.push('Los encabezados no coinciden: corré setup() para reescribirlos.');
      }
    }

    var categoriasSheet = ss.getSheetByName(CONFIG.CATEGORIAS_SHEET);
    if (!categoriasSheet) {
      line('Hoja "' + CONFIG.CATEGORIAS_SHEET + '": NO EXISTE (se crea al guardar o con setup)');
    } else {
      line('Hoja "' + CONFIG.CATEGORIAS_SHEET + '": ' + readCategorias_().length + ' categorías');
    }

    var comerciosSheet = ss.getSheetByName(CONFIG.COMERCIOS_SHEET);
    if (!comerciosSheet) {
      line('Hoja "' + CONFIG.COMERCIOS_SHEET + '": NO EXISTE (se crea al guardar un ticket con CUIT)');
    } else {
      line('Hoja "' + CONFIG.COMERCIOS_SHEET + '": ' + Math.max(0, comerciosSheet.getLastRow() - 1) + ' comercios memorizados');
    }
  } catch (err) {
    problems.push('No se pudo abrir la planilla: ' + redact_(err.message || err));
  }

  line('');
  try {
    GmailApp.getInboxUnreadCount();
    var candidatos = GmailApp.search(mailQuery_(), 0, CONFIG.MAIL_MAX_PER_RUN).length;
    line('Gmail: OK (' + candidatos + ' avisos candidatos en ' + CONFIG.MAIL_LOOKBACK_DAYS + ' días)');
  } catch (err) {
    line('Gmail: no autorizado o con error — ' + shortError_(err));
    warnings.push('Gmail sin permiso: corré diagMails() y aceptá el acceso.');
  }

  if (runGemini) {
    var probe = geminiPing_();
    line('Gemini: ' + (probe.ok ? 'OK (' + CONFIG.GEMINI_MODEL + ')' : 'FALLA — ' + probe.detail));
    if (!probe.ok) problems.push('Gemini no respondió: ' + probe.detail);
  } else {
    line('Gemini: OMITIDO (corré probarGemini() para probarlo; consume 1 request)');
  }

  line('');
  line('PROBLEMAS (' + problems.length + ')');
  problems.forEach(function (item) { line('  - ' + item); });
  line('ADVERTENCIAS (' + warnings.length + ')');
  warnings.forEach(function (item) { line('  - ' + item); });
  line('');
  line(problems.length === 0 ? 'RESULTADO: listo para usar.' : 'RESULTADO: faltan cosas para poder usarla.');

  console.log(lines.join('\n'));
  return lines.join('\n');
}

/**
 * Diagnóstico de la IA desde el menú de funciones (no recibe parámetros).
 * Prueba el modelo principal y el de respaldo y muestra el error exacto.
 */
function probarGemini() {
  var lines = [];
  var apiKey = setting_('GEMINI_API_KEY');
  lines.push('== prueba de Gemini (key: ' + maskSecret_(apiKey) + ') ==');

  if (isPlaceholder_(apiKey)) {
    lines.push('Falta GEMINI_API_KEY en las Propiedades del script.');
    console.log(lines.join('\n'));
    return lines.join('\n');
  }

  var chain = geminiModelChain_();
  var list = geminiListModels_(apiKey);
  if (!list.ok) {
    lines.push('ListModels: FALLA — ' + list.detail);
  } else {
    lines.push('ListModels: OK (' + list.models.length + ' modelos)');
    chain.forEach(function (model) {
      lines.push('  ' + model + ': ' + (list.models.indexOf(model) > -1 ? 'disponible' : 'NO disponible'));
    });
    lines.push('  familia disponible: ' + list.models.slice(0, 10).join(', '));
  }

  chain.forEach(function (model) {
    var started = Date.now();
    var result = geminiPing_(model);
    var elapsed = Date.now() - started;
    lines.push(model + ': ' + (result.ok ? 'OK' : 'FALLA — ' + result.detail) + ' (' + elapsed + ' ms)');
  });

  lines.push('');
  lines.push('orden que va a usar la app: ' + geminiModelChain_().join(' → '));
  lines.push('');
  lines.push('Si un modelo dice "NO disponible": copiá uno de la lista en CONFIG.GEMINI_MODEL.');
  lines.push('Si aparece HTTP 401/403: revisá la key (o usá una AIza restringida a Generative Language API).');
  lines.push('Si aparece HTTP 429/5xx: cuota o sobrecarga; reintentá.');

  console.log(lines.join('\n'));
  return lines.join('\n');
}

/** Modelos disponibles para la key (GET /v1beta/models). */
function geminiListModels_(apiKey) {
  try {
    var response = UrlFetchApp.fetch(CONFIG.GEMINI_ENDPOINT + '?pageSize=1000', {
      method: 'get',
      headers: { 'x-goog-api-key': apiKey },
      muteHttpExceptions: true
    });
    if (response.getResponseCode() !== 200) {
      return { ok: false, detail: 'HTTP ' + response.getResponseCode() + ' ' + redact_(response.getContentText()).slice(0, 200) };
    }
    var data = JSON.parse(response.getContentText());
    var models = (data.models || []).map(function (model) {
      return String(model.name || '').replace(/^models\//, '');
    }).filter(function (name) {
      return name.indexOf('gemini') === 0;
    });
    return { ok: true, models: models };
  } catch (err) {
    return { ok: false, detail: redact_(err.message || err) };
  }
}

/** Prueba real de generación con un modelo concreto. */
function geminiPing_(model) {
  model = model || CONFIG.GEMINI_MODEL;
  var apiKey = setting_('GEMINI_API_KEY');
  if (isPlaceholder_(apiKey)) return { ok: false, detail: 'falta la API key' };

  var url = CONFIG.GEMINI_ENDPOINT + '/' + encodeURIComponent(model) + ':generateContent';
  var payload = {
    contents: [{ role: 'user', parts: [{ text: 'Respondé solo con la palabra OK.' }] }],
    generationConfig: { temperature: 0, maxOutputTokens: CONFIG.GEMINI_MAX_OUTPUT_TOKENS }
  };

  var startedAt = Date.now();
  try {
    var response = UrlFetchApp.fetch(url, {
      method: 'post',
      contentType: 'application/json',
      headers: { 'x-goog-api-key': apiKey },
      payload: JSON.stringify(payload),
      muteHttpExceptions: true
    });
    var elapsed = Date.now() - startedAt;

    if (response.getResponseCode() !== 200) {
      geminiRecord_(model, false, elapsed);
      return { ok: false, detail: 'HTTP ' + response.getResponseCode() + ' ' + redact_(response.getContentText()).slice(0, 200) };
    }
    var data = JSON.parse(response.getContentText());
    var candidate = data && data.candidates && data.candidates[0];
    var parts = (candidate && candidate.content && candidate.content.parts) || [];
    var text = parts.map(function (part) { return part && part.text ? part.text : ''; }).join('').trim();
    geminiRecord_(model, !!text, elapsed);
    return { ok: !!text, detail: text ? '' : 'respuesta vacía; finishReason=' + (candidate && candidate.finishReason) };
  } catch (err) {
    geminiRecord_(model, false, Date.now() - startedAt);
    return { ok: false, detail: redact_(err.message || err) };
  }
}

/**
 * Auditoría de solo lectura de la planilla.
 * NO imprime importes ni conceptos: solo conteos y números de fila,
 * para poder pegar la salida en un chat sin filtrar datos personales.
 */
function auditSheet() {
  var lines = [];
  function line(text) { lines.push(text); }
  function finish() { console.log(lines.join('\n')); return lines.join('\n'); }

  line('== auditoría de la planilla (sin importes ni conceptos) ==');

  var ss;
  try {
    ss = getSpreadsheet_();
  } catch (err) {
    line('FALLA: no se pudo abrir la planilla — ' + redact_(err.message || err));
    return finish();
  }

  line('Planilla: ' + (ss.getName() || '(sin nombre)') + ' (' + maskId_(ss.getId()) + ')');
  line('Zona horaria: ' + ss.getSpreadsheetTimeZone() + ' | hoja esperada: "' + CONFIG.SHEET_NAME + '"');
  line('Hojas: ' + ss.getSheets().map(function (s) { return s.getName(); }).join(', '));

  var sheet = ss.getSheetByName(CONFIG.SHEET_NAME);
  if (!sheet) {
    line('FALLA: la hoja "' + CONFIG.SHEET_NAME + '" no existe.');
    return finish();
  }

  var lastRow = sheet.getLastRow();
  var lastColumn = Math.max(sheet.getLastColumn(), CONFIG.HEADERS.length);
  line('Filas: ' + lastRow + ' | columnas: ' + lastColumn);

  var headers = sheet.getRange(1, 1, 1, lastColumn).getValues()[0].map(function (cell) {
    return String(cell === null || cell === undefined ? '' : cell).trim();
  });
  var headersOk = CONFIG.HEADERS.every(function (header, index) { return headers[index] === header; });
  if (headersOk) {
    line('Encabezados OK');
  } else {
    line('Encabezados DESALINEADOS -> ' + headers.join(' | '));
    line('Esperados -> ' + CONFIG.HEADERS.join(' | '));
  }
  line('Fila congelada: ' + sheet.getFrozenRows());
  line('Formato A2: ' + sheet.getRange('A2').getNumberFormat() + ' | formato C2: ' + sheet.getRange('C2').getNumberFormat());

  if (lastRow < 2) {
    line('Sin datos todavía.');
    return finish();
  }

  var MAX_ROWS = 5000;
  var startRow = lastRow > MAX_ROWS ? lastRow - MAX_ROWS + 1 : 2;
  if (startRow > 2) line('Nota: se auditan las últimas ' + MAX_ROWS + ' filas.');

  var values = sheet.getRange(startRow, 1, lastRow - startRow + 1, lastColumn).getValues();

  var blank = 0;
  var badDate = 0;
  var badAmount = 0;
  var badCategory = 0;
  var badPerson = 0;
  var formulas = 0;
  var duplicates = 0;
  var review = [];
  var seen = {};

  values.forEach(function (row, index) {
    var rowNumber = startRow + index;
    var isBlank = row.every(function (cell) {
      return String(cell === null || cell === undefined ? '' : cell).trim() === '';
    });
    if (isBlank) {
      blank++;
      return;
    }

    var issues = [];

    var fecha = row[0];
    var fechaText = fecha instanceof Date
      ? Utilities.formatDate(fecha, scriptTimeZone_(), 'yyyy-MM-dd')
      : String(fecha === null || fecha === undefined ? '' : fecha).trim();
    if (!isValidIsoDate_(fechaText)) {
      badDate++;
      issues.push('fecha');
    }

    var monto = row[2];
    if (typeof monto !== 'number' || !isFinite(monto) || monto <= 0) {
      badAmount++;
      issues.push('monto');
    }

    var categoria = String(row[3] === null || row[3] === undefined ? '' : row[3]).trim();
    if (categoria && !matchFromList_(categoria, readCategorias_())) {
      badCategory++;
      issues.push('categoría');
    }

    var persona = String(row[4] === null || row[4] === undefined ? '' : row[4]).trim();
    if (persona && !matchFromList_(persona, CONFIG.PEOPLE)) {
      badPerson++;
      issues.push('quién');
    }

    row.forEach(function (cell) {
      if (typeof cell === 'string' && /^[=+\-@]/.test(cell)) {
        formulas++;
        issues.push('fórmula');
      }
    });

    var key = [
      fechaText,
      String(row[1] === null || row[1] === undefined ? '' : row[1]).trim(),
      String(monto),
      categoria,
      persona,
      String(row[6] === null || row[6] === undefined ? '' : row[6])
    ].join('|');
    if (seen[key]) {
      duplicates++;
      issues.push('duplicado');
    } else {
      seen[key] = true;
    }

    if (issues.length && review.length < 30) {
      review.push(rowNumber + ' (' + issues.join(', ') + ')');
    }
  });

  var dataRows = lastRow - startRow + 1 - blank;
  line('Filas vacías: ' + blank + ' | fechas inválidas: ' + badDate + ' | montos inválidos: ' + badAmount);
  line('Categorías fuera de lista: ' + badCategory + ' | personas fuera de lista: ' + badPerson);
  line('Celdas tipo fórmula (posible injection): ' + formulas + ' | duplicados exactos: ' + duplicates);
  line('Revisar filas: ' + (review.length ? review.join('; ') : 'ninguna'));
  line('Total de filas de datos: ' + dataRows);

  return finish();
}

/* ============================================================================
 * 8. Avisos por mail (Gmail)
 *
 * Por ahora solo el diagnóstico: lee los últimos días de correo, muestra qué
 * remitentes/asuntos hay y (opcional) prueba la extracción con IA. Con eso se
 * define qué se procesa después y con qué búsqueda.
 * ========================================================================== */

/** Cuenta con la que corre el script ('' si no se puede leer). */
function scriptOwnerEmail_() {
  try { return String(Session.getEffectiveUser().getEmail() || ''); } catch (err) { return ''; }
}

/** Búsqueda de Gmail. Se puede pisar con la Propiedad del script MAIL_QUERY. */
function mailQuery_(dias) {
  var ventana = Number(dias) > 0 ? Number(dias) : CONFIG.MAIL_LOOKBACK_DAYS;
  var base = ensureString_(setting_('MAIL_QUERY'));
  if (base.indexOf('newer_than:') > -1) return base;

  var filtros = base || readFuentes_().join(' OR ');
  return 'newer_than:' + ventana + 'd -in:spam -in:trash' + (filtros ? ' (' + filtros + ')' : '');
}

function ensureString_(value) {
  return String(value === null || value === undefined ? '' : value).trim();
}

/** Enmascara tarjetas/CBU y recorta: el diagnóstico no debe exponer números largos. */
function maskMailBody_(text, maxChars) {
  var s = collapseSpaces_(String(text || '').replace(/\r/g, ' '));
  s = s.replace(/\b(?:\d[ -]?){13,}\b/g, '****');
  var limit = Number(maxChars) > 0 ? Number(maxChars) : CONFIG.MAIL_SAMPLE_CHARS;
  if (s.length > limit) s = s.slice(0, limit) + '…';
  return s;
}

/** ¿El aviso tiene pinta de gasto? Devuelve la coincidencia (o ''). */
function mailLooksLikeExpense_(from, subject, body) {
  var haystack = normalizeKey_(ensureString_(from) + ' ' + ensureString_(subject) + ' ' + ensureString_(body).slice(0, 400));
  var listas = [CONFIG.MAIL_REMITENTES, CONFIG.MAIL_ASUNTOS];
  for (var l = 0; l < listas.length; l++) {
    var lista = listas[l] || [];
    for (var i = 0; i < lista.length; i++) {
      if (haystack.indexOf(normalizeKey_(lista[i])) > -1) return lista[i];
    }
  }
  return '';
}

/** ¿El texto menciona un importe? (señal fuerte de gasto). */
function mailHasAmount_(text) {
  return /(\$\s?\d|ARS\s?\d|(importe|total|monto)[^0-9]{0,15}\d)/i.test(String(text || ''));
}

/** Texto plano de un mail, listo para la IA. */
function mailToText_(message) {
  var from = ensureString_(message.getFrom());
  var subject = ensureString_(message.getSubject());
  var date = new Date();
  try { date = message.getDate() || date; } catch (err) { /* ignorado */ }
  var body = '';
  try { body = message.getPlainBody() || ''; } catch (err) { body = ''; }
  return [
    'De: ' + from,
    'Asunto: ' + subject,
    'Fecha: ' + Utilities.formatDate(date, scriptTimeZone_(), 'yyyy-MM-dd HH:mm'),
    '',
    collapseSpaces_(body).slice(0, CONFIG.MAIL_MAX_TEXTO)
  ].join('\n');
}

function buildMailPrompt_() {
  return [
    'Sos un asistente experto en leer avisos de compras, pagos y débitos de bancos, tarjetas y billeteras de Argentina (Uber, PedidosYa, Mercado Pago, homebanking, etc.).',
    'El texto es un mail o una notificación. Extraé el gasto y devolvé SOLO el JSON solicitado.',
    '',
    'Reglas:',
    '- El importe puede estar en el asunto (ej.: "Movimiento Galicia Pagaste: $46.000").',
    '- Si dice "Pagaste", "Consumo", "Débito" o "Compraste", ES un gasto.',
    '- Si dice "Recibiste plata", "te envió", "acreditación", "reintegro" o "transferencia a tu favor", NO es un gasto.',
    '- Si dice "Realizaste una transferencia" (o "Transferencia realizada") con destinatario e importe: ES un gasto. concepto = destinatario, monto = importe, fecha = la indicada.',
    '- Los resúmenes de tarjeta o cuenta ("Saldo en pesos", "Pago mínimo", "vence el") NO son gastos.',
    '- Si el aviso NO es un gasto (resumen sin importe, publicidad, aviso de seguridad o de vencimiento), usá concepto "No es un gasto" y monto 0.',
    '- fecha: fecha de la operación en formato YYYY-MM-DD. Si no figura, usá ' + todayIso_() + '.',
    '- concepto: comercio o motivo, corto y legible (máx. 60 caracteres). Ej.: "A TIENDA DE CAFE" → "Tienda de Café"; "PEDIDOSYA*LA PASA" → "PedidosYa". Sin números de tarjeta, cupón ni operación.',
    '- monto: total cobrado en pesos, como número con punto decimal y sin separador de miles. Si hay propina o cuotas, usá el total.',
    '- categoria: exactamente una de: ' + readCategorias_().join(', ') + '.',
    '- persona: exactamente una de: ' + CONFIG.PEOPLE.join(', ') + '. Si no se puede determinar, usá "' + CONFIG.PEOPLE[0] + '".',
    '- documento: CUIT/CUIL del comercio si aparece, solo dígitos.'
  ].join('\n');
}

/**
 * Diagnóstico de avisos por mail. Se corre desde el editor de Apps Script:
 *   diagMails()      -> remitentes, asuntos y muestras (sin IA, no consume cuota)
 *   diagMails(true)  -> además prueba la extracción con IA en 3 avisos
 */
function diagMails(conIA) {
  var lines = [];
  var problemas = [];
  function line(text) { lines.push(text); }

  line('== Organizador Financiero — diagnóstico de mails ' + VERSION + ' ==');
  line('Cuenta del script: ' + (maskEmail_(scriptOwnerEmail_()) || '(no se pudo leer)'));
  line('Búsqueda: ' + mailQuery_());

  // Estado de la autorización: si falta el permiso de Gmail, acá va el link.
  try {
    var auth = ScriptApp.getAuthorizationInfo(ScriptApp.AuthMode.FULL);
    var estado = String(auth.getAuthorizationStatus());
    var url = auth.getAuthorizationUrl();
    line('Autorización: ' + estado + (url ? ' · conceder: ' + url : ''));
  } catch (err) {
    line('Autorización: no se pudo consultar (' + shortError_(err) + ')');
  }
  line('');

  var threads = [];
  try {
    GmailApp.getInboxUnreadCount(); // fuerza el chequeo de permiso
    threads = GmailApp.search(mailQuery_(), 0, CONFIG.MAIL_MAX_PER_RUN);
  } catch (err) {
    problemas.push('Gmail: ' + shortError_(err));
    line('Gmail: FALLA — ' + shortError_(err));
    line('  Solución: volvé a ejecutar esta función y aceptá el permiso de Gmail.');
  }

  if (!threads.length && !problemas.length) {
    line('No encontramos mails con esa búsqueda.');
    line('  · Si los avisos llegan a otra cuenta, reenvialos a esta misma casilla.');
    line('  · Podés ampliar la búsqueda con la Propiedad del script MAIL_QUERY');
    line('    (ej.: newer_than:15d desde:banco.com).');
  }

  var porRemitente = {};
  var muestras = [];
  var total = 0;
  var conImporte = 0;

  threads.forEach(function (thread) {
    var messages = [];
    try { messages = thread.getMessages() || []; } catch (err) { messages = []; }
    if (!messages.length) return;

    // Solo el último mensaje del hilo (el aviso original suele ser el primero,
    // pero el último es el que tiene el estado final del envío).
    var message = messages[messages.length - 1];
    total++;

    var from = ensureString_(message.getFrom());
    var subject = ensureString_(message.getSubject());
    var body = '';
    try { body = message.getPlainBody() || ''; } catch (err) { body = ''; }

    var dominio = (from.match(/@([^>\s]+)/) || [])[1] || from;
    porRemitente[dominio] = (porRemitente[dominio] || 0) + 1;

    var importe = mailHasAmount_(body + ' ' + subject);
    if (importe) conImporte++;

    if (muestras.length < 5) {
      muestras.push({
        from: from,
        subject: subject,
        date: new Date(),
        importe: importe,
        coincide: mailLooksLikeExpense_(from, subject, body),
        body: maskMailBody_(body),
        message: message
      });
    }
  });

  line('Mails analizados: ' + total + ' · con importe: ' + conImporte);
  line('');
  line('Remitentes (top 10):');
  if (!Object.keys(porRemitente).length) line('  (ninguno)');
  Object.keys(porRemitente)
    .sort(function (a, b) { return porRemitente[b] - porRemitente[a]; })
    .slice(0, 10)
    .forEach(function (dominio) { line('  ' + dominio + ': ' + porRemitente[dominio]); });

  line('');
  line('Muestras (' + muestras.length + '):');
  muestras.forEach(function (m, i) {
    var fecha = '';
    try { fecha = Utilities.formatDate(m.message.getDate(), scriptTimeZone_(), 'yyyy-MM-dd HH:mm'); } catch (err) { fecha = ''; }
    line('  [' + (i + 1) + '] ' + fecha + ' · ' + m.from);
    line('      Asunto: ' + m.subject.slice(0, 120));
    line('      Importe: ' + (m.importe ? 'sí' : 'no') + ' · Coincide con la lista: ' + (m.coincide || 'no'));
    line('      Texto: ' + m.body);
    line('');
  });

  if (conIA && muestras.length) {
    line('== Prueba de extracción con IA (3 avisos) ==');
    muestras.slice(0, 3).forEach(function (m, i) {
      var result = geminiExtractText_(mailToText_(m.message));
      if (!result.ok) {
        line('  [' + (i + 1) + '] FALLA — ' + result.message + (result.detail ? ' (' + result.detail + ')' : ''));
        return;
      }
      var normalizado = normalizeExtraction_(result.data);
      var d = normalizado.data;
      line('  [' + (i + 1) + '] ' + d.fecha + ' · ' + (d.concepto || '(sin concepto)') + ' · ' + d.monto + ' · ' + d.categoria +
        (d.documento ? ' · doc ' + formatDoc_(d.documento) : ''));
      if (normalizado.warnings.length) line('      Avisos: ' + normalizado.warnings.join(' '));
    });
    line('');
  } else if (muestras.length) {
    line('Sugerencia: corré diagMails(true) para probar la extracción con IA (consume 3 requests).');
    line('');
  }

  line('PROBLEMAS (' + problemas.length + ')');
  problemas.forEach(function (item) { line('  - ' + item); });
  line('');
  line('RESULTADO: ' + (problemas.length ? 'revisar' : 'ok'));

  console.log(lines.join('\n'));
  return lines.join('\n');
}

/** Hoja "Pendientes": avisos ya interpretados, esperando confirmación. */
function getPendientesSheet_() {
  var spreadsheet = getSpreadsheet_();
  var sheet = spreadsheet.getSheetByName(CONFIG.PENDIENTES_SHEET);
  var created = false;
  if (!sheet) {
    sheet = spreadsheet.insertSheet(CONFIG.PENDIENTES_SHEET);
    created = true;
  }
  if (created || sheet.getLastRow() === 0) {
    var headers = CONFIG.PENDIENTES_HEADERS;
    sheet.getRange(1, 1, 1, headers.length).setValues([headers]);
    sheet.getRange(1, 1, 1, headers.length).setFontWeight('bold').setBackground('#0f1720').setFontColor('#f5b301');
    sheet.getRange('A2:' + columnLetter_(headers.length)).setNumberFormat('@');
    sheet.setFrozenRows(1);
    [100, 200, 100, 120, 100, 130, 220, 220, 100, 140].forEach(function (width, i) {
      if (width) sheet.setColumnWidth(i + 1, width);
    });
  }
  return sheet;
}

/** Ids de mail ya procesados (para no duplicar). */
function readMailIds_(sheet) {
  var seen = {};
  var last = sheet.getLastRow();
  if (last < 2) return seen;
  var col = CONFIG.PENDIENTES_HEADERS.indexOf('MailId') + 1;
  var values = sheet.getRange(2, col, last - 1, 1).getValues();
  values.forEach(function (row) {
    var id = ensureString_(row[0]);
    if (id) seen[id] = true;
  });
  return seen;
}

/**
 * Lee los avisos nuevos, los interpreta con IA y los deja en "Pendientes".
 *   procesarMails()      -> hasta MAIL_MAX_PER_RUN avisos
 *   procesarMails(50)    -> hasta 50
 * Devuelve un resumen; se puede correr a mano o desde un disparador cada 10 min.
 */
function procesarMails(max) {
  var resumen = { ok: true, revisados: 0, pendientes: 0, ignorados: 0, repetidos: 0, errores: [] };
  var tope = Number(max) > 0 ? Number(max) : CONFIG.MAIL_MAX_PER_RUN;

  var threads = [];
  try {
    threads = GmailApp.search(mailQuery_(), 0, tope);
  } catch (err) {
    return { ok: false, error: 'GMAIL', message: 'No pudimos leer Gmail: ' + shortError_(err) };
  }

  var sheet = getPendientesSheet_();
  var yaVistos = readMailIds_(sheet);
  var filas = [];

  threads.forEach(function (thread) {
    var messages = [];
    try { messages = thread.getMessages() || []; } catch (err) { messages = []; }
    if (!messages.length) return;

    var message = messages[messages.length - 1];
    var mailId = '';
    try { mailId = ensureString_(message.getHeader('Message-ID')); } catch (err) { mailId = ''; }
    if (!mailId) {
      try { mailId = 'id:' + message.getId(); } catch (err) { mailId = ''; }
    }
    if (!mailId) return;
    if (yaVistos[mailId]) { resumen.repetidos++; return; }

    resumen.revisados++;
    var result = geminiExtractText_(mailToText_(message));
    if (!result.ok) {
      resumen.errores.push(shortError_(result.message));
      return;
    }

    var norm = normalizeExtraction_(result.data);
    var d = norm.data;
    var esGasto = d.monto > 0 && normalizeKey_(d.concepto) !== 'no es un gasto';
    var origen = '';
    try { origen = ensureString_(message.getSubject()).slice(0, 120); } catch (err) { origen = ''; }

    yaVistos[mailId] = true;
    if (!esGasto) { resumen.ignorados++; }
    else { resumen.pendientes++; }

    filas.push([
      sanitizeCell_(d.fecha),
      d.concepto,
      d.monto,
      sanitizeCell_(d.categoria),
      sanitizeCell_(d.persona),
      sanitizeCell_(d.documento),
      sanitizeCell_(origen),
      sanitizeCell_(mailId),
      esGasto ? 'pendiente' : 'ignorado',
      sanitizeCell_(timestamp_())
    ]);
  });

  if (filas.length) {
    var startRow = sheet.getLastRow() + 1;
    var range = sheet.getRange(startRow, 1, filas.length, CONFIG.PENDIENTES_HEADERS.length);
    range.setNumberFormats(filas.map(function () {
      return CONFIG.PENDIENTES_HEADERS.map(function (header) {
        if (header === 'Monto') return '#,##0.00';
        return '@';
      });
    }));
    range.setValues(filas);
    SpreadsheetApp.flush();
  }

  var lines = [
    '== procesarMails ==',
    'Búsqueda: ' + mailQuery_(),
    'Revisados: ' + resumen.revisados + ' · nuevos pendientes: ' + resumen.pendientes +
      ' · ignorados: ' + resumen.ignorados + ' · ya procesados: ' + resumen.repetidos
  ];
  if (resumen.errores.length) lines.push('Errores: ' + resumen.errores.join(' | '));
  lines.push('RESULTADO: ' + ((resumen.errores.length || !resumen.ok) ? 'revisar' : 'ok'));
  console.log(lines.join('\n'));
  resumen.texto = lines.join('\n');
  return resumen;
}

/** Crea (o repara) el disparador cada 10 minutos. Correr una vez. */
function instalarTriggerMails() {
  try {
    ScriptApp.getProjectTriggers().forEach(function (trigger) {
      if (trigger.getHandlerFunction() === 'procesarMails') ScriptApp.deleteTrigger(trigger);
    });
    ScriptApp.newTrigger('procesarMails').timeBased().everyMinutes(10).create();
  } catch (err) {
    var faltan = 'No pudimos crear el disparador: ' + shortError_(err) +
      ' — falta el permiso de activadores (script.scriptapp). Volvé a ejecutar esta función y aceptá el permiso.';
    console.log(faltan);
    return faltan;
  }
  var listo = 'Listo: procesarMails() va a correr cada 10 minutos.';
  console.log(listo);
  return listo;
}

/** Saca el disparador automático. */
function quitarTriggerMails() {
  try {
    var borrados = 0;
    ScriptApp.getProjectTriggers().forEach(function (trigger) {
      if (trigger.getHandlerFunction() === 'procesarMails') { ScriptApp.deleteTrigger(trigger); borrados++; }
    });
    return 'Disparadores borrados: ' + borrados;
  } catch (err) {
    return 'No pudimos consultar los disparadores: ' + shortError_(err);
  }
}

/** Filas pendientes (estado 'pendiente') listas para mostrar en la app. */
function readPendientes_() {
  var sheet = getPendientesSheet_();
  var last = sheet.getLastRow();
  if (last < 2) return [];

  var values = sheet.getRange(2, 1, last - 1, CONFIG.PENDIENTES_HEADERS.length).getValues();
  var categorias = readCategorias_();
  var list = [];

  values.forEach(function (row, index) {
    if (normalizeKey_(row[8]) !== 'pendiente') return;
    var monto = parseAmount_(row[2]);
    if (!isFinite(monto) || monto <= 0) return;

    var fecha = String(row[0] === null || row[0] === undefined ? '' : row[0]).trim();
    if (!isValidIsoDate_(fecha)) {
      try { fecha = Utilities.formatDate(new Date(row[0]), scriptTimeZone_(), 'yyyy-MM-dd'); } catch (err) { fecha = todayIso_(); }
    }

    list.push({
      row: index + 2,
      fecha: fecha,
      concepto: cleanConcepto_(row[1]),
      monto: monto,
      categoria: matchFromList_(row[3], categorias) || defaultCategoria_(categorias),
      persona: matchFromList_(row[4], CONFIG.PEOPLE) || CONFIG.PEOPLE[0],
      documento: normalizeDoc_(row[5]),
      origen: collapseSpaces_(row[6]).slice(0, 120)
    });
  });

  return list.slice(0, 50);
}

function pendienteRow_(sheet, row) {
  if (!(row >= 2 && row <= 1000000)) return { ok: false, message: 'La fila no es válida.' };
  if (row > sheet.getLastRow()) return { ok: false, message: 'Ese aviso ya no está.' };
  var values = sheet.getRange(row, 1, 1, CONFIG.PENDIENTES_HEADERS.length).getValues()[0];
  if (normalizeKey_(values[8]) !== 'pendiente') return { ok: false, message: 'Ese aviso ya se procesó.' };
  return { ok: true, values: values };
}

/** Guarda el aviso en la hoja Gastos y marca la fila como confirmada. */
function handleConfirmarPendiente_(body) {
  var row = Number(body.row);
  var lock = LockService.getScriptLock();
  if (!lock.tryLock(CONFIG.LOCK_TIMEOUT_MS)) {
    return fail_('BUSY', 'El servidor está ocupado. Reintentá en unos segundos.');
  }

  try {
    var sheet = getPendientesSheet_();
    var found = pendienteRow_(sheet, row);
    if (!found.ok) return fail_('CONFLICT', found.message);

    var values = found.values;
    var parsed = parseExpense_({
      fecha: values[0],
      concepto: values[1],
      monto: values[2],
      categoria: values[3],
      persona: values[4],
      documento: values[5],
      compartido: false
    });
    if (!parsed.ok) return fail_('BAD_REQUEST', 'No pudimos guardarlo: ' + parsed.error);

    var gastos = getSheet_();
    var nuevaFila = gastos.getLastRow() + 1;
    var range = gastos.getRange(nuevaFila, 1, 1, CONFIG.HEADERS.length);
    range.setNumberFormats([rowFormats_()]);
    range.setValues([buildRowValues_({
      fecha: parsed.fecha,
      concepto: parsed.concepto,
      monto: parsed.monto,
      categoria: parsed.categoria,
      persona: parsed.persona,
      registro: timestamp_(),
      compartido: parsed.compartido
    })]);

    sheet.getRange(row, 9).setValue('confirmado');
    var comercio = parsed.documento ? learnComercio_(parsed.documento, parsed.concepto, parsed.categoria) : null;
    learnCategoriaPorNombre_(parsed.concepto, parsed.categoria);
    SpreadsheetApp.flush();

    return ok_({
      row: nuevaFila,
      fecha: parsed.fecha,
      monto: parsed.monto,
      comercio: comercio,
      pendientes: readPendientes_()
    });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos confirmar el aviso. Reintentá.', 'confirmar: ' + (err && err.stack ? err.stack : err));
  } finally {
    lock.releaseLock();
  }
}

/** Marca un aviso como descartado (no toca la hoja Gastos). */
function handleDescartarPendiente_(body) {
  var row = Number(body.row);
  try {
    var sheet = getPendientesSheet_();
    var found = pendienteRow_(sheet, row);
    if (!found.ok) return fail_('CONFLICT', found.message);
    sheet.getRange(row, 9).setValue('descartado');
    SpreadsheetApp.flush();
    return ok_({ descartado: true, pendientes: readPendientes_() });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos descartar el aviso. Reintentá.', 'descartar: ' + (err && err.stack ? err.stack : err));
  }
}

/** Cambia la categoría de un aviso pendiente (y la recuerda para la próxima). */
function handleActualizarPendiente_(body) {
  var row = Number(body.row);
  var categoria = matchFromList_(body.categoria, readCategorias_());
  if (!categoria) return fail_('BAD_REQUEST', 'Elegí una categoría válida.');

  try {
    var sheet = getPendientesSheet_();
    var found = pendienteRow_(sheet, row);
    if (!found.ok) return fail_('CONFLICT', found.message);

    sheet.getRange(row, 4).setValue(sanitizeCell_(categoria));
    learnCategoriaPorNombre_(found.values[1], categoria);
    SpreadsheetApp.flush();

    return ok_({ row: row, categoria: categoria, pendientes: readPendientes_() });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos actualizar el aviso. Reintentá.', 'actualizar: ' + (err && err.stack ? err.stack : err));
  }
}

/** Marca el aviso como confirmado o descartado sin volver a guardarlo. */
function handleResolverPendiente_(body) {
  var row = Number(body.row);
  var estado = normalizeKey_(body.estado);
  if (estado !== 'confirmado' && estado !== 'descartado') {
    return fail_('BAD_REQUEST', 'Estado inválido.');
  }

  try {
    var sheet = getPendientesSheet_();
    var found = pendienteRow_(sheet, row);
    if (!found.ok) return fail_('CONFLICT', found.message);

    sheet.getRange(row, 9).setValue(estado);
    SpreadsheetApp.flush();
    return ok_({ row: row, estado: estado, pendientes: readPendientes_() });
  } catch (err) {
    return fail_('INTERNAL', 'No pudimos actualizar el aviso. Reintentá.', 'resolver: ' + (err && err.stack ? err.stack : err));
  }
}

/* ============================================================================
 * 9. Fuentes de mails: qué patrones de Gmail se miran (hoja "Fuentes")
 * ========================================================================== */

function getFuentesSheet_() {
  var spreadsheet = getSpreadsheet_();
  var sheet = spreadsheet.getSheetByName(CONFIG.FUENTES_SHEET);
  var created = false;
  if (!sheet) {
    sheet = spreadsheet.insertSheet(CONFIG.FUENTES_SHEET);
    created = true;
  }
  var headers = CONFIG.FUENTES_HEADERS;
  var current = sheet.getRange(1, 1, 1, headers.length).getValues()[0].map(function (cell) {
    return String(cell === null || cell === undefined ? '' : cell).trim();
  });
  var matches = headers.every(function (header, index) { return current[index] === header; });

  if (created || !matches) {
    var headerRange = sheet.getRange(1, 1, 1, headers.length);
    headerRange.setValues([headers]);
    headerRange.setFontWeight('bold');
    headerRange.setBackground('#0f1720');
    headerRange.setFontColor('#f5b301');
    headerRange.setNumberFormat('@');
    sheet.getRange('A2:' + columnLetter_(headers.length)).setNumberFormat('@');
    [320, 80, 80, 100, 220].forEach(function (width, i) {
      if (width) sheet.setColumnWidth(i + 1, width);
    });
    sheet.setFrozenRows(1);
  }

  if (created || sheet.getLastRow() < 2) seedFuentes_(sheet);
  return sheet;
}

/** Siembra la hoja con los patrones de CONFIG (todos activos). */
function seedFuentes_(sheet) {
  if (sheet.getLastRow() >= 2) return;
  var filas = (CONFIG.MAIL_FILTROS || []).map(function (patron) {
    return [sanitizeCell_(patron), 'TRUE', '', '', ''];
  });
  if (!filas.length) return;
  sheet.getRange(2, 1, filas.length, CONFIG.FUENTES_HEADERS.length).setValues(filas);
}

function activo_(value) {
  var key = normalizeKey_(value);
  if (!key) return true; // vacío = activo
  if (key === 'false' || key === 'no' || key === '0' || key === 'no ' || key === 'desactivado') return false;
  return true;
}

/** Patrones activos (los que se usan en la búsqueda de Gmail). */
function readFuentes_() {
  var patrones = [];
  try {
    var sheet = getFuentesSheet_();
    var last = sheet.getLastRow();
    if (last >= 2) {
      var values = sheet.getRange(2, 1, last - 1, 2).getValues();
      values.forEach(function (row) {
        var patron = ensureString_(row[0]);
        if (!patron || !activo_(row[1])) return;
        patrones.push(patron);
      });
    }
  } catch (err) {
    patrones = [];
  }
  if (!patrones.length) patrones = (CONFIG.MAIL_FILTROS || []).slice();
  return patrones;
}

/**
 * Diagnóstico de fuentes: cuántos mails trae cada patrón en los últimos N días.
 *   diagFiltros()     -> 90 días
 *   diagFiltros(30)   -> 30 días
 * Actualiza las columnas "Mails" y "Último" de la hoja Fuentes.
 */
function diagFiltros(dias) {
  var ventana = Number(dias) > 0 ? Number(dias) : 90;
  var lines = ['== Diagnóstico de fuentes de mails (' + ventana + ' días) =='];
  var problemas = [];
  var sinUso = [];

  var sheet;
  try {
    sheet = getFuentesSheet_();
  } catch (err) {
    lines.push('No pudimos abrir la hoja "' + CONFIG.FUENTES_SHEET + '": ' + shortError_(err));
    console.log(lines.join('\n'));
    return lines.join('\n');
  }

  var last = sheet.getLastRow();
  var valores = last >= 2 ? sheet.getRange(2, 1, last - 1, 2).getValues() : [];
  var resultados = [];

  valores.forEach(function (row) {
    var patron = ensureString_(row[0]);
    if (!patron) return;
    var activo = activo_(row[1]);
    var cantidad = 0;
    var ultimo = '';
    try {
      var threads = GmailApp.search(patron + ' newer_than:' + ventana + 'd', 0, 50);
      cantidad = threads.length;
      if (cantidad) {
        var mensajes = threads[0].getMessages();
        if (mensajes.length) ultimo = Utilities.formatDate(mensajes[mensajes.length - 1].getDate(), scriptTimeZone_(), 'yyyy-MM-dd');
      }
    } catch (err) {
      problemas.push(patron + ': ' + shortError_(err));
    }
    resultados.push([cantidad ? String(cantidad) + (cantidad >= 50 ? '+' : '') : '0', ultimo]);
    if (activo && !cantidad) sinUso.push(patron);
    lines.push('  ' + (activo ? '✔' : '·') + ' ' + patron + ' → ' + (cantidad || 0) + ' mails' + (ultimo ? ' (último ' + ultimo + ')' : ''));
  });

  if (resultados.length) {
    sheet.getRange(2, 3, resultados.length, 2).setValues(resultados);
  }

  lines.push('');
  if (sinUso.length) {
    lines.push('Sin uso en ' + ventana + ' días (podés poner Activo = FALSE):');
    sinUso.forEach(function (patron) { lines.push('  - ' + patron); });
  } else {
    lines.push('Todas las fuentes activas trajeron mails.');
  }
  lines.push('');
  lines.push('PROBLEMAS (' + problemas.length + ')');
  problemas.forEach(function (item) { lines.push('  - ' + item); });
  lines.push('');
  lines.push('RESULTADO: ' + (problemas.length ? 'revisar' : 'ok'));

  console.log(lines.join('\n'));
  return lines.join('\n');
}

/**
 * Búsqueda libre en Gmail, para descubrir qué manda el banco.
 *   diagBuscar()                       -> transferencias (90 días)
 *   diagBuscar('from:galicia')         -> todo lo del banco
 *   diagBuscar('subject:resumen', 180) -> resúmenes de los últimos 6 meses
 */
function diagBuscar(texto, dias) {
  var ventana = Number(dias) > 0 ? Number(dias) : 90;
  var filtro = ensureString_(texto) || 'transferencia OR transferencias OR enviaste OR resumen';
  var query = 'newer_than:' + ventana + 'd -in:spam -in:trash (' + filtro + ')';

  var lines = ['== Búsqueda de mails =='];
  lines.push('Consulta: ' + query);
  lines.push('');

  var threads = [];
  try {
    threads = GmailApp.search(query, 0, CONFIG.MAIL_MAX_PER_RUN);
  } catch (err) {
    lines.push('Gmail: FALLA — ' + shortError_(err));
    console.log(lines.join('\n'));
    return lines.join('\n');
  }

  lines.push('Encontrados: ' + threads.length);
  lines.push('');
  threads.slice(0, 8).forEach(function (thread, i) {
    var messages = [];
    try { messages = thread.getMessages() || []; } catch (err) { messages = []; }
    if (!messages.length) return;
    var message = messages[messages.length - 1];
    var body = '';
    try { body = message.getPlainBody() || ''; } catch (err) { body = ''; }
    var fecha = '';
    try { fecha = Utilities.formatDate(message.getDate(), scriptTimeZone_(), 'yyyy-MM-dd HH:mm'); } catch (err) { fecha = ''; }
    lines.push('[' + (i + 1) + '] ' + fecha + ' · ' + ensureString_(message.getFrom()));
    lines.push('    Asunto: ' + ensureString_(message.getSubject()).slice(0, 120));
    lines.push('    Texto: ' + maskMailBody_(body, 400));
    lines.push('');
  });

  if (!threads.length) {
    lines.push('No hay mails con esa búsqueda. Si el banco no manda nada, la alternativa');
    lines.push('es importar el archivo de movimientos (CSV/Excel del homebanking).');
  }

  console.log(lines.join('\n'));
  return lines.join('\n');
}

/**
 * Agrega a la hoja "Fuentes" los patrones nuevos de CONFIG.MAIL_FILTROS.
 * Correr después de cada actualización que sume fuentes (no duplica).
 */
function actualizarFuentesMails() {
  var sheet = getFuentesSheet_();
  var last = sheet.getLastRow();
  var existentes = {};
  if (last >= 2) {
    sheet.getRange(2, 1, last - 1, 1).getValues().forEach(function (row) {
      var patron = ensureString_(row[0]);
      if (patron) existentes[normalizeKey_(patron)] = true;
    });
  }

  var nuevas = [];
  (CONFIG.MAIL_FILTROS || []).forEach(function (patron) {
    if (existentes[normalizeKey_(patron)]) return;
    nuevas.push([sanitizeCell_(patron), 'TRUE', '', '', '']);
  });

  if (nuevas.length) {
    var start = sheet.getLastRow() + 1;
    sheet.getRange(start, 1, nuevas.length, CONFIG.FUENTES_HEADERS.length).setValues(nuevas);
    SpreadsheetApp.flush();
  }

  var msg = nuevas.length
    ? 'Fuentes nuevas: ' + nuevas.length + ' → ' + nuevas.map(function (f) { return f[0]; }).join(' · ')
    : 'No había fuentes nuevas para agregar.';
  console.log(msg);
  return msg;
}
