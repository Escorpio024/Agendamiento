const medicalPrisma = require('./db');
const botPrisma = require('./dbBot');

class ChatService {
    /**
     * Get or create a conversation (Local SQLite)
     * @param {string} phone - WhatsApp ID
     * @param {string} name - Contact name
     */
    async getOrCreateConversation(phone, name) {
        if (!phone || typeof phone !== 'string' || !phone.trim()) return null;
        try {
            let conversation = await botPrisma.conversation.findUnique({
                where: { id: phone }
            });

            if (!conversation) {
                const nowISO = new Date().toISOString();
                conversation = await botPrisma.conversation.create({
                    data: {
                        id: phone,
                        name: name || phone,
                        status: 'bot',
                        unreadCount: 0,
                        lastMessageAt: nowISO   // ← ISO string explícito evita serialización incorrecta
                    }
                });
            } else if (name && conversation.name !== name) {
                conversation = await botPrisma.conversation.update({
                    where: { id: phone },
                    data: { name }
                });
            }
            return conversation;
        } catch (e) {
            console.error('[DB] SQLite error en getOrCreateConversation. Fallback a memoria.', e.message);
            return { id: phone, name: name || phone, status: 'bot', unreadCount: 0, lastMessageAt: new Date() };
        }
    }

    /**
     * Save a message to the local database (SQLite)
     */
    async saveMessage(phone, messageData) {
        if (!phone || typeof phone !== 'string' || !phone.trim()) return;
        try {
            const conversation = await this.getOrCreateConversation(phone, messageData.senderName);

            // Siempre construir un Date válido y luego convertir a ISO string
            // ISO string evita el bug de Prisma SQLite que guarda Date como número Unix
            const rawTs = messageData.timestamp;
            // WhatsApp da timestamps en SEGUNDOS (~1.75 billion). Si < 1e10 = segundos → × 1000.
            // Si ya viene en ms (> 1e10) o es un Date, usarlo directo.
            let tsDate;
            if (rawTs instanceof Date) {
                tsDate = rawTs;
            } else if (typeof rawTs === 'number' && rawTs > 0) {
                tsDate = new Date(rawTs < 1e10 ? rawTs * 1000 : rawTs);
            } else {
                tsDate = new Date();
            }
            const tsISO = tsDate.toISOString();

            // Usar $executeRaw para el INSERT/UPSERT:
            // - Evita que Prisma LEA registros con timestamps rotos antes de escribir
            // - Garantiza que el timestamp se guarda como string ISO en SQLite
            await botPrisma.$executeRaw`
                INSERT INTO "Message" (id, conversationId, fromMe, body, type, mediaUrl, timestamp)
                VALUES (
                    ${messageData.id},
                    ${phone},
                    ${messageData.fromMe ? 1 : 0},
                    ${messageData.body || ''},
                    ${messageData.type || 'chat'},
                    ${messageData.mediaUrl || null},
                    ${tsISO}
                )
                ON CONFLICT(id) DO UPDATE SET mediaUrl = excluded.mediaUrl
            `;

            // Actualizar lastMessageAt de la conversación si este mensaje es más reciente
            const convTs = conversation.lastMessageAt
                ? new Date(conversation.lastMessageAt)
                : new Date(0);
            const convTsValid = isNaN(convTs.getTime()) ? new Date(0) : convTs;

            if (tsDate > convTsValid) {
                const newUnread = messageData.fromMe
                    ? (conversation.unreadCount || 0)
                    : (conversation.unreadCount || 0) + 1;

                await botPrisma.$executeRaw`
                    UPDATE "Conversation"
                    SET lastMessageAt = ${tsISO},
                        unreadCount   = ${newUnread}
                    WHERE id = ${phone}
                `;
            }

            return messageData;
        } catch (e) {
            console.error('[DB] SQLite error en saveMessage. Ignorando.', e.message);
            return messageData; // Fallback
        }
    }

    /**
     * Update conversation status (Local SQLite)
     */
    async updateStatus(phone, status) {
        try {
            return await botPrisma.conversation.update({
                where: { id: phone },
                data: { status }
            });
        } catch (e) {
            console.error('[DB] SQLite error en updateStatus:', e.message);
            return null;
        }
    }

    async isHumanMode(phone) {
        if (!phone || typeof phone !== 'string' || !phone.trim()) return false;
        try {
            const conversation = await botPrisma.conversation.findUnique({
                where: { id: phone }
            });
            return conversation && conversation.status !== 'bot';
        } catch (e) {
            console.error('[DB] SQLite error en isHumanMode. Forzando modo bot:', e.message);
            return false;
        }
    }

    /**
     * Get all conversations enriched with remote patient data
     */
    async getConversations(status) {
        try {
            const where = status ? { status } : {};
            const conversations = await botPrisma.conversation.findMany({
                where,
                orderBy: { lastMessageAt: 'desc' },
                include: { messages: { take: 1, orderBy: { timestamp: 'desc' } } }
            });

            // Normalizar timestamps — Enviar como Unix Timestamp absoluto (milisegundos) para evitar problemas de Timezone
            const normalize = (val) => {
                if (!val) return Date.now();
                let d;
                if (val instanceof Date) {
                    d = val;
                } else {
                    let strVal = String(val);
                    if (strVal.includes(' ') && !strVal.includes('T')) {
                        strVal = strVal.replace(' ', 'T');
                    }
                    if (!strVal.endsWith('Z') && !strVal.includes('-05:00') && !strVal.includes('+')) {
                        strVal += 'Z';
                    }
                    d = new Date(strVal);
                }
                return isNaN(d.getTime()) ? Date.now() : d.getTime();
            };

            // Enrich with remote patient data (SQL Server) - BATCH QUERY to prevent Prisma Pool exhaustion and speed up load times
            const phoneMap = new Map();
            const orFact = [];
            const orAseg = [];

            for (const conv of conversations) {
                // Normalizar timestamps de la conversación y sus mensajes
                conv.lastMessageAt = normalize(conv.lastMessageAt);
                if (conv.messages) {
                    conv.messages = conv.messages.map(m => ({ ...m, timestamp: normalize(m.timestamp) }));
                }

                if (/^[A-Za-z]{2}\.[A-Za-z0-9._-]+$/.test(conv.id)) continue;
                const phoneClean = conv.id.replace(/@(c\.us|lid|s\.whatsapp\.net)/gi, '').replace(/\D/g, '');
                const phone10 = phoneClean.slice(-10);
                const phone7  = phoneClean.slice(-7);
                
                if (phone10) {
                    phoneMap.set(conv.id, { phone10, phone7 });
                    orFact.push({ KC2_TEL_RESP: { contains: phone10 } }, { KC2_TEL_RESP: { contains: phone7 } });
                    orAseg.push({ KC0_RES_TEL: { contains: phone10 } }, { KC0_RES_TEL: { contains: phone7 } });
                }
            }

            let factData = [];
            let asegData = [];

            // Perform bulk queries if there are phones to look up
            if (orFact.length > 0) {
                try {
                    // Limit to 400 conditions per query to avoid SQL Server parameter limits (2100)
                    const chunkFact = orFact.slice(0, 400); 
                    const chunkAseg = orAseg.slice(0, 400);
                    
                    factData = await medicalPrisma.tMUSUARIOSFACTURACION.findMany({
                        where: { OR: chunkFact },
                        orderBy: { KC2_FCH_DIG: 'desc' }
                    });
                    
                    asegData = await medicalPrisma.paciente.findMany({
                        where: { OR: chunkAseg }
                    });
                } catch (e) {
                    console.error('[CHAT] Error en batch query de pacientes:', e.message);
                }
            }

            const enriched = conversations.map(conv => {
                let patientName = conv.name;
                let patientDocument = null;

                const phones = phoneMap.get(conv.id);
                if (phones) {
                    const { phone10, phone7 } = phones;
                    
                    // Buscar primero en facturación
                    const pFact = factData.find(f => f.KC2_TEL_RESP?.includes(phone10) || f.KC2_TEL_RESP?.includes(phone7));
                    if (pFact) {
                        patientName = `${pFact.KC2_PNOMBRE || ''} ${pFact.KC2_PAPELLIDO || ''}`.trim() || pFact.KC2_NOM_RESP || conv.name;
                        patientDocument = pFact.KC2_OACOD_NUI || pFact.KC2_COD;
                    } else {
                        // Fallback a aseguradora
                        const pAseg = asegData.find(a => a.KC0_RES_TEL?.includes(phone10) || a.KC0_RES_TEL?.includes(phone7));
                        if (pAseg) {
                            patientName = pAseg.KC0_NOM || conv.name;
                            patientDocument = pAseg.KC0_COD;
                        }
                    }
                }

                return { ...conv, patientName, patientDocument };
            });

            return enriched;
        } catch (e) {
            console.error('[CHAT] Error en getConversations:', e.message);
            return []; // Devolver array vacío en vez de lanzar 500
        }
    }

    /**
     * Get messages for a conversation (Local SQLite)
     */
    async getMessages(conversationId) {
        return botPrisma.message.findMany({
            where: { conversationId },
            orderBy: { timestamp: 'asc' }
        });
    }
}

module.exports = new ChatService();

