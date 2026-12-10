const prisma = require('./db');
const botPrisma = require('./dbBot');
const cron = require('node-cron');
const logger = require('./logger');
const availabilityService = require('./availability_service');

// Códigos válidos de control CVD
const CVD_CONTROL_CODES = ['890301-7', '890301-8', '890301-12', '890301-13', '890301-14', '890301-15', '890301-16'];

class ControlCVDService {
    constructor() {
        this.client = null;
        this.isRunning = false;
    }

    init(whatsappClient) {
        this.client = whatsappClient;
        const noWhatsapp = (process.env.NO_WHATSAPP || 'false').toLowerCase() === 'true';
        if (noWhatsapp) {
            logger.warn('[Control CVD] NO_WHATSAPP=true — scheduler CVD desactivado (solo SMS de citas activo).');
            return;
        }

        // Escuchar el evento de sesion cerrada para loggear advertencia
        if (this.client?.messageEmitter) {
            this.client.messageEmitter.on('session_closed', ({ code }) => {
                logger.warn(`[Control CVD] ⚠️  Sesión WA cerrada (código ${code}). Los envíos de WA quedarán en pausa hasta reconexión.`);
            });
        }

        this.startScheduler();
        logger.info('✅ Servicio Control CVD iniciado. Flujo: 8 PM Detección → 9 AM Agendamiento Inmediato + Aviso → 8 días antes Recordatorio.');
    }

    startScheduler() {
        if (this.isRunning) return;

        // Fase 1 — Detección: Todos los días a las 8:00 PM
        // Detecta citas CVD finalizadas hoy y las registra para agendar mañana. (No envía WhatsApp)
        cron.schedule('0 20 * * 1-6', async () => {
            logger.info('🔍 [Control CVD] CRON ACTIVO: Ejecutando detección de citas finalizadas.');
            await this.detectFinishedAppointments();
        });

        // Fase 2 — Agendamiento Inmediato: De 8:30 AM a 5:30 PM (por lotes para evitar spam)
        // Agenda la cita futura HOY mismo y le avisa al paciente.
        cron.schedule('30 8-17 * * 1-6', async () => {
            logger.info('📅 [Control CVD] CRON ACTIVO: Ejecutando agendamiento inmediato (Lote).');
            await this.executeImmediateBooking();
        });

        // Fase 3 — Recordatorio: De 9:00 AM a 4:00 PM (por lotes para evitar spam)
        // Envía recordatorio de laboratorios al paciente.
        cron.schedule('0 9-16 * * 1-6', async () => {
            logger.info('🔔 [Control CVD] CRON ACTIVO: Ejecutando recordatorio de laboratorios (Lote).');
            await this.executeLaboratoryReminder();
        });

        this.isRunning = true;
    }

    /**
     * Helper interno: intenta enviar un mensaje de WhatsApp.
     * Verifica que el cliente esté conectado antes de enviar.
     * @param {string} waId - JID del destinatario
     * @param {string} msg  - Texto del mensaje
     * @param {string} logId - Identificador para logs (cédula o similar)
     * @param {string} context - Nombre del flujo para el log
     * @returns {Promise<boolean>}
     */
    async _sendWA(waId, msg, logId, context = 'Control CVD') {
        // Verificar que el cliente WA esté disponible y conectado
        if (!this.client) {
            logger.warn(`[${context}] Cliente WA no inicializado. No se enviará mensaje a ${logId}.`);
            return false;
        }
        // isReady() verifica isConnected && sock !== null en wa_client.js
        if (typeof this.client.isReady === 'function' && !this.client.isReady()) {
            logger.warn(`[${context}] Cliente WA desconectado (sesión cerrada). No se enviará mensaje a ${logId}.`);
            return false;
        }
        try {
            // Verificar si el número tiene WhatsApp activo
            const isRegistered = await Promise.race([
                this.client.isRegisteredUser(waId),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout isRegisteredUser')), 5000))
            ]);
            if (!isRegistered) {
                logger.warn(`[${context}] Número sin WhatsApp activo para ${logId}.`);
                return false;
            }
            await Promise.race([
                this.client.sendMessage(waId, msg),
                new Promise((_, reject) => setTimeout(() => reject(new Error('Timeout sendMessage')), 25000))
            ]);
            return true;
        } catch (e) {
            logger.warn(`[${context}] No se pudo enviar WhatsApp a ${logId}: ${e.message}`);
            return false;
        }
    }

    /** Formato AAAAMMDD para Xenco como número */
    dateToDecimal(d) {
        const y = d.getFullYear();
        const m = String(d.getMonth() + 1).padStart(2, '0');
        const day = String(d.getDate()).padStart(2, '0');
        return parseInt(`${y}${m}${day}`);
    }

    dateToString(d) {
        return String(this.dateToDecimal(d));
    }

    async getNombreForPatient(codigoPac) {
        const cod = codigoPac.trim();
        const codSinCeros = cod.replace(/^0+/, '');
        try {
            const nui = await prisma.pacienteNUI.findFirst({
                where: { OR: [{ KCN_COD: cod }, { KCN_COD_NUI: codSinCeros }] }
            });
            if (nui?.KCN_NOM) return nui.KCN_NOM.trim();
        } catch (_) {}
        try {
            const fact = await prisma.tMUSUARIOSFACTURACION.findFirst({
                where: { OR: [{ KC2_COD: cod }, { KC2_OACOD_NUI: codSinCeros }] },
                orderBy: { KC2_FCH_DIG: 'desc' }
            });
            if (fact) return `${fact.KC2_PNOMBRE || ''} ${fact.KC2_PAPELLIDO || ''}`.trim();
        } catch (_) {}
        return 'Paciente';
    }

    async getWhatsAppId(codigoPac) {
        const cod = codigoPac.trim();
        const codSinCeros = cod.replace(/^0+/, '');

        let telFinal = null;
        try {
            const kc5 = await prisma.tKCLIENTESANEXO5.findFirst({
                where: { KC5_RACOD_CLI: { in: [cod, codSinCeros] } }
            });
            const tel5 = kc5?.KC5_TEL_CEL?.trim();
            if (tel5 && tel5.replace(/\D/g, '').length >= 7) telFinal = tel5.replace(/\D/g, '');
        } catch (_) {}

        if (!telFinal) {
            try {
                const fact = await prisma.tMUSUARIOSFACTURACION.findFirst({
                    where: { OR: [{ KC2_COD: cod }, { KC2_OACOD_NUI: codSinCeros }] },
                    orderBy: { KC2_FCH_DIG: 'desc' }
                });
                const tel2 = fact?.KC2_TEL_RESP?.trim();
                if (tel2 && tel2.replace(/\D/g, '').length >= 7) telFinal = tel2.replace(/\D/g, '');
            } catch (_) {}
        }

        if (telFinal) {
            const phone10 = telFinal.slice(-10);
            return `57${phone10}@c.us`;
        }

        try {
            const appLog = await botPrisma.appointmentLog.findFirst({
                where: { patientDocument: { in: [cod.padStart(14, '0'), codSinCeros, cod] } },
                orderBy: { createdAt: 'desc' }
            });
            if (appLog && appLog.whatsappId) return appLog.whatsappId;
        } catch (_) {}

        return null;
    }

    // ─────────────────────────────────────────────────────────────────────────
    // HELPER: Verifica si el paciente ya tiene una cita de control CVD
    // agendada en Xenco dentro del rango 1-4 meses a futuro.
    // Si existe → fue agendada presencialmente por la clínica.
    // ─────────────────────────────────────────────────────────────────────────
    async hasExistingControlCita(cedulaRaw) {
        try {
            // Construir código interno de 14 dígitos (mismo formato que Xenco)
            const codigoPac    = String(cedulaRaw).padStart(14, '0');
            // También buscar sin ceros (agendamientos manuales pueden usar cédula cruda)
            const cedulaSinCeros = String(cedulaRaw).replace(/^0+/, '');

            // Rango: desde hoy + 10 días hasta hoy + 4 meses (para capturar 2 y 3 meses)
            // Reducido de 25 a 10 para detectar citas agendadas para más próximas
            const hoy = new Date();
            const desde = new Date(hoy); desde.setDate(hoy.getDate() + 10);
            const hasta = new Date(hoy); hasta.setMonth(hoy.getMonth() + 4);

            const desdeDecimal = this.dateToDecimal(desde);
            const hastaDecimal = this.dateToDecimal(hasta);

            const citasFuturas = await prisma.$queryRawUnsafe(`
                SELECT TOP 1 c.KC3_FCH, c.KC3_ARTIC, c.KC3_MEDICO
                FROM TMCITASUSUARIOS c
                WHERE (
                    c.KC3_COD = '${codigoPac}'
                    OR c.KC3_COD = '${cedulaSinCeros}'
                    OR LTRIM(RTRIM(c.KC3_COD)) = '${cedulaSinCeros}'
                )
                  AND c.KC3_FCH >= ${desdeDecimal}
                  AND c.KC3_FCH <= ${hastaDecimal}
                  AND LTRIM(RTRIM(c.KC3_ARTIC)) IN ('890301-7', '890301-8', '890301-12', '890301-13', '890301-14', '890301-15', '890301-16')
                  AND ISNULL(c.KC3_ESTADO, '') NOT IN ('CA')
            `);

            if (citasFuturas && citasFuturas.length > 0) {
                const c = citasFuturas[0];
                return {
                    found: true,
                    fecha: String(c.KC3_FCH),
                    artic: String(c.KC3_ARTIC || '').trim(),
                    medico: String(c.KC3_MEDICO || '')
                };
            }
            return { found: false };
        } catch (e) {
            logger.warn(`[Control CVD] No se pudo verificar cita existente para ${cedulaRaw}: ${e.message}`);
            return { found: false }; // Si falla la consulta, continuar normalmente
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // FASE 1: DETECCIÓN (8 PM) — Busca controles CVD finalizados hoy
    // ─────────────────────────────────────────────────────────────────────────
    async detectFinishedAppointments() {
        try {
            const todayDec = this.dateToDecimal(new Date());

            // Buscar citas de CVD de control válido, facturadas hoy
            // Se incluye KC3_ENTIDAD para guardar el código numérico de la EPS del paciente
            // Se incluye también KC3_CONSULTORIO para ayudar a determinar la sede si KC3_MEDICO no es 888/111
            const citasCvd = await prisma.$queryRaw`
                SELECT c.KC3_MEDICO, c.KC3_FCH, c.KC3_COD, c.KC3_ARTIC, c.KC3_ENTIDAD, e.ENT_NOMBRE
                FROM TMCITASUSUARIOS c
                LEFT JOIN TMENTIDADES e ON e.ENT_COD = c.KC3_ENTIDAD
                WHERE c.KC3_FCH = ${todayDec}
                  AND c.KC3_NUM > 0
                  AND c.KC3_COD IS NOT NULL
                  AND LTRIM(RTRIM(c.KC3_ARTIC)) IN ('890301-7', '890301-8', '890301-12', '890301-13', '890301-14', '890301-15', '890301-16')
                  AND LEN(LTRIM(RTRIM(c.KC3_COD))) = 14
                  AND c.KC3_COD <> '00000000000000'
                  AND CAST(c.KC3_COD AS BIGINT) > 0
            `;

            logger.info(`[Control CVD] Detección: ${citasCvd.length} controles CVD encontrados hoy (${todayDec})`);

            for (const cita of citasCvd) {
                const cedula = String(cita.KC3_COD).trim().replace(/^0+/, '');
                const nombre = await this.getNombreForPatient(cedula);

                // Código numérico de entidad de la cita original (EPS del paciente en Xenco)
                const entidadCodOrig = cita.KC3_ENTIDAD ? Number(cita.KC3_ENTIDAD) : null;

                // Evitar duplicados (incluye BOOKED_PRESENCIAL para no re-procesar)
                const exists = await botPrisma.controlReminder.findFirst({
                    where: {
                        cedula: cedula,
                        fechaCitaOriginal: String(cita.KC3_FCH),
                        estado: { in: ['PENDING', 'BOOKED', 'BOOKED_PRESENCIAL'] }
                    }
                });
                if (exists) {
                    logger.info(`[Control CVD] Ya existe registro para ${cedula} (${cita.KC3_FCH}). Saltando.`);
                    continue;
                }

                // Determinar meses según EPS (Savia=3, Nueva EPS=2, Otras=3)
                const entName = String(cita.ENT_NOMBRE || '').toUpperCase();
                let monthsToAdd = 3; // Por defecto: 3 meses (Savia u otras EPS)
                if (entName.includes('NUEVA EPS')) {
                    monthsToAdd = 2; // Nueva EPS: 2 meses
                }
                // Savia explicitamente también es 3, no necesita condición aparte
                const epsLabel = entName.includes('NUEVA EPS') ? 'NUEVA EPS (2 meses)' : (entName.includes('SAVIA') ? 'SAVIA (3 meses)' : `${entName || 'OTRA EPS'} (3 meses)`);

                // Determinar si el examen fue hecho en sábado
                const fechaExamenRaw = String(cita.KC3_FCH); // ej: "20260609"
                const examenDate = new Date(
                    parseInt(fechaExamenRaw.substring(0, 4)),
                    parseInt(fechaExamenRaw.substring(4, 6)) - 1,
                    parseInt(fechaExamenRaw.substring(6, 8))
                );
                const examenFueSabado = examenDate.getDay() === 6; // 6 = sábado

                // Calcular fecha objetivo del control a partir de la fecha REAL del examen
                // (NO desde new Date() para que el cron pueda correr en cualquier momento)
                const dControl = new Date(examenDate);
                dControl.setMonth(dControl.getMonth() + monthsToAdd);

                // Si el examen fue en sábado, ajustar la fecha de control al sábado más cercano
                if (examenFueSabado) {
                    const diaSemana = dControl.getDay(); // 0=Dom, 1=Lun, ... 6=Sáb
                    if (diaSemana !== 6) {
                        // Calcular sábado anterior y siguiente
                        const diasHastaSabAnterior = diaSemana === 0 ? 1 : diaSemana + 1; // Dom=1, Lun=2, Mar=3, ...
                        const diasHastaSabSiguiente = 6 - diaSemana; // Lun=5, Mar=4, Mie=3, Jue=2, Vie=1, Dom=6
                        
                        const sabAnterior = new Date(dControl);
                        sabAnterior.setDate(dControl.getDate() - diasHastaSabAnterior);
                        
                        const sabSiguiente = new Date(dControl);
                        sabSiguiente.setDate(dControl.getDate() + diasHastaSabSiguiente);
                        
                        // Escoger el sábado más cercano (en caso de empate, preferir el anterior)
                        if (diasHastaSabSiguiente <= diasHastaSabAnterior) {
                            dControl.setTime(sabSiguiente.getTime());
                        } else {
                            dControl.setTime(sabAnterior.getTime());
                        }
                        logger.info(`[Control CVD] Paciente ${cedula}: examen fue sábado → ajustando control de ${String(dControl.toISOString().substring(0,10))} a sábado más cercano.`);
                    }
                } else {
                    if (dControl.getDay() === 0) dControl.setDate(dControl.getDate() + 1); // No domingos
                }

                const fechaControlStr = this.dateToString(dControl);

                // Calcular fecha del recordatorio (8 días antes del control)
                const dRemind = new Date(dControl);
                dRemind.setDate(dRemind.getDate() - 8);
                if (dRemind.getDay() === 0) dRemind.setDate(dRemind.getDate() + 1);
                const fechaRecordatorioStr = this.dateToString(dRemind);

                const articuloValido = String(cita.KC3_ARTIC || '').trim();

                // ── Determinar sede en tiempo de detección (FASE 1) ──────────────────────
                // Se calcula aquí para almacenarla y no depender del médico en la Fase 2.
                // 888 = PYP MEDICO SEVILLA, 111 = P Y P MEDICOS (Ebejico)
                let sedeDetectada = 'Ebejico'; // valor por defecto
                const medCod = String(cita.KC3_MEDICO || '').trim();
                if (medCod === '888') {
                    sedeDetectada = 'Sevilla';
                } else if (medCod !== '111') {
                    // El médico no es el PYP conocido: buscar zona del paciente como desempate
                    try {
                        const pacInfo = await prisma.pacienteNUI.findFirst({
                            where: { OR: [{ KCN_COD: cedula }, { KCN_COD_NUI: cedula }] }
                        });
                        if (pacInfo && String(pacInfo.KCN_ZONA) === '002') {
                            sedeDetectada = 'Sevilla';
                            logger.info(`[Control CVD] Paciente ${cedula}: médico ${medCod} no es PYP estándar → sede determinada por KCN_ZONA=002 → Sevilla.`);
                        } else {
                            logger.warn(`[Control CVD] Paciente ${cedula}: médico ${medCod} no es PYP estándar y zona=${pacInfo?.KCN_ZONA || 'N/A'} → defaulting a Ebejico. Revisar si es correcto.`);
                        }
                    } catch (zErr) {
                        logger.warn(`[Control CVD] No se pudo consultar zona para ${cedula} (médico ${medCod}): ${zErr.message} → defaulting a Ebejico.`);
                    }
                }

                // ── Verificar si el paciente YA tiene cita agendada en Xenco ──
                const citaExistente = await this.hasExistingControlCita(cedula);

                if (citaExistente.found) {
                    // Ya fue agendado presencialmente en la clínica
                    logger.info(`[Control CVD] Paciente ${cedula} ya tiene cita en Xenco el ${citaExistente.fecha}. Marcando BOOKED_PRESENCIAL.`);
                    await botPrisma.controlReminder.create({
                        data: {
                            cedula,
                            paciente: nombre,
                            medicoOriginal: medCod,
                            sedeOrigen: sedeDetectada,
                            fechaCitaOriginal: String(cita.KC3_FCH),
                            articuloCita: articuloValido,
                            fechaControl: citaExistente.fecha,   // fecha real en Xenco
                            fechaRecordatorio: fechaRecordatorioStr,
                            estado: 'BOOKED_PRESENCIAL',
                            epsInfo: epsLabel,
                            entidadCod: entidadCodOrig,
                            citaMedico: citaExistente.medico,
                            citaFch: citaExistente.fecha,
                        }
                    });
                    logger.info(`[Control CVD] Presencial registrado: ${cedula} | Sede: ${sedeDetectada} | Cita Xenco: ${citaExistente.fecha} | Artículo: ${citaExistente.artic}`);
                } else {
                    // No tiene cita → el bot la intentará agendar mañana a las 9 AM
                    await botPrisma.controlReminder.create({
                        data: {
                            cedula,
                            paciente: nombre,
                            medicoOriginal: medCod,
                            sedeOrigen: sedeDetectada,
                            fechaCitaOriginal: String(cita.KC3_FCH),
                            articuloCita: articuloValido,
                            fechaControl: fechaControlStr,
                            fechaRecordatorio: fechaRecordatorioStr,
                            estado: 'PENDING',
                            epsInfo: epsLabel,
                            entidadCod: entidadCodOrig,
                        }
                    });
                    logger.info(`[Control CVD] Pendiente para bot: ${cedula} | Sede: ${sedeDetectada} | EPS: ${epsLabel} (ENT_COD=${entidadCodOrig}) | Control: ${fechaControlStr}`);
                }
            }
        } catch (e) {
            logger.error('[Control CVD] Error en detección:', e.message);
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // FASE 2: AGENDAMIENTO INMEDIATO (9 AM del día siguiente)
    // Agenda la cita futura y le avisa al paciente de una vez.
    // ─────────────────────────────────────────────────────────────────────────
    async executeImmediateBooking() {
        try {
            // Buscar controles PENDING, SIN_CUPO o ERROR_XENCO (para reintento)
            // Límite de 15 por ciclo para no disparar alertas de SPAM en WhatsApp.
            const pending = await botPrisma.controlReminder.findMany({
                where: { estado: { in: ['PENDING', 'BOOKING_FAILED_NO_SLOT', 'BOOKING_FAILED_XENCO'] } },
                take: 15
            });

            logger.info(`[Control CVD] Agendamiento inmediato: ${pending.length} controles pendientes.`);

            for (const record of pending) {
                // ── try individual por paciente: si uno falla, sigue con el siguiente ──
                try {
                    // 1. Verificación de última hora: ¿El paciente ya sacó cita presencialmente?
                    const citaExistente = await this.hasExistingControlCita(record.cedula);
                    if (citaExistente.found) {
                        logger.info(`[Control CVD] Paciente ${record.cedula} ya sacó cita en Xenco el ${citaExistente.fecha} antes de que el bot agendara. Marcando BOOKED_PRESENCIAL.`);
                        await botPrisma.controlReminder.update({
                            where: { id: record.id },
                            data: {
                                estado: 'BOOKED_PRESENCIAL',
                                fechaControl: citaExistente.fecha,
                                citaMedico: citaExistente.medico,
                                citaFch: citaExistente.fecha
                            }
                        });
                        continue;
                    }

                    const waId = await this.getWhatsAppId(record.cedula);

                    if (!waId) {
                        logger.warn(`[Control CVD] Sin teléfono para ${record.cedula}. Marcando FAILED_NO_PHONE.`);
                        await botPrisma.controlReminder.update({
                            where: { id: record.id },
                            data: { estado: 'FAILED_NO_PHONE' }
                        });
                        continue;
                    }

                    // Convertir fechaControl '20260901' → 'YYYY-MM-DD'
                    const yyyy = record.fechaControl.substring(0, 4);
                    const mm   = record.fechaControl.substring(4, 6);
                    const dd   = record.fechaControl.substring(6, 8);
                    const fechaFormat = `${yyyy}-${mm}-${dd}`;
                    
                    // ── Determinar sede objetivo ──────────────────────────────────────────
                    // Prioridad 1: sedeOrigen guardado en la Fase 1 (fuente más confiable).
                    // Prioridad 2: medicoOriginal (888=Sevilla, 111=Ebejico).
                    // Prioridad 3: KCN_ZONA del paciente (fallback).
                    let sedeObjetivo = 'Ebejico'; // valor por defecto

                    if (record.sedeOrigen === 'Sevilla' || record.sedeOrigen === 'Ebejico') {
                        // Usar la sede calculada y almacenada en la detección (Fase 1)
                        sedeObjetivo = record.sedeOrigen;
                        logger.info(`[Control CVD] Paciente ${record.cedula}: sede tomada de sedeOrigen='${sedeObjetivo}'.`);
                    } else if (String(record.medicoOriginal) === '888') {
                        sedeObjetivo = 'Sevilla';
                    } else if (String(record.medicoOriginal) !== '111') {
                        // Fallback: si sedeOrigen no está definido y el médico no es PYP conocido
                        logger.warn(`[Control CVD] Paciente ${record.cedula}: sin sedeOrigen y médico '${record.medicoOriginal}' no es 888/111. Intentando zona...`);
                        try {
                            const pacInfo = await prisma.pacienteNUI.findFirst({
                                where: { OR: [{ KCN_COD: record.cedula }, { KCN_COD_NUI: record.cedula }] }
                            });
                            if (pacInfo && String(pacInfo.KCN_ZONA) === '002') {
                                sedeObjetivo = 'Sevilla';
                                logger.info(`[Control CVD] Paciente ${record.cedula}: sede determinada por KCN_ZONA=002 → Sevilla.`);
                            } else {
                                logger.warn(`[Control CVD] Paciente ${record.cedula}: zona=${pacInfo?.KCN_ZONA || 'N/A'} → usando Ebejico por defecto. ¡Verificar manualmente!`);
                            }
                        } catch(zErr) {
                            logger.warn(`[Control CVD] Paciente ${record.cedula}: error consultando zona: ${zErr.message} → usando Ebejico por defecto.`);
                        }
                    }
                    // ── BÚSQUEDA BI-DIRECCIONAL DE CUPOS CVD ──────────────────────────────────────
                    // 1. Busca desde la fecha objetivo → hacia adelante (máx 7 días)
                    // 2. Simultáneamente busca hacia atrás (máx 7 días antes)
                    // 3. Escoge la fecha con disponibilidad más cercana al objetivo
                    // Restricciones CVD: Lunes–Sábado, hasta 12:40 PM
                    // ─────────────────────────────────────────────────────────────────────────────

                    const CVD_MAX_EXPAND = 7; // Días máximos de expansión en cada dirección

                    // Búsqueda hacia ADELANTE (incluye la fecha exacta)
                    const forwardResult = await availabilityService.getNextAvailableSlots(
                        fechaFormat, 'medicina general', null, sedeObjetivo, true
                    );

                    // Búsqueda hacia ATRÁS: probar día a día desde fecha-1 hasta fecha-7
                    let backwardResult = null;
                    const baseDate = new Date(fechaFormat + 'T12:00:00');
                    for (let i = 1; i <= CVD_MAX_EXPAND; i++) {
                        const candidate = new Date(baseDate);
                        candidate.setDate(baseDate.getDate() - i);
                        const dow = candidate.getDay();
                        if (dow === 0) continue; // Sin domingos
                        const candidateStr = `${candidate.getFullYear()}-${String(candidate.getMonth()+1).padStart(2,'0')}-${String(candidate.getDate()).padStart(2,'0')}`;
                        // Solo buscar si la fecha no es pasada
                        const hoy = new Date(); hoy.setHours(0,0,0,0);
                        if (candidate < hoy) break; // No buscar fechas ya pasadas
                        try {
                            const r = await availabilityService.getNextAvailableSlots(
                                candidateStr, 'medicina general', null, sedeObjetivo, true
                            );
                            // Verificar que la fecha encontrada sea exactamente el candidato (no más adelante)
                            if (r && r.date === candidateStr && r.slots && r.slots.length > 0) {
                                backwardResult = r;
                                break;
                            }
                        } catch (bErr) {
                            logger.warn(`[Control CVD] Error buscando atrás ${candidateStr}: ${bErr.message}`);
                        }
                    }

                    // Escoger el resultado más cercano al objetivo
                    let availResult = null;
                    if (forwardResult && forwardResult.slots?.length > 0 && backwardResult) {
                        // Ambos encontraron disponibilidad: elegir el más cercano
                        const fwdDate = new Date(forwardResult.date + 'T12:00:00');
                        const bwdDate = new Date(backwardResult.date + 'T12:00:00');
                        const fwdDiff = Math.abs(fwdDate - baseDate);
                        const bwdDiff = Math.abs(bwdDate - baseDate);
                        availResult = (bwdDiff <= fwdDiff) ? backwardResult : forwardResult;
                        logger.info(`[Control CVD] Bi-directional: fwd=${forwardResult.date}(${fwdDiff/86400000}d) bwd=${backwardResult.date}(${bwdDiff/86400000}d) → eligiendo ${availResult.date}`);
                    } else if (forwardResult && forwardResult.slots?.length > 0) {
                        availResult = forwardResult;
                    } else if (backwardResult) {
                        availResult = backwardResult;
                        logger.info(`[Control CVD] Sin cupo adelante para ${record.cedula}, usando fecha anterior: ${backwardResult.date}`);
                    }

                    if (!availResult || !availResult.slots || availResult.slots.length === 0) {
                        logger.warn(`[Control CVD] Sin horarios disponibles (±${CVD_MAX_EXPAND} días de ${fechaFormat}) para ${record.cedula}. Marcando BOOKING_FAILED_NO_SLOT.`);
                        
                        // Solo enviar el mensaje de WhatsApp si el paciente estaba PENDING.
                        // Si ya estaba en SIN_CUPO, no volver a enviarle el mensaje para no hacer spam.
                        const enviarMensaje = record.estado === 'PENDING';

                        await botPrisma.controlReminder.update({
                            where: { id: record.id },
                            data: { estado: 'BOOKING_FAILED_NO_SLOT' }
                        });

                        if (enviarMensaje) {
                            await this._sendWA(
                                waId,
                                `🏥 *ESE Hospital San Rafael de Ebéjico*\n\n` +
                                `Hola ${record.paciente}, 😊\n\n` +
                                `Intentamos apartarte tu cita de control de Riesgo Cardiovascular automáticamente, pero por el momento no encontramos horarios disponibles en la agenda.\n\n` +
                                `Por favor, comunícate con nosotros para programar tu cita de seguimiento. 📞`,
                                record.cedula,
                                'Control CVD'
                            );
                        }
                        continue;
                    }

                    // Extraer los slots y la fecha real en la que se encontró disponibilidad
                    const slots = availResult.slots;
                    const finalFechaFormat = availResult.date; // La fecha en la que realmente se va a agendar

                    // Elegir un slot del medio para no saturar primero o último turno
                    const slot = slots[Math.floor(slots.length / 2)];

                    // Enriquecer pacData con entidad real del paciente para que el contrato en Xenco sea correcto
                    let entidadPac = record.entidadCod || 0;
                    if (!entidadPac) {
                        try {
                            const cedula14 = record.cedula.padStart(14, '0');
                            const cedulaRaw = record.cedula.replace(/^0+/, '');
                            const facRows = await prisma.$queryRawUnsafe(`
                                SELECT TOP 1 KC2_EPS_POS, KC2_ZONA
                                FROM TMUSUARIOSFACTURACION
                                WHERE KC2_COD = '${cedula14}' OR KC2_OACOD_NUI = '${cedulaRaw}'
                                ORDER BY KC2_FCH_DIG DESC
                            `);
                            if (facRows && facRows.length > 0 && facRows[0].KC2_EPS_POS) {
                                entidadPac = Number(facRows[0].KC2_EPS_POS);
                            }
                        } catch (entErr) {
                            logger.warn(`[Control CVD] No se pudo obtener entidad para ${record.cedula}: ${entErr.message}`);
                        }
                    }
                    const pacData = { KC0_COD: record.cedula, zona: '99', KC0_ENTIDAD: entidadPac || 0 };
                    const tipoEspecialidad = record.articuloCita ? `PYP_CARDIO|${record.articuloCita}` : 'PYP_CARDIO';

                    const reserved = await availabilityService.reserveSlot(
                        finalFechaFormat,
                        slot.time,
                        waId,
                        tipoEspecialidad,
                        slot.doctorId,
                        pacData,
                        sedeObjetivo,
                        true // isCVD flag
                    );

                    if (reserved) {
                        // Parsear la fecha final en la que se agendó para el mensaje
                        const [fYear, fMonth, fDay] = finalFechaFormat.split('-');
                        const fechaObj = new Date(parseInt(fYear), parseInt(fMonth) - 1, parseInt(fDay));
                        const fechaAmigable = fechaObj.toLocaleDateString('es-CO', {
                            weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
                        });

                        logger.info(`[Control CVD] ✅ Cita agendada: ${record.cedula} → ${fechaFormat} ${slot.time}`);

                        const newFechaSinGuiones = finalFechaFormat.replace(/-/g, '');

                        // Guardar datos de la cita para rastrear si fue cancelada
                        await botPrisma.controlReminder.update({
                            where: { id: record.id },
                            data: {
                                estado:       'BOOKED',
                                citaMedico:   String(slot.doctorId),
                                citaFch:      newFechaSinGuiones,
                                fechaControl: newFechaSinGuiones,
                                citaHora:     slot.time,
                            }
                        });

                        // Variar saludo para evitar hash de texto identico ante filtros anti-spam de WhatsApp
                        const saludosCvd = [
                            `Hola ${record.paciente}, 😊`,
                            `Buen día ${record.paciente}, 👋`,
                            `Estimado(a) ${record.paciente}, 😊`,
                            `Hola ${record.paciente}, esperamos que te encuentres muy bien. 😊`,
                        ];
                        const cierresCvd = [
                            `Si necesitas cambiar esta cita, escríbenos o comunícate con la clínica. 📞`,
                            `En caso de requerir reprogramación, puedes responder este mensaje o comunicarte con nosotros. 📞`,
                            `Cualquier cambio que necesites en tu horario, avísanos por este medio o llama a la institución. 📞`,
                        ];
                        const saludoRnd = saludosCvd[Math.floor(Math.random() * saludosCvd.length)];
                        const cierreRnd = cierresCvd[Math.floor(Math.random() * cierresCvd.length)];

                        // Mensaje al paciente: cita confirmada
                        const msgConfirmacion =
                            `🏥 *ESE Hospital San Rafael de Ebéjico*\n\n` +
                            `${saludoRnd}\n\n` +
                            `Ayer asististe a tu control de Riesgo Cardiovascular. ¡Gracias por cuidar tu salud!\n\n` +
                            `✅ Hemos agendado automáticamente tu *cita de control de seguimiento:*\n\n` +
                            `📅 *Fecha:* ${fechaAmigable}\n` +
                            `🕐 *Hora:* ${slot.time}\n` +
                            `👨‍⚕️ *Médico:* ${slot.doctorName}\n\n` +
                            `Te enviaremos un recordatorio 8 días antes con las instrucciones sobre tus exámenes de laboratorio. 🔬\n\n` +
                            `${cierreRnd}`;

                        await this._sendWA(waId, msgConfirmacion, record.cedula, 'Control CVD');

                    } else {
                        logger.warn(`[Control CVD] Falló reserva en Xenco para ${record.cedula}.`);
                        await botPrisma.controlReminder.update({
                            where: { id: record.id },
                            data: { estado: 'BOOKING_FAILED_XENCO' }
                        });

                        await this._sendWA(
                            waId,
                            `🏥 *ESE Hospital San Rafael de Ebéjico*\n\n` +
                            `Hola ${record.paciente}, 😊\n\n` +
                            `Ayer asististe a tu control de Riesgo Cardiovascular.\n\n` +
                            `Intentamos apartar tu cita de seguimiento automáticamente pero ocurrió un inconveniente técnico. Por favor comunícate con la clínica para programarla. 📞`,
                            record.cedula,
                            'Control CVD'
                        );
                    }

                    // Pausa entre pacientes aleatoria (35s a 65s) para no saturar WhatsApp y evadir filtros Anti-Spam
                    const randomDelay = Math.floor(Math.random() * (65000 - 35000 + 1)) + 35000;
                    await new Promise(r => setTimeout(r, randomDelay));

                } catch (patientErr) {
                    logger.error(`[Control CVD] Error procesando paciente ${record.cedula}: ${patientErr.message}`);
                    // Continúa con el siguiente paciente
                }
            }
            logger.info(`[Control CVD] ✅ Agendamiento inmediato finalizado. Procesados: ${pending.length}`);
        } catch (e) {
            logger.error('[Control CVD] Error en agendamiento inmediato:', e.message);
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // FASE 3: RECORDATORIO DE LABORATORIOS (8 días antes del control)
    // Solo para citas que ya están agendadas (estado BOOKED).
    // ─────────────────────────────────────────────────────────────────────────
    async executeLaboratoryReminder() {
        try {
            const todayStr = this.dateToString(new Date());

            const booked = await botPrisma.controlReminder.findMany({
                where: {
                    fechaRecordatorio: todayStr,
                    estado: 'BOOKED'
                },
                take: 15
            });

            logger.info(`[Control CVD] Recordatorio: ${booked.length} pacientes reciben aviso de laboratorios hoy.`);

            for (const record of booked) {
                const waId = await this.getWhatsAppId(record.cedula);
                if (!waId) continue;

                const yyyy = record.fechaControl.substring(0, 4);
                const mm   = record.fechaControl.substring(4, 6);
                const dd   = record.fechaControl.substring(6, 8);
                const fechaObj = new Date(parseInt(yyyy), parseInt(mm) - 1, parseInt(dd));
                const fechaAmigable = fechaObj.toLocaleDateString('es-CO', {
                    weekday: 'long', year: 'numeric', month: 'long', day: 'numeric'
                });

                const saludosLab = [
                    `Hola ${record.paciente},`,
                    `Buen día ${record.paciente}, 👋`,
                    `Estimado(a) ${record.paciente},`,
                ];
                const saludoLabRnd = saludosLab[Math.floor(Math.random() * saludosLab.length)];

                const msgRecordatorio =
                    `🔔 *RECORDATORIO - Control Cardiovascular*\n\n` +
                    `${saludoLabRnd}\n\n` +
                    `Te recordamos que en *8 días* tienes tu cita de control de Riesgo Cardiovascular:\n\n` +
                    `📅 *Fecha:* ${fechaAmigable}\n` +
                    `🕐 *Hora:* ${record.citaHora || 'Consultar en clínica'}\n\n` +
                    `⚠️ *Por favor ten listos tus exámenes de laboratorio antes de esa fecha.*\n\n` +
                    `Si quieres reagendar o cancelar tu cita comunícate al número (310) 519-1482 📞`;

                await this._sendWA(waId, msgRecordatorio, record.cedula, 'Control CVD');

                await botPrisma.controlReminder.update({
                    where: { id: record.id },
                    data: { estado: 'BOOKED_AND_REMINDED' }
                });

                logger.info(`[Control CVD] Recordatorio enviado a ${record.cedula} para control el ${record.fechaControl}`);

                // Pausa entre recordatorios aleatoria (35s a 65s) para evitar spam
                const randomDelay = Math.floor(Math.random() * (65000 - 35000 + 1)) + 35000;
                await new Promise(r => setTimeout(r, randomDelay));
            }
        } catch (e) {
            logger.error('[Control CVD] Error en recordatorio de laboratorios:', e.message);
        }
    }
    // ─────────────────────────────────────────────────────────────────────────
    // ESCANEO MASIVO: Verifica todos los SIN CUPO contra Xenco
    // Marca como BOOKED_PRESENCIAL si el paciente ya tiene cita futura.
    // No filtra por artículo — sirve para cualquier tipo de control agendado.
    // ─────────────────────────────────────────────────────────────────────────
    async scanAndMarkPresencial() {
        try {
            const sinCupo = await botPrisma.controlReminder.findMany({
                where: { estado: { in: ['BOOKING_FAILED_NO_SLOT', 'PENDING', 'BOOKING_FAILED_XENCO', 'FAILED_NO_PHONE'] } }
            });

            logger.info(`[Control CVD] Escaneando ${sinCupo.length} pacientes sin cupo contra Xenco...`);

            const hoy = new Date();
            const desdeDecimal = this.dateToDecimal(hoy); // desde hoy mismo en adelante
            const hasta = new Date(hoy); hasta.setMonth(hoy.getMonth() + 5);
            const hastaDecimal = this.dateToDecimal(hasta);

            let marcados = 0;
            for (const record of sinCupo) {
                try {
                    // Formato de 14 dígitos que usa Xenco
                    const codigoPac    = String(record.cedula).padStart(14, '0');
                    // También buscar sin padding de ceros (algunos ingresos manuales usan cédula cruda)
                    const cedulaSinCeros = String(record.cedula).replace(/^0+/, '');

                    // Buscar CUALQUIER cita futura (no filtra por artículo)
                    // Buscamos con ambas variantes: con padding y sin padding
                    const citasFuturas = await prisma.$queryRawUnsafe(`
                        SELECT TOP 1 c.KC3_FCH, c.KC3_ARTIC, c.KC3_MEDICO, c.KC3_HH, c.KC3_MM
                        FROM TMCITASUSUARIOS c
                        WHERE (
                            c.KC3_COD = '${codigoPac}'
                            OR c.KC3_COD = '${cedulaSinCeros}'
                            OR LTRIM(RTRIM(c.KC3_COD)) = '${cedulaSinCeros}'
                        )
                          AND c.KC3_FCH >= ${desdeDecimal}
                          AND c.KC3_FCH <= ${hastaDecimal}
                          AND ISNULL(LTRIM(RTRIM(c.KC3_COD)), '') <> ''
                          AND c.KC3_COD <> '00000000000000'
                          AND ISNULL(c.KC3_ESTADO, '') NOT IN ('CA')
                        ORDER BY c.KC3_FCH ASC
                    `);

                    if (citasFuturas && citasFuturas.length > 0) {
                        const c = citasFuturas[0];
                        const fechaStr = String(c.KC3_FCH);
                        const horaStr = c.KC3_HH != null ? `${String(c.KC3_HH).padStart(2,'0')}:${String(c.KC3_MM||0).padStart(2,'0')}` : null;

                        await botPrisma.controlReminder.update({
                            where: { id: record.id },
                            data: {
                                estado:       'BOOKED_PRESENCIAL',
                                fechaControl: fechaStr,
                                citaMedico:   String(c.KC3_MEDICO || ''),
                                citaFch:      fechaStr,
                                citaHora:     horaStr,
                            }
                        });
                        logger.info(`[Control CVD] ✅ Presencial detectado: ${record.cedula} → ${fechaStr} (artic: ${c.KC3_ARTIC})`);
                        marcados++;
                    }
                } catch (innerErr) {
                    logger.warn(`[Control CVD] Error escaneando ${record.cedula}: ${innerErr.message}`);
                }
            }
            logger.info(`[Control CVD] Escaneo completado: ${marcados} pacientes marcados como BOOKED_PRESENCIAL de ${sinCupo.length} revisados.`);
            return { total: sinCupo.length, marcados };
        } catch (e) {
            logger.error('[Control CVD] Error en escaneo masivo presencial:', e.message);
            return { total: 0, marcados: 0 };
        }
    }

    // ─────────────────────────────────────────────────────────────────────────
    // FASE 4: DETECCIÓN DE ALTO RIESGO POR FRAMINGHAM O ENFERMEDAD CRÓNICA
    // ─────────────────────────────────────────────────────────────────────────
    async detectHighRiskPatients() {
        try {
            const today = new Date();
            const todayDec = this.dateToDecimal(today);
            
            // Buscar pacientes atendidos hoy en consulta externa (no solo CVD, sino cualquier atención)
            // Cruzar con VIQ_MOVIMIENTO_HC_ALTO_COSTO para ver si tienen HTA, DM o Riesgo CV Alto
            const highRiskPacientes = await prisma.$queryRawUnsafe(`
                SELECT DISTINCT c.KC3_COD, c.KC3_ENTIDAD, e.ENT_NOMBRE,
                       v.[TIENE HTA], v.[TIENE DM], v.[RIESGO CV]
                FROM TMCITASUSUARIOS c
                INNER JOIN VIQ_MOVIMIENTO_HC_ALTO_COSTO v ON c.KC3_COD = v.Codigo_KC AND c.KC3_FCH = v.[Fecha HC]
                LEFT JOIN TMENTIDADES e ON e.ENT_COD = c.KC3_ENTIDAD
                WHERE c.KC3_FCH = ${todayDec}
                  AND c.KC3_NUM > 0
                  AND (
                      v.[TIENE HTA] = '1' OR 
                      v.[TIENE DM] = '1' OR 
                      v.[RIESGO CV] IS NOT NULL
                  )
                  AND c.KC3_COD <> '00000000000000'
            `);

            logger.info(`[Control CVD] Detección Clínica: ${highRiskPacientes.length} pacientes de alto riesgo detectados hoy.`);

            for (const paciente of highRiskPacientes) {
                const cedulaRaw = String(paciente.KC3_COD).trim();
                
                // Verificar si ya existe un control pendiente o agendado en botPrisma
                const exists = await botPrisma.controlReminder.findFirst({
                    where: {
                        cedula: cedulaRaw,
                        estado: { notIn: ['CANCELLED', 'BOOKING_FAILED_NO_SLOT', 'BOOKING_FAILED_XENCO'] }
                    }
                });

                if (exists) {
                    continue; // Ya está en seguimiento
                }

                // Verificar si ya tiene una cita futura en Xenco
                const xencoBooking = await this.hasExistingControlCita(cedulaRaw);
                if (xencoBooking.found) {
                    await botPrisma.controlReminder.create({
                        data: {
                            cedula: cedulaRaw,
                            entidad: String(paciente.ENT_NOMBRE || 'SIN EPS'),
                            estado: 'BOOKED_PRESENCIAL', // Ya agendado por clínica
                            fechaControl: xencoBooking.fecha,
                            citaMedico: xencoBooking.medico,
                            citaFch: xencoBooking.fecha
                        }
                    });
                    continue;
                }

                // Si no tiene seguimiento y es de riesgo, lo insertamos como PENDING
                // El Phase 2 lo agendará mañana.
                // IMPORTANTE: guardar medicoOriginal y sedeOrigen para que la Fase 2
                // pueda determinar correctamente la sede sin depender de KCN_ZONA.
                const medCodHR = String(paciente.KC3_MEDICO || '').trim();
                let sedeHR = 'Ebejico';
                if (medCodHR === '888') {
                    sedeHR = 'Sevilla';
                } else if (medCodHR && medCodHR !== '111') {
                    // Intentar resolver por zona
                    try {
                        const cedulaHR = String(paciente.KC3_COD).trim().replace(/^0+/, '');
                        const pacInfoHR = await prisma.pacienteNUI.findFirst({
                            where: { OR: [{ KCN_COD: cedulaHR }, { KCN_COD_NUI: cedulaHR }] }
                        });
                        if (pacInfoHR && String(pacInfoHR.KCN_ZONA) === '002') sedeHR = 'Sevilla';
                    } catch (_) {}
                }
                await botPrisma.controlReminder.create({
                    data: {
                        cedula: cedulaRaw,
                        entidad: String(paciente.ENT_NOMBRE || 'SIN EPS'),
                        medicoOriginal: medCodHR,
                        sedeOrigen: sedeHR,
                        estado: 'PENDING',
                        fechaControl: this.dateToString(new Date(today.getTime() + 90 * 24 * 60 * 60 * 1000)) // 3 meses
                    }
                });
                
                logger.info(`[Control CVD] Registrado por Riesgo Clínico para seguimiento: ${cedulaRaw}`);
            }
        } catch (e) {
            logger.error(`[Control CVD] Error en detección de riesgo clínico: ${e.message}`);
        }
    }
}

module.exports = new ControlCVDService();
