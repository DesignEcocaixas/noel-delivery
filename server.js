'use strict';

require('dotenv').config();
const http = require('http');
const path = require('path');
const express = require('express');
const cors = require('cors');
const { Server } = require('socket.io');
const mysql = require('mysql2/promise');

const app = express();
const server = http.createServer(app);
const PORT = process.env.PORT || 3056;

// Origens autorizadas (sem barra no final e sem /noel-delivery)
const ALLOWED_ORIGINS = [
    'https://designecocaixas.github.io',
    'http://localhost:3056',
    'http://127.0.0.1:5500'
];

// Necessário atrás do Nginx para ler o IP real do jogador no rate limit
app.set('trust proxy', 1);

app.use(cors({
    origin: ALLOWED_ORIGINS,
    methods: ['GET', 'POST']
}));

app.use(express.json({ limit: '16kb' }));

const io = new Server(server, {
    cors: {
        origin: ALLOWED_ORIGINS,
        methods: ['GET', 'POST']
    }
});

// Rota rápida para testar se a API está no ar
app.get('/', (req, res) => {
    res.json({ ok: true, service: 'noel-delivery-api' });
});

//app.use(express.static(path.join(__dirname, 'public')));

app.use('/css', express.static(path.join(__dirname, 'css')));
app.use('/js', express.static(path.join(__dirname, 'js')));
app.use('/img', express.static(path.join(__dirname, 'img')));
app.use('/audio', express.static(path.join(__dirname, 'audio')));

app.get('/', (req, res) => {
    res.sendFile(path.join(__dirname, 'index.html'));
});

const pool = mysql.createPool({
    host: process.env.DB_HOST || '127.0.0.1',
    port: Number(process.env.DB_PORT || 3306),
    user: process.env.DB_USER,
    password: process.env.DB_PASS,
    database: process.env.DB_NAME,
    waitForConnections: true,
    connectionLimit: 10,
    queueLimit: 0
});

const postCooldown = new Map();
function checkRateLimit(ip) {
    const now = Date.now();
    const last = postCooldown.get(ip) || 0;
    if (now - last < 2000) return false;
    postCooldown.set(ip, now);
    if (postCooldown.size > 5000) postCooldown.clear();
    return true;
}

async function queryRanking(limit = 10, charId = '') {
    let sql = `
        SELECT
            player_key AS \`key\`,
            player_name AS name,
            score,
            pizzas,
            max_combo AS maxCombo,
            char_id AS charId,
            UNIX_TIMESTAMP(updated_at) * 1000 AS updatedAt
        FROM ranking
    `;
    const params = [];

    if (charId) {
        sql += ' WHERE char_id = ? ';
        params.push(charId);
    }

    sql += ' ORDER BY score DESC, pizzas DESC, updated_at ASC LIMIT ? ';
    params.push(limit);

    const [rows] = await pool.query(sql, params);
    return {
        highScore: rows.length > 0 ? rows[0].score : 0,
        ranking: rows
    };
}

// Envia o ranking atual assim que um novo celular se conecta via WebSocket
io.on('connection', async (socket) => {
    try {
        const data = await queryRanking(10);
        socket.emit('ranking:update', data);
    } catch (err) {
        console.error('Erro ao enviar ranking inicial via Socket.IO:', err);
    }
});

app.get('/api/ranking', async (req, res) => {
    try {
        const limit = Math.min(50, Math.max(1, parseInt(req.query.limit || '10', 10) || 10));
        const charId = typeof req.query.charId === 'string' ? req.query.charId.trim().slice(0, 48) : '';
        const data = await queryRanking(limit, charId);
        res.json({ ok: true, ...data });
    } catch (err) {
        console.error('Erro ao listar ranking:', err);
        res.status(500).json({ ok: false, error: 'Erro interno ao buscar ranking.' });
    }
});

// Consulta a melhor pontuação de um jogador específico no banco para desbloqueio de personagens
app.get('/api/ranking/player', async (req, res) => {
    try {
        const raw = String(req.query.key || req.query.name || '').trim().slice(0, 16);
        const playerKey = raw.toLocaleLowerCase('pt-BR');

        if (!playerKey) {
            return res.json({ ok: true, key: '', score: 0 });
        }

        // Ajuste "pool" para o nome da sua conexão/pool MySQL caso use "db" ou "connection"
        const [rows] = await pool.query(
            'SELECT COALESCE(MAX(score), 0) AS score, MAX(player_name) AS name FROM ranking WHERE player_key = ?',
            [playerKey]
        );

        const row = rows && rows[0] ? rows[0] : null;
        return res.json({
            ok: true,
            key: playerKey,
            name: (row && row.name) || raw,
            score: Number(row && row.score) || 0
        });
    } catch (err) {
        console.error('Erro em GET /api/ranking/player:', err);
        return res.status(500).json({ ok: false, error: 'Erro ao consultar pontuação do jogador' });
    }
});

app.post('/api/ranking', async (req, res) => {
    const ip = req.headers['x-forwarded-for'] || req.socket.remoteAddress || 'unknown';
    if (!checkRateLimit(String(ip))) {
        return res.status(429).json({ ok: false, error: 'Aguarde um instante antes de enviar novamente.' });
    }

    try {
        const rawName = typeof req.body.name === 'string' ? req.body.name.trim() : '';
        const cleanName = rawName.replace(/\s+/g, ' ').slice(0, 16) || 'Jogador';
        const playerKey = cleanName.toLocaleLowerCase('pt-BR');

        const score = Math.max(0, Math.min(999999, parseInt(req.body.score, 10) || 0));
        const pizzas = Math.max(0, Math.min(9999, parseInt(req.body.pizzas, 10) || 0));
        const maxCombo = Math.max(0, Math.min(9999, parseInt(req.body.maxCombo, 10) || 0));
        const charId = typeof req.body.charId === 'string'
            ? req.body.charId.trim().slice(0, 48) || 'santa_default'
            : 'santa_default';

        await pool.execute(
            `INSERT INTO ranking (player_key, player_name, score, pizzas, max_combo, char_id)
             VALUES (?, ?, ?, ?, ?, ?)
             ON DUPLICATE KEY UPDATE
                 player_name = ?,
                 pizzas      = IF(? >= score, ?, pizzas),
                 max_combo   = IF(? >= score, ?, max_combo),
                 char_id     = IF(? >= score, ?, char_id),
                 updated_at  = IF(? >= score, CURRENT_TIMESTAMP, updated_at),
                 score       = IF(? >= score, ?, score)`,
            [
                playerKey, cleanName, score, pizzas, maxCombo, charId,
                cleanName,
                score, pizzas,
                score, maxCombo,
                score, charId,
                score,
                score, score
            ]
        );

        const data = await queryRanking(10);

        // Notifica em tempo real todos os dispositivos abertos no jogo
        io.emit('ranking:update', {
            ...data,
            updatedPlayerKey: playerKey
        });

        res.json({ ok: true, ...data });
    } catch (err) {
        console.error('Erro ao salvar pontuação:', err);
        res.status(500).json({ ok: false, error: 'Erro interno ao salvar pontuação.' });
    }
});

server.listen(PORT, '0.0.0.0', () => {
    console.log(`Noel Delivery + Socket.IO rodando na porta ${PORT}`);
});