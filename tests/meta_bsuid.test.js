const test = require('node:test');
const assert = require('node:assert/strict');
const https = require('node:https');
const { EventEmitter } = require('node:events');

process.env.WHATSAPP_PHONE_NUMBER_ID = process.env.WHATSAPP_PHONE_NUMBER_ID || '123456789';
process.env.WHATSAPP_TOKEN = process.env.WHATSAPP_TOKEN || 'test_token';

const metaClient = require('../meta_wa_client');
const chatService = require('../chat_service');

test('isBsuid y resolveRecipient distinguen teléfonos, JIDs, BSUIDs y valores vacíos', () => {
    assert.equal(metaClient.isBsuid('CO.13491208655302741918'), true);
    assert.equal(metaClient.isBsuid('US.1A2B3C4D5E@c.us'), true);
    assert.equal(metaClient.isBsuid('573001234567'), false);
    assert.equal(metaClient.isBsuid(undefined), false);

    assert.deepEqual(metaClient.resolveRecipient('3001234567'), {
        type: 'phone',
        id: '573001234567',
    });
    assert.deepEqual(metaClient.resolveRecipient('573001234567@s.whatsapp.net'), {
        type: 'phone',
        id: '573001234567',
    });
    assert.deepEqual(metaClient.resolveRecipient('CO.13491208655302741918'), {
        type: 'bsuid',
        id: 'CO.13491208655302741918',
    });
    assert.equal(metaClient.resolveRecipient(undefined), null);
    assert.equal(metaClient.resolveRecipient(''), null);
});

test('sendMessage usa campo "to" para teléfonos y "recipient" para BSUIDs en Meta v25.0', async () => {
    const payloads = [];
    const origRequest = https.request;

    https.request = (_options, cb) => {
        const req = new EventEmitter();
        let body = '';
        req.write = (chunk) => { body += chunk; };
        req.end = () => {
            payloads.push(JSON.parse(body));
            const res = new EventEmitter();
            res.statusCode = 200;
            cb(res);
            res.emit('data', JSON.stringify({ messages: [{ id: 'wamid.test123' }] }));
            res.emit('end');
        };
        return req;
    };

    try {
        const resPhone = await metaClient.sendMessage('3001234567', 'Hola teléfono');
        assert.ok(resPhone);
        assert.equal(payloads[0].to, '573001234567');
        assert.equal(payloads[0].recipient, undefined);

        const resBsuid = await metaClient.sendMessage('CO.13491208655302741918', { text: 'Hola BSUID' });
        assert.ok(resBsuid);
        assert.equal(payloads[1].recipient, 'CO.13491208655302741918');
        assert.equal(payloads[1].to, undefined);

        const resUndefined = await metaClient.sendMessage(undefined, 'No debe enviarse');
        assert.equal(resUndefined, false);
        assert.equal(payloads.length, 2);
    } finally {
        https.request = origRequest;
    }
});

test('chatService ignora remitentes undefined/vacíos sin lanzar error de Prisma', async () => {
    assert.equal(await chatService.getOrCreateConversation(undefined, 'Test'), null);
    assert.equal(await chatService.isHumanMode(undefined), false);
    assert.equal(await chatService.saveMessage('', { id: 'm1', body: 'Hola' }), undefined);
});

test.after(async () => {
    await require('../db').$disconnect().catch(() => {});
    await require('../dbBot').$disconnect().catch(() => {});
});
