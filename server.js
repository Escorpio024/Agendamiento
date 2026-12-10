const express = require('express');
const http = require('http');
const { Server } = require('socket.io');
const cors = require('cors');
const chatService = require('./chat_service');
const multer = require('multer');
const path = require('path');
const fs = require('fs');
const botPrisma = require('./dbBot');
const medicalPrisma = require('./db');
const logger = require('./logger');
const controlCVDService = require('./control_cvd_service');
const campaignService = require('./campaign_service');
const smsCampaignService = require('./sms_campaign_service');

// ─── CORS: Configurable desde .env ────────────────────────────────────────────
// En desarrollo: CORS_ORIGIN=* (permisivo)
// En producción: CORS_ORIGIN=http://192.168.1.50:3000,http://mi-server.local:3000
const RAW_ORIGINS = process.env.CORS_ORIGIN || '*';
const CORS_ORIGINS = RAW_ORIGINS.trim() === '*'
    ? true  // true = permitir todos (equivale a *)
    : RAW_ORIGINS.split(',').map(o => o.trim());

const corsOptions = {
    origin: CORS_ORIGINS,
    methods: ['GET', 'POST', 'PUT', 'PATCH', 'DELETE', 'OPTIONS'],
};

const app = express();
const server = http.createServer(app);
const io = new Server(server, { cors: corsOptions });

// Make io accessible to routers
app.set('io', io);

// Middleware
app.use(cors(corsOptions));
app.use(express.json({ limit: '2mb' }));   // Limitar JSON body
app.use('/media', express.static(path.join(__dirname, 'public/media')));

// ─── RUTAS API MOBILE (Flutter) ───────────────────────────────────────────────
const mobileRoutes = require('./routes/mobile');
app.use('/api/mobile', mobileRoutes);

// ─── WEBHOOK ONURIX SMS ───────────────────────────────────────────────────────
// Onurix llama a este endpoint para verificar la URL y notificar entregas de SMS.
// URL configurada en portal.onurix.com: http://8.35.195.230:3000/webhook/onurix
app.get('/webhook/onurix', (req, res) => {
    const token = req.query.token || req.query.verify_token || req.query.key;
    const expected = process.env.ONURIX_WEBHOOK_TOKEN;
    if (token && token === expected) {
        logger.info('[Onurix Webhook] ✅ Verificación de URL exitosa');
        res.status(200).send(token); // Onurix espera recibir el token de vuelta
    } else {
        logger.warn(`[Onurix Webhook] ⚠️  Token inválido: ${token}`);
        res.status(403).json({ error: 'Token inválido' });
    }
});

app.post('/webhook/onurix', (req, res) => {
    const payload = req.body;
    logger.info(`[Onurix Webhook] 📨 Notificación recibida: ${JSON.stringify(payload)}`);

    // Registrar estado de entrega del SMS
    const status  = payload?.status || payload?.state || 'desconocido';
    const msgId   = payload?.id || payload?.message_id || 'N/A';
    const phone   = payload?.number || payload?.to || 'N/A';

    if (['delivered', 'sent', 'DELIVRD'].includes(status)) {
        logger.info(`[Onurix Webhook] ✅ SMS entregado — ID: ${msgId} | Destino: ${phone}`);
    } else if (['failed', 'undelivered', 'UNDELIV'].includes(status)) {
        logger.warn(`[Onurix Webhook] ❌ SMS no entregado — ID: ${msgId} | Destino: ${phone} | Estado: ${status}`);
    } else {
        logger.info(`[Onurix Webhook] ℹ️  Estado SMS: ${status} — ID: ${msgId} | Destino: ${phone}`);
    }

    res.status(200).json({ ok: true });
});


// Upload configuration
const storage = multer.diskStorage({
    destination: function (req, file, cb) {
        const dir = './public/media';
        if (!fs.existsSync(dir)) {
            fs.mkdirSync(dir, { recursive: true });
        }
        cb(null, dir);
    },
    filename: function (req, file, cb) {
        const uniqueSuffix = Date.now() + '-' + Math.round(Math.random() * 1E9);
        cb(null, file.fieldname + '-' + uniqueSuffix + path.extname(file.originalname));
    }
});

// ─── Tipos de archivo permitidos para subida ──────────────────────────────────
const ALLOWED_EXTENSIONS = /\.(jpe?g|png|gif|webp|mp4|mp3|ogg|pdf|docx?)$/i;
const ALLOWED_MIMETYPES  = /^(image|video|audio|application\/pdf|application\/msword|application\/vnd\.openxmlformats)/;

const upload = multer({
    storage: storage,
    limits: { fileSize: 16 * 1024 * 1024 },  // 16 MB máximo
    fileFilter: (req, file, cb) => {
        const extOk  = ALLOWED_EXTENSIONS.test(path.extname(file.originalname));
        const mimeOk = ALLOWED_MIMETYPES.test(file.mimetype);
        if (extOk && mimeOk) {
            cb(null, true);
        } else {
            cb(new Error(`Tipo de archivo no permitido: ${file.originalname}`));
        }
    }
});

let whatsappClient = null;

// ─── META WHATSAPP WEBHOOK ─────────────────────────────────────────────────────
// Callback que index.js registra para procesar mensajes entrantes
let _incomingMessageHandler = null;
function setMessageHandler(fn) { _incomingMessageHandler = fn; }

const WEBHOOK_VERIFY_TOKEN = process.env.WEBHOOK_VERIFY_TOKEN || 'aurora_webhook_2026';

// GET /webhook — verificación inicial de Meta (solo necesaria una vez al configurar)
app.get('/webhook', (req, res) => {
    const mode      = req.query['hub.mode'];
    const token     = req.query['hub.verify_token'];
    const challenge = req.query['hub.challenge'];

    if (mode === 'subscribe' && token === WEBHOOK_VERIFY_TOKEN) {
        logger.info('[META WEBHOOK] ✅ Webhook verificado por Meta.');
        res.status(200).send(challenge);
    } else {
        logger.warn('[META WEBHOOK] ❌ Token de verificación incorrecto.');
        res.sendStatus(403);
    }
});

// POST /webhook — recepción de mensajes entrantes desde Meta
app.post('/webhook', express.json(), async (req, res) => {
    // Responder 200 inmediatamente — Meta requiere respuesta en < 5 segundos
    res.sendStatus(200);

    try {
        const body = req.body;
        if (body.object !== 'whatsapp_business_account') return;

        for (const entry of (body.entry || [])) {
            for (const change of (entry.changes || [])) {
                const value = change.value;
                if (!value) continue;

                // ── Mensajes entrantes ──────────────────────────────────────────
                for (const msg of (value.messages || [])) {
                    const contact = (value.contacts || []).find(c =>
                        (msg.from && c.wa_id === msg.from) ||
                        (msg.from_user_id && c.user_id === msg.from_user_id) ||
                        (msg.user_id && c.user_id === msg.user_id)
                    ) || value.contacts?.[0];

                    // Meta Cloud API v25.0: si el usuario oculta su número (username/privacidad),
                    // msg.from viene omitido y Meta envía el BSUID en from_user_id / contacts[].user_id
                    const from = [msg.from, contact?.wa_id, msg.from_user_id, msg.user_id, contact?.user_id]
                        .find(v => typeof v === 'string' && v.trim())?.trim() || null;

                    const msgId     = msg.id;
                    const timestamp = new Date(Number(msg.timestamp) * 1000);
                    const msgType   = msg.type;          // text, audio, image, document, etc.

                    if (!from) {
                        logger.warn(`[META WEBHOOK] ⚠️ Mensaje ${msgId || '(sin id)'} ignorado: remitente no identificable (keys=${Object.keys(msg || {}).join(',')})`);
                        continue;
                    }

                    let text    = '';
                    let mediaId = null;

                    if (msgType === 'text') {
                        text = msg.text?.body || '';
                    } else if (['audio', 'voice'].includes(msgType)) {
                        mediaId = msg.audio?.id || msg.voice?.id || null;
                    } else if (msgType === 'image') {
                        mediaId = msg.image?.id || null;
                        text = msg.image?.caption || '';
                    } else if (msgType === 'document') {
                        mediaId = msg.document?.id || null;
                        text = msg.document?.caption || msg.document?.filename || '';
                    } else if (msgType === 'sticker') {
                        text = '[sticker]';
                    } else if (msgType === 'location') {
                        text = `[ubicación: ${msg.location?.latitude},${msg.location?.longitude}]`;
                    }

                    // Obtener nombre del perfil (o username si oculta teléfono)
                    const profileName = contact?.profile?.name || contact?.profile?.username || from;

                    logger.info(`[META WEBHOOK] 📨 Mensaje de ${from} (${msgType}): "${text.substring(0, 80)}"`);

                    if (_incomingMessageHandler) {
                        await _incomingMessageHandler({
                            from,
                            msgId,
                            text,
                            type: msgType,
                            mediaId,
                            timestamp,
                            profileName
                        }).catch(e => logger.error('[META WEBHOOK] Error en handler:', e.message));
                    }
                }

                // ── Actualizaciones de estado de mensajes (read/delivered) ──────
                for (const status of (value.statuses || [])) {
                    // Solo loguear a nivel debug — no son errores
                    logger.debug(`[META WEBHOOK] Status ${status.status} para msg ${status.id}`);
                }
            }
        }
    } catch (e) {
        logger.error('[META WEBHOOK] Error procesando payload:', e.message);
    }
});

// --- API ROUTES ---

// ── API Móvil Flutter ─────────────────────────────────────────────────────────
const mobileRouter = require('./routes/mobile');
app.use('/api/mobile', mobileRouter);

// Get Conversations (filter by status)
app.get('/api/conversations', async (req, res) => {
    try {
        const { status } = req.query;
        const conversations = await chatService.getConversations(status || null);
        res.json(conversations);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get Messages for a Conversation
app.get('/api/conversations/:id/messages', async (req, res) => {
    try {
        const { id } = req.params;
        const messages = await botPrisma.message.findMany({
            where: { conversationId: id },
            orderBy: { timestamp: 'desc' },
            take: 50
        });
        
        const mappedMessages = messages.reverse().map(msg => ({
            ...msg,
            timestamp: msg.timestamp instanceof Date ? msg.timestamp.getTime() : new Date(msg.timestamp + (!String(msg.timestamp).endsWith('Z') ? 'Z' : '')).getTime()
        }));
        
        res.json(mappedMessages);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Get Appointments History
app.get('/api/appointments', async (req, res) => {
    try {
        const logs = await botPrisma.appointmentLog.findMany({
            orderBy: { createdAt: 'desc' }
        });
        res.json(logs);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ⚡ GET /api/dashboard/stats — Endpoint optimizado para el dashboard principal.
// Devuelve en una sola llamada el conteo de citas del mes actual (General + CVD)
// sin hacer lookups de WhatsApp ni cargar datos históricos completos.
app.get('/api/dashboard/stats', async (req, res) => {
    try {
        const now = new Date();
        // Parámetros opcionales ?year=YYYY&month=MM (1-12; 0 se interpreta como enero)
        const qYear  = parseInt(req.query.year, 10);
        const qMonth = parseInt(req.query.month, 10);
        const year  = Number.isInteger(qYear) && qYear >= 2000 && qYear <= 2100 ? qYear : now.getFullYear();
        const month = Number.isInteger(qMonth) && qMonth >= 0 && qMonth <= 12
            ? Math.max(qMonth - 1, 0)
            : now.getMonth(); // 0-indexed

        // Inicio y fin del mes actual como strings YYYYMMDD para comparar con campos de Xenco/SQLite
        const mesStr = String(month + 1).padStart(2, '0');
        const prefixMes = `${year}${mesStr}`; // ej: "202609"

        // ── 1. Citas generales del mes (desde AppointmentLog en SQLite) ──────────
        const appointmentsQ = botPrisma.appointmentLog.findMany({
            select: {
                appointmentDate: true,
                createdAt:       true,
                patientName:     true,
                doctorName:      true,
                serviceType:     true,
                whatsappId:      true,
            },
            orderBy: { createdAt: 'desc' }
        });

        // ── 2. Controles CVD del mes (BOOKED / BOOKED_PRESENCIAL con fechaControl en el mes) ──
        const cvdQ = botPrisma.$queryRawUnsafe(`
            SELECT cedula, paciente, fechaControl, citaHora, citaMedico, articuloCita, epsInfo
            FROM ControlReminder
            WHERE estado IN ('BOOKED','BOOKED_PRESENCIAL')
              AND fechaControl LIKE '${prefixMes}%'
        `);
        const [appointmentsRaw, cvdRaw] = await Promise.all([appointmentsQ, cvdQ]);

        const generalItems = [];
        let countGen = 0;
        for (const item of appointmentsRaw) {
            const d = item.appointmentDate
                ? new Date(item.appointmentDate + 'T12:00:00')
                : new Date(item.createdAt);
            if (!isNaN(d.getTime()) && d.getMonth() === month && d.getFullYear() === year) {
                countGen++;
                generalItems.push({
                    modulo:    'General',
                    paciente:  item.patientName,
                    documento: item.whatsappId ? item.whatsappId.replace('@c.us','').replace('@s.whatsapp.net','') : '—',
                    fecha:     d.toLocaleDateString('es-CO', { year: 'numeric', month: '2-digit', day: '2-digit' }),
                    hora:      null,
                    doctor:    item.doctorName || '—',
                    servicio:  item.serviceType || 'Agendamiento',
                    rawDate:   d.toISOString(),
                });
            }
        }

        const cvdItems = [];
        for (const item of cvdRaw) {
            const f = item.fechaControl;
            const d = (f && /^\d{8}$/.test(f))
                ? new Date(`${f.slice(0,4)}-${f.slice(4,6)}-${f.slice(6,8)}T12:00:00`)
                : null;
            if (!d || isNaN(d.getTime())) continue;

            cvdItems.push({
                modulo:    'CVD',
                paciente:  item.paciente || '—',
                documento: item.cedula || '—',
                fecha:     d.toLocaleDateString('es-CO', { year: 'numeric', month: '2-digit', day: '2-digit' }),
                hora:      item.citaHora || '—',
                doctor:    item.citaMedico || '—',
                servicio:  item.articuloCita || 'Control CVD',
                rawDate:   d.toISOString(),
            });
        }

        // ── 3. Combinar, ordenar y responder ──────────────────────────────────────
        const combined = [...generalItems, ...cvdItems]
            .sort((a, b) => new Date(b.rawDate) - new Date(a.rawDate));

        res.json({
            mes:   `${year}-${mesStr}`,
            stats: { general: countGen, cvd: cvdItems.length, total: countGen + cvdItems.length },
            items: combined,
        });

    } catch (error) {
        logger.error('[DASHBOARD] Error en /api/dashboard/stats:', error.message);
        res.status(500).json({ error: error.message });
    }
});


// Send Message
app.post('/api/messages/send', upload.single('file'), async (req, res) => {
    try {
        const { conversationId, text } = req.body;
        const file = req.file;

        if (!whatsappClient) {
            return res.status(503).json({ error: 'WhatsApp Client not ready' });
        }

        let sentMsg;
        let mediaUrl = null;
        if (file) {
            // Baileys: enviar archivo como buffer con tipo correcto
            const fileBuffer  = fs.readFileSync(file.path);
            const mimetype    = file.mimetype || 'application/octet-stream';
            const isImage     = mimetype.startsWith('image/');
            const mediaPayload = isImage
                ? { image: fileBuffer, caption: text || '' }
                : { document: fileBuffer, mimetype, fileName: file.originalname, caption: text || '' };
            sentMsg = await whatsappClient.sendMessage(conversationId, mediaPayload);
            mediaUrl = `/media/${path.basename(file.path)}`;
        } else if (text) {
            sentMsg = await whatsappClient.sendMessage(conversationId, { text });
        } else {
            return res.status(400).json({ error: 'Message or file required' });
        }

        // Baileys devuelve { key: { id } }
        const msgId = sentMsg?.key?.id || `sent_${Date.now()}_${Math.random().toString(36).substring(2, 7)}`;
        const timestamp = new Date();
        let savedMsg;
        try {
            savedMsg = await botPrisma.message.upsert({
                where: { id: msgId },
                update: {},
                create: {
                    id: msgId,
                    conversationId: conversationId,
                    fromMe: true,
                    body: text || '',
                    type: file ? 'image' : 'chat',
                    mediaUrl: mediaUrl,
                    timestamp: timestamp
                }
            });
        } catch (dbErr) {
            console.warn('[Send] Could not save sent message to DB:', dbErr.message);
            savedMsg = { id: msgId, conversationId, fromMe: true, body: text || '', timestamp };
        }

        // Emit the sent message to all connected frontend clients in real-time
        io.emit('new_message', savedMsg);

        res.json({ success: true, id: msgId });

    } catch (error) {
        console.error('Send Error:', error);
        res.status(500).json({ error: error.message });
    }
});

// Assign Agent / Change Status
app.post('/api/conversations/:id/status', async (req, res) => {
    try {
        const { id } = req.params;
        const { status } = req.body; // 'bot', 'pending', 'assigned', 'resolved'

        const updated = await chatService.updateStatus(id, status);
        io.emit('conversation_updated', updated); // Notify all clients

        res.json(updated);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// Enviar recordatorios manualmente a todos
app.post('/api/send-reminders', async (req, res) => {
    try {
        const reminderService = require('./reminder_service');
        const result = await reminderService.sendReminders();
        const sent = result || 0;
        console.log(`[RECORDATORIOS MANUALES] Enviados: ${sent}`);
        res.json({ success: true, sent });
    } catch (error) {
        console.error('Error enviando recordatorios:', error);
        res.status(500).json({ error: error.message });
    }
});

// Enviar recordatorio manual para UNA sola cita
app.post('/api/appointments/:id/remind', async (req, res) => {
    try {
        const { id } = req.params;
        const appt = await botPrisma.appointmentLog.findUnique({ where: { id } });
        
        if (!appt) {
            return res.status(404).json({ error: 'Cita no encontrada en el historial' });
        }

        const { sendSMS } = require('./sms_service');
        const { normalizarTelefono } = require('./sms_service');
        
        const rawPhone = appt.whatsappId ? appt.whatsappId.replace('@c.us', '').replace('@s.whatsapp.net', '') : null;
        if (!rawPhone) {
            return res.status(400).json({ error: 'No se encontró un número válido para el paciente' });
        }

        const mensaje = `RECORDATORIO: Hola ${appt.patientName}, le recordamos su cita medica para el ${appt.appointmentDate} a las ${appt.appointmentTime || 'N/A'} con ${appt.doctorName || 'su medico asignado'}. Llegue 15 min antes. ESE Hospital San Rafael de Ebejico.`;
        
        const smsResult = await sendSMS(rawPhone, mensaje);
        if (smsResult.success) {
            console.log(`[RECORDATORIO INDIVIDUAL] SMS Enviado a ${rawPhone} para cita ${id}`);
            res.json({ success: true });
        } else {
            console.warn(`[RECORDATORIO INDIVIDUAL] Error SMS: ${smsResult.error}`);
            res.status(500).json({ error: 'Error enviando el SMS', details: smsResult.error });
        }
    } catch (error) {
        console.error('Error enviando recordatorio individual:', error);
        res.status(500).json({ error: error.message });
    }
});

// ─── MÓDULO CARDIOVASCULAR ────────────────────────────────────────────────────

// GET /api/cardiovascular/indicadores — Generar reporte de indicadores
app.get('/api/cardiovascular/indicadores', async (req, res) => {
    try {
        const { year, month } = req.query;
        if (!year || !month) return res.status(400).json({ error: 'year y month requeridos' });

        const y = parseInt(year);
        const m = parseInt(month);
        
        // Formato para Xenco: YYYYMMDD
        const startOfMonth = parseInt(`${y}${String(m).padStart(2, '0')}01`);
        const endOfMonth = parseInt(`${y}${String(m).padStart(2, '0')}31`);

        const startOfQuarter = parseInt(`${y}${String(Math.floor((m - 1) / 3) * 3 + 1).padStart(2, '0')}01`);
        const startOfYear = parseInt(`${y}0101`);

        const getIndicadores = async (start, end) => {
            const rows = await medicalPrisma.$queryRawUnsafe(`
                SELECT 
                    v.[TIENE HTA], v.[TIENE DM], v.[ESTADIO ERC],
                    v.[HEMOGLOBINA GLI], v.[COLESTEROL LDL],
                    v.[P. Sistolica] AS PSistolica, v.[P. Diastolica] AS PDiastolica,
                    c.KC3_ENTIDAD, LTRIM(RTRIM(e.ENT_NOMBRE)) AS eps
                FROM TMCITASUSUARIOS c
                INNER JOIN VIQ_MOVIMIENTO_HC_ALTO_COSTO v ON c.KC3_COD = v.Codigo_KC AND c.KC3_FCH = v.[Fecha HC]
                LEFT JOIN TMENTIDADES e ON e.ENT_COD = c.KC3_ENTIDAD
                WHERE c.KC3_FCH >= ${start} AND c.KC3_FCH <= ${end}
                  AND c.KC3_NUM > 0
                  AND LTRIM(RTRIM(c.KC3_ARTIC)) IN ('890301-7','890301-8','890301-12','890301-13','890301-14','890301-15','890301-16')
            `);

            const total = rows.length;
            let dmControl = 0, ercEstudio = 0, htaControl = 0, ldlControl = 0, paControl = 0;
            const epsMap = {};

            for (const r of rows) {
                const hba1c = parseFloat(r['HEMOGLOBINA GLI']);
                const ldl   = parseFloat(r['COLESTEROL LDL']);
                const sys   = parseInt(r.PSistolica);
                const dia   = parseInt(r.PDiastolica);

                let dmOk = false, ercOk = false, htaOk = false, ldlOk = false, paOk = false;

                if (r['TIENE DM'] === '1' && !isNaN(hba1c) && hba1c >= 4 && hba1c < 7)           { dmControl++;  dmOk  = true; }
                if (r['ESTADIO ERC'] && !['','98'].includes(String(r['ESTADIO ERC']).trim()))      { ercEstudio++; ercOk = true; }
                if (r['TIENE HTA'] === '1' && sys > 0 && sys < 150 && dia > 0 && dia < 90)       { htaControl++; htaOk = true; }
                if (r['TIENE HTA'] === '1' && r['TIENE DM'] === '1' && !isNaN(ldl) && ldl >= 15 && ldl <= 100) { ldlControl++; ldlOk = true; }
                if (sys > 0 && sys < 140 && dia > 0 && dia < 90)                                  { paControl++;  paOk  = true; }

                if (r.KC3_ENTIDAD) {
                    const epsName = r.eps || 'SIN EPS';
                    if (!epsMap[epsName]) epsMap[epsName] = { atendidos: 0, dmControl: 0, paControl: 0, ercEstudio: 0 };
                    epsMap[epsName].atendidos++;
                    if (dmOk)  epsMap[epsName].dmControl++;
                    if (paOk)  epsMap[epsName].paControl++;
                    if (ercOk) epsMap[epsName].ercEstudio++;
                }
            }

            const pct = (v) => total ? Math.round((v / total) * 1000) / 10 : 0;
            return {
                atendidos: total,
                dmControl:  { valor: dmControl,  porcentaje: pct(dmControl) },
                ercEstudio: { valor: ercEstudio, porcentaje: pct(ercEstudio) },
                htaControl: { valor: htaControl, porcentaje: pct(htaControl) },
                ldlControl: { valor: ldlControl, porcentaje: pct(ldlControl) },
                paControl:  { valor: paControl,  porcentaje: pct(paControl) },
                epsList: Object.entries(epsMap).map(([nombre, stats]) => ({ nombre, ...stats })).sort((a, b) => b.atendidos - a.atendidos)
            };
        };

        const [resMes, resTrimestre, resAno] = await Promise.all([
            getIndicadores(startOfMonth, endOfMonth),
            getIndicadores(startOfQuarter, endOfMonth),
            getIndicadores(startOfYear, endOfMonth)
        ]);

        const data = {
            mes:       { ...resMes,       meta: { dm: 50, erc: 80, hta: 60, ldl: 50, pa: 60 } },
            trimestre: resTrimestre,
            ano:       resAno,
            eps:       resMes.epsList
        };

        res.json(data);
    } catch (error) {
        console.error('Error generando indicadores CVD:', error);
        res.status(500).json({ error: error.message });
    }
});

// ─── GET /api/cardiovascular/reporte-riesgo — Informe poblacional de riesgo CVD ──
// Consulta VIQ_ALTO_COSTO y determina cuántos pacientes están en control según su EPS
// Parámetros (query): riesgo, enControl, year, month
app.get('/api/cardiovascular/reporte-riesgo', async (req, res) => {
    try {
        const { riesgo, enControl, year, month } = req.query;

        // Período de valoración (por defecto: año en curso)
        const y = year ? parseInt(year) : new Date().getFullYear();
        const m = month ? parseInt(month) : null;

        let fechaDesde, fechaHasta;
        if (m) {
            fechaDesde = parseInt(`${y}${String(m).padStart(2, '0')}01`);
            fechaHasta = parseInt(`${y}${String(m).padStart(2, '0')}31`);
        } else {
            fechaDesde = parseInt(`${y}0101`);
            fechaHasta = parseInt(`${y}1231`);
        }

        // ─── 1. Obtener todos los pacientes con valoración de riesgo en el período ──
        const valoraciones = await medicalPrisma.$queryRawUnsafe(`
            SELECT
                LTRIM(RTRIM(CAST(v.Codigo_KC AS VARCHAR))) AS codigo,
                v.[Fecha HC] AS fechaValoracion,
                LTRIM(RTRIM(v.[RIESGO CV])) AS nivelRiesgoOriginal,
                LTRIM(RTRIM(
                    ISNULL(v.[P.Nombre], '') + ' ' + 
                    ISNULL(v.[S.Nombre], '') + ' ' + 
                    ISNULL(v.[P.Apellido], '') + ' ' + 
                    ISNULL(v.[S.Apellido], '')
                )) AS nombre,
                ISNULL(LTRIM(RTRIM(v.[NOMBRE ENTIDAD])), 'SIN EPS') AS eps
            FROM VIQ_ALTO_COSTO v
            WHERE v.[Fecha HC] >= ${fechaDesde}
              AND v.[Fecha HC] <= ${fechaHasta}
              AND v.[RIESGO CV] IS NOT NULL
              AND LTRIM(RTRIM(v.[RIESGO CV])) != ''
        `);

        if (!valoraciones || valoraciones.length === 0) {
            return res.json({
                resumen: { total: 0, enControl: 0, sinControl: 0, porRiesgo: {}, porEps: [] },
                pacientes: [],
                filtros: { epsUnicas: [], riesgosUnicos: [] }
            });
        }

        // ─── Helper: determinar tipo de EPS y período de control ─────────────────
        // Nueva EPS = 2 meses, todas las demás (Alianza, Savia, Fideicomisos, etc.) = 3 meses
        function getEpsInfo(epsNombre) {
            const n = String(epsNombre || '').toUpperCase().trim();
            if (n.includes('NUEVA EPS')) {
                return { tipoEps: 'NUEVA_EPS', periodoControlMeses: 2, label: 'Nueva EPS' };
            }
            if (n.includes('SAVIA')) {
                return { tipoEps: 'SAVIA', periodoControlMeses: 3, label: 'Savia Salud' };
            }
            if (n.includes('ALIANZA')) {
                return { tipoEps: 'ALIANZA', periodoControlMeses: 3, label: 'Alianza' };
            }
            if (n.includes('FIDUC') || n.includes('FIDEICOMISOS')) {
                return { tipoEps: 'FIDUC', periodoControlMeses: 3, label: 'Fideicomisos' };
            }
            if (n.includes('SURA')) {
                return { tipoEps: 'SURA', periodoControlMeses: 3, label: 'Sura EPS' };
            }
            if (n.includes('SALUD TOTAL')) {
                return { tipoEps: 'SALUD_TOTAL', periodoControlMeses: 3, label: 'Salud Total' };
            }
            return { tipoEps: 'OTRA', periodoControlMeses: 3, label: epsNombre || 'SIN EPS' };
        }

        // ─── Helper: calcular meses transcurridos desde una fecha Xenco (YYYYMMDD) ─
        function mesesDesde(fechaXencoStr, hastaDate) {
            if (!fechaXencoStr) return null;
            const s = String(fechaXencoStr);
            if (s.length !== 8) return null;
            const d = new Date(
                parseInt(s.substring(0, 4)),
                parseInt(s.substring(4, 6)) - 1,
                parseInt(s.substring(6, 8))
            );
            if (isNaN(d.getTime())) return null;
            const meses = (hastaDate.getFullYear() - d.getFullYear()) * 12
                + (hastaDate.getMonth() - d.getMonth())
                + (hastaDate.getDate() < d.getDate() ? -1 : 0);
            return Math.max(0, meses);
        }

        // ─── 2. Buscar la última cita CVD por paciente (sin restricción de fecha) ──
        // IMPORTANTE: VIQ_ALTO_COSTO devuelve códigos sin ceros (ej: "504362"),
        // pero TMCITASUSUARIOS los almacena con 14 dígitos (ej: "00000000504362").
        // Se construye la versión con padding para el IN de SQL.
        const hoy = new Date();
        const cedulas = [...new Set(valoraciones.map(v => v.codigo).filter(Boolean))];

        // Para cada cédula cruda, agregar también la versión con 14 dígitos
        const todasLasVariantes = new Set();
        for (const c of cedulas) {
            const cTrim = c.trim();
            todasLasVariantes.add(cTrim);
            todasLasVariantes.add(cTrim.padStart(14, '0'));
        }
        const cedulasSql = [...todasLasVariantes].map(c => `'${c.replace(/'/g, "''")}'`).join(',');

        let ultimasCitas = [];
        if (cedulasSql.length > 0) {
            ultimasCitas = await medicalPrisma.$queryRawUnsafe(`
                SELECT
                    LTRIM(RTRIM(KC3_COD)) AS codigo,
                    MAX(KC3_FCH) AS ultimaCita
                FROM TMCITASUSUARIOS
                WHERE LTRIM(RTRIM(KC3_COD)) IN (${cedulasSql})
                  AND KC3_NUM > 0
                  AND LTRIM(RTRIM(KC3_ARTIC)) IN ('890301-7','890301-8','890301-12','890301-13','890301-14','890301-15','890301-16')
                GROUP BY LTRIM(RTRIM(KC3_COD))
            `);
        }


        // Mapa: código normalizado (sin ceros) → fecha de última cita CVD
        // TMCITASUSUARIOS devuelve 14 dígitos; normalizamos quitando los ceros para
        // que el lookup coincida con los códigos sin ceros de VIQ_ALTO_COSTO
        const citasMap = {};
        for (const c of ultimasCitas) {
            if (!c.codigo) continue;
            const codBD = c.codigo.trim();
            // Guardar tanto con ceros como sin ceros para cubrir cualquier formato
            citasMap[codBD] = c.ultimaCita;
            citasMap[codBD.replace(/^0+/, '') || codBD] = c.ultimaCita;
        }

        // ─── 3. Deduplicar valoraciones (más reciente por paciente) ──────────────
        const pacientesMap = {};
        for (const v of valoraciones) {
            const cod = (v.codigo || '').trim();
            if (!cod) continue;
            if (!pacientesMap[cod] || v.fechaValoracion > pacientesMap[cod].fechaValoracion) {
                pacientesMap[cod] = v;
            }
        }

        const mapaRiesgo = { '0': 'BAJO', '1': 'MEDIO', '2': 'ALTO', '3': 'MUY ALTO' };

        // ─── 4. Construir lista de pacientes enriquecida ──────────────────────────
        let pacientes = Object.values(pacientesMap).map(v => {
            const cod = (v.codigo || '').trim();
            const ultimaCita = citasMap[cod] || null;
            const epsData = getEpsInfo(v.eps);
            // Meses transcurridos desde la última cita CVD hasta hoy
            const mesesSinCita = mesesDesde(ultimaCita ? String(ultimaCita) : null, hoy);
            // En control = tiene cita registrada Y no ha superado el período según su EPS
            const estaEnControl = ultimaCita !== null
                && mesesSinCita !== null
                && mesesSinCita <= epsData.periodoControlMeses;
            const nivelRiesgo = mapaRiesgo[v.nivelRiesgoOriginal] || 'DESCONOCIDO';
            return {
                codigo: cod,
                nombre: (v.nombre && v.nombre.trim()) || 'Sin nombre',
                nivelRiesgo,
                eps: (v.eps || 'SIN EPS').trim(),
                tipoEps: epsData.tipoEps,              // 'NUEVA_EPS' | 'SAVIA' | 'OTRA'
                periodoControlMeses: epsData.periodoControlMeses, // 2 o 3
                fechaValoracion: String(v.fechaValoracion),
                enControl: estaEnControl,
                ultimaCitaCVD: ultimaCita ? String(ultimaCita) : null,
                mesesSinCita: mesesSinCita,             // null si nunca tuvo cita
            };
        });

        // ─── 5. Aplicar filtros opcionales ──────────────────────────────────────
        if (riesgo && riesgo !== 'TODOS') {
            pacientes = pacientes.filter(p => p.nivelRiesgo === riesgo.toUpperCase());
        }
        if (enControl === 'true') {
            pacientes = pacientes.filter(p => p.enControl);
        } else if (enControl === 'false') {
            pacientes = pacientes.filter(p => !p.enControl);
        }

        // ─── 6. Calcular resumen ─────────────────────────────────────────────────
        const total = pacientes.length;
        const enControlCount = pacientes.filter(p => p.enControl).length;
        const sinControlCount = total - enControlCount;

        const porRiesgo = {};
        for (const p of pacientes) {
            if (!porRiesgo[p.nivelRiesgo]) porRiesgo[p.nivelRiesgo] = { total: 0, enControl: 0, sinControl: 0 };
            porRiesgo[p.nivelRiesgo].total++;
            if (p.enControl) porRiesgo[p.nivelRiesgo].enControl++;
            else porRiesgo[p.nivelRiesgo].sinControl++;
        }

        const epsMap = {};
        for (const p of pacientes) {
            const eps = p.eps || 'SIN EPS';
            if (!epsMap[eps]) epsMap[eps] = {
                nombre: eps, tipoEps: p.tipoEps,
                periodoControlMeses: p.periodoControlMeses,
                total: 0, enControl: 0, sinControl: 0
            };
            epsMap[eps].total++;
            if (p.enControl) epsMap[eps].enControl++;
            else epsMap[eps].sinControl++;
        }
        const porEps = Object.values(epsMap).sort((a, b) => b.total - a.total);

        // ─── 7. Listas únicas para filtros UI ────────────────────────────────────
        const epsUnicas = [...new Set(Object.values(pacientesMap).map(p => (p.eps || 'SIN EPS').trim()))].sort();
        const riesgosUnicos = [...new Set(pacientes.map(p => p.nivelRiesgo))].sort();

        res.json({
            resumen: {
                total,
                enControl: enControlCount,
                sinControl: sinControlCount,
                pctEnControl: total ? Math.round((enControlCount / total) * 1000) / 10 : 0,
                pctSinControl: total ? Math.round((sinControlCount / total) * 1000) / 10 : 0,
                porRiesgo,
                porEps,
            },
            filtros: {
                epsUnicas,
                riesgosUnicos,
            },
            pacientes,
        });
    } catch (error) {
        logger.error('[CARDIOVASCULAR] Error generando reporte de riesgo:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// GET /api/cardiovascular/sync — Forzar sincronización manual de pacientes CVD
app.get('/api/cardiovascular/sync', async (req, res) => {
    try {
        console.log('[CARDIOVASCULAR] Sincronización manual solicitada por el usuario.');
        await controlCVDService.detectFinishedAppointments();
        res.json({ success: true, message: 'Sincronización ejecutada correctamente.' });
    } catch (error) {
        console.error('Error en sincronización manual CVD:', error);
        res.status(500).json({ error: error.message });
    }
});

// GET /api/cardiovascular/controles — Listar controles registrados en bot.db
app.get('/api/cardiovascular/controles', async (req, res) => {
    try {
        const controles = await botPrisma.controlReminder.findMany({
            orderBy: [{ createdAt: 'desc' }]
        });

        // Enriquecer con teléfono en paralelo (sin consultar Xenco por cada registro)
        const enriched = await Promise.all(controles.map(async (c) => {
            let telefono = null;
            try {
                const waId = await controlCVDService.getWhatsAppId(c.cedula);
                telefono = waId ? waId.replace('@c.us', '') : null;
            } catch (_) {}
            return { ...c, telefono: telefono || 'SIN TELÉFONO', canceladaEnXenco: false };
        }));

        res.json(enriched);
    } catch (error) {
        logger.error('[CARDIOVASCULAR] Error obteniendo controles:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// DELETE /api/cardiovascular/controles/:id — Eliminar control a 3 meses
app.delete('/api/cardiovascular/controles/:id', async (req, res) => {
    try {
        const { id } = req.params;
        await botPrisma.controlReminder.delete({ where: { id } });
        res.json({ success: true });
    } catch (error) {
        logger.error('[CARDIOVASCULAR] Error eliminando control:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/cardiovascular/controles/procesar-pendientes — Disparar agendamiento AHORA para pendientes
app.post('/api/cardiovascular/controles/procesar-pendientes', async (req, res) => {
    try {
        const totalPending = await botPrisma.controlReminder.count({ where: { estado: { in: ['PENDING', 'BOOKING_FAILED_NO_SLOT', 'BOOKING_FAILED_XENCO'] } } });
        if (totalPending === 0) {
            return res.json({ success: true, message: 'No hay controles pendientes para procesar.', procesados: 0 });
        }
        // Responder inmediatamente y luego procesar en background
        res.json({ 
            success: true, 
            message: `Iniciando agendamiento para ${totalPending} controles pendientes. Los pacientes recibirán su confirmación de WhatsApp en los próximos minutos.`, 
            procesados: totalPending 
        });
        setImmediate(() => {
            controlCVDService.executeImmediateBooking()
                .catch(e => logger.error('[CARDIOVASCULAR] Error en agendamiento manual:', e.message));
        });
    } catch (error) {
        logger.error('[CARDIOVASCULAR] Error iniciando agendamiento manual:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/cardiovascular/controles/scan-presenciales — Verifica masivamente en Xenco quién ya tiene cita agendada presencialmente
app.post('/api/cardiovascular/controles/scan-presenciales', async (req, res) => {
    try {
        const total = await botPrisma.controlReminder.count({
            where: { estado: { in: ['BOOKING_FAILED_NO_SLOT', 'PENDING', 'BOOKING_FAILED_XENCO', 'FAILED_NO_PHONE'] } }
        });
        if (total === 0) {
            return res.json({ success: true, message: 'No hay pacientes pendientes para escanear.', total: 0, marcados: 0 });
        }
        // Responder inmediatamente, procesar en background
        res.json({ success: true, message: `Escaneando ${total} pacientes contra Xenco... El Visor se actualizará en los próximos minutos.`, total });
        setImmediate(() => {
            controlCVDService.scanAndMarkPresencial()
                .catch(e => logger.error('[CARDIOVASCULAR] Error en escaneo masivo:', e.message));
        });
    } catch (error) {
        logger.error('[CARDIOVASCULAR] Error iniciando escaneo masivo:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});

// POST /api/cardiovascular/controles/recalcular-fechas
// Corrección masiva de registros PENDING/FAILED cuya fechaControl fue calculada
// con new Date() en vez de la fecha real del examen (fechaCitaOriginal).
// Aplica las mismas reglas: NUEVA EPS=2 meses, resto=3 meses. Ajusta sábados.
app.post('/api/cardiovascular/controles/recalcular-fechas', async (req, res) => {
    try {
        const registros = await botPrisma.controlReminder.findMany({
            where: {
                estado: { in: ['PENDING', 'BOOKING_FAILED_NO_SLOT', 'BOOKING_FAILED_XENCO', 'FAILED_NO_PHONE'] },
                fechaCitaOriginal: { not: null }
            }
        });

        if (registros.length === 0) {
            return res.json({ success: true, message: 'No hay registros pendientes para recalcular.', actualizados: 0 });
        }

        let actualizados = 0;
        const cambios = [];

        for (const r of registros) {
            try {
                const fechaExamenRaw = String(r.fechaCitaOriginal);
                if (fechaExamenRaw.length !== 8) continue;

                const examenDate = new Date(
                    parseInt(fechaExamenRaw.substring(0, 4)),
                    parseInt(fechaExamenRaw.substring(4, 6)) - 1,
                    parseInt(fechaExamenRaw.substring(6, 8))
                );
                if (isNaN(examenDate.getTime())) continue;

                // Determinar meses según EPS info guardada
                const epsInfo = String(r.epsInfo || '').toUpperCase();
                const monthsToAdd = epsInfo.includes('NUEVA EPS') ? 2 : 3;

                // Calcular fecha correcta desde la fecha del EXAMEN
                const dControl = new Date(examenDate);
                dControl.setMonth(dControl.getMonth() + monthsToAdd);

                // Ajuste de sábados
                const examenFueSabado = examenDate.getDay() === 6;
                if (examenFueSabado) {
                    const diaSemana = dControl.getDay();
                    if (diaSemana !== 6) {
                        const diasHastaSabAnterior = diaSemana === 0 ? 1 : diaSemana + 1;
                        const diasHastaSabSiguiente = 6 - diaSemana;
                        const sabAnterior = new Date(dControl);
                        sabAnterior.setDate(dControl.getDate() - diasHastaSabAnterior);
                        const sabSiguiente = new Date(dControl);
                        sabSiguiente.setDate(dControl.getDate() + diasHastaSabSiguiente);
                        if (diasHastaSabSiguiente <= diasHastaSabAnterior) {
                            dControl.setTime(sabSiguiente.getTime());
                        } else {
                            dControl.setTime(sabAnterior.getTime());
                        }
                    }
                } else {
                    if (dControl.getDay() === 0) dControl.setDate(dControl.getDate() + 1);
                }

                const y = dControl.getFullYear();
                const m = String(dControl.getMonth() + 1).padStart(2, '0');
                const d = String(dControl.getDate()).padStart(2, '0');
                const nuevaFechaControl = `${y}${m}${d}`;

                // Calcular nuevo recordatorio (8 días antes)
                const dRemind = new Date(dControl);
                dRemind.setDate(dRemind.getDate() - 8);
                if (dRemind.getDay() === 0) dRemind.setDate(dRemind.getDate() + 1);
                const yr = dRemind.getFullYear();
                const mr = String(dRemind.getMonth() + 1).padStart(2, '0');
                const dr = String(dRemind.getDate()).padStart(2, '0');
                const nuevaFechaRecordatorio = `${yr}${mr}${dr}`;

                if (r.fechaControl !== nuevaFechaControl) {
                    cambios.push({ cedula: r.cedula, antes: r.fechaControl, despues: nuevaFechaControl, eps: epsInfo });
                    await botPrisma.controlReminder.update({
                        where: { id: r.id },
                        data: {
                            fechaControl: nuevaFechaControl,
                            fechaRecordatorio: nuevaFechaRecordatorio
                        }
                    });
                    actualizados++;
                }
            } catch (innerErr) {
                logger.warn(`[CVD Recalcular] Error procesando ${r.cedula}: ${innerErr.message}`);
            }
        }

        logger.info(`[CVD Recalcular] ${actualizados} fechas corregidas de ${registros.length} revisadas.`);
        res.json({
            success: true,
            message: `Se recalcularon ${actualizados} fechas de control de ${registros.length} registros revisados.`,
            actualizados,
            total: registros.length,
            cambios
        });
    } catch (error) {
        logger.error('[CARDIOVASCULAR] Error recalculando fechas:', error.message);
        res.status(500).json({ error: 'Internal Server Error' });
    }
});


// ==========================================
// RUTAS DE CAMPAÑAS (CAMPAIGNS)
// ==========================================

app.get('/api/campaigns', async (req, res) => {
    try {
        const campaigns = await campaignService.getCampaigns();
        res.json(campaigns);
    } catch (error) {
        logger.error('[API] Error listando campañas:', error.message);
        res.status(500).json({ error: 'Error listando campañas' });
    }
});

app.post('/api/campaigns', async (req, res) => {
    try {
        const { name, messageBody } = req.body;
        if (!name || !messageBody) {
            return res.status(400).json({ error: 'Falta name o messageBody' });
        }
        const campaign = await campaignService.createCampaign(name, messageBody);
        res.json(campaign);
    } catch (error) {
        logger.error('[API] Error creando campaña:', error.message);
        res.status(500).json({ error: 'Error creando campaña' });
    }
});

// ⚠️ IMPORTANTE: esta ruta debe ir ANTES de las rutas con :id para que Express no interprete
// la palabra "status" como un id de campaña
app.get('/api/campaigns/status', async (req, res) => {
    res.json(campaignService.getStatus());
});

app.post('/api/campaigns/:id/send', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await campaignService.startCampaign(id);
        res.json(result);
    } catch (error) {
        logger.error(`[API] Error iniciando campaña ${req.params.id}:`, error.message);
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/campaigns/:id/pause', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await campaignService.pauseCampaign(id);
        res.json(result);
    } catch (error) {
        logger.error(`[API] Error pausando campaña ${req.params.id}:`, error.message);
        res.status(400).json({ error: error.message });
    }
});

app.post('/api/campaigns/:id/resume', async (req, res) => {
    try {
        const { id } = req.params;
        const result = await campaignService.resumeCampaign(id);
        res.json(result);
    } catch (error) {
        logger.error(`[API] Error reanudando campaña ${req.params.id}:`, error.message);
        res.status(400).json({ error: error.message });
    }
});


// ==========================================
// RUTAS DE CAMPAÑAS SMS (ONURIX)
// ==========================================

/**
 * GET /api/sms-campaigns/patients-by-appointment?period=today|week&q=&limit=200
 * Retorna pacientes que agendaron una cita hoy o esta semana (AppointmentLog del bot),
 * enriquecidos con su celular registrado en la BD médica Xenco (TKCLIENTESANEXO5).
 * El campo `tipoTelefono` indica si es 'CELULAR' (empieza por 3, 10 dígitos) o 'FIJO'.
 */
app.get('/api/sms-campaigns/patients-by-appointment', async (req, res) => {
    try {
        const period = (req.query.period || 'today').toLowerCase(); // 'today' | 'week'
        const q      = (req.query.q || '').trim().toLowerCase();
        const limit  = Math.min(parseInt(req.query.limit) || 200, 500);

        // Calcular rango de fechas según período
        const now   = new Date();
        const start = new Date(now);
        start.setHours(0, 0, 0, 0);

        if (period === 'week') {
            const day = start.getDay();
            const diff = day === 0 ? -6 : 1 - day; // lunes de esta semana
            start.setDate(start.getDate() + diff);
        }

        const end = new Date(now.getTime() + 86400000); // hasta mañana 00:00

        // 1. Obtener citas del período desde AppointmentLog (BD del bot)
        const logs = await botPrisma.appointmentLog.findMany({
            where: {
                createdAt: { gte: start, lt: end }
            },
            orderBy: { createdAt: 'desc' },
            take: 500,
        });

        if (logs.length === 0) {
            return res.json({ patients: [], total: 0 });
        }

        // 2. Deduplicar por documento, aplicar búsqueda por nombre
        const seen = new Set();
        let filtered = logs.filter(l => {
            if (!l.patientDocument || seen.has(l.patientDocument)) return false;
            seen.add(l.patientDocument);
            if (q && !l.patientName?.toLowerCase().includes(q)) return false;
            return true;
        }).slice(0, limit);

        // 3. Buscar celulares en Xenco por cédula (patientDocument)
        let patientsWithPhone = filtered;

        if (medicalPrisma) {
            try {
                const docs = filtered.map(l => l.patientDocument.trim());
                const rows = await medicalPrisma.$queryRawUnsafe(`
                    SELECT
                        k.KC5_RACOD_CLI             AS cod,
                        LTRIM(RTRIM(k.KC5_TEL_CEL)) AS celular
                    FROM TKCLIENTESANEXO5 k
                    WHERE k.KC5_RACOD_CLI IN (${docs.map(d => `'${d.replace(/'/g, "''")}'`).join(',')})
                      AND k.KC5_TEL_CEL IS NOT NULL
                      AND LEN(LTRIM(RTRIM(k.KC5_TEL_CEL))) >= 7
                `);

                const phoneMap = {};
                (rows || []).forEach(r => {
                    if (r.cod && r.celular) phoneMap[String(r.cod).trim()] = String(r.celular).trim();
                });

                patientsWithPhone = filtered.map(l => ({
                    ...l,
                    telefono: phoneMap[l.patientDocument?.trim()] || null,
                }));
            } catch (xencoErr) {
                logger.warn('[API] No se pudo consultar Xenco para celulares:', xencoErr.message);
                // continuar sin teléfono
            }
        }

        // 4. Detectar tipo de número (CELULAR vs FIJO)
        const classifyPhone = (tel) => {
            if (!tel) return null;
            const clean = tel.replace(/\D/g, ''); // solo dígitos
            if (clean.length === 10 && clean.startsWith('3')) return { numero: clean, tipo: 'CELULAR' };
            if (clean.length === 7 || clean.length === 8 || (clean.length === 10 && !clean.startsWith('3'))) {
                return { numero: clean, tipo: 'FIJO' };
            }
            return { numero: clean, tipo: clean.length >= 10 && clean.startsWith('3') ? 'CELULAR' : 'FIJO' };
        };

        const result = patientsWithPhone.map(l => {
            const phoneInfo = classifyPhone(l.telefono);
            return {
                documento:     l.patientDocument?.trim() || '',
                nombre:        l.patientName?.trim() || 'Sin nombre',
                fechaCita:     l.appointmentDate || null,
                horaCita:      l.appointmentTime || null,
                medico:        l.doctorName || null,
                agendadoEn:    l.createdAt,
                telefono:      phoneInfo?.numero || null,
                tipoTelefono:  phoneInfo?.tipo || null,
            };
        });

        res.json({ patients: result, total: result.length });
    } catch (error) {
        logger.error('[API] Error en patients-by-appointment:', error.message);
        res.status(500).json({ error: 'Error consultando pacientes por cita', detail: error.message });
    }
});

/**
 * GET /api/sms-campaigns/patients?q=busqueda&limit=100
 * Busca pacientes con número de celular en la BD médica (Xenco).
 * Usa SQL directo — misma estrategia que el resto del servidor.
 */
app.get('/api/sms-campaigns/patients', async (req, res) => {
    if (!medicalPrisma) {
        return res.status(503).json({ error: 'BD médica no disponible' });
    }
    try {
        const q = (req.query.q || '').trim().replace(/'/g, "''"); // sanitizar comillas simples
        const limit = Math.min(parseInt(req.query.limit) || 200, 1000);
        const mobileOnly = req.query.mobileOnly !== 'false'; // por defecto solo celulares

        let rows;

        if (q && q.length >= 2) {
            // Búsqueda por nombre (TMUSUARIOSASEGURAMIENTO) o código
            rows = await medicalPrisma.$queryRawUnsafe(`
                SELECT TOP ${limit}
                    k.KC5_RACOD_CLI   AS cod,
                    LTRIM(RTRIM(a.KC0_NOM))     AS nombre,
                    LTRIM(RTRIM(k.KC5_TEL_CEL)) AS celular
                FROM TKCLIENTESANEXO5 k
                LEFT JOIN TMUSUARIOSASEGURAMIENTO a ON a.KC0_COD = k.KC5_RACOD_CLI
                WHERE k.KC5_TEL_CEL IS NOT NULL
                  AND LEN(LTRIM(RTRIM(k.KC5_TEL_CEL))) >= 7
                  AND (
                      a.KC0_NOM LIKE '%${q}%'
                   OR k.KC5_RACOD_CLI LIKE '%${q}%'
                  )
                ORDER BY a.KC0_NOM
            `);
        } else {
            // Sin filtro: retornar los primeros N pacientes con celular
            rows = await medicalPrisma.$queryRawUnsafe(`
                SELECT TOP ${limit}
                    k.KC5_RACOD_CLI             AS cod,
                    LTRIM(RTRIM(a.KC0_NOM))     AS nombre,
                    LTRIM(RTRIM(k.KC5_TEL_CEL)) AS celular
                FROM TKCLIENTESANEXO5 k
                LEFT JOIN TMUSUARIOSASEGURAMIENTO a ON a.KC0_COD = k.KC5_RACOD_CLI
                WHERE k.KC5_TEL_CEL IS NOT NULL
                  AND LEN(LTRIM(RTRIM(k.KC5_TEL_CEL))) >= 7
                ORDER BY a.KC0_NOM
            `);
        }

        // Deduplicar por código de paciente y limpiar datos
        const seen = new Set();
        const patients = (rows || [])
            .filter(r => r.celular && r.celular.trim().length >= 7)
            .map(r => ({
                cod: String(r.cod || '').trim(),
                nombre: r.nombre ? String(r.nombre).trim() : (String(r.cod || '').trim() || 'Sin nombre'),
                celular: String(r.celular).trim(),
            }))
            .filter(r => {
                if (!r.cod || seen.has(r.cod)) return false;
                seen.add(r.cod);
                return true;
            });

        res.json({ patients, total: patients.length });
    } catch (error) {
        logger.error('[API] Error buscando pacientes para SMS:', error.message);
        res.status(500).json({ error: 'Error consultando pacientes', detail: error.message });
    }
});


/** GET /api/sms-campaigns — lista campañas SMS */
app.get('/api/sms-campaigns', async (req, res) => {
    try {
        const campaigns = await smsCampaignService.getCampaigns();
        res.json(campaigns);
    } catch (error) {
        logger.error('[API] Error listando campañas SMS:', error.message);
        res.status(500).json({ error: 'Error listando campañas SMS' });
    }
});

/** POST /api/sms-campaigns — crear campaña SMS */
app.post('/api/sms-campaigns', async (req, res) => {
    try {
        const { name, messageBody, phones } = req.body;
        if (!name || !messageBody) {
            return res.status(400).json({ error: 'Falta name o messageBody' });
        }
        if (!Array.isArray(phones) || phones.length === 0) {
            return res.status(400).json({ error: 'Debe seleccionar al menos un destinatario' });
        }
        const campaign = await smsCampaignService.createCampaign(name, messageBody, phones);
        res.json(campaign);
    } catch (error) {
        logger.error('[API] Error creando campaña SMS:', error.message);
        res.status(400).json({ error: error.message });
    }
});

/** GET /api/sms-campaigns/status */
app.get('/api/sms-campaigns/status', (req, res) => {
    res.json(smsCampaignService.getStatus());
});

/** POST /api/sms-campaigns/:id/send */
app.post('/api/sms-campaigns/:id/send', async (req, res) => {
    try {
        const result = await smsCampaignService.startCampaign(req.params.id);
        res.json(result);
    } catch (error) {
        logger.error(`[API] Error iniciando campaña SMS ${req.params.id}:`, error.message);
        res.status(400).json({ error: error.message });
    }
});

/** POST /api/sms-campaigns/:id/pause */
app.post('/api/sms-campaigns/:id/pause', async (req, res) => {
    try {
        const result = await smsCampaignService.pauseCampaign(req.params.id);
        res.json(result);
    } catch (error) {
        logger.error(`[API] Error pausando campaña SMS ${req.params.id}:`, error.message);
        res.status(400).json({ error: error.message });
    }
});

/** POST /api/sms-campaigns/:id/resume */
app.post('/api/sms-campaigns/:id/resume', async (req, res) => {
    try {
        const result = await smsCampaignService.resumeCampaign(req.params.id);
        res.json(result);
    } catch (error) {
        logger.error(`[API] Error reanudando campaña SMS ${req.params.id}:`, error.message);
        res.status(400).json({ error: error.message });
    }
});

/**
 * POST /api/sms-campaigns/test
 * Envía un SMS de prueba a números escritos manualmente.
 * No crea ningún registro de campaña — solo verifica conectividad con Onurix.
 * Body: { phones: ["3001234567", "3009876543"], message: "Texto de prueba" }
 */
app.post('/api/sms-campaigns/test', async (req, res) => {
    const { sendSMS } = require('./sms_service');
    try {
        const { phones, message } = req.body;
        if (!Array.isArray(phones) || phones.length === 0) {
            return res.status(400).json({ error: 'Debes indicar al menos un número.' });
        }
        if (!message || !message.trim()) {
            return res.status(400).json({ error: 'El mensaje no puede estar vacío.' });
        }
        if (phones.length > 10) {
            return res.status(400).json({ error: 'Máximo 10 números en una prueba.' });
        }

        const results = [];
        for (let i = 0; i < phones.length; i++) {
            const cleaned = String(phones[i]).replace(/\D/g, '');
            if (cleaned.length < 7) {
                results.push({ phone: String(phones[i]), status: 'INVALID', error: 'Número muy corto' });
                continue;
            }
            const r = await sendSMS(cleaned, message.trim());
            results.push({
                phone: cleaned,
                status: r.success ? 'SENT' : (r.skipped ? 'SKIPPED' : 'FAILED'),
                messageId: r.messageId || null,
                error: r.error || null,
            });
            // Pequeño delay entre envíos de prueba
            if (i < phones.length - 1) {
                await new Promise(resolve => setTimeout(resolve, 1500));
            }
        }

        const sentCount = results.filter(r => r.status === 'SENT').length;
        logger.info(`[API] SMS de prueba: ${sentCount}/${phones.length} enviados`);
        res.json({ results, sentCount, total: phones.length });
    } catch (error) {
        logger.error('[API] Error en SMS de prueba:', error.message);
        res.status(500).json({ error: error.message });
    }
});


const CVD_CODES = [
    // Creatinina en suero / orina
    '903895', '*903895', '903876', '*903876',
    // Hemoglobina Glicosilada (HbA1c)
    '903426', '*903426', '903427', '*903427',
    // LDL Colesterol
    '903817', '*903817',
    // Microalbuminuria
    '903026', '*903026', '903028', '*903028',
    // Colesterol de Alta Densidad (HDL)
    '903815', '*903815',
    // Colesterol Total
    '903818', '*903818',
    // Triglicéridos
    '903868', '*903868',
    // Uroanálisis con sedimento y densidad urinaria
    '907106', '*907106',
    // Glucosa en suero / LCR / otro fluido
    '903841', '*903841',
    // Hemograma IV (Hemoglobina, Hematocrito, Recuento de Plaquetas)
    '902210', '*902210',
];

const CVD_CODES_SQL = CVD_CODES.map(c => `'${c}'`).join(',');

// GET /api/cardiovascular/patient/:id
app.get('/api/cardiovascular/patient/:id', async (req, res) => {
    try {
        // ── Validar cédula: solo dígitos, entre 5 y 15 caracteres ──
        const rawId = req.params.id || '';
        const cedula = rawId.replace(/\D/g, '');
        if (!cedula || cedula.length < 5 || cedula.length > 15) {
            return res.status(400).json({ error: 'Documento inválido. Debe contener entre 5 y 15 dígitos.' });
        }
        const cedula14 = cedula.padStart(14, '0');

        // ── 1. Datos del paciente ──
        const pacRows = await medicalPrisma.$queryRawUnsafe(`
            SELECT TOP 1
                LTRIM(RTRIM(KC2_PNOMBRE))   AS pnombre,
                LTRIM(RTRIM(KC2_SNOMBRE))   AS snombre,
                LTRIM(RTRIM(KC2_PAPELLIDO)) AS papellido,
                LTRIM(RTRIM(KC2_SAPELLIDO)) AS sapellido,
                KC2_OACOD_NUI               AS nui,
                KC2_COD                     AS cod,
                KC2_TEL_RESP                AS telefono,
                KC_FCH_NACE                 AS fch_nace,
                LTRIM(RTRIM(ENT_NOMBRE))    AS entidad
            FROM TMUSUARIOSFACTURACION
            LEFT JOIN TKCLIENTES  ON KC2_ZONA = KC_ZONA AND KC2_COD = KC_COD AND KC2_SEQK = KC_SEQK
            LEFT JOIN TMENTIDADES ON ENT_COD = KC2_EPS_POS
            WHERE KC2_OACOD_NUI = '${cedula}'
               OR KC2_COD = '${cedula14}'
            ORDER BY KC2_FCH_DIG DESC
        `);

        if (!pacRows.length) return res.status(404).json({ error: 'Paciente no encontrado' });
        const p = pacRows[0];

        const nombre = [p.papellido, p.sapellido, p.pnombre, p.snombre].filter(Boolean).join(' ').trim();
        let edad = null;
        if (p.fch_nace && p.fch_nace > 0) {
            const nacStr = String(p.fch_nace).padStart(8, '0');
            const nac = new Date(
                parseInt(nacStr.slice(0,4)),
                parseInt(nacStr.slice(4,6)) - 1,
                parseInt(nacStr.slice(6,8))
            );
            edad = Math.floor((new Date() - nac) / (365.25 * 24 * 3600 * 1000));
        }

        // Buscar celular en TKCLIENTESANEXO5 si no tiene en facturación
        let telefono = p.telefono?.trim() || null;
        if (!telefono || /^0+$/.test(telefono)) {
            const kc5 = await medicalPrisma.$queryRawUnsafe(`
                SELECT TOP 1 KC5_TEL_CEL FROM TKCLIENTESANEXO5
                WHERE KC5_RACOD_CLI IN ('${cedula}', '${cedula14}')
            `);
            telefono = kc5[0]?.KC5_TEL_CEL?.trim() || null;
        }

        const patient = { nombre, documento: cedula, edad, telefono, entidad: p.entidad };

        // ── 1.1 Filtrar 6 meses atrás para programados/pendientes ──
        const d = new Date();
        d.setMonth(d.getMonth() - 6);
        const dateStr = parseInt(`${d.getFullYear()}${String(d.getMonth() + 1).padStart(2, '0')}${String(d.getDate()).padStart(2, '0')}`);

        // ── 2. PROGRAMADOS: médico ordenó el examen (con fecha de conducta/orden médica)
        //       Se muestran AUNQUE ya hayan pasado por facturación/TYORDENESLABENVIADAS,
        //       porque la fecha de la orden médica ES la fecha programada del examen.
        const programadosQ = medicalPrisma.$queryRawUnsafe(`
            WITH TodasLasOrdenes AS (
                SELECT
                    QLO_COD_ARTIC                   AS codigo,
                    LTRIM(RTRIM(QLO_NOM_DESC))      AS tipoExamen,
                    QLO_FCH                         AS fecha,
                    CAST(QLO_NUM_MED AS VARCHAR)    AS doctor_id
                FROM TQORDENESMEDICAS
                WHERE QLO_COD = '${cedula14}'
                  AND QLO_COD_ARTIC IN (${CVD_CODES_SQL})
                  AND (QLO_EST_ANULADO IS NULL OR QLO_EST_ANULADO = '')
                  AND QLO_FCH >= ${dateStr}

                UNION ALL

                SELECT
                    QM3_COD_ARTIC                   AS codigo,
                    LTRIM(RTRIM(QM3_NOM_DESC))      AS tipoExamen,
                    QM3_FCH                         AS fecha,
                    CAST(QM3_COD_MEDICO AS VARCHAR) AS doctor_id
                FROM TQMOVIMIENTOCONDUCTASD
                WHERE QM3_COD = '${cedula14}'
                  AND QM3_COD_ARTIC IN (${CVD_CODES_SQL})
                  AND QM3_FCH >= ${dateStr}

                UNION ALL

                SELECT 
                    d.QJY_ARTIC                     AS codigo,
                    LTRIM(RTRIM(d.QJY_NOM_DESC))    AS tipoExamen,
                    e.QJ0_FCH                       AS fecha,
                    CAST(e.QJ0_NUM_MED AS VARCHAR)  AS doctor_id
                FROM TQFORMATOS3047D d
                INNER JOIN TQFORMATOS3047 e 
                    ON d.QJY_TIPO = e.QJ0_TIPO 
                    AND d.QJY_NUM = e.QJ0_NUM
                WHERE (e.QJ0_NUM_NDOC = '${cedula}' OR e.QJ0_COD = '${cedula14}')
                  AND d.QJY_ARTIC IN (${CVD_CODES_SQL})
                  AND e.QJ0_FCH >= ${dateStr}
            )
            SELECT
                o.codigo,
                MAX(o.tipoExamen) AS tipoExamen,
                MAX(o.fecha)      AS fecha,
                MAX(LTRIM(RTRIM(m.MED_NOMBRE))) AS doctor
            FROM TodasLasOrdenes o
            LEFT JOIN TMMEDICOS m ON CAST(m.MED_COD AS VARCHAR) = o.doctor_id
            -- Excluir solo los que ya fueron procesados por el laboratorio (realizados) después de la fecha de la orden
            WHERE NOT EXISTS (
                SELECT 1 FROM TYORDENESLABENVIADAS y
                WHERE REPLACE(y.YKL_ARTIC, '*', '') = REPLACE(o.codigo, '*', '')
                  AND CAST(TRY_CAST(y.YKL_NUMERO_ID AS BIGINT) AS VARCHAR) = '${cedula}'
                  AND y.YKL_PROCESADA_LAB = 'S'
                  AND y.YKL_FECHA >= o.fecha
            )
            GROUP BY o.codigo
            ORDER BY MAX(o.fecha) DESC
        `);

        // ── 3. PENDIENTES: en TYORDENESLABENVIADAS sin procesar, Y que NO tienen
        //       origen en una conducta/orden médica reciente (esos ya van en Programados).
        const pendientesQ = medicalPrisma.$queryRawUnsafe(`
            SELECT
                y.YKL_ARTIC AS codigo,
                MAX(LTRIM(RTRIM(y.YKL_NOM_ARTIC))) AS tipoExamen,
                MAX(y.YKL_FECHA) AS fecha,
                (
                    SELECT TOP 1 LTRIM(RTRIM(med.MED_NOMBRE))
                    FROM (
                        SELECT QLO_NUM_MED AS doc_id, QLO_FCH AS fch FROM TQORDENESMEDICAS
                        WHERE QLO_COD = '${cedula14}' AND REPLACE(QLO_COD_ARTIC, '*', '') = REPLACE(y.YKL_ARTIC, '*', '')
                        UNION ALL
                        SELECT QM3_COD_MEDICO AS doc_id, QM3_FCH AS fch FROM TQMOVIMIENTOCONDUCTASD
                        WHERE QM3_COD = '${cedula14}' AND REPLACE(QM3_COD_ARTIC, '*', '') = REPLACE(y.YKL_ARTIC, '*', '')
                        UNION ALL
                        SELECT e.QJ0_NUM_MED AS doc_id, e.QJ0_FCH AS fch 
                        FROM TQFORMATOS3047D d
                        INNER JOIN TQFORMATOS3047 e ON d.QJY_TIPO = e.QJ0_TIPO AND d.QJY_NUM = e.QJ0_NUM
                        WHERE (e.QJ0_NUM_NDOC = '${cedula}' OR e.QJ0_COD = '${cedula14}') 
                          AND REPLACE(d.QJY_ARTIC, '*', '') = REPLACE(y.YKL_ARTIC, '*', '')
                    ) t
                    LEFT JOIN TMMEDICOS med ON CAST(med.MED_COD AS VARCHAR) = CAST(t.doc_id AS VARCHAR)
                    ORDER BY t.fch DESC
                ) AS doctor
            FROM TYORDENESLABENVIADAS y
            WHERE CAST(TRY_CAST(y.YKL_NUMERO_ID AS BIGINT) AS VARCHAR) = '${cedula}'
              AND y.YKL_ARTIC IN (${CVD_CODES_SQL})
              AND (y.YKL_PROCESADA_LAB IS NULL OR y.YKL_PROCESADA_LAB = '')
              -- Solo mostrar como pendiente si NO tiene orden médica reciente (esos van en Programados)
              AND NOT EXISTS (
                  SELECT 1 FROM TQMOVIMIENTOCONDUCTASD qm
                  WHERE qm.QM3_COD = '${cedula14}'
                    AND REPLACE(qm.QM3_COD_ARTIC, '*', '') = REPLACE(y.YKL_ARTIC, '*', '')
                    AND qm.QM3_FCH >= ${dateStr}
              )
              AND NOT EXISTS (
                  SELECT 1 FROM TQORDENESMEDICAS ql
                  WHERE ql.QLO_COD = '${cedula14}'
                    AND REPLACE(ql.QLO_COD_ARTIC, '*', '') = REPLACE(y.YKL_ARTIC, '*', '')
                    AND ql.QLO_FCH >= ${dateStr}
                    AND (ql.QLO_EST_ANULADO IS NULL OR ql.QLO_EST_ANULADO = '')
              )
              AND NOT EXISTS (
                  SELECT 1 FROM TQFORMATOS3047D d
                  INNER JOIN TQFORMATOS3047 e ON d.QJY_TIPO = e.QJ0_TIPO AND d.QJY_NUM = e.QJ0_NUM
                  WHERE (e.QJ0_NUM_NDOC = '${cedula}' OR e.QJ0_COD = '${cedula14}')
                    AND REPLACE(d.QJY_ARTIC, '*', '') = REPLACE(y.YKL_ARTIC, '*', '')
                    AND e.QJ0_FCH >= ${dateStr}
              )
              AND y.YKL_FECHA >= ${dateStr}
            GROUP BY y.YKL_ARTIC
            ORDER BY MAX(y.YKL_FECHA) DESC
        `);

        // ── 4. REALIZADOS: lab ya los procesó (una fila por tipo de examen) ──
        const realizadosQ = medicalPrisma.$queryRawUnsafe(`
            SELECT
                y.YKL_ARTIC AS codigo,
                MAX(LTRIM(RTRIM(y.YKL_NOM_ARTIC))) AS tipoExamen,
                MAX(y.YKL_FECHA) AS fecha,
                (
                    SELECT TOP 1 LTRIM(RTRIM(med.MED_NOMBRE))
                    FROM (
                        SELECT QLO_NUM_MED AS doc_id, QLO_FCH AS fch FROM TQORDENESMEDICAS 
                        WHERE QLO_COD = '${cedula14}' AND REPLACE(QLO_COD_ARTIC, '*', '') = REPLACE(y.YKL_ARTIC, '*', '')
                        UNION ALL
                        SELECT QM3_COD_MEDICO AS doc_id, QM3_FCH AS fch FROM TQMOVIMIENTOCONDUCTASD
                        WHERE QM3_COD = '${cedula14}' AND REPLACE(QM3_COD_ARTIC, '*', '') = REPLACE(y.YKL_ARTIC, '*', '')
                    ) t
                    LEFT JOIN TMMEDICOS med ON CAST(med.MED_COD AS VARCHAR) = CAST(t.doc_id AS VARCHAR)
                    ORDER BY t.fch DESC
                ) AS doctor
            FROM TYORDENESLABENVIADAS y
            WHERE CAST(TRY_CAST(y.YKL_NUMERO_ID AS BIGINT) AS VARCHAR) = '${cedula}'
              AND y.YKL_ARTIC IN (${CVD_CODES_SQL})
              AND y.YKL_PROCESADA_LAB = 'S'
            GROUP BY y.YKL_ARTIC
            ORDER BY MAX(y.YKL_FECHA) DESC
        `);

        // Las tres consultas son independientes: se ejecutan en paralelo
        const [programadosRows, pendientesRows, realizadosRows] = await Promise.all([programadosQ, pendientesQ, realizadosQ]);

        const programados = programadosRows.map(r => ({
            id: `prog-${r.codigo}`,
            codigo: r.codigo,
            tipoExamen: r.tipoExamen || r.codigo,
            fecha: r.fecha ? String(r.fecha).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3') : null,
            doctor: r.doctor?.trim() || null
        }));

        const pendientes = pendientesRows.map(r => ({
            id: `pend-${r.codigo}`,
            codigo: r.codigo,
            tipoExamen: r.tipoExamen || r.codigo,
            fecha: r.fecha ? String(r.fecha).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3') : null,
            doctor: r.doctor?.trim() || null
        }));

        const realizados = realizadosRows.map(r => ({
            id: `real-${r.codigo}`,
            codigo: r.codigo,
            tipoExamen: r.tipoExamen || r.codigo,
            fecha: r.fecha ? String(r.fecha).replace(/(\d{4})(\d{2})(\d{2})/, '$1-$2-$3') : null,
            doctor: r.doctor?.trim() || null
        }));

        res.json({ patient, programados, pendientes, realizados });

    } catch (error) {
        console.error('[CARDIOVASCULAR] Error:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// POST /api/cardiovascular/remind/:id — Recordatorio por WhatsApp
app.post('/api/cardiovascular/remind/:id', async (req, res) => {
    try {
        const examId  = decodeURIComponent(req.params.id);
        const { cedula, telefono, examen } = req.body;

        // En modo desarrollo sin WhatsApp activo
        if (!whatsappClient) {
            return res.status(503).json({
                error: 'WhatsApp no está conectado. Activa el bot (NO_WHATSAPP=false) para enviar recordatorios.'
            });
        }

        // ── Resolver el número de teléfono real del paciente ──────────────────
        // Prioridad: telefono enviado por el frontend → buscar en BD por cédula
        let rawPhone = telefono ? String(telefono).replace(/\D/g, '') : null;

        // Si el frontend no envió teléfono, intentar buscarlo en la BD
        if (!rawPhone && cedula) {
            const cedLimpia = String(cedula).replace(/\D/g, '');
            const cedula14  = cedLimpia.padStart(14, '0');
            try {
                const rows = await medicalPrisma.$queryRawUnsafe(`
                    SELECT TOP 1 KC5_TEL_CEL FROM TKCLIENTESANEXO5
                    WHERE KC5_RACOD_CLI IN ('${cedLimpia}', '${cedula14}')
                      AND KC5_TEL_CEL IS NOT NULL AND KC5_TEL_CEL <> ''
                `);
                if (rows[0]?.KC5_TEL_CEL) rawPhone = String(rows[0].KC5_TEL_CEL).replace(/\D/g, '');
            } catch (e) {
                logger.warn('[CARDIOVASCULAR] No se pudo buscar teléfono en BD:', e.message);
            }
        }

        // Validar que tengamos un teléfono con longitud razonable
        if (!rawPhone || rawPhone.length < 7) {
            return res.status(400).json({
                error: 'No se encontró número de WhatsApp para este paciente. Verifica que tenga teléfono registrado.'
            });
        }

        // Construir JID de WhatsApp (formato Colombia: 57 + 10 dígitos)
        // Baileys usa @s.whatsapp.net (no @c.us)
        const digits = rawPhone.length === 10 ? `57${rawPhone}` : rawPhone;
        const waId   = `${digits}@s.whatsapp.net`;

        const ochoDias = new Date();
        ochoDias.setDate(ochoDias.getDate() + 8);
        const fechaDeseada = ochoDias.toLocaleDateString('es-CO', { day: '2-digit', month: 'long', year: 'numeric' });

        const msg = `🔔 *RECORDATORIO — Exámenes de Riesgo Cardiovascular*\n\nHola, te recordamos que tienes exámenes pendientes por realizar:\n\n🧪 *${examen || 'Exámenes cardiovasculares'}*\n\n⚠️ *IMPORTANTE:* Recuerda que *TODOS* los exámenes te los debes realizar el *mismo día*.\n\n📅 Te sugerimos acercarte a nuestra institución para realizarlos en aproximadamente 8 días, es decir, alrededor del *${fechaDeseada}*. 😊\n\n_ESE Hospital San Rafael de Ebéjico_`;
        await whatsappClient.sendMessage(waId, { text: msg });
        logger.info(`[CARDIOVASCULAR] ✅ Recordatorio enviado a ${waId} — examen: ${examId}`);
        res.json({ success: true });
    } catch (error) {
        logger.warn('[CARDIOVASCULAR] Error en remind:', error.message);
        res.status(500).json({ error: error.message });
    }
});



// POST /api/cardiovascular/schedule/:id — Placeholder agendamiento
app.post('/api/cardiovascular/schedule/:id', async (req, res) => {
    res.json({ success: true, message: 'Funcionalidad en desarrollo' });
});

// ─── PUT /api/cardiovascular/patient/:cedula — Actualizar datos del paciente ──
app.put('/api/cardiovascular/patient/:cedula', async (req, res) => {
    try {
        const rawId   = req.params.cedula || '';
        const cedula  = rawId.replace(/\D/g, '');
        if (!cedula || cedula.length < 5 || cedula.length > 15) {
            return res.status(400).json({ error: 'Documento inválido.' });
        }
        const cedula14 = cedula.padStart(14, '0');
        const { telefono } = req.body;

        if (!telefono) {
            return res.status(400).json({ error: 'No se enviaron campos para actualizar.' });
        }

        const telLimpio = String(telefono).replace(/\D/g, '');
        if (telLimpio.length < 7 || telLimpio.length > 15) {
            return res.status(400).json({ error: 'Número de teléfono inválido.' });
        }

        // Actualizar en TKCLIENTESANEXO5 si existe el registro, sino insertar
        const existeAnexo = await medicalPrisma.$queryRawUnsafe(`
            SELECT TOP 1 KC5_RACOD_CLI FROM TKCLIENTESANEXO5
            WHERE KC5_RACOD_CLI IN ('${cedula}', '${cedula14}')
        `);

        if (existeAnexo.length > 0) {
            await medicalPrisma.$executeRawUnsafe(`
                UPDATE TKCLIENTESANEXO5
                SET KC5_TEL_CEL = '${telLimpio}'
                WHERE KC5_RACOD_CLI IN ('${cedula}', '${cedula14}')
            `);
        } else {
            // Intentar actualizar KC2_TEL_RESP como fallback
            await medicalPrisma.$executeRawUnsafe(`
                UPDATE TMUSUARIOSFACTURACION
                SET KC2_TEL_RESP = '${telLimpio}'
                WHERE KC2_OACOD_NUI = '${cedula}' OR KC2_COD = '${cedula14}'
            `);
        }

        logger.info(`[CARDIOVASCULAR] Teléfono actualizado para cédula ${cedula}: ${telLimpio}`);
        res.json({ success: true, telefono: telLimpio });
    } catch (error) {
        logger.warn('[CARDIOVASCULAR] Error al actualizar paciente:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ─── POST /api/cardiovascular/programado/remove — Registrar eliminación ───────
app.post('/api/cardiovascular/programado/remove', async (req, res) => {
    try {
        const { cedula, examCodigo, tipoExamen, fecha, doctor, motivo } = req.body;
        if (!cedula || !examCodigo || !tipoExamen) {
            return res.status(400).json({ error: 'Faltan campos requeridos.' });
        }
        const registro = await botPrisma.cvdProgramadoHistorial.create({
            data: {
                cedula:     String(cedula).replace(/\D/g, ''),
                examCodigo: String(examCodigo),
                tipoExamen: String(tipoExamen),
                fecha:      fecha  || null,
                doctor:     doctor || null,
                accion:     'ELIMINADO',
                motivo:     motivo || null,
            }
        });
        logger.info(`[CARDIOVASCULAR] Eliminación registrada: ${examCodigo} — cédula ${cedula}`);
        res.json({ success: true, id: registro.id });
    } catch (error) {
        logger.warn('[CARDIOVASCULAR] Error al registrar eliminación:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ─── GET /api/cardiovascular/historial/:cedula — Historial de movimientos ─────
app.get('/api/cardiovascular/historial/:cedula', async (req, res) => {
    try {
        const cedula = String(req.params.cedula || '').replace(/\D/g, '');
        if (!cedula || cedula.length < 5) {
            return res.status(400).json({ error: 'Cédula inválida.' });
        }
        const registros = await botPrisma.cvdProgramadoHistorial.findMany({
            where: { cedula },
            orderBy: { creadoEn: 'desc' },
            take: 100,
        });
        res.json(registros);
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── GET /api/cardiovascular/medicos-cvd — Lista médicos activos ──────────────
app.get('/api/cardiovascular/medicos-cvd', async (req, res) => {
    try {
        const hoy    = new Date();
        const hace30 = new Date(); hace30.setDate(hoy.getDate() - 30);
        const toDecimal = d => parseInt(`${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`);
        const desde  = toDecimal(hace30);
        const hasta  = toDecimal(new Date(hoy.getFullYear(), hoy.getMonth() + 3, 0));

        const medicos = await medicalPrisma.$queryRaw`
            SELECT DISTINCT
                CAST(m.MED_COD AS BIGINT)       AS cod,
                LTRIM(RTRIM(m.MED_NOMBRE))      AS nombre
            FROM TMMEDICOS m
            INNER JOIN TMTURNOSMEDICOSDETALLE t ON t.TME2_CODM = m.MED_COD
            WHERE t.TME2_FCH BETWEEN ${desde} AND ${hasta}
              AND m.MED_NOMBRE IS NOT NULL
              AND m.MED_EST_ESTADO = 'A'
            ORDER BY nombre
        `;
        res.json(medicos.map(m => ({ cod: Number(m.cod), nombre: m.nombre })));
    } catch (error) {
        res.status(500).json({ error: error.message });
    }
});

// ─── POST /api/cardiovascular/cita — Guardar cita programada localmente ───────
app.post('/api/cardiovascular/cita', async (req, res) => {
    try {
        const { cedula, paciente, doctorId, doctorNombre, examCodigo, tipoExamen, fecha, hora, notas } = req.body;
        if (!cedula || !examCodigo || !tipoExamen) {
            return res.status(400).json({ error: 'Faltan campos requeridos.' });
        }
        const cita = await botPrisma.cvdCitaProgramada.create({
            data: {
                cedula:      String(cedula).replace(/\D/g, ''),
                paciente:    String(paciente  || ''),
                doctorId:    doctorId    ? String(doctorId)    : null,
                doctorNombre:doctorNombre ? String(doctorNombre): null,
                examCodigo:  String(examCodigo),
                tipoExamen:  String(tipoExamen),
                fecha:       fecha  || null,
                hora:        hora   || null,
                notas:       notas  || null,
            }
        });
        // También registrar en historial como "PROGRAMADO"
        await botPrisma.cvdProgramadoHistorial.create({
            data: {
                cedula:     String(cedula).replace(/\D/g, ''),
                examCodigo: String(examCodigo),
                tipoExamen: String(tipoExamen),
                fecha:      fecha  || null,
                doctor:     doctorNombre || null,
                accion:     'PROGRAMADO',
                motivo:     `Cita programada para el ${fecha || 'sin fecha'} con ${doctorNombre || 'médico no asignado'}`,
            }
        });
        logger.info(`[CARDIOVASCULAR] Cita programada: ${tipoExamen} — cédula ${cedula}`);
        res.json({ success: true, id: cita.id });
    } catch (error) {
        logger.warn('[CARDIOVASCULAR] Error al programar cita:', error.message);
        res.status(500).json({ error: error.message });
    }
});

// ─── VISOR DE AGENDA ────────────────────────────────────────────────────────

// GET /api/visor/medicos — Lista de médicos (lista blanca por sede + todos los que tienen agenda activa)
app.get('/api/visor/medicos', async (req, res) => {
    try {
        // Médicos de la lista blanca: siempre aparecen aunque no tengan agenda cargada
        const LISTA_BLANCA = [333, 123, 555, 444, 777];

        // También incluir médicos reales con agenda reciente (últimos 30 días → 3 meses)
        const hoy = new Date();
        const hace30 = new Date(); hace30.setDate(hoy.getDate() - 30);
        const toDecimal = d => parseInt(`${d.getFullYear()}${String(d.getMonth()+1).padStart(2,'0')}${String(d.getDate()).padStart(2,'0')}`);
        const desde = toDecimal(hace30);
        const hasta = toDecimal(new Date(hoy.getFullYear(), hoy.getMonth() + 3, 0));

        // 1. Médicos de la lista blanca (siempre presentes)
        const medicosBlanca = await medicalPrisma.$queryRaw`
            SELECT
                CAST(MED_COD AS BIGINT) AS cod,
                LTRIM(RTRIM(MED_NOMBRE)) AS nombre,
                1 AS prioridad
            FROM TMMEDICOS
            WHERE MED_COD IN (333, 123, 555, 444, 777)
              AND MED_NOMBRE IS NOT NULL
        `;

        // 2. Médicos reales con agenda activa (INNER JOIN con TME2)
        const medicosAgenda = await medicalPrisma.$queryRaw`
            SELECT DISTINCT
                CAST(m.MED_COD AS BIGINT) AS cod,
                LTRIM(RTRIM(m.MED_NOMBRE)) AS nombre,
                2 AS prioridad
            FROM TMMEDICOS m
            INNER JOIN TMTURNOSMEDICOSDETALLE t ON t.TME2_CODM = m.MED_COD
            WHERE t.TME2_FCH BETWEEN ${desde} AND ${hasta}
              AND m.MED_NOMBRE IS NOT NULL
              AND (m.MED_EST_ESTADO = 'A' OR m.MED_EST_ESTADO IS NULL OR LTRIM(RTRIM(m.MED_EST_ESTADO)) = '')
        `;

        // Combinar, deduplicar por código y ordenar (lista blanca primero, luego alfabético)
        const vistos = new Set();
        const todos = [];
        for (const m of [...medicosBlanca, ...medicosAgenda]) {
            const cod = Number(m.cod);
            if (!vistos.has(cod)) {
                vistos.add(cod);
                todos.push({ cod, nombre: m.nombre, prioridad: Number(m.prioridad) });
            }
        }
        todos.sort((a, b) => {
            if (a.prioridad !== b.prioridad) return a.prioridad - b.prioridad;
            return a.nombre.localeCompare(b.nombre, 'es');
        });

        res.json(todos.map(m => ({ cod: m.cod, nombre: m.nombre })));
    } catch (e) {
        console.error('[VISOR] Error /medicos:', e.message);
        res.status(500).json({ error: e.message });
    }
});

// GET /api/visor/agenda?medicoId=X&fecha=YYYYMMDD&filtro=todos|asignados|libres
app.get('/api/visor/agenda', async (req, res) => {
    try {
        const medicoId = parseInt(req.query.medicoId);
        const fecha    = parseInt(req.query.fecha);
        if (!medicoId || !fecha) return res.status(400).json({ error: 'medicoId y fecha requeridos' });

        const slots = await medicalPrisma.$queryRaw`
            SELECT
                ROW_NUMBER() OVER (ORDER BY t.TME2_HH, t.TME2_MM) as lin,
                t.TME2_SEQ  as seq,
                t.TME2_HH   as hh,
                t.TME2_MM   as mm,
                ISNULL(LTRIM(RTRIM(t.TME2_COD)), '')          as cod,
                ISNULL(LTRIM(RTRIM(c.KC3_USUARIO)), '') as usuario,
                ISNULL(LTRIM(RTRIM(t.TME2_CONSULTORIO)), '')  as consultorio,
                ISNULL(LTRIM(RTRIM(t.TME2_ESTADO)), '')       as estado,
                c.KC3_ENTIDAD                                  as entidadCod,
                ISNULL(LTRIM(RTRIM(e.ENT_NOMBRE)), '')         as entidadNom,
                ISNULL(LTRIM(RTRIM(c.KC3_ESTADO)), '')         as citaEstado,
                ISNULL(LTRIM(RTRIM(
                    ISNULL(f.KC2_PNOMBRE,'') + ' ' + ISNULL(f.KC2_PAPELLIDO,'')
                )), '') as pacienteNom,
                ISNULL(LTRIM(RTRIM(
                    CASE 
                         WHEN f.KC2_TEL_RESP IS NOT NULL AND f.KC2_TEL_RESP <> '0000000000' AND f.KC2_TEL_RESP <> '' THEN f.KC2_TEL_RESP
                         WHEN f.KC2_TEL_ACOMP IS NOT NULL AND f.KC2_TEL_ACOMP <> '0000000000' AND f.KC2_TEL_ACOMP <> '' THEN f.KC2_TEL_ACOMP
                         WHEN cl.KC_TEL1 IS NOT NULL AND cl.KC_TEL1 <> '0000000000' AND cl.KC_TEL1 <> '' THEN cl.KC_TEL1
                         ELSE ''
                    END
                )), '') as telefono,
                COALESCE(
                    NULLIF(f.KC2_EDAD, 0),
                    CASE
                        WHEN a.KC0_FCH_NACE IS NOT NULL AND a.KC0_FCH_NACE > 19000101
                        THEN DATEDIFF(YEAR,
                            DATEFROMPARTS(a.KC0_FCH_NACE/10000, (a.KC0_FCH_NACE%10000)/100, a.KC0_FCH_NACE%100),
                            GETDATE())
                        WHEN cl.KC_FCH_NACE IS NOT NULL AND cl.KC_FCH_NACE > 19000101
                        THEN DATEDIFF(YEAR,
                            DATEFROMPARTS(cl.KC_FCH_NACE/10000, (cl.KC_FCH_NACE%10000)/100, cl.KC_FCH_NACE%100),
                            GETDATE())
                        ELSE NULL
                    END
                ) as edad
            FROM TMTURNOSMEDICOSDETALLE t
            LEFT JOIN TMCITASUSUARIOS c
                ON  c.KC3_MEDICO = t.TME2_CODM
                AND c.KC3_FCH    = t.TME2_FCH
                AND c.KC3_HH     = t.TME2_HH
                AND c.KC3_MM     = t.TME2_MM
                AND (c.KC3_ESTADO IS NULL OR c.KC3_ESTADO <> 'CA')
            LEFT JOIN TMENTIDADES e
                ON e.ENT_COD = c.KC3_ENTIDAD
            LEFT JOIN TMUSUARIOSFACTURACION f
                ON  f.KC2_COD    = t.TME2_COD AND t.TME2_COD <> '00000000000000' AND t.TME2_COD <> ''
            LEFT JOIN TMUSUARIOSASEGURAMIENTO a
                ON  a.KC0_COD    = t.TME2_COD AND t.TME2_COD <> '00000000000000' AND t.TME2_COD <> ''
            LEFT JOIN TKCLIENTES cl
                ON  cl.KC_COD    = t.TME2_COD AND t.TME2_COD <> '00000000000000' AND t.TME2_COD <> ''
            WHERE t.TME2_CODM = ${medicoId}
              AND t.TME2_FCH  = ${fecha}
            ORDER BY t.TME2_HH, t.TME2_MM
        `;

        // Mapear y normalizar
        const USU_MAP = {
            'AURORA': 'AGENTE AURORA',
            'CINDY':  'CINDY VIVIANA ECHAVA',
            'NTUBER': 'RECEPCIÓN (NTUBER)',   // ← usuario de Xenco, renombra si sabes el nombre real
        };
        const mapped = slots.map((s, i) => ({
            lin:         Number(s.lin || i+1),
            seq:         Number(s.seq),
            hora:        `${String(Number(s.hh)).padStart(2,'0')}:${String(Number(s.mm)).padStart(2,'0')}`,
            asignado:    s.cod && s.cod.length === 14 && s.cod !== '00000000000000' && BigInt(s.cod) > 0n,
            cod:         s.cod,
            pacienteNom: s.pacienteNom?.trim() || '',
            entidad:     s.entidadNom ? s.entidadNom.trim() : (s.entidadCod ? `Entidad ${s.entidadCod}` : 'PARTICULAR'),

            edad:        s.edad !== null && s.edad !== undefined ? Number(s.edad) : null,
            telefono:    s.telefono?.trim() || '',
            consultorio: s.consultorio?.trim() || '',
            usuario:     s.usuario ? (USU_MAP[s.usuario.trim()] || s.usuario.trim()) : '',
            estado:      s.citaEstado?.trim() || '',
        }));

        res.json(mapped);
    } catch (e) {
        console.error('[VISOR] Error /agenda:', e.message);
        res.status(500).json({ error: e.message });
    }
});

// ─── FIN VISOR ───────────────────────────────────────────────────────────────

// --- EXPORT ---

/**
 * Start the Express/Socket server
 * @param {Client} client - WhatsApp Helper Client
 * @param {number} port 
 */
function start(client, port = 3001) {
    whatsappClient = client;
    if (server.listening) return; // Ya está escuchando, no volver a iniciar
    server.listen(port, () => {
        const originsLabel = RAW_ORIGINS === '*' ? 'TODAS (*)' : RAW_ORIGINS;
        logger.info(`🚀 Inbox API & Socket en http://localhost:${port} | CORS: ${originsLabel}`);
    });
}

/**
 * Emit a new message event to frontend
 * @param {object} message 
 */
function emitMessage(message) {
    io.emit('new_message', message);
}

/**
 * Emit conversation update
 * @param {object} conversation 
 */
function emitConversationUpdate(conversation) {
    io.emit('conversation_updated', conversation);
}

/**
 * Emit new appointment event to update frontend counter
 */
function emitAppointmentCreated() {
    io.emit('new_appointment');
}

module.exports = {
    start,
    emitMessage,
    emitConversationUpdate,
    emitAppointmentCreated,
    setMessageHandler
};

