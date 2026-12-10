/**
 * CLIENTE WHATSAPP — @whiskeysockets/baileys
 * ─────────────────────────────────────────────────────────────
 * Sin Chrome, sin Puppeteer. Conexion directa via WebSocket.
 *
 * Caracteristicas:
 *  - QR en terminal al primer arranque
 *  - Sesion persistente en .baileys_auth/ (no pide QR al reiniciar)
 *  - Solo procesa mensajes NUEVOS (>= timestamp de arranque)
 *  - Exporta la misma interfaz que meta_wa_client.js
 */

const {
    default: makeWASocket,
    useMultiFileAuthState,
    DisconnectReason,
    fetchLatestBaileysVersion,
    fetchLatestWaWebVersion,
    downloadMediaMessage,
    isJidGroup,
    Browsers,
} = require('@whiskeysockets/baileys');
const { Boom }   = require('@hapi/boom');
const qrcode     = require('qrcode-terminal');
const EventEmitter = require('events');
const logger     = require('./logger');

// Timestamp de corte (segundos Unix): se actualiza al momento exacto en que se abre/vincula
// la sesion de WhatsApp para NO procesar ni responder ningun chat antiguo previo a la vinculacion.
let activeCutoffTimestamp = Math.floor(Date.now() / 1000);

// Cache de mensajes raw para descarga de media
const rawMessageCache = new Map();

// Cache de verificacion de numeros onWhatsApp (evita consultas repetitivas que disparan anti-spam)
const registeredCache = new Map();
const REGISTERED_CACHE_TTL_MS = 24 * 60 * 60 * 1000; // 24 horas

// Cola global de envio para evitar rafagas simultaneas desde distintos servicios
let sendQueue = Promise.resolve();
let lastSendAt = 0;
const MIN_GLOBAL_SEND_GAP_MS = 1200;

const sleep = (ms) => new Promise(r => setTimeout(r, ms));
const randBetween = (min, max) => Math.floor(Math.random() * (max - min + 1)) + min;

// Emitter interno de mensajes nuevos — index.js se suscribe aqui
const messageEmitter = new EventEmitter();
messageEmitter.setMaxListeners(20);

// Socket activo y estado de conexion
let sock = null;
let isConnected = false;
let isReconnecting = false;  // lock para evitar reconexiones simultaneas
let qrCount = 0;             // contador de QRs generados sin exito

// Promesa que se resuelve cuando el cliente esta listo
let readyResolve;
const readyPromise = new Promise(resolve => { readyResolve = resolve; });

// Logger silencioso para Baileys (evita spam de pino en consola)
const baileysLogger = {
    level: 'silent',
    fatal : () => {}, error : () => {}, warn  : () => {},
    info  : () => {}, debug : () => {}, trace : () => {},
    child : () => baileysLogger,
};

// ─── Resolucion de version de WhatsApp Web ─────────────────────────────────────
// El error 405 (Connection Failure) ocurre cuando WhatsApp rechaza la version enviada.
// Orden: 1) WA_VERSION en .env  2) version viva de web.whatsapp.com  3) repo Baileys  4) default de la libreria
let consecutive405 = 0;

async function resolveWaVersion() {
    const envVersion = (process.env.WA_VERSION || '').trim();
    if (/^\d+\.\d+\.\d+$/.test(envVersion)) {
        const v = envVersion.split('.').map(Number);
        logger.info(`[WA] Version WhatsApp Web (WA_VERSION .env): ${v.join('.')}`);
        return v;
    }
    try {
        const web = await fetchLatestWaWebVersion();
        if (web?.isLatest && web.version) {
            logger.info(`[WA] Version WhatsApp Web (en vivo): ${web.version.join('.')}`);
            return web.version;
        }
        logger.warn(`[WA] No se pudo obtener version en vivo de web.whatsapp.com${web?.error ? ` (${web.error.message || web.error})` : ''}.`);
    } catch (e) {
        logger.warn(`[WA] Error obteniendo version en vivo: ${e.message}`);
    }
    try {
        const repo = await fetchLatestBaileysVersion();
        if (repo?.isLatest && repo.version) {
            logger.info(`[WA] Version WhatsApp Web (repo Baileys): ${repo.version.join('.')}`);
            return repo.version;
        }
    } catch (_) {}
    logger.warn('[WA] Usando version por defecto de la libreria Baileys.');
    return undefined; // makeWASocket usa su version interna
}

// ─── Conexion ──────────────────────────────────────────────────────────────────
async function connect() {
    // Evitar multiples conexiones simultaneas
    if (isReconnecting) {
        logger.warn('[WA] connect() ignorado: ya hay una reconexion en curso.');
        return;
    }
    isReconnecting = true;

    try {
        const { state, saveCreds } = await useMultiFileAuthState('.baileys_auth');

        const version = await resolveWaVersion();

        // Cerrar socket anterior si existe (evita listeners duplicados)
        if (sock) {
            try { sock.ev.removeAllListeners(); sock.end(); } catch (_) {}
            sock = null;
        }

        sock = makeWASocket({
            ...(version ? { version } : {}),
            browser           : Browsers.windows('Chrome'), // Firma de navegador de escritorio real (evita huella default 'Baileys')
            auth              : state,
            logger            : baileysLogger,
            printQRInTerminal : false,   // manejamos el QR manualmente
            markOnlineOnConnect: false,
            syncFullHistory   : false,   // no descargar historial completo
            shouldSyncHistoryMessage: () => false, // NO descargar ni buscar historial de chats antiguos al vincular
            generateHighQualityLinkPreview: false, // evita fetches automaticos de URLs sospechosos
            connectTimeoutMs  : 30000,   // 30s timeout de conexion
            defaultQueryTimeoutMs: 15000,
        });

        // Guardar credenciales cada vez que cambian
        sock.ev.on('creds.update', saveCreds);

        // ── Ciclo de vida de la conexion ──
        sock.ev.on('connection.update', async (update) => {
            const { connection, lastDisconnect, qr } = update;

            if (qr) {
                qrCount++;
                if (qrCount > 3) {
                    logger.warn(`[WA] ⚠️  QR generado ${qrCount} veces sin exito. Posible problema de red o instancias duplicadas. Verifica: pm2 list`);
                }
                logger.info(`[WA] QR #${qrCount} — Escanea rapidamente con WhatsApp (expira en ~20s):`);
                qrcode.generate(qr, { small: true });
            }

            if (connection === 'open') {
                // Si se acaba de escanear un QR (nueva vinculacion) o es la primera apertura,
                // fijar el corte exactamente AHORA para ignorar cualquier mensaje previo al escaneo.
                if (qrCount > 0 || activeCutoffTimestamp === 0) {
                    activeCutoffTimestamp = Math.floor(Date.now() / 1000);
                }
                logger.info(`[WA] ✅ Conectado a WhatsApp. Respondiendo solo mensajes nuevos desde ${new Date(activeCutoffTimestamp * 1000).toISOString()}.`);
                isConnected = true;
                isReconnecting = false;
                qrCount = 0;  // resetear contador al conectar exitosamente
                consecutive405 = 0;
                if (readyResolve) { readyResolve(); readyResolve = null; }
            }

            if (connection === 'close') {
                isConnected = false;
                isReconnecting = false;  // liberar lock para permitir reintento
                const code = lastDisconnect?.error instanceof Boom
                    ? lastDisconnect.error.output?.statusCode
                    : null;
                const shouldReconnect = code !== DisconnectReason.loggedOut;
                const errMsg = lastDisconnect?.error?.message || '';
                logger.warn(`[WA] Conexion cerrada (codigo ${code}${errMsg ? ` - ${errMsg}` : ''}). Reconectar: ${shouldReconnect}`);
                if (shouldReconnect) {
                    let delay = qrCount > 0 ? 5000 : 3000; // mas espera si estaba en flujo QR
                    if (code === 405) {
                        consecutive405++;
                        // Backoff progresivo: 5s, 10s, 20s... hasta 2 min
                        delay = Math.min(5000 * 2 ** (consecutive405 - 1), 120000);
                        if (consecutive405 === 5 || consecutive405 % 20 === 0) {
                            logger.error(
                                `[WA] ❌ ${consecutive405} rechazos 405 seguidos. WhatsApp rechaza la version o la sesion.\n` +
                                '       1) Actualiza Baileys: npm i @whiskeysockets/baileys@latest\n' +
                                '       2) O fija WA_VERSION=2.3000.XXXXXXXXXX en .env\n' +
                                '       3) Si persiste: pm2 stop aurora-bot, borra .baileys_auth/ y vuelve a escanear el QR (pm2 logs aurora-bot)'
                            );
                        }
                    } else {
                        consecutive405 = 0;
                    }
                    setTimeout(connect, delay);
                } else {
                    logger.error('[WA] Sesion cerrada (logged out). Elimina .baileys_auth/ y reinicia.');
                    // Notificar a los servicios que dependen del cliente WA
                    messageEmitter.emit('session_closed', { code });
                }
            }
        });

        // ── Mensajes entrantes ──
        sock.ev.on('messages.upsert', ({ messages, type }) => {
            // 'append'  = historial al conectar   → ignorar
            // 'notify'  = mensajes nuevos en tiempo real → procesar
            if (type !== 'notify') return;

            for (const msg of messages) {
                // Ignorar mensajes propios
                if (msg.key.fromMe) continue;

                // Ignorar grupos
                if (isJidGroup(msg.key.remoteJid)) continue;

                // Ignorar cualquier mensaje con timestamp anterior al momento de vinculacion/arranque
                const rawTs = msg.messageTimestamp;
                const msgTs = typeof rawTs === 'object' && rawTs !== null && typeof rawTs.toNumber === 'function'
                    ? rawTs.toNumber()
                    : Number(rawTs);
                if (!msgTs || msgTs < activeCutoffTimestamp) {
                    logger.debug(`[WA] Mensaje antiguo ignorado (previo a vinculacion): ${msgTs} < ${activeCutoffTimestamp}`);
                    continue;
                }

                // Guardar en cache para posible descarga de media
                if (msg.message) {
                    rawMessageCache.set(msg.key.id, msg);
                    // Limitar cache a 200 mensajes
                    if (rawMessageCache.size > 200) {
                        const firstKey = rawMessageCache.keys().next().value;
                        rawMessageCache.delete(firstKey);
                    }
                }

                // Emitir mensaje para que index.js lo procese
                messageEmitter.emit('message', msg);
            }
        });

    } catch (err) {
        isReconnecting = false;  // liberar lock en caso de error
        throw err;
    }
}

// Arrancar conexion
if (process.env.NO_WHATSAPP === 'true') {
    logger.warn('[WA] Módulo WhatsApp deshabilitado por variable de entorno NO_WHATSAPP=true.');
} else {
    connect().catch(e => logger.error('[WA] Error al iniciar conexion:', e.message));
}

// ─── Interfaz compatible con meta_wa_client.js ─────────────────────────────────

/**
 * Normaliza numero/JID al formato Baileys: 57XXXXXXXXXX@s.whatsapp.net
 */
function normalizePhone(phone) {
    if (!phone) return null;
    // Si ya es un JID valido, devolverlo
    if (typeof phone === 'string' && phone.includes('@')) {
        // Asegurar sufijo correcto para Baileys
        return phone.replace('@c.us', '@s.whatsapp.net');
    }
    const digits = String(phone).replace(/\D/g, '').replace(/^0+/, '');
    if (!digits || digits.length < 7) return null;
    const phone10 = digits.length >= 10 ? digits.slice(-10) : digits;
    const full = digits.startsWith('57') && digits.length >= 12 ? digits : `57${phone10}`;
    return `${full}@s.whatsapp.net`;
}

/**
 * Simula el indicador "escribiendo..." o "grabando audio..." durante `durationMs`.
 */
async function simulateTyping(jid, durationMs, isAudio = false) {
    if (!sock || !isConnected || !jid || durationMs <= 0) return;
    try {
        await sock.sendPresenceUpdate(isAudio ? 'recording' : 'composing', jid);
        await sleep(durationMs);
        await sock.sendPresenceUpdate('paused', jid);
    } catch (_) {
        await sleep(durationMs);
    }
}

/**
 * Envia un mensaje de texto o un payload completo de Baileys con proteccion Anti-Ban:
 *  - Cola serializada (evita rafagas concurrentes en el mismo milisegundo)
 *  - Simulacion automatica de estado "escribiendo..." con jitter humano
 *
 * @param {string} to              - Numero/JID destino
 * @param {string|object} content  - Texto plano o payload Baileys ({ text, image, document, ... })
 * @param {object} [opts]          - { simulateHuman?: boolean, minTypingMs?: number, maxTypingMs?: number }
 */
async function sendMessage(to, content, opts = {}) {
    if (!sock) { logger.warn('[WA] sendMessage: socket no disponible.'); return false; }
    const jid = normalizePhone(to);
    if (!jid) { logger.warn(`[WA] Numero invalido: ${to}`); return false; }

    const payload = typeof content === 'string' ? { text: content } : content;
    const textContent = typeof content === 'string' ? content : (payload?.text || payload?.caption || '');
    const simulateHuman = opts.simulateHuman !== false && process.env.WA_DISABLE_HUMAN_SIM !== 'true';

    const task = async () => {
        if (!sock) return false;

        // 1. Espaciado minimo global entre cualquier par de mensajes salientes
        const elapsed = Date.now() - lastSendAt;
        if (elapsed < MIN_GLOBAL_SEND_GAP_MS) {
            await sleep(MIN_GLOBAL_SEND_GAP_MS - elapsed + randBetween(150, 500));
        }

        // 2. Simular escritura humana ("escribiendo...") proporcional al texto + variacion aleatoria
        if (simulateHuman) {
            const minMs = opts.minTypingMs ?? 1400;
            const maxMs = opts.maxTypingMs ?? 5500;
            const baseMs = Math.min(Math.max(textContent.length * randBetween(22, 38), minMs), maxMs);
            const typingMs = baseMs + randBetween(0, 650);
            const isAudioPayload = Boolean(payload?.audio);
            await simulateTyping(jid, typingMs, isAudioPayload);
        }

        try {
            const result = await sock.sendMessage(jid, payload);
            lastSendAt = Date.now();
            const preview = typeof content === 'string'
                ? `"${content.substring(0, 60)}${content.length > 60 ? '...' : ''}"`
                : `[${Object.keys(payload).join('/')}]`;
            logger.info(`[WA] Enviado a ${jid}: ${preview}`);
            return result;
        } catch (e) {
            logger.error(`[WA] Error sendMessage a ${jid}: ${e.message}`);
            return false;
        }
    };

    const queued = sendQueue.then(task, task);
    sendQueue = queued.catch(() => {});
    return queued;
}

/**
 * Marca un mensaje como leido (doble check azul) con una breve pausa humana.
 * @param {string|object} keyOrId - key del mensaje o su ID
 */
async function markAsRead(keyOrId) {
    if (!sock || !keyOrId) return;
    try {
        let key = null;
        if (typeof keyOrId === 'object' && keyOrId.remoteJid) {
            key = keyOrId;
        } else {
            const cached = rawMessageCache.get(String(keyOrId));
            if (cached) key = cached.key;
        }
        if (key) {
            // Pausa aleatoria (0.7s - 1.8s) para no marcar leido en 0 ms al recibir
            await sleep(randBetween(700, 1800));
            if (sock && isConnected) await sock.readMessages([key]);
        }
    } catch (_) {}
}

/**
 * Descarga media de un mensaje.
 * @param {string} msgId - ID del mensaje (buscado en cache)
 */
async function downloadMedia(msgId) {
    const rawMsg = rawMessageCache.get(String(msgId));
    if (!rawMsg) {
        logger.warn(`[WA] downloadMedia: no hay cache para msgId=${msgId}`);
        return null;
    }
    try {
        const buffer = await downloadMediaMessage(rawMsg, 'buffer', {});
        return buffer;
    } catch (e) {
        logger.error(`[WA] Error descargando media: ${e.message}`);
        return null;
    }
}

/**
 * Retorna el estado de conexion.
 */
async function getState() {
    return isConnected ? 'CONNECTED' : 'DISCONNECTED';
}

/**
 * Verifica si el cliente esta conectado y listo para enviar mensajes.
 */
function isReady() {
    return isConnected && sock !== null;
}

/**
 * Verifica si un numero de telefono/JID tiene WhatsApp activo.
 * Equivalente a isRegisteredUser() de whatsapp-web.js.
 * Usa onWhatsApp() de Baileys.
 * @param {string} phoneOrJid - Numero o JID del contacto
 * @returns {Promise<boolean>}
 */
async function isRegisteredUser(phoneOrJid) {
    if (!sock || !isConnected) return false;
    try {
        const jid = normalizePhone(phoneOrJid);
        if (!jid) return false;
        if (jid.endsWith('@lid')) return true;

        // Cache 24h para evitar barridos de sock.onWhatsApp() que Meta penaliza como scraping
        const cached = registeredCache.get(jid);
        if (cached && (Date.now() - cached.ts) < REGISTERED_CACHE_TTL_MS) {
            return cached.exists;
        }

        const [result] = await sock.onWhatsApp(jid);
        const exists = !!(result?.exists);
        registeredCache.set(jid, { exists, ts: Date.now() });
        if (registeredCache.size > 5000) {
            const firstKey = registeredCache.keys().next().value;
            registeredCache.delete(firstKey);
        }
        return exists;
    } catch (e) {
        logger.debug(`[WA] isRegisteredUser error para ${phoneOrJid}: ${e.message}`);
        // Si falla la verificacion, asumir que si tiene WA para no perder el mensaje
        return true;
    }
}

/**
 * Compatibilidad con campaign_service.js (heredado de whatsapp-web.js):
 * Verifica el numero y retorna { _serialized: jid } o null si no tiene WhatsApp.
 */
async function getNumberId(phone) {
    const jid = normalizePhone(phone);
    if (!jid) return null;
    const exists = await isRegisteredUser(jid);
    return exists ? { _serialized: jid } : null;
}

/**
 * Permite cachear manualmente un mensaje raw (para media).
 */
function cacheRawMessage(msgId, rawMsg) {
    rawMessageCache.set(msgId, rawMsg);
}

module.exports = {
    sock: new Proxy({}, {
        get: (_, prop) => sock ? sock[prop] : undefined,
    }),
    messageEmitter,
    readyPromise,
    sendMessage,
    sendTemplate  : async (to, name, params = []) => sendMessage(to, params.join(' ')),
    markAsRead,
    downloadMedia,
    normalizePhone,
    getState,
    isReady,
    isRegisteredUser,
    getNumberId,
    simulateTyping,
    cacheRawMessage,
};
