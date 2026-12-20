const { ImapFlow } = require('imapflow');
const { simpleParser } = require('mailparser');
const nodemailer = require('nodemailer');

function getGmailCredentials() {
    const user = (process.env.GMAIL_USER || '').trim();
    const pass = (process.env.GMAIL_APP_PASSWORD || '').replace(/\s+/g, '').trim();
    return { user, pass };
}

async function readEmails({ limit = 8, unreadOnly = false, query = '' } = {}) {
    const { user, pass } = getGmailCredentials();
    if (!user || !pass) {
        return { ok: false, error: 'GMAIL_USER atau GMAIL_APP_PASSWORD belum dikonfigurasi di .env' };
    }

    const client = new ImapFlow({
        host: 'imap.gmail.com',
        port: 993,
        secure: true,
        auth: { user, pass },
        logger: false
    });

    const maxItems = Math.max(1, Math.min(20, Number(limit) || 8));
    try {
        await client.connect();
        const lock = await client.getMailboxLock('INBOX');
        try {
            const criteria = {};
            if (unreadOnly) criteria.seen = false;
            if (query && String(query).trim()) criteria.text = String(query).trim();
            const searchQuery = Object.keys(criteria).length ? criteria : { all: true };

            const uids = await client.search(searchQuery, { uid: true });
            const targetUids = uids.slice(-maxItems).reverse();
            const emails = [];

            if (targetUids.length > 0) {
                for await (const msg of client.fetch(targetUids, { uid: true, envelope: true, flags: true, source: true }, { uid: true })) {
                    let snippet = '';
                    try {
                        const parsed = await simpleParser(msg.source);
                        snippet = (parsed.text || '').replace(/\s+/g, ' ').trim().slice(0, 320);
                    } catch (e) {}

                    const fromAddr = msg.envelope?.from?.[0]
                        ? `${msg.envelope.from[0].name || ''} <${msg.envelope.from[0].address || ''}>`.trim()
                        : 'Unknown';

                    emails.push({
                        uid: msg.uid,
                        from: fromAddr,
                        subject: msg.envelope?.subject || '(Tanpa Subjek)',
                        date: msg.envelope?.date ? new Date(msg.envelope.date).toISOString() : '',
                        unread: !(msg.flags && msg.flags.has('\\Seen')),
                        snippet
                    });
                }
            }

            emails.sort((a, b) => (b.uid || 0) - (a.uid || 0));
            return { ok: true, account: user, count: emails.length, emails };
        } finally {
            lock.release();
        }
    } catch (e) {
        return { ok: false, error: e.message };
    } finally {
        try { await client.logout(); } catch (e) {}
    }
}

async function sendEmail({ to, subject, text, html } = {}) {
    const { user, pass } = getGmailCredentials();
    if (!user || !pass) {
        return { ok: false, error: 'GMAIL_USER atau GMAIL_APP_PASSWORD belum dikonfigurasi di .env' };
    }
    if (!to || !subject || (!text && !html)) {
        return { ok: false, error: 'Parameter to, subject, dan text/html wajib diisi.' };
    }

    try {
        const transporter = nodemailer.createTransport({
            service: 'gmail',
            auth: { user, pass }
        });
        const info = await transporter.sendMail({
            from: `${process.env.EMAIL_FROM_NAME || "Everything AI"} <${user}>`,
            to: String(to).trim(),
            subject: String(subject).trim(),
            text: text ? String(text) : undefined,
            html: html ? String(html) : undefined
        });
        return { ok: true, messageId: info.messageId, accepted: info.accepted };
    } catch (e) {
        return { ok: false, error: e.message };
    }
}

module.exports = {
    getGmailCredentials,
    readEmails,
    sendEmail
};
